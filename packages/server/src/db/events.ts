import { eq, and, desc, gte, inArray, sql } from 'drizzle-orm';
import { db } from './connection.js';
import { changeEvents, maps } from './schema.js';
import { markNotesMissedByMerge } from './comments.js';
import { buildClaimedEvent, buildReleasedEvent } from '@mindblown/core';
import type {
  Node as CoreNode,
  ClaimedEvent,
  ReleasedEvent,
  PrMergedEvent,
  ReleaseReason,
  StalledActivity,
} from '@mindblown/core';

export type EventType =
  | 'node.created'
  | 'node.deleted'
  | 'node.restored'
  | 'node.moved'
  | 'node.field_changed'
  // Version writes (#331): node_id is null, field_name is the version
  // field (name / status / targetDate / sortOrder).
  | 'version.field_changed'
  // Map-setting writes (Leidang dispatch knobs and the other fleet-facing
  // settings): node_id is null, field_name is the map field. Answers
  // "who put the fleet on hold on Friday?" — before this the only trace of
  // a knob write was the orchestrator's own tick log.
  | 'map.field_changed'
  // Claim trail: `claimedBySession` is not a tracked field (it is nulled on
  // done / release / sweep), so once a claim clears nothing on the node
  // says which worker had it. These three carry a structured payload in
  // new_value (ClaimedEvent / ReleasedEvent / PrMergedEvent from core) —
  // "picked up by worker-3 on njoerd", "released after 42 min because …",
  // "PR #123 merged" — for the node panel and the fleet journal.
  | 'node.claimed'
  | 'node.released'
  | 'node.pr_merged';

export interface ChangeEvent {
  id: string;
  mapId: string;
  nodeId: string | null;
  userId: string | null;
  eventType: EventType;
  fieldName: string | null;
  oldValue: unknown;
  newValue: unknown;
  createdAt: string;
}

// Fields that participate in the change log. Anything not on this list is
// considered noise (x/y, collapsed, description, tags, dependencies,
// externalLinks — they mutate often or aren't interesting for MI).
export const TRACKED_FIELDS = new Set<keyof CoreNode>([
  'text',
  'effortEstimate',
  'actualEffort',
  'percentComplete',
  'status',
  'blockedReason',
  'priority',
  'startDate',
  'dueDate',
  'versionId',
  'cycleId',
  'assigneeIds',
  'phaseId',
  // A wait on someone outside the team (#654) moves the plan like an estimate.
  'leadTime',
  'requestedAt',
  'waitingOn',
  // The acceptance surface. The how-to-verify text is the text a customer's
  // signature refers to at a sign-off, and the two URLs are where he was
  // told to look — so an edit after the fact has to leave a trace. The
  // verdicts themselves are already append-only; without these three the
  // register can say who accepted what, but not what "what" said at the
  // time. Not noise either: they're written once and then rarely touched.
  'verificationText',
  'verificationUrl',
  'verificationVideoUrl',
  // The poster is decoration rather than evidence, but it is tracked for
  // the same reason as its video: it is written once and then rarely
  // touched, so it costs the history nothing, and a swapped still is the
  // cheapest way to make a clip look like it shows something it doesn't.
  'verificationVideoPosterUrl',
]);

function valuesDiffer(a: unknown, b: unknown): boolean {
  // Fast path for primitives + nulls.
  if (a === b) return false;
  if (a == null && b == null) return false;
  // Arrays/objects — JSON compare. Good enough for the fields we track.
  return JSON.stringify(a) !== JSON.stringify(b);
}

export async function recordEvent(row: {
  mapId: string;
  nodeId: string | null;
  userId: string | null;
  eventType: EventType;
  fieldName?: string | null;
  oldValue?: unknown;
  newValue?: unknown;
}): Promise<void> {
  try {
    await db.insert(changeEvents).values({
      mapId: row.mapId,
      nodeId: row.nodeId,
      userId: row.userId,
      eventType: row.eventType,
      fieldName: row.fieldName ?? null,
      oldValue: row.oldValue ?? null,
      newValue: row.newValue ?? null,
    });
  } catch (err) {
    // Never let logging failure break a mutation.
    console.error('[change-events] failed to record event:', err);
  }
}

/**
 * Diff old vs new node and emit one field_changed event per tracked field
 * that actually changed.
 */
