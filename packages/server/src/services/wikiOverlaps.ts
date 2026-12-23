/**
 * Pages of a product's wiki that cover the same subject: found by the
 * owner's check, decided by a person, saved in the right order. The pure
 * rules and prompts are core wikiOverlaps.ts.
 *
 *   check  — over the pages the owner can open. Similar pages are picked by
 *            their words first; only those reach the model, a few at a time.
 *            One question holds pages of several maps, so the strictest AI
 *            policy among them decides the model for the whole run, and a
 *            map that allows no AI is left out.
 *   draft  — the texts a decision would save, for the person to read first.
 *            Stored nowhere.
 *   decide — "keep" is remembered. "main" and "merge" save each page in its
 *            own map's repo as `saveWikiEdit` does, so that map's approval
 *            setting holds. With "merge" the main page goes first, and the
 *            others stay as they are until its new text is live and read
 *            back. `advanceOverlaps` (a timer) goes on after an approval.
 *            What does not go through opens the group again with the reason.
 *            No page is ever deleted.
 *
 * Access: a group, and which page is the main page of which, is shown only
 * to people who can open every page named. Saving needs edit on each map that
 * is changed, asked again right before each save.
 *
 * What readers must not learn: text of a page that is hidden from them never
 * goes into one they see, and a page they see is never shortened in favour of
 * a hidden one. The text of a shortened page is read by everyone who can open
 * it, also by people without access to the main page's map: across maps its
 * link carries only the decision's id, never a title or a path.
 */
import { eq } from 'drizzle-orm';
import {
  addToWikiPage,
  changedMaterially,
  movedLinks,
  overlapClusters,
  parseWikiOverlapAdditions,
  parseWikiOverlapReply,
  parseWikiOverlapSummary,
  productPageKey,
  readerScanReason,
  relativeDocLink,
  shortWikiPage,
  textSketch,
  wikiOverlapMergeMessage,
  wikiOverlapMessage,
  wikiOverlapSummaryMessage,
  wikiTitle,
  WIKI_OVERLAP_CLUSTERS_MAX,
  WIKI_OVERLAP_DRAFT_CHARS,
  WIKI_OVERLAP_MERGE_PROMPT,
  WIKI_OVERLAP_SUMMARY_PROMPT,
  WIKI_OVERLAP_SYSTEM_PROMPT,
  type WikiOverlapDraft,
  type WikiOverlapDraftChange,
  type WikiOverlapGroup,
  type WikiOverlaps,
  type WikiPageRef,
} from '@mindblown/core';
import { AiPolicyError, resolveProviderForPolicy, strictestPolicy } from '../ai/policy.js';
import type { ChatProvider } from '../ai/providers/types.js';
import { db as pg } from '../db/connection.js';
import { listProductMapIds } from '../db/products.js';
import { maps, type StoredOverlapChange } from '../db/schema.js';
import * as db from '../db/wikiOverlaps.js';
import { broadcast } from '../ws.js';
import { prState } from './docPrInbox.js';
import { loadProductWiki, type LoadedProductWiki } from './productWiki.js';
import { isReader } from './readerVisibility.js';
import { forgetRepoTree, readerGateForMap, readRepoDoc, RepoDocsError } from './repoDocs.js';
import { saveWikiEdit } from './wikiEdits.js';
import { FRONTEND_URL } from './wikiPublish.js';
import { WikiTopicError } from './wikiTopics.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AI_TIMEOUT_MS = 120_000;
/** How long the forge's word on a waiting page is trusted. */
const PR_TTL_MS = 15_000;

const invalid = (message: string) => new WikiTopicError(400, 'VALIDATION_ERROR', message);
const conflict = (message: string) => new WikiTopicError(409, 'CONFLICT', message);
const keyOf = (p: WikiPageRef) => productPageKey(p.mapId, p.path);
const refOf = ({ mapId, path }: WikiPageRef): WikiPageRef => ({ mapId, path });

// ── The pages this person can open ────────────────────────────────

