/**
 * Ask routes (Onboarding 3/6) — who an ask on a map is routed to. One row
 * per (map, ask id); see schema `askRoutes`.
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { AskRouteView, AttributionSignal, NodeReporter, RoutingMember } from '@mindblown/core';
import { db } from './connection.js';
import { askRoutes, comments, mapPermissions, maps, nodeProposals, nodes, proposalSupporters, users } from './schema.js';

export interface SetRouteInput {
  mapId: string;
  askId: string;
  /** null = anyone on the map. */
  userId: string | null;
  whoKnows: string | null;
  urgent: boolean;
  source: 'asker' | 'member';
  routedBy: string | null;
}

const columns = {
  mapId: askRoutes.mapId,
  askId: askRoutes.askId,
  userId: askRoutes.userId,
  userName: users.name,
  whoKnows: askRoutes.whoKnows,
  urgent: askRoutes.urgent,
  source: askRoutes.source,
  routedBy: askRoutes.routedBy,
  routedAt: askRoutes.routedAt,
  notifiedAt: askRoutes.notifiedAt,
};

type Raw = { [K in keyof typeof columns]: unknown };

export type StoredRoute = AskRouteView & { mapId: string; askId: string };

function toView(r: Raw): StoredRoute {
  return {
    mapId: r.mapId as string,
    askId: r.askId as string,
    userId: (r.userId as string | null) ?? null,
    userName: (r.userName as string | null) ?? null,
    anyone: r.userId === null,
    whoKnows: (r.whoKnows as string | null) ?? null,
    urgent: r.urgent as boolean,
    source: r.source === 'asker' ? 'asker' : 'member',
    routedBy: (r.routedBy as string | null) ?? null,
    routedAt: (r.routedAt as Date).toISOString(),
    notifiedAt: r.notifiedAt ? (r.notifiedAt as Date).toISOString() : null,
  };
}

function select() {
  return db.select(columns).from(askRoutes).leftJoin(users, eq(users.id, askRoutes.userId));
}

/** Route (or re-route) an ask. A new person resets the notification: they get their one message. */
export async function setRoute(input: SetRouteInput): Promise<StoredRoute> {
  const prev = await getRoute(input.mapId, input.askId);
  const samePerson = prev && prev.userId === input.userId;
  const values = {
    userId: input.userId,
    whoKnows: input.whoKnows,
    urgent: input.urgent,
    source: input.source,
    routedBy: input.routedBy,
    routedAt: new Date(),
    notifiedAt: samePerson && prev.notifiedAt ? new Date(prev.notifiedAt) : null,
  };
  await db
    .insert(askRoutes)
    .values({ mapId: input.mapId, askId: input.askId, ...values })
    .onConflictDoUpdate({ target: [askRoutes.mapId, askRoutes.askId], set: values });
  return (await getRoute(input.mapId, input.askId))!;
}

/** Only when the ask has no route yet — the asker's item must not undo a member's routing on every push. */
export async function setRouteIfAbsent(input: SetRouteInput): Promise<StoredRoute | null> {
  const rows = await db
    .insert(askRoutes)
    .values({ mapId: input.mapId, askId: input.askId, userId: input.userId, whoKnows: input.whoKnows, urgent: input.urgent, source: input.source, routedBy: input.routedBy })
    .onConflictDoNothing()
    .returning({ askId: askRoutes.askId });
  return rows.length > 0 ? getRoute(input.mapId, input.askId) : null;
}

export async function getRoute(mapId: string, askId: string): Promise<StoredRoute | null> {
  const [row] = await select().where(and(eq(askRoutes.mapId, mapId), eq(askRoutes.askId, askId)));
  return row ? toView(row) : null;
}

export async function clearRoute(mapId: string, askId: string): Promise<boolean> {
  const rows = await db
    .delete(askRoutes)
    .where(and(eq(askRoutes.mapId, mapId), eq(askRoutes.askId, askId)))
    .returning({ askId: askRoutes.askId });
  return rows.length > 0;
}

export async function listRoutes(mapIds: string[]): Promise<StoredRoute[]> {
  if (mapIds.length === 0) return [];
  const rows = await select().where(inArray(askRoutes.mapId, mapIds));
  return rows.map(toView);
}

/** Routes to this person nobody told them about yet. */
export async function listUnnotified(userId: string): Promise<StoredRoute[]> {
  const rows = await select().where(and(eq(askRoutes.userId, userId), isNull(askRoutes.notifiedAt)));
  return rows.map(toView);
}

/** Claim the one message: true when this call set it (a second sender gets false). */
export async function markNotified(mapId: string, askId: string, at: Date = new Date()): Promise<boolean> {
  const rows = await db
    .update(askRoutes)
    .set({ notifiedAt: at })
    .where(and(eq(askRoutes.mapId, mapId), eq(askRoutes.askId, askId), isNull(askRoutes.notifiedAt)))
    .returning({ askId: askRoutes.askId });
  return rows.length > 0;
}

