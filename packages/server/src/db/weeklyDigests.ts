/**
 * The weekly "what changed" message (Onboarding 5/6, services/weeklyDigest.ts):
 * the map's switch and weekday (maps.weekly_digest / weekly_digest_day),
 * and per (person, map) the opt-out and the once-a-week bookkeeping
 * (weekly_digests) — the same claim / release rule as digest_mails.
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { WEEKLY_DEFAULT_WEEKDAY } from '@mindblown/core';
import { db } from './connection.js';
import { maps, weeklyDigests } from './schema.js';

export interface MapWeekly {
  enabled: boolean;
  /** 0 = Sunday … 6 = Saturday. */
  weekday: number;
}

export async function getMapWeekly(mapId: string): Promise<MapWeekly | null> {
  const [row] = await db.select({ on: maps.weeklyDigest, day: maps.weeklyDigestDay }).from(maps).where(eq(maps.id, mapId));
  return row ? { enabled: row.on, weekday: row.day ?? WEEKLY_DEFAULT_WEEKDAY } : null;
}

export async function setMapWeekly(mapId: string, patch: Partial<MapWeekly>): Promise<MapWeekly | null> {
  const set: Partial<typeof maps.$inferInsert> = {};
  if (patch.enabled !== undefined) set.weeklyDigest = patch.enabled;
  if (patch.weekday !== undefined) set.weeklyDigestDay = patch.weekday;
  if (Object.keys(set).length > 0) await db.update(maps).set(set).where(eq(maps.id, mapId));
  return getMapWeekly(mapId);
}

/** Live maps with the weekly message on and `weekday` as their day. */
export async function mapsDueOn(weekday: number): Promise<Array<{ id: string; name: string }>> {
  const day = sql`COALESCE(${maps.weeklyDigestDay}, ${WEEKLY_DEFAULT_WEEKDAY})`;
  return db
    .select({ id: maps.id, name: maps.name })
    .from(maps)
    .where(and(eq(maps.weeklyDigest, true), isNull(maps.archivedAt), sql`${day} = ${weekday}`));
}

/** Per map, this person's row (absent = on, never sent). */
export async function personRows(userId: string, mapIds: string[]): Promise<Map<string, { enabled: boolean; lastSentOn: string | null }>> {
  if (mapIds.length === 0) return new Map();
  const rows = await db
    .select({ mapId: weeklyDigests.mapId, enabled: weeklyDigests.enabled, lastSentOn: weeklyDigests.lastSentOn })
    .from(weeklyDigests)
    .where(and(eq(weeklyDigests.userId, userId), inArray(weeklyDigests.mapId, mapIds)));
  return new Map(rows.map((r) => [r.mapId, { enabled: r.enabled, lastSentOn: r.lastSentOn }]));
}

/** The map's rows by person. */
export async function mapRows(mapId: string): Promise<Map<string, { enabled: boolean; lastSentOn: string | null }>> {
  const rows = await db
    .select({ userId: weeklyDigests.userId, enabled: weeklyDigests.enabled, lastSentOn: weeklyDigests.lastSentOn })
    .from(weeklyDigests)
    .where(eq(weeklyDigests.mapId, mapId));
  return new Map(rows.map((r) => [r.userId, { enabled: r.enabled, lastSentOn: r.lastSentOn }]));
}

export async function setPersonEnabled(userId: string, mapId: string, enabled: boolean): Promise<void> {
  await db
    .insert(weeklyDigests)
    .values({ userId, mapId, enabled })
    .onConflictDoUpdate({ target: [weeklyDigests.userId, weeklyDigests.mapId], set: { enabled } });
}

/**
 * Take `day` for this (person, map): true once, false for every later call
 * that day (a second tick, a second API process) or when they opted out.
 */
export async function claimWeek(userId: string, mapId: string, day: string): Promise<boolean> {
  const rows = await db
    .insert(weeklyDigests)
    .values({ userId, mapId, lastSentOn: day })
    .onConflictDoUpdate({
      target: [weeklyDigests.userId, weeklyDigests.mapId],
      set: { lastSentOn: day },
      setWhere: sql`${weeklyDigests.enabled} AND ${weeklyDigests.lastSentOn} IS DISTINCT FROM ${day}`,
    })
    .returning({ userId: weeklyDigests.userId });
  return rows.length > 0;
}

/**
 * The send failed: count it, and unless this was attempt `maxAttempts`
 * give the day back (last_sent_on → `previous`) so the next tick tries again.
 */
export async function releaseWeek(
  userId: string,
  mapId: string,
  day: string,
  previous: string | null,
  maxAttempts: number,
): Promise<{ attempts: number; released: boolean }> {
  const attempts = sql`CASE WHEN ${weeklyDigests.failedOn} = ${day} THEN ${weeklyDigests.failures} + 1 ELSE 1 END`;
  const [row] = await db
    .update(weeklyDigests)
    .set({
      failures: attempts,
      failedOn: day,
      lastSentOn: sql`CASE WHEN ${attempts} < ${maxAttempts} THEN ${previous}::date ELSE ${weeklyDigests.lastSentOn} END`,
    })
    .where(and(eq(weeklyDigests.userId, userId), eq(weeklyDigests.mapId, mapId)))
    .returning({ attempts: weeklyDigests.failures, lastSentOn: weeklyDigests.lastSentOn });
  if (!row) return { attempts: 0, released: false };
  return { attempts: row.attempts, released: row.lastSentOn !== day };
}