export async function recordFieldChanges(
  mapId: string,
  nodeId: string,
  userId: string | null,
  oldNode: Partial<CoreNode>,
  newNode: Partial<CoreNode>,
): Promise<void> {
  const events: Array<Parameters<typeof recordEvent>[0]> = [];
  for (const field of TRACKED_FIELDS) {
    const oldVal = (oldNode as Record<string, unknown>)[field];
    const newVal = (newNode as Record<string, unknown>)[field];
    if (valuesDiffer(oldVal, newVal)) {
      events.push({
        mapId,
        nodeId,
        userId,
        eventType: 'node.field_changed',
        fieldName: field,
        oldValue: oldVal ?? null,
        newValue: newVal ?? null,
      });
    }
  }
  for (const e of events) await recordEvent(e);
}

/**
 * Map settings that leave a change_events trail. The dispatch knobs are the
 * reason this exists (every write moves the Leidang fleet within two
 * minutes); the rest are the settings a PM flips that change what the
 * forecast or the queue does. Name/description/layout are noise.
 */
export const AUDITED_MAP_FIELDS = [
  'maxActiveClaims',
  'dispatchGate',
  'dispatchPolicy',
  'profilePolicy',
  'wipLimit',
  'focusFactor',
  'workerCount',
  // Which fleet works the map, and its weight there (#477).
  'fleetId',
  'fleetShare',
  // Lets fleet code change CI, which can read the repo's secrets.
  'fleetCanEditCi',
  // From which merge-risk level a fleet PR waits for a person (#740).
  'mergeRisk',
  // Whether wiki edits go live without anybody looking at them.
  'wikiEditsNeedApproval',
  // Whether the AI sorts new wiki pages on its own.
  'aiSortWikiPages',
  // Whether people are asked the open questions on wiki pages.
  'askWikiQuestions',
  // Whether the pull holds tickets on the same files as work in flight.
  'holdSameFiles',
  // Archive flips are the loudest setting of all: every automation goes
  // quiet on the map. Journal who did it and when.
  'archivedAt',
] as const;
export type AuditedMapField = (typeof AUDITED_MAP_FIELDS)[number];

/**
 * One `map.field_changed` row per audited map field that actually changed.
 * Like recordFieldChanges: fire-and-forget, never throws.
 */
export async function recordMapFieldChanges(
  mapId: string,
  userId: string | null,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): Promise<void> {
  for (const field of AUDITED_MAP_FIELDS) {
    const oldVal = before[field] ?? null;
    const newVal = after[field] ?? null;
    if (!valuesDiffer(oldVal, newVal)) continue;
    await recordEvent({
      mapId,
      nodeId: null,
      userId,
      eventType: 'map.field_changed',
      fieldName: field,
      oldValue: oldVal,
      newValue: newVal,
    });
  }
}

// ── Claim trail ─────────────────────────────────────────────────

/**
 * The map's fleet right now — stamped on claim / release rows (#481) so the
 * trail says which fleet did the work even after the map moves. Never
 * throws: the trail is fire-and-forget, a lookup failure records null.
 */
async function fleetOfMap(mapId: string): Promise<string | null> {
  try {
    const [row] = await db.select({ fleetId: maps.fleetId }).from(maps).where(eq(maps.id, mapId));
    return row?.fleetId ?? null;
  } catch {
    return null;
  }
}

export async function recordClaimed(
  mapId: string,
  nodeId: string,
  userId: string | null,
  payload: ClaimedEvent,
): Promise<void> {
  return recordEvent({
    mapId,
    nodeId,
    userId,
    eventType: 'node.claimed',
    fieldName: 'claimedBySession',
    oldValue: payload.previousSession,
    newValue: { ...payload, fleetId: payload.fleetId ?? (await fleetOfMap(mapId)) },
  });
}

export async function recordReleased(
  mapId: string,
  nodeId: string,
  userId: string | null,
  payload: ReleasedEvent,
): Promise<void> {
  return recordEvent({
    mapId,
    nodeId,
    userId,
    eventType: 'node.released',
    fieldName: 'claimedBySession',
    oldValue: payload.session,
    newValue: { ...payload, fleetId: payload.fleetId ?? (await fleetOfMap(mapId)) },
  });
}

/**
 * The ticket's PR merged — every path that ties a merge to a ticket comes
 * here (the forge webhook, merge_pr, the catch-up). Its notes to the agent no
 * worker picked up are marked missed by this PR: their authors are asked
 * whether they still need a follow-up (services/derivedAsks.ts, core
 * noteHold.ts) — the safety net for a merge done on the forge directly,
 * which the merge hold can't stop.
 */