interface Page extends WikiPageRef {
  title: string;
  /** The page's own heading: what the AI compares. `title` can be a sidebar name many maps share ("Overview"). */
  heading: string;
  mapName: string;
  canEdit: boolean;
  archived: boolean;
  sha: string;
  text: string;
  /** Why readers don't see it; known for pages of maps this person can edit. */
  readerHidden?: string;
  /** The file itself: two maps can be connected to one repo. */
  file: string;
}

async function load(productId: string, userId: string): Promise<{ wiki: LoadedProductWiki; pages: Map<string, Page>; isOwner: boolean }> {
  const wiki = await loadProductWiki(userId, productId);
  if ('status' in wiki) throw new WikiTopicError(404, 'PRODUCT_NOT_FOUND', wiki.message);
  const pages = new Map<string, Page>();
  for (const { map, data } of wiki.read) {
    for (const p of data.pages) {
      const doc = data.docs.get(p.path);
      const text = data.texts.get(p.path);
      if (!doc || text == null) continue;
      pages.set(keyOf(p), {
        ...refOf(p),
        title: p.title,
        heading: wikiTitle(p.path, text),
        mapName: map.name,
        canEdit: data.canEdit,
        archived: !!map.archivedAt,
        sha: doc.sha,
        text,
        ...(doc.readerHidden ? { readerHidden: doc.readerHidden } : {}),
        file: `${data.repoUrl.toLowerCase()}/${p.path}`,
      });
    }
  }
  return { wiki, pages, isOwner: wiki.product.ownerId === userId };
}

async function changed(mapIds: Iterable<string>): Promise<void> {
  for (const id of new Set(mapIds)) broadcast(id, { type: 'docs:updated' });
}

async function ask(provider: ChatProvider, systemPrompt: string, text: string, maxTokens: number, interactive: boolean): Promise<string> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), AI_TIMEOUT_MS);
  try {
    return await provider.complete({ systemPrompt, parts: [{ text }], format: 'json', temperature: 0, maxTokens, signal: abort.signal, ...(interactive ? { interactive } : {}) });
  } finally {
    clearTimeout(timer);
  }
}

async function providerFor(policy: 'any' | 'local'): Promise<ChatProvider> {
  try {
    return await resolveProviderForPolicy(policy);
  } catch (err) {
    if (err instanceof AiPolicyError) throw err;
    throw new WikiTopicError(503, 'AI_UNAVAILABLE', 'No AI is set up on this server.');
  }
}

// ── The list ──────────────────────────────────────────────────────

export async function getWikiOverlaps(productId: string, userId: string): Promise<WikiOverlaps> {
  const { wiki, pages, isOwner } = await load(productId, userId);
  const [check, stored] = await Promise.all([db.getCheck(productId), db.listGroups(productId)]);
  const names = new Map([...wiki.read.map(({ map }): [string, string] => [map.id, map.name]), ...wiki.missing.map((m): [string, string] => [m.id, m.name])]);
  const opens = (list: WikiPageRef[]) => list.every((p) => pages.has(keyOf(p)));
  const groups = stored
    .filter((g) => !g.settled && opens(g.pages))
    .map((g): WikiOverlapGroup => ({
      id: g.id,
      pages: g.pages.map((ref) => {
        const { mapId, path, title, mapName, canEdit, readerHidden } = pages.get(keyOf(ref))!;
        return { mapId, path, title, mapName, canEdit, ...(readerHidden ? { readerHidden } : {}) };
      }),
      about: g.about && opens(g.aboutFrom) ? g.about : null,
      problem: g.problem,
      running:
        g.decision === 'main' || g.decision === 'merge'
          ? { decision: g.decision, main: g.main!, changes: g.changes.map(({ mapId, path, role, state, pr, reason }) => ({ mapId, path, role, state, pr, reason })) }
          : null,
    }));
  return {
    check: {
      status: check?.status ?? 'never',
      finishedAt: check?.finishedAt?.toISOString() ?? null,
      error: check?.error ?? null,
      leftOut: (check?.leftOut ?? []).flatMap((id) => (names.has(id) ? [{ id, name: names.get(id)! }] : [])),
      localOnly: check?.localOnly ?? false,
      notAsked: check?.notAsked ?? 0,
    },
    canCheck: isOwner,
    groups,
  };
}

