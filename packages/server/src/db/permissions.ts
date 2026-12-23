import { db } from './connection.js';
import { mapPermissions, maps, pendingInvites, users } from './schema.js';
import { eq, and, inArray, ne, or } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';

export type PermissionLevel = 'view' | 'edit' | 'admin';

/** Onboarding 1/6: what an invite adds to the membership. Absent keys keep what is stored. */
export interface InviteMeta {
  /** The role named to the invitee ("Contributor", free text) — display only, never access. */
  roleLabel?: string | null;
  invitedBy?: string | null;
}

export async function setPermission(mapId: string, userId: string, permission: PermissionLevel, meta: InviteMeta = {}) {
  const extra: { roleLabel?: string | null; invitedBy?: string | null } = {};
  if (meta.roleLabel !== undefined) extra.roleLabel = meta.roleLabel;
  if (meta.invitedBy !== undefined) extra.invitedBy = meta.invitedBy;
  // Upsert: try insert, on conflict update
  const existing = await db
    .select()
    .from(mapPermissions)
    .where(and(eq(mapPermissions.mapId, mapId), eq(mapPermissions.userId, userId)))
    .limit(1);

  if (existing.length > 0) {
    await db
      .update(mapPermissions)
      .set({ permission, ...extra })
      .where(and(eq(mapPermissions.mapId, mapId), eq(mapPermissions.userId, userId)));
  } else {
    await db.insert(mapPermissions).values({ mapId, userId, permission, ...extra });
  }

  return { mapId, userId, permission, roleLabel: extra.roleLabel ?? existing[0]?.roleLabel ?? null };
}

/** What the signed-in person sees about their own membership (Onboarding 1/6). */
export interface MyMapAccess {
  permission: PermissionLevel | null;
  roleLabel: string | null;
  invitedByName: string | null;
  /** True until they dismiss the one-line welcome — only for people someone invited. */
  welcome: boolean;
  /** My page 1/7: the owner marked them as an idea-giver — the map lands on My page. */
  ideaGiver: boolean;
}

export async function getMyAccess(mapId: string, userId: string): Promise<MyMapAccess> {
  const permission = await getPermission(mapId, userId);
  const [row] = await db
    .select({
      roleLabel: mapPermissions.roleLabel,
      invitedBy: mapPermissions.invitedBy,
      welcomeSeenAt: mapPermissions.welcomeSeenAt,
      ideaGiver: mapPermissions.ideaGiver,
      inviterName: users.name,
    })
    .from(mapPermissions)
    .leftJoin(users, eq(users.id, mapPermissions.invitedBy))
    .where(and(eq(mapPermissions.mapId, mapId), eq(mapPermissions.userId, userId)))
    .limit(1);
  return {
    permission,
    roleLabel: row?.roleLabel ?? null,
    invitedByName: row?.inviterName ?? null,
    welcome: !!row && !!row.invitedBy && row.welcomeSeenAt === null && row.invitedBy !== userId,
    ideaGiver: row?.ideaGiver ?? false,
  };
}

/**
 * My page 1/7: mark (or unmark) a member as the map's idea-giver. Only an
 * existing membership row carries the flag; null = no such member. Access
 * stays as it is — the flag only picks where the map opens for them.
 */
export async function setIdeaGiver(mapId: string, userId: string, ideaGiver: boolean): Promise<{ mapId: string; userId: string; ideaGiver: boolean } | null> {
  const [row] = await db
    .update(mapPermissions)
    .set({ ideaGiver })
    .where(and(eq(mapPermissions.mapId, mapId), eq(mapPermissions.userId, userId)))
    .returning({ mapId: mapPermissions.mapId, userId: mapPermissions.userId, ideaGiver: mapPermissions.ideaGiver });
  return row ?? null;
}

/**
 * My page 3/7: name (or un-name) the member the map's external documents
 * came from. At most one per map: setting it clears it on every other
 * membership, in one transaction. null = no such member (nothing changed).
 */
export async function setExternalDocsSource(
  mapId: string,
  userId: string,
  externalDocsSource: boolean,
): Promise<{ mapId: string; userId: string; externalDocsSource: boolean } | null> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(mapPermissions)
      .set({ externalDocsSource })
      .where(and(eq(mapPermissions.mapId, mapId), eq(mapPermissions.userId, userId)))
      .returning({ mapId: mapPermissions.mapId, userId: mapPermissions.userId, externalDocsSource: mapPermissions.externalDocsSource });
    if (!row) return null;
    if (externalDocsSource) {
      await tx
        .update(mapPermissions)
        .set({ externalDocsSource: false })
        .where(and(eq(mapPermissions.mapId, mapId), ne(mapPermissions.userId, userId), eq(mapPermissions.externalDocsSource, true)));
    }
    return row;
  });
}

