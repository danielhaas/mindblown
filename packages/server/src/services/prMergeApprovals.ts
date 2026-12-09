/**
 * "Merge when CI passes": carrying out a person's approval of a PR head
 * (stored by services/prMerge.ts mergePr `whenCiPasses`).
 *
 *   runMergeApprovals — for each standing approval (or those a check_suite
 *       webhook names): read the PR from the map's forge. Still running →
 *       keep waiting. Green → merge through mergePr as the approver, pinned
 *       to the approved head — every refusal of a merge still applies, never
 *       forced. The approval lapses (row dropped, reason logged, the DM it
 *       came from says why) when the head moved, CI turned red, the PR
 *       conflicts, went draft, closed or merged elsewhere, the approver may no
 *       longer merge, or MERGE_APPROVAL_TTL_MS passed. With the row gone the
 *       PR waits on a person again: prs_waiting and the Slack round offer it
 *       afresh, for its new state.
 *
 * Triggers: GitHub's check_suite.completed webhook (routes/integrations.ts)
 * and a sweep every MERGE_APPROVAL_SWEEP_MS (index.ts) for missed webhooks
 * and Gitea maps. A claim on the row keeps the two from merging twice.
 *
 * The fleet worker needs nothing of its own: a merge here is mergePr, so the
 * post-merge flow (afterMerge — ticket done, claim and the worker's wait note
 * released) runs as on any person's merge.
 */
import { approvalRefusal, mergeRefusal, slackDoneMessage, slackEscape, slackTime, type MergeRefusal } from '@mindblown/core';
import * as approvalDb from '../db/prMergeApprovals.js';
import { userAnswerer } from '../db/answerer.js';
import { getGitHubContextForMap } from '../lib/githubContext.js';
import { updateMessage } from '../lib/slack.js';
import { mergePr } from './prMerge.js';
import { forgetSlackPrReads } from './slack.js';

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

async function carryOut(a: approvalDb.ApprovalRow, now: Date): Promise<ApprovalOutcome> {
  const base = { nodeId: a.nodeId, number: a.prNumber };
  if (!(await approvalDb.claim(a.id, now))) return { ...base, outcome: 'busy' };
  const retry = async (reason: string): Promise<ApprovalOutcome> => {
    await approvalDb.release(a.id);
    return { ...base, outcome: 'retry', reason };
  };
  try {
    if (a.expiresAt.getTime() <= now.getTime()) return await lapse(a, 'CI did not pass within 24 h of the approval');

    const ctx = await getGitHubContextForMap(a.mapId);
    if (!ctx) return await lapse(a, 'the map has no forge connection any more');
    if (`${ctx.owner}/${ctx.repo}`.toLowerCase() !== a.repo.toLowerCase()) return await lapse(a, `the map's forge connection is no longer for ${a.repo}`);
    let detail, checks;
    try {
      detail = await ctx.forge.getPullRequestDetail(ctx.owner, ctx.repo, a.prNumber);
      checks = await ctx.forge.listCommitChecks(ctx.owner, ctx.repo, detail.headSha);
    } catch (err) {
      return await retry(err instanceof Error ? err.message : String(err));
    }
    const stop = approvalRefusal(detail, checks, a.headSha);
    if (stop) return await lapse(a, lapseReason(stop, a.prNumber));
    const pending = mergeRefusal(detail, checks, a.headSha);
    if (pending) {
      await approvalDb.release(a.id);
      return { ...base, outcome: 'waiting', reason: pending.code };
    }

    const res = await mergePr(a.userId, a.mapId, a.nodeId, {
      expectedHeadSha: a.headSha,
      ...(a.method ? { method: a.method as 'merge' | 'squash' | 'rebase' } : {}),
    });
    if (!('merged' in res)) {
      // The forge was not reachable: try again. Anything else (the ticket gone) ends it.
      return res.status === 502 ? await retry(res.message) : await lapse(a, res.message);
    }
    if (res.merged) {
      await approvalDb.deleteApproval(a.id);
      await tellMerged(a).catch((err) => console.warn(`[merge-when-ci] ${a.repo}#${a.prNumber}: merged, but the DM edit failed:`, err));
      console.info(`[merge-when-ci] ${a.repo}#${a.prNumber} merged as ${a.userId} at ${a.headSha.slice(0, 10)} (approved ${a.approvedAt.toISOString()})`);
      return { ...base, outcome: 'merged' };
    }
    if (res.approved) return { ...base, outcome: 'waiting' }; // not asked for; unreachable
    if (res.code === 'CI_RUNNING' || res.code === 'MERGEABLE_UNKNOWN') {
      await approvalDb.release(a.id);
      return { ...base, outcome: 'waiting', reason: res.code };
    }
    return await lapse(a, lapseReason(res, a.prNumber));
  } catch (err) {
    console.warn(`[merge-when-ci] ${a.repo}#${a.prNumber}:`, err instanceof Error ? err.message : err);
    return retry(err instanceof Error ? err.message : String(err)).catch(() => ({ ...base, outcome: 'retry' as const }));
  }
}

/** Drop the approval, log why, and say so in the DM it came from. The PR then waits on a person again. */
async function lapse(a: approvalDb.ApprovalRow, reason: string): Promise<ApprovalOutcome> {
  await approvalDb.deleteApproval(a.id);
  console.info(`[merge-when-ci] approval of ${a.repo}#${a.prNumber} at ${a.headSha.slice(0, 10)} by ${a.userId} lapsed: ${reason}`);
  forgetSlackPrReads(a.userId);
  if (a.slackChannel && a.slackTs) {
    const line = `Approval of PR #${a.prNumber} lapsed — ${reason}. Not merged; if it still waits on you, a new message follows.`;
    const res = await updateMessage(a.slackChannel, a.slackTs, slackDoneMessage(a.slackSummary ?? `PR #${a.prNumber}`, line)).catch((err) => ({
      ok: false as const,
      error: err instanceof Error ? err.message : String(err),
    }));
    if (!res.ok) console.warn(`[merge-when-ci] ${a.repo}#${a.prNumber}: lapse DM edit failed: ${res.error}`);
  }
  return { nodeId: a.nodeId, number: a.prNumber, outcome: 'lapsed', reason };
}

/** "Dan merged PR #N (approved HH:MM, merged when CI passed)" in the DM the approval came from. */
async function tellMerged(a: approvalDb.ApprovalRow): Promise<void> {
  forgetSlackPrReads(a.userId);
  if (!a.slackChannel || !a.slackTs) return;
  const by = await userAnswerer(a.userId);
  const at = slackTime(a.approvedAt.toISOString());
  const head = `${by} merged PR #${a.prNumber}`;
  const tail = ', merged when CI passed)';
  const res = await updateMessage(
    a.slackChannel,
    a.slackTs,
    slackDoneMessage(a.slackSummary ?? `PR #${a.prNumber}`, { text: `${head} (approved ${at.plain}${tail}`, mrkdwn: `${slackEscape(head)} (approved ${at.mrkdwn}${tail}` }),
  );
  if (!res.ok) console.warn(`[merge-when-ci] ${a.repo}#${a.prNumber}: merged, but the DM edit failed: ${res.error}`);
}
