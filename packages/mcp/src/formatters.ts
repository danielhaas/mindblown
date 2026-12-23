/**
 * Formatting helpers that turn API data into human-readable markdown
 * that AI agents can easily parse.
 */

import type { MapDetail, NodeWithComputed, ScheduleResult, ReleaseTrendRow, ChangeEvent } from './api.js';
import * as api from './api.js';
import { makeDayMapper, describeHolidayCalendar, describeLeave, formatLeaveRange, dependencyTargetText } from '@mindblown/core';
import { formatApproval, formatReporter } from '@mindblown/tool-kit';

// ── Status icons ────────────────────────────────────────────────

function healthIcon(signal: string): string {
  switch (signal) {
    case 'on_track': return '[OK]';
    case 'at_risk': return '[AT RISK]';
    case 'behind': return '[BEHIND]';
    default: return `[${signal}]`;
  }
}

function progressBar(pct: number): string {
  const clamped = Math.max(0, Math.min(100, pct));
  const filled = Math.round(clamped / 10);
  const empty = 10 - filled;
  return `[${'#'.repeat(filled)}${'.'.repeat(empty)}] ${Math.round(clamped)}%`;
}

// ── Tree rendering ──────────────────────────────────────────────

function buildNodeLookup(nodes: NodeWithComputed[]): Map<string, NodeWithComputed> {
  const map = new Map<string, NodeWithComputed>();
  for (const n of nodes) {
    map.set(n.id, n);
  }
  return map;
}

function renderTreeNode(
  nodeId: string,
  lookup: Map<string, NodeWithComputed>,
  indent: number,
  phaseNameById?: Map<string, string>,
  foreign?: MapDetail['foreignPredecessors'],
): string[] {
  const node = lookup.get(nodeId);
  if (!node) return [];

  const prefix = '  '.repeat(indent);
  const isLeaf = node.childrenIds.length === 0;
  const bullet = isLeaf ? '-' : '+';

  let line = `${prefix}${bullet} ${node.text}`;

  // Add key info inline
  const parts: string[] = [];
  parts.push(healthIcon(node.healthSignal));
  parts.push(progressBar(node.computedProgress));

  if (node.computedEffort > 0) {
    parts.push(`effort: ${node.computedEffort}`);
  }
  if (node.status) {
    parts.push(`status: ${node.status}`);
  }
  if (node.priority) {
    parts.push(node.priority);
  }
  if (node.phaseId) {
    parts.push(`phase: ${phaseNameById?.get(node.phaseId) ?? node.phaseId}`);
  }
  if (node.dueDate) {
    parts.push(`due: ${node.dueDate}`);
  }
  if (node.externalLinks?.length > 0) {
    const linkLabels = node.externalLinks.map((l) => `[${l.externalId}]`);
    parts.push(linkLabels.join(' '));
  }
  const reporter = formatReporter(node.reportedBy);
  if (reporter) parts.push(`reported: ${reporter}`);
  const approval = formatApproval(node.approval);
  if (approval) parts.push(`approval: ${approval}`);
  if (node.dependencies.length > 0) {
    const depLabels = node.dependencies.map((d) => {
      const name = dependencyTargetText(d.targetNodeId, lookup.get(d.targetNodeId)?.text, foreign);
      return `→ ${name} (${d.type})`;
    });
    parts.push(`deps: ${depLabels.join(', ')}`);
  }

  line += `  ${parts.join(' | ')}`;
  line += `  (id: ${node.id})`;

  const lines = [line];

  // Recurse into children
  for (const childId of node.childrenIds) {
    lines.push(...renderTreeNode(childId, lookup, indent + 1, phaseNameById, foreign));
  }

  return lines;
}

// ── Filtering ──────────────────────────────────────────────────

export interface MapFilters {
  status?: string;
  priority?: string;
  healthSignal?: string;
  tag?: string;
}

/**
 * Filter a MapDetail to only include nodes matching the given criteria,
 * plus all ancestor nodes needed to maintain tree structure.
 * Returns a new MapDetail with filtered nodes and pruned childrenIds.
 */
