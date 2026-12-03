/**
 * Live blocks of the Showcase tab (Showcase 3/12): "where it stands",
 * computed from the map when the reader opens a chapter — never written
 * text that goes stale. The status strip above every chapter and the
 * `:::live <kind>` markers in a chapter body (core `splitLiveMarkers`).
 *
 * Pure, over what the client already holds: the store's nodes and their
 * rollups (`computed`, core computeTree — the numbers get_map prints),
 * the versions, and the map's fleet journal (the rows fleet_journal
 * prints). Nothing is computed here that one of those already has:
 *   - progress of the root is its rollup; of the active version, the same
 *     effort-weighted rollup over the version's leaves (a version is a tag,
 *     not a node, so it has no rollup of its own);
 *   - delivered and recently shipped are the journal's delivered list;
 *   - open / parked / claimed read the leaves with the shared leaf-done rule.
 */
import type { ComputedNodeValues, FleetJournal, JournalDelivered, Node, Version } from '@mindblown/core';
import {
  compareVersions,
  effectiveVersionId,
  isLeadTimeNode,
  LIVE_RECENTLY_SHIPPED_DEFAULT,
  LIVE_RECENTLY_SHIPPED_MAX,
  parkedNodeIds,
  parseSession,
  PROPOSAL_TAG,
  PROPOSALS_PARENT,
} from '@mindblown/core';
import { isLeafDone, statusCategory, type StatusWorkflowStep } from './viewScope.js';

/** How far back the journal is read for the strip (7 days) and recently shipped. */
export const LIVE_JOURNAL_DAYS = 30;
export const LIVE_DELIVERED_DAYS = 7;
const DAY = 86_400_000;

export interface LiveInput {
  nodes: Record<string, Node>;
  computed: Map<string, ComputedNodeValues>;
  rootNodeId: string;
  /** The GitHub/Gitea issue inbox under the root — a bucket, not a functional area. */
  inboxNodeId: string | null;
  statusWorkflow: StatusWorkflowStep[];
  versions: Version[];
  /** The map's journal over the last LIVE_JOURNAL_DAYS; null while loading or when it could not be read. */
  journal: FleetJournal | null;
  now: Date;
}

/** Leaves of the plan: no children, not the root. */
function leaves(nodes: Record<string, Node>): Node[] {
  return Object.values(nodes).filter((n) => n.parentId !== null && n.childrenIds.length === 0);
}

/**
 * Parked branches: flagged parked, or titled "… (parked)" — a branch that
 * says it is parked counts as parked, so the strip's "parked" and the
 * open-work list never contradict its title.
 */
function parkedIds(nodes: Record<string, Node>): Set<string> {
  return parkedNodeIds(Object.values(nodes).map((n) => ({ id: n.id, parentId: n.parentId, parked: n.parked === true || PARKED_TITLE.test(n.text) })));
}
const PARKED_TITLE = /\(parked\)/i;

function isDone(n: Node, input: LiveInput): boolean {
  return isLeafDone(n, statusCategory(n, input.statusWorkflow));
}

/** The version the work is on now: the first active one in roadmap order, else none. */
export function activeVersion(versions: Version[]): Version | null {
  return versions.filter((v) => v.status === 'active').sort(compareVersions)[0] ?? null;
}

/**
 * Effort-weighted % complete of a set of leaves — core computeProgress's
 * rule (an unestimated leaf weighs 1, a lead-time wait 0, parked work is
 * left out), applied to the leaves of a version.
 */
function weightedProgress(list: Node[]): number {
  let weight = 0;
  let sum = 0;
  for (const n of list) {
    const w = isLeadTimeNode(n) ? 0 : (n.effortEstimate ?? 1);
    weight += w;
    sum += w * (n.percentComplete ?? 0);
  }
  return weight === 0 ? 0 : Math.max(0, Math.min(100, sum / weight));
}

export interface LiveStatus {
  /** What the progress is of: the active version, or the whole map. */
  scope: { kind: 'version'; name: string } | { kind: 'map' };
  /** 0–100, unrounded. */
  progress: number;
  /** Open leaves outside parked branches (whole map). */
  open: number;
  /** Open leaves in parked ("later") branches — the roadmap. */
  parked: number;
  /** Delivered in the last LIVE_DELIVERED_DAYS; null without the journal. */
  delivered: number | null;
}

export function liveStatus(input: LiveInput): LiveStatus {
  const parked = parkedIds(input.nodes);
  const all = leaves(input.nodes);
  const openLeaves = all.filter((n) => !isDone(n, input));
  const version = activeVersion(input.versions);
  let scope: LiveStatus['scope'] = { kind: 'map' };
  let progress = input.computed.get(input.rootNodeId)?.computedProgress ?? 0;
  if (version) {
    const byId = new Map(Object.entries(input.nodes));
    const inVersion = all.filter((n) => !parked.has(n.id) && effectiveVersionId(n.id, byId) === version.id);
    scope = { kind: 'version', name: version.name };
    progress = weightedProgress(inVersion);
  }
  return {
    scope,
    progress,
    open: openLeaves.filter((n) => !parked.has(n.id)).length,
    parked: openLeaves.filter((n) => parked.has(n.id)).length,
    delivered: input.journal ? deliveredSince(input.journal, input.now.getTime() - LIVE_DELIVERED_DAYS * DAY).length : null,
  };
}

