/**
 * Merge risk levels (#740, core mergeRisk.ts).
 *
 *   recordReview  — the fleet (or a person) posts its review of a PR head.
 *                   MindBlown reads the PR's files from the forge itself,
 *                   sets the floor from them, takes the higher of floor and
 *                   reviewer, applies the ticket's merge rule and the map's
 *                   policy, stores the row and answers the decision:
 *                   merge / merge-notify / wait-approval. A head that moved
 *                   since the review is refused (HEAD_MOVED): review again.
 *   getReview     — the newest review of the ticket's PR.
 *
 * With the map's `additiveDbMayMerge` on, the floor reads each migration's
 * diff (core additiveDb.ts) and both answers carry `reviewerNote`: an
 * additive migration alone is no reason for "high".
 *
 * The map setting and its gate live in mergeRiskPolicy.ts (light imports:
 * the map routes load it).
 *
 * The approval itself is the existing merge by a person (merge_pr, the
 * Slack PR DM), pinned to the head they saw — no separate stamp.
 */
import {
  ADDITIVE_DB_REVIEWER_NOTE,
  isMergeRiskTier,
  maxTier,
  mergeDecision,
  riskFloor,
  ticketMergeRule,
  MERGE_REVIEW_MAX_REASONS,
  MERGE_REVIEW_MAX_REASON_LEN,
  MERGE_REVIEW_MAX_SUMMARY,
} from '@mindblown/core';
import type { MergeReview, MergeReviewInput, MergeRiskPolicy } from '@mindblown/core';
import * as reviewDb from '../db/mergeReviews.js';
import * as nodeDb from '../db/nodes.js';
import { forgeError, locate } from './prMerge.js';
import { mapMergeRiskPolicy, type MergeRiskError } from './mergeRiskPolicy.js';

export type { MergeRiskError };

const fail = (status: MergeRiskError['status'], code: string, message: string): MergeRiskError => ({ status, code, message });

const SHA = /^[0-9a-f]{7,64}$/i;

/** Validate what the reviewer sent; the cleaned input or the refusal. */
export function checkReviewInput(raw: unknown): MergeReviewInput | MergeRiskError {
  if (!raw || typeof raw !== 'object') return fail(400, 'VALIDATION_ERROR', 'Body must be { headSha, tier, reasons?, summary? }');
  const b = raw as Record<string, unknown>;
  if (typeof b.headSha !== 'string' || !SHA.test(b.headSha.trim())) return fail(400, 'VALIDATION_ERROR', 'headSha must be the reviewed head commit (7–64 hex characters)');
  if (!isMergeRiskTier(b.tier)) return fail(400, 'VALIDATION_ERROR', 'tier must be "safe", "low" or "high"');
  let reasons: string[] = [];
  if (b.reasons !== undefined) {
    if (!Array.isArray(b.reasons) || b.reasons.some((r) => typeof r !== 'string')) return fail(400, 'VALIDATION_ERROR', 'reasons must be a list of strings');
    reasons = (b.reasons as string[]).map((r) => r.trim()).filter(Boolean);
    if (reasons.length > MERGE_REVIEW_MAX_REASONS) return fail(400, 'VALIDATION_ERROR', `At most ${MERGE_REVIEW_MAX_REASONS} reasons`);
    if (reasons.some((r) => r.length > MERGE_REVIEW_MAX_REASON_LEN)) return fail(400, 'VALIDATION_ERROR', `A reason has at most ${MERGE_REVIEW_MAX_REASON_LEN} characters`);
  }
  let summary: string | undefined;
  if (b.summary !== undefined && b.summary !== null) {
    if (typeof b.summary !== 'string') return fail(400, 'VALIDATION_ERROR', 'summary must be a string');
    if (b.summary.length > MERGE_REVIEW_MAX_SUMMARY) return fail(400, 'VALIDATION_ERROR', `summary has at most ${MERGE_REVIEW_MAX_SUMMARY} characters`);
    summary = b.summary.trim() || undefined;
  }
  return { headSha: b.headSha.trim().toLowerCase(), tier: b.tier, reasons, ...(summary ? { summary } : {}) };
}