export function filterMapData(data: MapDetail, filters: MapFilters): MapDetail {
  const lookup = buildNodeLookup(data.nodes);

  // Step 1: Find all nodes that match the filter criteria
  const matchingIds = new Set<string>();
  for (const node of data.nodes) {
    let matches = true;
    if (filters.status !== undefined && node.status !== filters.status) matches = false;
    if (filters.priority !== undefined && node.priority !== filters.priority) matches = false;
    if (filters.healthSignal !== undefined && node.healthSignal !== filters.healthSignal) matches = false;
    if (filters.tag !== undefined && !node.tags.includes(filters.tag)) matches = false;
    if (matches) matchingIds.add(node.id);
  }

  // Step 2: Add all ancestors of matching nodes to preserve tree structure
  const includedIds = new Set<string>(matchingIds);
  for (const nodeId of matchingIds) {
    let current = lookup.get(nodeId);
    while (current?.parentId) {
      includedIds.add(current.parentId);
      current = lookup.get(current.parentId);
    }
  }

  // Step 3: Build filtered nodes with pruned childrenIds
  const filteredNodes = data.nodes
    .filter((n) => includedIds.has(n.id))
    .map((n) => ({
      ...n,
      childrenIds: n.childrenIds.filter((cid) => includedIds.has(cid)),
    }));

  return { ...data, nodes: filteredNodes };
}

// ── Public formatters ───────────────────────────────────────────

export function formatMapTree(data: MapDetail): string {
  const lookup = buildNodeLookup(data.nodes);
  const rootNode = lookup.get(data.map.rootNodeId);

  const lines: string[] = [];
  lines.push(`# ${data.map.name}`);
  if (data.map.description) {
    lines.push(`${data.map.description}`);
  }
  lines.push(`Effort unit: ${data.map.effortUnit ?? 'hours'}`);
  // Holiday calendar (#110) — only when set; otherwise every day counts.
  const calendarLine = describeHolidayCalendar(data.map);
  if (calendarLine) lines.push(calendarLine);
  const orderedPhases = [...(data.map.phases ?? [])].sort((a, b) => a.position - b.position);
  if (orderedPhases.length > 0) {
    lines.push(
      `Phases (ordered): ${orderedPhases.map((p) => `${p.name} (id: ${p.id})`).join(' → ')}`,
    );
  }
  lines.push('');

  const phaseNameById = new Map(orderedPhases.map((p) => [p.id, p.name] as const));
  if (rootNode) {
    lines.push(...renderTreeNode(data.map.rootNodeId, lookup, 0, phaseNameById, data.foreignPredecessors));
  } else {
    lines.push('(empty map)');
  }

  return lines.join('\n');
}

export function formatHealthReport(data: MapDetail): string {
  const lines: string[] = [];
  lines.push(`# Health Report: ${data.map.name}\n`);

  const atRisk = data.nodes.filter((n) => n.healthSignal === 'at_risk');
  const behind = data.nodes.filter((n) => n.healthSignal === 'behind');
  const onTrack = data.nodes.filter((n) => n.healthSignal === 'on_track');

  lines.push(`**Summary:** ${onTrack.length} on track, ${atRisk.length} at risk, ${behind.length} behind\n`);

  if (behind.length > 0) {
    lines.push('## Behind');
    for (const n of behind) {
      lines.push(`- **${n.text}** (id: ${n.id})`);
      lines.push(`  Progress: ${Math.round(n.computedProgress)}% | Effort: ${n.computedEffort}`);
      const reasons: string[] = [];
      if (n.dueDate) {
        const now = new Date().toISOString().split('T')[0];
        if (n.dueDate < now) reasons.push(`overdue (was due ${n.dueDate})`);
      }
      if (n.dependencies.length > 0) {
        reasons.push(`depends on ${n.dependencies.length} node(s)`);
      }
      if (n.effortEstimate === null && n.childrenIds.length === 0) {
        reasons.push('unestimated leaf');
      }
      if (reasons.length > 0) {
        lines.push(`  Reasons: ${reasons.join(', ')}`);
      }
    }
    lines.push('');
  }

  if (atRisk.length > 0) {
    lines.push('## At Risk');
    for (const n of atRisk) {
      lines.push(`- **${n.text}** (id: ${n.id})`);
      lines.push(`  Progress: ${Math.round(n.computedProgress)}% | Effort: ${n.computedEffort}`);
      if (n.dueDate) {
        lines.push(`  Due: ${n.dueDate}`);
      }
    }
    lines.push('');
  }

  if (behind.length === 0 && atRisk.length === 0) {
    lines.push('All nodes are on track.');
  }

  return lines.join('\n');
}

