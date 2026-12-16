/**
 * "Merge when CI passes": carrying out a person's approval of a PR head
 * (stored by services/prMerge.ts mergePr `whenCiPasses`).
 *
 *   runMergeApprovals — for each standing approval (or those a check_suite
 *       webhook names): read the PR from the map's forge. Still running →
 *       keep waiting. Green → merge through mergePr as the approver, pinned
 *       to the approved head — every refusal of a merge still applies, never
 *       forced, and never without CI: no check at all keeps it waiting. The
 *       approval lapses (row dropped, reason logged, the DM it came from says
 *       why) when the head moved, CI turned red, the PR conflicts, went
 *       draft, closed or merged elsewhere, the approver may no longer merge,
 *       or MERGE_APPROVAL_TTL_MS passed (no CI ran, or it never passed), or
 *       a note to the agent asks the fleet for changes (lapseForNote: at once
 *       when the note is written; NOTE_PENDING on every run after). On
 *       an archived map (on hold) it is not carried out and lapses at expiry.
 *       Found merged at the approved head (a run that died after its merge),
 *       the DM says it is in. With the row gone the
 *       PR waits on a person again: prs_waiting and the Slack round offer it
 *       afresh, for its new state.
 *
 * When the base moved on since the approved head's checks ran, mergePr
 * updates the branch from the base instead of merging (baseUpdatedAt): the
 * approval then follows the update's merge commit — and only it — and
 * merges once that head's checks are green.
 *
 * Triggers: GitHub's check_suite.completed webhook (routes/integrations.ts)
 * and a sweep every MERGE_APPROVAL_SWEEP_MS (index.ts) for missed webhooks
 * and Gitea maps. A claim on the row keeps the two from merging twice.
 *
 * The fleet worker needs nothing of its own: a merge here is mergePr, so the
 * post-merge flow (afterMerge — ticket done, claim and the worker's wait note
 * released) runs as on any person's merge.
 */
import { approvalRefusal, ciResult, mergeRefusal, NOTE_HOLD_WAY_OUT, noteTime, slackTime, type MergeRefusal } from '@mindblown/core';
import { eq } from 'drizzle-orm';
import * as approvalDb from '../db/prMergeApprovals.js';
import { db } from '../db/connection.js';
import { users } from '../db/schema.js';
import { isMapArchived } from '../db/archived.js';
import { getGitHubContextForMap, getMapForgeKind } from '../lib/githubContext.js';
import { mergePr } from './prMerge.js';
import { noteHoldInput } from './noteHold.js';
import { editApprovalDm, tellApprovalsMerged } from './prMergeApprovalDm.js';

const sameSha = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** How often the sweep looks at standing approvals. */
export const MERGE_APPROVAL_SWEEP_MS = 2 * 60 * 1000;

export type ApprovalOutcome =
  | { nodeId: string; number: number; outcome: 'merged' }
  | { nodeId: string; number: number; outcome: 'lapsed'; reason: string }
  /** CI still runs (or mergeable is not known yet), another attempt holds it, or the forge could not be read: next time. */
  | { nodeId: string; number: number; outcome: 'waiting' | 'busy' | 'retry'; reason?: string };

/** Why an approval lapsed, in the person's words. */
function lapseReason(r: MergeRefusal, number: number): string {
  switch (r.code) {
    case 'HEAD_MOVED':
      return 'someone pushed to the PR since you approved it';
    case 'CI_FAILED':
      return r.message.replace(`CI failed on PR #${number}`, 'CI turned red');
    case 'CONFLICTS':
      return 'it now has merge conflicts with its base';
    case 'DRAFT':
      return 'it went back to draft';
    case 'NOT_OPEN':
      return r.message.includes('merged') ? 'it was merged elsewhere' : 'the PR was closed';
    case 'NOTE_PENDING':
      return r.message.replace(` — ${NOTE_HOLD_WAY_OUT}`, '').replace(/^Changes were requested/, 'changes were requested');
    default:
      return r.message;
  }
}

/** Carry out the standing approvals (all, or those for some PRs of one repo). Never throws per approval. */
export async function runMergeApprovals(
  filter?: { repo: string; prNumbers: number[]; headSha?: string | null },
  now: Date = new Date(),
): Promise<ApprovalOutcome[]> {
  const out: ApprovalOutcome[] = [];
  for (const a of await approvalDb.listApprovals(filter)) out.push(await carryOut(a, now));
  return out;
}

const EXPIRED = 'CI did not pass within 24 h of the approval';
const ARCHIVED = 'the map is archived';

