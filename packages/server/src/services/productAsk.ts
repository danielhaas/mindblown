/**
 * Ask in the product wiki: one question, answered from all the product's
 * maps the reader can open. The answer's shape and the pure rules are core
 * productAsk.ts; the tool-use loop is the chat's (ai/chatRun.ts).
 *
 *   scope  — the maps this reader can view, as the product wiki loads them.
 *            One question holds text of several maps, so the strictest AI
 *            policy among them decides the model for the whole question and
 *            is asked again before each step. A map that allows no AI is left
 *            out; the reader is told, and only of maps they can open.
 *   read   — every map as its readers have it, whoever asks: a file hidden
 *            from readers is not there. The answer is kept and can be read
 *            later by an admin who may not edit that map.
 *   prompt — starts with the pages that match best, main pages first, so
 *            most questions need no lookup: a local model is slow.
 *   keep   — one row per question, with every map the answer used. The asker
 *            sees it; an admin of one of those maps only when they can open
 *            all of them.
 *   docs   — an answer goes into the docs of one map (`productDocsTargets`),
 *            and only when everybody who can read that map can read all maps
 *            the answer used: the question itself is shown to its admins. The
 *            model that writes it is one all those maps allow. From there it
 *            is the map's own "Add this to the docs" (services/askDocs).
 */
import { z } from 'zod';
import {
  computeTree,
  indexWiki,
  isStatusQuestion,
  matchStatusNodes,
  namedProductRefs,
  parseProductRef,
  parseShowcaseAnswer,
  productAnswer,
  productAnswerText,
  productDocsTargets,
  productPageHref,
  productPageKey,
  productRefsForModel,
  readerAskOutcome,
  renderStatusContext,
  searchWiki,
  shouldAddAnswerToDocs,
  SHOWCASE_LAST_STEP_RULE,
  showcaseToolLabel,
  statusQueryTerms,
  type DocChange,
  type ProductAskAnswer,
  type ProductAskInfo,
  type ProductAskMap,
  type ReaderAsk,
  type StatusNode,
  type WikiMainPageLink,
  type WikiSearchIndex,
} from '@mindblown/core';
import type { ToolSpec } from '@mindblown/tool-kit';
import { newChatRun, runChatSteps, type ChatStream } from '../ai/chatRun.js';
import { semanticSearch } from '../ai/embeddings.js';
import { AiPolicyError, capabilitiesForPolicy, consumerOf, mapsThatMayReach, resolveProviderForPolicy, strictestPolicy } from '../ai/policy.js';
import { productAskPrompt, type PromptPage } from '../ai/productAskPrompt.js';
import type { ChatProvider, NormalizedMessage, NormalizedToolCall } from '../ai/providers/types.js';
import * as docChangesDb from '../db/docChanges.js';
import * as mapDb from '../db/maps.js';
import * as permDb from '../db/permissions.js';
import * as readerAsksDb from '../db/readerAsks.js';
import { addAnswerToDocs, AskDocsError } from './askDocs.js';
import { readerRepoToolIo } from './docDrift.js';
import { loadProductWiki, mainPagesOf } from './productWiki.js';
import { productMapIds } from './products.js';
import { hiddenSpamIds } from './proposalSpam.js';
import { addAskToDocs, autoDocsSkipReason } from './readerAsks.js';
import { searchRepo } from './repoCode.js';
import { snapshot, webUrl } from './repoDocs.js';
import { WikiTopicError } from './wikiTopics.js';

/** Fewer than a map's Ask has: the prompt starts with the pages. */
const MAX_STEPS = 6;
const QUESTION_MAX = 4000;
/** Earlier questions of the conversation that go along. */
const HISTORY_MAX = 4;
/** Pages whose text is in the prompt, and further ones named with the line that matched. */
const FULL_PAGES = 3;
const MORE_PAGES = 5;
const READ_CHARS = 24_000;
const CODE_LINES_PER_MAP = 25;
const TICKETS_MAX = 15;

