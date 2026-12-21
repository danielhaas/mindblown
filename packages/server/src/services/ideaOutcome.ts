/**
 * My page 4/7 — AI drafts the "built differently, because …" line.
 *
 *   runOutcomeDrafts   the job: over the idea-givers' credited nodes that
 *                      are done or being built and carry no outcome note
 *                      yet, compare the idea with what was built
 *                      (ai/ideaOutcome.ts, the repo read tools as a reader
 *                      has them). A difference the idea-giver would notice
 *                      → `ideaOutcomeNote` with `ideaOutcomeNoteSource: 'ai'`;
 *                      none → nothing written.
 *   listOutcomeDrafts  the owner's review list: every AI draft on the map.
 *                      Approve / edit / drop are plain node updates
 *                      (source null = approved, visible on My page; a new
 *                      text = the owner's; note null = dropped).
 *   noteFinished       the trigger for newly finished credited nodes
 *                      (onBroadcast in index.ts): a node that just turned
 *                      done → it and its credited ancestors are drafted for,
 *                      a few seconds later, once per process.
 *
 * Every run goes through the map's AI policy (`none` → no run; `local` →
 * the local model and its consumer for the repo tools).
 */
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Node as CoreNode, OutcomeDraft, OutcomeDraftCandidate, OutcomeDraftRun } from '@mindblown/core';
import { ideaPrs, outcomeDraftCandidates, proseMirrorToPlainText } from '@mindblown/core';
import { db } from '../db/connection.js';
import { comments, users } from '../db/schema.js';
import * as mapDb from '../db/maps.js';
import * as nodeDb from '../db/nodes.js';
import * as peopleDb from '../db/people.js';
import * as versionDb from '../db/versions.js';
import { broadcast } from '../ws.js';
import { getMapAiPolicy, resolveProviderForMap } from '../ai/policy.js';
import type { ChatProvider } from '../ai/providers/types.js';
import { OUTCOME_SYSTEM_PROMPT, outcomeUserPrompt, parseOutcomeReply, type OutcomeIdeaInput } from '../ai/ideaOutcome.js';
import { readerRepoToolIo, runRepoToolTurns, type DocCheckIo } from './docDrift.js';
import { getForgeContextForMap } from '../lib/githubContext.js';

/** Nodes one run drafts for — each is a model conversation with repo reads. */
export const OUTCOME_MAX_PER_RUN = 8;
/** Rough tokens one node's check may use before the model must answer. */
export const OUTCOME_TOKEN_BUDGET = 40_000;
const EARLY_COMMENTS = 3;
const LATER_COMMENTS = 3;
/** The newly-finished trigger waits this long, so a burst of updates is one run. */
export const FINISHED_DEBOUNCE_MS = 10_000;
/** A node whose completedAt is older than this is not "newly" finished. */
const FRESH_DONE_MS = 5 * 60_000;

