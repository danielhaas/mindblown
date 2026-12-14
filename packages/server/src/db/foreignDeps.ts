/**
 * Predecessors in another map (Products 5/7). A dependency may point at a
 * node in another map of the same product; readiness, the pull and every
 * place that lists dependencies need that node's state and name, which the
 * map's own node list does not hold. One query by id reads them, with their
 * map's name, product and status workflow (done is decided by the map the
 * node lives in). Core stays pure: it gets a `foreignDone` predicate.
 *
 * A predecessor that is deleted (or never existed) is not returned — it
 * counts as satisfied, as an in-map dependency on a deleted node always has.
 */
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { buildIsDonePredicate } from '@mindblown/core';
import type { ForeignDone, ForeignPredecessor, Node as CoreNode, StatusDef } from '@mindblown/core';
import { db } from './connection.js';
import { nodes, maps } from './schema.js';
import type { DbHandle } from './nodes.js';

export interface ForeignNode {
  id: string;
  mapId: string;
  mapName: string;
  /** The predecessor's map's product; null = in no product. */
  productId: string | null;
  text: string;
  status: string | null;
  /** Done by its own map's status workflow. */
  done: boolean;
}

/** Dependency targets of `list` that are not in `list` itself. */
export function foreignTargetIds(list: Pick<CoreNode, 'id' | 'dependencies'>[]): string[] {
  const own = new Set(list.map((n) => n.id));
  const ids = new Set<string>();
  for (const n of list) for (const d of n.dependencies ?? []) if (!own.has(d.targetNodeId)) ids.add(d.targetNodeId);
  return [...ids];
}

/** Live nodes by id, with their map — no query when `ids` is empty. */
export async function loadForeignNodes(ids: string[], handle: DbHandle = db): Promise<Map<string, ForeignNode>> {
  const out = new Map<string, ForeignNode>();
  if (ids.length === 0) return out;
  const rows = await handle
    .select({
      id: nodes.id,
      mapId: nodes.mapId,
      text: nodes.text,
      status: nodes.status,
      mapName: maps.name,
      productId: maps.productId,
      statusWorkflow: maps.statusWorkflow,
    })
    .from(nodes)
    .innerJoin(maps, eq(nodes.mapId, maps.id))
    .where(and(inArray(nodes.id, ids), isNull(nodes.deletedAt)));
  for (const r of rows) {
    const isDone = buildIsDonePredicate((r.statusWorkflow as StatusDef[] | null) ?? []);
    out.set(r.id, {
      id: r.id,
      mapId: r.mapId,
      mapName: r.mapName,
      productId: r.productId ?? null,
      text: r.text,
      status: r.status ?? null,
      done: isDone(r.status ?? null),
    });
  }
  return out;
}

/** The out-of-map predecessors of a map's nodes. */
export function loadForeignPredecessors(list: Pick<CoreNode, 'id' | 'dependencies'>[], handle: DbHandle = db): Promise<Map<string, ForeignNode>> {
  return loadForeignNodes(foreignTargetIds(list), handle);
}

/** Core's predicate: a foreign predecessor that is gone counts as done. */
export function foreignDoneOf(foreign: Map<string, ForeignNode>): ForeignDone {
  return (id) => foreign.get(id)?.done ?? true;
}

/**
 * The predecessors as this caller may see them: map name and text only
 * when the caller can view that map, else just "a ticket in another map".
 */
export async function foreignPredecessorsFor(
  foreign: Map<string, ForeignNode>,
  canView: (mapId: string) => Promise<boolean>,
): Promise<ForeignPredecessor[]> {
  const visible = new Map<string, boolean>();
  for (const mapId of new Set([...foreign.values()].map((f) => f.mapId))) {
    visible.set(mapId, await canView(mapId).catch(() => false));
  }
  return [...foreign.values()].map((f) =>
    visible.get(f.mapId)
      ? { id: f.id, mapId: f.mapId, mapName: f.mapName, text: f.text, done: f.done }
      : { id: f.id, mapId: null, mapName: null, text: null, done: f.done },
  );
}