/** Only declared to the model here; `Reading.run` runs them. */
const tool = (name: string, description: string, schema: z.ZodRawShape): ToolSpec => ({ name, description, schema, handler: async () => 'Error: not run here.' });
const TOOLS: ToolSpec[] = [
  tool('search_wiki', 'Search the wiki pages of all maps of the product. Returns each page as <map>/<path> with the text that matched.', {
    query: z.string().describe('A few words the page would hold'),
  }),
  tool('read_doc', 'Read a wiki page.', { path: z.string().describe('The page with its map, e.g. map1/docs/setup.md') }),
  tool('search_repo', "Search the code of the maps' repositories for a text. Returns lines as <map>/<path>:<line>.", {
    query: z.string().describe('The text to find, 2 to 200 characters'),
    map: z.string().optional().describe('Only this map, e.g. map1. Default: all'),
  }),
  tool('read_repo_file', 'Read a code file.', {
    path: z.string().describe('The file with its map, e.g. map1/src/app.ts'),
    offset: z.number().int().optional().describe('First line to read, 1-based'),
  }),
  tool('search_nodes', 'Search the tickets on all maps of the product: what is planned, in progress or done.', { query: z.string().describe('Words of the ticket') }),
];

// ── What the question may read ────────────────────────────────────

interface Page {
  mapId: string;
  path: string;
  title: string;
  text: string;
}

interface Scope {
  product: { id: string; name: string };
  /** The maps an answer may use, in the order of their names. */
  maps: ProductAskMap[];
  policy: 'any' | 'local' | null;
  /** By productPageKey: what readers of each map see. */
  pages: Map<string, Page>;
  /** Maps with a repository that could be read. */
  withRepo: Set<string>;
  /** Pages another page explains in full, both of them in `pages`. */
  mainPages: WikiMainPageLink[];
  notCovered: ProductAskInfo['notCovered'];
}

async function loadScope(userId: string, productId: string): Promise<Scope> {
  const wiki = await loadProductWiki(userId, productId);
  if ('status' in wiki) throw new WikiTopicError(404, 'PRODUCT_NOT_FOUND', wiki.message);
  const all = [...wiki.read.map(({ map }) => ({ id: map.id, name: map.name })), ...wiki.missing.map(({ id, name }) => ({ id, name }))].sort((a, b) => a.name.localeCompare(b.name));
  const { policy, leftOut } = await strictestPolicy(all.map((m) => m.id));
  const pages = new Map<string, Page>();
  const withRepo = new Set<string>();
  for (const { map, data } of wiki.read) {
    if (leftOut.has(map.id)) continue;
    withRepo.add(map.id);
    for (const p of data.pages) {
      const text = data.texts.get(p.path);
      // Someone who may edit the map has its hidden pages too: not here.
      if (text == null || data.docs.get(p.path)?.readerHidden) continue;
      pages.set(productPageKey(p.mapId, p.path), { mapId: p.mapId, path: p.path, title: p.title, text });
    }
  }
  return {
    product: { id: wiki.product.id, name: wiki.product.name },
    maps: all.filter((m) => !leftOut.has(m.id)).map((m, i) => ({ ref: `map${i + 1}`, ...m })),
    policy,
    pages,
    withRepo,
    mainPages: (await mainPagesOf(wiki)).filter((m) => pages.has(productPageKey(m.mapId, m.path)) && pages.has(productPageKey(m.main.mapId, m.main.path))),
    notCovered: [
      ...all.filter((m) => leftOut.has(m.id)).map((m) => ({ ...m, reason: 'no-ai' as const })),
      ...wiki.missing.filter((m) => !m.noRepo && !leftOut.has(m.id)).map(({ id, name }) => ({ id, name, reason: 'unreadable' as const })),
    ],
  };
}

const infoOf = (s: Scope): ProductAskInfo => ({ available: s.policy !== null && capabilitiesForPolicy(s.policy).chat, localOnly: s.policy === 'local', notCovered: s.notCovered });

export async function getProductAskInfo(userId: string, productId: string): Promise<ProductAskInfo> {
  return infoOf(await loadScope(userId, productId));
}

// ── One question ──────────────────────────────────────────────────

export interface PreparedProductAsk {
  userId: string;
  question: string;
  scope: Scope;
  policy: 'any' | 'local';
  /** Earlier questions of this conversation, as they were kept. */
  history: ReaderAsk[];
}