// ── The check ─────────────────────────────────────────────────────

const checks = new Map<string, Promise<void>>();

/** Test seam: the check that runs for this product has ended. */
export const _overlapCheckEnded = (productId: string): Promise<void> => checks.get(productId) ?? Promise.resolve();

/** Starts it and answers at once; it runs for minutes on a large wiki. */
export async function startWikiOverlapCheck(productId: string, userId: string): Promise<WikiOverlaps> {
  const { wiki, pages, isOwner } = await load(productId, userId);
  if (!isOwner) throw new WikiTopicError(403, 'FORBIDDEN', "Only the product's owner can start the check.");
  const mapIds = [...new Set([...pages.values()].map((p) => p.mapId))];
  if (mapIds.length === 0) throw conflict('This wiki has no pages to compare.');
  const { policy, leftOut } = await strictestPolicy(mapIds);
  if (!policy) throw new AiPolicyError('none', 'The AI policy of every map in this product allows no AI, so there is nothing to compare.');
  const provider = await providerFor(policy);
  if (!(await db.startCheck(productId, { leftOut: [...leftOut], localOnly: policy === 'local' }))) throw conflict('The check is running already.');

  const run = runCheck(productId, wiki, [...pages.values()].filter((p) => !leftOut.has(p.mapId)), policy, provider)
    .catch(async (err) => {
      console.warn(`[wiki] overlap check of product ${productId} failed:`, err instanceof Error ? err.message : err);
      const error = err instanceof WikiTopicError ? err.message : 'The check did not finish. Try again later.';
      await db.finishCheck(productId, { status: 'failed', error }).catch(() => {});
    })
    .then(async () => changed(await listProductMapIds(productId)))
    .catch((err) => console.warn('[wiki] overlap check:', err))
    .finally(() => checks.delete(productId));
  checks.set(productId, run);
  return getWikiOverlaps(productId, userId);
}

async function runCheck(productId: string, wiki: LoadedProductWiki, all: Page[], policy: 'any' | 'local', provider: ChatProvider): Promise<void> {
  // One file seen through two maps is one page, not an overlap.
  const pages = new Map([...new Map([...all].reverse().map((p) => [p.file, p])).values()].reverse().map((p) => [keyOf(p), p]));
  const mapIds = [...new Set([...pages.values()].map((p) => p.mapId))];
  const productMaps = [...wiki.read.map(({ map }) => map.id), ...wiki.missing.map((m) => m.id)];

  const clusters = overlapClusters(
    [...pages.values()].map((p) => ({ key: keyOf(p), title: p.heading, text: p.text })),
    await decidedPairs(productId, productMaps, pages),
  );
  const asked = clusters.slice(0, WIKI_OVERLAP_CLUSTERS_MAX);
  let failed = 0;
  const found: Array<{ keys: string[]; about: string; from: string[] }> = [];
  for (const cluster of asked) {
    // An owner who tightens a policy while this runs is heard.
    const now = await strictestPolicy(mapIds);
    if (now.leftOut.size > 0 || now.policy !== policy) throw conflict('An AI policy changed during the check. Start it again.');
    const inputs = cluster.map((key) => ({ key, title: pages.get(key)!.heading, text: pages.get(key)!.text }));
    const reply = await ask(provider, WIKI_OVERLAP_SYSTEM_PROMPT, wikiOverlapMessage(inputs), 700, false).then(
      (raw) => parseWikiOverlapReply(raw, cluster),
      (err) => {
        console.warn(`[wiki] overlap question for product ${productId} failed:`, err instanceof Error ? err.message : err);
        return null;
      },
    );
    if (reply) found.push(...reply.map((g) => ({ ...g, from: cluster })));
    else failed++;
  }
  if (asked.length > 0 && failed === asked.length) throw new WikiTopicError(502, 'AI_FAILED', 'The AI gave no usable answer. Try again later.');

  // Read again: somebody may have decided while the AI was working.
  const settled = await decidedPairs(productId, productMaps, pages);
  const seen = new Set<string>();
  const groups = found.filter(({ keys }) => {
    const id = [...keys].sort().join('\n');
    if (seen.has(id) || keys.every((a, i) => keys.slice(i + 1).every((b) => settled(a, b)))) return false;
    seen.add(id);
    return true;
  });
  const refs = (keys: string[]) => keys.map((k) => refOf(pages.get(k)!));
  await db.replaceOpenGroups(productId, groups.map((g) => ({ pages: refs(g.keys), about: g.about, aboutFrom: refs(g.from) })));
  await db.finishCheck(productId, { status: 'done', notAsked: clusters.length - asked.length + failed });
}