function deliveredSince(journal: FleetJournal, since: number): JournalDelivered[] {
  return journal.delivered.filter((d) => Date.parse(d.completedAt) >= since);
}

export interface LiveArea {
  nodeId: string;
  text: string;
  open: number;
  /** The branch's rollup, 0–100. */
  progress: number;
  /** The issue inbox: listed last. */
  inbox: boolean;
  /** Not a product area: the issue inbox, the Proposals bucket. Only under "see all". */
  housekeeping: boolean;
  /** The branch's priority (P0 first), null when none was set. */
  priority: Node['priority'];
}

/**
 * Open leaves per top-level branch, in the map's order. Functional areas
 * only: parked branches are left out (the strip counts them), the issue
 * inbox goes last.
 */
export function openByArea(input: LiveInput): LiveArea[] {
  const root = input.nodes[input.rootNodeId];
  if (!root) return [];
  const parked = parkedIds(input.nodes);
  const openUnder = new Map<string, number>();
  for (const leaf of leaves(input.nodes)) {
    if (parked.has(leaf.id) || isDone(leaf, input)) continue;
    const top = topLevelOf(leaf, input);
    if (top) openUnder.set(top, (openUnder.get(top) ?? 0) + 1);
  }
  const areas: LiveArea[] = [];
  for (const id of root.childrenIds) {
    const n = input.nodes[id];
    if (!n || parked.has(id)) continue;
    areas.push({
      nodeId: id,
      text: n.text,
      open: openUnder.get(id) ?? 0,
      progress: input.computed.get(id)?.computedProgress ?? 0,
      inbox: id === input.inboxNodeId,
      housekeeping: id === input.inboxNodeId || (n.text === PROPOSALS_PARENT && n.tags.includes(PROPOSAL_TAG)),
      priority: n.priority ?? null,
    });
  }
  return [...areas.filter((a) => !a.inbox), ...areas.filter((a) => a.inbox)];
}

/** How many areas the tour's open-work list shows before "see all". */
export const TOP_OPEN_AREAS = 5;

const PRIORITY_ORDER: Record<string, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };

/**
 * What matters now: the product areas with open work, highest priority
 * first (P0 … P3, then none), in the map's order within a priority — at
 * most `limit`. Housekeeping (the inbox, Proposals) is left out.
 */
export function topOpenAreas(areas: LiveArea[], limit = TOP_OPEN_AREAS): LiveArea[] {
  const rank = (a: LiveArea) => (a.priority ? PRIORITY_ORDER[a.priority] ?? 4 : 4);
  return areas
    .map((a, i) => ({ a, i }))
    .filter(({ a }) => !a.housekeeping && a.open > 0)
    .sort((x, y) => rank(x.a) - rank(y.a) || x.i - y.i)
    .slice(0, limit)
    .map(({ a }) => a);
}

/** The child of the root a node sits under (itself when it is one). Cycle-guarded. */
function topLevelOf(node: Node, input: LiveInput): string | null {
  const seen = new Set<string>();
  let cur: Node | undefined = node;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (cur.parentId === input.rootNodeId) return cur.id;
    cur = cur.parentId ? input.nodes[cur.parentId] : undefined;
  }
  return null;
}

/** The newest deliveries first, at most `count` (default 5, capped at 20); null without the journal. */
export function recentlyShipped(input: LiveInput, count: number | null): JournalDelivered[] | null {
  if (!input.journal) return null;
  const n = Math.min(LIVE_RECENTLY_SHIPPED_MAX, Math.max(1, count ?? LIVE_RECENTLY_SHIPPED_DEFAULT));
  return [...input.journal.delivered].sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt)).slice(0, n);
}

export interface LiveClaim {
  nodeId: string;
  text: string;
  /** `host · worker-N` for a fleet session, else the raw session. */
  who: string;
  /** The fleet that holds the claim, when the journal recorded it. */
  fleet: string | null;
  claimedAt: string | null;
}

/** The open tickets claimed right now, longest-held first. */
export function inProgress(input: LiveInput): LiveClaim[] {
  const fleetOf = new Map<string, string>();
  for (const c of input.journal?.claims ?? []) if (c.fleet) fleetOf.set(c.nodeId, c.fleet); // ascending: the last claim wins
  return Object.values(input.nodes)
    .filter((n) => n.claimedBySession && !(n.childrenIds.length === 0 && isDone(n, input)))
    .map((n) => {
      const session = n.claimedBySession as string;
      const p = parseSession(session);
      return {
        nodeId: n.id,
        text: n.text,
        who: p.host && p.worker ? `${p.host} · ${p.worker}` : session,
        fleet: fleetOf.get(n.id) ?? null,
        claimedAt: n.claimedAt ?? null,
      };
    })
    .sort((a, b) => (a.claimedAt ?? '').localeCompare(b.claimedAt ?? ''));
}
