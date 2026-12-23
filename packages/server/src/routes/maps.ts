import type { FastifyInstance } from 'fastify';
import { and, eq, lte, desc } from 'drizzle-orm';
import { computeTree, schedule, criticalPath, capacityCriticalPath, nodesInVersion, withoutParked, normalizeDeployProbe } from '@mindblown/core';
import { buildRegisterData, renderMarkdown, renderDocx } from '../export/requirementsDoc.js';
import { buildTimelineMarkdown, TimelineOptionError } from '../export/timeline.js';
import { listActiveAcceptances } from '../db/acceptances.js';
import type { ScheduleConstraint, NodeId, Node as CoreNode, MindMap, TrustPolicy } from '@mindblown/core';
import * as mapDb from '../db/maps.js';
import * as permDb from '../db/permissions.js';
import * as fleetService from '../services/fleets.js';
import * as productService from '../services/products.js';
import { authorizeFleetCiChange, authorizeMapRepoBinding, authorizeWikiSettingsChange } from '../services/mapRepoBinding.js';
import * as trustService from '../services/trustPolicy.js';
import { authorizeMergeRiskChange } from '../services/mergeRiskPolicy.js';
import { isAgentRequest } from '../auth.js';
import { visibleMapData } from '../services/proposalSpam.js';
import { readWikiSoon } from '../services/wikiTopicQueue.js';
import { isFleetUser } from '../db/fleets.js';
import { checkMapAccess, guardMapRoutes } from '../lib/mapAccess.js';
import { loadForeignPredecessors, foreignPredecessorsFor } from '../db/foreignDeps.js';
import * as versionDb from '../db/versions.js';
import * as cycleDb from '../db/cycles.js';
import { computeReleaseForecast } from '../lib/releaseForecast.js';
import { computeMapSchedule } from '../lib/mapSchedule.js';
import { withForeignSchedule } from '../lib/foreignSchedule.js';
import * as leaveDb from '../db/leave.js';
import { getMapForgeKind } from '../lib/githubContext.js';
import { forgeProblemForMap } from '../lib/forgeProblem.js';
import { stalledOrEmpty } from '../lib/stalled.js';
import { snapshotReleaseForecastForMap } from '../lib/releaseSnapshots.js';
import { measureMapVelocity } from '../lib/velocityMeasure.js';
import { computeForecastScorecard } from '../lib/forecastScorecard.js';
import { computeMapForecast } from '../lib/mapForecast.js';
import * as events from '../db/events.js';
import { broadcast } from '../ws.js';
import {
  buildCalendarIcs,
  calendarTokenFor,
  verifyCalendarToken,
  CALENDAR_VIEWS,
  type CalendarIcsView,
} from '../lib/calendarIcs.js';
import { db } from '../db/connection.js';
import { normalizeHolidaySettings, normalizeWorkers, mapDayMapper } from '../lib/holidays.js';
import { workspaces, users, releaseSnapshots } from '../db/schema.js';

const JWT_SECRET = process.env.JWT_SECRET ?? 'mindblown-dev-secret-change-in-production';

/**
 * Accepted `?status=` values on the requirements export: the six lifecycle
 * stages, plus the two pre-split progress buckets that older links send.
 */
const STATUS_FILTER_VALUES = [
  'open',
  'in_progress',
  'built',
  'it_verified',
  'accepted',
  'rejected',
  'partial',
  'done',
] as const;

const ACCEPTANCE_FILTER_VALUES = [
  'none',
  'mine-open',
  'rejected',
  'it-open',
  'business-open',
] as const;

interface MapProjection {
  totalScope: number;
  totalDone: number;
  totalRemaining: number;
  weightedProgress: number;
  leafCount: number;
  noEstimateCount: number;
  plannedFinishDate: string | null;
  plannedFinishOffsetDays: number | null;
}

/**
 * Pure-function projection of a map's totals + planned finish. Used by the
 * scope_simulate endpoint to compute before/after snapshots without
 * persisting anything.
 */
function projectMap(allNodes: CoreNode[], map: MindMap): MapProjection {
  // Parked branches (#655) are not planned: out of the totals and the finish.
  const nodes = withoutParked(allNodes);
  const leaves = nodes.filter((n) => (n.childrenIds?.length ?? 0) === 0);
  let totalScope = 0;
  let totalDone = 0;
  let noEstimateCount = 0;
  for (const l of leaves) {
    if (l.effortEstimate == null) noEstimateCount++;
    const est = l.effortEstimate ?? 0;
    const prog = l.percentComplete ?? 0;
    totalScope += est;
    totalDone += est * (prog / 100);
  }
  const totalRemaining = totalScope - totalDone;
  const weightedProgress = totalScope > 0 ? (totalDone / totalScope) * 100 : 0;

  // Planned finish via the scheduler (mirrors the schedule endpoint).
  let plannedFinishOffsetDays: number | null = null;
  let plannedFinishDate: string | null = null;
  try {
    const projectStartDate = map.projectStartDate
      ? new Date(map.projectStartDate)
      : new Date(new Date().toISOString().slice(0, 10));
    projectStartDate.setUTCHours(0, 0, 0, 0);
    const unitsPerDay = map.effortUnit === 'hours' ? (map.hoursPerDay ?? 8) : 1;
    // Days → dates through the map's calendar (#110): every day, or working days.
    const { mapper } = mapDayMapper(map, projectStartDate);
    const toDayOffset = (isoDate: string): number => mapper.toOffset(isoDate) * unitsPerDay;
    const constraints = new Map<NodeId, ScheduleConstraint>();
    for (const n of nodes) {
      const pin: ScheduleConstraint = {};
      if (n.startDate) pin.minStart = toDayOffset(n.startDate);
      // A wait's clock starts when we asked (#654).
      if (n.requestedAt) pin.requestedAt = toDayOffset(n.requestedAt);
      if (n.dueDate) pin.maxEnd = toDayOffset(n.dueDate);
      if (pin.minStart !== undefined || pin.maxEnd !== undefined || pin.requestedAt !== undefined) {
        constraints.set(n.id, pin);
      }
    }
    const workers = Math.max(1, Math.min(100, Math.floor(map.workerCount ?? 1)));
    const scheduled = schedule(nodes, 0, constraints, undefined, workers);
    const maxEnd = scheduled.reduce((m, s) => Math.max(m, s.computedEnd), 0);
    plannedFinishOffsetDays = maxEnd / unitsPerDay;
    // The day the work ends (last working day), not the boundary after it.
    plannedFinishDate = mapper.lastDay(plannedFinishOffsetDays).toISOString().slice(0, 10);
  } catch {
    /* scheduler errors out on circular deps etc — leave null */
  }

  return {
    totalScope,
    totalDone,
    totalRemaining,
    weightedProgress,
    leafCount: leaves.length,
    noEstimateCount,
    plannedFinishDate,
    plannedFinishOffsetDays,
  };
}

