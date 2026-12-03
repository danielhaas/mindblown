/**
 * Proposals (Contributions 1/5; core proposals.ts): the data beside a
 * proposal node, and its +1s. The node itself — title, text, reporter,
 * approval stamp, status — lives in `nodes`; comments in `comments`.
 */
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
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
  createdAt: Date;
}

function toRow(r: typeof nodeProposals.$inferSelect): ProposalRow {
  return {
    nodeId: r.nodeId,
    mapId: r.mapId,
    kind: r.kind === 'change' ? 'change' : 'addition',
    anchor: (r.anchor as ProposalAnchor | null) ?? null,
    declineReason: r.declineReason,
    mergedInto: r.mergedInto,
    createdAt: r.createdAt,
  };
}

export async function insertProposal(input: { nodeId: string; mapId: string; kind: ProposalKind; anchor: ProposalAnchor | null }): Promise<ProposalRow> {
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

export async function setDecision(nodeId: string, fields: { declineReason: string | null; mergedInto: string | null }): Promise<void> {
  await db.update(nodeProposals).set(fields).where(eq(nodeProposals.nodeId, nodeId));
}

/** +1 — one per user; a repeat is a no-op. Returns how many were new. */
export async function addSupporters(nodeId: string, userIds: string[]): Promise<number> {
  if (userIds.length === 0) return 0;
  const rows = await db
    .insert(proposalSupporters)
    .values(userIds.map((userId) => ({ nodeId, userId })))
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