export function formatScheduleReport(mapData: MapDetail, scheduleData: ScheduleResult): string {
  const lookup = buildNodeLookup(mapData.nodes);
  const lines: string[] = [];

  lines.push(`# Schedule: ${mapData.map.name}\n`);
  const workers = scheduleData.workerCount ?? 1;
  lines.push(`**Critical chain length:** ${scheduleData.criticalPath.totalDuration} ${mapData.map.effortUnit ?? 'hours'} (with ${workers} worker${workers === 1 ? '' : 's'})\n`);
  // How day offsets land on the calendar (#110).
  const wc = scheduleData.workingCalendar ?? null;
  const hasStart = typeof scheduleData.projectStartDate === 'string' && !Number.isNaN(Date.parse(scheduleData.projectStartDate));
  const mapper = hasStart ? makeDayMapper(scheduleData.projectStartDate, wc ? new Set(wc.holidays) : null) : null;
  const unitsPerDay = scheduleData.unitsPerDay || 1;
  const dates = (start: number, end: number): string =>
    mapper
      ? `${mapper.toDate(start / unitsPerDay, 'floor').toISOString().slice(0, 10)} → ${(end > start ? mapper.lastDay(end / unitsPerDay) : mapper.toDate(start / unitsPerDay, 'floor')).toISOString().slice(0, 10)}, `
      : '';
  if (hasStart) lines.push(
    wc
      ? `**Calendar:** working days from ${scheduleData.projectStartDate} — Mon–Fri${wc.jurisdiction ? `, ${wc.jurisdiction} public holidays` : ''}${wc.holidays.length > 0 ? ' and the map\'s own days off' : ''} skipped\n`
      : `**Calendar:** every day counts from ${scheduleData.projectStartDate} (no holiday calendar set)\n`,
  );

  // Personal leave (#664): the days off each track's person takes inside
  // the projected work — the dates above already work around them.
  const leave = scheduleData.leave ?? [];
  if (leave.length > 0) {
    const line = describeLeave(leave);
    if (line) lines.push(`**${line}** (dates below work around it)\n`);
    lines.push('## Leave per track');
    for (const p of leave) {
      const who = p.track !== null ? `Track ${p.track + 1} — ${p.name}` : `${p.name} (assigned nodes)`;
      const ranges = p.ranges
        .map((r) => `${formatLeaveRange(r)}${r.note ? ` (${r.note})` : ''}: ${r.workingDays} working day${r.workingDays === 1 ? '' : 's'}`)
        .join('; ');
      lines.push(`- ${who}: ${ranges} — days off: ${p.days.join(', ')}`);
    }
    lines.push('');
  }

  // Critical path — capacity-aware (#112): the chain that decides the
  // projected end under the map's worker count, dependencies AND waiting
  // for a free worker.
  const waitingIds = new Set(scheduleData.schedule.filter((s) => s.waiting).map((s) => s.nodeId));
  lines.push(`## Critical Path (capacity-aware, ${workers} worker${workers === 1 ? '' : 's'})`);
  if (scheduleData.criticalPath.path.length === 0) {
    lines.push('No critical path computed (no open tasks).');
  } else {
    for (const nodeId of scheduleData.criticalPath.path) {
      const node = lookup.get(nodeId);
      const name = node?.text ?? nodeId;
      const progress = node ? Math.round(node.computedProgress) : 0;
      // The id on every line: callers act on these nodes (tag, claim,
      // re-prioritise) and otherwise had to look each title up (#191).
      // A wait on someone outside the team is not work (#654).
      lines.push(
        waitingIds.has(nodeId)
          ? `  -> ${name} [${nodeId}] (waiting${node?.waitingOn ? ` on ${node.waitingOn}` : ''})`
          : `  -> ${name} [${nodeId}] (${progress}% complete)`,
      );
    }
  }
  lines.push('');

  // Scheduled nodes
  lines.push('## Scheduled Nodes');
  const sorted = [...scheduleData.schedule].sort((a, b) => a.computedStart - b.computedStart);
  const onPath = new Set(scheduleData.criticalPath.path);
  for (const s of sorted) {
    const node = lookup.get(s.nodeId);
    const name = node?.text ?? s.nodeId;
    // On the path = critical; otherwise the slack against the projected end
    // (done work carries none and gets no marker).
    const isCritical = onPath.has(s.nodeId);
    const slack = scheduleData.criticalPath.float[s.nodeId];
    const marker = isCritical ? ' **CRITICAL**' : slack !== undefined ? ` slack: ${slack}` : '';
    const kind = s.waiting ? ` waiting${node?.waitingOn ? ` on ${node.waitingOn}` : ''}${node?.requestedAt ? `, requested ${node.requestedAt}` : ', not requested yet'}` : '';
    lines.push(`- ${name} [${s.nodeId}]: day ${s.computedStart} - ${s.computedEnd} (${dates(s.computedStart, s.computedEnd)}${s.duration} duration)${kind}${marker}`);
  }

  // Parked branches (#655): kept in the map, left out of the schedule.
  // Only the top of each parked branch is listed.
  const parked = mapData.nodes.filter((n) => n.parked === true && !hasParkedAncestor(n, lookup));
  if (parked.length > 0) {
    lines.push('', '## Parked (later — not scheduled, not in the total)');
    for (const n of parked) lines.push(`- ${n.text} [${n.id}]${n.computedEffort > 0 ? ` — ${n.computedEffort} ${mapData.map.effortUnit ?? 'hours'}` : ''}`);
  }

  return lines.join('\n');
}