/** Everything that can refuse the question, before the answer starts to stream. `after`: the asks before it. */
export async function prepareProductAsk(userId: string, productId: string, input: { question?: unknown; after?: unknown }): Promise<PreparedProductAsk> {
  const question = typeof input.question === 'string' ? input.question.trim().slice(0, QUESTION_MAX) : '';
  if (!question) throw new WikiTopicError(400, 'VALIDATION_ERROR', 'question is required');
  const scope = await loadScope(userId, productId);
  if (scope.maps.length === 0 && scope.notCovered.length === 0) throw new WikiTopicError(409, 'CONFLICT', 'This product has no maps you can open, so there is nothing to answer from.');
  if (!scope.policy) throw new AiPolicyError('none', 'The AI policy of every map in this product allows no AI.');
  if (!infoOf(scope).available) {
    throw new AiPolicyError(scope.policy, scope.policy === 'local' ? 'A map of this product allows only a local model, and none is available.' : 'No AI is available on this server.');
  }
  // From what was kept, not from what the browser says: so the maps the earlier answers used stay known.
  const inScope = new Set(scope.maps.map((m) => m.id));
  const ids = Array.isArray(input.after) ? input.after.filter((x): x is string => typeof x === 'string').slice(-HISTORY_MAX) : [];
  const earlier = await Promise.all(ids.map((id) => readerAsksDb.getReaderAsk({ productId }, id).catch(() => null)));
  const history = earlier.filter((a): a is ReaderAsk => !!a && a.userId === userId && !!a.answer && a.product!.mapIds.every((id) => inScope.has(id)));
  return { userId, question, scope, policy: scope.policy, history };
}

/** The reading side of one run: the tools, and a record of what the model was given. */
class Reading {
  /** Every map something of which reached the model. */
  readonly used = new Set<string>();
  /** The files it was given, by productPageKey: only these can be a source. */
  readonly known = new Map<string, { kind: 'page' | 'file'; url: string }>();
  /** Those it opened itself, as it named them. */
  readonly opened: string[] = [];
  private index: WikiSearchIndex | null = null;
  private nodes: Promise<Array<StatusNode & { mapId: string }>> | null = null;

  constructor(private readonly scope: Scope) {}

  private givePage(p: Page): string {
    this.used.add(p.mapId);
    this.known.set(productPageKey(p.mapId, p.path), { kind: 'page', url: productPageHref(this.scope.product.id, p.mapId, p.path) });
    return this.address(p.mapId, p.path);
  }

  private address = (mapId: string, path: string) => `${this.scope.maps.find((m) => m.id === mapId)!.ref}/${path}`;

  /** The pages that match, the main page on a subject before all others. */
  bestPages(query: string, limit: number): PromptPage[] {
    const { pages, mainPages } = this.scope;
    this.index ??= indexWiki([...pages].map(([key, p]) => ({ path: key, title: p.title, text: p.text, matchPath: p.path })));
    // A question's small words match every page; without them the ones that name the subject decide.
    const hits = searchWiki(this.index, statusQueryTerms(query).join(' ') || query, limit);
    const mainOf = new Map(mainPages.map((m) => [productPageKey(m.mapId, m.path), productPageKey(m.main.mapId, m.main.path)]));
    const mains = new Set(mainOf.values());
    const snippets = new Map(hits.map((h) => [h.path, h.snippet]));
    // The main page comes along when only a page it covers matched.
    const keys = [...new Set(hits.flatMap((h) => (mainOf.has(h.path) ? [mainOf.get(h.path)!, h.path] : [h.path])))];
    const ordered = [...keys.filter((k) => mains.has(k)), ...keys.filter((k) => !mains.has(k))].slice(0, limit);
    return ordered.map((key) => {
      const p = pages.get(key)!;
      return { address: this.givePage(p), title: p.title, text: p.text, main: mains.has(key), snippet: snippets.get(key) ?? null };
    });
  }

