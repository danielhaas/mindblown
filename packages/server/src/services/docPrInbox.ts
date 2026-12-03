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
 * Deciding needs edit on the map and a person (never a fleet key) — the
 * proposals' rule (services/proposals deciderRefusal). Merging also needs
 * a web session (routes/docPrs.ts), like accepting a proposal.
 */
import { docChangeLabel, groupWaitingDocChanges, type DocChange, type DocPrDecision, type WaitingDocChange, type WaitingDocPr } from '@mindblown/core';
import { ForgeApiError } from '@mindblown/integrations';
import * as docChangesDb from '../db/docChanges.js';
import { getForgeContextForMap } from '../lib/githubContext.js';
import { broadcast } from '../ws.js';
import { mapsInScope } from './approvals.js';
import { tryMerge } from './askDocs.js';
import { deciderRefusal } from './proposals.js';

export interface DocPrError {
  status: 400 | 403 | 404 | 409 | 429;
  code: string;
  message: string;
}

/** How long the forge's word on a waiting PR is trusted before the list asks again. */
export const PR_STATE_TTL_MS = 5 * 60_000;

type PrState = { state: 'open' } | { state: 'merged'; mergeCommit: string | null } | { state: 'closed' };
const stateCache = new Map<string, { at: number; state: PrState }>();

/** For tests. */
export function forgetPrStates(): void {
  stateCache.clear();
}

/** The PR as the forge has it now. Unknown (no connection, an error) reads as open: the row stays. */
async function prState(mapId: string, prNumber: number, now: number, fresh = false): Promise<PrState> {
  const key = `${mapId}#${prNumber}`;
  const hit = stateCache.get(key);
  if (!fresh && hit && now - hit.at < PR_STATE_TTL_MS) return hit.state;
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
    const groups = groupWaitingDocChanges(waiting.filter((c) => c.mapId === m.id));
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

/** One map's waiting doc changes — the wiki's "a fix is waiting" marker (view). */
export async function listWaitingDocChanges(mapId: string): Promise<WaitingDocChange[]> {
  const waiting = await docChangesDb.listWaiting([mapId]);
  return waiting.flatMap((c) => (c.pr ? [{ id: c.id, path: c.path, source: c.source, quote: c.replaced, pr: c.pr }] : []));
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
  const s = await prState(mapId, prNumber, now.getTime(), true);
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