/** Two pages nobody needs to be asked about: one covers the other, their change is under way, or a person kept both and neither changed much since. */
async function decidedPairs(productId: string, mapIds: string[], pages: Map<string, Page>): Promise<(a: string, b: string) => boolean> {
  const [links, groups] = await Promise.all([db.mainPagesIn(mapIds), db.listGroups(productId)]);
  const mainOf = new Map(links.map((l) => [productPageKey(l.mapId, l.docPath), productPageKey(l.mainMapId, l.mainPath)]));
  const sketches = new Map<string, number[]>();
  const same = (key: string, before: number[] | undefined) => {
    if (!before || !pages.has(key)) return false;
    if (!sketches.has(key)) sketches.set(key, textSketch(pages.get(key)!.text));
    return !changedMaterially(before, sketches.get(key)!);
  };
  const decided = groups
    .filter((g) => g.decision === 'keep' || (g.decision && !g.settled))
    .map((g) => new Set(g.pages.map(keyOf).filter((k) => g.decision !== 'keep' || same(k, g.sketches[k]))));
  const top = (key: string) => mainOf.get(key) ?? key;
  return (a, b) => top(a) === top(b) || decided.some((g) => g.has(a) && g.has(b));
}

// ── Drafts ────────────────────────────────────────────────────────

interface Choice {
  group: db.OverlapGroup;
  main: Page;
  covered: Page[];
  leftOut: Page[];
}

async function openGroup(productId: string, groupId: string, pages: Map<string, Page>): Promise<db.OverlapGroup> {
  const group = UUID.test(groupId) ? (await db.listGroups(productId)).find((g) => g.id === groupId) : undefined;
  // The same answer for a group that names a page this person can't open.
  if (!group || group.decision || !group.pages.every((p) => pages.has(keyOf(p)))) {
    throw new WikiTopicError(404, 'NOT_FOUND', 'This group no longer waits for a decision, or there is no such group.');
  }
  return group;
}

const isRef = (v: unknown): v is WikiPageRef => !!v && typeof (v as WikiPageRef).mapId === 'string' && typeof (v as WikiPageRef).path === 'string';

/** The chosen pages, once this person may change them and no hidden text would get out. */
function choose(group: db.OverlapGroup, pages: Map<string, Page>, decision: 'main' | 'merge', main: unknown, covered: unknown): Choice {
  const inGroup = new Set(group.pages.map(keyOf));
  const pick = (v: unknown): Page => {
    if (!isRef(v) || !inGroup.has(keyOf(v))) throw invalid('main and the other pages must be pages of this group ({ mapId, path })');
    return pages.get(keyOf(v))!;
  };
  const m = pick(main);
  if (covered !== undefined && !Array.isArray(covered)) throw invalid('covered must be a list of pages');
  const others = [...new Set(((covered as unknown[] | undefined) ?? group.pages).map(pick))].filter((p) => p !== m);
  if (others.length === 0) throw invalid('At least one other page must be covered by the main page');

  for (const p of decision === 'merge' ? [m, ...others] : others) {
    if (!p.canEdit) throw new WikiTopicError(403, 'FORBIDDEN', `You need edit permission on the map "${p.mapName}" to change "${p.title}".`);
    if (p.archived) throw new WikiTopicError(409, 'ARCHIVED', `The map "${p.mapName}" is archived.`);
  }
  return { group, main: m, covered: others, leftOut: group.pages.map((p) => pages.get(keyOf(p))!).filter((p) => p !== m && !others.includes(p)) };
}

