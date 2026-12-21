/**
 * The People page's own data (Onboarding 6/6): the map's people with their
 * role label — never an email — what each says they know about, and the
 * claims fleet workers finished. Everything else on the page comes from
 * proposals and decisions (services/people.ts).
 */
import { and, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import type { AgentBuild, ExternalLink, FinishedClaim, Node, NodeReporter, PeopleMember, PersonProfile, PrMergedEvent, ReleasedEvent } from '@mindblown/core';
import { db } from './connection.js';
import { changeEvents, fleets, mapMemberProfiles, mapPermissions, maps, nodes, users } from './schema.js';

/** The map's people: its creator and everyone with a grant — fleet service users left out (they are agents). */
export async function listPeople(mapId: string): Promise<PeopleMember[]> {
  const [m] = await db.select({ createdBy: maps.createdBy }).from(maps).where(eq(maps.id, mapId));
  if (!m) return [];
  const granted = await db
    .select({ userId: users.id, name: users.name, answererName: users.answererName, kind: users.kind, permission: mapPermissions.permission, roleLabel: mapPermissions.roleLabel, ideaGiver: mapPermissions.ideaGiver, externalDocsSource: mapPermissions.externalDocsSource })
    .from(mapPermissions)
    .innerJoin(users, eq(users.id, mapPermissions.userId))
    .where(eq(mapPermissions.mapId, mapId));
  const out: PeopleMember[] = [];
  const [owner] = await db.select({ userId: users.id, name: users.name, answererName: users.answererName, kind: users.kind }).from(users).where(eq(users.id, m.createdBy));
  if (owner && owner.kind !== 'fleet') {
    const own = granted.find((g) => g.userId === owner.userId);
    out.push({ userId: owner.userId, name: owner.name, answererName: owner.answererName, permission: 'admin', roleLabel: own?.roleLabel ?? null, owner: true, ideaGiver: own?.ideaGiver ?? false, externalDocsSource: own?.externalDocsSource ?? false });
  }
  for (const g of granted) {
    if (g.kind === 'fleet' || g.userId === owner?.userId) continue;
    const permission = g.permission === 'admin' || g.permission === 'edit' ? g.permission : 'view';
    out.push({ userId: g.userId, name: g.name, answererName: g.answererName, permission, roleLabel: g.roleLabel ?? null, owner: false, ideaGiver: g.ideaGiver ?? false, externalDocsSource: g.externalDocsSource ?? false });
  }
  return out;
}

export async function listProfiles(mapId: string): Promise<PersonProfile[]> {
  const rows = await db
    .select({ userId: mapMemberProfiles.userId, knowsAbout: mapMemberProfiles.knowsAbout, hideContributions: mapMemberProfiles.hideContributions })
    .from(mapMemberProfiles)
    .where(eq(mapMemberProfiles.mapId, mapId));
  return rows.map((r) => ({ userId: r.userId, knowsAbout: r.knowsAbout ?? null, hideContributions: r.hideContributions }));
}

/** Set what a person says about themselves on a map; absent keys keep what is stored. */
export async function setProfile(mapId: string, userId: string, patch: { knowsAbout?: string | null; hideContributions?: boolean }): Promise<PersonProfile> {
  const set: { knowsAbout?: string | null; hideContributions?: boolean; updatedAt: Date } = { updatedAt: new Date() };
  if (patch.knowsAbout !== undefined) set.knowsAbout = patch.knowsAbout;
  if (patch.hideContributions !== undefined) set.hideContributions = patch.hideContributions;
  const [row] = await db
    .insert(mapMemberProfiles)
    .values({ mapId, userId, knowsAbout: patch.knowsAbout ?? null, hideContributions: patch.hideContributions ?? false })
    .onConflictDoUpdate({ target: [mapMemberProfiles.mapId, mapMemberProfiles.userId], set })
    .returning();
  return { userId: row.userId, knowsAbout: row.knowsAbout ?? null, hideContributions: row.hideContributions };
}

/** Claims released as done on the map since `since` (who finished which ticket). */
export async function finishedClaims(mapId: string, since: Date): Promise<FinishedClaim[]> {
  const rows = await db
    .select({ nodeId: changeEvents.nodeId, newValue: changeEvents.newValue, createdAt: changeEvents.createdAt })
    .from(changeEvents)
    .where(and(eq(changeEvents.mapId, mapId), eq(changeEvents.eventType, 'node.released'), gte(changeEvents.createdAt, since)));
  return rows.flatMap((r) => {
    const v = r.newValue as ReleasedEvent | null;
    if (!r.nodeId || !v || v.reason !== 'done' || typeof v.session !== 'string') return [];
    return [{ nodeId: r.nodeId, session: v.session, fleetId: v.fleetId ?? null, at: r.createdAt.toISOString() }];
  });
}

/** The live tickets among `ids`, each with its pull request: the merged one the log saw, else a PR link on the node. */
export async function builtTickets(mapId: string, ids: string[]): Promise<Map<string, { title: string; pr: AgentBuild['pr'] }>> {
  const out = new Map<string, { title: string; pr: AgentBuild['pr'] }>();
  if (ids.length === 0) return out;
  const rows = await db
    .select({ id: nodes.id, text: nodes.text, externalLinks: nodes.externalLinks })
    .from(nodes)
    .where(and(eq(nodes.mapId, mapId), inArray(nodes.id, ids), isNull(nodes.deletedAt)));
  const merged = await db
    .select({ nodeId: changeEvents.nodeId, newValue: changeEvents.newValue })
    .from(changeEvents)
    .where(and(eq(changeEvents.mapId, mapId), eq(changeEvents.eventType, 'node.pr_merged'), inArray(changeEvents.nodeId, ids)));
  const prOf = new Map<string, AgentBuild['pr']>();
  for (const e of merged) {
    const v = e.newValue as PrMergedEvent | null;
    if (e.nodeId && v?.url) prOf.set(e.nodeId, { label: `PR #${v.prNumber}`, url: v.url });
  }
  for (const r of rows) {
    const link = ((r.externalLinks ?? []) as ExternalLink[]).filter((l) => l.isPullRequest).pop();
    const pr = prOf.get(r.id) ?? (link ? { label: `PR ${/#\d+$/.exec(link.externalId)?.[0] ?? link.externalId}`, url: link.url } : null);
    out.set(r.id, { title: r.text, pr });
  }
  return out;
}

/** The map's live nodes credited to a person (reported_by a user) — the "ideas credited" on People; proposals among them are left out by the caller. */
export async function creditedNodes(mapId: string): Promise<Array<Pick<Node, 'id' | 'text' | 'reportedBy' | 'deletedAt' | 'createdAt'>>> {
  const rows = await db
    .select({ id: nodes.id, text: nodes.text, reportedBy: nodes.reportedBy, createdAt: nodes.createdAt })
    .from(nodes)
    .where(and(eq(nodes.mapId, mapId), isNull(nodes.deletedAt), sql`${nodes.reportedBy}->>'kind' = 'user'`));
  return rows.map((r) => ({ id: r.id, text: r.text, reportedBy: r.reportedBy as NodeReporter, deletedAt: null, createdAt: r.createdAt.toISOString() }));
}

export async function fleetNames(ids: string[]): Promise<Array<{ id: string; name: string }>> {
  if (ids.length === 0) return [];
  return db.select({ id: fleets.id, name: fleets.name }).from(fleets).where(inArray(fleets.id, ids));
}