export class OutcomeDraftError extends Error {
  constructor(
    public readonly status: 400 | 404 | 409,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface OutcomeDeps {
  /** Test seam: the model; otherwise the one the map's AI policy allows. */
  provider?: ChatProvider;
  /** Test seam: the repo tools; otherwise the map's repo as a reader sees it. */
  io?: DocCheckIo;
  /** Test seam: a PR's title from the forge (null when unknown). */
  prTitle?: (mapId: string, prNumber: number) => Promise<string | null>;
}

async function forgePrTitle(mapId: string, prNumber: number): Promise<string | null> {
  try {
    const ctx = await getForgeContextForMap(mapId);
    if (!ctx) return null;
    return (await ctx.forge.getPullRequestDetail(ctx.owner, ctx.repo, prNumber)).title;
  } catch {
    return null;
  }
}

async function userNames(ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return new Map();
  const rows = await db.select({ id: users.id, name: users.name, kind: users.kind }).from(users).where(inArray(users.id, unique));
  return new Map(rows.map((r) => [r.id, r.kind === 'fleet' ? `agent ${r.name}` : r.name]));
}

/** The review list: every AI draft on the map, with who the idea came from. */
export async function listOutcomeDrafts(mapId: string): Promise<OutcomeDraft[]> {
  const detail = await mapDb.getMap(mapId);
  if (!detail) throw new OutcomeDraftError(404, 'MAP_NOT_FOUND', `Map ${mapId} not found`);
  const drafts = detail.nodes.filter(
    (n) => !n.deletedAt && n.ideaOutcomeNoteSource === 'ai' && n.ideaOutcomeNote?.trim() && n.reportedBy?.kind === 'user',
  );
  const names = await userNames(drafts.map((n) => (n.reportedBy?.kind === 'user' ? n.reportedBy.userId : '')));
  return drafts.map((n) => {
    const userId = n.reportedBy?.kind === 'user' ? n.reportedBy.userId : '';
    return { nodeId: n.id, text: n.text, note: n.ideaOutcomeNote!.trim(), userId, name: names.get(userId) ?? 'someone' };
  });
}

const running = new Set<string>();

/** Test seam. */
export function _resetIdeaOutcomeForTests(): void {
  running.clear();
  autoChecked.clear();
  for (const t of pending.values()) clearTimeout(t.timer);
  pending.clear();
}

/**
 * One node's idea next to what was built, as the model reads it.
 */
async function ideaInput(
  mapId: string,
  mapName: string,
  node: CoreNode,
  byId: Map<string, CoreNode>,
  person: string,
  progress: 'done' | 'started',
  prTitle: (mapId: string, n: number) => Promise<string | null>,
): Promise<OutcomeIdeaInput> {
  const rows = await db
    .select({ userId: comments.userId, text: comments.text })
    .from(comments)
    .where(and(eq(comments.nodeId, node.id), eq(comments.kind, 'comment')))
    .orderBy(asc(comments.createdAt));
  const names = await userNames(rows.map((r) => r.userId ?? ''));
  const all = rows.map((r) => ({ by: names.get(r.userId ?? '') ?? 'someone', text: r.text }));
  const early = all.slice(0, EARLY_COMMENTS);
  const later = all.slice(EARLY_COMMENTS).slice(-LATER_COMMENTS);
  const prs = await Promise.all(
    ideaPrs(node).map(async (pr) => ({
      number: pr.number,
      state: pr.state,
      title: await prTitle(mapId, pr.number),
      changedFiles: node.linkedPr?.number === pr.number ? (node.linkedPr.changedFiles ?? []) : [],
    })),
  );
  return {
    mapName,
    person,
    text: node.text,
    description: proseMirrorToPlainText(node.description).trim(),
    earlyComments: early,
    laterComments: later,
    parts: node.childrenIds.map((id) => byId.get(id)).filter((c): c is CoreNode => !!c && !c.deletedAt).map((c) => c.text),
    prs,
    progress,
  };
}

export interface RunOutcomeOptions {
  /** One person's ideas (any member); default: every idea-giver on the map. */
  userId?: string;
  /** Only these nodes (still only candidates). */
  nodeIds?: string[];
  /** Only ideas that are done (the newly-finished trigger). */
  doneOnly?: boolean;
}

/**
 * The job. Throws AiPolicyError when the map's policy allows no model,
 * OutcomeDraftError(409) when a run is already going on the map.
 */
export async function runOutcomeDrafts(mapId: string, opts: RunOutcomeOptions = {}, deps: OutcomeDeps = {}): Promise<OutcomeDraftRun> {
  if (running.has(mapId)) throw new OutcomeDraftError(409, 'RUNNING', 'Outcome drafts are already being written for this map — try again in a minute');
  running.add(mapId);
  try {
    return await run(mapId, opts, deps);
  } finally {
    running.delete(mapId);
  }
}

async function run(mapId: string, opts: RunOutcomeOptions, deps: OutcomeDeps): Promise<OutcomeDraftRun> {
  const detail = await mapDb.getMap(mapId);
  if (!detail) throw new OutcomeDraftError(404, 'MAP_NOT_FOUND', `Map ${mapId} not found`);
  const members = await peopleDb.listPeople(mapId);
  let givers: Set<string>;
  if (opts.userId) {
    if (!members.some((m) => m.userId === opts.userId)) {
      throw new OutcomeDraftError(400, 'NOT_ON_MAP', 'That person has no access to this map');
    }
    givers = new Set([opts.userId]);
  } else {
    givers = new Set(members.filter((m) => m.ideaGiver).map((m) => m.userId));
  }
  const versions = await versionDb.listVersions(mapId);
  let candidates: OutcomeDraftCandidate[] = outcomeDraftCandidates(detail.nodes, givers, {
    statusWorkflow: detail.map.statusWorkflow,
    versions,
  });
  if (opts.doneOnly) candidates = candidates.filter((c) => c.progress === 'done');
  if (opts.nodeIds) {
    const only = new Set(opts.nodeIds);
    candidates = candidates.filter((c) => only.has(c.nodeId));
  }
  const result: OutcomeDraftRun = { drafted: [], sameAsAsked: 0, failed: 0, remaining: Math.max(0, candidates.length - OUTCOME_MAX_PER_RUN) };
  if (candidates.length === 0) return result;

  // The policy first: `none` refuses before anything is read (AiPolicyError).
  const provider = deps.provider ?? (await resolveProviderForMap(mapId));
  const io = deps.io ?? readerRepoToolIo(mapId, provider);
  const prTitle = deps.prTitle ?? forgePrTitle;
  const byId = new Map(detail.nodes.map((n) => [n.id, n]));
  const nameOf = new Map(members.map((m) => [m.userId, m.name]));

  for (const c of candidates.slice(0, OUTCOME_MAX_PER_RUN)) {
    const node = byId.get(c.nodeId)!;
    const person = nameOf.get(c.userId) ?? 'someone';
    let note: string | null;
    try {
      const input = await ideaInput(mapId, detail.map.name, node, byId, person, c.progress, prTitle);
      const { answer } = await runRepoToolTurns(provider, OUTCOME_SYSTEM_PROMPT, outcomeUserPrompt(input), io, OUTCOME_TOKEN_BUDGET);
      note = parseOutcomeReply(answer);
    } catch (err) {
      console.warn(`[idea-outcome] node ${c.nodeId} on map ${mapId} failed:`, err instanceof Error ? err.message : err);
      note = null;
    }
    if (note === null) {
      result.failed++;
      continue;
    }
    if (note === '') {
      result.sameAsAsked++;
      continue;
    }
    // A person may have written a note while the model read: theirs stays.
    const now = await nodeDb.getNode(c.nodeId);
    if (!now || now.deletedAt || now.ideaOutcomeNote?.trim()) continue;
    const updated = await nodeDb.updateNode(c.nodeId, { ideaOutcomeNote: note, ideaOutcomeNoteSource: 'ai' });
    if (!updated) continue;
    broadcast(mapId, { type: 'node:updated', nodeId: c.nodeId, fields: ['ideaOutcomeNote', 'ideaOutcomeNoteSource'], node: updated });
    result.drafted.push({ nodeId: c.nodeId, text: node.text, note, userId: c.userId, name: person });
  }
  return result;
}

// ── Newly finished credited nodes ────────────────────────────────────

/** Nodes the trigger already ran for in this process — a reopen-and-close is no second draft. */
const autoChecked = new Set<string>();
const pending = new Map<string, { ids: Set<string>; timer: ReturnType<typeof setTimeout> }>();

/**
 * A node that just turned done (a broadcast `node:updated` with a fresh
 * `completedAt`). It and its ancestors are looked at a little later: those
 * credited to an idea-giver, now done and without a note get a draft.
 * Quiet: a map with no AI, or a failure, writes nothing and says so in the log.
 */
export function noteFinished(mapId: string, node: Pick<CoreNode, 'id' | 'completedAt'>, deps: OutcomeDeps & { now?: number; delayMs?: number } = {}): boolean {
  if (!node.completedAt) return false;
  const now = deps.now ?? Date.now();
  if (now - new Date(node.completedAt).getTime() > FRESH_DONE_MS) return false;
  const entry = pending.get(mapId);
  if (entry) {
    entry.ids.add(node.id);
    return true;
  }
  const ids = new Set([node.id]);
  const timer = setTimeout(() => {
    pending.delete(mapId);
    void draftFinished(mapId, ids, deps);
  }, deps.delayMs ?? FINISHED_DEBOUNCE_MS);
  timer.unref?.();
  pending.set(mapId, { ids, timer });
  return true;
}

/** The newly-finished run (exported for tests). */
export async function draftFinished(mapId: string, finishedIds: Set<string>, deps: OutcomeDeps = {}): Promise<OutcomeDraftRun | null> {
  try {
    if ((await getMapAiPolicy(mapId)) === 'none') return null;
    const detail = await mapDb.getMap(mapId);
    if (!detail) return null;
    const byId = new Map(detail.nodes.map((n) => [n.id, n]));
    const nodeIds = new Set<string>();
    for (const id of finishedIds) {
      for (let n = byId.get(id), guard = 0; n && guard < 50; n = n.parentId ? byId.get(n.parentId) : undefined, guard++) {
        if (n.reportedBy?.kind === 'user' && !autoChecked.has(n.id)) nodeIds.add(n.id);
      }
    }
    if (nodeIds.size === 0) return null;
    const r = await runOutcomeDrafts(mapId, { nodeIds: [...nodeIds], doneOnly: true }, deps);
    for (const id of nodeIds) autoChecked.add(id);
    return r;
  } catch (err) {
    console.warn(`[idea-outcome] newly finished on map ${mapId}:`, err instanceof Error ? err.message : err);
    return null;
  }
}

/** The onBroadcast listener: `node:updated` with a fresh completedAt. */
export function handleBroadcastForOutcomes(mapId: string, message: unknown): void {
  const m = message as { type?: unknown; fields?: unknown; node?: unknown };
  if (m?.type !== 'node:updated' || !Array.isArray(m.fields) || !m.node) return;
  const fields = m.fields as string[];
  if (!fields.some((f) => f === 'status' || f === 'percentComplete' || f === 'completedAt')) return;
  noteFinished(mapId, m.node as CoreNode);
}