/** Why a page is hidden from the readers of its map, whoever asks. */
const hiddenFromReaders = async (p: WikiPageRef): Promise<string | null> => (await readerGateForMap(p.mapId, null)).hiddenReason(p.path);

async function checkHidden(decision: 'main' | 'merge', main: Page, covered: Page[]): Promise<void> {
  const mainHidden = await hiddenFromReaders(main);
  for (const p of covered) {
    const hidden = await hiddenFromReaders(p);
    if (mainHidden && !hidden) throw conflict(`People who can only view the map do not see "${main.title}" (${mainHidden}), but they see "${p.title}". Choose a main page they can open.`);
    if (decision === 'merge' && hidden && !mainHidden) {
      throw conflict(`People who can only view the map do not see "${p.title}" (${hidden}). Its text must not go into "${main.title}", which they see. Choose "Main page" without merging, or leave this page out.`);
    }
  }
}

/** The covered page's line about its main page. `mark` is the part that must be in the saved text. */
function mainLine(productId: string, groupId: string, main: Page, covered: Page): { line: string; mark: string } {
  if (main.mapId === covered.mapId) {
    const mark = `](${relativeDocLink(covered.path, main.path)})`;
    return { line: `**Main page:** [${main.title.replace(/[[\]]/g, '')}${mark}`, mark };
  }
  const url = `${FRONTEND_URL()}/?${new URLSearchParams({ product: productId, tab: 'wiki', main: groupId })}`;
  // An address inside the network would hide the page from readers (the reader rules' text scan).
  if (readerScanReason(url)) {
    const mark = "The full text is on this subject's main page, in another wiki of the same product. MindBlown shows the link above this page.";
    return { line: mark, mark };
  }
  return { line: `**Main page:** [open it in MindBlown](${url})`, mark: `](${url})` };
}

export async function draftWikiOverlap(productId: string, userId: string, groupId: string, input: { decision?: unknown; main?: unknown; covered?: unknown }): Promise<WikiOverlapDraft> {
  const { decision } = input;
  if (decision !== 'main' && decision !== 'merge') throw invalid('decision must be "main" or "merge" ("keep" changes no text)');
  const { pages } = await load(productId, userId);
  const { main, covered } = choose(await openGroup(productId, groupId, pages), pages, decision, input.main, input.covered);
  await checkHidden(decision, main, covered);
  const involved = [main, ...covered];
  const { policy, leftOut } = await strictestPolicy([...new Set(involved.map((p) => p.mapId))]);
  if (leftOut.size > 0 || !policy) {
    throw new AiPolicyError('none', `The AI policy of "${involved.find((p) => leftOut.has(p.mapId))?.mapName}" allows no AI, so there is no draft. Edit the pages by hand.`);
  }
  const provider = await providerFor(policy);
  const long = (decision === 'merge' ? involved : covered).find((p) => p.text.length > WIKI_OVERLAP_DRAFT_CHARS);
  if (long) throw conflict(`"${long.title}" is too long for a draft: part of it could get lost. Edit the pages by hand.`);

  const answer = async <T>(prompt: string, message: string, maxTokens: number, read: (raw: string) => T | null): Promise<T> => {
    const raw = await ask(provider, prompt, message, maxTokens, true).catch((err) => {
      console.warn(`[wiki] overlap draft for product ${productId} failed:`, err instanceof Error ? err.message : err);
      throw new WikiTopicError(502, 'AI_FAILED', 'The AI did not answer. Try again later.');
    });
    const value = read(raw);
    if (value === null) throw new WikiTopicError(502, 'AI_FAILED', 'The AI gave no usable answer. Try again.');
    return value;
  };
  const draft = (p: Page, role: 'main' | 'covered', after: string): WikiOverlapDraftChange => ({ ...refOf(p), title: p.title, mapName: p.mapName, role, baseSha: p.sha, before: p.text, after });

  const changes: WikiOverlapDraftChange[] = [];
  const notes: string[] = [];
  if (decision === 'merge') {
    let text = main.text;
    let dropped = 0;
    for (const p of covered) {
      const additions = await answer(WIKI_OVERLAP_MERGE_PROMPT, wikiOverlapMergeMessage({ title: main.heading, text }, { title: p.heading, text: p.text }), 1_000 + Math.ceil(p.text.length / 2), parseWikiOverlapAdditions);
      text = addToWikiPage(text, additions.map((a) => {
        const moved = movedLinks(a.text, p.path, p.mapId === main.mapId ? main.path : null);
        dropped += moved.dropped;
        return { ...a, text: moved.text };
      }));
    }
    changes.push(draft(main, 'main', text));
    if (text === main.text) notes.push('The AI found nothing that only the other pages say, so the main page stays as it is.');
    if (dropped > 0) notes.push(`${dropped} link${dropped === 1 ? '' : 's'} or picture${dropped === 1 ? '' : 's'} would not work on the main page: only the words were taken over.`);
    if (covered.some((p) => p.mapId !== main.mapId)) notes.push(`Everyone who can open "${main.title}" in the map "${main.mapName}" will read what is added.`);
  } else {
    notes.push('What only the shortened pages say is not taken over. Choose "Merge" to bring it into the main page first.');
  }
  for (const p of covered) {
    const summary = await answer(WIKI_OVERLAP_SUMMARY_PROMPT, wikiOverlapSummaryMessage({ title: p.heading,text: p.text }), 600, parseWikiOverlapSummary);
    changes.push(draft(p, 'covered', shortWikiPage(p.text, p.title, summary, mainLine(productId, groupId, main, p).line)));
  }
  return { changes, notes };
}

