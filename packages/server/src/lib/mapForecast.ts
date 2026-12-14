/**
 * The completion forecast of a map or a scope of it — GET /api/maps/:id/forecast
 * and the product overview (Products 2/7) read the same numbers from here.
 * Planned finish (scheduler), velocity-adjusted finish (measured net rate,
 * else fudge/focus), the independent ticket model, target date, slip and the
 * one headline date.
 */
import {
  schedule,
  clampFocusFactor,
  scopedCapacityDays,
  assessCalibration,
  assessForecastConfidence,
  calibrationSamplesFromNodes,
  effectiveVersionId,
  ownCompletionStats,
  assessForecastEvidence,
  chooseTicketRate,
  forecastHeadline,
  withoutParked,
  parkedNodeIds,
} from '@mindblown/core';
import type { ScheduleConstraint, NodeId, Node as CoreNode, MindMap } from '@mindblown/core';
import * as versionDb from '../db/versions.js';
import { measureMapVelocity } from './velocityMeasure.js';
import { mapDayMapper } from './holidays.js';
import { foreignBarsOnAxis } from './mapSchedule.js';
import { withForeignSchedule } from './foreignSchedule.js';
import * as leaveDb from '../db/leave.js';

export interface MapForecastQuery {
  nodeId?: string;
  versionId?: string;
}

type Log = { warn: (obj: unknown, msg: string) => void };

export type MapForecast = Awaited<ReturnType<typeof computeMapForecast>>;