function hasParkedAncestor(node: NodeWithComputed, lookup: Map<string, NodeWithComputed>): boolean {
  const seen = new Set<string>();
  for (let id = node.parentId; id && !seen.has(id); ) {
    seen.add(id);
    const a = lookup.get(id);
    if (!a) return false;
    if (a.parked === true) return true;
    id = a.parentId;
  }
  return false;
}

export async function formatSprintOverview(mapData: MapDetail): Promise<string> {
  const lines: string[] = [];
  lines.push(`# Sprint Overview: ${mapData.map.name}\n`);

  // Group nodes by cycleId
  const cycleNodes = new Map<string, NodeWithComputed[]>();
  const unassigned: NodeWithComputed[] = [];

  for (const n of mapData.nodes) {
    if (n.cycleId) {
      const list = cycleNodes.get(n.cycleId) ?? [];
      list.push(n);
      cycleNodes.set(n.cycleId, list);
    } else if (n.childrenIds.length === 0) {
      unassigned.push(n);
    }
  }

  if (cycleNodes.size === 0) {
    lines.push('No nodes assigned to sprints.');
  } else {
    // Try to fetch cycle details for each
    for (const [cycleId, nodes] of cycleNodes.entries()) {
      let cycleName = cycleId;
      try {
        const cycleData = await api.getCycle(cycleId);
        cycleName = cycleData.cycle.name;
        lines.push(`## ${cycleName} [${cycleData.cycle.status}]`);
        lines.push(`Period: ${cycleData.cycle.startDate} to ${cycleData.cycle.endDate}`);
        lines.push(`Progress: ${Math.round(cycleData.progress * 100)}% | ${cycleData.completedNodes}/${cycleData.totalNodes} completed`);
      } catch {
        lines.push(`## Sprint ${cycleId}`);
      }

      for (const n of nodes) {
        const pct = Math.round(n.computedProgress);
        lines.push(`  - ${n.text} — ${pct}%${n.status ? ` [${n.status}]` : ''}`);
      }
      lines.push('');
    }
  }

  if (unassigned.length > 0) {
    lines.push(`## Unassigned Leaf Tasks (${unassigned.length})`);
    for (const n of unassigned.slice(0, 20)) {
      lines.push(`  - ${n.text} (id: ${n.id})`);
    }
    if (unassigned.length > 20) {
      lines.push(`  ... and ${unassigned.length - 20} more`);
    }
  }

  return lines.join('\n');
}