async function carryOut(a: approvalDb.ApprovalRow, now: Date): Promise<ApprovalOutcome> {
  const base = { nodeId: a.nodeId, number: a.prNumber };
  const expired = a.expiresAt.getTime() <= now.getTime();
  // An archived map is on hold: its approvals are not carried out; they stay until they expire.
  const archived = await isMapArchived(a.mapId);
  if (archived && !expired) return { ...base, outcome: 'waiting', reason: 'MAP_ARCHIVED' };
  if (!(await approvalDb.claim(a, now))) return { ...base, outcome: 'busy' };
  const retry = async (reason: string): Promise<ApprovalOutcome> => {
    await approvalDb.release(a);
    return { ...base, outcome: 'retry', reason };
  };
  const wait = async (reason: string): Promise<ApprovalOutcome> => {
    await approvalDb.release(a);
    return { ...base, outcome: 'waiting', reason };
  };
  try {
    if (archived) return await lapse(a, ARCHIVED);

    const ctx = await getGitHubContextForMap(a.mapId);
    if (!ctx) {
      if (expired) return await lapse(a, EXPIRED);
      // No token right now (an installation token that could not be minted) is not "no connection": next sweep.
      if (await getMapForgeKind(a.mapId)) return await retry("could not get a token for the map's forge");
      return await lapse(a, 'the map has no forge connection any more');
    }
    if (`${ctx.owner}/${ctx.repo}`.toLowerCase() !== a.repo.toLowerCase()) return await lapse(a, `the map's forge connection is no longer for ${a.repo}`);
    let detail, checks;
    try {
      detail = await ctx.forge.getPullRequestDetail(ctx.owner, ctx.repo, a.prNumber);
      // mergePr updated the branch from its base: the approval follows the update's merge commit
      // (first parent = the approved head) — never another push.
      if (a.baseUpdatedAt && !detail.merged && !sameSha(detail.headSha, a.headSha)) {
        const parents = await ctx.forge.getCommitParents(ctx.owner, ctx.repo, detail.headSha);
        if (parents.length === 2 && sameSha(parents[0], a.headSha)) {
          const moved = await approvalDb.followBaseUpdate(a, detail.headSha);
          if (!moved) return { ...base, outcome: 'busy' }; // replaced meanwhile: that approval runs on its own
          console.info(`[merge-when-ci] ${a.repo}#${a.prNumber}: approval follows the update from the base, ${a.headSha.slice(0, 10)} → ${moved.headSha.slice(0, 10)}`);
          a = moved;
        }
      }
      checks = await ctx.forge.listCommitChecks(ctx.owner, ctx.repo, detail.headSha);
    } catch (err) {
      if (expired) return await lapse(a, EXPIRED);
      return await retry(err instanceof Error ? err.message : String(err));
    }
    if (detail.merged) return await foundMerged(a, detail);
    if (expired) return await lapse(a, checks.length === 0 ? 'no CI ran on it within 24 h of the approval' : EXPIRED);
    // The head's push time from the mirror, as mergePr reads it (noteHoldInput → headTime): both judge the hold alike.
    const hold = await noteHoldInput(a.nodeId, { number: a.prNumber, headSha: detail.headSha, head: detail.head }, ctx);
    const stop = approvalRefusal(detail, checks, a.headSha, undefined, now, hold);
    if (stop) return await lapse(a, lapseReason(stop, a.prNumber));
    const pending = mergeRefusal(detail, checks, a.headSha);
    if (pending) return await wait(pending.code);
    // The approval was for CI passing: no check at all is not a pass — CI may not have started. Wait (until expiry).
    if (ciResult(checks) !== 'success') return await wait('NO_CI');
    // Archived since this run began: on hold, the approval ends.
    if (await isMapArchived(a.mapId)) return await lapse(a, ARCHIVED);

    const res = await mergePr(a.userId, a.mapId, a.nodeId, {
      expectedHeadSha: a.headSha,
      ...(a.method ? { method: a.method as 'merge' | 'squash' | 'rebase' } : {}),
    });
    if (!('merged' in res)) {
      // The forge was not reachable: try again. Anything else (the ticket gone) ends it.
      return res.status === 502 ? await retry(res.message) : await lapse(a, res.message);
    }
    if (res.merged) {
      // mergePr ended the approval and told its DM; this only catches a row its best-effort cleanup left.
      const left = await approvalDb.deleteApproval(a);
      if (left) await tellApprovalsMerged([left], a.userId, a.headSha);
      console.info(`[merge-when-ci] ${a.repo}#${a.prNumber} merged as ${a.userId} at ${a.headSha.slice(0, 10)} (approved ${a.approvedAt.toISOString()})`);
      return { ...base, outcome: 'merged' };
    }
    // The base moved on since the checks ran: mergePr updated the branch; the next pass follows it.
    if (res.approved) return await wait(res.baseUpdated ? 'BASE_UPDATED' : 'APPROVED');
    if (res.code === 'CI_RUNNING' || res.code === 'MERGEABLE_UNKNOWN') return await wait(res.code);
    if (res.code === 'NOT_OPEN') {
      // Merged between the read above and mergePr's own: say how, not "not merged".
      const now2 = await ctx.forge.getPullRequestDetail(ctx.owner, ctx.repo, a.prNumber).catch(() => null);
      if (now2?.merged) return await foundMerged(a, now2);
    }
    return await lapse(a, lapseReason(res, a.prNumber));
  } catch (err) {
    console.warn(`[merge-when-ci] ${a.repo}#${a.prNumber}:`, err instanceof Error ? err.message : err);
    return retry(err instanceof Error ? err.message : String(err)).catch(() => ({ ...base, outcome: 'retry' as const }));
  }
}

