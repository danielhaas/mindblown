import type {
  Node,
  NodeId,
  NodeMap,
  ScheduledNode,
  CriticalPathResult,
  EffortUnit,
} from './types.js';
import { isLeadTimeNode } from './types.js';
import { hoursToBusinessDays } from './calendar.js';

/**
 * Check whether adding a dependency from `fromNodeId` -> `toNodeId` would
 * create a cycle in the dependency graph.
 *
 * "fromNodeId depends on toNodeId" means we add an edge from fromNodeId to toNodeId.
 * A cycle exists if toNodeId can already reach fromNodeId via existing dependency edges.
 *
 * Dependency edges go: a node's `dependencies` array lists what it depends ON (upstream).
 * So if node B has dependency { targetNodeId: A }, B depends on A (A -> B in schedule order).
 * For cycle detection when adding "fromNodeId depends on toNodeId":
 *   We check if fromNodeId is reachable from toNodeId by following existing dependency targets.
 */
export function hasCycle(
  fromNodeId: NodeId,
  toNodeId: NodeId,
  nodeMap: NodeMap,
): boolean {
  // Would adding "fromNodeId depends on toNodeId" create a cycle?
  // Check if toNodeId can reach fromNodeId via existing dependency edges.
  const visited = new Set<NodeId>();
  const stack: NodeId[] = [toNodeId];

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === fromNodeId) return true; // cycle detected
    if (visited.has(current)) continue;
    visited.add(current);

    const node = nodeMap.get(current);
    if (!node) continue;
    for (const dep of node.dependencies) {
      stack.push(dep.targetNodeId);
    }
  }

  return false;
}

/**
 * Topological sort of nodes by dependency edges (Kahn's algorithm).
 *
 * Returns nodes in dependency order: a node appears after all of its dependencies.
 * Throws if a cycle is detected (should not happen if hasCycle is used correctly).
 */
export function topologicalSort(nodes: Node[]): Node[] {
  const nodeMap = new Map<NodeId, Node>();
  for (const node of nodes) {
    nodeMap.set(node.id, node);
  }

  // Build in-degree map: how many nodes depend on each node?
  // Actually, we need: for each node, how many of its dependencies exist in the set.
  // In-degree = number of dependencies a node has (that are in the set).
  const inDegree = new Map<NodeId, number>();
  // Reverse adjacency: for each target, which nodes depend on it?
  const dependents = new Map<NodeId, NodeId[]>();

  for (const node of nodes) {
    if (!inDegree.has(node.id)) inDegree.set(node.id, 0);
    if (!dependents.has(node.id)) dependents.set(node.id, []);

    for (const dep of node.dependencies) {
      if (!nodeMap.has(dep.targetNodeId)) continue; // skip external deps
      inDegree.set(node.id, (inDegree.get(node.id) ?? 0) + 1);
      if (!dependents.has(dep.targetNodeId)) dependents.set(dep.targetNodeId, []);
      dependents.get(dep.targetNodeId)!.push(node.id);
    }
  }

  // Start with nodes that have no dependencies (in-degree 0)
  const queue: NodeId[] = [];
  for (const [nodeId, degree] of inDegree) {
    if (degree === 0) queue.push(nodeId);
  }

  const sorted: Node[] = [];

  while (queue.length > 0) {
    const currentId = queue.shift()!;
    const currentNode = nodeMap.get(currentId)!;
    sorted.push(currentNode);

    for (const dependentId of dependents.get(currentId) ?? []) {
      const newDegree = (inDegree.get(dependentId) ?? 1) - 1;
      inDegree.set(dependentId, newDegree);
      if (newDegree === 0) {
        queue.push(dependentId);
      }
    }
  }

  if (sorted.length !== nodes.length) {
    throw new Error('Cycle detected in dependency graph — topological sort failed');
  }

  return sorted;
}

/**
 * Collect all leaf descendant IDs for a node (recursive).
 */
function getLeafDescendants(nodeId: NodeId, nodeMap: Map<NodeId, Node>): NodeId[] {
  const node = nodeMap.get(nodeId);
  if (!node) return [];
  if (node.childrenIds.length === 0) return [nodeId];

  const leaves: NodeId[] = [];
  for (const childId of node.childrenIds) {
    leaves.push(...getLeafDescendants(childId, nodeMap));
  }
  return leaves;
}

/**
 * Propagate parent-node dependencies down to leaf nodes.
 *
 * When a dependency involves a parent node, we expand it so that:
 * - FS (A→B): All leaves in B depend on all leaves in A finishing
 * - SS (A→B): All leaves in B depend on the earliest leaf in A starting
 * - FF (A→B): All leaves in B's finish constrained by A's leaves finishing
 * - SF (A→B): All leaves in B's finish constrained by A's leaves starting
 *
 * Returns a new node array with synthetic dependencies added to leaf nodes.
 * The original nodes are not mutated.
 */