/** The forecast payload, or `{ error }` when `nodeId` names no node of the map. */
export async function computeMapForecast(
  mapId: string,
  data: { map: MindMap; nodes: CoreNode[] },
  query: MapForecastQuery = {},
  log?: Log,
) {
  const { nodeId, versionId } = query;
  const nodeById = new Map(data.nodes.map((n) => [n.id, n]));

  // Version membership is nearest-tag-wins (see effectiveVersionId in
  // core) — one leaf belongs to exactly one release, so its effort is
  // never counted into two of them.

  // ── Determine scope ──
  let leaves: CoreNode[];
  let scopeLabel = 'whole map';
  if (nodeId) {
    const root = nodeById.get(nodeId);
    if (!root) {
      return { error: { code: 'NODE_NOT_FOUND' as const, message: `Node ${nodeId} not found in map ${mapId}` } };
    }
    scopeLabel = `subtree of "${root.text}"`;
    const subtreeLeaves: CoreNode[] = [];
    const stack: CoreNode[] = [root];
    while (stack.length) {
      const n = stack.pop()!;
      if ((n.childrenIds?.length ?? 0) === 0) {
        subtreeLeaves.push(n);
      } else {
        for (const cid of n.childrenIds) {
          const c = nodeById.get(cid);
          if (c) stack.push(c);
        }
      }
    }
    leaves = subtreeLeaves;
  } else {
    leaves = data.nodes.filter((n) => (n.childrenIds?.length ?? 0) === 0);
  }
  if (versionId) {
    scopeLabel = `version ${versionId}` + (nodeId ? ` within ${scopeLabel}` : '');
    leaves = leaves.filter((n) => effectiveVersionId(n.id, nodeById) === versionId);
  }
  // Parked branches (#655) are not planned — out of the forecast, unless
  // the forecast asks for a parked subtree itself.
  const parkedIds = parkedNodeIds(data.nodes);
  if (!(nodeId && parkedIds.has(nodeId))) leaves = leaves.filter((n) => !parkedIds.has(n.id));

  // ── Remaining effort + open-ticket count ──
  let remainingEffort = 0;
  let totalEffort = 0;
  let noEstimateLeaves = 0;
  let remainingTickets = 0; // open leaves — the ticket model's numerator
  let remainingTicketsUnestimated = 0; // open AND unestimated: invisible to the day model
  const leafDueDates: string[] = [];
  for (const leaf of leaves) {
    if (leaf.effortEstimate == null) noEstimateLeaves++;
    const est = leaf.effortEstimate ?? 0;
    const prog = leaf.percentComplete ?? 0;
    totalEffort += est;
    remainingEffort += est * (1 - prog / 100);
    if (prog < 99.5) {
      remainingTickets++;
      if (leaf.effortEstimate == null) remainingTicketsUnestimated++;
    }
    if (leaf.dueDate) leafDueDates.push(leaf.dueDate);
  }

  // ── Velocity fudge factor from all-time calibration leaves ──
  // Evidence-gated: null (→1.0) when the sample is thin or bulk-entered.
  const calibration = assessCalibration(calibrationSamplesFromNodes(data.nodes));
  const fudgeFactor = calibration.fudgeFactor;
  const effectiveFudge = fudgeFactor ?? 1.0;

  // ── Focus factor (capacity leakage) — velocity line only ──
  const focusFactor = clampFocusFactor(data.map.focusFactor);

  // ── Run scheduler over the full map so cross-scope deps still apply ──
  const projectStart = data.map.projectStartDate
    ? new Date(data.map.projectStartDate)
    : new Date(new Date().toISOString().slice(0, 10));
  projectStart.setUTCHours(0, 0, 0, 0);
  const unitsPerDay =
    data.map.effortUnit === 'hours' ? (data.map.hoursPerDay ?? 8) : 1;
  // Planned (model) days → dates through the map's calendar (#110).
  const { mapper } = mapDayMapper(data.map, projectStart);
  const toDayOffset = (isoDate: string): number => mapper.toOffset(isoDate) * unitsPerDay;
  const constraints = new Map<NodeId, ScheduleConstraint>();
  for (const n of data.nodes) {
    const pin: ScheduleConstraint = {};
    if (n.startDate) pin.minStart = toDayOffset(n.startDate);
    // A wait's clock starts when we asked (#654).
    if (n.requestedAt) pin.requestedAt = toDayOffset(n.requestedAt);
    if (n.dueDate) pin.maxEnd = toDayOffset(n.dueDate);
    if (pin.minStart !== undefined || pin.maxEnd !== undefined || pin.requestedAt !== undefined) {
      constraints.set(n.id, pin);
    }
  }

  let plannedFinishDate: string | null = null;
  let velocityAdjustedFinishDate: string | null = null;
  let maxScopedEnd = 0;
  const scoped = Boolean(versionId || nodeId);
  const workers = Math.max(1, Math.min(100, Math.floor(data.map.workerCount ?? 1)));
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const anchor = today > projectStart ? today : projectStart;
  // Model days counted from the anchor: calendar days, or working days on
  // a working calendar — the same calendar the schedule uses.
  const fromAnchor = mapDayMapper(data.map, anchor).mapper;
  // Finish dates are the day the work ends: `days` of work starting on
  // `base` finishes on its last (working) day, so work due today and
  // finished today is on time, not a day late.
  const addModelDays = (base: Date, days: number): Date =>
    (base === anchor ? fromAnchor : mapper).lastDay(days);
  // Measured rates are per calendar day — they stay on the calendar.
  const addCalendarDays = (base: Date, days: number): Date => {
    const d = new Date(base.getTime());
    d.setUTCDate(d.getUTCDate() + Math.ceil(days) - 1);
    return d;
  };

  try {
    if (scoped) {
      // A scoped forecast (version/milestone or subtree) must project the
      // scope's OWN remaining effort against capacity. Reading a finish off
      // the whole-map scheduler buries the milestone behind the entire
      // backlog, so the date reflects the backlog's size, not the milestone.
      if (remainingEffort > 0) {
        const cap = scopedCapacityDays(remainingEffort, {
          workers,
          unitsPerDay,
          fudge: effectiveFudge,
          focusFactor,
        });
        plannedFinishDate = addModelDays(anchor, cap.plannedCalendarDays)
          .toISOString()
          .slice(0, 10);
        velocityAdjustedFinishDate = addModelDays(anchor, cap.velocityCalendarDays)
          .toISOString()
          .slice(0, 10);
        maxScopedEnd = remainingEffort; // non-zero → "has schedulable effort"
      }
    } else {
      // Whole map: the critical-path scheduler IS the right answer.
      // A predecessor in another map of the product is a fixed date from
      // its own map's schedule (Products 6/7) — the same as the Gantt.
      const { foreign } = await withForeignSchedule(await leaveDb.withMapLeave(data));
      const foreignBars = foreignBarsOnAxis(foreign, mapper, unitsPerDay);
      const scheduled = schedule(withoutParked(data.nodes), 0, constraints, foreignBars.size > 0 ? { foreignBars } : undefined, workers);
      const scopedIds = new Set(leaves.map((l) => l.id));
      maxScopedEnd = scheduled
        .filter((s) => scopedIds.has(s.nodeId))
        .reduce((m, s) => Math.max(m, s.computedEnd), 0);

      if (maxScopedEnd > 0) {
        const plannedCalDays = maxScopedEnd / unitsPerDay;
        plannedFinishDate = addModelDays(projectStart, plannedCalDays)
          .toISOString()
          .slice(0, 10);

        if (remainingEffort > 0) {
          const elapsedFromStart = Math.max(0, mapper.toOffset(anchor));
          const remainingSchedulerDays = Math.max(0, plannedCalDays - elapsedFromStart);
          // focusFactor stretches model days; on a working calendar those are
          // working days, so holidays and weekends are not discounted twice.
          const velDays = (remainingSchedulerDays * effectiveFudge) / focusFactor;
          velocityAdjustedFinishDate = addModelDays(anchor, velDays)
            .toISOString()
            .slice(0, 10);
        }
      }
    }
  } catch {
    /* scheduler errors (e.g. circular deps) — leave dates null */
  }

  // ── Measured rates: fold net effort rate into the velocity line, and
  // run the independent ticket model (open leaves ÷ net ticket rate).
  // Measurement beats knob: when the net rate is available it replaces
  // the fudge/focus projection, matching the MCP surface (#232).
  let velocityBasis: string = `fudge ${effectiveFudge.toFixed(2)}x, focus ${focusFactor.toFixed(2)}`;
  let netEffortPerDay: number | null = null;
  let netTicketsPerDay: number | null = null;
  let ticketModelFinishDate: string | null = null;
  let ratesWindowDays: number | null = null;
  // The scope's own history (#342/#343) — same rule as the MCP tool.
  let ownStats = ownCompletionStats(leaves, 56);
  let ticketRateBasis: string | null = null;
  let ticketRateSource: 'scope' | 'map' | null = null;
  try {
    const m = await measureMapVelocity(mapId, data, 56, log);
    ratesWindowDays = m.rates.windowDays ?? null;
    netEffortPerDay = m.rates.netEffortPerDay ?? null;
    ownStats = ownCompletionStats(leaves, ratesWindowDays ?? 56);
    const choice = chooseTicketRate({
      scoped,
      ownCompletions: ownStats.inWindow,
      firstOwnCompletion: ownStats.firstInWindow,
      windowDays: ratesWindowDays ?? 56,
      mapRatePerDay: m.rates.netTicketsPerDay ?? null,
      mapCompletions: m.velocity.completionEvents,
      reworkFraction: m.repoThroughput?.reworkFraction ?? 0,
    });
    netTicketsPerDay = choice.ratePerDay;
    ticketRateBasis = choice.basis;
    ticketRateSource = choice.source;
    if (netEffortPerDay != null && netEffortPerDay > 0 && remainingEffort > 0) {
      velocityAdjustedFinishDate = addCalendarDays(anchor, remainingEffort / netEffortPerDay)
        .toISOString()
        .slice(0, 10);
      velocityBasis = `net rate ${netEffortPerDay.toFixed(2)}/day — measured ${ratesWindowDays}d`;
    }
    if (netTicketsPerDay != null && netTicketsPerDay > 0 && remainingTickets > 0) {
      ticketModelFinishDate = addCalendarDays(anchor, remainingTickets / netTicketsPerDay)
        .toISOString()
        .slice(0, 10);
    }
  } catch (err) {
    log?.warn({ err }, 'velocity measurement failed — knob-based forecast only');
  }

  // ── Target date resolution ──
  let targetDate: string | null = null;
  let targetSource: string | null = null;
  if (versionId) {
    const v = await versionDb.getVersion(versionId);
    if (v?.targetDate) {
      targetDate = v.targetDate.slice(0, 10);
      targetSource = `version "${v.name}"`;
    }
  }
  if (!targetDate && leafDueDates.length > 0) {
    targetDate = leafDueDates.sort().slice(-1)[0].slice(0, 10);
    targetSource = 'max leaf dueDate';
  }

  // ── Slip ── (calendar days: "three days late" means on the wall calendar)
  const MS_PER_DAY = 86_400_000;
  const daysBetween = (a: string, b: string): number => {
    const da = new Date(a);
    const db2 = new Date(b);
    return Math.round((da.getTime() - db2.getTime()) / MS_PER_DAY);
  };
  const slipPlannedDays =
    targetDate && plannedFinishDate ? daysBetween(plannedFinishDate, targetDate) : null;
  const slipVelocityDays =
    targetDate && velocityAdjustedFinishDate
      ? daysBetween(velocityAdjustedFinishDate, targetDate)
      : null;
  const slipTicketDays =
    targetDate && ticketModelFinishDate
      ? daysBetween(ticketModelFinishDate, targetDate)
      : null;

  // Verdict on the velocity line — same helper the Releases table and the
  // MCP completion_forecast render, so all three surfaces agree.
  const confidence = assessForecastConfidence({
    velocityHorizonDays:
      remainingEffort > 0 && netEffortPerDay != null && netEffortPerDay > 0
        ? remainingEffort / netEffortPerDay
        : null,
    ticketHorizonDays:
      netTicketsPerDay != null && netTicketsPerDay > 0 && remainingTickets > 0
        ? remainingTickets / netTicketsPerDay
        : null,
    unestimatedOpenLeaves: remainingTicketsUnestimated,
    openLeaves: remainingTickets,
  });
  const evidence = assessForecastEvidence({
    scoped,
    stats: ownStats,
    windowDays: ratesWindowDays ?? 56,
    targetDate,
    openLeaves: remainingTickets,
  });
  const headline = forecastHeadline({
    evidence,
    plannedDate: plannedFinishDate,
    velocityDate: velocityAdjustedFinishDate,
    ticketDate: ticketModelFinishDate,
    crossCheck: confidence.level,
    fudgeFactor,
    openLeaves: remainingTickets,
    unestimatedOpenLeaves: remainingTicketsUnestimated,
  });
  // No slip verdict without the scope's own history (#343).
  const verdictsAllowed = evidence.state !== 'not_measurable';

  return {
    scopeLabel,
    evidence,
    headline,
    ticketRateBasis,
    ticketRateSource,
    leaves: leaves.length,
    noEstimateLeaves,
    totalEffort,
    remainingEffort,
    remainingTickets,
    remainingTicketsUnestimated,
    confidence: verdictsAllowed
      ? confidence
      : { ...confidence, level: 'unmeasured' as const, divergenceDays: null, note: evidence.note },
    effortUnit: data.map.effortUnit,
    fudgeFactor,
    focusFactor,
    calibrationLeafCount: calibration.sampleCount,
    calibrationNote: calibration.note,
    velocityBasis,
    netEffortPerDay,
    netTicketsPerDay,
    ratesWindowDays,
    ticketModelFinishDate,
    slipTicketDays: verdictsAllowed ? slipTicketDays : null,
    projectStartDate: projectStart.toISOString().slice(0, 10),
    plannedFinishDate,
    velocityAdjustedFinishDate,
    targetDate,
    targetSource,
    slipPlannedDays: verdictsAllowed ? slipPlannedDays : null,
    slipVelocityDays: verdictsAllowed ? slipVelocityDays : null,
  };
}
