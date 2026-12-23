/**
 * Docs PRs that wait for a person, in the owner's inbox (the Approvals
 * page). Ask → "Add to docs", "This is wrong" text fixes, docs-fill pages
 * that failed the second check and merges the forge refused all leave a
 * `doc_changes` row with status `waiting` and the reasons why — until now
 * findable only on the forge.
 *
 *   list   — every waiting PR on the maps the reader can view, one row per
 *            PR (a docs fill writes several pages in one), with the
 *            reasons and whether the reader may decide. A PR merged or
 *            closed on the forge by hand settles its rows (checked at most
 *            every few minutes per PR) and leaves the list.
 *   merge  — as the map's automation (its forge connection, the MindBlown
 *            App), pinned to the head the second check saw: a PR pushed to
 *            since is refused, the person reads it again on the forge.
 *   close  — closes the PR unmerged; the rows say `closed`.
 *
 * A wiki edit that is not live yet (source 'edit', services/wikiEdits) is in
 * here too. The wiki shows it on the page, with the waiting text, to people
 * who can edit the map only: readers learn neither its path nor its text.
 *
 * Deciding needs edit on the map and a person (never a fleet key) — the
 * proposals' rule (services/proposals deciderRefusal). Merging also needs
 * a web session (routes/docPrs.ts), like accepting a proposal.
 */
import { docChangeLabel, groupWaitingDocChanges, type DocChange, type DocPrDecision, type WaitingDocChange, type WaitingDocPr, type WaitingDocText } from '@mindblown/core';
import { ForgeApiError } from '@mindblown/integrations';
import * as docChangesDb from '../db/docChanges.js';
import { getForgeContextForMap } from '../lib/githubContext.js';
import { broadcast } from '../ws.js';
import { mapsInScope } from './approvals.js';
import { tryMerge } from './askDocs.js';
import { deciderRefusal } from './proposals.js';
import { isReader } from './readerVisibility.js';
import { forgetRepoTree } from './repoDocs.js';
import { sortNewWikiPagesSoon } from './wikiTopicQueue.js';

export interface DocPrError {
  status: 400 | 403 | 404 | 409 | 429 | 502;
  code: string;
  message: string;
}

/** How long the forge's word on a waiting PR is trusted before the list asks again. */
export const PR_STATE_TTL_MS = 5 * 60_000;
/** The same for a wiki edit's PR when its page asks: "not live yet" must not stay long after a merge by hand. */
const EDIT_STATE_TTL_MS = 15_000;

type PrState = { state: 'open' } | { state: 'merged'; mergeCommit: string | null } | { state: 'closed' };
const stateCache = new Map<string, { at: number; state: PrState }>();

/** For tests. */
export function forgetPrStates(): void {
  stateCache.clear();
}

/** The PR as the forge has it now. Unknown (no connection, an error) reads as open: the row stays. */
export async function prState(mapId: string, prNumber: number, now: number, ttl = PR_STATE_TTL_MS): Promise<PrState> {
  const key = `${mapId}#${prNumber}`;
  const hit = stateCache.get(key);
  if (hit && now - hit.at < ttl) return hit.state;
  let state: PrState = { state: 'open' };
  const ctx = await getForgeContextForMap(mapId).catch(() => null);
  if (ctx) {
    try {
      const pr = await ctx.forge.getPullRequest(ctx.owner, ctx.repo, prNumber);
      if (pr.merged || pr.merged_at) state = { state: 'merged', mergeCommit: pr.merge_commit_sha ?? null };
      else if (pr.state === 'closed') state = { state: 'closed' };
    } catch {
      // The forge did not answer: ask again next time.
      return state;
    }
  }
  stateCache.set(key, { at: now, state });
  return state;
}

async function settle(mapId: string, prNumber: number, state: Exclude<PrState, { state: 'open' }>, now: Date): Promise<void> {
  await docChangesDb.settlePr(
    mapId,
    prNumber,
    state.state === 'merged' ? { status: 'merged', mergeCommit: state.mergeCommit, mergedAt: now } : { status: 'closed' },
  );
  stateCache.delete(`${mapId}#${prNumber}`);
  // Merged by hand: the wiki re-lists on the broadcast below and must see the branch as it is now.
  if (state.state === 'merged') {
    forgetRepoTree(mapId);
    sortNewWikiPagesSoon(mapId);
  }
  // The Approvals list refetches on asks:updated, the review on showcase:updated, the wiki (and its marker) on docs:updated.
  broadcast(mapId, { type: 'asks:updated', kind: 'doc-pr', prNumber });
  broadcast(mapId, { type: 'showcase:updated' });
  broadcast(mapId, { type: 'docs:updated' });
}