function expandParentDependencies(nodes: Node[]): Node[] {
  const nodeMap = new Map<NodeId, Node>();
  for (const n of nodes) nodeMap.set(n.id, n);

  // Cache leaf descendants per node
  const leafCache = new Map<NodeId, NodeId[]>();
  function leafsOf(id: NodeId): NodeId[] {
    if (!leafCache.has(id)) {
      leafCache.set(id, getLeafDescendants(id, nodeMap));
    }
    return leafCache.get(id)!;
  }

  // Collect synthetic deps to add: Map<leafNodeId, extra deps[]>
  const extraDeps = new Map<NodeId, Node['dependencies']>();

  for (const node of nodes) {
    for (const dep of node.dependencies) {
      const sourceIsParent = node.childrenIds.length > 0;
      const targetNode = nodeMap.get(dep.targetNodeId);
      const targetIsParent = targetNode ? targetNode.childrenIds.length > 0 : false;

      if (!sourceIsParent && !targetIsParent) continue; // both leaves, nothing to expand

      const sourceLeaves = leafsOf(node.id);
      // A target outside this node list (another map's node, Products 6/7)
      // stands for itself: the scheduler reads its bar from foreignBars.
      const targetLeaves = nodeMap.has(dep.targetNodeId) ? leafsOf(dep.targetNodeId) : [dep.targetNodeId];

      if (sourceLeaves.length === 0 || targetLeaves.length === 0) continue;

      // For FS: each source leaf depends on every target leaf
      // (source can't start until target finishes)
      for (const srcLeaf of sourceLeaves) {
        if (!extraDeps.has(srcLeaf)) extraDeps.set(srcLeaf, []);
        for (const tgtLeaf of targetLeaves) {
          if (srcLeaf === tgtLeaf) continue;
          extraDeps.get(srcLeaf)!.push({
            targetNodeId: tgtLeaf,
            type: dep.type,
            lag: dep.lag,
          });
        }
      }
    }
  }

  if (extraDeps.size === 0) return nodes; // no parent deps, skip cloning

  // Clone nodes that need extra deps
  return nodes.map((n) => {
    const extra = extraDeps.get(n.id);
    if (!extra) return n;

    // Deduplicate: avoid adding deps that already exist
    const existingKeys = new Set(n.dependencies.map(d => `${d.targetNodeId}:${d.type}`));
    const newDeps = extra.filter(d => !existingKeys.has(`${d.targetNodeId}:${d.type}`));
    if (newDeps.length === 0) return n;

    return {
      ...n,
      dependencies: [...n.dependencies, ...newDeps],
    };
  });
}

/**
 * Per-node constraints that pin a node's schedule in place.
 *
 * - `minStart`: forces computedStart >= this value (e.g. user-set startDate)
 * - `maxEnd`: the deadline (user-set dueDate). It does NOT move or stretch
 *   the bar — the bar is the work (#113). A node whose projected end lands
 *   after it gets `dueOverrun` (how far past, in scheduler units) so the
 *   miss is visible instead of absorbed. (Until #113 a later due date
 *   stretched the bar to end on it, which also pushed planned finishes out
 *   to the deadline.)
 *
 * Values are in the same unit as the rest of the scheduler (days/hours/points
 * relative to projectStartDay). The caller converts calendar dates.
 */
export interface ScheduleConstraint {
  minStart?: number;
  maxEnd?: number;
  /** A lead-time leaf's `requestedAt` (#654): the wait's clock runs from
   *  here instead of from the leaf's earliest possible start. */
  requestedAt?: number;
}

/**
 * Optional context for the scheduler.
 *
 * - `effortUnit` / `hoursPerDay`: when the map stores effort in hours,
 *   leaf durations are converted to business days via
 *   `ceil(effortEstimate / hoursPerDay)` before scheduling. Ignored when
 *   `effortUnit` is `'days'` or `'points'`.
 */
export interface ScheduleContext {
  effortUnit?: EffortUnit;
  hoursPerDay?: number;
  /**
   * Predecessors in another map (Products 6/7): their bar from their own
   * map's schedule, in THIS schedule's units. A dependency on one is a
   * fixed constraint (type and lag as usual); one not listed is ignored.
   */
  foreignBars?: Map<NodeId, ForeignBar>;
}

/** A node of another map as a fixed bar on this schedule's axis. */
export interface ForeignBar {
  computedStart: number;
  computedEnd: number;
}

/** Days off as sorted, non-overlapping [start, end) intervals in scheduler units. */
export type DaysOff = Array<[number, number]>;

/**
 * Whose days off the work follows (#664). Absent = everyone works every
 * (working) day — the schedule before personal leave.
 *
 * - `tracks[t]`: the days off of worker track t's person (the map's
 *   `workers[t]`). A track without an entry works every day.
 * - `nodes`: a leaf's own days off instead of its track's — its assignee's,
 *   or `[]` for fleet-built work, which ignores leave.
 * - `pinnedTrack`: a leaf whose assignee is a map worker goes on that
 *   worker's track.
 */
export interface ScheduleCalendars {
  tracks?: DaysOff[];
  nodes?: Map<NodeId, DaysOff>;
  pinnedTrack?: Map<NodeId, number>;
}

// Priority enum ordering. Lower number = higher priority.
// P0 = 0 (highest), P1 = 1, P2 = 2, P3 = 3, null = 4 (lowest).
const PRIORITY_ENUM_ORDER: Record<string, number> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
};

function priorityEnumNum(p: Node['priority']): number {
  if (!p) return 4;
  return PRIORITY_ENUM_ORDER[p] ?? 4;
}

/**
 * Sort a list of nodes (typically siblings under a single parent) by
 * priorityRank ASC NULLS LAST → priority enum (P0 < P1 < P2 < P3) → createdAt ASC.
 *
 * Used by the orchestration substrate (`ready_nodes`) to order what to
 * dispatch next; not used by the scheduler itself, which uses effective
 * priority via inheritance instead.
 */
export function resolvedSiblingOrder(children: Node[]): Node[] {
  return [...children].sort((a, b) => {
    const ra = a.priorityRank;
    const rb = b.priorityRank;
    if (ra !== null && rb !== null) {
      if (ra !== rb) return ra - rb;
    } else if (ra !== null) {
      return -1;
    } else if (rb !== null) {
      return 1;
    }
    const pa = priorityEnumNum(a.priority);
    const pb = priorityEnumNum(b.priority);
    if (pa !== pb) return pa - pb;
    return a.createdAt.localeCompare(b.createdAt);
  });
}

/**
 * Depth-first (pre-order) position of every node in the tree (#646): a
 * node's children follow its `childrenIds` order. Nodes whose parent is not
 * in the set are roots; roots, and children missing from their parent's
 * `childrenIds`, are ordered by `createdAt` (so a flat set keeps the old
 * creation-time order).
 */
