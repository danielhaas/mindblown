/**
 * Pure formatting helpers — turn MapDetail into human-readable text.
 * Live here so tool handlers in this package can use them without
 * depending on packages/mcp.
 */

import type { MapDetail, NodeWithComputed } from './types.js';
import { dependencyTargetText, describeHolidayCalendar } from '@mindblown/core';
import type { MergeRiskPolicy } from '@mindblown/core';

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

/**
 * Render the orchestration claim state as a compact, parseable token.
 * Always emitted (even when null) so Kira's slot accounting can parse a
 * stable field rather than infer absence — see #153.
 */
export function formatClaim(session: string | null, at: string | null): string {
  if (session === null) return 'claim: -';
  return at ? `claim: ${session}@${at}` : `claim: ${session}`;
}

/**
 * Who asked for a node (#490) as a compact token — `github:octocat` for a
 * forge issue author, `user:<id>` for a MindBlown user. null when unknown,
 * so callers can skip it.
 */
export function formatReporter(reporter: NodeWithComputed['reportedBy']): string | null {
  if (!reporter) return null;
  return reporter.kind === 'forge' ? `${reporter.provider}:${reporter.login}` : `user:${reporter.userId}`;
}

/**
 * The approval stamp (#492) when it changes what the fleet does: `proposed`
 * / `rejected`, or `approved (pr-only)`. null for plain approved work and
 * for no stamp, so callers can skip it.
 */
export function formatApproval(approval: NodeWithComputed['approval']): string | null {
  if (!approval) return null;
  if (approval.state !== 'approved') return approval.state;
  return approval.merge === 'pr-only' ? 'approved (pr-only)' : null;
}

function buildNodeLookup(nodes: NodeWithComputed[]): Map<string, NodeWithComputed> {
  const map = new Map<string, NodeWithComputed>();
  for (const n of nodes) map.set(n.id, n);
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

  const parts: string[] = [];
  parts.push(healthIcon(node.healthSignal));
  parts.push(progressBar(node.computedProgress));

  if (isLeaf && (node.leadTime ?? 0) > 0) {
    // A wait on someone outside the team (#654), not effort.
    const who = node.waitingOn ? ` on ${node.waitingOn}` : '';
    parts.push(`waiting${who}: lead time ${node.leadTime}, ${node.requestedAt ? `requested ${node.requestedAt}` : 'not requested yet'}`);
  } else if (isLeaf) {
    parts.push(
      node.effortEstimate == null
        ? 'effort: —'
        : `effort: ${node.effortEstimate}${node.estimateSource === 'ai' ? ' (AI draft)' : ''}`,
    );
  } else if (node.computedEffort > 0) {
    parts.push(`effort: ${node.computedEffort}`);
  }
  // Parked branches (#655): out of the parent's effort, shown on their own.
  if (node.parked) parts.push('PARKED (later — no dates, not pulled by the fleet)');
  else if (node.parkedEffort) parts.push(`parked: ${node.parkedEffort}`);
  if (node.status) parts.push(`status: ${node.status}`);
  if (node.startedAt && node.computedProgress < 100) parts.push(`started: ${node.startedAt}`);
  if (node.expectedDoneAt && node.computedProgress < 100) {
    const overdue = Date.parse(node.expectedDoneAt) < Date.now() ? ' (overdue)' : '';
    parts.push(`eta: ${node.expectedDoneAt}${overdue}`);
  }
  if (node.priority) parts.push(node.priority);
  if (node.phaseId) parts.push(`phase: ${phaseNameById?.get(node.phaseId) ?? node.phaseId}`);
  if (node.dueDate) parts.push(`due: ${node.dueDate}`);
  if (node.externalLinks?.length > 0) {
    parts.push(node.externalLinks.map((l) => `[${l.externalId}]`).join(' '));
  }
  if (node.linkedPr) {
    parts.push(`PR #${node.linkedPr.number} ${node.linkedPr.draft && node.linkedPr.state === 'open' ? 'draft' : node.linkedPr.state}`);
  }
  if (node.attachments && node.attachments.length > 0) {
    // Title plus id, so read_attachment / remove_attachment can be called
    // straight from the tree without a list_attachments round trip.
    parts.push(`files: ${node.attachments.map((a) => `${a.title} (att ${a.id})`).join(', ')}`);
  }
  parts.push(formatClaim(node.claimedBySession, node.claimedAt));
  const reporter = formatReporter(node.reportedBy);
  if (reporter) parts.push(`reported: ${reporter}`);
  const approval = formatApproval(node.approval);
  if (approval) parts.push(`approval: ${approval}`);
  if (node.dependencies.length > 0) {
    const depLabels = node.dependencies.map((d) => {
      return `→ ${dependencyTargetText(d.targetNodeId, lookup.get(d.targetNodeId)?.text, foreign)} (${d.type})`;
    });
    parts.push(`deps: ${depLabels.join(', ')}`);
  }

  line += `  ${parts.join(' | ')}`;
  line += `  (id: ${node.id})`;

  const lines = [line];
  for (const childId of node.childrenIds) {
    lines.push(...renderTreeNode(childId, lookup, indent + 1, phaseNameById, foreign));
  }
  return lines;
}

