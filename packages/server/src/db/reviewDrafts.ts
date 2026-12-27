/** Rows of review_drafts — the AI's draft of a review step's sections (services/reviewDrafts.ts). */
import { inArray } from 'drizzle-orm';
import type { ReviewSections } from '@mindblown/core';
import { db } from './connection.js';
import { reviewDrafts } from './schema.js';

export interface StoredReviewDraft extends ReviewSections {
  nodeId: string;
  textHash: string;
  provider: string | null;
}

export async function listReviewDrafts(nodeIds: string[]): Promise<StoredReviewDraft[]> {
  if (nodeIds.length === 0) return [];
  const rows = await db.select().from(reviewDrafts).where(inArray(reviewDrafts.nodeId, nodeIds));
  return rows.map(({ createdAt: _at, ...r }) => r);
}

/** One row per node: a new draft replaces the old one. */
export async function saveReviewDraft(row: StoredReviewDraft): Promise<void> {
  const values = { ...row, createdAt: new Date() };
  const { nodeId: _id, ...set } = values;
  await db.insert(reviewDrafts).values(values).onConflictDoUpdate({ target: reviewDrafts.nodeId, set });
}
