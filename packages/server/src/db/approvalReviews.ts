/** Rows of approval_reviews — the AI's read of a proposed ticket (services/approvalReview.ts) — and approval_ai_notes, a person's note for it (#844). */
import { and, eq, inArray } from 'drizzle-orm';
import type { ApprovalReview, ApprovalReviewVerdict } from '@mindblown/core';
import { db } from './connection.js';
import { approvalAiNotes, approvalReviews, users } from './schema.js';

export interface StoredApprovalReview extends ApprovalReview {
  nodeId: string;
  textHash: string;
}

export async function listApprovalReviews(nodeIds: string[]): Promise<StoredApprovalReview[]> {
  if (nodeIds.length === 0) return [];
  const rows = await db.select().from(approvalReviews).where(inArray(approvalReviews.nodeId, nodeIds));
  return rows.map((r) => ({
    nodeId: r.nodeId,
    textHash: r.textHash,
    verdict: r.verdict as ApprovalReviewVerdict,
    reason: r.reason,
    questions: r.questions,
    provider: r.provider,
    reviewedAt: r.reviewedAt.toISOString(),
    askedAt: r.askedAt ? r.askedAt.toISOString() : null,
    askedQuestions: r.askedQuestions ?? null,
    linkedRefs: r.linkedRefs ?? [],
  }));
}

/** A new review is about new words: it replaces the row, `askedAt` included. */
export async function saveApprovalReview(row: StoredApprovalReview): Promise<void> {
  const values = {
    nodeId: row.nodeId,
    textHash: row.textHash,
    verdict: row.verdict,
    reason: row.reason,
    questions: row.questions,
    provider: row.provider,
    reviewedAt: new Date(row.reviewedAt),
    askedAt: row.askedAt ? new Date(row.askedAt) : null,
    askedQuestions: row.askedQuestions,
    linkedRefs: row.linkedRefs.length > 0 ? row.linkedRefs : null,
  };
  const { nodeId: _id, ...set } = values;
  await db.insert(approvalReviews).values(values).onConflictDoUpdate({ target: approvalReviews.nodeId, set });
}

/** Mark the review of this text as asked on the issue, with the questions as posted. No row for this text = nothing marked. */
export async function markReporterAsked(nodeId: string, textHash: string, at: Date, questions: string[]): Promise<void> {
  await db
    .update(approvalReviews)
    .set({ askedAt: at, askedQuestions: questions })
    .where(and(eq(approvalReviews.nodeId, nodeId), eq(approvalReviews.textHash, textHash)));
}

export interface StoredAiNote {
  nodeId: string;
  note: string;
  /** The writer's name; '' when the user is gone. */
  byName: string;
  setAt: Date;
}

/** The notes for these nodes, by node id. */
export async function listAiNotes(nodeIds: string[]): Promise<Map<string, StoredAiNote>> {
  if (nodeIds.length === 0) return new Map();
  const rows = await db
    .select({ nodeId: approvalAiNotes.nodeId, note: approvalAiNotes.note, setAt: approvalAiNotes.setAt, byName: users.name })
    .from(approvalAiNotes)
    .leftJoin(users, eq(users.id, approvalAiNotes.setBy))
    .where(inArray(approvalAiNotes.nodeId, nodeIds));
  return new Map(rows.map((r) => [r.nodeId, { nodeId: r.nodeId, note: r.note, byName: r.byName ?? '', setAt: r.setAt }]));
}

/** Save the note, or remove it when `note` is null. */
export async function setAiNote(nodeId: string, note: string | null, userId: string, at: Date): Promise<void> {
  if (note === null) {
    await db.delete(approvalAiNotes).where(eq(approvalAiNotes.nodeId, nodeId));
    return;
  }
  await db
    .insert(approvalAiNotes)
    .values({ nodeId, note, setBy: userId, setAt: at })
    .onConflictDoUpdate({ target: approvalAiNotes.nodeId, set: { note, setBy: userId, setAt: at } });
}
