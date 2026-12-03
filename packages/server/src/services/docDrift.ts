/**
 * Doc-drift sweep (map setting `docDriftSweep`, opt-in): repo docs drift
 * from the code and nobody notices until a newcomer is misled. Once a week
 * — and on demand — this job lists the repo's markdown docs (list_docs)
 * and, for each, asks the map's AI to check the doc's factual claims
 * against the code with the read-only repo tools (read_repo_file,
 * search_repo). The AI answers only concrete contradictions, each with the
 * file that shows it.
 *
 *   stale doc   → ONE ticket on the map ("Docs: README.md describes Clerk
 *                 and Stripe; the code uses Keycloak …"), the contradictions
 *                 and evidence as its brief, tagged `doc-drift`, reported by
 *                 the map's owner — so the map's fleet fixes it
 *   open ticket → the doc is not checked again until that ticket is done
 *   clean doc   → nothing
 *
 * Evidence is checked: a contradiction whose files are not in the repo is
 * dropped (a model that invents a path invents the finding too).
 *
 * Caps per run: MAX_DOCS docs (the ones checked longest ago first, so a
 * large repo is covered over several weeks), MAX_STEPS tool turns and
 * DOC_TOKEN_BUDGET tokens per doc, RUN_TOKEN_BUDGET for the run. The map's
 * AI policy applies: `none` = no run; `local` = the local model only, and
 * the repo tools refuse any other consumer.
 *
 * The run checks the map's published showcase too (Showcase 14,
 * services/showcaseFreshness.ts checkShowcaseForSweep): each chapter and
 * published dive against the code, the ones checked longest ago first —
 * still true → confirmed at the branch head, drifted → flagged for the
 * owner's review. With a showcase to check, the docs get DOCS_SHARE of the
 * run's token budget and the showcase the rest.
 *
 * Every run is stored (db/docDriftRuns.ts) — the docs and showcase sections
 * it looked at and what came of each — so the owner sees what was checked.
 */
import {
  buildIsDonePredicate,
  CODE_OVER_COMMENTS_RULE,
  DOC_DRIFT_INTERVAL_DAYS,
  DOC_DRIFT_TAG,
  docDriftTicketBrief,
  docDriftTicketTitle,
  userReporter,
  type DocDriftContradiction,
  type DocDriftDocResult,
  type DocDriftEvidence,
  type DocDriftRun,
  type Node as CoreNode,
} from '@mindblown/core';
import { repoCodeTools, type ToolBackend, type ToolSpec } from '@mindblown/tool-kit';
import * as mapDb from '../db/maps.js';
import * as nodeDb from '../db/nodes.js';
import * as runsDb from '../db/docDriftRuns.js';
import { recordEvent } from '../db/events.js';
import { consumerOf, getMapAiPolicy, resolveProviderForMap } from '../ai/policy.js';
import type { ChatProvider, NormalizedMessage, NormalizedToolCall } from '../ai/providers/types.js';
import { listRepoDocs, readRepoDoc, snapshot } from './repoDocs.js';
import { readRepoFile, searchRepo } from './repoCode.js';
import { checkShowcaseForSweep, headCommit, publishedShowcaseSections } from './showcaseFreshness.js';
import { broadcast } from '../ws.js';

/** Docs checked per run. */
export const MAX_DOCS = 6;
/** Tool turns per doc before the model must answer. */
export const MAX_STEPS = 10;
/** Rough tokens (chars / 4) one doc may use before the model must answer. */
export const DOC_TOKEN_BUDGET = 60_000;
/** Rough tokens one run may use; the docs after it are skipped. */
export const RUN_TOKEN_BUDGET = 200_000;
/** The docs' share of RUN_TOKEN_BUDGET when the map has a published showcase to check; the showcase gets the rest. */
export const DOCS_SHARE = 0.5;
/** Doc text handed to the model; longer docs are cut. */
const DOC_TEXT_MAX = 30_000;
/** Contradictions kept per doc. */
const MAX_CONTRADICTIONS = 10;
const TURN_TIMEOUT_MS = 3 * 60 * 1000;
const DAY_MS = 86_400_000;
const FRONTEND_URL = process.env.FRONTEND_URL ?? 'http://localhost:5180';