// ── The decision ──────────────────────────────────────────────────

/**
 * `changes`: the texts as the person approved them, each with the `baseSha`
 * it was written from. "main": one per covered page. "merge": also one for
 * the main page. Pages of the group without a change stay as they are and
 * are remembered as no overlap.
 */
export async function decideWikiOverlap(
  productId: string,
  by: { userId: string; webSession: boolean },
  groupId: string,
  input: { decision?: unknown; main?: unknown; changes?: unknown },
): Promise<WikiOverlaps> {
  const { decision } = input;
  if (decision !== 'main' && decision !== 'merge' && decision !== 'keep') throw invalid('decision must be "main", "merge" or "keep"');
  const taken = () => conflict('Somebody else decided this group in the meantime.');

  if (decision === 'keep') {
    const { pages, isOwner } = await load(productId, by.userId);
    const group = await openGroup(productId, groupId, pages);
    const own = group.pages.map((p) => pages.get(keyOf(p))!);
    const locked = own.find((p) => !p.canEdit);
    if (!isOwner && locked) throw new WikiTopicError(403, 'FORBIDDEN', `You need edit permission on the map "${locked.mapName}" to decide this.`);
    const sketches = Object.fromEntries(own.map((p) => [keyOf(p), textSketch(p.text)]));
    if (!(await db.decideGroup(group.id, { decision, decidedBy: by.userId, webSession: by.webSession, main: null, changes: [], sketches, settled: true }))) throw taken();
    return getWikiOverlaps(productId, by.userId);
  }

  if (!Array.isArray(input.changes)) throw invalid('changes is a required list of { mapId, path, baseSha, text }');
  const texts = new Map<string, { baseSha: string; text: string }>();
  for (const c of input.changes as unknown[]) {
    const { baseSha, text } = (c ?? {}) as { baseSha?: unknown; text?: unknown };
    if (!isRef(c) || typeof baseSha !== 'string' || typeof text !== 'string' || !text.trim()) throw invalid('Each change needs mapId, path, baseSha and text');
    texts.set(keyOf(c), { baseSha, text });
  }
  if (!isRef(input.main)) throw invalid('main is required: { mapId, path }');
  const mainKey = keyOf(input.main);
  if (decision === 'merge' && !texts.has(mainKey)) throw invalid('A merge needs the new text of the main page too');
  if (decision === 'main' && texts.has(mainKey)) throw invalid('"main" does not change the main page; use "merge" for that');

  // Judged against the branches as they are now.
  for (const id of new Set((input.changes as WikiPageRef[]).map((c) => c.mapId))) forgetRepoTree(id);
  const { pages } = await load(productId, by.userId);
  const { group, main, covered, leftOut } = choose(
    await openGroup(productId, groupId, pages),
    pages,
    decision,
    input.main,
    (input.changes as WikiPageRef[]).filter((c) => keyOf(c) !== mainKey),
  );
  await checkHidden(decision, main, covered);
  const change = (p: Page, role: 'main' | 'covered'): StoredOverlapChange => {
    const { baseSha, text } = texts.get(keyOf(p))!;
    if (p.sha !== baseSha) throw conflict(`"${p.title}" changed since the draft was written. Ask for a new draft.`);
    const { line, mark } = mainLine(productId, group.id, main, p);
    return { ...refOf(p), role, baseSha, text: role === 'main' || text.includes(mark) ? text : `${text.trimEnd()}\n\n${line}\n`, state: 'queued', pr: null, reason: null };
  };
  const changes = [...(decision === 'merge' ? [change(main, 'main')] : []), ...covered.map((p) => change(p, 'covered'))];
  if (!(await db.decideGroup(group.id, { decision, decidedBy: by.userId, webSession: by.webSession, main: refOf(main), changes, sketches: {}, settled: false }))) throw taken();
  if (leftOut.length > 0) {
    const kept = [main, ...leftOut];
    await db.insertKept(productId, kept.map(refOf), Object.fromEntries(kept.map((p) => [keyOf(p), textSketch(p.text)])), by.userId);
  }
  // With "merge" the main page does not cover the others before its new text is live.
  if (decision === 'main') await db.setMainPage(group.id, refOf(main), covered.map(refOf));
  await advance(group.id);
  return getWikiOverlaps(productId, by.userId);
}

