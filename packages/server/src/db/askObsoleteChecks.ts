/**
 * ask_obsolete_checks — the AI check's verdict per ask (services/askObsoleteCheck.ts).
 * A row is current while the ticket reads as it did: the node's updated_at
 * and the question's hash both unchanged.
 */
import { createHash } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { AskObsoleteVerdict } from '@mindblown/core';
import { db } from './connection.js';
import { askObsoleteChecks, askObsoleteFailures, nodes } from './schema.js';

export interface ObsoleteCheckRow {
  mapId: string;
  askId: string;
  nodeId: string;
  nodeUpdatedAt: Date;
  questionHash: string;
  /** linkedTicketsHash of what the ticket's linked tickets said (#844); null = none. */
  linkedHash: string | null;
  verdict: AskObsoleteVerdict;
  reason: string;
  provider: string;
  checkedAt: Date;
}

export function questionHash(question: string): string {
  return createHash('sha256').update(question).digest('hex').slice(0, 32);
}

export async function listChecks(mapIds: string[]): Promise<ObsoleteCheckRow[]> {
  if (mapIds.length === 0) return [];
  const rows = await db.select().from(askObsoleteChecks).where(inArray(askObsoleteChecks.mapId, mapIds));
  return rows.map((r) => ({ ...r, verdict: r.verdict as AskObsoleteVerdict }));
}

/**
 * The `probably_obsolete` verdicts still current — the ticket not changed
 * since the check read it — joined with the node's updated_at. Keyed `map|ask`.
 */
export async function currentFlags(mapIds: string[]): Promise<Map<string, ObsoleteCheckRow & { nodeNow: Date }>> {
  const out = new Map<string, ObsoleteCheckRow & { nodeNow: Date }>();
  if (mapIds.length === 0) return out;
  const rows = await db
    .select({ c: askObsoleteChecks, nodeNow: nodes.updatedAt })
    .from(askObsoleteChecks)
    .innerJoin(nodes, eq(nodes.id, askObsoleteChecks.nodeId))
    .where(and(inArray(askObsoleteChecks.mapId, mapIds), eq(askObsoleteChecks.verdict, 'probably_obsolete')));
  for (const { c, nodeNow } of rows) {
    if (nodeNow.getTime() !== c.nodeUpdatedAt.getTime()) continue;
    out.set(`${c.mapId}|${c.askId}`, { ...c, verdict: c.verdict as AskObsoleteVerdict, nodeNow });
  }
  return out;
}

export async function saveCheck(row: ObsoleteCheckRow): Promise<void> {
  const { mapId: _m, askId: _a, ...rest } = row;
  await db
    .insert(askObsoleteChecks)
    .values(row)
    .onConflictDoUpdate({ target: [askObsoleteChecks.mapId, askObsoleteChecks.askId], set: rest });
}

/** Delete a verdict — a stale badge taken off Slack (services/askObsoleteCheck.ts clearStaleObsoleteBadges). */
export async function deleteCheck(mapId: string, askId: string): Promise<void> {
  await db.delete(askObsoleteChecks).where(and(eq(askObsoleteChecks.mapId, mapId), eq(askObsoleteChecks.askId, askId)));
}

/** Every `probably_obsolete` verdict, current or not. */
export async function listFlags(): Promise<ObsoleteCheckRow[]> {
  const rows = await db.select().from(askObsoleteChecks).where(eq(askObsoleteChecks.verdict, 'probably_obsolete'));
  return rows.map((r) => ({ ...r, verdict: r.verdict as AskObsoleteVerdict }));
}

export interface ObsoleteFailureRow {
  mapId: string;
  askId: string;
  failures: number;
  lastFailedAt: Date;
}

export async function listFailures(mapIds: string[]): Promise<ObsoleteFailureRow[]> {
  if (mapIds.length === 0) return [];
  return db.select().from(askObsoleteFailures).where(inArray(askObsoleteFailures.mapId, mapIds));
}

/** One more failed read of this ask. */
export async function recordFailure(mapId: string, askId: string, at: Date): Promise<void> {
  await db
    .insert(askObsoleteFailures)
    .values({ mapId, askId, failures: 1, lastFailedAt: at })
    .onConflictDoUpdate({
      target: [askObsoleteFailures.mapId, askObsoleteFailures.askId],
      set: { failures: sql`${askObsoleteFailures.failures} + 1`, lastFailedAt: at },
    });
}

/** A read that worked: the failures are forgotten. */
export async function clearFailures(mapId: string, askId: string): Promise<void> {
  await db.delete(askObsoleteFailures).where(and(eq(askObsoleteFailures.mapId, mapId), eq(askObsoleteFailures.askId, askId)));
}