/** The doc's page in the map's Wiki tab — where the ticket sends the reader, not the forge (Wiki 5/5). */
export function wikiPageUrl(mapId: string, path: string): string {
  return `${FRONTEND_URL.replace(/\/+$/, '')}/?map=${mapId}&view=wiki&page=${encodeURIComponent(path)}`;
}

/** Not docs about the code: changelogs, licences, templates, vendored trees. */
const NOT_CHECKED = /(^|\/)(node_modules|vendor|third_party|\.github)\/|(^|\/)(CHANGELOG|CHANGES|HISTORY|LICEN[CS]E|COPYING|CODE_OF_CONDUCT|SECURITY)[^/]*$/i;

export const DOC_DRIFT_SYSTEM_PROMPT = `You check one markdown document of a software repository against the repository's code. Docs drift: they keep describing a service, library, command, config key, file, endpoint or behaviour the code no longer has.

You get the document. Use the tools to check its factual claims about the code: search_repo finds where something is (or that it is not), read_repo_file reads a file. Check the claims that matter to a reader — what the project uses (services, providers, frameworks), how to run, build, configure and deploy it, what files, commands, endpoints, env variables and features exist. Skip plans, roadmaps, opinions and history: a doc may say what is planned.

${CODE_OVER_COMMENTS_RULE} So a doc's number, range or "every X does Y" claim is checked against the code that enforces it; a code comment saying the same is no evidence that it is true, and a code comment is never the evidence for a contradiction either.

Report ONLY concrete contradictions: the doc says X, the code shows not-X, and you can name the file (and line) that shows it. A claim you could not check, or only suspect, is not a contradiction. Something the doc leaves out is not a contradiction. Do not report style, typos or broken links.

When you are done, answer with ONLY this JSON object, no markdown fences:
{"summary": "<one line: what the doc gets wrong, e.g. 'describes Clerk and Stripe; the code uses Keycloak and has no card payments'; empty when nothing>", "contradictions": [{"claim": "<what the doc says>", "actual": "<what the code does instead>", "evidence": [{"path": "<repo-relative file>", "line": <number or null>, "detail": "<what that file shows>"}]}]}
A document with no contradiction: {"summary": "", "contradictions": []}.`;

/** A tool the sweep hands the model: the repo tool without `mapId` (the server sets it). */
function sweepTool(spec: ToolSpec): ToolSpec {
  const { mapId: _mapId, ...schema } = spec.schema;
  return { ...spec, schema };
}
/** read_repo_file and search_repo, as the chat and MCP have them. */
const REPO_TOOLS = repoCodeTools as unknown as ToolSpec[];
const SWEEP_TOOLS = REPO_TOOLS.map(sweepTool);

const approxTokens = (s: string) => Math.ceil(s.length / 4);
const messagesTokens = (system: string, messages: NormalizedMessage[]) =>
  approxTokens(system) + messages.reduce((n, m) => n + approxTokens(m.content) + ('toolCalls' in m ? approxTokens(JSON.stringify(m.toolCalls)) : 0), 0);

export interface DocCheckIo {
  /** Run one repo tool for the model; returns its text (an error as text). */
  executeTool(name: string, args: Record<string, unknown>): Promise<string>;
}

export interface DocCheckResult {
  summary: string;
  contradictions: DocDriftContradiction[];
  tokens: number;
}

