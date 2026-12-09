/**
 * The Slack DM a "merge when CI passes" approval came from, rewritten when
 * the approval ends: merged, merged elsewhere, or lapsed. Shared by the run
 * that carries approvals out (services/prMergeApprovals.ts), mergePr's
 * success path (services/prMerge.ts — a merge ends any standing approval)
 * and the Slack approve path (services/slackInteractions.ts — when the
 * approval ended before its DM was recorded on it).
 */
import { slackDoneMessage, slackEscape, slackTime } from '@mindblown/core';
import type { ApprovalRow } from '../db/prMergeApprovals.js';
import { userAnswerer } from '../db/answerer.js';
import { getGitHubContextForMap } from '../lib/githubContext.js';
import { updateMessage } from '../lib/slack.js';
import { forgetSlackPrReads } from './slack.js';

type Line = string | { text: string; mrkdwn: string };

/** "Dan merged PR #N (approved HH:MM, merged when CI passed)". */
export async function mergedWhenCiPassedLine(userId: string, prNumber: number, approvedAt: Date): Promise<Line> {
  const by = await userAnswerer(userId);
  const at = slackTime(approvedAt.toISOString());
  const head = `${by} merged PR #${prNumber}`;
  const tail = ', merged when CI passed)';
  return { text: `${head} (approved ${at.plain}${tail}`, mrkdwn: `${slackEscape(head)} (approved ${at.mrkdwn}${tail}` };
}

/** Rewrite the approval's DM (if it has one) to `line`. Never throws. */
export async function editApprovalDm(a: ApprovalRow, line: Line): Promise<void> {
  forgetSlackPrReads(a.userId);
  if (!a.slackChannel || !a.slackTs) return;
  const res = await updateMessage(a.slackChannel, a.slackTs, slackDoneMessage(a.slackSummary ?? `PR #${a.prNumber}`, line)).catch((err) => ({
    ok: false as const,
    error: err instanceof Error ? err.message : String(err),
  }));
  if (!res.ok) console.warn(`[merge-when-ci] ${a.repo}#${a.prNumber}: DM edit failed: ${res.error}`);
}

/**
 * A merge of the PR ended these approvals (mergePr's success path): the
 * approver's own merge of the approved head reads "merged when CI passed",
 * anyone else's "merged by <name>".
 */
export async function tellApprovalsMerged(ended: ApprovalRow[], mergerId: string, mergedHeadSha: string): Promise<void> {
  for (const a of ended) {
    const own = a.userId === mergerId && mergedHeadSha.toLowerCase().startsWith(a.headSha.toLowerCase());
    const line = own ? await mergedWhenCiPassedLine(a.userId, a.prNumber, a.approvedAt) : `${await userAnswerer(mergerId)} merged PR #${a.prNumber}`;
    await editApprovalDm(a, line);
  }
}

/**
 * The approval of `headSha` ended before its DM was recorded on it (carried
 * out or lapsed in between): what the DM says instead, read from the forge.
 * Merged at that head → the merged line; else it lapsed (or the PR state
 * could not be read) — nothing claims it merged.
 */
export async function endedBeforeRecordedLine(
  a: { mapId: string; prNumber: number; headSha: string; userId: string; approvedAt: Date },
): Promise<Line> {
  try {
    const ctx = await getGitHubContextForMap(a.mapId);
    const d = ctx ? await ctx.forge.getPullRequestDetail(ctx.owner, ctx.repo, a.prNumber) : null;
    if (d?.merged) {
      return d.headSha.toLowerCase().startsWith(a.headSha.toLowerCase())
        ? mergedWhenCiPassedLine(a.userId, a.prNumber, a.approvedAt)
        : `PR #${a.prNumber} was merged elsewhere (not at the head you approved)`;
    }
  } catch {
    /* the lapse line below makes no claim about the PR */
  }
  return `Approval of PR #${a.prNumber} ended before it was carried out — not merged; if it still waits on you, a new message follows.`;
}