export async function recordPrMerged(
  mapId: string,
  nodeId: string,
  userId: string | null,
  payload: PrMergedEvent,
): Promise<void> {
  await recordEvent({
    mapId,
    nodeId,
    userId,
    eventType: 'node.pr_merged',
    fieldName: 'externalLinks',
    oldValue: null,
    newValue: payload,
  });
  try {
    const missed = await markNotesMissedByMerge(nodeId, payload.prNumber);
    if (missed.length > 0) console.info(`[note-hold] PR #${payload.prNumber} merged before the fleet saw ${missed.length} note(s) on ${nodeId}`);
  } catch (err) {
    console.error('[note-hold] notes missed by the merge not marked:', err);
  }
}

/**
 * Diff the claim owner across a node write and record what happened to
 * it. The generic node update path (PUT / update_node / the merge
 * webhook) clears `claimedBySession` as a side effect of moving to done,
 * and can set or swap it when a caller writes the field directly — this
 * is the one place those transitions become events, so every writer that
 * has a before/after pair calls it right after `recordFieldChanges`.
 *
 *   set → null            node.released (ctx.reason, held time from before.claimedAt)
 *   null → set            node.claimed  (via 'claim')
 *   set → different set   node.released (transfer) + node.claimed
 *
 * Fire-and-forget like recordEvent: never throws.
 */
export async function recordClaimTransition(
  mapId: string,
  nodeId: string,
  userId: string | null,
  before: Pick<CoreNode, 'claimedBySession' | 'claimedAt'>,
  after: Pick<CoreNode, 'claimedBySession' | 'claimedAt'>,
  ctx: { reason: ReleaseReason; note?: string | null },
): Promise<void> {
  const prev = before.claimedBySession ?? null;
  const next = after.claimedBySession ?? null;
  if (prev === next) return;
  if (prev !== null) {
    await recordReleased(
      mapId,
      nodeId,
      userId,
      buildReleasedEvent(
        prev,
        before.claimedAt ?? null,
        next !== null ? 'transfer' : ctx.reason,
        next !== null ? `transferred to ${next}` : (ctx.note ?? null),
      ),
    );
  }
  if (next !== null) {
    await recordClaimed(mapId, nodeId, userId, buildClaimedEvent(next, 'claim', prev));
  }
}

export interface ListEventsOptions {
  mapId: string;
  nodeId?: string;
  eventType?: EventType;
  /** IN-filter; a caller reading the claim trail wants all three claim types in one query. */
  eventTypes?: EventType[];
  fieldName?: string;
  since?: Date;
  limit?: number;
}

export async function listEvents(opts: ListEventsOptions): Promise<ChangeEvent[]> {
  const conditions = [eq(changeEvents.mapId, opts.mapId)];
  if (opts.nodeId) conditions.push(eq(changeEvents.nodeId, opts.nodeId));
  if (opts.eventType) conditions.push(eq(changeEvents.eventType, opts.eventType));
  if (opts.eventTypes && opts.eventTypes.length > 0) {
    conditions.push(inArray(changeEvents.eventType, opts.eventTypes));
  }
  if (opts.fieldName) conditions.push(eq(changeEvents.fieldName, opts.fieldName));
  if (opts.since) conditions.push(gte(changeEvents.createdAt, opts.since));

  const rows = await db
    .select()
    .from(changeEvents)
    .where(and(...conditions))
    .orderBy(desc(changeEvents.createdAt))
    .limit(opts.limit ?? 200);

  return rows.map((r) => ({
    id: r.id,
    mapId: r.mapId,
    nodeId: r.nodeId,
    userId: r.userId,
    eventType: r.eventType as EventType,
    fieldName: r.fieldName,
    oldValue: r.oldValue,
    newValue: r.newValue,
    createdAt: r.createdAt.toISOString(),
  }));
}

/**
 * Who last touched each node of a map, from the change log.
 *
 * The Workload view needs a person per leaf. `assigneeIds` is the field
 * built for that, but nothing writes it (no UI, and no MCP caller ever
 * has), and `claimedBySession` only holds a value while work is in
 * flight — so on a real map both are empty and the view has nothing to
 * group by. Authorship is the one signal that is actually populated:
 * whoever last edited a node is, in practice, the person carrying it.
 *
 * Falls back to `nodes.created_by` for nodes with no attributed event
 * (imports, seeds, anything predating the change log). Nodes whose only
 * events have a null `user_id` — MCP/agent writes without a session
 * user — are omitted rather than bucketed under a fake actor.
 */
