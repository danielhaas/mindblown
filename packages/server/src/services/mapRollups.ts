/**
 * Progress and health of each map's root, for the map list. The same numbers
 * as `getMap` + `computeTree`, without loading the maps: only the columns the
 * root's rollup reads, and only for maps whose nodes changed since last time.
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { computeProgress, datedHealthLeaves, worstLeafHealth } from '@mindblown/core';
import type { HealthInput, HealthSignal, MindMap, NodeId, RollupNode } from '@mindblown/core';
import { db } from '../db/connection.js';
import { nodes } from '../db/schema.js';

export interface MapRollup {
  computedProgress: number;
  healthSignal: HealthSignal;
}

interface CachedRollup {
  fingerprint: string;
  rootNodeId: string;
  progress: number;
  /** Not the signal itself: that depends on the time and on healthThreshold. */
  datedLeaves: HealthInput[];
}

/** By map id. Holds nothing about who may see the map: callers decide that. */
const cache = new Map<string, CachedRollup>();

/**
 * One value per map that changes whenever any of its live nodes does. Postgres
 * stamps every row version with the transaction that wrote it (xmin), so this
 * sees every write path, also those that leave updated_at alone, and a slow
 * transaction that commits after a newer one. A map without live nodes is absent.
 */
async function nodeFingerprints(mapIds: string[]): Promise<Map<string, string>> {
  const rows = await db
    .select({
      mapId: nodes.mapId,
      fingerprint: sql<string>`sum(hashtextextended(${nodes.id}::text || ${nodes}.xmin::text, 0))::text`,
    })
    .from(nodes)
    .where(and(inArray(nodes.mapId, mapIds), isNull(nodes.deletedAt)))
    .groupBy(nodes.mapId);
  return new Map(rows.map((r) => [r.mapId, r.fingerprint]));
}

async function loadRollupNodes(mapId: string): Promise<Map<NodeId, RollupNode>> {
  const rows = await db
    .select({
      id: nodes.id,
      childrenOrder: nodes.childrenOrder,
      parked: nodes.parked,
      effortEstimate: nodes.effortEstimate,
      leadTime: nodes.leadTime,
      percentComplete: nodes.percentComplete,
      dueDate: nodes.dueDate,
      startDate: nodes.startDate,
      createdAt: nodes.createdAt,
    })
    .from(nodes)
    .where(and(eq(nodes.mapId, mapId), isNull(nodes.deletedAt)));
  return new Map(
    rows.map(({ childrenOrder, createdAt, ...row }) => [
      row.id,
      { ...row, childrenIds: (childrenOrder as string[] | null) ?? [], createdAt: createdAt.toISOString() },
    ]),
  );
}

export async function getMapRollups(
  maps: Array<Pick<MindMap, 'id' | 'rootNodeId' | 'healthThreshold'>>,
): Promise<Map<string, MapRollup>> {
  const result = new Map<string, MapRollup>();
  if (maps.length === 0) return result;

  // Read before the nodes: a write in between leaves an old fingerprint on
  // newer numbers, and the next call computes again. Never the other way round.
  const fingerprints = await nodeFingerprints(maps.map((m) => m.id));

  // One map after the other: one connection, and other requests get a turn in between.
  for (const map of maps) {
    const fingerprint = fingerprints.get(map.id);
    if (fingerprint === undefined) {
      cache.delete(map.id);
      result.set(map.id, { computedProgress: 0, healthSignal: 'on_track' });
      continue;
    }
    let entry = cache.get(map.id);
    if (entry?.fingerprint !== fingerprint || entry.rootNodeId !== map.rootNodeId) {
      const nodeMap = await loadRollupNodes(map.id);
      const root = nodeMap.get(map.rootNodeId);
      entry = {
        fingerprint,
        rootNodeId: map.rootNodeId,
        progress: root ? computeProgress(root, nodeMap) : 0,
        datedLeaves: root ? datedHealthLeaves(root, nodeMap) : [],
      };
      cache.set(map.id, entry);
    }
    result.set(map.id, {
      computedProgress: entry.progress,
      healthSignal: worstLeafHealth(entry.datedLeaves, map.healthThreshold),
    });
  }
  return result;
}