/** The model's final answer, or null when it is not the JSON asked for. */
export function parseDocCheckReply(raw: string): { summary: string; contradictions: DocDriftContradiction[] } | null {
  const cleaned = raw.replace(/```(?:json)?\s*/g, '').replace(/```\s*/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let v: { summary?: unknown; contradictions?: unknown };
  try {
    v = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(v.contradictions)) return null;
  const str = (x: unknown) => (typeof x === 'string' ? x.trim() : '');
  const contradictions: DocDriftContradiction[] = [];
  for (const c of v.contradictions as Array<Record<string, unknown>>) {
    if (!c || typeof c !== 'object') continue;
    const evidence: DocDriftEvidence[] = (Array.isArray(c.evidence) ? (c.evidence as Array<Record<string, unknown>>) : [])
      .filter((e) => e && typeof e === 'object' && str(e.path))
      .map((e) => ({
        path: str(e.path).replace(/^\.?\//, ''),
        line: typeof e.line === 'number' && Number.isInteger(e.line) && e.line > 0 ? e.line : null,
        detail: str(e.detail),
      }));
    if (!str(c.claim)) continue;
    contradictions.push({ claim: str(c.claim), actual: str(c.actual), evidence });
  }
  return { summary: str(v.summary), contradictions };
}

/**
 * Only contradictions with evidence in the repo: each evidence path must be
 * a file of the tree (the doc itself does not count); a contradiction left
 * without any is dropped.
 */
export function keepEvidenced(contradictions: DocDriftContradiction[], files: { has(path: string): boolean }, docPath: string): DocDriftContradiction[] {
  return contradictions
    .map((c) => ({ ...c, evidence: c.evidence.filter((e) => e.path !== docPath && files.has(e.path)) }))
    .filter((c) => c.evidence.length > 0)
    .slice(0, MAX_CONTRADICTIONS);
}

/**
 * Turns of a model with the read-only repo tools: tool calls until it
 * answers, MAX_STEPS or the token budget; then, if it has not answered,
 * one last turn without tools. Returns its final text. Shared with the
 * showcase re-check (services/showcaseFreshness.ts).
 */
export async function runRepoToolTurns(
  provider: ChatProvider,
  systemPrompt: string,
  firstMessage: string,
  io: DocCheckIo,
  budget: number,
): Promise<{ answer: string; tokens: number }> {
  const messages: NormalizedMessage[] = [{ role: 'user', content: firstMessage }];
  let tokens = 0;

  for (let step = 0; ; step++) {
    const final = step >= MAX_STEPS || tokens >= budget;
    if (final) messages.push({ role: 'user', content: 'Stop checking now. Answer with the JSON object only, from what you found.' });
    tokens += messagesTokens(systemPrompt, messages);
    let assistantText = '';
    const toolCalls: NormalizedToolCall[] = [];
    for await (const ev of provider.runTurn({
      systemPrompt,
      messages,
      tools: final ? [] : SWEEP_TOOLS,
      maxTokens: 4096,
      signal: AbortSignal.timeout(TURN_TIMEOUT_MS),
    })) {
      if (ev.type === 'text_delta') assistantText += ev.text;
      else if (ev.type === 'tool_call') toolCalls.push(ev.toolCall);
    }
    tokens += approxTokens(assistantText) + approxTokens(JSON.stringify(toolCalls));
    if (assistantText || toolCalls.length > 0) messages.push({ role: 'assistant', content: assistantText, toolCalls });
    if (toolCalls.length === 0 || final) return { answer: assistantText, tokens };
    for (const call of toolCalls) {
      const known = SWEEP_TOOLS.some((t) => t.name === call.name);
      const result = known ? await io.executeTool(call.name, call.args) : `Error: tool "${call.name}" is not available here.`;
      messages.push({ role: 'tool', toolCallId: call.id, toolName: call.name, content: result });
    }
  }
}

/** One doc through the model (runRepoToolTurns), its answer parsed. */
export async function checkDoc(
  provider: ChatProvider,
  doc: { path: string; text: string },
  io: DocCheckIo,
  budget: number = DOC_TOKEN_BUDGET,
): Promise<DocCheckResult> {
  const text = doc.text.length > DOC_TEXT_MAX ? `${doc.text.slice(0, DOC_TEXT_MAX)}\n\n[… the rest of the document is cut]` : doc.text;
  const { answer, tokens } = await runRepoToolTurns(provider, DOC_DRIFT_SYSTEM_PROMPT, `Document: ${doc.path}\n\n${text}`, io, budget);
  const parsed = parseDocCheckReply(answer);
  if (!parsed) throw new Error('the model did not answer with the JSON object asked for');
  return { ...parsed, tokens };
}

/** Docs the sweep may check, those checked longest ago (or never) first; the root README leads a tie. */
export function docsToCheck(docs: Array<{ path: string; sha: string; size: number }>, lastChecked: Map<string, string>): Array<{ path: string; sha: string; size: number }> {
  const depth = (p: string) => p.split('/').length;
  const rank = (p: string) => (/^readme\.(md|markdown)$/i.test(p) ? 0 : 1);
  return docs
    .filter((d) => !NOT_CHECKED.test(d.path))
    .sort((a, b) => {
      const ta = lastChecked.get(a.path) ?? '';
      const tb = lastChecked.get(b.path) ?? '';
      if (ta !== tb) return ta < tb ? -1 : 1;
      return rank(a.path) - rank(b.path) || depth(a.path) - depth(b.path) || a.path.localeCompare(b.path);
    });
}

/** The sweep's open ticket for a doc: tagged doc-drift, or filed by an earlier run, and not done. */
export function openTicketFor(path: string, nodes: CoreNode[], filedIds: Set<string>, isDone: (s: string | null) => boolean): CoreNode | null {
  const prefix = `Docs: ${path} `;
  return (
    nodes.find(
      (n) => !n.deletedAt && !isDone(n.status) && (filedIds.has(n.id) || (n.tags.includes(DOC_DRIFT_TAG) && n.text.startsWith(prefix))),
    ) ?? null
  );
}

export interface DocDriftOptions {
  now?: Date;
  trigger: 'schedule' | 'manual';
  /** Test seam: the model; otherwise the one the map's AI policy allows. */
  provider?: ChatProvider;
}

/**
 * Tool calls of the model, run against the map's repo for that model's
 * consumer. `viewer` as in services/repoCode: undefined = every file (the
 * doc-drift check of the docs, which only files tickets); null = a reader —
 * see readerRepoToolIo.
 */
export function repoToolIo(mapId: string, provider: ChatProvider, viewer?: string | null): DocCheckIo {
  const consumer = consumerOf(provider);
  const backend = {
    readRepoFile: (id: string, path: string, opts: { offset?: number; limit?: number }) => readRepoFile(id, path, opts, consumer, viewer),
    searchRepo: (id: string, query: string, glob?: string) => searchRepo(id, query, glob, consumer, viewer),
  } as unknown as ToolBackend;
  return {
    async executeTool(name, args) {
      const spec = REPO_TOOLS.find((t) => t.name === name);
      if (!spec) return `Error: tool "${name}" is not available here.`;
      try {
        return await spec.handler(backend, { ...args, mapId } as never);
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };
}

/**
 * The repo tools as a reader has them: a file hidden from readers is "no
 * such file", a search leaves its lines out. Every AI writer whose text
 * readers see (Ask's "Add this to the docs", "This is wrong", the docs
 * fill check, a shipped proposal, the showcase re-checks that suggest
 * rewrites) reads through this, whoever triggered it.
 */
export function readerRepoToolIo(mapId: string, provider: ChatProvider): DocCheckIo {
  return repoToolIo(mapId, provider, null);
}

/**
 * One map's sweep. The run is stored and returned; null when the map does
 * not exist or is archived, or a run is already going on it.
 */
export async function runDocDriftForMap(mapId: string, opts: DocDriftOptions): Promise<DocDriftRun | null> {
  if (inProgress.has(mapId)) return null;
  inProgress.add(mapId);
  try {
    return await sweepMap(mapId, opts);
  } finally {
    inProgress.delete(mapId);
  }
}

/** Maps a run is going on — a manual run and the schedule never overlap. */
const inProgress = new Set<string>();
export function docDriftRunning(mapId: string): boolean {
  return inProgress.has(mapId);
}

async function sweepMap(mapId: string, opts: DocDriftOptions): Promise<DocDriftRun | null> {
  const now = opts.now ?? new Date();
  const data = await mapDb.getMap(mapId);
  if (!data || data.map.archivedAt) return null;
  const { map, nodes } = data;
  const run: Omit<DocDriftRun, 'id' | 'mapName'> = {
    mapId,
    ranAt: now.toISOString(),
    trigger: opts.trigger,
    provider: null,
    docsTotal: 0,
    docs: [],
    showcase: [],
    tokensUsed: 0,
    error: null,
  };

  try {
    if (!map.githubRepoOwner || !map.githubRepoName) throw new Error('The map has no repository connected.');
    if ((await getMapAiPolicy(mapId)) === 'none') throw new Error("The map's AI policy is No AI: no model may read its docs.");
    const provider = opts.provider ?? (await resolveProviderForMap(mapId));
    run.provider = provider.name;

    const list = await listRepoDocs(mapId);
    run.docsTotal = list.docs.length;
    const snap = await snapshot(mapId);
    // The commit the docs are checked against — the wiki shows it per page ("checked against the code <date>, <commit>").
    const commit = await headCommit(mapId);
    const previous = await runsDb.listRuns(mapId, 20);
    const lastChecked = new Map<string, string>();
    const sectionChecked = new Map<string, string>();
    const filedIds = new Map<string, Set<string>>();
    for (const r of [...previous].reverse()) {
      for (const sec of r.showcase) {
        if (sec.outcome !== 'skipped' && sec.outcome !== 'flagged') sectionChecked.set(sec.id, r.ranAt);
      }
      for (const d of r.docs) {
        if (d.outcome === 'clean' || d.outcome === 'stale' || d.outcome === 'error') lastChecked.set(d.path, r.ranAt);
        if (d.nodeId) filedIds.set(d.path, (filedIds.get(d.path) ?? new Set()).add(d.nodeId));
      }
    }
    const isDone = buildIsDonePredicate(map.statusWorkflow ?? []);
    const live = nodes.filter((n) => !n.deletedAt);
    const io = repoToolIo(mapId, provider);
    const showcase = await publishedShowcaseSections(mapId);
    const docsBudget = showcase && showcase.refs.length > 0 ? Math.floor(RUN_TOKEN_BUDGET * DOCS_SHARE) : RUN_TOKEN_BUDGET;

    let checked = 0;
    for (const doc of docsToCheck(list.docs, lastChecked)) {
      const result: DocDriftDocResult = { path: doc.path, sha: doc.sha, outcome: 'skipped', contradictions: [], nodeId: null, note: null, commit };
      const open = openTicketFor(doc.path, live, filedIds.get(doc.path) ?? new Set(), isDone);
      if (open) {
        run.docs.push({ ...result, sha: null, outcome: 'open', nodeId: open.id, note: `Ticket "${open.text}" is still open.` });
        continue;
      }
      if (checked >= MAX_DOCS || run.tokensUsed >= docsBudget) {
        // Listed only up to the cap: the rest waits for a later week.
        if (run.docs.filter((d) => d.outcome === 'skipped').length < MAX_DOCS) {
          run.docs.push({ ...result, sha: null, note: checked >= MAX_DOCS ? `The run checks ${MAX_DOCS} docs; this one comes in a later run.` : 'The run\'s token budget is used up; this one comes in a later run.' });
        }
        continue;
      }
      checked++;
      try {
        const { text } = await readRepoDoc(mapId, doc.path);
        const checkedDoc = await checkDoc(provider, { path: doc.path, text }, io, Math.min(DOC_TOKEN_BUDGET, docsBudget - run.tokensUsed));
        run.tokensUsed += checkedDoc.tokens;
        const contradictions = keepEvidenced(checkedDoc.contradictions, snap.files, doc.path);
        if (contradictions.length === 0) {
          run.docs.push({ ...result, outcome: 'clean' });
          continue;
        }
        const node = await fileTicket(map, doc.path, checkedDoc.summary, contradictions, { repo: `${snap.owner}/${snap.repo}`, branch: snap.branch, pageUrl: wikiPageUrl(mapId, doc.path) });
        run.docs.push({ ...result, outcome: 'stale', contradictions, nodeId: node.id });
      } catch (err) {
        run.docs.push({ ...result, outcome: 'error', note: err instanceof Error ? err.message : String(err) });
      }
    }

    if (showcase && showcase.refs.length > 0) {
      // The showcase part suggests rewrites readers will see: it reads as a reader.
      const checkedShowcase = await checkShowcaseForSweep(mapId, { provider, io: readerRepoToolIo(mapId, provider), now, budget: RUN_TOKEN_BUDGET - run.tokensUsed, lastChecked: sectionChecked });
      run.showcase = checkedShowcase.results;
      run.tokensUsed += checkedShowcase.tokens;
    }
  } catch (err) {
    run.error = err instanceof Error ? err.message : String(err);
  }

  const saved = await runsDb.saveRun(run);
  return { ...saved, mapName: map.name };
}

/** The doc's ticket under the map's root, reported by the map's owner (who opted in). */
async function fileTicket(
  map: { id: string; rootNodeId: string | null; createdBy: string },
  path: string,
  summary: string,
  contradictions: DocDriftContradiction[],
  ctx: { repo: string; branch: string; pageUrl: string | null },
): Promise<CoreNode> {
  if (!map.rootNodeId) throw new Error('The map has no root node to file the ticket under.');
  const text = docDriftTicketTitle(path, summary || null, contradictions.length);
  const node = await nodeDb.createNode({
    mapId: map.id,
    parentId: map.rootNodeId,
    text,
    description: docDriftTicketBrief(path, contradictions, ctx),
    descriptionSource: 'ai',
    tags: [DOC_DRIFT_TAG],
    createdBy: map.createdBy,
    reportedBy: userReporter(map.createdBy),
  });
  broadcast(map.id, { type: 'node:created', node });
  await recordEvent({
    mapId: map.id,
    nodeId: node.id,
    userId: null,
    eventType: 'node.created',
    newValue: { parentId: node.parentId, text: node.text, effortEstimate: null, priority: null, versionId: node.versionId ?? null },
  }).catch(() => {});
  return node;
}

export interface DocDriftStartError {
  status: number;
  code: string;
  message: string;
}

/**
 * A run on demand (REST POST, the doc_drift_runs tool): only on a live map
 * that opted in, one at a time. It runs in the background — several docs
 * through the model take minutes; the result lands in the runs list.
 */
export async function startDocDriftRun(mapId: string): Promise<{ started: true } | DocDriftStartError> {
  const data = await mapDb.getMap(mapId);
  if (!data || data.map.archivedAt) return { status: 409, code: 'MAP_ARCHIVED', message: 'The map is archived or gone — the sweep skips it' };
  if (!data.map.docDriftSweep) {
    return {
      status: 409,
      code: 'DOC_DRIFT_OFF',
      message: 'The doc-drift sweep is off for this map — switch it on first (update_map docDriftSweep: true, or Settings → AI policy).',
    };
  }
  if (inProgress.has(mapId)) return { status: 409, code: 'ALREADY_RUNNING', message: 'A doc-drift run is already going on this map' };
  void runDocDriftForMap(mapId, { trigger: 'manual' }).catch((err) => console.error(`[doc-drift] manual run on ${mapId} failed:`, err));
  return { started: true };
}

export interface DocDriftSweepResult {
  runs: DocDriftRun[];
}

/**
 * The scheduled sweep: every active map that opted in, whose last run is
 * DOC_DRIFT_INTERVAL_DAYS old (or that has none) — at most `maxMaps` per
 * call, so one tick never holds the model for long. One map's failure is on
 * its run and does not stop the others.
 */
export async function runDocDriftSweep(opts: { now?: Date; maxMaps?: number } = {}): Promise<DocDriftSweepResult> {
  const now = opts.now ?? new Date();
  const maps = (await mapDb.listMaps()).filter((m) => !m.archivedAt && m.docDriftSweep && m.githubRepoOwner && m.githubRepoName);
  const latest = await runsDb.latestRuns(maps.map((m) => m.id));
  const due = maps.filter((m) => {
    if (inProgress.has(m.id)) return false;
    const last = latest.get(m.id);
    return !last || now.getTime() - Date.parse(last.ranAt) >= DOC_DRIFT_INTERVAL_DAYS * DAY_MS;
  });
  const runs: DocDriftRun[] = [];
  for (const m of due.slice(0, opts.maxMaps ?? 1)) {
    const r = await runDocDriftForMap(m.id, { now, trigger: 'schedule' });
    if (r) runs.push(r);
  }
  return { runs };
}