export function formatNodeDetail(node: NodeWithComputed, mapData: MapDetail): string {
  const lines: string[] = [];
  lines.push(`# Node: ${node.text}\n`);

  lines.push('## Properties');
  lines.push(`- **ID:** ${node.id}`);
  lines.push(`- **Map:** ${mapData.map.name} (${node.mapId})`);

  const parent = mapData.nodes.find((n) => n.id === node.parentId);
  lines.push(`- **Parent:** ${parent ? parent.text : 'none (root)'} (${node.parentId ?? 'root'})`);
  lines.push(`- **Children:** ${node.childrenIds.length}`);

  lines.push('');
  lines.push('## Task Properties');
  lines.push(`- **Status:** ${node.status ?? 'unset'}`);
  lines.push(`- **Priority:** ${node.priority ?? 'unset'}`);
  lines.push(
    `- **Phase:** ${
      node.phaseId
        ? (mapData.map.phases?.find((p) => p.id === node.phaseId)?.name ?? node.phaseId)
        : 'unset'
    }`,
  );
  lines.push(
    `- **Effort estimate:** ${node.effortEstimate ?? 'unestimated'}${
      node.effortEstimate != null && node.estimateSource === 'ai' ? ' (AI draft — set or accept it with update_node)' : ''
    }`,
  );
  lines.push(`- **Actual effort:** ${node.actualEffort ?? 'unrecorded'}`);
  lines.push(`- **Percent complete:** ${node.percentComplete ?? 'unset'}`);
  lines.push(`- **Start date:** ${node.startDate ?? 'unset'}`);
  lines.push(`- **Due date:** ${node.dueDate ?? 'unset'}`);
  lines.push(`- **Tags:** ${node.tags.length > 0 ? node.tags.join(', ') : 'none'}`);
  if ((node.scopes ?? []).length > 0) {
    lines.push(`- **Scopes:** ${(node.scopes ?? []).join(', ')}${node.scopesSource === 'ai' ? ' _(drafted by AI — edit them, or accept them with update_node scopesSource: null)_' : ''}`);
  }
  lines.push(`- **Assignees:** ${node.assigneeIds.length > 0 ? node.assigneeIds.join(', ') : 'none'}`);
  lines.push(`- **Sprint:** ${node.cycleId ?? 'unassigned'}`);
  lines.push(`- **Reported by:** ${formatReporter(node.reportedBy) ?? 'unknown'}`);
  lines.push(`- **Approval:** ${node.approval ? `${node.approval.state} (merge ${node.approval.merge})` : 'none'}`);

  lines.push('');
  lines.push('## Computed Values');
  lines.push(`- **Computed effort:** ${node.computedEffort}`);
  lines.push(`- **Computed progress:** ${Math.round(node.computedProgress)}%`);
  lines.push(`- **Health:** ${node.healthSignal}`);

  if (node.dependencies.length > 0) {
    lines.push('');
    lines.push('## Dependencies');
    for (const dep of node.dependencies) {
      const target = mapData.nodes.find((n) => n.id === dep.targetNodeId);
      lines.push(`- Depends on: ${dependencyTargetText(dep.targetNodeId, target?.text, mapData.foreignPredecessors)} (${dep.type}, lag: ${dep.lag})`);
    }
  }

  // Show who depends on this node
  const dependents = mapData.nodes.filter((n) =>
    n.dependencies.some((d) => d.targetNodeId === node.id),
  );
  if (dependents.length > 0) {
    lines.push('');
    lines.push('## Dependents (blocked by this node)');
    for (const d of dependents) {
      lines.push(`- ${d.text} (${d.id})`);
    }
  }

  if (node.externalLinks?.length > 0) {
    lines.push('');
    lines.push('## External Links');
    for (const link of node.externalLinks) {
      const sync = link.syncEnabled ? 'sync on' : 'sync off';
      lines.push(`- **${link.externalId}** (${link.provider}, ${sync}) — ${link.url}`);
    }
  }

  // Files and links a person hung on the node. This renderer is curated
  // field by field with no raw-JSON fallback, so a field not listed here
  // does not reach an agent at all — carrying it on the type is only half
  // the job, and the half that isn't visible from a green suite.
  if (node.attachments?.length > 0) {
    lines.push('');
    lines.push('## Attachments');
    for (const a of node.attachments) {
      lines.push(`- **${a.title}** (${a.kind}) — ${a.url}`);
    }
  }

  if (node.description) {
    lines.push('');
    lines.push('## Description');
    if (node.descriptionSource === 'ai') lines.push('_Brief drafted by AI — edit it, or accept it with update_node descriptionSource: null._', '');
    lines.push(node.description);
  }

  // My page 2/7: how what was built differs from the idea, for its giver.
  if (node.ideaOutcomeNote) {
    lines.push('');
    lines.push('## Idea outcome');
    if (node.ideaOutcomeNoteSource === 'ai') lines.push('_Drafted by AI — edit it, or approve it with update_node ideaOutcomeNoteSource: null._', '');
    lines.push(node.ideaOutcomeNote);
  }

  lines.push('');
  lines.push('## Metadata');
  lines.push(`- **Created:** ${node.createdAt}`);
  lines.push(`- **Updated:** ${node.updatedAt}`);

  return lines.join('\n');
}

