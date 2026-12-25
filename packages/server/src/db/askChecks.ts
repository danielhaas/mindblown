/**
 * ask_checks — what the fleet's check pass found for an open ask: a
 * recommendation or a moot verdict (core askCheck.ts). One row per
 * (fleet, map, ask id), map null for a fleet-level ask; the newest check
 * replaces the one before.
 */
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { AskCheckVerdict } from '@mindblown/core';
import type { AskKey } from './asks.js';
import { db } from './connection.js';
import { askChecks, askRechecks, nodes } from './schema.js';

export interface AskCheckRow extends AskKey {
  verdict: AskCheckVerdict;
  recommendation: string | null;
  reason: string;
  evidence: string[];
  /** The ask's wording and options when it was checked (core askCheckFingerprint). */
  fingerprint: string;
  checkedAt: Date;
  checkedBy: string;
}

const keyWhere = (k: AskKey) =>
  and(eq(askChecks.fleetId, k.fleetId), k.mapId === null ? isNull(askChecks.mapId) : eq(askChecks.mapId, k.mapId), eq(askChecks.askId, k.askId));

export async function listAskChecks(fleetId: string, askIds: string[]): Promise<AskCheckRow[]> {
  if (askIds.length === 0) return [];
  const rows = await db.select().from(askChecks).where(and(eq(askChecks.fleetId, fleetId), inArray(askChecks.askId, askIds)));
  return rows.map((r) => ({ ...r, verdict: r.verdict as AskCheckVerdict, evidence: r.evidence as string[] }));
}

export async function saveAskCheck(row: AskCheckRow): Promise<void> {
  const { fleetId: _f, mapId: _m, askId: _a, ...rest } = row;
  await db
    .insert(askChecks)
    .values(row)
    .onConflictDoUpdate({ target: [askChecks.fleetId, askChecks.askId, askChecks.mapId], set: rest });
}

export async function deleteAskCheck(k: AskKey): Promise<boolean> {
  return (await db.delete(askChecks).where(keyWhere(k)).returning({ askId: askChecks.askId })).length > 0;
}

/** When these nodes last changed — a check read before that is stale. */
export async function nodesChangedAt(ids: string[]): Promise<Map<string, Date>> {
  if (ids.length === 0) return new Map();
  const rows = await db.select({ id: nodes.id, updatedAt: nodes.updatedAt }).from(nodes).where(inArray(nodes.id, ids));
  return new Map(rows.map((r) => [r.id, r.updatedAt]));
}

/** A request to the check pass to look again (Questions 6, Discuss). */
export interface AskRecheckRow extends AskKey {
  question: string;
  requestedBy: string;
  requestedAt: Date;
}

export async function listAskRechecks(fleetId: string, askIds: string[]): Promise<AskRecheckRow[]> {
  if (askIds.length === 0) return [];
  return db.select().from(askRechecks).where(and(eq(askRechecks.fleetId, fleetId), inArray(askRechecks.askId, askIds)));
}

export async function saveAskRecheck(row: AskRecheckRow): Promise<void> {
  const { fleetId: _f, mapId: _m, askId: _a, ...rest } = row;
  await db
    .insert(askRechecks)
    .values(row)
    .onConflictDoUpdate({ target: [askRechecks.fleetId, askRechecks.askId, askRechecks.mapId], set: rest });
}
