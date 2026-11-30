/**
 * Rows of setup_suggestions (#723) — per person, map and suggestion key —
 * and forecast_reads, the last forecast read of a map
 * (services/setupSuggestions.ts).
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Suggestion } from '@mindblown/core';
import { db } from './connection.js';
import { forecastReads, maps, setupSuggestions, users } from './schema.js';

export interface SuggestionRow {
  userId: string;
  mapId: string;
  mapName: string;
  key: string;
  suggestion: Suggestion;
  holds: boolean;
  shownAt: Date | null;
  notNowUntil: Date | null;
  never: boolean;
}

/** The person's rows on maps that are not archived; one map when `mapId` is given. */
export async function listForUser(userId: string, mapId?: string): Promise<SuggestionRow[]> {
  const rows = await db
    .select({ s: setupSuggestions, mapName: maps.name })
    .from(setupSuggestions)
    .innerJoin(maps, eq(maps.id, setupSuggestions.mapId))
    .where(and(eq(setupSuggestions.userId, userId), isNull(maps.archivedAt), mapId ? eq(setupSuggestions.mapId, mapId) : undefined));
  return rows.map(({ s, mapName }) => ({
    userId: s.userId,
    mapId: s.mapId,
    mapName,
    key: s.suggestionKey,
    suggestion: s.suggestion as Suggestion,
    holds: s.holds,
    shownAt: s.shownAt,
    notNowUntil: s.notNowUntil,
    never: s.never,
  }));
}

/** Every row whose trigger held on the last sweep: (user, map, key, suggestion id). */
export async function listHolding(): Promise<Array<{ userId: string; mapId: string; key: string; id: string }>> {
  const rows = await db
    .select({ userId: setupSuggestions.userId, mapId: setupSuggestions.mapId, key: setupSuggestions.suggestionKey, suggestion: setupSuggestions.suggestion })
    .from(setupSuggestions)
    .where(eq(setupSuggestions.holds, true));
  return rows.map((r) => ({ userId: r.userId, mapId: r.mapId, key: r.key, id: (r.suggestion as Suggestion).id }));
}

/** The sweep found it: insert, or refresh what it says and mark it holding. Not now / Never stay. */
export async function upsertFound(userId: string, s: Suggestion): Promise<void> {
  await db
    .insert(setupSuggestions)
    .values({ userId, mapId: s.mapId, suggestionKey: s.key, suggestion: s, holds: true })
    .onConflictDoUpdate({
      target: [setupSuggestions.userId, setupSuggestions.mapId, setupSuggestions.suggestionKey],
      set: { suggestion: s, holds: true },
    });
}

/** Its trigger no longer holds (or Set it up just did it). */
export async function setHolds(userId: string, mapId: string, key: string, holds: boolean): Promise<void> {
  await db
    .update(setupSuggestions)
    .set({ holds })
    .where(and(eq(setupSuggestions.userId, userId), eq(setupSuggestions.mapId, mapId), eq(setupSuggestions.suggestionKey, key)));
}

/** Not now (until) or Never; false when there is no such row. */
export async function setDismissal(userId: string, mapId: string, key: string, patch: { notNowUntil?: Date | null; never?: boolean }): Promise<boolean> {
  const rows = await db
    .update(setupSuggestions)
    .set(patch)
    .where(and(eq(setupSuggestions.userId, userId), eq(setupSuggestions.mapId, mapId), eq(setupSuggestions.suggestionKey, key)))
    .returning({ key: setupSuggestions.suggestionKey });
  return rows.length > 0;
}

/** First shown now — rows already shown keep their time. */
export async function markShown(userId: string, rows: Array<{ mapId: string; key: string }>, at: Date): Promise<void> {
  for (const r of rows) {
    await db
      .update(setupSuggestions)
      .set({ shownAt: at })
      .where(
        and(
          eq(setupSuggestions.userId, userId),
          eq(setupSuggestions.mapId, r.mapId),
          eq(setupSuggestions.suggestionKey, r.key),
          isNull(setupSuggestions.shownAt),
        ),
      );
  }
}

/** A completion_forecast / remaining_work read of this map. */
export async function noteForecastRead(mapId: string, at: Date = new Date()): Promise<void> {
  await db.insert(forecastReads).values({ mapId, readAt: at }).onConflictDoUpdate({ target: forecastReads.mapId, set: { readAt: sql`excluded.read_at` } });
}

/** mapId → the last forecast read (ISO); maps never read are absent. */
export async function forecastReadsOf(mapIds: string[]): Promise<Map<string, string>> {
  if (mapIds.length === 0) return new Map();
  const rows = await db.select().from(forecastReads).where(inArray(forecastReads.mapId, mapIds));
  return new Map(rows.map((r) => [r.mapId, r.readAt.toISOString()]));
}

/** Is this user a person? Suggestions go to people only — never to fleet, agent or service users. */
export async function isPerson(userId: string): Promise<boolean> {
  const [row] = await db.select({ kind: users.kind }).from(users).where(eq(users.id, userId));
  return row?.kind === 'person';
}

/** Every person's id. */
export async function listPersonIds(): Promise<string[]> {
  const rows = await db.select({ id: users.id }).from(users).where(eq(users.kind, 'person'));
  return rows.map((r) => r.id);
}