/** Give a failed send's claim back. */
export async function unmarkNotified(mapId: string, askId: string): Promise<void> {
  await db
    .update(askRoutes)
    .set({ notifiedAt: null })
    .where(and(eq(askRoutes.mapId, mapId), eq(askRoutes.askId, askId)));
}

/** The people of a map: its owner and everyone with a grant — fleet service users left out (they can't answer). */
export async function listMapMembers(mapId: string): Promise<RoutingMember[]> {
  const [owner] = await db
    .select({ userId: users.id, name: users.name, email: users.email, answererName: users.answererName, kind: users.kind })
    .from(maps)
    .innerJoin(users, eq(users.id, maps.createdBy))
    .where(eq(maps.id, mapId));
  const granted = await db
    .select({ userId: users.id, name: users.name, email: users.email, answererName: users.answererName, kind: users.kind, permission: mapPermissions.permission })
    .from(mapPermissions)
    .innerJoin(users, eq(users.id, mapPermissions.userId))
    .where(eq(mapPermissions.mapId, mapId));
  const out: RoutingMember[] = [];
  if (owner && owner.kind !== 'fleet') out.push({ userId: owner.userId, name: owner.name, email: owner.email, answererName: owner.answererName, permission: 'admin' });
  for (const g of granted) {
    if (g.kind === 'fleet' || g.userId === owner?.userId) continue;
    const permission = g.permission === 'admin' || g.permission === 'edit' ? g.permission : 'view';
    out.push({ userId: g.userId, name: g.name, email: g.email, answererName: g.answererName, permission });
  }
  return out;
}

/**
 * Attribution traces on a set of nodes: reporters (MindBlown users), the
 * proposers among them, plain commenters and proposal supporters.
 */
export async function attributionSignals(nodeIds: string[]): Promise<AttributionSignal[]> {
  if (nodeIds.length === 0) return [];
  const out: AttributionSignal[] = [];
  const reported = await db
    .select({ id: nodes.id, reportedBy: nodes.reportedBy, proposal: nodeProposals.nodeId })
    .from(nodes)
    .leftJoin(nodeProposals, eq(nodeProposals.nodeId, nodes.id))
    .where(and(inArray(nodes.id, nodeIds), isNull(nodes.deletedAt)));
  for (const r of reported) {
    const rep = r.reportedBy as NodeReporter | null;
    if (rep?.kind === 'user') out.push({ userId: rep.userId, kind: r.proposal ? 'proposer' : 'reporter' });
  }
  const commented = await db
    .select({ userId: comments.userId })
    .from(comments)
    .where(and(inArray(comments.nodeId, nodeIds), eq(comments.kind, 'comment')));
  for (const c of commented) out.push({ userId: c.userId, kind: 'commenter' });
  const supported = await db.select({ userId: proposalSupporters.userId }).from(proposalSupporters).where(inArray(proposalSupporters.nodeId, nodeIds));
  for (const s of supported) out.push({ userId: s.userId, kind: 'supporter' });
  return out;
}

/** The related area of a node: itself, its parent, and its siblings. */
export async function areaNodeIds(mapId: string, nodeId: string): Promise<string[]> {
  const [n] = await db.select({ id: nodes.id, parentId: nodes.parentId }).from(nodes).where(and(eq(nodes.id, nodeId), eq(nodes.mapId, mapId)));
  if (!n) return [];
  const ids = new Set([n.id]);
  if (n.parentId) {
    ids.add(n.parentId);
    const sibs = await db
      .select({ id: nodes.id })
      .from(nodes)
      .where(and(eq(nodes.mapId, mapId), eq(nodes.parentId, n.parentId), isNull(nodes.deletedAt)));
    for (const s of sibs) ids.add(s.id);
  }
  return [...ids];
}

/** Proposals anchored on this wiki page. */
export async function proposalNodesOnDoc(mapId: string, docPath: string): Promise<string[]> {
  const rows = await db
    .select({ nodeId: nodeProposals.nodeId })
    .from(nodeProposals)
    .where(and(eq(nodeProposals.mapId, mapId), sql`${nodeProposals.anchor}->>'docPath' = ${docPath}`));
  return rows.map((r) => r.nodeId);
}

/** Who created the map — its owner. */
export async function getMapOwner(mapId: string): Promise<{ ownerId: string; name: string } | null> {
  const [m] = await db.select({ ownerId: maps.createdBy, name: maps.name }).from(maps).where(eq(maps.id, mapId));
  return m ?? null;
}

export async function getUserBrief(userId: string): Promise<{ name: string; email: string; kind: string } | null> {
  const [u] = await db.select({ name: users.name, email: users.email, kind: users.kind }).from(users).where(eq(users.id, userId));
  return u ?? null;
}