  /** The tickets the words match, on all maps, each with its link. */
  async tickets(query: string, limit: number): Promise<string> {
    const { maps } = this.scope;
    this.nodes ??= Promise.all(
      maps.map(async (m) => {
        const [data, hidden] = await Promise.all([mapDb.getMap(m.id), hiddenSpamIds(m.id, null)]);
        const computed = data ? computeTree(data.nodes) : null;
        return (data?.nodes ?? [])
          .filter((n) => !hidden.has(n.id))
          .map((n) => ({ mapId: m.id, id: n.id, parentId: n.parentId, text: n.text, status: n.status ?? null, progress: computed!.get(n.id)?.computedProgress ?? n.percentComplete ?? null, updatedAt: n.updatedAt }));
      }),
    ).then((lists) => lists.flat());
    const [nodes, semantic] = await Promise.all([this.nodes, Promise.all(maps.map((m) => semanticSearch(m.id, query, 10).catch(() => [])))]);
    const mapOf = new Map(nodes.map((n) => [n.id, n.mapId]));
    // Matched together, so a word counts by how rare it is in the product.
    const matches = matchStatusNodes(query, nodes, semantic.flat(), limit);
    const found = maps.map((m) => ({ m, list: matches.filter((x) => mapOf.get(x.node.id) === m.id) })).filter((x) => x.list.length > 0);
    if (found.length === 0) return 'No ticket on any of the maps matches these words.';
    for (const { m } of found) this.used.add(m.id);
    return found.map(({ m, list }) => `On ${m.ref} (${m.name}):\n${renderStatusContext(m.id, list)}`).join('\n');
  }

  private async giveFile(mapId: string, path: string): Promise<void> {
    this.used.add(mapId);
    const key = productPageKey(mapId, path);
    if (this.scope.pages.has(key)) this.givePage(this.scope.pages.get(key)!);
    else if (!this.known.has(key)) this.known.set(key, { kind: 'file', url: webUrl(await snapshot(mapId), path) });
  }

  private async searchCode(query: string, only: string | undefined, provider: ChatProvider): Promise<string> {
    const maps = this.scope.maps.filter((m) => this.scope.withRepo.has(m.id) && (!only || m.ref === only.trim().toLowerCase()));
    if (maps.length === 0) return 'Error: no such map with a repository.';
    const found = await Promise.all(
      maps.map(async (m) => {
        const { matches } = await searchRepo(m.id, query, undefined, consumerOf(provider), null);
        const lines = matches.slice(0, CODE_LINES_PER_MAP);
        for (const path of new Set(lines.map((l) => l.path))) await this.giveFile(m.id, path);
        return lines.map((l) => `${m.ref}/${l.path}:${l.line}: ${l.text.trim()}`);
      }),
    );
    return found.flat().join('\n') || `Nothing in the code matches "${query}".`;
  }

  private async open(address: string, offset: unknown, provider: ChatProvider): Promise<string> {
    const at = parseProductRef(address, this.scope.maps);
    if (!at) return `Error: name the file with its map, e.g. ${this.scope.maps[0].ref}/docs/setup.md. The maps are ${this.scope.maps.map((m) => m.ref).join(', ')}.`;
    const page = this.scope.pages.get(productPageKey(at.map.id, at.path));
    if (page && offset === undefined) {
      this.opened.push(this.givePage(page));
      return page.text.length > READ_CHARS ? `${page.text.slice(0, READ_CHARS)}\n… (cut)` : page.text;
    }
    if (!this.scope.withRepo.has(at.map.id)) return `Error: ${at.map.ref} has no repository that can be read.`;
    const text = await readerRepoToolIo(at.map.id, provider).executeTool('read_repo_file', { path: at.path, ...(typeof offset === 'number' ? { offset } : {}) });
    if (text.startsWith('Error:')) return text;
    await this.giveFile(at.map.id, at.path);
    this.opened.push(this.address(at.map.id, at.path));
    return text;
  }