function treeOrderIndex(nodes: Node[]): Map<NodeId, number> {
  const byId = new Map<NodeId, Node>(nodes.map((n) => [n.id, n]));
  const byAge = [...nodes].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const unlisted = new Map<NodeId, Node[]>();
  const roots: Node[] = [];
  for (const n of byAge) {
    const parent = n.parentId !== null ? byId.get(n.parentId) : undefined;
    if (!parent) roots.push(n);
    else if (!parent.childrenIds.includes(n.id)) {
      if (!unlisted.has(parent.id)) unlisted.set(parent.id, []);
      unlisted.get(parent.id)!.push(n);
    }
  }
  const index = new Map<NodeId, number>();
  const visit = (n: Node): void => {
    if (index.has(n.id)) return;
    index.set(n.id, index.size);
    for (const childId of n.childrenIds) {
      const child = byId.get(childId);
      if (child && child.parentId === n.id) visit(child);
    }
    for (const child of unlisted.get(n.id) ?? []) visit(child);
  };
  for (const r of roots) visit(r);
  // Anything unreachable (a parent cycle in bad data) goes last.
  for (const n of byAge) visit(n);
  return index;
}

/**
 * Kahn's algorithm with a priority queue: every node comes after all of its
 * in-set dependencies, and whenever several nodes are ready the one `compare`
 * ranks first goes next (ties: input order). `dependents` maps a target id to
 * the ids that depend on it, one entry per dependency edge.
 */
function priorityTopologicalOrder(
  nodes: Node[],
  dependents: Map<NodeId, NodeId[]>,
  compare: (a: Node, b: Node) => number,
): Node[] {
  const byId = new Map<NodeId, Node>();
  const index = new Map<NodeId, number>();
  nodes.forEach((n, i) => {
    byId.set(n.id, n);
    index.set(n.id, i);
  });
  const inDegree = new Map<NodeId, number>();
  for (const n of nodes) {
    inDegree.set(n.id, n.dependencies.filter((d) => byId.has(d.targetNodeId)).length);
  }

  const before = (a: Node, b: Node): boolean => {
    const c = compare(a, b);
    return c !== 0 ? c < 0 : index.get(a.id)! < index.get(b.id)!;
  };
  // Binary min-heap of ready nodes.
  const heap: Node[] = [];
  const push = (n: Node): void => {
    heap.push(n);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!before(heap[i], heap[p])) break;
      [heap[i], heap[p]] = [heap[p], heap[i]];
      i = p;
    }
  };
  const pop = (): Node => {
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && before(heap[l], heap[m])) m = l;
        if (r < heap.length && before(heap[r], heap[m])) m = r;
        if (m === i) break;
        [heap[i], heap[m]] = [heap[m], heap[i]];
        i = m;
      }
    }
    return top;
  };

  for (const n of nodes) if (inDegree.get(n.id) === 0) push(n);
  const out: Node[] = [];
  while (heap.length > 0) {
    const n = pop();
    out.push(n);
    for (const depId of dependents.get(n.id) ?? []) {
      const d = inDegree.get(depId)! - 1;
      inDegree.set(depId, d);
      if (d === 0) push(byId.get(depId)!);
    }
  }
  if (out.length !== nodes.length) {
    throw new Error('Cycle detected in dependency graph — topological sort failed');
  }
  return out;
}

/** The first moment at or after `t` that is not a day off. */
function skipDaysOff(t: number, off: DaysOff): number {
  for (const [s, e] of off) {
    if (s > t) break;
    if (e > t) t = e;
  }
  return t;
}

/**
 * Where work of `duration` starting at `start` ends when it pauses on the
 * days off (#664): effort only moves forward on days the person works.
 * Exported for tests.
 */
export function endOverDaysOff(start: number, duration: number, off: DaysOff): number {
  let end = start + duration;
  for (const [s, e] of off) {
    if (e <= start) continue;
    if (s >= end) break;
    end += e - Math.max(s, start);
  }
  return end;
}

/**
 * Earliest t >= from (not on a day off) where the work — stretched over the
 * days off — is clear of the busy intervals.
 */
function earliestFit(busy: Array<[number, number]>, from: number, duration: number, off: DaysOff = []): number {
  let t = skipDaysOff(from, off);
  for (const [s, e] of busy) {
    if (e <= t) continue;
    if (s >= endOverDaysOff(t, duration, off)) break;
    t = skipDaysOff(e, off);
  }
  return t;
}

/** Add [start, end) to a track's sorted busy list. */
function book(busy: Array<[number, number]>, start: number, end: number): void {
  let i = busy.length;
  while (i > 0 && busy[i - 1][0] > start) i--;
  busy.splice(i, 0, [start, end]);
}