/** The page stands on its own again. Its text stays as it is. */
export async function removeWikiMainPage(productId: string, userId: string, input: { mapId?: unknown; path?: unknown }): Promise<void> {
  const { pages } = await load(productId, userId);
  const page = isRef(input) ? pages.get(keyOf(input)) : undefined;
  const none = () => new WikiTopicError(404, 'NOT_FOUND', 'This page has no main page.');
  if (!page) throw none();
  if (!page.canEdit) throw new WikiTopicError(403, 'FORBIDDEN', `You need edit permission on the map "${page.mapName}".`);
  if (!(await db.removeMainPage(refOf(page)))) throw none();
  await changed([page.mapId]);
}

// ── Saving, one page after the other ──────────────────────────────

/** Goes on with every decision whose changes are not all live. Called on a timer (index.ts). */
export async function advanceOverlaps(): Promise<void> {
  for (const id of await db.unfinishedGroupIds()) {
    await advance(id).catch((err) => console.warn(`[wiki] overlap ${id} could not go on:`, err instanceof Error ? err.message : err));
  }
}

async function advance(id: string): Promise<void> {
  const g = await db.claimGroup(id);
  if (!g) return;
  try {
    await step(g);
  } finally {
    await db.updateGroup(id, { busyUntil: null });
    await changed(g.pages.map((p) => p.mapId));
  }
}

async function step(g: db.OverlapGroup): Promise<void> {
  const main = g.changes.find((c) => c.role === 'main');
  const covered = g.changes.filter((c) => c.role === 'covered');
  if (main) {
    await saveOne(g, main);
    if (main.state === 'waiting') return;
    if (main.state === 'failed') return reopen(g, `The main page was not changed, so the other pages were left as they are. ${main.reason}`);
  }
  if (covered.some((c) => c.state === 'queued')) {
    const problem = await mainPageProblem(g.main!, main?.text ?? null);
    if (problem) {
      // The forge may still answer with the page from before the merge: look once more later.
      if (main && !main.unconfirmed) {
        main.unconfirmed = true;
        return db.updateGroup(g.id, { changes: g.changes });
      }
      return reopen(g, `${problem} The other pages were left as they are.`);
    }
    if (main && covered.every((c) => c.state === 'queued')) await db.setMainPage(g.id, g.main!, covered.map(refOf));
  }
  for (const c of covered) await saveOne(g, c);
  if (covered.some((c) => c.state === 'waiting')) return;
  const failed = covered.filter((c) => c.state === 'failed');
  if (failed.length > 0) return reopen(g, failed.map((c) => `${c.path} was left as it is: ${c.reason}`).join(' '));
  await db.updateGroup(g.id, { settled: true });
}