  async run(call: NormalizedToolCall, provider: ChatProvider): Promise<string> {
    const arg = (name: string) => (typeof call.args?.[name] === 'string' ? (call.args[name] as string).trim() : '');
    try {
      switch (call.name) {
        case 'search_wiki': {
          const pages = arg('query') ? this.bestPages(arg('query'), FULL_PAGES + MORE_PAGES) : [];
          return pages.map((p) => `- ${p.address} — ${p.title}${p.main ? ' (main page)' : ''}${p.snippet ? `: ${p.snippet}` : ''}`).join('\n') || 'No page matches these words.';
        }
        case 'read_doc':
        case 'read_repo_file':
          return await this.open(arg('path'), call.args?.offset, provider);
        case 'search_repo':
          return await this.searchCode(arg('query'), arg('map') || undefined, provider);
        case 'search_nodes':
          return await this.tickets(arg('query'), TICKETS_MAX);
        default:
          return `Error: "${call.name}" is not available here — this chat only reads (${TOOLS.map((t) => t.name).join(', ')}).`;
      }
    } catch (err) {
      return `Error: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
}

/** Answers on the stream and keeps the question. Never throws. */
export async function runProductAsk(ask: PreparedProductAsk, stream: ChatStream): Promise<void> {
  const { scope, question, history, userId } = ask;
  const { maps } = scope;
  const mapIds = maps.map((m) => m.id);
  const started = Date.now();
  const run = newChatRun();
  const reading = new Reading(scope);
  for (const a of history) for (const id of a.product!.mapIds) reading.used.add(id);
  const statusQuestion = isStatusQuestion(question);
  const readable = (args: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(args).map(([k, v]) => [k, typeof v === 'string' ? namedProductRefs(v, maps).replace(/`/g, '') : v]));

  const finish = async (end: { stepLimit?: boolean; stopped?: boolean; error?: string | null }): Promise<ProductAskAnswer> => {
    const parsed = productAnswer(run.answer, { productId: scope.product.id, maps, known: reading.known, read: reading.opened });
    const answer = run.answer ? productAnswerText(parsed) : '';
    const toolCalls = run.calls.map((c) => ({ name: c.name, args: readable(c.args) }));
    let outcome = readerAskOutcome(run.answer, end);
    // It named a doc it was never given.
    if (outcome === 'covered' && !parsed.coveredBy) outcome = 'answered';
    // A map the answer only names was used too: the model knew the names of all.
    const said = `${answer}\n${JSON.stringify(toolCalls)}`.toLowerCase();
    for (const m of maps) if (said.includes(m.name.toLowerCase())) reading.used.add(m.id);
    let docs: ProductAskAnswer['docs'] = null;
    if (outcome === 'answered') {
      docs = await planDocs(ask, run.answer, parsed, statusQuestion, [...reading.used]).catch((err) => {
        console.warn(`[product-ask] no docs plan on product ${scope.product.id}:`, err instanceof Error ? err.message : err);
        return null;
      });
    }
    if (docs?.mapId) reading.used.add(docs.mapId);

    const kept = await readerAsksDb
      .insertReaderAsk({
        mapId: null,
        product: { id: scope.product.id, mapIds: mapIds.filter((id) => reading.used.has(id)), sources: parsed.sources, docsMapId: docs?.state === 'adding' ? docs.mapId : null },
        userId,
        question,
        answer,
        outcome,
        toolCalls,
        steps: run.steps,
        error: end.error ?? null,
        provider: run.provider?.name ?? null,
        model: run.provider?.model ?? null,
        page: null,
        chapterId: null,
        durationMs: Date.now() - started,
        docs: docs?.state ?? null,
        docsNote: docs?.note ?? null,
      })
      .catch((err) => {
        console.warn(`[product-ask] could not keep an Ask on product ${scope.product.id}:`, err instanceof Error ? err.message : err);
        return null;
      });
    // In the background: the reader has the answer, the panel follows the doc change.
    if (kept && docs?.state === 'adding') void addAskToDocs(kept, { add: withSharedProvider(kept), ...(parsed.topic ? { topic: parsed.topic } : {}) });
    return {
      askId: kept?.id ?? null,
      body: parsed.body,
      unanswered: parsed.unanswered,
      sources: parsed.sources,
      coveredBy: parsed.coveredBy,
      stepLimit: run.stepLimit,
      docs: kept ? docs : null,
      notCovered: scope.notCovered,
    };
  };

  try {
    stream.send('maps', { maps });
    // A follow-up ("explain more") names its subject in the question before it.
    const about = [question, ...(history.length > 0 ? [history[history.length - 1].question] : [])].join(' ');
    const best = reading.bestPages(about, FULL_PAGES + MORE_PAGES);
    const status = statusQuestion ? await reading.tickets(question, TICKETS_MAX + 5) : null;
    const messages: NormalizedMessage[] = [
      ...history.flatMap((a): NormalizedMessage[] => [
        { role: 'user', content: a.question },
        { role: 'assistant', content: productRefsForModel(a.answer, maps), toolCalls: [] },
      ]),
      { role: 'user', content: question },
    ];
    const prompt = productAskPrompt({ product: scope.product.name, maps, pages: best.slice(0, FULL_PAGES), more: best.slice(FULL_PAGES), status, followUp: history.length > 0 });
    await runChatSteps(run, {
      stream,
      resolve: async () => resolveProviderForPolicy((await strictestPolicy(mapIds)).policy ?? 'none'),
      // An owner who tightens a policy while this runs is heard.
      check: async (provider) => {
        const now = await strictestPolicy(mapIds);
        if (now.leftOut.size > 0 || (now.policy === 'local' && consumerOf(provider) !== 'local')) throw new Error('The AI policy of a map changed while this was answered. Ask again.');
      },
      prompt: () => prompt,
      tools: () => TOOLS,
      messages,
      maxSteps: MAX_STEPS,
      lastStepRule: SHOWCASE_LAST_STEP_RULE,
      execute: async (call, provider) => {
        stream.send('tool_call', { id: call.id, label: showcaseToolLabel(call.name, readable(call.args ?? {})) });
        const result = await reading.run(call, provider);
        stream.send('tool_result', { id: call.id });
        return result;
      },
    });
    stream.send('answer', await finish({ stepLimit: run.stepLimit, stopped: stream.gone() }));
    stream.send('done', {});
  } catch (err) {
    const reason = stream.abortReason();
    run.answer = '';
    await finish({
      stopped: reason === 'client_disconnect',
      error: reason === 'client_disconnect' ? null : reason === 'timeout' ? 'AI_TIMEOUT' : (err instanceof Error ? err.message : String(err)).slice(0, 500),
    }).catch(() => {});
    stream.fail(err);
  }
}

