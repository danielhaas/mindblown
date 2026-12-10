import { db } from './connection.js';
import { comments, nodes, users } from './schema.js';
import { eq, and, gt, inArray, isNull, isNotNull, type SQL } from 'drizzle-orm';
import type { CommentKind } from '@mindblown/core';

export interface CreateCommentInput {
  nodeId: string;
  userId: string;
  text: string;
  /** Default 'comment'. */
  kind?: CommentKind;
  /** Default now. A copy (a merged proposal's discussion) keeps the original's time. */
  at?: Date;
}

export interface ListCommentsFilter {
  kind?: CommentKind;
  /** Only comments created after this instant. */
  since?: Date;
}

export async function createComment(input: CreateCommentInput) {
  const [comment] = await db.insert(comments).values({
    nodeId: input.nodeId,
    userId: input.userId,
    text: input.text,
    kind: input.kind ?? 'comment',
    ...(input.at ? { createdAt: input.at, updatedAt: input.at } : {}),
  }).returning();
  return comment;
}

export async function listComments(nodeId: string, filter: ListCommentsFilter = {}) {
  const where: SQL[] = [eq(comments.nodeId, nodeId)];
  if (filter.kind) where.push(eq(comments.kind, filter.kind));
  if (filter.since) where.push(gt(comments.createdAt, filter.since));
  const rows = await db
    .select({
      id: comments.id,
      nodeId: comments.nodeId,
      userId: comments.userId,
      text: comments.text,
      kind: comments.kind,
      deliveredAt: comments.deliveredAt,
      withdrawnAt: comments.withdrawnAt,
      withdrawnBy: comments.withdrawnBy,
      createdAt: comments.createdAt,
      updatedAt: comments.updatedAt,
      userName: users.name,
      userEmail: users.email,
    })
    .from(comments)
    .innerJoin(users, eq(comments.userId, users.id))
    .where(and(...where))
    .orderBy(comments.createdAt);

  return rows;
}

export async function getComment(commentId: string) {
  const [comment] = await db
    .select()
    .from(comments)
    .where(eq(comments.id, commentId))
    .limit(1);
  return comment ?? null;
}

export async function updateComment(commentId: string, text: string) {
  const [updated] = await db
    .update(comments)
    .set({ text, updatedAt: new Date() })
    .where(eq(comments.id, commentId))
    .returning();
  return updated ?? null;
}

/** Mark a fleet note as picked up by the worker. Returns the updated row with the author's name. */
export async function markCommentDelivered(commentId: string, deliveredAt: Date) {
  const [updated] = await db
    .update(comments)
    .set({ deliveredAt, updatedAt: new Date() })
    .where(eq(comments.id, commentId))
    .returning();
  return updated ?? null;
}

export async function deleteComment(commentId: string) {
  const [deleted] = await db
    .delete(comments)
    .where(eq(comments.id, commentId))
    .returning();
  return deleted ?? null;
}

// ── Notes to the agent: the merge hold (core noteHold.ts) ──────────

/** The open (not withdrawn) notes to the agent on these tickets, oldest first, with the author's name. */
export async function openFleetNotes(nodeIds: string[]): Promise<Array<{ id: string; nodeId: string; createdAt: Date; userName: string | null }>> {
  if (nodeIds.length === 0) return [];
  return db
    .select({ id: comments.id, nodeId: comments.nodeId, createdAt: comments.createdAt, userName: users.name })
    .from(comments)
    .leftJoin(users, eq(comments.userId, users.id))
    .where(and(inArray(comments.nodeId, nodeIds), eq(comments.kind, 'fleet-note'), isNull(comments.withdrawnAt)))
    .orderBy(comments.createdAt);
}

/** Withdraw a note to the agent; null when it was withdrawn already (the first withdrawal stands). */
export async function withdrawComment(commentId: string, userId: string, at: Date = new Date()) {
  const [row] = await db
    .update(comments)
    .set({ withdrawnAt: at, withdrawnBy: userId, updatedAt: at })
    .where(and(eq(comments.id, commentId), isNull(comments.withdrawnAt)))
    .returning();
  return row ?? null;
}

/**
 * PR #`prNumber` of this ticket merged: its notes no worker picked up (open,
 * not delivered) are marked missed — their authors get the follow-up ask.
 * Idempotent: a note marked once keeps its PR.
 */
export async function markNotesMissedByMerge(nodeId: string, prNumber: number) {
  return db
    .update(comments)
    .set({ missedByPr: prNumber })
    .where(
      and(
        eq(comments.nodeId, nodeId),
        eq(comments.kind, 'fleet-note'),
        isNull(comments.deliveredAt),
        isNull(comments.withdrawnAt),
        isNull(comments.missedByPr),
      ),
    )
    .returning({ id: comments.id });
}

/** The notes on this map a merge came before (not withdrawn since), for the follow-up asks. */
export async function listMissedNotes(mapId: string) {
  return db
    .select({
      id: comments.id,
      nodeId: comments.nodeId,
      ticket: nodes.text,
      userId: comments.userId,
      text: comments.text,
      createdAt: comments.createdAt,
      prNumber: comments.missedByPr,
    })
    .from(comments)
    .innerJoin(nodes, eq(comments.nodeId, nodes.id))
    .where(and(eq(nodes.mapId, mapId), isNull(nodes.deletedAt), isNotNull(comments.missedByPr), isNull(comments.withdrawnAt)))
    .orderBy(comments.createdAt);
}
