/**
 * Fleet journal loader — collects what core `buildFleetJournal` needs for
 * a set of maps and one window, from the three substrates the fleet writes
 * into. One map is the map route; a fleet's connected maps (#479) is the
 * fleet route, and then every entry names its map.
 *
 *   change_events  — claim trail (node.claimed / released / pr_merged),
 *                    knob writes (map.field_changed), status → blocked
 *   fleet_ticks    — the orchestrator's judgment every ~30 min
 *   nodes          — completed_at / created_at inside the window
 *
 * The claim trail of a delivered node may start before the window (a
 * ticket pulled at 16:50, delivered at 17:30 is "last night's" delivery)
 * so those events are fetched per node over a longer reach, not by the
 * window. The assembly itself is pure and lives in core.
 */
import { and, desc, eq, gte, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { buildFleetJournal, JOURNAL_EVENT_TYPES, redactTick } from '@mindblown/core';
import type { ExternalLink, FleetJournal, FleetTickPayload, JournalEventRow, JournalNodeRow } from '@mindblown/core';
import { db } from '../db/connection.js';
import * as fleetEntityDb from '../db/fleets.js';
import { changeEvents, fleets, fleetTicks, nodes, nodeColumns, type NodeRow, users, versions } from '../db/schema.js';
import { getFleetForUser } from './fleets.js';

/** Longest window a single read serves — a month of a busy fleet is ~1500 ticks and thousands of events. */
export const MAX_WINDOW_MS = 31 * 86_400_000;
/** How far back a delivered node's claim trail is read. */
const TRAIL_REACH_MS = 14 * 86_400_000;
const EVENT_LIMIT = 5000;
const TICK_LIMIT = 2000;
/** Nodes completed or created in the window — a month on a busy map is a few hundred; this is a runaway guard, not a page size. */
const NODE_LIMIT = 5000;

const CLAIM_TRAIL_TYPES = ['node.claimed', 'node.released', 'node.pr_merged'];

function iso(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  return d instanceof Date ? d.toISOString() : d;
}

function toEventRow(r: typeof changeEvents.$inferSelect, tag: boolean): JournalEventRow {
  return {
    ...(tag ? { mapId: r.mapId } : {}),
    eventType: r.eventType,
    nodeId: r.nodeId,
    userId: r.userId,
    fieldName: r.fieldName,
    oldValue: r.oldValue,
    newValue: r.newValue,
    createdAt: r.createdAt.toISOString(),
  };
}

function toNodeRow(r: NodeRow, tag: boolean): JournalNodeRow {
  return {
    ...(tag ? { mapId: r.mapId } : {}),
    id: r.id,
    text: r.text,
    status: r.status,
    completedAt: iso(r.completedAt),
    createdAt: r.createdAt.toISOString(),
    createdBy: r.createdBy,
    actualEffort: r.actualEffort,
    effortEstimate: r.effortEstimate,
    priority: r.priority,
    versionId: r.versionId,
    tags: (r.tags as string[]) ?? [],
    externalLinks: (r.externalLinks as ExternalLink[]) ?? [],
    blockedReason: r.blockedReason,
    claimedBySession: r.claimedBySession,
  };
}

/**
 * What the journal covers: the maps whose events and nodes it reads, the
 * fleet whose ticks it shows (null = a map without a fleet: no ticks), and
 * whether entries name their map (the fleet-wide read).
 */
export interface JournalScope {
  mapIds: string[];
  fleetId: string | null;
  tagMaps?: boolean;
  /** The reader can't view every map of the fleet: ticks keep their numbers, lose their prose (core `redactTick`). */
  redactTicks?: boolean;
}

/**
 * The journal scope for a reader through one map: that map's events, its
 * fleet's ticks — redacted unless the reader owns the fleet or sees all its maps.
 */
export async function mapJournalScope(userId: string, mapId: string): Promise<JournalScope> {
  const fleetId = await fleetEntityDb.getMapFleetId(mapId);
  if (!fleetId) return { mapIds: [mapId], fleetId: null };
  const view = await getFleetForUser(userId, fleetId);
  const full = !('status' in view) && (view.isOwner || view.hiddenMapCount === 0);
  return { mapIds: [mapId], fleetId, redactTicks: !full };
}

export async function loadFleetJournal(scope: JournalScope, from: Date, to: Date): Promise<FleetJournal> {
  const { mapIds, fleetId } = scope;
  const tag = scope.tagMaps === true;
  if (mapIds.length === 0 && !fleetId) {
    return buildFleetJournal({ window: { from, to }, ticks: [], events: [], nodes: [], versions: [], users: [] });
  }
  // inArray of an empty list is "false" — a fleet whose maps the reader can't see still shows its ticks.
  const onMaps = (col: typeof changeEvents.mapId | typeof nodes.mapId) => (mapIds.length > 0 ? inArray(col, mapIds) : sql`false`);
  const [windowEvents, tickRows, windowNodes] = await Promise.all([
    db
      .select()
      .from(changeEvents)
      .where(
        and(
          onMaps(changeEvents.mapId),
          gte(changeEvents.createdAt, from),
          lte(changeEvents.createdAt, to),
          or(
            inArray(changeEvents.eventType, [...JOURNAL_EVENT_TYPES]),
            and(eq(changeEvents.eventType, 'node.field_changed'), eq(changeEvents.fieldName, 'status')),
          ),
        ),
      )
      // Newest first under the cap: a window bigger than the limit keeps the
      // END of the night, not its first hours, and the journal says it was cut.
      // Core re-sorts ascending.
      .orderBy(desc(changeEvents.createdAt))
      .limit(EVENT_LIMIT),
    fleetId
      ? db
          .select()
          .from(fleetTicks)
          .where(and(eq(fleetTicks.fleetId, fleetId), gte(fleetTicks.receivedAt, from), lte(fleetTicks.receivedAt, to)))
          .orderBy(desc(fleetTicks.receivedAt))
          .limit(TICK_LIMIT)
      : Promise.resolve([] as (typeof fleetTicks.$inferSelect)[]),
    db
      .select(nodeColumns)
      .from(nodes)
      .where(
        and(
          onMaps(nodes.mapId),
          isNull(nodes.deletedAt),
          or(
            and(gte(nodes.completedAt, from), lte(nodes.completedAt, to)),
            and(gte(nodes.createdAt, from), lte(nodes.createdAt, to)),
          ),
        ),
      )
      .limit(NODE_LIMIT),
  ]);

  // Nodes the events point at but the window did not select (a release of
  // something created weeks ago), and the pre-window trail of delivered nodes.
  const have = new Set(windowNodes.map((n) => n.id));
  const eventNodeIds = [...new Set(windowEvents.map((e) => e.nodeId).filter((id): id is string => !!id && !have.has(id)))];
  const deliveredIds = windowNodes.filter((n) => n.completedAt && n.completedAt >= from && n.completedAt <= to).map((n) => n.id);

  const [extraNodes, trailEvents] = await Promise.all([
    eventNodeIds.length > 0
      ? db.select(nodeColumns).from(nodes).where(and(onMaps(nodes.mapId), isNull(nodes.deletedAt), inArray(nodes.id, eventNodeIds)))
      : Promise.resolve([] as NodeRow[]),
    deliveredIds.length > 0
      ? db
          .select()
          .from(changeEvents)
          .where(
            and(
              onMaps(changeEvents.mapId),
              inArray(changeEvents.nodeId, deliveredIds),
              inArray(changeEvents.eventType, CLAIM_TRAIL_TYPES),
              gte(changeEvents.createdAt, new Date(from.getTime() - TRAIL_REACH_MS)),
              lte(changeEvents.createdAt, to),
            ),
          )
          .orderBy(changeEvents.createdAt)
          .limit(EVENT_LIMIT)
      : Promise.resolve([] as (typeof changeEvents.$inferSelect)[]),
  ]);

  const seen = new Set(windowEvents.map((e) => e.id));
  const allEvents = [...windowEvents, ...trailEvents.filter((e) => !seen.has(e.id))];
  const allNodes = [...windowNodes, ...extraNodes];

  // Effective version: a follow-up ticket filed under a versioned branch
  // inherits the branch's version (core `effectiveVersionId`); the journal
  // tallies by that, not by the rarely-set own field. One recursive walk
  // up the tree for the nodes that need it, instead of loading the map.
  const inherited = await inheritedVersionIds(allNodes.filter((n) => !n.versionId).map((n) => n.id));
  for (const n of allNodes) if (!n.versionId && inherited.has(n.id)) n.versionId = inherited.get(n.id) ?? null;

  const userIds = [...new Set([...allEvents.map((e) => e.userId), ...allNodes.map((n) => n.createdBy)].filter((id): id is string => !!id))];
  // Claim / release rows name the fleet that held them (#481).
  const fleetIds = [
    ...new Set(
      allEvents
        .map((e) => (e.newValue && typeof e.newValue === 'object' ? (e.newValue as { fleetId?: unknown }).fleetId : null))
        .filter((id): id is string => typeof id === 'string'),
    ),
  ];
  const [userRows, versionRows, fleetRows] = await Promise.all([
    userIds.length > 0 ? db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, userIds)) : Promise.resolve([]),
    mapIds.length > 0
      ? db.select({ id: versions.id, name: versions.name }).from(versions).where(inArray(versions.mapId, mapIds))
      : Promise.resolve([]),
    fleetIds.length > 0 ? db.select({ id: fleets.id, name: fleets.name }).from(fleets).where(inArray(fleets.id, fleetIds)) : Promise.resolve([]),
  ]);

  return buildFleetJournal({
    window: { from, to },
    ticks: tickRows.map((t) => {
      const payload = t.payload as FleetTickPayload;
      return { tickAt: t.tickAt.toISOString(), receivedAt: t.receivedAt.toISOString(), payload: scope.redactTicks ? redactTick(payload) : payload };
    }),
    events: allEvents.map((e) => toEventRow(e, tag)),
    nodes: allNodes.map((n) => toNodeRow(n, tag)),
    versions: versionRows,
    users: userRows,
    fleets: fleetRows,
    truncated: { events: windowEvents.length >= EVENT_LIMIT, ticks: tickRows.length >= TICK_LIMIT },
  });
}