// ── The answer into the docs of one map ───────────────────────────

/** Why the answer can't be written into this map's docs, whoever asks for it; null = it can. */
async function closedTo(mapId: string, usedMapIds: readonly string[]): Promise<string | null> {
  const closed = await permDb.notReadByAllOf(mapId, usedMapIds);
  return closed.length > 0 ? 'the answer also uses a map that not everyone who can read this one can open' : null;
}

async function planDocs(ask: PreparedProductAsk, raw: string, parsed: ReturnType<typeof productAnswer>, statusQuestion: boolean, used: string[]): Promise<ProductAskAnswer['docs']> {
  if (parsed.sources.length === 0 || !shouldAddAnswerToDocs(raw, 'answered', [], { statusQuestion: statusQuestion || parsed.sources.some((s) => s.kind === 'tickets') })) return null;
  const { scope, userId, question, history } = ask;
  const targets = productDocsTargets(parsed.sources, scope.mainPages).filter((id) => scope.withRepo.has(id));
  if (targets.length === 0) return null;
  const options = scope.maps.filter((m) => targets.includes(m.id)).map(({ id, name }) => ({ id, name }));
  if (options.length > 1) return { state: 'skipped', note: 'its sources are spread over several maps, so a person has to choose where it belongs', mapId: null, options };
  const [{ id: mapId }] = options;
  const closed = await closedTo(mapId, used);
  if (closed) return { state: 'skipped', note: closed, mapId: null, options: [] };
  const note = await autoDocsSkipReason(mapId, userId, parsed.topic ?? question, { followUp: history.length > 0 && !parsed.topic });
  return { state: note ? 'skipped' : 'adding', note, mapId, options };
}

/** addAnswerToDocs with a model every map the answer used allows: the topic comes from all of them. */
function withSharedProvider(ask: ReaderAsk): typeof addAnswerToDocs {
  return async (mapId, userId, input) => {
    const { mapIds } = ask.product!;
    const { policy, leftOut } = await strictestPolicy(mapIds);
    const provider = policy && leftOut.size === 0 ? await resolveProviderForPolicy(policy) : null;
    // Also asked per map: one that is gone allows nothing.
    if (!provider || (await mapsThatMayReach(mapIds, consumerOf(provider))).size < mapIds.length) {
      throw new AskDocsError(409, 'NO_AI', 'A map this answer used no longer allows an AI to work with it.');
    }
    return addAnswerToDocs(mapId, userId, input, { provider });
  };
}