/**
 * Priority-inheritance scheduler.
 *
 * Model: every node has a priority. The Gantt is a single linear queue
 * sorted by priority — item 1 starts at the project start, item 2 starts
 * when item 1 ends, item 3 when item 2 ends, and so on. Tree structure is
 * for visual grouping only; scheduling operates on leaf nodes (work items).
 *
 * Two mechanisms keep the queue honest:
 *
 * 1. **Priority inheritance.** If A (priority P1) depends on B (priority P5),
 *    the queue can't put A before B — A is blocked by B. Instead of pushing A
 *    to the back, B inherits A's priority: B's *effective* priority becomes
 *    `min(B.own, A.effective)` = P1. So both A and B land near the front,
 *    with B right before A. Chains propagate: A → B → C all converge to A's
 *    priority. Diamonds merge: if A and E both depend on B, B inherits
 *    `min(A.effective, E.effective)`.
 *
 * 2. **Dep constraints in the forward pass.** Once the leaf queue is sorted,
 *    each leaf's start is `max(track.cursor, max(dep.target.end + lag))`.
 *    The chosen track's cursor advances; deps add extra constraints that
 *    can push the start later (but never earlier).
 *
 * 3. **Multi-worker projection.** `workerCount=N` keeps N tracks each with
 *    its own cursor. Each leaf goes onto whichever track is currently
 *    earliest. N is a view knob — same priorities + estimates + deps
 *    produce different timelines depending on assumed parallelism, but
 *    the plan itself never changes.
 *
 * 4. **Done leaves keep their close date.** When the optional
 *    `completedAtByNodeId` map carries an entry for a done leaf, the bar
 *    ENDS at that scheduler-unit offset (real close date), with effort
 *    as width. Without an entry, falls back to ending at `todayDay`.
 *
 * 5. **Lead time (#654).** A leaf with `leadTime` waits on someone outside
 *    the team: it takes no worker track, so other work runs during the
 *    wait. It ends at `max(requestedAt ?? its earliest start, deps' end)
 *    + leadTime` — asked early, the clock is already running — and never
 *    before today while it is still open. Done, it ends at its close date
 *    like any done leaf. Its bar carries `waiting: true`.
 *
 *    Open work fills the gaps waits leave on a worker track: a task that
 *    fits before the next booked task goes there instead of after it.
 *
 * What this replaces: the synthetic-FS-chain machinery from #109/#121–#129.
 * The old model invented edges to mimic sequential ordering at each level,
 * and those invented edges fought with user explicit deps, creating cycles
 * the topo sort couldn't resolve. Priority inheritance achieves the same
 * "high-priority first" ordering with zero invented edges, so cycles are
 * impossible unless the user explicitly created a circular dep.
 *
 * Returns a ScheduledNode for every input node. Parents derive their
 * start/end from a bottom-up rollup of their children's positions.
 */