export interface MapFilters {
  status?: string;
  priority?: string;
  healthSignal?: string;
  tag?: string;
}

export function filterMapData(data: MapDetail, filters: MapFilters): MapDetail {
  const lookup = buildNodeLookup(data.nodes);

  const matchingIds = new Set<string>();
  for (const node of data.nodes) {
    let matches = true;
    if (filters.status !== undefined && node.status !== filters.status) matches = false;
    if (filters.priority !== undefined && node.priority !== filters.priority) matches = false;
    if (filters.healthSignal !== undefined && node.healthSignal !== filters.healthSignal) matches = false;
    if (filters.tag !== undefined && !node.tags.includes(filters.tag)) matches = false;
    if (matches) matchingIds.add(node.id);
  }

  const includedIds = new Set<string>(matchingIds);
  for (const nodeId of matchingIds) {
    let current = lookup.get(nodeId);
    while (current?.parentId) {
      includedIds.add(current.parentId);
      current = lookup.get(current.parentId);
    }
  }

  const filteredNodes = data.nodes
    .filter((n) => includedIds.has(n.id))
    .map((n) => ({
      ...n,
      childrenIds: n.childrenIds.filter((cid) => includedIds.has(cid)),
    }));

  return { ...data, nodes: filteredNodes };
}

export function formatMapTree(data: MapDetail): string {
  const lookup = buildNodeLookup(data.nodes);
  const rootNode = lookup.get(data.map.rootNodeId);

  const lines: string[] = [];
  lines.push(`# ${data.map.name}`);
  if (data.map.archivedAt) {
    lines.push(
      `[ARCHIVED since ${data.map.archivedAt.slice(0, 10)}] This map is on hold: every agent or automated write is refused (409 MAP_ARCHIVED) until a person unarchives it (update_map archived:false, only when asked). Treat as read-only.`,
    );
  }
  if (data.map.description) lines.push(`${data.map.description}`);
  lines.push(`Effort unit: ${data.map.effortUnit ?? 'hours'}`);
  // Holiday calendar (#110) — only when set; otherwise every day counts.
  const calendarLine = describeHolidayCalendar(data.map);
  if (calendarLine) lines.push(calendarLine);
  // Who does the work (#664) — their personal leave moves the schedule.
  if (data.map.workers && data.map.workers.length > 0) {
    lines.push(`Workers (their leave applies, one per track): ${data.map.workers.join(', ')}`);
  }
  // Fleet (#477) — only when connected.
  if (data.map.fleetId) {
    const share = data.map.fleetShare != null && data.map.fleetShare !== 1 ? `, share ${data.map.fleetShare}` : '';
    lines.push(`Fleet: ${data.map.fleetName ?? 'unnamed'} (fleetId: ${data.map.fleetId}${share})`);
  }
  if (data.map.fleetCanEditCi) lines.push('Fleet may change CI workflows (fleetCanEditCi)');
  if (data.map.wikiEditsNeedApproval) lines.push('Wiki edits need approval first (wikiEditsNeedApproval)');
  if (data.map.aiSortWikiPages === false) lines.push('New wiki pages are not sorted by AI (aiSortWikiPages: false)');
  if (data.map.askWikiQuestions) lines.push('People are asked the open questions on wiki pages (askWikiQuestions)');
  if (data.map.holdSameFiles === false) lines.push('Tickets on the same files as work in flight are not held (holdSameFiles: false)');
  // Product (Products epic) — only when the map is in one.
  if (data.map.productId) lines.push(`Product: ${data.map.productName ?? 'unnamed'} (productId: ${data.map.productId})`);
  if (data.map.mergeRisk) lines.push(formatMergeRisk(data.map.mergeRisk));
  if (data.map.deployProbe) {
    lines.push(data.map.deployProbe === 'none' ? 'Deploy probe: none (not deployed)' : `Deploy probe: ${data.map.deployProbe}`);
  }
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

/** A map's merge-risk setting (#740) in one line; null = the defaults. */
export function formatMergeRisk(p: MergeRiskPolicy | null): string {
  if (!p) return 'Merge risk: defaults (high-risk PRs wait for a person)';
  const extra = [p.highPaths.length ? `high paths: ${p.highPaths.join(', ')}` : '', p.safePaths.length ? `safe paths: ${p.safePaths.join(', ')}` : '']
    .filter(Boolean)
    .join('; ');
  const waits = p.approvalAt === 'high' ? 'high-risk PRs wait' : p.approvalAt === 'low' ? 'low- and high-risk PRs wait' : 'every PR waits';
  const additive = p.additiveDbMayMerge ? '; additive database changes may merge by themselves' : '';
  return `Merge risk: ${waits} for a person${extra ? ` (${extra})` : ''}${additive}`;
}
