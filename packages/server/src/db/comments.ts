import { db } from './connection.js';
import { changeEvents, comments, nodes, users } from './schema.js';
import { eq, and, gt, lt, ne, or, inArray, isNull, isNotNull, sql, type SQL } from 'drizzle-orm';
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

/** The open (not withdrawn) notes to the agent on these tickets, oldest first, with the author's name and the pickup. */
export async function openFleetNotes(
  nodeIds: string[],
): Promise<Array<{ id: string; nodeId: string; createdAt: Date; deliveredAt: Date | null; userName: string | null }>> {
  if (nodeIds.length === 0) return [];
  return db
    .select({ id: comments.id, nodeId: comments.nodeId, createdAt: comments.createdAt, deliveredAt: comments.deliveredAt, userName: users.name })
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
 * Only notes written after the ticket's latest claim: a worker reads notes
 * only since its claim (`since=<claim time>`), so an older one was never
 * going to be picked up — it predates the claim and so the merged head's
 * work, which may well cover it. A ticket never claimed: every undelivered
 * note. Idempotent: a note marked once keeps its PR.
 */
export async function markNotesMissedByMerge(nodeId: string, prNumber: number) {
  const [claim] = await db
    .select({ at: sql<Date | string | null>`max(${changeEvents.createdAt})` })
    .from(changeEvents)
    .where(and(eq(changeEvents.nodeId, nodeId), eq(changeEvents.eventType, 'node.claimed')));
  const claimedAt = claim?.at ? new Date(claim.at) : null;
  const after = claimedAt && !Number.isNaN(claimedAt.getTime()) ? claimedAt : null;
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
        after ? gt(comments.createdAt, after) : undefined,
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

// ── A hold the fleet does not end (services/stuckNotes.ts) ─────────

/** A ticket not done (no status counts as not done). A function: built per query, not at import. */
const notDone = () => or(isNull(nodes.status), ne(nodes.status, 'done'));

/** Open notes a worker picked up between `from` and `to` — what the stuck-hold check looks at. */
export async function pickedUpOpenNotes(from: Date, to: Date) {
  return db
    .select({ id: comments.id, nodeId: comments.nodeId, mapId: nodes.mapId, stuckOnPr: comments.stuckOnPr })
    .from(comments)
    .innerJoin(nodes, eq(comments.nodeId, nodes.id))
    .where(
      and(
        eq(comments.kind, 'fleet-note'),
        isNull(comments.withdrawnAt),
        isNotNull(comments.deliveredAt),
        gt(comments.deliveredAt, from),
        lt(comments.deliveredAt, to),
        isNull(nodes.deletedAt),
        notDone(),
      ),
    );
}

/** The note held PR #`prNumber` with no push since its pickup (null: it doesn't any more). */
export async function setNoteStuck(commentId: string, prNumber: number | null) {
  await db.update(comments).set({ stuckOnPr: prNumber }).where(eq(comments.id, commentId));
}

/** The notes on this map the fleet took without a push since, still holding their PR (not withdrawn). */
export async function listStuckNotes(mapId: string) {
  return db
    .select({
      id: comments.id,
      nodeId: comments.nodeId,
      ticket: nodes.text,
      userId: comments.userId,
      text: comments.text,
      createdAt: comments.createdAt,
      deliveredAt: comments.deliveredAt,
      prNumber: comments.stuckOnPr,
    })
    .from(comments)
    .innerJoin(nodes, eq(comments.nodeId, nodes.id))
    .where(and(eq(nodes.mapId, mapId), isNull(nodes.deletedAt), notDone(), isNotNull(comments.stuckOnPr), isNull(comments.withdrawnAt)))
    .orderBy(comments.createdAt);
}