export function schedule(
  nodes: Node[],
  projectStartDay: number = 0,
  constraints?: Map<NodeId, ScheduleConstraint>,
  context?: ScheduleContext,
  workerCount: number = 1,
  todayDay: number = projectStartDay,
  completedAtByNodeId?: Map<NodeId, number>,
  /** Filled with the worker track each open leaf landed on (#112) — what
   *  `capacityCriticalPath` needs to tell "waited for a free worker" apart
   *  from "waited for a dependency". Left untouched when omitted. */
  trackOut?: Map<NodeId, number>,
  /** Days off per person (#664): work pauses on its person's leave. */
  calendars?: ScheduleCalendars,
): ScheduledNode[] {
  // Step 1: Expand any parent-level user deps to leaves (handles the rare
  // case where someone wrote "Section A depends on Section B" at the parent
  // level — that becomes leaf-cascade deps).
  const expanded = expandParentDependencies(nodes);

  // Step 2: Build the forward dep graph (who depends on me) for priority
  // inheritance propagation.
  const dependents = new Map<NodeId, NodeId[]>();
  for (const n of expanded) {
    for (const dep of n.dependencies) {
      if (!dependents.has(dep.targetNodeId)) dependents.set(dep.targetNodeId, []);
      dependents.get(dep.targetNodeId)!.push(n.id);
    }
  }

  // Step 3: Topological sort. Will throw if the user has circular explicit
  // deps — that's a real data error, not something to paper over.
  const sorted = topologicalSort(expanded);

  // Step 4: Compute effective priority by walking in REVERSE topological
  // order. Reverse topo means dependents are processed BEFORE the nodes
  // they depend on, so by the time we visit a node N, every node that
  // depends on N has its effective priority already set. We propagate
  // `min(N.own, all dependent.effective)` to N.
  const effective = new Map<NodeId, number>();
  for (const n of expanded) effective.set(n.id, priorityEnumNum(n.priority));
  for (let i = sorted.length - 1; i >= 0; i--) {
    const node = sorted[i];
    let eff = effective.get(node.id)!;
    for (const dependentId of dependents.get(node.id) ?? []) {
      const depEff = effective.get(dependentId);
      if (depEff !== undefined && depEff < eff) eff = depEff;
    }
    effective.set(node.id, eff);
  }

  // Step 5: Build the global ordered queue: a topological order that, among
  // the nodes whose deps are all placed, always takes the best one by
  // effective priority → priorityRank ASC NULLS LAST → tree order →
  // createdAt ASC. Tree order (#646) is the depth-first position, so a map
  // laid out as milestones gets them scheduled in that order; creation time
  // is close to random on an imported, reorganised map.
  // A plain sort by those keys is NOT enough (#636): a blocker inherits its
  // dependent's priority tier but not its rank or age, so a dependent that is
  // older (e.g. moved into place) or ranked higher sorted ahead of its
  // blocker, and the forward pass then skipped the not-yet-scheduled edge.
  const byPriority = (a: Node, b: Node): number => {
    const ea = effective.get(a.id)!;
    const eb = effective.get(b.id)!;
    if (ea !== eb) return ea - eb;
    const ra = a.priorityRank;
    const rb = b.priorityRank;
    if (ra !== null && rb !== null) {
      if (ra !== rb) return ra - rb;
    } else if (ra !== null) {
      return -1;
    } else if (rb !== null) {
      return 1;
    }
    const ta = treeIndex.get(a.id)!;
    const tb = treeIndex.get(b.id)!;
    if (ta !== tb) return ta - tb;
    return a.createdAt.localeCompare(b.createdAt);
  };
  const treeIndex = treeOrderIndex(expanded);
  const queue = priorityTopologicalOrder(expanded, dependents, byPriority);

  // Step 6: Schedule the leaves linearly. Parents derive from rollup.
  const useHoursConversion =
    context?.effortUnit === 'hours' &&
    context.hoursPerDay !== undefined &&
    context.hoursPerDay > 0;

  function leafDuration(effortEstimate: number | null): number {
    const raw = effortEstimate ?? 0;
    if (useHoursConversion) {
      return hoursToBusinessDays(raw, context!.hoursPerDay!);
    }
    return raw;
  }

  const scheduled = new Map<NodeId, ScheduledNode>();

  // Multi-worker list scheduling. N "tracks" each carry their own cursor
  // (initially projectStartDay). Each leaf in priority order is placed on
  // the track with the earliest cursor that satisfies the dep constraints.
  // workerCount=1 reduces to the single-cursor model exactly.
  const workers = Math.max(1, Math.floor(workerCount));
  const trackCursors: number[] = new Array(workers).fill(projectStartDay);
  // Busy intervals per track, sorted by start — where the gaps are.
  const trackBusy: Array<Array<[number, number]>> = Array.from({ length: workers }, () => []);

  // Track which nodes are "done markers" — done leaves pinned at the
  // project anchor, and parents whose subtree is entirely done. These
  // are EXCLUDED from parent rollup so a mixed parent (some done + some
  // todo children) rolls up only over its remaining work, not its
  // already-finished work. Without this skip, the done children's
  // start=0 would pull the parent's start back to 0 and the bar would
  // visually span the entire timeline.
  const doneMarkers = new Set<NodeId>();

  for (const node of queue) {
    if (node.childrenIds.length > 0) continue;

    // Done leaves are completed work — they've already happened. Pin
    // them ENDING at today (`todayDay`) with their effort estimate as
    // width, so they appear as a "this was N days of work, finished"
    // bar to the left of the today line. Don't advance any worker
    // cursor — completed work doesn't compete with future work.
    const isDone = (node.percentComplete ?? 0) >= 100;
    const waits = isLeadTimeNode(node);
    const pin = constraints?.get(node.id);
    if (isDone) {
      // Position the bar so it ENDS at the node's actual close date if we
      // have one, otherwise fall back to ending at today. Width = effort,
      // or for a wait (#654) the time since it was asked.
      const endAt = completedAtByNodeId?.get(node.id) ?? todayDay;
      const startAt = waits
        ? Math.min(endAt, pin?.requestedAt ?? endAt - node.leadTime!)
        : endAt - leafDuration(node.effortEstimate);
      scheduled.set(node.id, {
        nodeId: node.id,
        computedStart: startAt,
        computedEnd: endAt,
        duration: endAt - startAt,
        ...(waits && { waiting: true }),
      });
      doneMarkers.add(node.id);
      continue;
    }

    const duration = waits ? node.leadTime! : leafDuration(node.effortEstimate);
    let earliestStart = projectStartDay;
    // The latest dependency constraint alone — a wait asked early starts
    // its clock before the project start, but not before its deps.
    let depsStart = -Infinity;

    // Dep constraints first — these don't depend on which track we pick.
    for (const dep of node.dependencies) {
      const target = scheduled.get(dep.targetNodeId) ?? context?.foreignBars?.get(dep.targetNodeId);
      if (!target) continue;
      let constraint: number;
      switch (dep.type) {
        case 'FS':
          constraint = target.computedEnd + dep.lag;
          break;
        case 'SS':
          constraint = target.computedStart + dep.lag;
          break;
        case 'FF':
          constraint = target.computedEnd + dep.lag - duration;
          break;
        case 'SF':
          constraint = target.computedStart + dep.lag - duration;
          break;
      }
      if (constraint > earliestStart) earliestStart = constraint;
      if (constraint > depsStart) depsStart = constraint;
    }

    // Pin constraints next.
    if (pin) {
      if (pin.minStart !== undefined && pin.minStart > earliestStart) {
        earliestStart = pin.minStart;
      }
    }

    if (waits) {
      // A wait (#654): no worker track. Asked already → the clock started
      // then (deps permitting); else it starts as early as it can. Still
      // open, so whatever we wait for has not arrived before today.
      const start = pin?.requestedAt !== undefined ? Math.max(pin.requestedAt, depsStart) : earliestStart;
      const end = Math.max(start + duration, todayDay);
      scheduled.set(node.id, {
        nodeId: node.id,
        computedStart: start,
        computedEnd: end,
        duration: end - start,
        waiting: true,
      });
      continue;
    }

    // Pick the track that can start this leaf earliest (greedy list
    // scheduling); a leaf with effort may go into a gap a wait left before
    // a booked task. Ties: the track whose cursor is earliest, then lowest
    // index — deterministic and gives leaf 0 to track 0 when all cursors
    // are tied (clean visual order on day 0).
    //
    // With days off (#664) the work pauses on its person's leave, so the
    // track that FINISHES first wins (without leave that is the one that
    // starts first). A leaf whose assignee is a map worker stays on that
    // worker's track.
    const wantedTrack = calendars?.pinnedTrack?.get(node.id);
    const pinned = wantedTrack !== undefined && wantedTrack >= 0 && wantedTrack < workers ? wantedTrack : undefined;
    const ownOff = calendars?.nodes?.get(node.id);
    let bestTrack = pinned ?? 0;
    let start = Infinity;
    let end = Infinity;
    for (let t = pinned ?? 0; t < (pinned !== undefined ? pinned + 1 : workers); t++) {
      const off = duration > 0 ? (ownOff ?? calendars?.tracks?.[t] ?? []) : [];
      const s = duration > 0 ? earliestFit(trackBusy[t], earliestStart, duration, off) : Math.max(trackCursors[t], earliestStart);
      const e = endOverDaysOff(s, duration, off);
      if (e < end || (e === end && (s < start || (s === start && trackCursors[t] < trackCursors[bestTrack])))) {
        start = s;
        end = e;
        bestTrack = t;
      }
    }

    scheduled.set(node.id, {
      nodeId: node.id,
      computedStart: start,
      computedEnd: end,
      duration: end - start,
    });

    if (duration > 0) book(trackBusy[bestTrack], start, end);
    if (end > trackCursors[bestTrack]) trackCursors[bestTrack] = end;
    trackOut?.set(node.id, bestTrack);
  }

  // Step 7: Roll up parents bottom-up (deepest first) so each parent
  // reads its children's already-rolled-up values.
  const treeDepth = new Map<NodeId, number>();
  const expandedMap = new Map<NodeId, Node>();
  for (const n of expanded) expandedMap.set(n.id, n);
  for (const n of expanded) {
    let d = 0;
    let cur: Node | undefined = n;
    while (cur && cur.parentId) {
      d++;
      cur = expandedMap.get(cur.parentId);
      if (d > 100) break;
    }
    treeDepth.set(n.id, d);
  }
  const parentsBottomUp = expanded
    .filter((n) => n.childrenIds.length > 0)
    .sort((a, b) => (treeDepth.get(b.id) ?? 0) - (treeDepth.get(a.id) ?? 0));

  for (const parent of parentsBottomUp) {
    // Track active children (the parent's future work) and done children
    // (the parent's past work) separately. If there's any active work,
    // the parent's bar reflects ONLY that — its past is hidden under
    // the assumption that the user cares about "what remains" when
    // looking at a non-completed parent. If everything is done, the
    // parent's bar spans the union of its done children's past
    // positions so the user can see "this whole subtree finished
    // sometime before today."
    let activeMinStart = Infinity;
    let activeMaxEnd = -Infinity;
    let doneMinStart = Infinity;
    let doneMaxEnd = -Infinity;
    let hasActiveChild = false;
    let hasDoneChild = false;
    for (const childId of parent.childrenIds) {
      const child = scheduled.get(childId);
      if (!child) continue;
      if (doneMarkers.has(childId)) {
        hasDoneChild = true;
        if (child.computedStart < doneMinStart) doneMinStart = child.computedStart;
        if (child.computedEnd > doneMaxEnd) doneMaxEnd = child.computedEnd;
      } else {
        hasActiveChild = true;
        if (child.computedStart < activeMinStart) activeMinStart = child.computedStart;
        if (child.computedEnd > activeMaxEnd) activeMaxEnd = child.computedEnd;
      }
    }
    if (hasActiveChild && activeMinStart !== Infinity) {
      // Parent has remaining work — bar reflects future span only.
      scheduled.set(parent.id, {
        nodeId: parent.id,
        computedStart: activeMinStart,
        computedEnd: activeMaxEnd,
        duration: activeMaxEnd - activeMinStart,
      });
    } else if (hasDoneChild && doneMinStart !== Infinity) {
      // Whole subtree done — bar spans the past work and ends at today
      // (or wherever the done children's max-end landed). Treat parent
      // as a done marker so its OWN parent skips it in rollup too.
      scheduled.set(parent.id, {
        nodeId: parent.id,
        computedStart: doneMinStart,
        computedEnd: doneMaxEnd,
        duration: doneMaxEnd - doneMinStart,
      });
      doneMarkers.add(parent.id);
    } else {
      // No scheduled children at all — collapse to a zero-width marker
      // at today.
      scheduled.set(parent.id, {
        nodeId: parent.id,
        computedStart: todayDay,
        computedEnd: todayDay,
        duration: 0,
      });
      doneMarkers.add(parent.id);
    }
  }

  // Step 8: deadlines (#113). A node with a due date whose projected end
  // lands after it — leaf or rolled-up parent — carries the overrun.
  // Finished work (done leaves, fully-done parents) is history, not a miss.
  if (constraints) {
    for (const [id, pin] of constraints) {
      if (pin.maxEnd === undefined || doneMarkers.has(id)) continue;
      const s = scheduled.get(id);
      if (s && s.computedEnd > pin.maxEnd) {
        scheduled.set(id, { ...s, dueOverrun: s.computedEnd - pin.maxEnd });
      }
    }
  }

  // Default for any node that didn't land in scheduled (shouldn't happen
  // but defensive).
  return nodes.map(
    (n) =>
      scheduled.get(n.id) ?? {
        nodeId: n.id,
        computedStart: projectStartDay,
        computedEnd: projectStartDay,
        duration: 0,
      },
  );
}

