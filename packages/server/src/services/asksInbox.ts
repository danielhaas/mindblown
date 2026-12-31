/**
 * Asks inbox reads and answer resolution (#479) — shared by the REST routes
 * and the in-app chat backend so the two can't drift.
 *
 * Asks belong to a fleet. A read through a map sees that map's asks; a
 * read of the fleet sees the asks of every connected map the reader can
 * view, plus the fleet-level ones (no map) when the reader owns the fleet
 * or sees all its maps — those are the orchestrator writing about every
 * project, like a tick's prose. A fleet-wide push's meta (counts across
 * projects) is cut the same way.
 */
import { countAsks, deployProbeAskMapId, isClaudeRefusalAskId, mayAnswerRouted, derivedAskNodeId, gateAskMapId, missedNoteAskCommentId, showcaseQuestionAskMapId, sortAsks, stuckNoteAskCommentId } from '@mindblown/core';
import type { AskDocumentMeta, AskRow, SessionTicket } from '@mindblown/core';
import * as asksDb from '../db/asks.js';
import * as commentDb from '../db/comments.js';
import * as routesDb from '../db/askRoutes.js';
import * as fleetEntityDb from '../db/fleets.js';
import * as permDb from '../db/permissions.js';
import { getFleetForUser } from './fleets.js';
import { productMapIds } from './products.js';
import { waitingMaps } from '../lib/waitingMaps.js';
import { authorizeTickPush, type TelemetryError } from './fleetTelemetry.js';
import { autoCheckBlockers, openDerivedAsks, requeueOrphans, sendBlockersToFleet, type FleetCheckOutcome } from './derivedAsks.js';
import * as nodeDb from '../db/nodes.js';
import { attachChecks } from './askChecks.js';
import { sessionTickets } from './sessionTickets.js';
import { obsoleteHints } from './askObsoleteCheck.js';

export interface AskInbox {
  items: AskRow[];
  counts: ReturnType<typeof countAsks>;
  pushedAt: string | null;
  meta: AskDocumentMeta | null;
  /** Which map's push `meta` is from — its counts are that project's; null = a fleet-wide push. */
  pushedFor?: string | null;
  now: string;
  /** Fleet reads: the maps covered — rows name theirs by `mapId`. */
  maps?: { id: string; name: string }[];
  /** With `notYet` (a list that folds): the tickets that wait for a session — nobody's to-do, in no count. */
  sessions?: SessionTicket[];
}

/**
 * The rows MindBlown adds to the collector's (services/derivedAsks.ts:
 * stalled questions, a person's steps) — open by construction, so only for
 * an open/all read, through the same filters.
 */
async function derivedRows(scope: asksDb.AskScope, mapIds: string[], f: asksDb.AskListFilters): Promise<AskRow[]> {
  const status = f.status ?? 'open';
  if ((status !== 'open' && status !== 'all') || f.since) return [];
  // A side signal: a failed read leaves the collector's questions standing.
  const rows = await openDerivedAsks(scope, mapIds, new Date(), { notYet: f.notYet }).catch((err) => {
    console.error('[asks] derived asks unavailable', err);
    return [];
  });
  return rows.filter(
    (r) => (!f.hint || r.ask.hint === f.hint) && (!f.answerer || r.ask.answerer.toLowerCase() === f.answerer.toLowerCase()),
  );
}

/** Exported for services/waitingOnHumans — a scope it built itself. */
export async function inbox(scope: asksDb.AskScope, filters: asksDb.AskListFilters, full: boolean): Promise<AskInbox> {
  const mapIds = 'mapId' in scope ? [scope.mapId] : scope.visibleMapIds;
  const [rows, push, derived, sessions] = await Promise.all([
    asksDb.listAsks(scope, filters),
    asksDb.getPushMeta(scope),
    derivedRows(scope, mapIds, filters),
    // A side signal: a failed read leaves the asks standing.
    filters.notYet
      ? sessionTickets(mapIds).catch((err) => {
          console.error('[asks] session tickets unavailable', err);
          return [];
        })
      : null,
  ]);
  // A derived row answered once and open again shows its open row, not the old answer's.
  const open = new Set(derived.map((r) => `${r.mapId ?? ''}|${r.ask.id}`));
  const merged = [...rows.filter((r) => r.status !== 'open' || !open.has(`${r.mapId ?? ''}|${r.ask.id}`)), ...derived];
  // Who each ask is routed to (Onboarding 3/6) — a side signal: a failed read leaves the rows unrouted.
  const routes = await routesDb.listRoutes(mapIds).catch(() => []);
  if (routes.length > 0) {
    const byKey = new Map(routes.map((r) => [`${r.mapId}|${r.askId}`, r]));
    for (const r of merged) {
      const route = r.mapId ? byKey.get(`${r.mapId}|${r.ask.id}`) : undefined;
      if (route) {
        const { mapId: _m, askId: _a, ...view } = route;
        r.route = view;
      }
    }
  }
  // What a check found — a recommendation or "Probably obsolete" (services/askChecks.ts) — a side signal too.
  await attachChecks(scope.fleetId, merged, await obsoleteHints(merged));
  const sorted = sortAsks(merged);
  const items = filters.limit && filters.limit > 0 ? sorted.slice(0, filters.limit) : sorted;
  const meta: AskDocumentMeta | null = push
    ? push.fleetWide && !full
      ? { generated_at: push.meta.generated_at, tick: push.meta.tick }
      : push.meta
    : null;
  return { items, counts: countAsks(items), pushedAt: push?.pushedAt ?? null, meta, pushedFor: push ? push.mapId : null, now: new Date().toISOString(), ...(sessions ? { sessions } : {}) };
}

