/**
 * Stale-claim sweeper (#111).
 *
 * Runs on a configurable interval and clears claims on nodes where:
 *   - claimed_by_session IS NOT NULL (the node is claimed)
 *   - claimed_at < NOW() - staleClaimHours (the claim is older than the threshold)
 *   - the node has had no activity for that long either: its newest
 *     change_event (progress, status, notes, …) is older than the threshold.
 *     The change log, not updated_at — internal writes bump updated_at.
 *   - and no live worker reports running on it under the same session
 *     (core liveWorkerClaims). A host that went to sleep goes stale after
 *     ROLLUP_STALE_MIN and stops protecting its claims.
 *
 * The stale threshold is configurable per map via `maps.stale_claim_hours`
 * (default 4h, set in migrations). This lets short-lived session pools use
 * tighter windows (e.g. 0.5h) while long-running background jobs keep a
 * looser threshold.
 *
 * The sweeper is intentionally lightweight:
 *   - It queries only claimed rows (partial index on claimed_by_session).
 *   - It issues one UPDATE per stale node (not a bulk UPDATE) so the
 *     WebSocket broadcast fires per node and connected clients see the
 *     claim drop in real-time.
 *   - Any per-node error is caught + logged; the sweep continues.
 */

import { and, eq, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import { db } from '../db/connection.js';
import { nodes, nodeColumns, maps } from '../db/schema.js';
import { dbNodeToCore } from '../db/helpers.js';
import { notDeleted } from '../db/nodes.js';
import { broadcast } from '../ws.js';
import * as events from '../db/events.js';
import { buildReleasedEvent, liveClaimKey, liveWorkerClaims } from '@mindblown/core';
import { listAllRollups } from '../db/fleet.js';

export interface StaleClaimSweepResult {
  inspected: number;
  cleared: number;
  errors: string[];
}

/**
 * Run one sweep pass: find stale claims across all maps and clear them.
 */
export async function runStaleClaimSweep(): Promise<StaleClaimSweepResult> {
  const result: StaleClaimSweepResult = { inspected: 0, cleared: 0, errors: [] };

  // Fetch all claimed nodes joined with their map's stale_claim_hours.
  // We do a raw join so we don't need to fetch all maps separately.
  const claimedRows = await db
    .select({
      node: nodeColumns,
      staleClaimHours: maps.staleClaimHours,
    })
    .from(nodes)
    .innerJoin(maps, eq(nodes.mapId, maps.id))
    .where(
      and(
        notDeleted,
        isNotNull(nodes.claimedBySession),
        isNotNull(nodes.claimedAt),
        isNull(maps.archivedAt), // archived = frozen, claims stay as they were
      ),
    );

  result.inspected = claimedRows.length;

  const now = new Date();
  const thresholdHours = (h: unknown) => (h as number) ?? 4;
  const idleFor = (since: Date) => now.getTime() - since.getTime();

  // Only claims older than the threshold can be stale — activity only makes them younger.
  const candidates = claimedRows.filter(({ node: row, staleClaimHours }) => {
    const claimedAt = row.claimedAt as Date | null;
    return claimedAt !== null && idleFor(claimedAt) >= thresholdHours(staleClaimHours) * 3_600_000;
  });
  if (candidates.length === 0) return result;

  const [lastChange, live] = await Promise.all([
    events.lastChangeAtByNode(candidates.map((c) => c.node.id as string)),
    listAllRollups().then((hosts) => liveWorkerClaims(hosts, now)),
  ]);

  for (const { node: row, staleClaimHours } of candidates) {
    try {
      const threshold = thresholdHours(staleClaimHours);
      const claimedAt = row.claimedAt as Date;
      const id = row.id as string;
      const session = row.claimedBySession as string;

      if (live.has(liveClaimKey(row.mapId as string, id, session))) continue; // a live worker is on it
      const changedAt = lastChange.get(id);
      const lastActivity = changedAt && changedAt > claimedAt ? changedAt : claimedAt;
      if (idleFor(lastActivity) < threshold * 3_600_000) continue; // recent activity

      // Stale: clear the claim
      const [updated] = await db
        .update(nodes)
        .set({
          claimedBySession: null,
          claimedAt: null,
          updatedAt: now,
        })
        // Only the claim we judged: a re-claim since the SELECT must survive.
        // Compared at ms precision — the JS Date we read carries no microseconds.
        .where(
          and(
            eq(nodes.id, id),
            eq(nodes.claimedBySession, session),
            sql`date_trunc('milliseconds', ${nodes.claimedAt}) = ${claimedAt.toISOString()}::timestamptz`,
            notDeleted,
          ),
        )
        .returning(nodeColumns);

      if (updated) {
        result.cleared++;
        const coreNode = dbNodeToCore(updated as unknown as Record<string, unknown>);
        broadcast(row.mapId as string, {
          type: 'node:updated',
          nodeId: row.id as string,
          fields: ['claimedBySession', 'claimedAt'],
          node: coreNode,
          source: 'stale_claim_sweep',
        });
        // Claim trail: without this row a swept claim is indistinguishable
        // from a worker that gave up, and the worker itself never learns
        // it lost the node.
        events
          .recordReleased(
            row.mapId as string,
            row.id as string,
            null,
            buildReleasedEvent(
              row.claimedBySession as string,
              claimedAt.toISOString(),
              'stale_sweep',
              `no activity for ${threshold}h`,
              now,
            ),
          )
          .catch(() => {});
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      result.errors.push(`node ${row.id as string}: ${msg}`);
    }
  }

  return result;
}