export async function mapRoutes(app: FastifyInstance): Promise<void> {
  // Every /api/maps/:id route: 401 anonymous, 403 below view (reads) or
  // edit (writes); the handlers that need admin keep their own check.
  // simulate is a what-if read on a POST, the calendar feed carries its
  // own HMAC token (#403).
  guardMapRoutes(app);

  // ── POST /api/maps — Create a map ─────────────────────────────
  app.post('/api/maps', async (req, reply) => {
    const body = req.body as {
      name: string;
      description?: string;
      workspaceId: string;
      createdBy?: string;
      effortUnit?: 'hours' | 'days' | 'points';
      /** Per-map AI policy (#375): any | local | none. */
      aiPolicy?: 'any' | 'local' | 'none';
    };
    let userId = req.userId ?? body.createdBy;
    if (!userId) {
      const [firstUser] = await db.select({ id: users.id }).from(users).limit(1);
      userId = firstUser?.id ?? 'system';
    }

    if (!body.name || !body.workspaceId) {
      return reply.status(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'name and workspaceId are required' },
      });
    }
    // A fleet's key reaches only its connected maps (#481); a map it
    // created would make it admin of something outside that.
    if (req.userId && (await isFleetUser(req.userId))) {
      return reply.status(403).send({ error: { code: 'FORBIDDEN', message: 'A fleet key cannot create maps' } });
    }

    // Resolve 'default' workspaceId to the first available workspace
    let { workspaceId } = body;
    if (workspaceId === 'default') {
      const [ws] = await db.select({ id: workspaces.id }).from(workspaces).limit(1);
      if (!ws) {
        return reply.status(400).send({
          error: { code: 'NO_WORKSPACE', message: 'No workspace found. Create a workspace first.' },
        });
      }
      workspaceId = ws.id;
    }

    const result = await mapDb.createMap({
      ...body,
      workspaceId,
      createdBy: userId,
    });
    return reply.status(201).send(result);
  });

  // ── GET /api/maps — List maps the caller can access ───────────
  app.get('/api/maps', async (req, reply) => {
    const userId = req.userId;
    if (!userId) {
      return reply.status(401).send({
        error: { code: 'UNAUTHORIZED', message: 'Not authenticated' },
      });
    }
    const allMaps = await mapDb.listMapsForUser(userId);

    // For each map, compute aggregate progress and health
    const results = await Promise.all(
      allMaps.map(async (m) => {
        const data = await mapDb.getMap(m.id);
        if (!data || data.nodes.length === 0) {
          return { ...m, computedProgress: 0, healthSignal: 'on_track' as const };
        }
        const computed = computeTree(data.nodes, m.healthThreshold);
        const rootComputed = computed.get(m.rootNodeId);
        return {
          ...m,
          computedProgress: rootComputed?.computedProgress ?? 0,
          healthSignal: rootComputed?.healthSignal ?? 'on_track',
        };
      }),
    );

    return reply.send(results);
  });

  // ── GET /api/maps/:id — Get map with all nodes + computed fields
  app.get<{ Params: { id: string }; Querystring: { omit?: string } }>('/api/maps/:id', async (req, reply) => {
    const userId = req.userId;

    const loaded = await mapDb.getMap(req.params.id);
    if (!loaded) {
      return reply.status(404).send({
        error: { code: 'MAP_NOT_FOUND', message: `Map ${req.params.id} not found` },
      });
    }
    // Proposals marked spam are hidden from everyone below edit (abuse controls; services/proposalSpam).
    const data = await visibleMapData(loaded, userId);

    // Compute rollups using @mindblown/core
    const computed = computeTree(data.nodes, data.map.healthThreshold);

    // Predecessors in another map of the product (Products 5/7): named
    // only for a caller who can view that map. A failed read must not fail
    // the map load — the dependencies then show as ids.
    const foreign = await loadForeignPredecessors(data.nodes).catch(() => new Map());
    const foreignPredecessors = await foreignPredecessorsFor(
      foreign,
      async (mapId) => (await checkMapAccess(userId, mapId, 'view')) === null,
    );
    const foreignOpen = new Set(foreignPredecessors.filter((f) => !f.done).map((f) => f.id));

    // Attach computed fields to each node
    const nodesWithComputed = data.nodes.map((node) => {
      const cv = computed.get(node.id);
      let isBlocked = cv?.isBlocked ?? false;
      let blockedBy = cv?.blockedBy ?? { manual: false, predecessorIds: [], blockedDescendantCount: 0 };
      // A leaf waits on an open finish-to-start predecessor in another map
      // too (core computeIsBlocked sees this map's nodes only).
      const waitsAbroad = node.childrenIds.length === 0
        ? node.dependencies.filter((d) => d.type === 'FS' && foreignOpen.has(d.targetNodeId)).map((d) => d.targetNodeId)
        : [];
      if (waitsAbroad.length > 0) {
        isBlocked = true;
        blockedBy = { ...blockedBy, predecessorIds: [...blockedBy.predecessorIds, ...waitsAbroad] };
      }
      return {
        ...node,
        computedEffort: cv?.computedEffort ?? 0,
        computedProgress: cv?.computedProgress ?? 0,
        healthSignal: cv?.healthSignal ?? 'on_track',
        isBlocked,
        blockedBy,
      };
    });

    // ?omit=description,externalLinks strips heavy display-only fields
    // for low-bandwidth clients (the mobile app). On a large synced map
    // descriptions alone are >half the payload; detail views fetch the
    // full node on demand instead. Allowlisted so structural fields the
    // tree depends on can never be stripped.
    const OMITTABLE = new Set(['description', 'externalLinks']);
    const omit = (req.query.omit ?? '')
      .split(',')
      .map((f) => f.trim())
      .filter((f) => OMITTABLE.has(f));
    if (omit.length > 0) {
      for (const node of nodesWithComputed as Record<string, unknown>[]) {
        for (const f of omit) delete node[f];
      }
    }

    // Derived, not stored: which forge the map syncs with, so the UI can say
    // "Gitea" where it used to say "GitHub" (labels, inbox, settings).
    // Also derived: in-progress leaves nobody is working on (core findStalled),
    // for the Blocked panel, the Cockpit and blocked_digest.
    // And whether the repo the map names is reachable (#513) — a failed
    // check must not fail the map load, so it reads as "no problem known".
    const [forgeKind, fleetName, productName, stalled, forgeProblem] = await Promise.all([
      getMapForgeKind(req.params.id),
      fleetService.fleetNameOf(data.map.fleetId),
      productService.productNameOf(data.map.productId),
      stalledOrEmpty(data.map, data.nodes),
      forgeProblemForMap(data.map).catch(() => null),
    ]);

    return reply.send({
      map: { ...data.map, forgeKind, fleetName, productName, forgeProblem },
      nodes: nodesWithComputed,
      stalled,
      ...(foreignPredecessors.length > 0 ? { foreignPredecessors } : {}),
    });
  });

  // ── GET /api/maps/:id/stalled — just the stalled list ─────────────
  // The Blocked panel and the Cockpit refresh it while open: work goes
  // stale by the clock, with no write that would reach them over the socket.
  app.get<{ Params: { id: string } }>('/api/maps/:id/stalled', async (req, reply) => {
    const data = await mapDb.getMap(req.params.id);
    if (!data) {
      return reply.status(404).send({
        error: { code: 'MAP_NOT_FOUND', message: `Map ${req.params.id} not found` },
      });
    }
    return reply.send({ stalled: await stalledOrEmpty(data.map, data.nodes) });
  });

  // ── GET /api/maps/:id/requirements-export — requirements document ──
  //
  // Renders the requirements register as a document mirroring the
  // hand-maintained requirements document format: chapters = the
  // requirement nodes' parents (areas) in depth-first tree order,
  // one table row per requirement with derived status, S/M/L/XL effort
  // buckets. ?format=md (default, text/markdown) or ?format=docx
  // (Word download for business consumers). Rendering lives in
  // ../export/requirementsDoc.ts.
  //
  // Filter params mirror the Requirements view's filter bar so the export
  // matches what's on screen: ?status=, ?priority=, ?release=<versionId|none>,
  // ?releaseMode=cumulative|exact, ?hideDone=1, ?acceptance=…
  //
  // ?status= takes a lifecycle stage (open, in_progress, built, it_verified,
  // accepted, rejected). 'partial' and 'done' stay accepted so links and
  // bookmarks from before the stage split keep working — they filter on
  // progress alone, which is what they always meant.
  app.get<{
    Params: { id: string };
    Querystring: {
      format?: string;
      status?: string;
      priority?: string;
      release?: string;
      releaseMode?: string;
      hideDone?: string;
      acceptance?: string;
    };
  }>(
    '/api/maps/:id/requirements-export',
    async (req, reply) => {
      const userId = req.userId;

      const data = await mapDb.getMap(req.params.id);
      if (!data) {
        return reply.status(404).send({
          error: { code: 'MAP_NOT_FOUND', message: `Map ${req.params.id} not found` },
        });
      }

      const computed = computeTree(data.nodes, data.map.healthThreshold);
      const acceptances = await listActiveAcceptances(req.params.id);
      const versions = await versionDb.listVersions(req.params.id);

      const q = req.query;
      const oneOf = <T extends string>(value: string | undefined, allowed: readonly T[]): T | undefined =>
        value !== undefined && (allowed as readonly string[]).includes(value)
          ? (value as T)
          : undefined;
      for (const [key, allowed] of [
        ['status', STATUS_FILTER_VALUES],
        ['priority', ['must', 'should', 'could']],
        ['releaseMode', ['cumulative', 'exact']],
        ['acceptance', ACCEPTANCE_FILTER_VALUES],
      ] as const) {
        const value = q[key];
        if (value !== undefined && !(allowed as readonly string[]).includes(value)) {
          return reply.status(400).send({
            error: {
              code: 'VALIDATION_ERROR',
              message: `Unknown ${key} "${value}" — use ${allowed.join(', ')}`,
            },
          });
        }
      }
      // A stale release id must fail loudly: silently exporting an empty
      // document would look like the requirements vanished.
      if (q.release && q.release !== 'none' && !versions.some((v) => v.id === q.release)) {
        return reply.status(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: `Unknown release "${q.release}" — use a version id from this map, or "none"`,
          },
        });
      }

      const register = buildRegisterData(data.map, data.nodes, computed, acceptances, versions, {
        status: oneOf(q.status, STATUS_FILTER_VALUES),
        priority: oneOf(q.priority, ['must', 'should', 'could']),
        release: q.release,
        releaseMode: oneOf(q.releaseMode, ['cumulative', 'exact']),
        hideDone: q.hideDone === '1' || q.hideDone === 'true',
        acceptance: oneOf(q.acceptance, ACCEPTANCE_FILTER_VALUES),
        currentUserId: req.userId ?? null,
      });
      const format = q.format ?? 'md';

      if (format === 'docx') {
        const buf = await renderDocx(register);
        reply.header(
          'content-type',
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        );
        reply.header(
          'content-disposition',
          `attachment; filename="requirements-${register.generatedAt}.docx"`,
        );
        return reply.send(buf);
      }
      if (format !== 'md') {
        return reply.status(400).send({
          error: { code: 'VALIDATION_ERROR', message: `Unknown format "${format}" — use md or docx` },
        });
      }
      reply.header('content-type', 'text/markdown; charset=utf-8');
      return reply.send(renderMarkdown(register));
    },
  );

  // ── GET /api/maps/:id/export.md — the map as a Markdown timeline (#637) ──
  //
  // For readers outside the project: one section per milestone (the root's
  // children, or ?root=<nodeId>'s) in schedule order, what each waits on,
  // a summary table on top. ?detail=summary (default) | full; ?tz=<IANA>
  // stamps "generated" on the viewer's clock (#595).
  app.get<{ Params: { id: string }; Querystring: { root?: string; detail?: string; tz?: string } }>(
    '/api/maps/:id/export.md',
    async (req, reply) => {
      const data = await mapDb.getMap(req.params.id);
      if (!data) {
        return reply.status(404).send({
          error: { code: 'MAP_NOT_FOUND', message: `Map ${req.params.id} not found` },
        });
      }
      let markdown: string;
      try {
        markdown = buildTimelineMarkdown(await withForeignSchedule(await leaveDb.withMapLeave(await visibleMapData(data, req.userId))), { rootNodeId: req.query.root, detail: req.query.detail, timeZone: req.query.tz });
      } catch (err) {
        if (err instanceof TimelineOptionError) {
          return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: err.message } });
        }
        throw err;
      }
      reply.header('content-type', 'text/markdown; charset=utf-8');
      return reply.send(markdown);
    },
  );

  // ── PUT /api/maps/:id — Update map settings ──────────────────
  app.put<{ Params: { id: string } }>('/api/maps/:id', async (req, reply) => {
    const userId = req.userId!;

    const perm = await permDb.getPermission(req.params.id, userId);
    if (!permDb.hasPermission(perm, 'edit')) {
      return reply.status(403).send({
        error: { code: 'FORBIDDEN', message: 'You need edit permission to update this map' },
      });
    }

    const body = req.body as mapDb.UpdateMapInput;
    const holidayError = normalizeHolidaySettings(body) ?? normalizeWorkers(body);
    if (holidayError) {
      return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: holidayError } });
    }
    if (body.deployProbe !== undefined) {
      const probe = normalizeDeployProbe(body.deployProbe);
      if ('error' in probe) return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: probe.error } });
      body.deployProbe = probe.value;
    }
    // Fleet connection (#477): admin on the map, and owner of the target fleet.
    if (body.fleetId !== undefined && body.fleetId !== null && typeof body.fleetId !== 'string') {
      return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'fleetId must be a fleet id or null' } });
    }
    if (body.holdSameFiles !== undefined && typeof body.holdSameFiles !== 'boolean') {
      return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'holdSameFiles must be true or false' } });
    }
    if (body.fleetShare !== undefined && (typeof body.fleetShare !== 'number' || !Number.isFinite(body.fleetShare))) {
      return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'fleetShare must be a number' } });
    }
    const fleetDenied = await fleetService.authorizeMapFleetChange(userId, req.params.id, body);
    if (fleetDenied) {
      return reply.status(fleetDenied.status).send({ error: { code: fleetDenied.code, message: fleetDenied.message } });
    }
    // Product (Products epic): admin on the map; putting it in also needs the caller to own the product.
    const productDenied = await productService.authorizeMapProductChange(userId, req.params.id, body);
    if (productDenied) {
      return reply.status(productDenied.status).send({ error: { code: productDenied.code, message: productDenied.message } });
    }
    const repoDenied =
      (await authorizeMapRepoBinding(userId, req.params.id, body)) ??
      (await authorizeFleetCiChange(userId, req.params.id, body)) ??
      (await authorizeWikiSettingsChange(userId, req.params.id, body));
    if (repoDenied) {
      return reply.status(repoDenied.status).send({ error: { code: repoDenied.code, message: repoDenied.message } });
    }
    // Merge risk (#740): a person and admin only, normalized before anything is written.
    const riskDenied = await authorizeMergeRiskChange(userId, req.params.id, body, { webSession: !isAgentRequest(req) });
    if (riskDenied) {
      return reply.status(riskDenied.status).send({ error: { code: riskDenied.code, message: riskDenied.message } });
    }
    // Trust policy (#491): admin only, checked before anything is written.
    let trust: { policy: TrustPolicy | null } | undefined;
    if (body.trustPolicy !== undefined) {
      const checked = await trustService.checkTrustPolicyInput(userId, req.params.id, body.trustPolicy);
      if (!('policy' in checked)) {
        return reply.status(checked.status).send({ error: { code: checked.code, message: checked.message } });
      }
      trust = checked;
    }
    const updated = await mapDb.updateMap(req.params.id, body, userId);
    if (!updated) {
      return reply.status(404).send({
        error: { code: 'MAP_NOT_FOUND', message: `Map ${req.params.id} not found` },
      });
    }
    // Switched on: the first questions are there soon, not only after the next push.
    if (body.askWikiQuestions === true) readWikiSoon(req.params.id);
    // Settings are shared state like nodes are: the orchestrator writes the
    // cap from a cron while a PM has the cockpit open, and the cockpit must
    // not keep showing the pre-write value. Map row only — no nodes.
    broadcast(req.params.id, { type: 'map:updated', map: updated });
    if (trust) {
      // Echoed to the admin who sent it; never on the broadcast.
      const saved = await trustService.setTrustPolicy(req.params.id, trust.policy, userId);
      return reply.send({ ...updated, trustPolicy: saved?.policy });
    }
    return reply.send(updated);
  });

  // ── GET /api/maps/:id/trust-policy — Who may run the fleet (#491) ──
  // Admin only. `isDefault`: nothing saved yet, the policy is computed.
  app.get<{ Params: { id: string } }>('/api/maps/:id/trust-policy', async (req, reply) => {
    const perm = await permDb.getPermission(req.params.id, req.userId!);
    if (!permDb.hasPermission(perm, 'admin')) {
      return reply.status(403).send({
        error: { code: 'FORBIDDEN', message: 'Only map admins can see who may run the fleet' },
      });
    }
    const result = await trustService.getTrustPolicy(req.params.id);
    if (!result) {
      return reply.status(404).send({
        error: { code: 'MAP_NOT_FOUND', message: `Map ${req.params.id} not found` },
      });
    }
    return reply.send(result);
  });

  // ── DELETE /api/maps/:id — Delete map ─────────────────────────
  app.delete<{ Params: { id: string } }>('/api/maps/:id', async (req, reply) => {
    const userId = req.userId!;

    const perm = await permDb.getPermission(req.params.id, userId);
    if (!permDb.hasPermission(perm, 'admin')) {
      return reply.status(403).send({
        error: { code: 'FORBIDDEN', message: 'Only admins can delete maps' },
      });
    }

    const deleted = await mapDb.deleteMap(req.params.id);
    if (!deleted) {
      return reply.status(404).send({
        error: { code: 'MAP_NOT_FOUND', message: `Map ${req.params.id} not found` },
      });
    }
    return reply.status(204).send();
  });

  // ── POST /api/maps/:id/baseline — Create a baseline snapshot ──
  app.post<{ Params: { id: string } }>('/api/maps/:id/baseline', async (req, reply) => {
    const userId = req.userId!;

    const perm = await permDb.getPermission(req.params.id, userId);
    if (!permDb.hasPermission(perm, 'edit')) {
      return reply.status(403).send({
        error: { code: 'FORBIDDEN', message: 'You need edit permission to create baselines' },
      });
    }

    // Name optional since #113: "Baseline <date>" by default.
    const body = (req.body ?? {}) as { name?: string };
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : `Baseline ${new Date().toISOString().slice(0, 10)}`;

    const created = await mapDb.createBaseline(req.params.id, name);
    if (!created) {
      return reply.status(404).send({
        error: { code: 'MAP_NOT_FOUND', message: `Map ${req.params.id} not found` },
      });
    }
    broadcast(req.params.id, { type: 'map:updated', map: created.map });
    // The map, plus the names of the oldest baselines dropped to stay at
    // MAX_BASELINES.
    return reply.status(201).send({ ...created.map, droppedBaselines: created.dropped });
  });

  // ── DELETE /api/maps/:id/baseline/:baselineId — Drop a baseline (#113) ──
  app.delete<{ Params: { id: string; baselineId: string } }>('/api/maps/:id/baseline/:baselineId', async (req, reply) => {
    const perm = await permDb.getPermission(req.params.id, req.userId!);
    if (!permDb.hasPermission(perm, 'edit')) {
      return reply.status(403).send({
        error: { code: 'FORBIDDEN', message: 'You need edit permission to delete baselines' },
      });
    }
    const updated = await mapDb.deleteBaseline(req.params.id, req.params.baselineId);
    if (!updated) {
      return reply.status(404).send({
        error: { code: 'BASELINE_NOT_FOUND', message: `Baseline ${req.params.baselineId} not found` },
      });
    }
    broadcast(req.params.id, { type: 'map:updated', map: updated });
    return reply.send(updated);
  });

  // ── POST /api/maps/:id/simulate — Scope-simulation what-if ────
  // Apply a list of patches to an in-memory copy of the map's nodes and
  // return before/after totals + planned finish dates. No persistence.
  app.post<{ Params: { id: string } }>('/api/maps/:id/simulate', { config: { mapAccess: 'view' } }, async (req, reply) => {
    const data = await mapDb.getMap(req.params.id);
    if (!data) {
      return reply.status(404).send({
        error: { code: 'MAP_NOT_FOUND', message: `Map ${req.params.id} not found` },
      });
    }
    const body = req.body as {
      patches: Array<
        | { action: 'remove'; nodeId: string }
        | { action: 'add'; parentId: string; text: string; effortEstimate: number; dueDate?: string | null }
        | {
            action: 'update';
            nodeId: string;
            effortEstimate?: number | null;
            startDate?: string | null;
            dueDate?: string | null;
            percentComplete?: number | null;
          }
      >;
    };
    if (!Array.isArray(body?.patches)) {
      return reply.status(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'patches array is required' },
      });
    }

    // Compute "before" projection from the live state
    const before = projectMap(data.nodes, data.map);

    // Apply patches to a deep-cloned node list
    const cloned: typeof data.nodes = data.nodes.map((n) => ({
      ...n,
      childrenIds: [...(n.childrenIds ?? [])],
      dependencies: [...(n.dependencies ?? [])],
      assigneeIds: [...(n.assigneeIds ?? [])],
      tags: [...(n.tags ?? [])],
      externalLinks: [...(n.externalLinks ?? [])],
    }));
    const byId = new Map(cloned.map((n) => [n.id, n]));

    const removeSubtree = (rootId: string) => {
      const removed = new Set<string>();
      const stack = [rootId];
      while (stack.length) {
        const id = stack.pop()!;
        if (removed.has(id)) continue;
        removed.add(id);
        const n = byId.get(id);
        if (n) for (const cid of n.childrenIds ?? []) stack.push(cid);
      }
      // Remove from parent's childrenIds
      const root = byId.get(rootId);
      if (root?.parentId) {
        const parent = byId.get(root.parentId);
        if (parent) parent.childrenIds = parent.childrenIds.filter((c) => !removed.has(c));
      }
      // Remove from the array
      for (let i = cloned.length - 1; i >= 0; i--) {
        if (removed.has(cloned[i].id)) cloned.splice(i, 1);
      }
      for (const id of removed) byId.delete(id);
    };

    let nextSimId = 0;
    const newSimId = () => `sim-${++nextSimId}`;

    for (const p of body.patches) {
      if (p.action === 'remove') {
        if (byId.has(p.nodeId)) removeSubtree(p.nodeId);
      } else if (p.action === 'add') {
        const parent = byId.get(p.parentId);
        if (!parent) continue;
        const id = newSimId();
        const now = new Date().toISOString();
        const stub: CoreNode = {
          id,
          mapId: data.map.id,
          parentId: parent.id,
          childrenIds: [],
          text: p.text,
          description: null,
          x: null,
          y: null,
          collapsed: false,
          effortEstimate: p.effortEstimate,
          actualEffort: null,
          percentComplete: null,
          status: null,
          blockedReason: null,
          assigneeIds: [],
          priority: null,
          dueDate: p.dueDate ?? null,
          startDate: null,
          tags: [],
          customFields: {},
          dependencies: [],
          versionId: null,
          cycleId: null,
          externalLinks: [],
          attachments: [],
          autoProgress: 'off',
          parked: false,
          priorityRank: null,
          completedAt: null,
          startedAt: null,
          expectedDoneAt: null,
          leadTime: null,
          requestedAt: null,
          waitingOn: null,
          requirementId: null,
          requirementPriority: null,
          requirementText: null,
          phaseId: null,
          verificationText: null,
          verificationUrl: null,
          verificationVideoUrl: null,
          verificationVideoPosterUrl: null,
          // Orchestration substrate (#111)
          claimedBySession: null,
          claimedAt: null,
          scopes: [],
          createdAt: now,
          updatedAt: now,
          createdBy: parent.createdBy,
          reportedBy: null,
          approval: null,
          revision: 1,
          deletedAt: null,
        };
        cloned.push(stub);
        byId.set(id, stub);
        parent.childrenIds.push(id);
      } else if (p.action === 'update') {
        const n = byId.get(p.nodeId);
        if (!n) continue;
        if (p.effortEstimate !== undefined) n.effortEstimate = p.effortEstimate;
        if (p.startDate !== undefined) n.startDate = p.startDate;
        if (p.dueDate !== undefined) n.dueDate = p.dueDate;
        if (p.percentComplete !== undefined) n.percentComplete = p.percentComplete;
      }
    }

    const after = projectMap(cloned, data.map);
    return reply.send({ before, after });
  });

  // ── GET /api/maps/:id/schedule — Computed schedule + critical path
  //
  // Optional ?versionId=... scopes the schedule to nodes in that version
  // (via ancestor inheritance — same pattern as remaining_work and friends).
  // Cross-version dependencies are dropped from the scheduler input and
  // reported back as `crossVersionDependencies` so callers can spot them.
  app.get<{ Params: { id: string }; Querystring: { versionId?: string; workers?: string } }>(
    '/api/maps/:id/schedule',
    async (req, reply) => {
    const data = await mapDb.getMap(req.params.id);
    if (!data) {
      return reply.status(404).send({
        error: { code: 'MAP_NOT_FOUND', message: `Map ${req.params.id} not found` },
      });
    }

    // Personal leave (#664): the workers' and assignees' days off. Spam proposals left out below edit.
    // Predecessors in other maps of the product (Products 6/7) are fixed
    // dates from their own map's schedule.
    const withDates = await withForeignSchedule(await leaveDb.withMapLeave(await visibleMapData(data, req.userId)));
    const { barDates: _barDates, barSpan: _barSpan, ...result } = computeMapSchedule(withDates, req.query);
    // Their map and text only for a caller who can view that map (as GET /api/maps/:id).
    const canView = new Map<string, boolean>();
    for (const mapId of new Set(result.foreignPredecessors.map((f) => f.mapId!))) {
      canView.set(mapId, await checkMapAccess(req.userId, mapId, 'view').then((d) => d === null, () => false));
    }
    result.foreignPredecessors = result.foreignPredecessors.map((f) =>
      canView.get(f.mapId!) ? f : { ...f, mapId: null, mapName: null, text: null },
    );
    return reply.send(result);
  });

  // ── GET /api/maps/:id/forecast — Completion forecast
  //
  // Browser-facing forecast for a node subtree or a version. Returns
  // planned finish (scheduler), velocity-adjusted finish (scaled by
  // all-time estimation fudge), target date, and slip. Scope with one
  // of nodeId or versionId; omit both to forecast the whole map.
  app.get<{
    Params: { id: string };
    Querystring: { nodeId?: string; versionId?: string };
  }>('/api/maps/:id/forecast', async (req, reply) => {
    const data = await mapDb.getMap(req.params.id);
    if (!data) {
      return reply.status(404).send({
        error: { code: 'MAP_NOT_FOUND', message: `Map ${req.params.id} not found` },
      });
    }

    // A forecast somebody reads is one the estimates should feed (#723, setup
    // suggestions). Loaded lazily: best effort, it never holds up the forecast.
    void import('../services/setupSuggestions.js').then((m) => m.noteForecastRead(req.params.id)).catch(() => {});
    const forecast = await computeMapForecast(req.params.id, data, req.query, req.log);
    if ('error' in forecast) return reply.status(404).send(forecast);
    return reply.send(forecast);
  });

  // ── GET /api/maps/:id/velocity — Empirical focus-factor measurement
  //
  // Reads estimate-weighted completion (percentComplete deltas) from
  // change_events over a window and expresses it as a focus factor —
  // deliveryRate ÷ nominal capacity. Bulk writes (batch hygiene/sprint-close,
  // detected by shared exact timestamps) are excluded from the clean rate. The
  // math lives in lib/velocity.ts; this route just gathers inputs.
  app.get<{
    Params: { id: string };
    Querystring: { windowDays?: string };
  }>('/api/maps/:id/velocity', async (req, reply) => {
    const data = await mapDb.getMap(req.params.id);
    if (!data) {
      return reply.status(404).send({
        error: { code: 'MAP_NOT_FOUND', message: `Map ${req.params.id} not found` },
      });
    }

    const windowDays = req.query.windowDays
      ? Math.max(7, Math.min(365, Math.floor(Number(req.query.windowDays))))
      : 56; // default 8 weeks

    // Shared measurement (lib/velocityMeasure) — the same rates the
    // completion/release forecasts and the snapshot job run on.
    const m = await measureMapVelocity(req.params.id, data, windowDays, req.log);

    return reply.send({
      ...m.velocity,
      effortUnit: data.map.effortUnit,
      truncated: m.eventsTruncated,
      repoThroughput: m.repoThroughput,
      rates: m.rates,
    });
  });

  // ── GET /api/maps/:id/release-forecast — Sequential release timeline
  //
  // The math lives in lib/releaseForecast.ts. This route computes the
  // current forecast on demand and decorates each row with a 7-day
  // trend delta pulled from release_snapshots (persisted by the
  // hourly snapshot job).
  //
  // ?refresh=1 additionally writes today's snapshot before reading,
  // so a manual refresh button produces a fresh history entry.
  app.get<{
    Params: { id: string };
    Querystring: { refresh?: string; trendDays?: string };
  }>('/api/maps/:id/release-forecast', async (req, reply) => {
    const data = await mapDb.getMap(req.params.id);
    if (!data) {
      return reply.status(404).send({
        error: { code: 'MAP_NOT_FOUND', message: `Map ${req.params.id} not found` },
      });
    }

    const allVersions = await versionDb.listVersions(data.map.id);

    const wantRefresh = req.query.refresh === '1' || req.query.refresh === 'true';

    // Compute current forecast via the shared helper — same code path
    // as the hourly snapshot job, so the two surfaces never disagree.
    // Measured rates power the velocity line + the ticket model; a failed
    // measurement degrades to the knob-based projection, never to an error.
    // Plain loads run on the cached repo throughput (warmed hourly by the
    // snapshot cron); the explicit Refresh button re-crawls the repo.
    const rates = await measureMapVelocity(req.params.id, data, 56, req.log, {
      freshThroughput: wantRefresh,
    })
      .then((m) => m.rates)
      .catch(() => undefined);
    const forecast = computeReleaseForecast(data.map, data.nodes, allVersions, new Date(), rates);

    // Optional manual refresh — writes today's snapshot before reading
    // deltas, so a button click produces a fresh history row. Not on an
    // archived map: it is frozen, and this is a GET the request guard
    // does not see.
    if (wantRefresh && !(await mapDb.isMapArchived(req.params.id))) {
      await snapshotReleaseForecastForMap(req.params.id, forecast).catch((err) => {
        req.log.error({ err, mapId: req.params.id }, 'manual snapshot failed');
      });
    }

    // ── Trend deltas ──
    // For each version, the most recent snapshot at or before N days ago.
    // "Slipped +5d" means the projected finish moved 5 days later vs that
    // snapshot — positive is bad, negative is good. The 7-day pair feeds
    // the Releases table; `?trendDays=N` (1–90) adds the same comparison
    // over the caller's own window (#321: status_digest's look-back).
    const MS_PER_DAY = 86_400_000;
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const trendDaysRaw = Number(req.query.trendDays);
    const trendDays = Number.isInteger(trendDaysRaw) && trendDaysRaw >= 1 && trendDaysRaw <= 90 ? trendDaysRaw : null;

    type Prior = { snapshotDate: string; plannedFinishDate: string | null; velocityAdjustedFinishDate: string | null };
    const priorsAsOf = async (days: number): Promise<Map<string, Prior>> => {
      const cutoffIso = new Date(today.getTime() - days * MS_PER_DAY).toISOString().slice(0, 10);
      const historyRows = await db
        .select()
        .from(releaseSnapshots)
        .where(
          and(
            eq(releaseSnapshots.mapId, req.params.id),
            lte(releaseSnapshots.snapshotDate, cutoffIso),
          ),
        )
        .orderBy(desc(releaseSnapshots.snapshotDate));
      // Most recent snapshot per versionId (newest first, first seen wins).
      const byVersion = new Map<string, Prior>();
      for (const row of historyRows) {
        if (byVersion.has(row.versionId)) continue;
        byVersion.set(row.versionId, {
          snapshotDate: String(row.snapshotDate),
          plannedFinishDate: row.plannedFinishDate as string | null,
          velocityAdjustedFinishDate: row.velocityAdjustedFinishDate as string | null,
        });
      }
      return byVersion;
    };
    const historyByVersion = await priorsAsOf(7);
    const windowByVersion = trendDays != null && trendDays !== 7 ? await priorsAsOf(trendDays) : historyByVersion;

    // Fetch the most recent snapshot across all versions for this map
    // so the UI can display "last updated 2h ago" accurately.
    const [latestSnapshot] = await db
      .select()
      .from(releaseSnapshots)
      .where(eq(releaseSnapshots.mapId, req.params.id))
      .orderBy(desc(releaseSnapshots.createdAt))
      .limit(1);

    const daysBetween = (a: string, b: string) =>
      Math.round((new Date(a).getTime() - new Date(b).getTime()) / MS_PER_DAY);
    const delta = (now: string | null, then: string | null | undefined): number | null =>
      now && then ? daysBetween(now, then) : null;

    const releasesWithTrend = forecast.releases.map((row) => {
      const prior = historyByVersion.get(row.versionId);
      const inWindow = windowByVersion.get(row.versionId);
      return {
        ...row,
        plannedFinishDeltaDays7d: delta(row.plannedFinishDate, prior?.plannedFinishDate),
        velocityFinishDeltaDays7d: delta(row.velocityAdjustedFinishDate, prior?.velocityAdjustedFinishDate),
        ...(trendDays != null
          ? {
              trend: {
                days: trendDays,
                /** The snapshot compared against, or null when none is that old. */
                fromDate: inWindow?.snapshotDate ?? null,
                fromVelocityFinishDate: inWindow?.velocityAdjustedFinishDate ?? null,
                fromPlannedFinishDate: inWindow?.plannedFinishDate ?? null,
                plannedFinishDeltaDays: delta(row.plannedFinishDate, inWindow?.plannedFinishDate),
                velocityFinishDeltaDays: delta(row.velocityAdjustedFinishDate, inWindow?.velocityAdjustedFinishDate),
              },
            }
          : {}),
      };
    });

    return reply.send({
      ...forecast,
      releases: releasesWithTrend,
      lastSnapshotAt:
        latestSnapshot?.createdAt instanceof Date
          ? latestSnapshot.createdAt.toISOString()
          : ((latestSnapshot?.createdAt as string | undefined) ?? null),
    });
  });

  // ── GET /api/maps/:id/forecast-scorecard — grade forecasts vs reality
  //
  // For every shipped version (released_at set), scores each historical
  // snapshot's predicted dates against the actual ship date, bucketed by
  // lead time. The empirical answer to "which forecast model do we trust?".
  app.get<{ Params: { id: string } }>('/api/maps/:id/forecast-scorecard', async (req, reply) => {
    const data = await mapDb.getMap(req.params.id);
    if (!data) {
      return reply.status(404).send({
        error: { code: 'MAP_NOT_FOUND', message: `Map ${req.params.id} not found` },
      });
    }

    const allVersions = await versionDb.listVersions(data.map.id);
    const rows = await db
      .select()
      .from(releaseSnapshots)
      .where(eq(releaseSnapshots.mapId, req.params.id));

    const scorecard = computeForecastScorecard(
      allVersions
        .filter((v) => v.releasedAt != null)
        .map((v) => ({ id: v.id, name: v.name, releasedAt: v.releasedAt as string })),
      rows.map((r) => ({
        versionId: r.versionId,
        snapshotDate: r.snapshotDate,
        plannedFinishDate: r.plannedFinishDate,
        velocityAdjustedFinishDate: r.velocityAdjustedFinishDate,
        ticketModelFinishDate: r.ticketModelFinishDate ?? null,
      })),
    );

    return reply.send(scorecard);
  });

  // ── GET /api/maps/:id/calendar-url — Subscribe URL helper
  //
  // Authenticated endpoint that returns the webcal + https feed URLs
  // for the current map, one pair per supported view. The client uses
  // this to populate the "Subscribe" modal's view picker — no other
  // code path computes the HMAC, so the token format stays
  // encapsulated in lib/calendarIcs.ts.
  app.get<{ Params: { id: string } }>('/api/maps/:id/calendar-url', async (req, reply) => {
    const data = await mapDb.getMap(req.params.id);
    if (!data) {
      return reply.status(404).send({
        error: { code: 'MAP_NOT_FOUND', message: `Map ${req.params.id} not found` },
      });
    }
    const token = calendarTokenFor(req.params.id, JWT_SECRET);
    // Host header is set to the origin Caddy forwards as, which is
    // how we reach the client. Fall back to the request's own host.
    const host = (req.headers['x-forwarded-host'] as string | undefined) ?? req.headers.host ?? '';
    const views: Record<CalendarIcsView, { httpsUrl: string; webcalUrl: string }> = {
      full: { httpsUrl: '', webcalUrl: '' },
      milestones: { httpsUrl: '', webcalUrl: '' },
      owned: { httpsUrl: '', webcalUrl: '' },
    };
    for (const v of CALENDAR_VIEWS) {
      const httpsUrl = `https://${host}/api/maps/${req.params.id}/calendar.ics?token=${token}&view=${v}`;
      const webcalUrl = httpsUrl.replace(/^https?:\/\//, 'webcal://');
      views[v] = { httpsUrl, webcalUrl };
    }
    return reply.send({ views });
  });

  // ── GET /api/maps/:id/calendar.ics — Public iCal feed
  //
  // Public (auth middleware is told to skip this URL pattern). The
  // `token` query param must match `calendarTokenFor(mapId)` — anyone
  // with the URL gets read access, which is the whole point of a
  // shareable feed. Rotating JWT_SECRET invalidates every outstanding
  // feed at once, which is the escape hatch.
  app.get<{
    Params: { id: string };
    Querystring: { token?: string; view?: string };
  }>('/api/maps/:id/calendar.ics', { config: { mapAccess: 'public' } }, async (req, reply) => {
    if (!verifyCalendarToken(req.params.id, req.query.token, JWT_SECRET)) {
      return reply.status(403).send({
        error: { code: 'INVALID_TOKEN', message: 'Invalid calendar token' },
      });
    }

    const rawView = req.query.view ?? 'full';
    if (!CALENDAR_VIEWS.includes(rawView as CalendarIcsView)) {
      return reply.status(400).send({
        error: {
          code: 'INVALID_VIEW',
          message: `view must be one of: ${CALENDAR_VIEWS.join(', ')}`,
        },
      });
    }
    const view = rawView as CalendarIcsView;

    const data = await mapDb.getMap(req.params.id);
    if (!data) {
      return reply.status(404).send({
        error: { code: 'MAP_NOT_FOUND', message: `Map ${req.params.id} not found` },
      });
    }

    const [allVersions, allCycles] = await Promise.all([
      versionDb.listVersions(data.map.id),
      cycleDb.listCycles(data.map.id),
    ]);

    const forecast = computeReleaseForecast(data.map, data.nodes, allVersions);

    // Pull the "done" status ids out of the workflow so finished
    // leaves don't clutter the subscribed feed.
    const doneStatusIds = new Set<string>(
      (data.map.statusWorkflow ?? [])
        .filter((s) => s.category === 'done')
        .map((s) => s.id),
    );

    const ics = buildCalendarIcs({
      map: data.map,
      nodes: data.nodes,
      versions: allVersions,
      cycles: allCycles,
      forecast,
      doneStatusIds,
      view,
    });

    reply
      .header('Content-Type', 'text/calendar; charset=utf-8')
      .header(
        'Content-Disposition',
        `inline; filename="mindblown-${req.params.id}-${view}.ics"`,
      )
      // External calendar clients typically refetch every few hours
      // anyway; this just nudges well-behaved proxies.
      .header('Cache-Control', 'public, max-age=300')
      .send(ics);
  });
}