function rowOf(mapId: string, mapName: string, pr: { number: number; url: string }, changes: DocChange[], canDecide: boolean): WaitingDocPr {
  return {
    mapId,
    mapName,
    pr,
    changes: changes.map((c) => ({ id: c.id, path: c.path, source: c.source, label: docChangeLabel({ ...c, pr: null }) })),
    reasons: [...new Set(changes.flatMap((c) => c.reasons))],
    createdAt: changes.map((c) => c.createdAt).sort()[0],
    canDecide,
  };
}

/** Every docs PR waiting for a person on the maps the reader can view, oldest first. */
export async function listWaitingDocPrs(userId: string, now: Date = new Date()): Promise<WaitingDocPr[]> {
  const inScope = await mapsInScope(userId, {});
  if ('status' in inScope || inScope.length === 0) return [];
  const waiting = await docChangesDb.listWaiting(inScope.map((m) => m.id));
  const out: WaitingDocPr[] = [];
  for (const m of inScope) {
    const own = waiting.filter((c) => c.mapId === m.id);
    if (own.length === 0) continue;
    // A page somebody is writing may be one readers don't see: its path is for editors.
    const seesEdits = own.some((c) => c.source === 'edit') && !(await isReader(m.id, userId));
    const groups = groupWaitingDocChanges(own.filter((c) => c.source !== 'edit' || seesEdits));
    if (groups.length === 0) continue;
    const canDecide = (await deciderRefusal(userId, m.id)) === null;
    for (const g of groups) {
      const s = await prState(m.id, g.pr.number, now.getTime());
      if (s.state !== 'open') {
        await settle(m.id, g.pr.number, s, now);
        continue;
      }
      out.push(rowOf(m.id, m.name, g.pr, g.changes, canDecide));
    }
  }
  return out.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

/**
 * One map's waiting doc changes — the wiki's "a fix is waiting" marker
 * (view), and for people who can edit the map the pages saved but not live
 * yet. Those are checked on the forge, so a PR merged there by hand stops
 * waiting here.
 */
export async function listWaitingDocChanges(mapId: string, userId: string, now: Date = new Date()): Promise<WaitingDocChange[]> {
  const waiting = (await docChangesDb.listWaiting([mapId])).filter((c) => c.source !== 'edit');
  const out: WaitingDocChange[] = waiting.flatMap((c) => (c.pr ? [{ id: c.id, path: c.path, source: c.source, quote: c.replaced, pr: c.pr }] : []));
  if (await isReader(mapId, userId)) return out;
  const edits = await docChangesDb.listPendingEdits(mapId);
  const states = await Promise.all(edits.map((c) => (c.pr ? prState(mapId, c.pr.number, now.getTime(), EDIT_STATE_TTL_MS) : null)));
  for (const [i, c] of edits.entries()) {
    const state = states[i];
    if (!c.pr || !state) continue;
    if (state.state !== 'open') {
      await settle(mapId, c.pr.number, state, now);
      continue;
    }
    out.push({ id: c.id, path: c.path, source: c.source, quote: null, pr: c.pr, edit: { title: c.heading, created: c.created, reason: c.reasons.join('; '), by: c.askedByName } });
  }
  return out;
}

/**
 * Wiki edits on every map whose PR is merged (or closed) on the forge already
 * stop waiting, also when no editor has the wiki open. Called on a timer (index.ts).
 */
export async function settleLandedEdits(now: Date = new Date()): Promise<number> {
  let settled = 0;
  for (const c of await docChangesDb.listPendingEdits()) {
    if (!c.pr) continue;
    const s = await prState(c.mapId, c.pr.number, now.getTime());
    if (s.state === 'open') continue;
    await settle(c.mapId, c.pr.number, s, now);
    settled++;
  }
  return settled;
}

/** The page as a waiting wiki edit leaves it, read from the edit's own commit. The caller checked edit on the map. */
export async function readWaitingDocText(mapId: string, changeId: string): Promise<WaitingDocText | DocPrError> {
  const change = (await docChangesDb.listPendingEdits(mapId)).find((c) => c.id === changeId);
  const headSha = change ? await docChangesDb.headShaOf(change.id) : null;
  const ctx = headSha ? await getForgeContextForMap(mapId).catch(() => null) : null;
  if (!change || !headSha || !ctx) return { status: 404, code: 'NOT_FOUND', message: 'This change is not waiting any more' };
  try {
    const tree = await ctx.forge.getRepoTree(ctx.owner, ctx.repo, headSha);
    const file = tree.files.find((f) => f.path === change.path);
    if (!file) return { status: 404, code: 'NOT_FOUND', message: `'${change.path}' is not in the waiting change` };
    return { id: change.id, path: change.path, text: new TextDecoder().decode(await ctx.forge.getBlob(ctx.owner, ctx.repo, file.sha)) };
  } catch (err) {
    return { status: 502, code: 'FORGE_ERROR', message: `Could not read the waiting text: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** The PR's waiting rows on this map, or why it cannot be decided. */
async function waitingPr(mapId: string, userId: string, prNumber: number): Promise<Array<DocChange & { headSha: string | null }> | DocPrError> {
  if (!Number.isInteger(prNumber) || prNumber <= 0) return { status: 400, code: 'VALIDATION_ERROR', message: 'prNumber must be a positive integer' };
  const refused = await deciderRefusal(userId, mapId);
  if (refused) return refused;
  const rows = await docChangesDb.listForPr(mapId, prNumber);
  if (rows.length === 0) return { status: 404, code: 'NOT_FOUND', message: `No docs PR #${prNumber} on this map` };
  const waiting = rows.filter((r) => r.status === 'waiting');
  if (waiting.length === 0) return { status: 409, code: 'ALREADY_DECIDED', message: `Docs PR #${prNumber} is ${rows[0].status} already` };
  return waiting;
}

/** The forge settled it in the meantime (merged or closed by hand): record that, say so. */
async function settledMeanwhile(mapId: string, prNumber: number, now: Date): Promise<DocPrError | null> {
  const s = await prState(mapId, prNumber, now.getTime(), 0);
  if (s.state === 'open') return null;
  await settle(mapId, prNumber, s, now);
  return { status: 409, code: 'ALREADY_DECIDED', message: `Docs PR #${prNumber} was ${s.state} on the forge already` };
}

/** Merge a waiting docs PR as the map's automation, pinned to the head the guards saw. */
export async function mergeDocPr(mapId: string, userId: string, prNumber: number, now: Date = new Date()): Promise<DocPrDecision | DocPrError> {
  const rows = await waitingPr(mapId, userId, prNumber);
  if (!Array.isArray(rows)) return rows;
  const pr = rows[0].pr!;
  const headSha = rows.find((r) => r.headSha)?.headSha ?? null;
  if (!headSha) return { status: 409, code: 'NO_HEAD', message: `MindBlown does not know which commit of #${prNumber} was checked — merge it on the forge` };
  const r = await tryMerge(mapId, prNumber, headSha);
  if (r.status !== 'merged') {
    const settled = await settledMeanwhile(mapId, prNumber, now);
    if (settled) return settled;
    return { status: 409, code: 'MERGE_REFUSED', message: `Not merged: ${r.reason}` };
  }
  await settle(mapId, prNumber, { state: 'merged', mergeCommit: r.mergeCommit }, now);
  return { status: 'merged', pr };
}

/** Close a waiting docs PR unmerged. */
export async function closeDocPr(mapId: string, userId: string, prNumber: number, now: Date = new Date()): Promise<DocPrDecision | DocPrError> {
  const rows = await waitingPr(mapId, userId, prNumber);
  if (!Array.isArray(rows)) return rows;
  const pr = rows[0].pr!;
  const ctx = await getForgeContextForMap(mapId).catch(() => null);
  if (!ctx) return { status: 409, code: 'NO_FORGE', message: 'The map has no forge connection to close the PR with — close it on the forge' };
  try {
    // The same call on GitHub and Gitea.
    await ctx.forge.requestJson(`/repos/${ctx.owner}/${ctx.repo}/pulls/${prNumber}`, { method: 'PATCH', body: { state: 'closed' } });
  } catch (err) {
    const settled = await settledMeanwhile(mapId, prNumber, now);
    if (settled) return settled;
    const detail = err instanceof ForgeApiError ? `${err.status}: ${err.body.slice(0, 200)}` : err instanceof Error ? err.message : String(err);
    return { status: 409, code: 'CLOSE_REFUSED', message: `The forge refused to close it (${detail})` };
  }
  await settle(mapId, prNumber, { state: 'closed' }, now);
  return { status: 'closed', pr };
}