/**
 * The PR is merged already — by this service in a run that died before it
 * dropped the row, or on the forge directly. Merged at the approved head: the
 * DM says it is in. At another head: merged elsewhere — never "not merged".
 */
async function foundMerged(a: approvalDb.ApprovalRow, detail: { headSha: string }): Promise<ApprovalOutcome> {
  const base = { nodeId: a.nodeId, number: a.prNumber };
  const atApproved = detail.headSha.toLowerCase().startsWith(a.headSha.toLowerCase());
  const row = await approvalDb.deleteApproval(a);
  if (atApproved) {
    console.info(`[merge-when-ci] ${a.repo}#${a.prNumber} found merged at the approved head ${a.headSha.slice(0, 10)}; approval closed`);
    if (row) {
      const at = slackTime(a.approvedAt.toISOString());
      await editApprovalDm(row, { text: `Merged — PR #${a.prNumber} is in (approved ${at.plain})`, mrkdwn: `Merged — PR #${a.prNumber} is in (approved ${at.mrkdwn})` });
    }
    return { ...base, outcome: 'merged' };
  }
  const reason = 'it was merged elsewhere';
  console.info(`[merge-when-ci] approval of ${a.repo}#${a.prNumber} at ${a.headSha.slice(0, 10)} closed: merged elsewhere at ${detail.headSha.slice(0, 10)}`);
  if (row) await editApprovalDm(row, `PR #${a.prNumber} was merged elsewhere (not at the head you approved) — your approval is closed`);
  return { ...base, outcome: 'lapsed', reason };
}

/**
 * Drop the approval, log why, and say so in the DM it came from. The PR then
 * waits on a person again. Only this approval — this id at this head: a run
 * for an older head never drops (or rewrites the DM of) a newer approval.
 */
async function lapse(a: approvalDb.ApprovalRow, reason: string): Promise<ApprovalOutcome> {
  const row = await approvalDb.deleteApproval(a);
  if (row) {
    console.info(`[merge-when-ci] approval of ${a.repo}#${a.prNumber} at ${a.headSha.slice(0, 10)} by ${a.userId} lapsed: ${reason}`);
    await editApprovalDm(row, `Approval of PR #${a.prNumber} lapsed — ${reason}. Not merged; if it still waits on you, a new message follows.`);
  } else {
    console.info(`[merge-when-ci] approval of ${a.repo}#${a.prNumber} at ${a.headSha.slice(0, 10)} was replaced or gone before it lapsed (${reason}); left alone`);
  }
  return { nodeId: a.nodeId, number: a.prNumber, outcome: 'lapsed', reason };
}

/**
 * A note to the agent was written on this ticket: its standing approval
 * lapses at once — the person approved a head the note asks to change. The
 * PR is on hold until the fleet's new commit (core noteHold.ts); then it
 * waits on a person again, and a new DM asks. Never throws.
 */
export async function lapseForNote(nodeId: string, note: { userId: string; at: string }): Promise<number> {
  try {
    const rows = await approvalDb.approvalsOfNode(nodeId);
    if (rows.length === 0) return 0;
    const [user] = await db.select({ name: users.name }).from(users).where(eq(users.id, note.userId));
    const reason = `changes were requested from the fleet (note by ${user?.name ?? 'someone'}, ${noteTime(note.at)})`;
    for (const a of rows) await lapse(a, reason);
    return rows.length;
  } catch (err) {
    console.warn(`[merge-when-ci] approvals of ${nodeId} not lapsed for a note:`, err instanceof Error ? err.message : err);
    return 0;
  }
}
