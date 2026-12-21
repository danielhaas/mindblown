/**
 * The idea-giver's short mail (My page 7/7, services/ideaGiverMail.ts):
 * who gets it (map members flagged idea-giver), and per (person, map) their
 * switch, the once-a-day round and the last check (idea_giver_mails) — the
 * same claim / release rule as weekly_digests.
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from './connection.js';
import { ideaGiverMails, mapPermissions, maps, users } from './schema.js';

export interface IdeaGiver {
  mapId: string;
  mapName: string;
  userId: string;
  email: string;
}

/** Every person flagged idea-giver on a live map (fleet users never). */
export async function listIdeaGivers(): Promise<IdeaGiver[]> {
  return db
    .select({ mapId: maps.id, mapName: maps.name, userId: users.id, email: users.email })
    .from(mapPermissions)
    .innerJoin(maps, eq(maps.id, mapPermissions.mapId))
    .innerJoin(users, eq(users.id, mapPermissions.userId))
    .where(and(eq(mapPermissions.ideaGiver, true), isNull(maps.archivedAt), eq(users.kind, 'person')));
}

/** The maps among `mapIds` where this person is flagged idea-giver. */
export async function ideaGiverMapIds(userId: string, mapIds: string[]): Promise<Set<string>> {
  if (mapIds.length === 0) return new Set();
  const rows = await db
    .select({ mapId: mapPermissions.mapId })
    .from(mapPermissions)
    .where(and(eq(mapPermissions.userId, userId), eq(mapPermissions.ideaGiver, true), inArray(mapPermissions.mapId, mapIds)));
  return new Set(rows.map((r) => r.mapId));
}

export interface IdeaMailRow {
  enabled: boolean;
  lastSentOn: string | null;
  checkedAt: Date | null;
}

/** Per map, this person's row (absent = on, never checked). */
export async function personRows(userId: string, mapIds: string[]): Promise<Map<string, IdeaMailRow>> {
  if (mapIds.length === 0) return new Map();
  const rows = await db
    .select({ mapId: ideaGiverMails.mapId, enabled: ideaGiverMails.enabled, lastSentOn: ideaGiverMails.lastSentOn, checkedAt: ideaGiverMails.checkedAt })
    .from(ideaGiverMails)
    .where(and(eq(ideaGiverMails.userId, userId), inArray(ideaGiverMails.mapId, mapIds)));
  return new Map(rows.map((r) => [r.mapId, { enabled: r.enabled, lastSentOn: r.lastSentOn, checkedAt: r.checkedAt }]));
}

export async function setPersonEnabled(userId: string, mapId: string, enabled: boolean): Promise<void> {
  await db
    .insert(ideaGiverMails)
    .values({ userId, mapId, enabled })
    .onConflictDoUpdate({ target: [ideaGiverMails.userId, ideaGiverMails.mapId], set: { enabled } });
}

/**
 * Take `day` for this (person, map). Returns the last check (null = never)
 * once; null result for every later call that day or when they switched it off.
 */
export async function claimDay(userId: string, mapId: string, day: string): Promise<{ checkedAt: Date | null } | null> {
  const rows = await db
    .insert(ideaGiverMails)
    .values({ userId, mapId, lastSentOn: day })
    .onConflictDoUpdate({
      target: [ideaGiverMails.userId, ideaGiverMails.mapId],
      set: { lastSentOn: day },
      setWhere: sql`${ideaGiverMails.enabled} AND ${ideaGiverMails.lastSentOn} IS DISTINCT FROM ${day}`,
    })
    .returning({ checkedAt: ideaGiverMails.checkedAt });
  return rows[0] ?? null;
}

/** The news up to `at` is told (or there was none): the next mail starts from here. */
export async function markChecked(userId: string, mapId: string, at: Date): Promise<void> {
  await db
    .update(ideaGiverMails)
    .set({ checkedAt: at })
    .where(and(eq(ideaGiverMails.userId, userId), eq(ideaGiverMails.mapId, mapId)));
}

/**
 * The send failed: count it, and unless this was attempt `maxAttempts`
 * give the day back (last_sent_on → `previous`) so the next tick tries again.
 * The last check stays: what was not told goes into the next mail.
 */
export async function releaseDay(
  userId: string,
  mapId: string,
  day: string,
  previous: string | null,
  maxAttempts: number,
): Promise<{ attempts: number; released: boolean }> {
  const attempts = sql`CASE WHEN ${ideaGiverMails.failedOn} = ${day} THEN ${ideaGiverMails.failures} + 1 ELSE 1 END`;
  const [row] = await db
    .update(ideaGiverMails)
    .set({
      failures: attempts,
      failedOn: day,
      lastSentOn: sql`CASE WHEN ${attempts} < ${maxAttempts} THEN ${previous}::date ELSE ${ideaGiverMails.lastSentOn} END`,
    })
    .where(and(eq(ideaGiverMails.userId, userId), eq(ideaGiverMails.mapId, mapId)))
    .returning({ attempts: ideaGiverMails.failures, lastSentOn: ideaGiverMails.lastSentOn });
  if (!row) return { attempts: 0, released: false };
  return { attempts: row.attempts, released: row.lastSentOn !== day };
}