/**
 * start node id → nearest ancestor's version_id, for the given nodes (own
 * version null). The ids come from the scoped node reads, so they are on
 * the journal's maps already; parents never cross a map.
 */
async function inheritedVersionIds(nodeIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (nodeIds.length === 0) return out;
  const rows = await db.execute(sql`
    with recursive anc as (
      select n.id as start_id, n.parent_id, n.version_id, 0 as depth
      from nodes n
      where n.id in ${nodeIds}
      union all
      select anc.start_id, p.parent_id, p.version_id, anc.depth + 1
      from nodes p join anc on p.id = anc.parent_id
      where anc.version_id is null and anc.depth < 64
    )
    select distinct on (start_id) start_id, version_id
    from anc
    where version_id is not null
    order by start_id, depth
  `);
  for (const r of rows.rows as Array<{ start_id: string; version_id: string }>) out.set(r.start_id, r.version_id);
  return out;
}

/**
 * Parse `?from=&to=` (ISO 8601). Defaults: to = now, from = to − 24 h.
 * Refuses unparsable dates, an inverted window, and one longer than
 * MAX_WINDOW_MS — a year-long read would scan every event of the map.
 */
export function parseJournalWindow(q: { from?: unknown; to?: unknown }, now = new Date()): { from: Date; to: Date } | { error: string } {
  const parse = (x: unknown, name: string): Date | { error: string } | null => {
    if (x === undefined || x === null || x === '') return null;
    if (typeof x !== 'string') return { error: `${name} must be an ISO 8601 date` };
    const d = new Date(x);
    return Number.isNaN(d.getTime()) ? { error: `${name} is not an ISO 8601 date: "${x}"` } : d;
  };
  const toP = parse(q.to, 'to');
  if (toP && !(toP instanceof Date)) return toP;
  const to = toP ?? now;
  const fromP = parse(q.from, 'from');
  if (fromP && !(fromP instanceof Date)) return fromP;
  const from = fromP ?? new Date(to.getTime() - 24 * 3_600_000);
  if (from.getTime() > to.getTime()) return { error: 'from must not be after to' };
  if (to.getTime() - from.getTime() > MAX_WINDOW_MS) return { error: 'window must not exceed 31 days' };
  return { from, to };
}