/**
 * Order warnings (#331) appended to the create_version / update_version
 * tool text. One line per warning so an agent that re-dated a release
 * sees "V1.5 is dated before V1 but sorts after it" in the same result
 * that told it the write succeeded — never a silent forecast flip.
 */
export function formatVersionWarnings(warnings: string[] | undefined): string {
  if (!warnings || warnings.length === 0) return '';
  return (
    '\n' +
    warnings.map((w) => `⚠ Order warning: ${w}`).join('\n') +
    '\nThe forecast chains releases in target-date order, so this release order is what the forecast will use. ' +
    'Fix the target date (or sortOrder / name) if that is not what you meant.'
  );
}

// ── Triage pipeline broken (#320) ──────────────────────────────────

/**
 * One line for the digests when triage itself is failing — the same state
 * the Triage panel and the PM Cockpit show (core triagePipelineState) —
 * instead of N identical "uncertain" rows nobody reads. Null when healthy.
 */
export function triagePipelineLine(
  p: { broken: boolean; stale?: boolean; count: number; cause: string | null; since: string | null } | null,
): string | null {
  if (p?.broken) {
    return `🔴 **Triage pipeline broken since ${p.since?.slice(0, 10) ?? '?'}**: ${p.cause ?? 'unknown error'} — ${p.count} ticket(s) untriaged`;
  }
  if (p?.stale) {
    return `🟡 Triage recovered, but ${p.count} ticket(s) from the outage (since ${p.since?.slice(0, 10) ?? '?'}: ${p.cause ?? 'unknown error'}) still need a Re-classify`;
  }
  return null;
}

// ── status_digest: slippage without due dates (#321) ───────────────

interface SlippageNode {
  id: string;
  text: string;
  effortEstimate: number | null;
}

/**
 * The digest's "Slippage" section. A map whose items carry no dates can
 * never be "behind", so date health alone reported "all on track" while
 * scope grew and nothing shipped. These signals need no dates:
 *   - each open release's forecast movement since the window start
 *     (release snapshots — the Releases table's "+Nd slipped" trend);
 *   - items pulled into an active release (versionId changes);
 *   - estimates that grew; work reopened after done;
 *   - a red line when no estimated effort was completed.
 */
