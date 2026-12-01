/**
 * Merge risk reviews (#740): one row per review of one PR head, the newest
 * per head counts (services/mergeRisk.ts).
 */
import { and, desc, eq, gte, inArray } from 'drizzle-orm';
import type { MergeDecision, MergeReview, MergeRiskTier } from '@mindblown/core';
import { db } from './connection.js';
import { mergeReviews } from './schema.js';

type Row = typeof mergeReviews.$inferSelect;

function toCore(r: Row): MergeReview {
  return {
    id: r.id,
    mapId: r.mapId,
    nodeId: r.nodeId,
    repo: r.repo,
    number: r.prNumber,
    headSha: r.headSha,
    floor: r.floorTier as MergeRiskTier,
    reviewer: r.reviewerTier as MergeRiskTier,
    tier: r.tier as MergeRiskTier,
    reasons: Array.isArray(r.reasons) ? (r.reasons as string[]) : [],
    summary: r.summary,
    decision: r.decision as MergeDecision,
    reviewedBy: r.reviewedBy,
    reviewedAt: r.createdAt.toISOString(),
  };
}

export async function insertReview(review: Omit<MergeReview, 'id' | 'reviewedAt'>): Promise<MergeReview> {
  const [row] = await db
    .insert(mergeReviews)
    .values({
      mapId: review.mapId,
      nodeId: review.nodeId,
      repo: review.repo,
      prNumber: review.number,
      headSha: review.headSha,
      floorTier: review.floor,
      reviewerTier: review.reviewer,
      tier: review.tier,
      reasons: review.reasons,
      summary: review.summary,
      decision: review.decision,
      reviewedBy: review.reviewedBy,
    })
    .returning();
  return toCore(row);
}

/** The newest review of a node's PR — of that head when `headSha` is given (full sha). */
export async function latestReview(nodeId: string, opts: { number?: number; headSha?: string } = {}): Promise<MergeReview | null> {
  const conds = [eq(mergeReviews.nodeId, nodeId)];
  if (opts.number !== undefined) conds.push(eq(mergeReviews.prNumber, opts.number));
  if (opts.headSha) conds.push(eq(mergeReviews.headSha, opts.headSha));
  const [row] = await db
    .select()
    .from(mergeReviews)
    .where(and(...conds))
    .orderBy(desc(mergeReviews.createdAt))
    .limit(1);
  return row ? toCore(row) : null;
}

/** The newest review per node, for many nodes at once. */
export async function latestReviewsForNodes(nodeIds: string[]): Promise<Map<string, MergeReview>> {
  const out = new Map<string, MergeReview>();
  if (nodeIds.length === 0) return out;
  const rows = await db
    .select()
    .from(mergeReviews)
    .where(inArray(mergeReviews.nodeId, nodeIds))
    .orderBy(desc(mergeReviews.createdAt));
  for (const r of rows) if (!out.has(r.nodeId)) out.set(r.nodeId, toCore(r));
  return out;
}

/** Reviews on these maps since `since`, newest first. */
export async function reviewsSince(mapIds: string[], since: Date): Promise<MergeReview[]> {
  if (mapIds.length === 0) return [];
  const rows = await db
    .select()
    .from(mergeReviews)
    .where(and(inArray(mergeReviews.mapId, mapIds), gte(mergeReviews.createdAt, since)))
    .orderBy(desc(mergeReviews.createdAt));
  return rows.map(toCore);
}