/**
 * Capacity-aware critical path (#112): the chain of open leaves that decides
 * the projected end under the map's worker count — what the Gantt and
 * get_schedule call "the critical path".
 *
 * The dependency-only CPM (`criticalPath` below) ignores capacity: with one
 * worker and two independent tasks it reports either alone as critical,
 * although the second can only start when the first frees the worker. This
 * walks the resource-constrained schedule instead: start at the open leaf
 * that ends last, then repeatedly step to whatever pinned its start —
 *
 *   1. a dependency whose constraint equals the start (dependency-driven), else
 *   2. the previous task on the same worker track ending exactly at the start
 *      (capacity-driven),
 *
 * until neither applies (the task starts at the project start, today, or a
 * pinned start date). Done leaves are history and never on the path.
 *
 * `float` carries 0 for path nodes and, for every other open leaf, how much
 * earlier it ends than the projected end — slack against the finish date,
 * not CPM float.
 */
export function capacityCriticalPath(
  nodes: Node[],
  scheduled: ScheduledNode[],
  tracks: Map<NodeId, number>,
): CriticalPathResult {
  const EPS = 1e-9;
  const same = (a: number, b: number) => Math.abs(a - b) < EPS;
  const expanded = expandParentDependencies(nodes);
  const nodeById = new Map(expanded.map((n) => [n.id, n]));
  const byId = new Map(scheduled.map((s) => [s.nodeId, s]));
  // Open leaves = the ones that took a worker track, and open waits (#654):
  // a wait decides the end as much as work does.
  const doneWait = (s: ScheduledNode) => (nodeById.get(s.nodeId)?.percentComplete ?? 0) >= 100;
  const isOpen = (s: ScheduledNode | undefined): s is ScheduledNode =>
    !!s && (tracks.has(s.nodeId) || (s.waiting === true && !doneWait(s)));
  const open = scheduled.filter(isOpen);
  if (open.length === 0) return { path: [], totalDuration: 0, float: {} };

  let last = open[0];
  for (const s of open) if (s.computedEnd > last.computedEnd + EPS) last = s;
  const projectedEnd = last.computedEnd;

  const path: NodeId[] = [last.nodeId];
  const seen = new Set(path);
  let cur = last;
  for (;;) {
    const node = nodeById.get(cur.nodeId);
    let next: ScheduledNode | undefined;
    for (const dep of node?.dependencies ?? []) {
      const target = byId.get(dep.targetNodeId);
      if (!isOpen(target)) continue;
      const constraint =
        dep.type === 'FS'
          ? target.computedEnd + dep.lag
          : dep.type === 'SS'
            ? target.computedStart + dep.lag
            : dep.type === 'FF'
              ? target.computedEnd + dep.lag - cur.duration
              : target.computedStart + dep.lag - cur.duration;
      if (same(constraint, cur.computedStart)) {
        next = target;
        break;
      }
    }
    // Only work waits for a free worker; a wait's start is its ask or its deps.
    if (!next && tracks.has(cur.nodeId)) {
      const track = tracks.get(cur.nodeId);
      next = open.find(
        (s) => s.nodeId !== cur.nodeId && tracks.get(s.nodeId) === track && same(s.computedEnd, cur.computedStart) && s.duration > EPS,
      );
    }
    if (!next || seen.has(next.nodeId)) break;
    path.push(next.nodeId);
    seen.add(next.nodeId);
    cur = next;
  }
  path.reverse();

  const float: Record<NodeId, number> = {};
  for (const s of open) float[s.nodeId] = seen.has(s.nodeId) ? 0 : Math.max(0, projectedEnd - s.computedEnd);
  const first = byId.get(path[0])!;
  return { path, totalDuration: projectedEnd - first.computedStart, float };
}