/** "Add this to the docs" under an answer: the asker's own. `mapId` when they had to choose. */
export async function addProductAskToDocs(userId: string, productId: string, askId: string, chosen: unknown): Promise<DocChange> {
  const visible = await productMapIds(userId, productId);
  if (!(visible instanceof Set)) throw new WikiTopicError(404, 'PRODUCT_NOT_FOUND', visible.message);
  const ask = await readerAsksDb.getReaderAsk({ productId }, askId).catch(() => null);
  if (!ask || ask.userId !== userId) throw new WikiTopicError(404, 'NOT_FOUND', 'No such question');
  const { sources, mapIds } = ask.product!;
  const { topic } = parseShowcaseAnswer(ask.answer, []);
  if (ask.outcome !== 'answered' || sources.length === 0 || (!topic && sources.some((s) => s.kind === 'tickets'))) {
    throw new WikiTopicError(409, 'CONFLICT', 'There is nothing in this answer to add to the docs.');
  }
  if (ask.docs === 'adding' || ask.docs === 'added') throw new WikiTopicError(409, 'CONFLICT', 'This answer was added to the docs already.');
  const scope = await loadScope(userId, productId);
  const targets = productDocsTargets(sources, scope.mainPages).filter((id) => scope.withRepo.has(id));
  if (chosen !== undefined && !(typeof chosen === 'string' && targets.includes(chosen))) throw new WikiTopicError(400, 'VALIDATION_ERROR', 'mapId must be one of the maps offered for this answer');
  const target = (chosen as string | undefined) ?? (targets.length === 1 ? targets[0] : undefined);
  if (!target) throw new WikiTopicError(409, 'CONFLICT', targets.length > 1 ? 'Several maps could hold this: choose one (mapId).' : 'None of the maps it came from has a repository to write to.');
  const closed = await closedTo(target, mapIds);
  if (closed) throw new WikiTopicError(409, 'CONFLICT', `Not added: ${closed}.`);
  await readerAsksDb.updateReaderAskDocs(ask.id, { docs: 'adding', docsMapId: target });
  try {
    const change = await withSharedProvider(ask)(target, userId, { question: topic ?? ask.question });
    await readerAsksDb.updateReaderAskDocs(ask.id, { docs: 'added', docChangeId: change.id });
    return change;
  } catch (err) {
    await readerAsksDb.updateReaderAskDocs(ask.id, { docs: 'failed', docsNote: (err instanceof Error ? err.message : String(err)).slice(0, 500) }).catch(() => {});
    throw err;
  }
}

// ── The questions that were kept ──────────────────────────────────

const KEPT_MAX = 100;

/** The asker; else an admin of a map the answer used who can open every one of them. */
async function mayRead(ask: ReaderAsk, viewer: string, levels: Map<string, permDb.PermissionLevel | null>): Promise<boolean> {
  if (ask.userId === viewer) return true;
  const { mapIds } = ask.product!;
  for (const id of mapIds) if (!levels.has(id)) levels.set(id, await permDb.getPermission(id, viewer));
  return mapIds.every((id) => levels.get(id)) && mapIds.some((id) => levels.get(id) === 'admin');
}

export async function listProductAsks(viewer: string, productId: string): Promise<ReaderAsk[]> {
  const visible = await productMapIds(viewer, productId);
  if (!(visible instanceof Set)) throw new WikiTopicError(404, 'PRODUCT_NOT_FOUND', visible.message);
  const levels = new Map<string, permDb.PermissionLevel | null>();
  const out: ReaderAsk[] = [];
  for (const ask of await readerAsksDb.listReaderAsks({ productId }, { limit: 10 * KEPT_MAX })) {
    if (out.length < KEPT_MAX && (await mayRead(ask, viewer, levels))) out.push(ask);
  }
  return out;
}

/** One of them with its doc change; a 404 for anybody who may not see it. */
export async function getProductAsk(viewer: string, productId: string, askId: string): Promise<ReaderAsk & { docChange: DocChange | null }> {
  const ask = await readerAsksDb.getReaderAsk({ productId }, askId).catch(() => null);
  if (!ask || !(await mayRead(ask, viewer, new Map()))) throw new WikiTopicError(404, 'NOT_FOUND', 'No such question');
  const { docsMapId } = ask.product!;
  return { ...ask, docChange: ask.docChangeId && docsMapId ? await docChangesDb.getDocChange(docsMapId, ask.docChangeId) : null };
}
