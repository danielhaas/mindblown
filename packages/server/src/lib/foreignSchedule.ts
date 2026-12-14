/**
 * Predecessors in another map, with their dates (Products 6/7). A dependency
 * on a node of another map of the product is a fixed constraint on this
 * map's schedule: that node's bar from ITS map's own schedule (projected, or
 * where it actually finished when done). Not a merged schedule — each map is
 * scheduled on its own and only the date crosses over.
 *
 * Each predecessor map is scheduled once per call (`cache`), with its own
 * predecessors in turn; a loop of maps (A waits on B, B on A, on different
 * nodes) is cut where it closes: the inner map is then scheduled without the
 * outer one's dates.
 */
import { computeTree } from '@mindblown/core';
import type { MindMap, Node as CoreNode, PersonLeave } from '@mindblown/core';
import { getMap } from '../db/maps.js';
import { withMapLeave } from '../db/leave.js';
import { loadForeignPredecessors } from '../db/foreignDeps.js';
import { computeMapSchedule, type ForeignScheduled } from './mapSchedule.js';

type MapData = { map: MindMap; nodes: CoreNode[]; leave?: PersonLeave[] };
type Projected = { data: MapData & { leave: PersonLeave[] }; projection: ReturnType<typeof computeMapSchedule> };
export type ScheduleCache = Map<string, Promise<Projected | null>>;

/** `data` with `foreign` attached — what computeMapSchedule reads. Best effort: a failed read schedules without them. */
export async function withForeignSchedule<T extends MapData>(
  data: T,
  cache: ScheduleCache = new Map(),
  stack: ReadonlySet<string> = new Set([data.map.id]),
): Promise<T & { foreign: ForeignScheduled[] }> {
  const foreign: ForeignScheduled[] = [];
  try {
    const nodes = await loadForeignPredecessors(data.nodes);
    for (const f of nodes.values()) {
      if (f.mapId === data.map.id || stack.has(f.mapId)) continue;
      const other = await projectionOf(f.mapId, cache, stack);
      const bar = other?.projection.schedule.find((s) => s.nodeId === f.id);
      if (!other || !bar) continue; // parked over there, or the map is gone: nothing to wait for
      const span = other.projection.barSpan(bar);
      const health = computeTree(other.data.nodes, other.data.map.healthThreshold).get(f.id)?.healthSignal ?? 'on_track';
      const lateDays = other.projection.dueViolations.find((v) => v.nodeId === f.id)?.lateDays ?? 0;
      foreign.push({
        id: f.id,
        mapId: f.mapId,
        mapName: f.mapName,
        text: f.text,
        done: f.done,
        start: span.start,
        end: span.end,
        health,
        lateDays,
      });
    }
  } catch {
    /* scheduled without the other maps' dates */
  }
  return { ...data, foreign };
}

function projectionOf(mapId: string, cache: ScheduleCache, stack: ReadonlySet<string>): Promise<Projected | null> {
  let p = cache.get(mapId);
  if (!p) {
    p = (async () => {
      const loaded = await getMap(mapId);
      if (!loaded) return null;
      const data = await withForeignSchedule(await withMapLeave(loaded), cache, new Set([...stack, mapId]));
      return { data, projection: computeMapSchedule(data) };
    })().catch(() => null);
    cache.set(mapId, p);
  }
  return p;
}