/**
 * Critical Path Method (CPM).
 *
 * 1. Forward pass: earliest start/end for each node.
 * 2. Backward pass: latest start/end without delaying the project.
 * 3. Float = latestStart - earliestStart. Zero float = critical path.
 * 4. Returns the chain of zero-float nodes and total project duration.
 */
export function criticalPath(nodes: Node[]): CriticalPathResult {
  if (nodes.length === 0) {
    return { path: [], totalDuration: 0, float: {} };
  }

  // Expand parent-node dependencies to leaf-node dependencies
  const expanded = expandParentDependencies(nodes);

  const sorted = topologicalSort(expanded);
  const nodeMap = new Map<NodeId, Node>();
  for (const node of expanded) {
    nodeMap.set(node.id, node);
  }

  // ── Forward pass ──────────────────────────────────────────
  const earliest = new Map<NodeId, { start: number; end: number; duration: number }>();

  for (const node of sorted) {
    const duration =
      node.childrenIds.length === 0
        ? isLeadTimeNode(node) ? node.leadTime! : (node.effortEstimate ?? 0)
        : 0;

    let earliestStart = 0;

    for (const dep of node.dependencies) {
      const target = earliest.get(dep.targetNodeId);
      if (!target) continue;

      let constraint: number;
      switch (dep.type) {
        case 'FS':
          constraint = target.end + dep.lag;
          break;
        case 'SS':
          constraint = target.start + dep.lag;
          break;
        case 'FF':
          constraint = target.end + dep.lag - duration;
          break;
        case 'SF':
          constraint = target.start + dep.lag - duration;
          break;
      }
      earliestStart = Math.max(earliestStart, constraint);
    }

    earliest.set(node.id, {
      start: earliestStart,
      end: earliestStart + duration,
      duration,
    });
  }

  // Project end = max of all earliest ends
  let projectEnd = 0;
  for (const [, val] of earliest) {
    projectEnd = Math.max(projectEnd, val.end);
  }

  // ── Backward pass ─────────────────────────────────────────
  // Build reverse dependency map: for each node, which nodes depend on it?
  const dependents = new Map<NodeId, { nodeId: NodeId; dep: Node['dependencies'][0] }[]>();
  for (const node of expanded) {
    for (const dep of node.dependencies) {
      if (!dependents.has(dep.targetNodeId)) {
        dependents.set(dep.targetNodeId, []);
      }
      dependents.get(dep.targetNodeId)!.push({ nodeId: node.id, dep });
    }
  }

  const latest = new Map<NodeId, { start: number; end: number }>();

  // Process in reverse topological order
  for (let i = sorted.length - 1; i >= 0; i--) {
    const node = sorted[i];
    const e = earliest.get(node.id)!;

    let latestEnd = projectEnd;

    // For each node that depends on this node, constrain our latest end
    for (const { nodeId: depNodeId, dep } of dependents.get(node.id) ?? []) {
      const depLatest = latest.get(depNodeId);
      if (!depLatest) continue;

      const depDuration = earliest.get(depNodeId)!.duration;
      let constraint: number;
      switch (dep.type) {
        case 'FS':
          constraint = depLatest.start - dep.lag;
          break;
        case 'SS':
          constraint = depLatest.start - dep.lag + e.duration;
          break;
        case 'FF':
          constraint = depLatest.end - dep.lag;
          break;
        case 'SF':
          constraint = depLatest.end - dep.lag + e.duration - depDuration;
          break;
      }
      latestEnd = Math.min(latestEnd, constraint);
    }

    latest.set(node.id, {
      start: latestEnd - e.duration,
      end: latestEnd,
    });
  }

  // ── Compute float and find critical path ──────────────────
  const floatMap: Record<NodeId, number> = {};
  const criticalNodes: NodeId[] = [];

  for (const node of sorted) {
    const e = earliest.get(node.id)!;
    const l = latest.get(node.id)!;
    const totalFloat = l.start - e.start;
    floatMap[node.id] = totalFloat;

    // Zero float (with small epsilon for floating point) and non-zero duration
    if (Math.abs(totalFloat) < 1e-9 && e.duration > 0) {
      criticalNodes.push(node.id);
    }
  }

  return {
    path: criticalNodes,
    totalDuration: projectEnd,
    float: floatMap,
  };
}

/**
 * When each open, not-yet-requested wait must be asked for (#654) so it
 * does not delay the plan: the earliest start of the work that waits on it
 * (FS dependents; the projected end when nothing waits on it), minus the
 * lead time. In scheduler units — the caller turns it into a date and
 * decides how close is "ask now".
 */
