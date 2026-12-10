/**
 * ask_obsolete_checks — the AI check's verdict per ask (services/askObsoleteCheck.ts).
 * A row is current while the ticket reads as it did: the node's updated_at
 * and the question's hash both unchanged.
 */
import { createHash } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import type { AskObsoleteVerdict } from '@mindblown/core';
import { db } from './connection.js';
import { askObsoleteChecks, nodes } from './schema.js';

export interface ObsoleteCheckRow {
  mapId: string;
  askId: string;
  nodeId: string;
  nodeUpdatedAt: Date;
  questionHash: string;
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