/** The map's asks (the caller checked view on the map). A map without a fleet has none. */
export async function mapInbox(userId: string, mapId: string, filters: asksDb.AskListFilters): Promise<AskInbox> {
  const fleetId = await fleetEntityDb.getMapFleetId(mapId);
  if (!fleetId) return { items: [], counts: countAsks([]), pushedAt: null, meta: null, now: new Date().toISOString() };
  const view = await getFleetForUser(userId, fleetId);
  const full = !('status' in view) && (view.isOwner || view.hiddenMapCount === 0);
  return redactWaits(await inbox({ fleetId, mapId }, filters, full), userId);
}

/**
 * A step waiting for another map's ticket names it only to a reader who
 * may view that map (as the map read's foreignPredecessors do) — else it
 * is "a ticket in another map".
 */
async function redactWaits(out: AskInbox, userId: string): Promise<AskInbox> {
  const visible = new Map<string, boolean>();
  for (const r of out.items) {
    for (const w of r.ask.waitingFor ?? []) {
      if (!w.mapId || visible.has(w.mapId)) continue;
      visible.set(w.mapId, !!(await permDb.getPermission(w.mapId, userId).catch(() => null)));
    }
  }
  if (![...visible.values()].includes(false)) return out;
  const items = out.items.map((r) =>
    r.ask.waitingFor?.some((w) => w.mapId && !visible.get(w.mapId))
      ? { ...r, ask: { ...r.ask, waitingFor: r.ask.waitingFor.map((w) => (w.mapId && !visible.get(w.mapId) ? { nodeId: w.nodeId, title: null, mapId: null } : w)) } }
      : r,
  );
  return { ...out, items };
}

/** The fleet's asks as this reader may see them — or why not (404 hides the fleet). */
export async function fleetInbox(userId: string, fleetId: string, filters: asksDb.AskListFilters, productId?: string): Promise<AskInbox | TelemetryError> {
  const view = await getFleetForUser(userId, fleetId);
  if ('status' in view) return view;
  // Products 3/7: `productId` keeps the product's maps — no fleet-level asks, and a fleet-wide push's meta cut as for a partial reader.
  let full = view.isOwner || view.hiddenMapCount === 0;
  // An archived map's asks wait on no one: read them through the map (mapInbox).
  let live = waitingMaps(view.maps);
  if (productId) {
    const ids = await productMapIds(userId, productId);
    if ('status' in ids) return ids;
    live = live.filter((m) => ids.has(m.id));
    full = false;
  }
  const scope = { fleetId: view.id, visibleMapIds: live.map((m) => m.id), fleetLevel: full };
  return { ...(await redactWaits(await inbox(scope, filters, full), userId)), maps: live.map((m) => ({ id: m.id, name: m.name })) };
}

/**
 * Which row a fleet-route answer means, and may this user answer it?
 * `mapId` picks between rows sharing an ask id ('' = the fleet-level one).
 * The answer writes to the ask's map, so edit there — or the ask is routed
 * to this user / open to anyone (Onboarding 3/6); a fleet-level answer
 * speaks for the whole fleet, so the owner or edit on every map.
 */