export function latestAskDates(
  nodes: Node[],
  scheduled: ScheduledNode[],
): Array<{ nodeId: NodeId; latestStart: number }> {
  const expanded = expandParentDependencies(nodes);
  const byId = new Map(scheduled.map((s) => [s.nodeId, s]));
  const projectedEnd = scheduled.reduce((m, s) => Math.max(m, s.computedEnd), -Infinity);
  const needBy = new Map<NodeId, number>();
  for (const n of expanded) {
    if (n.childrenIds.length > 0) continue;
    const s = byId.get(n.id);
    if (!s) continue;
    for (const dep of n.dependencies) {
      if (dep.type !== 'FS') continue;
      const bound = s.computedStart - dep.lag;
      if (bound < (needBy.get(dep.targetNodeId) ?? Infinity)) needBy.set(dep.targetNodeId, bound);
    }
  }
  const out: Array<{ nodeId: NodeId; latestStart: number }> = [];
  for (const n of expanded) {
    if (!isLeadTimeNode(n) || n.requestedAt || (n.percentComplete ?? 0) >= 100) continue;
    out.push({ nodeId: n.id, latestStart: (needBy.get(n.id) ?? projectedEnd) - n.leadTime! });
  }
  return out;
}

// ── Orchestration substrate (#111) ──────────────────────────────

/**
 * Check whether `node` is "ready" to start given the current state of the
 * node map and its dependency edges.
 *
 * A node is ready when ALL of the following hold:
 *   1. Its status category is NOT 'done' and NOT 'in_progress'
 *      (callers use status strings; this predicate treats any non-null
 *       status mapping to a 'done' statusDef category as satisfied).
 *      Since the predicate itself doesn't know the map's statusWorkflow,
 *      callers supply a `isDone(status)` predicate for the "is predecessor
 *      done" check. A node whose own status is done is NOT returned
 *      (callers should filter by status='todo' before calling).
 *   2. `claimedBySession` is null (not currently claimed by any session).
 *   3. Every predecessor (per dependency edges, all 4 types) is done.
 *      "Done" is determined purely by `status`: a predecessor is satisfied
 *      if `isDone(predecessor.status)` returns true. Start/end semantics
 *      of FS/SS/FF/SF are not interpreted for ready-checking; we only
 *      ask "did the predecessor complete?".
 *
 * @param node - Candidate node to test.
 * @param nodeMap - All nodes in the map (for predecessor lookup).
 * @param isDone - Callback that returns true when a status string maps to a
 *   'done' category in the map's workflow. Returns false for null status.
 * @param foreignDone - For a predecessor not in `nodeMap` (a node in another
 *   map of the same product): true when it is done or gone. The server
 *   reads those nodes and their maps' workflows; core only asks. Omitted =
 *   such a predecessor is skipped, as before cross-map dependencies.
 */
export function isReady(
  node: Pick<Node, 'claimedBySession' | 'dependencies'>,
  nodeMap: ReadonlyMap<NodeId, Pick<Node, 'status'>>,
  isDone: (status: string | null) => boolean,
  foreignDone?: ForeignDone,
): boolean {
  // Claimed nodes are not available
  if (node.claimedBySession !== null) return false;

  // All direct dependency predecessors must be done.
  // We check all 4 dep types — the ready-check semantics are uniform:
  // "was the predecessor completed?" regardless of FS/SS/FF/SF.
  for (const dep of node.dependencies) {
    const predecessor = nodeMap.get(dep.targetNodeId);
    if (!predecessor) {
      // Another map's node (or a deleted one): blocks only while it exists and is not done.
      if (foreignDone && !foreignDone(dep.targetNodeId)) return false;
      continue;
    }
    if (!isDone(predecessor.status)) return false;
  }

  return true;
}

/**
 * Whether a predecessor outside the map at hand is satisfied: true when it
 * is done (by its own map's workflow) or no longer exists. Built by the
 * server from the nodes it read (products: dependencies across the maps of
 * one product).
 */
export type ForeignDone = (nodeId: NodeId) => boolean;

/**
 * A predecessor in another map, as one caller may see it. `mapId`,
 * `mapName` and `text` are null when the caller cannot view that map —
 * it is then only "a ticket in another map".
 */
export interface ForeignPredecessor {
  id: NodeId;
  mapId: string | null;
  mapName: string | null;
  text: string | null;
  done: boolean;
}

/** "<map name>: <ticket text>", or "a ticket in another map" for a map the caller cannot view. */
export function foreignPredecessorLabel(p: Pick<ForeignPredecessor, 'mapName' | 'text'>): string {
  return p.mapName !== null && p.text !== null ? `${p.mapName}: ${p.text}` : 'a ticket in another map';
}

/**
 * A dependency target as text tools list it: its text when it is in the
 * map, "<map name>: <ticket text> (map <mapId>)" when it is in another map
 * the reader can view, "a ticket in another map" when not, else the id.
 */
export function dependencyTargetText(
  targetId: NodeId,
  inMapText: string | undefined,
  foreign: readonly ForeignPredecessor[] | null | undefined,
): string {
  if (inMapText !== undefined) return inMapText;
  const f = foreign?.find((x) => x.id === targetId);
  if (!f) return targetId;
  return f.mapId !== null ? `${foreignPredecessorLabel(f)} (map ${f.mapId})` : foreignPredecessorLabel(f);
}

/**
 * Compute the scope overlap between two sets of scope tags.
 *
 * Returns the set of tags that appear in both `a` and `b`.
 * An empty result means no overlap.
 * If either set is empty, there is no overlap (empty-vs-anything = no conflict).
 *
 * Symmetry: scopeOverlap(a, b) produces the same elements as scopeOverlap(b, a).
 */
export function scopeOverlap(a: string[], b: string[]): string[] {
  if (a.length === 0 || b.length === 0) return [];
  const setA = new Set(a);
  return b.filter((tag) => setA.has(tag));
}