export function slippageLines<N extends SlippageNode>(input: {
  releaseRows: ReleaseTrendRow[];
  events: ChangeEvent[];
  nodes: N[];
  sinceDays: number;
  unit: string;
  completedEffort: number;
  completedCount: number;
  /** How many of the finished items carry an estimate. */
  completedWithEstimate: number;
  /** Open leaves right now — the red line needs open work to mean anything. */
  openLeaves: number;
  /** True when the change log hit its row cap: the event signals undercount. */
  eventsTruncated?: boolean;
  fmtNode: (n: N) => string;
  now?: Date;
}): string[] {
  const { events, nodes, sinceDays, unit, completedEffort, completedCount, completedWithEstimate, openLeaves, fmtNode, now = new Date() } = input;
  const rows = input.releaseRows.filter(
    (r) => (r.versionStatus === 'active' || r.versionStatus === 'planning') && r.remainingTickets > 0,
  );
  const activeIds = new Set(rows.filter((r) => r.versionStatus === 'active').map((r) => r.versionId));
  const nameById = new Map(rows.map((r) => [r.versionId, r.versionName]));
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const pulledIn = new Map<string, string>();
  // Net per item: the estimate before the window's first change vs after
  // its last (2→8→3 grew by 1, not 6). Events come newest first.
  const estimateSpan = new Map<string, { first: number; last: number }>();
  const reopened = new Set<string>();
  for (const e of [...events].reverse()) {
    if (e.eventType !== 'node.field_changed' || !e.nodeId) continue;
    if (e.fieldName === 'versionId' && typeof e.newValue === 'string' && activeIds.has(e.newValue) && e.oldValue !== e.newValue) {
      pulledIn.set(e.nodeId, nameById.get(e.newValue) ?? e.newValue);
    } else if (e.fieldName === 'effortEstimate') {
      const span = estimateSpan.get(e.nodeId);
      if (span) span.last = Number(e.newValue ?? 0);
      else estimateSpan.set(e.nodeId, { first: Number(e.oldValue ?? 0), last: Number(e.newValue ?? 0) });
    } else if (e.fieldName === 'percentComplete' && Number(e.oldValue ?? 0) >= 100 && Number(e.newValue ?? 0) < 100) {
      reopened.add(e.nodeId);
    }
  }
  const grewBy = new Map<string, number>();
  for (const [id, span] of estimateSpan) if (span.last > span.first) grewBy.set(id, span.last - span.first);
  const live = (ids: Iterable<string>) => [...ids].filter((id) => nodeById.has(id));

  const windowStart = new Date(now.getTime() - sinceDays * 86_400_000).toISOString().slice(0, 10);
  const lines: string[] = [`## Slippage since ${windowStart}`];
  const out: string[] = [];
  for (const r of rows) {
    const name = `**${r.versionName}**`;
    if (r.evidence?.state === 'not_measurable') {
      out.push(`- ${name}: not started yet — no forecast verdict (${r.remainingTickets} open)`);
      continue;
    }
    const projected = r.velocityAdjustedFinishDate ?? r.plannedFinishDate;
    // One model end to end: the velocity line when it has a delta, else planned.
    const useVelocity = r.trend?.velocityFinishDeltaDays != null;
    const d = useVelocity ? r.trend!.velocityFinishDeltaDays : (r.trend?.plannedFinishDeltaDays ?? null);
    const was = useVelocity ? r.trend?.fromVelocityFinishDate : r.trend?.fromPlannedFinishDate;
    const projectedNow = useVelocity ? r.velocityAdjustedFinishDate : r.plannedFinishDate;
    const target = r.targetDate ? `, target ${r.targetDate.slice(0, 10)}` : '';
    if (d == null) {
      out.push(`- ${name}: forecast ${projected ?? '—'}${target} — no forecast snapshot from ${sinceDays}d ago to compare`);
    } else if (d > 0) {
      out.push(`- 🔴 ${name}: forecast ${projectedNow} slipped **+${d}d** since ${r.trend!.fromDate} (was ${was ?? '—'})${target}`);
    } else if (d < 0) {
      out.push(`- 🟢 ${name}: forecast ${projectedNow} pulled in ${-d}d since ${r.trend!.fromDate}${target}`);
    } else {
      out.push(`- ${name}: forecast ${projectedNow} unchanged since ${r.trend!.fromDate}${target}`);
    }
  }
  const pulled = live(pulledIn.keys());
  if (pulled.length > 0) {
    const effort = pulled.reduce((s, id) => s + (nodeById.get(id)?.effortEstimate ?? 0), 0);
    out.push(`- Pulled into an active release: ${pulled.length} item(s), +${effort.toFixed(2)} ${unit}`);
    for (const id of pulled.slice(0, 8)) out.push(`  - ${fmtNode(nodeById.get(id)!)} → ${pulledIn.get(id)}`);
  }
  const grew = live(grewBy.keys()).sort((x, y) => grewBy.get(y)! - grewBy.get(x)!);
  if (grew.length > 0) {
    const total = grew.reduce((s, id) => s + grewBy.get(id)!, 0);
    out.push(`- Estimates grew: ${grew.length} item(s), +${total.toFixed(2)} ${unit}`);
    for (const id of grew.slice(0, 8)) out.push(`  - ${fmtNode(nodeById.get(id)!)} +${grewBy.get(id)!.toFixed(2)} ${unit}`);
  }
  const reopenedLive = live(reopened);
  if (reopenedLive.length > 0) {
    out.push(`- Reopened after done: ${reopenedLive.length} item(s)`);
    for (const id of reopenedLive.slice(0, 8)) out.push(`  - ${fmtNode(nodeById.get(id)!)}`);
  }
  // A red signal, not a footnote: open work, and nothing estimated finished.
  if (openLeaves > 0 && completedEffort <= 0) {
    if (completedCount === 0) {
      out.push(`- 🔴 **Nothing completed in ${sinceDays} days**`);
    } else if (completedWithEstimate === 0) {
      out.push(`- 🔴 **0 ${unit} of estimated effort completed in ${sinceDays} days** — the ${completedCount} item(s) finished carry no estimate, so the forecasts saw no progress`);
    } else {
      out.push(`- 🔴 **No net effort completed in ${sinceDays} days** — reopened work outweighs what was finished`);
    }
  }
  if (input.eventsTruncated) {
    out.push('- _The change log for this window hit its row cap — the counts above may be low; use a shorter window._');
  }
  lines.push(...(out.length > 0 ? out : ['_No release forecast moved, nothing was pulled into an active release, no estimate grew._']));
  return lines;
}