export async function resolveFleetAnswer(userId: string, fleetId: string, askId: string, mapId?: string): Promise<asksDb.AskKey | TelemetryError> {
  const view = await getFleetForUser(userId, fleetId);
  if ('status' in view) return view;
  const full = view.isOwner || view.hiddenMapCount === 0;
  let rows: Array<{ mapId?: string | null }> = await asksDb.findAsks({ fleetId: view.id, visibleMapIds: view.maps.map((m) => m.id), fleetLevel: full }, askId);
  // A derived row is not stored while open (services/derivedAsks.ts): its node names the map.
  // A row about a note to the agent names the note, and the note its node.
  const noteId = missedNoteAskCommentId(askId) ?? stuckNoteAskCommentId(askId);
  const derivedNode = noteId && rows.length === 0 ? ((await commentDb.getComment(noteId))?.nodeId ?? null) : derivedAskNodeId(askId);
  if (derivedNode && rows.length === 0) {
    const nodeMap = await nodeDb.getNodeMapId(derivedNode);
    if (nodeMap && view.maps.some((m) => m.id === nodeMap)) rows = [{ mapId: nodeMap }];
  }
  // A gate row names its map in its id.
  const gateMap = gateAskMapId(askId);
  if (gateMap && rows.length === 0 && view.maps.some((m) => m.id === gateMap)) rows = [{ mapId: gateMap }];
  // A deploy-probe row names its map in its id too.
  const probeMap = deployProbeAskMapId(askId);
  if (probeMap && rows.length === 0 && view.maps.some((m) => m.id === probeMap)) rows = [{ mapId: probeMap }];
  // So does a showcase draft's question.
  const showcaseMap = showcaseQuestionAskMapId(askId);
  if (showcaseMap && rows.length === 0 && view.maps.some((m) => m.id === showcaseMap)) rows = [{ mapId: showcaseMap }];
  // A Claude refusal's row is fleet-level (services/derivedAsks.ts claudeRefusalRows).
  if (isClaudeRefusalAskId(askId) && rows.length === 0 && full) rows = [{ mapId: null }];
  if (mapId !== undefined) rows = rows.filter((r) => (r.mapId ?? '') === mapId);
  if (rows.length === 0) return { status: 404, code: 'ASK_NOT_FOUND', message: `Ask ${askId} not found` };
  if (rows.length > 1) {
    const maps = rows.map((r) => r.mapId ?? '(fleet-level)').join(', ');
    return { status: 409, code: 'ASK_AMBIGUOUS', message: `Ask ${askId} exists on several maps (${maps}) — pass mapId ('' for the fleet-level one)` };
  }
  const rowMap = rows[0].mapId ?? null;
  if (rowMap) {
    // A reader may answer an ask routed to them or open to anyone (Onboarding 3/6; the route checks the action).
    if (
      !permDb.hasPermission(await permDb.getPermission(rowMap, userId), 'edit') &&
      !mayAnswerRouted(await routesDb.getRoute(rowMap, askId), userId)
    ) {
      return { status: 403, code: 'FORBIDDEN', message: "Edit access to the ask's map required" };
    }
  } else {
    const denied = await authorizeTickPush(userId, view.id);
    if (denied) return denied;
  }
  return { fleetId: view.id, mapId: rowMap, askId };
}

/**
 * "Let the fleet check all blockers" (Your steps): every blocker row on the
 * fleet's maps this user may edit goes to the fleet. Maps they only view
 * are left out, not refused.
 */
export async function fleetCheckBlockers(userId: string, fleetId: string, by: string): Promise<FleetCheckOutcome | TelemetryError> {
  const view = await getFleetForUser(userId, fleetId);
  if ('status' in view) return view;
  const editable: string[] = [];
  for (const m of view.maps) {
    if (permDb.hasPermission(await permDb.getPermission(m.id, userId), 'edit')) editable.push(m.id);
  }
  if (editable.length === 0) return { sent: [], failed: [] };
  return sendBlockersToFleet({ fleetId: view.id, visibleMapIds: editable, fleetLevel: false }, editable, userId, by);
}

/**
 * One auto-check round (timer in index.ts): every fleet with
 * autoCheckBlockers on hands its due blockers to the fleet, as its owner —
 * the person who switched it on — on the maps they may edit. A map on hold
 * (ceiling 0) is left out: the queue would not hand a check out there, and
 * the blocker would only vanish from Your steps.
 * The same round puts orphaned in-progress tickets back in the queue
 * (derivedAsks requeueOrphans).
 */
export async function runAutoCheck(now: Date = new Date()): Promise<{ fleets: number; sent: number; requeued: number; errors: string[] }> {
  const out = { fleets: 0, sent: 0, requeued: 0, errors: [] as string[] };
  for (const fleet of await fleetEntityDb.listAutoCheckFleets()) {
    try {
      const view = await getFleetForUser(fleet.ownerId, fleet.id);
      if ('status' in view) continue;
      const mapIds: string[] = [];
      for (const m of view.maps) {
        if (m.maxActiveClaims === 0 || m.archivedAt) continue;
        if (permDb.hasPermission(await permDb.getPermission(m.id, fleet.ownerId), 'edit')) mapIds.push(m.id);
      }
      out.fleets++;
      if (mapIds.length === 0) continue;
      const scope = { fleetId: fleet.id, visibleMapIds: mapIds, fleetLevel: false };
      const r = await autoCheckBlockers(scope, mapIds, fleet.ownerId, now);
      out.sent += r.sent.length;
      for (const f of r.failed) out.errors.push(`fleet ${fleet.id} ${f.askId}: ${f.error}`);
      const q = await requeueOrphans(scope, mapIds, fleet.ownerId, now);
      out.requeued += q.requeued.length;
      for (const f of q.failed) out.errors.push(`fleet ${fleet.id} ${f.askId}: ${f.error}`);
    } catch (err) {
      out.errors.push(`fleet ${fleet.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return out;
}