/** My page 3/7: the member the map's external documents came from, if one is named. */
export async function getExternalDocsSource(mapId: string): Promise<string | null> {
  const [row] = await db
    .select({ userId: mapPermissions.userId })
    .from(mapPermissions)
    .where(and(eq(mapPermissions.mapId, mapId), eq(mapPermissions.externalDocsSource, true)))
    .limit(1);
  return row?.userId ?? null;
}

/** The welcome was dismissed: never again for this person on this map. */
export async function markWelcomeSeen(mapId: string, userId: string): Promise<void> {
  await db
    .update(mapPermissions)
    .set({ welcomeSeenAt: new Date() })
    .where(and(eq(mapPermissions.mapId, mapId), eq(mapPermissions.userId, userId)));
}

/**
 * The user's level on the map: the creator is always admin, everyone
 * else has what `map_permissions` says, or nothing. One query — this
 * runs on every guarded request since #403, so the creator check and the
 * permission row come back together rather than in two round-trips.
 */
export async function getPermission(mapId: string, userId: string): Promise<PermissionLevel | null> {
  const [row] = await db
    .select({ createdBy: maps.createdBy, permission: mapPermissions.permission })
    .from(maps)
    .leftJoin(
      mapPermissions,
      and(eq(mapPermissions.mapId, maps.id), eq(mapPermissions.userId, userId)),
    )
    .where(eq(maps.id, mapId))
    .limit(1);
  if (!row) return null;
  if (row.createdBy === userId) return 'admin';
  return (row.permission as PermissionLevel | null) ?? null;
}

/**
 * Those of `otherIds` that somebody who can read `mapId` can't read: what
 * they hold must not be written there. Readers are people, not service
 * users, and with a public link anybody. A map that is gone is read by nobody.
 */
export async function notReadByAllOf(mapId: string, otherIds: readonly string[]): Promise<string[]> {
  const ids = [...new Set([mapId, ...otherIds])];
  const [found, members] = await Promise.all([
    db.select({ id: maps.id, createdBy: maps.createdBy, publicToken: maps.publicToken }).from(maps).where(inArray(maps.id, ids)),
    db
      .select({ mapId: mapPermissions.mapId, userId: mapPermissions.userId })
      .from(mapPermissions)
      .innerJoin(users, eq(users.id, mapPermissions.userId))
      .where(and(inArray(mapPermissions.mapId, ids), eq(users.kind, 'person'))),
  ]);
  const readers = new Map(found.map((m) => [m.id, { isPublic: !!m.publicToken, people: new Set([m.createdBy, ...members.filter((x) => x.mapId === m.id).map((x) => x.userId)]) }]));
  const here = readers.get(mapId);
  return ids.slice(1).filter((id) => {
    const there = readers.get(id);
    return !here || !there || (here.isPublic && !there.isPublic) || [...here.people].some((p) => !there.people.has(p));
  });
}

export interface ShareSuggestion {
  userId: string;
  name: string;
  email: string;
  /** One map the person is on with the inviter — "from Sonarpipe". */
  fromMap: string;
}

/** People offered at most, sorted by name. */
export const MAX_SHARE_SUGGESTIONS = 200;

/**
 * People to offer when `callerId` shares `mapId` (#847): everyone on a map
 * the caller administers (creator or admin), so no address shows up that
 * the caller could not already read on that map's Share dialog. Not the
 * caller, not those already on `mapId`, not fleet service users.
 */
export async function shareSuggestions(mapId: string, callerId: string): Promise<ShareSuggestion[]> {
  const adminMaps = await db
    .selectDistinct({ id: maps.id, name: maps.name, createdBy: maps.createdBy })
    .from(maps)
    .leftJoin(mapPermissions, and(eq(mapPermissions.mapId, maps.id), eq(mapPermissions.userId, callerId)))
    .where(or(eq(maps.createdBy, callerId), eq(mapPermissions.permission, 'admin')));
  const sources = adminMaps.filter((m) => m.id !== mapId);
  if (sources.length === 0) return [];
  const [here] = await db.select({ createdBy: maps.createdBy }).from(maps).where(eq(maps.id, mapId));
  const taken = new Set([callerId, here?.createdBy, ...(await listPermissions(mapId)).map((p) => p.userId)]);

  const members = await db
    .select({ userId: users.id, name: users.name, email: users.email, kind: users.kind, mapId: mapPermissions.mapId })
    .from(mapPermissions)
    .innerJoin(users, eq(users.id, mapPermissions.userId))
    .where(inArray(mapPermissions.mapId, sources.map((m) => m.id)));
  const creatorIds = [...new Set(sources.map((m) => m.createdBy).filter((id): id is string => !!id))];
  const creators = creatorIds.length === 0 ? [] : await db.select({ userId: users.id, name: users.name, email: users.email, kind: users.kind }).from(users).where(inArray(users.id, creatorIds));
  const mapName = new Map(sources.map((m) => [m.id, m.name]));

  const out = new Map<string, ShareSuggestion>();
  const add = (u: { userId: string; name: string; email: string; kind: string }, fromMap: string) => {
    if (u.kind !== 'person' || taken.has(u.userId) || out.has(u.userId)) return;
    out.set(u.userId, { userId: u.userId, name: u.name, email: u.email, fromMap });
  };
  for (const m of members) add(m, mapName.get(m.mapId) ?? '');
  for (const c of creators) add(c, sources.find((m) => m.createdBy === c.userId)?.name ?? '');
  return [...out.values()]
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
    .slice(0, MAX_SHARE_SUGGESTIONS);
}