export async function recordReview(
  userId: string,
  mapId: string,
  nodeId: string,
  input: MergeReviewInput,
): Promise<ReviewAnswer | MergeRiskError> {
  const loc = await locate(mapId, nodeId);
  if ('status' in loc) return loc;
  const { node, ctx, repo, number } = loc;
  let detail, files;
  try {
    detail = await ctx.forge.getPullRequestDetail(ctx.owner, ctx.repo, number);
    files = await ctx.forge.listPullRequestFileStats(ctx.owner, ctx.repo, number);
  } catch (err) {
    return forgeError(err, `read PR #${number}`);
  }
  // The files must be the reviewed head's: a push between the two reads would score one head under another's sha.
  try {
    const again = await ctx.forge.getPullRequestDetail(ctx.owner, ctx.repo, number);
    if (again.headSha !== detail.headSha) {
      return fail(409, 'HEAD_MOVED', `PR #${number} moved to ${again.headSha.slice(0, 10)} while it was read — review the new head.`);
    }
  } catch (err) {
    return forgeError(err, `read PR #${number}`);
  }
  if (detail.merged || detail.state !== 'open') return fail(409, 'NOT_OPEN', `PR #${number} is ${detail.merged ? 'already merged' : 'closed'}.`);
  if (!detail.headSha.toLowerCase().startsWith(input.headSha)) {
    return fail(409, 'HEAD_MOVED', `PR #${number}'s head is now ${detail.headSha.slice(0, 10)}, not ${input.headSha.slice(0, 10)} — review the new head.`);
  }
  // The PR's real files go on the mirror: what the same-files hold reads
  // for work in flight (core inFlightFiles) — on forges whose webhook
  // brings no file list too. A failed write never fails the review.
  const paths = files.map((f) => f.path);
  if (node.linkedPr && node.linkedPr.number === number && node.linkedPr.state === 'open' && paths.join('\n') !== (node.linkedPr.changedFiles ?? []).join('\n')) {
    await nodeDb.updateNode(node.id, { linkedPr: { ...node.linkedPr, changedFiles: paths } }).catch(() => null);
  }
  const policy = await mapMergeRiskPolicy(mapId);
  const floor = riskFloor(files, policy, {
    // A forge that doesn't say how many files the PR has can't vouch the list is whole.
    filesComplete: detail.changedFiles != null && files.length >= detail.changedFiles,
  });
  const tier = maxTier(floor.tier, input.tier);
  const reasons = [...floor.reasons, ...(input.reasons ?? []).map((r) => `review: ${r}`)];
  const ticketMerge = ticketMergeRule(node.approval);
  const saved = await reviewDb.insertReview({
    mapId,
    nodeId: node.id,
    repo,
    number,
    headSha: detail.headSha,
    floor: floor.tier,
    reviewer: input.tier,
    tier,
    reasons,
    summary: input.summary ?? null,
    decision: mergeDecision(tier, policy, ticketMerge),
    reviewedBy: userId,
  });
  return withReviewerNote(saved, policy);
}

/** The reviewer's answer tells it what the map lets through by itself (additive database changes). */
export type ReviewAnswer = MergeReview & { reviewerNote?: string };

function withReviewerNote(review: MergeReview, policy: MergeRiskPolicy): ReviewAnswer {
  return policy.additiveDbMayMerge ? { ...review, reviewerNote: ADDITIVE_DB_REVIEWER_NOTE } : review;
}

/** The newest review of the ticket's PR (any head; compare `headSha` with the PR's). */
export async function getReview(mapId: string, nodeId: string): Promise<ReviewAnswer | MergeRiskError> {
  const loc = await locate(mapId, nodeId);
  if ('status' in loc) return loc;
  const review = await reviewDb.latestReview(loc.node.id, { number: loc.number });
  return review ? withReviewerNote(review, await mapMergeRiskPolicy(mapId)) : fail(404, 'NOT_REVIEWED', `PR #${loc.number} has no merge-risk review yet.`);
}