export async function getLastActorByNode(
  mapId: string,
): Promise<Array<{ nodeId: string; userId: string; userName: string }>> {
  const rows = await db.execute(sql`
    with attributed as (
      select distinct on (e.node_id)
        e.node_id, e.user_id
      from change_events e
      where e.map_id = ${mapId} and e.node_id is not null and e.user_id is not null
      order by e.node_id, e.created_at desc
    )
    select n.id as node_id,
           coalesce(a.user_id, n.created_by) as user_id,
           u.name as user_name
    from nodes n
    left join attributed a on a.node_id = n.id
    join users u on u.id = coalesce(a.user_id, n.created_by)
    where n.map_id = ${mapId} and n.deleted_at is null
  `);

  return (rows.rows as Array<{ node_id: string; user_id: string; user_name: string }>).map((r) => ({
    nodeId: r.node_id,
    userId: r.user_id,
    userName: r.user_name,
  }));
}

/** Newest change_event per node, across maps — the stale-claim sweeper's activity clock. */
export async function lastChangeAtByNode(nodeIds: string[]): Promise<Map<string, Date>> {
  const out = new Map<string, Date>();
  if (nodeIds.length === 0) return out;
  const rows = await db
    .select({ nodeId: changeEvents.nodeId, at: sql<Date>`max(${changeEvents.createdAt})` })
    .from(changeEvents)
    .where(inArray(changeEvents.nodeId, nodeIds))
    .groupBy(changeEvents.nodeId);
  for (const r of rows) if (r.nodeId) out.set(r.nodeId, new Date(r.at));
  return out;
}

/**
 * The change-log half of the stalled rule (core findStalled): per node, the
 * latest event of any type and the latest `node.released` row. Called with
 * the candidates only — in-progress unclaimed leaves, a handful per map.
 */
export async function loadStalledActivity(mapId: string, nodeIds: string[]): Promise<StalledActivity> {
  const activity: StalledActivity = { lastChangeAt: new Map(), lastRelease: new Map() };
  if (nodeIds.length === 0) return activity;
  const [latest, releases] = await Promise.all([
    db
      .select({ nodeId: changeEvents.nodeId, at: sql<Date>`max(${changeEvents.createdAt})` })
      .from(changeEvents)
      .where(and(eq(changeEvents.mapId, mapId), inArray(changeEvents.nodeId, nodeIds)))
      .groupBy(changeEvents.nodeId),
    db
      .selectDistinctOn([changeEvents.nodeId], {
        nodeId: changeEvents.nodeId,
        payload: changeEvents.newValue,
        oldValue: changeEvents.oldValue,
        createdAt: changeEvents.createdAt,
      })
      .from(changeEvents)
      .where(
        and(
          eq(changeEvents.mapId, mapId),
          inArray(changeEvents.nodeId, nodeIds),
          eq(changeEvents.eventType, 'node.released'),
        ),
      )
      .orderBy(changeEvents.nodeId, desc(changeEvents.createdAt)),
  ]);
  for (const r of latest) {
    if (r.nodeId) activity.lastChangeAt.set(r.nodeId, new Date(r.at).toISOString());
  }
  for (const r of releases) {
    if (!r.nodeId) continue;
    const p = (r.payload ?? {}) as Partial<ReleasedEvent>;
    const session = p.session ?? (typeof r.oldValue === 'string' ? r.oldValue : null);
    if (!session) continue;
    activity.lastRelease.set(r.nodeId, {
      session,
      releasedAt: r.createdAt.toISOString(),
      reason: p.reason ?? null,
    });
  }
  return activity;
}

/** Count events per event_type + field for a scope. Used by digest/burnup. */
export async function countEventsByType(
  mapId: string,
  since: Date,
): Promise<Array<{ eventType: string; fieldName: string | null; count: number }>> {
  const rows = await db
    .select({
      eventType: changeEvents.eventType,
      fieldName: changeEvents.fieldName,
      count: sql<number>`count(*)::int`,
    })
    .from(changeEvents)
    .where(and(eq(changeEvents.mapId, mapId), gte(changeEvents.createdAt, since)))
    .groupBy(changeEvents.eventType, changeEvents.fieldName);
  return rows;
}
