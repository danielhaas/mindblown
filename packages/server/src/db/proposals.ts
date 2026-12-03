/**
 * Proposals (Contributions 1/5; core proposals.ts): the data beside a
 * proposal node, and its +1s. The node itself — title, text, reporter,
 * approval stamp, status — lives in `nodes`; comments in `comments`.
 */
import { and, asc, eq, gt, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import type { ProposalAnchor, ProposalKind } from '@mindblown/core';
import { db } from './connection.js';
import { comments, nodeProposals, nodes, proposalSupporters, users } from './schema.js';

export interface ProposalRow {
  nodeId: string;
  mapId: string;
  kind: ProposalKind;
  anchor: ProposalAnchor | null;
  declineReason: string | null;
  mergedInto: string | null;
  /** The decider's note on a merge; null when none. */
  mergeNote: string | null;
  createdAt: Date;
  /** Contributions 5/5: when the ship was seen (and told); null before. */
  shippedAt: Date | null;
  /** The wiki change that credits the proposer, if the docs update made one. */
  shipDocChangeId: string | null;
  /** Marked spam by an editor; null otherwise. */
  spamAt: Date | null;
  /** The open ticket or proposal the duplicate check flagged at filing. */
  duplicateOf: string | null;
}

function toRow(r: typeof nodeProposals.$inferSelect): ProposalRow {
  return {
    nodeId: r.nodeId,
    mapId: r.mapId,
    kind: r.kind === 'change' ? 'change' : 'addition',
    anchor: (r.anchor as ProposalAnchor | null) ?? null,
    declineReason: r.declineReason,
    mergedInto: r.mergedInto,
    mergeNote: r.mergeNote ?? null,
    createdAt: r.createdAt,
    shippedAt: r.shippedAt ?? null,
    shipDocChangeId: r.shipDocChangeId ?? null,
    spamAt: r.spamAt ?? null,
    duplicateOf: r.duplicateOf ?? null,
  };
}

export async function insertProposal(input: {
  nodeId: string;
  mapId: string;
  kind: ProposalKind;
  anchor: ProposalAnchor | null;
  duplicateOf?: string | null;
}): Promise<ProposalRow> {
  const [row] = await db.insert(nodeProposals).values(input).returning();
  return toRow(row);
}

/** The proposal of this node, if the node is live and is one. */
export async function getProposal(nodeId: string): Promise<ProposalRow | null> {
  const [row] = await db
    .select({ p: nodeProposals })
    .from(nodeProposals)
    .innerJoin(nodes, eq(nodes.id, nodeProposals.nodeId))
    .where(and(eq(nodeProposals.nodeId, nodeId), isNull(nodes.deletedAt)));
  return row ? toRow(row.p) : null;
}

/** The map's live proposals, oldest first. */
export async function listProposals(mapId: string): Promise<ProposalRow[]> {
  const rows = await db
    .select({ p: nodeProposals })
    .from(nodeProposals)
    .innerJoin(nodes, eq(nodes.id, nodeProposals.nodeId))
    .where(and(eq(nodeProposals.mapId, mapId), isNull(nodes.deletedAt)))
    .orderBy(asc(nodeProposals.createdAt));
  return rows.map((r) => toRow(r.p));
}

export async function setDecision(nodeId: string, fields: { declineReason: string | null; mergedInto: string | null; mergeNote?: string | null; spamAt?: Date | null }): Promise<void> {
  await db.update(nodeProposals).set(fields).where(eq(nodeProposals.nodeId, nodeId));
}

/**
 * +1 — one per user; a repeat is a no-op. Returns how many were new.
 * `at`: a carried-over +1 (a merge) keeps its original time, so it never
 * counts against the person's rate limit again.
 */
export async function addSupporters(nodeId: string, userIds: string[], at?: Map<string, Date>): Promise<number> {
  if (userIds.length === 0) return 0;
  const rows = await db
    .insert(proposalSupporters)
    .values(userIds.map((userId) => (at?.has(userId) ? { nodeId, userId, createdAt: at.get(userId)! } : { nodeId, userId })))
    .onConflictDoNothing()
    .returning({ userId: proposalSupporters.userId });
  return rows.length;
}

export async function removeSupporter(nodeId: string, userId: string): Promise<void> {
  await db.delete(proposalSupporters).where(and(eq(proposalSupporters.nodeId, nodeId), eq(proposalSupporters.userId, userId)));
}

export interface SupporterRow {
  nodeId: string;
  userId: string;
  userName: string | null;
  createdAt: Date;
}

/** The +1s on these proposals, oldest first. */
export async function listSupporters(nodeIds: string[]): Promise<SupporterRow[]> {
  if (nodeIds.length === 0) return [];
  return db
    .select({ nodeId: proposalSupporters.nodeId, userId: proposalSupporters.userId, userName: users.name, createdAt: proposalSupporters.createdAt })
    .from(proposalSupporters)
    .leftJoin(users, eq(users.id, proposalSupporters.userId))
    .where(inArray(proposalSupporters.nodeId, nodeIds))
    .orderBy(asc(proposalSupporters.createdAt));
}

/** Plain comments per node (notes to the agent are not part of the discussion). */
export async function commentCounts(nodeIds: string[]): Promise<Map<string, number>> {
  if (nodeIds.length === 0) return new Map();
  const rows = await db
    .select({ nodeId: comments.nodeId, n: sql<number>`count(*)::int` })
    .from(comments)
    .where(and(inArray(comments.nodeId, nodeIds), eq(comments.kind, 'comment')))
    .groupBy(comments.nodeId);
  return new Map(rows.map((r) => [r.nodeId, Number(r.n)]));
}

/** Which of these nodes are proposals (live or not) — they wait in the decider's inbox, not as approvals. */
export async function proposalNodeIds(nodeIds: string[]): Promise<Set<string>> {
  if (nodeIds.length === 0) return new Set();
  const rows = await db.select({ nodeId: nodeProposals.nodeId }).from(nodeProposals).where(inArray(nodeProposals.nodeId, nodeIds));
  return new Set(rows.map((r) => r.nodeId));
}

// ── Abuse controls ───────────────────────────────────────────────

/** The map's proposal nodes an editor marked spam (spam_at set). */
export async function spamProposalIds(mapId: string): Promise<Set<string>> {
  const rows = await db
    .select({ nodeId: nodeProposals.nodeId })
    .from(nodeProposals)
    .where(and(eq(nodeProposals.mapId, mapId), isNotNull(nodeProposals.spamAt)));
  return new Set(rows.map((r) => r.nodeId));
}

/** How many since `since` — this person, this map. Deleted proposal nodes still count. */
export interface RecentCounts {
  hour: number;
  day: number;
}

function counts(rows: Array<{ at: Date }>, now: Date): RecentCounts {
  const hourAgo = now.getTime() - 3_600_000;
  return { hour: rows.filter((r) => r.at.getTime() > hourAgo).length, day: rows.length };
}

const dayBefore = (now: Date) => new Date(now.getTime() - 86_400_000);

/** Proposals this person filed on the map in the last hour / day. */
export async function recentProposalCounts(mapId: string, userId: string, now: Date = new Date()): Promise<RecentCounts> {
  const rows = await db
    .select({ at: nodeProposals.createdAt })
    .from(nodeProposals)
    .innerJoin(nodes, eq(nodes.id, nodeProposals.nodeId))
    .where(and(eq(nodeProposals.mapId, mapId), eq(nodes.createdBy, userId), gt(nodeProposals.createdAt, dayBefore(now))));
  return counts(rows, now);
}

/** +1s this person gave on the map (proposals and tickets) in the last hour / day. */
export async function recentSupportCounts(mapId: string, userId: string, now: Date = new Date()): Promise<RecentCounts> {
  const rows = await db
    .select({ at: proposalSupporters.createdAt })
    .from(proposalSupporters)
    .innerJoin(nodes, eq(nodes.id, proposalSupporters.nodeId))
    .where(and(eq(nodes.mapId, mapId), eq(proposalSupporters.userId, userId), gt(proposalSupporters.createdAt, dayBefore(now))));
  return counts(rows, now);
}

/** Comments this person wrote on the map's proposals in the last hour / day. */
export async function recentCommentCounts(mapId: string, userId: string, now: Date = new Date()): Promise<RecentCounts> {
  const rows = await db
    .select({ at: comments.createdAt })
    .from(comments)
    .innerJoin(nodeProposals, eq(nodeProposals.nodeId, comments.nodeId))
    .where(and(eq(nodeProposals.mapId, mapId), eq(comments.userId, userId), gt(comments.createdAt, dayBefore(now))));
  return counts(rows, now);
}

/** This person's proposals on the map since `since` (live or deleted): their titles, for the near-identical check. */
export async function recentProposalTitles(mapId: string, userId: string, since: Date): Promise<Array<{ nodeId: string; title: string }>> {
  return db
    .select({ nodeId: nodeProposals.nodeId, title: nodes.text })
    .from(nodeProposals)
    .innerJoin(nodes, eq(nodes.id, nodeProposals.nodeId))
    .where(and(eq(nodeProposals.mapId, mapId), eq(nodes.createdBy, userId), gt(nodeProposals.createdAt, since)));
}

/** Has this person written exactly this comment on the node already? */
export async function hasSameComment(nodeId: string, userId: string, text: string): Promise<boolean> {
  const [row] = await db
    .select({ id: comments.id })
    .from(comments)
    .where(and(eq(comments.nodeId, nodeId), eq(comments.userId, userId), eq(comments.kind, 'comment'), eq(comments.text, text)))
    .limit(1);
  return !!row;
}

// ── Closing the loop (Contributions 5/5) ─────────────────────────

/** Claim the decision message: true once per proposal, false after. */
export async function claimDecisionNotice(nodeId: string, at: Date = new Date()): Promise<boolean> {
  const rows = await db
    .update(nodeProposals)
    .set({ decisionNotifiedAt: at })
    .where(and(eq(nodeProposals.nodeId, nodeId), isNull(nodeProposals.decisionNotifiedAt)))
    .returning({ nodeId: nodeProposals.nodeId });
  return rows.length > 0;
}

/** Claim the ship: true once per proposal, false after — the one ship message, the one docs update. */
export async function claimShipped(nodeId: string, at: Date = new Date()): Promise<boolean> {
  const rows = await db
    .update(nodeProposals)
    .set({ shippedAt: at })
    .where(and(eq(nodeProposals.nodeId, nodeId), isNull(nodeProposals.shippedAt)))
    .returning({ nodeId: nodeProposals.nodeId });
  return rows.length > 0;
}

export async function setShipDocChange(nodeId: string, docChangeId: string): Promise<void> {
  await db.update(nodeProposals).set({ shipDocChangeId: docChangeId }).where(eq(nodeProposals.nodeId, nodeId));
}

/**
 * Live proposals that may still ship: not seen shipped yet, decided —
 * accepted (approved) or merged into a ticket. Declined ones never ship.
 */
export async function listShipCandidates(): Promise<ProposalRow[]> {
  const rows = await db
    .select({ p: nodeProposals })
    .from(nodeProposals)
    .innerJoin(nodes, eq(nodes.id, nodeProposals.nodeId))
    .where(
      and(
        isNull(nodes.deletedAt),
        isNull(nodeProposals.shippedAt),
        or(isNotNull(nodeProposals.mergedInto), sql`${nodes.approval}->>'state' = 'approved'`),
      ),
    )
    .orderBy(asc(nodeProposals.createdAt));
  return rows.map((r) => toRow(r.p));
}