/** Whether the main page is there as approved: nothing may be shortened before. `text`: what was saved, line by line. */
async function mainPageProblem(main: WikiPageRef, text: string | null): Promise<string | null> {
  forgetRepoTree(main.mapId);
  let live: string;
  try {
    live = (await readRepoDoc(main.mapId, main.path)).text;
  } catch (err) {
    return `The main page could not be read${err instanceof RepoDocsError ? `: ${err.message}.` : '.'}`;
  }
  if (text === null) return null;
  const lines = new Set(live.split('\n').map((l) => l.trim()));
  return text.split('\n').every((l) => lines.has(l.trim())) ? null : 'The main page does not hold the approved text.';
}

/** Save a queued page, or see what became of one that waits. */
async function saveOne(g: db.OverlapGroup, c: StoredOverlapChange): Promise<void> {
  const set = async (state: StoredOverlapChange['state'], reason: string | null, pr = c.pr) => {
    Object.assign(c, { state, reason, pr });
    await db.updateGroup(g.id, { changes: g.changes });
  };
  if (c.state === 'waiting') {
    const now = await prState(c.mapId, c.pr!.number, Date.now(), PR_TTL_MS);
    if (now.state === 'merged') await set('live', null);
    else if (now.state === 'closed') await set('failed', 'Its change was closed without going live.');
    return;
  }
  if (c.state !== 'queued') return;
  const refused = await saveRefusal(g, c);
  if (refused) return set('failed', refused);
  try {
    // The message is in the page's own repo: it names no page of another one.
    const message = c.role === 'main' ? `docs: add to ${c.path} what other pages on its subject say` : `docs: shorten ${c.path}, its main page has the full text`;
    const res = await saveWikiEdit(c.mapId, { path: c.path, text: c.text, baseSha: c.baseSha, message }, { userId: g.decidedBy!, webSession: g.webSession });
    await set(res.live ? 'live' : 'waiting', res.live ? null : res.reason ?? null, res.pullRequest);
  } catch (err) {
    if (err instanceof RepoDocsError && err.code === 'NO_CHANGE') return set('live', null);
    if (!(err instanceof RepoDocsError)) console.error(`[wiki] saving ${c.path} on map ${c.mapId} for overlap ${g.id} failed:`, err);
    await set('failed', err instanceof RepoDocsError ? `${err.message}.` : 'It could not be saved.');
  }
}

/** The rules of the decision, asked again: hours may lie between it and this save. */
async function saveRefusal(g: db.OverlapGroup, c: StoredOverlapChange): Promise<string | null> {
  if (!g.decidedBy || (await isReader(c.mapId, g.decidedBy))) return 'The person who decided this can no longer edit the map.';
  const [map] = await pg.select({ archivedAt: maps.archivedAt }).from(maps).where(eq(maps.id, c.mapId));
  if (!map || map.archivedAt) return 'The map is archived.';
  if (c.role === 'covered' && (await hiddenFromReaders(g.main!)) && !(await hiddenFromReaders(c))) return 'People who can only view the map no longer see the main page.';
  return null;
}

/** Back to the person, with what is left to decide. */
async function reopen(g: db.OverlapGroup, problem: string): Promise<void> {
  const covered = g.changes.filter((c) => c.role === 'covered');
  const [live, open] = [covered.filter((c) => c.state === 'live'), covered.filter((c) => c.state !== 'live')];
  for (const c of open) await db.removeMainPage(refOf(c), g.id);
  await db.reopenGroup(g, { done: live.length > 0 ? [g.main!, ...live].map(refOf) : null, open: [g.main!, ...open].map(refOf), problem: problem.trim() });
}