export async function listPermissions(mapId: string) {
  const rows = await db
    .select({
      mapId: mapPermissions.mapId,
      userId: mapPermissions.userId,
      permission: mapPermissions.permission,
      roleLabel: mapPermissions.roleLabel,
      ideaGiver: mapPermissions.ideaGiver,
      externalDocsSource: mapPermissions.externalDocsSource,
      userName: users.name,
      userEmail: users.email,
      userKind: users.kind,
    })
    .from(mapPermissions)
    .innerJoin(users, eq(mapPermissions.userId, users.id))
    .where(eq(mapPermissions.mapId, mapId));

  return rows;
}

export async function revokePermission(mapId: string, userId: string) {
  const [deleted] = await db
    .delete(mapPermissions)
    .where(and(eq(mapPermissions.mapId, mapId), eq(mapPermissions.userId, userId)))
    .returning();
  return deleted ?? null;
}

export async function generatePublicToken(mapId: string): Promise<string | null> {
  const token = randomBytes(32).toString('hex');
  const [updated] = await db
    .update(maps)
    .set({ publicToken: token })
    .where(eq(maps.id, mapId))
    .returning({ id: maps.id, publicToken: maps.publicToken });
  return updated ? token : null;
}

export async function getMapByPublicToken(token: string) {
  const [map] = await db
    .select()
    .from(maps)
    .where(eq(maps.publicToken, token))
    .limit(1);
  return map ?? null;
}

/**
 * Check if a permission level grants at least the required level.
 * admin > edit > view
 */
export function hasPermission(actual: PermissionLevel | null, required: PermissionLevel): boolean {
  if (!actual) return false;
  const levels: Record<PermissionLevel, number> = { view: 1, edit: 2, admin: 3 };
  return levels[actual] >= levels[required];
}

/**
 * Whether a caller may see another user's email address on this map: map
 * admins see everyone's, everyone else only their own. Names are fine for
 * any member; emails are not (outsiders get view access).
 */
export function maySeeEmail(callerPerm: PermissionLevel | null, callerId: string | undefined, subjectId: string): boolean {
  return hasPermission(callerPerm, 'admin') || (!!callerId && callerId === subjectId);
}

// ── Pending Invites ──────────────────────────────────────────────

export async function createPendingInvite(
  mapId: string,
  email: string,
  permission: PermissionLevel,
  invitedBy: string,
  roleLabel: string | null = null,
) {
  const normalizedEmail = email.toLowerCase();
  // Upsert: update permission if invite already exists for this map+email
  const [existing] = await db
    .select()
    .from(pendingInvites)
    .where(and(eq(pendingInvites.mapId, mapId), eq(pendingInvites.email, normalizedEmail)))
    .limit(1);

  if (existing) {
    const [updated] = await db
      .update(pendingInvites)
      .set({ permission, roleLabel, invitedBy })
      .where(eq(pendingInvites.id, existing.id))
      .returning();
    return updated;
  }

  const [invite] = await db
    .insert(pendingInvites)
    .values({ mapId, email: normalizedEmail, permission, invitedBy, roleLabel })
    .returning();
  return invite;
}

export async function listPendingInvites(mapId: string) {
  return db
    .select({
      id: pendingInvites.id,
      mapId: pendingInvites.mapId,
      email: pendingInvites.email,
      permission: pendingInvites.permission,
      roleLabel: pendingInvites.roleLabel,
      invitedBy: pendingInvites.invitedBy,
      createdAt: pendingInvites.createdAt,
    })
    .from(pendingInvites)
    .where(eq(pendingInvites.mapId, mapId));
}

export async function revokePendingInvite(mapId: string, email: string) {
  const [deleted] = await db
    .delete(pendingInvites)
    .where(and(eq(pendingInvites.mapId, mapId), eq(pendingInvites.email, email.toLowerCase())))
    .returning();
  return deleted ?? null;
}

export async function resolvePendingInvites(email: string, userId: string): Promise<number> {
  const normalizedEmail = email.toLowerCase();
  const invites = await db
    .select()
    .from(pendingInvites)
    .where(eq(pendingInvites.email, normalizedEmail));

  if (invites.length === 0) return 0;

  for (const invite of invites) {
    await setPermission(invite.mapId, userId, invite.permission as PermissionLevel, {
      roleLabel: invite.roleLabel ?? null,
      invitedBy: invite.invitedBy,
    });
    await db.delete(pendingInvites).where(eq(pendingInvites.id, invite.id));
  }

  return invites.length;
}
