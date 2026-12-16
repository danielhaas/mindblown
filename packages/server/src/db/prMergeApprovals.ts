/**
 * pr_merge_approvals: "merge when CI passes" — a person's approval of one
 * PR head while CI runs. The rules live in services/prMergeApprovals.ts.
 */
import { and, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import type { PrMergeApproval } from '@mindblown/core';
import { db } from './connection.js';
import { prMergeApprovals, users } from './schema.js';

export type ApprovalRow = typeof prMergeApprovals.$inferSelect;

/** A claim older than this is a crashed attempt: the next sweep may take the approval again. */
export const CLAIM_STALE_MS = 5 * 60 * 1000;

export interface NewApproval {
  mapId: string;
  nodeId: string;
  repo: string;
  prNumber: number;
  headSha: string;
  userId: string;
  method: string | null;
  approvedAt: Date;
  expiresAt: Date;
  /** Set when the approval follows a branch update from the base (services/prMerge.ts). */
  baseUpdatedAt?: Date | null;
}

/** Store (or replace) the ticket's approval — a ticket has at most one. */
export async function upsertApproval(a: NewApproval): Promise<ApprovalRow> {
  const values = { ...a, baseUpdatedAt: a.baseUpdatedAt ?? null };
  const set = { ...values, claimedAt: null, slackChannel: null, slackTs: null, slackSummary: null };
  const [row] = await db.insert(prMergeApprovals).values(values).onConflictDoUpdate({ target: prMergeApprovals.nodeId, set }).returning();
  return row;
}

/**
 * The DM the ticket's approval (of `headSha`) came from — rewritten when it
 * merges or lapses. false = no such approval any more (carried out or lapsed
 * before the DM was recorded): the caller tells the DM itself.
 */
export async function setSlackMessage(nodeId: string, headSha: string, slack: { channel: string; ts: string; summary: string }): Promise<boolean> {
  const rows = await db
    .update(prMergeApprovals)
    .set({ slackChannel: slack.channel, slackTs: slack.ts, slackSummary: slack.summary })
    .where(and(eq(prMergeApprovals.nodeId, nodeId), eq(prMergeApprovals.headSha, headSha.toLowerCase())))
    .returning({ id: prMergeApprovals.id });
  return rows.length > 0;
}

/** Every approval, or those for some PRs of one repo (a check_suite webhook). */
export async function listApprovals(filter?: { repo: string; prNumbers: number[]; headSha?: string | null }): Promise<ApprovalRow[]> {
  if (!filter) return db.select().from(prMergeApprovals);
  const byPr = filter.prNumbers.length > 0 ? inArray(prMergeApprovals.prNumber, filter.prNumbers) : undefined;
  const bySha = filter.headSha ? eq(prMergeApprovals.headSha, filter.headSha.toLowerCase()) : undefined;
  const which = byPr && bySha ? or(byPr, bySha) : (byPr ?? bySha);
  if (!which) return [];
  return db
    .select()
    .from(prMergeApprovals)
    .where(and(sql`lower(${prMergeApprovals.repo}) = ${filter.repo.toLowerCase()}`, which));
}

/** The ticket's standing approval (at most one), as a list. */
export async function approvalsOfNode(nodeId: string): Promise<ApprovalRow[]> {
  return db.select().from(prMergeApprovals).where(eq(prMergeApprovals.nodeId, nodeId));
}

/**
 * The row of this approval — the id AND the head it approved. An upsert keeps
 * the id when someone approves a newer head; a run still busy with the old
 * head must not release or drop the new approval.
 */
const thisApproval = (a: { id: string; headSha: string }) => and(eq(prMergeApprovals.id, a.id), eq(prMergeApprovals.headSha, a.headSha));

/**
 * Take an approval for one merge attempt: true for exactly one caller (the
 * webhook and the sweep, or two API processes, never both merge).
 */
export async function claim(a: { id: string; headSha: string }, now: Date = new Date()): Promise<boolean> {
  const rows = await db
    .update(prMergeApprovals)
    .set({ claimedAt: now })
    .where(
      and(
        thisApproval(a),
        or(isNull(prMergeApprovals.claimedAt), lt(prMergeApprovals.claimedAt, new Date(now.getTime() - CLAIM_STALE_MS))),
      ),
    )
    .returning({ id: prMergeApprovals.id });
  return rows.length > 0;
}

/**
 * This approval now follows a branch update from the base: who merges, how,
 * from when, until when. The row keeps its id, head and DM; the claim ends
 * (the sweep merges it once the new head's checks pass). Null when it was
 * replaced or dropped meanwhile.
 */
export async function markBaseUpdate(
  a: { id: string; headSha: string },
  set: { userId: string; method: string | null; baseUpdatedAt: Date; expiresAt: Date },
): Promise<ApprovalRow | null> {
  const [row] = await db.update(prMergeApprovals).set({ ...set, claimedAt: null }).where(thisApproval(a)).returning();
  return row ?? null;
}

/**
 * The branch update landed: the approval moves from the head it was given
 * for to the update's merge commit. Same id, DM and claim. Null when it was
 * replaced or dropped meanwhile.
 */
export async function followBaseUpdate(a: { id: string; headSha: string }, newHeadSha: string): Promise<ApprovalRow | null> {
  const [row] = await db.update(prMergeApprovals).set({ headSha: newHeadSha.toLowerCase() }).where(thisApproval(a)).returning();
  return row ?? null;
}

/** The attempt ended without a decision (forge unreachable): the next sweep tries again. */
export async function release(a: { id: string; headSha: string }): Promise<void> {
  await db.update(prMergeApprovals).set({ claimedAt: null }).where(thisApproval(a));
}

/**
 * Drop this approval; returns the row as it was dropped (its DM reference
 * included, even one recorded after the caller read it), or null when it was
 * already gone or replaced by an approval of another head.
 */
export async function deleteApproval(a: { id: string; headSha: string }): Promise<ApprovalRow | null> {
  const [row] = await db.delete(prMergeApprovals).where(thisApproval(a)).returning();
  return row ?? null;
}

/** A merge of the ticket's PR ends any standing approval of it (whoever merged, at whatever head). */
export async function deleteApprovalsForPr(nodeId: string, prNumber: number): Promise<ApprovalRow[]> {
  return db
    .delete(prMergeApprovals)
    .where(and(eq(prMergeApprovals.nodeId, nodeId), eq(prMergeApprovals.prNumber, prNumber)))
    .returning();
}

/** The standing approvals of these tickets, as surfaces show them (who, when, which head). */
export async function approvalsForNodes(nodeIds: string[]): Promise<Map<string, PrMergeApproval & { prNumber: number }>> {
  const out = new Map<string, PrMergeApproval & { prNumber: number }>();
  if (nodeIds.length === 0) return out;
  const rows = await db
    .select({ a: prMergeApprovals, name: users.name })
    .from(prMergeApprovals)
    .leftJoin(users, eq(users.id, prMergeApprovals.userId))
    .where(inArray(prMergeApprovals.nodeId, nodeIds));
  for (const { a, name } of rows) out.set(a.nodeId, { ...toCore(a, name ?? null), prNumber: a.prNumber });
  return out;
}

export function toCore(a: ApprovalRow, by: string | null): PrMergeApproval {
  return {
    userId: a.userId,
    by,
    headSha: a.headSha,
    approvedAt: a.approvedAt.toISOString(),
    expiresAt: a.expiresAt.toISOString(),
    method: (a.method as PrMergeApproval['method']) ?? null,
    ...(a.baseUpdatedAt ? { baseUpdatedAt: a.baseUpdatedAt.toISOString() } : {}),
  };
}
