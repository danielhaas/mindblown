/**
 * Plan-lint engine — the plan-quality checks behind the plan_lint MCP
 * tool and the mindmap plan-health panel (docs/plan-linter.md): eight
 * hygiene rules, a requirements pack, and a sync pack that cross-checks
 * the map against its linked issues and repository.
 *
 * Pure function: callers supply nodes, change-history digests, and
 * dismissals; no DB or clock access in here (`now` is a parameter).
 * Thresholds are opinionated defaults, deliberately not configurable.
 */
import {
  isForgeLink,
  isUnkindedBlocker,
  LINT_ACTIONS,
  LINT_FIX_ACTIONS,
  LINT_RULE_IDS,
  type LintActionId,
  type LintRuleId,
  type Node,
  effectiveVersionId,
  sprintSignals,
  type SprintLike,
  describeStalled,
  STALLED_AFTER_HOURS,
  type StalledLeaf,
  type ForgeProblem,
  type MisfiledRepo,
  parentHolds,
  PARKED_HOLD_TAG,
  SESSION_HOLD_TAG,
} from '@mindblown/core';

// The vocabulary lives in core so the MCP tool and the panel share it.
export { LINT_RULE_IDS, LINT_ACTIONS, LINT_FIX_ACTIONS };
export type { LintRuleId, LintActionId };
export type LintSeverity = 'warn' | 'info';

/**
 * One-click fixes. The linter still never mutates on its own: a finding
 * OFFERS these, a person (or an agent) picks one, and the route applies it
 * through the same write path as an ordinary node edit. Each id maps to a
 * concrete write in lint/fix.ts; the label is what the panel shows.
 */
export interface LintAction {
  id: LintActionId;
  label: string;
  /** Safe to apply to every finding of the rule in one click. */
  bulk: boolean;
}
const act = (...ids: LintActionId[]): LintAction[] =>
  ids.map((id) => ({ id, label: LINT_ACTIONS[id].label, bulk: LINT_ACTIONS[id].bulk }));

export interface LintFinding {
  nodeId: string | null; // null for map-level findings
  nodeText: string | null;
  priority: string | null;
  detail: string;
  dismissed: boolean;
  /** Fixes on offer, most conservative first. Absent when only a human decision helps. */
  actions?: LintAction[];
}

export interface LintRuleReport {
  ruleId: LintRuleId;
  severity: LintSeverity;
  title: string;
  why: string;
  fix: string;
  findings: LintFinding[];
  activeCount: number; // findings not dismissed
  dismissedCount: number;
  ruleMuted: boolean; // map-level mute (dismissal with nodeId = null)
  skipped?: string; // set when the rule couldn't run (e.g. no change history)
}

export interface LintReport {
  scopeLabel: string;
  /**
   * Structured scope descriptor — machine consumers must use THIS,
   * not scopeLabel, to know what a count covers. `defaultedToLane`
   * marks the route-applied active-lane default (an unscoped call on
   * a map with an active lane); a green (0-warning) defaulted report
   * says nothing about out-of-lane leaves.
   */
  scope: {
    nodeId?: string;
    versionId?: string;
    cycleId?: string;
    /** Set by the route when the active-lane default was applied. */
    defaultedToLane?: boolean;
    /** Human name of the lane, when the route resolved one. */
    versionName?: string;
  };
  warnCount: number; // active warn findings across rules
  infoCount: number; // active info findings across rules
  rules: LintRuleReport[];
}

/** Digest of change_events the history-backed rules need. */
export interface LintHistory {
  ok: boolean;
  /** nodeId → ISO timestamp of the latest percentComplete change. */
  lastProgressChange: Map<string, string>;
  /** nodeId → ISO timestamps of dueDate/startDate/effortEstimate changes. */
  replanEvents: Map<string, string[]>;
  /** Whether ANY change event exists in the stale-plan window. */
  anyRecentEvent: boolean;
  /**
   * nodeId → number of `node.claimed` events in the last CLAIM_CHURN_HOURS.
   * Absent on digests built before the sync pack; treated as empty.
   */
  claimPickups?: Map<string, number>;
}

export interface ForgePrCheck {
  externalId: string;
  prs: number[];
}

export interface LintDismissal {
  nodeId: string | null; // null = mute the whole rule on this map
  ruleId: string;
}

/** Active requirement sign-off (see db/acceptances.ts) for stale-acceptance. */
export interface AcceptanceInfo {
  nodeId: string;
  userName: string;
  acceptedAt: string;
  progressAtAcceptance: number;
  nodeRevisionAtAcceptance: number;
  /** Which gate went stale. Absent on pre-split rows, which were business. */
  gate?: 'it' | 'business';
}

export interface LintOptions {
  map: {
    statusWorkflow?: Array<{ id: string; name?: string; category: string }> | null;
    effortUnit?: string | null;
  };
  nodes: Node[];
  unitsPerDay: number;
  history: LintHistory;
  dismissals: LintDismissal[];
  /** Active acceptances; omit to skip the stale-acceptance rule. */
  acceptances?: AcceptanceInfo[];
  /** Rolled-up progress per node (core computeTree); enables requirement rules on parent nodes. */
  computedProgress?: Map<string, number>;
  /**
   * Forge cross-check for done-without-pr: nodeId → the link that was
   * checked and the numbers of the pull requests referencing it. Only
   * nodes present in the map were checked. Omit to skip the rule (no
   * forge, or the forge was unreachable).
   */
  forgePrs?: Map<string, ForgePrCheck>;
  /** Set when the caller checked only the N most recent candidates. */
  forgePrsCap?: number;
  /**
   * The map's sprints, for the sprint-state rule (#324) — the same
   * sprintSignals the Sprint panel shows. Omit to skip the rule.
   */
  sprints?: SprintLike[];
  /**
   * In-progress leaves nobody is working on (core findStalled, read from
   * the change log by lib/stalled.ts). Omit to skip the stalled-unclaimed rule.
   */
  stalled?: StalledLeaf[];
  /**
   * Whether the map reaches the repo it names (lib/forgeProblem.ts):
   * null = fine or no repo named. Omit to skip broken-repo-connection.
   */
  forgeProblem?: ForgeProblem | null;
  /**
   * Nodes an open ask on the map's Questions card is about (fleet asks'
   * `unblocks.node_id`, stalled asks included). Omit to skip
   * blocker-without-question — a map without a fleet has no card.
   */
  openAskNodeIds?: Set<string>;
  /**
   * Open leaves that name a repo another map plans (core findMisfiledRepo,
   * read by services/misfiled.ts). Omit to skip misfiled-repo — an unbound
   * map plans no repo, so nothing on it can be misfiled.
   */
  misfiled?: Map<string, MisfiledRepo>;
  /**
   * Nodes with a dependency on a node in a map outside this map's product
   * (a map left its product; the dependency stays stored) → how each such
   * predecessor reads ("<map>: <ticket>" or "a ticket in another map").
   * Omit to skip dependency-outside-product.
   */
  outsideProductDeps?: Map<string, string[]>;
  nodeId?: string;
  versionId?: string;
  cycleId?: string;
  stalledDays?: number;
  now?: Date;
}

// Opinionated defaults (docs/plan-linter.md — not configuration).
const OVERSIZED_DAYS = 5;
const OVERSIZED_MAP_SHARE = 0.15;
const OVERSIZED_SHARE_MIN_LEAVES = 8;
const DONE_CRITERIA_MIN_DAYS = 2;
export const STALE_PLAN_DAYS = 14;
const MIN_CALIBRATION_SAMPLES = 5;
const CALIBRATION_LOW = 0.8;
const CALIBRATION_HIGH = 1.25;
const MIN_DATED_LEAVES_FOR_DEPS = 10;
export const REPLAN_LOOKBACK_DAYS = 90;
export const DEFAULT_STALLED_DAYS = 7;
export const CLAIM_CHURN_HOURS = 24;
const CLAIM_CHURN_MIN_PICKUPS = 5;

const isLeaf = (n: Node) => (n.childrenIds?.length ?? 0) === 0;

/**
 * Which statuses count as done for the sync pack. Mirrors core's
 * buildIsDonePredicate (id or case-insensitive name of a done-category
 * status) and, for maps that carry no workflow at all — the DB default is
 * [] — falls back to the literal status "done" so the pack still has a
 * done notion instead of flagging every finished node.
 */
export function buildDonePredicate(
  workflow: Array<{ id: string; name?: string; category: string }> | null | undefined,
): (status: string | null) => boolean {
  const doneDefs = (workflow ?? []).filter((s) => s.category === 'done');
  const doneKeys = new Set<string>();
  for (const s of doneDefs) {
    doneKeys.add(s.id);
    if (s.name) doneKeys.add(s.name.toLowerCase());
  }
  if (doneDefs.length === 0) doneKeys.add('done');
  return (status) => status != null && (doneKeys.has(status) || doneKeys.has(status.toLowerCase()));
}

/** Subtree + inherited version/cycle scoping (same semantics as the MI suite). */
export function scopeLeaves(
  nodes: Node[],
  opts: { nodeId?: string; versionId?: string; cycleId?: string },
): { leaves: Node[]; scopedNodes: Node[]; scopeLabel: string } | { error: string } {
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  let scopedNodes: Node[];
  let scopeLabel = 'whole map';

  if (opts.nodeId) {
    const root = nodeById.get(opts.nodeId);
    if (!root) return { error: `Node ${opts.nodeId} not found` };
    scopeLabel = `subtree of "${root.text}" (${opts.nodeId})`;
    scopedNodes = [];
    const stack = [root];
    while (stack.length) {
      const n = stack.pop()!;
      scopedNodes.push(n);
      for (const cid of n.childrenIds) {
        const c = nodeById.get(cid);
        if (c) stack.push(c);
      }
    }
  } else {
    scopedNodes = nodes;
  }

  // Version: the EFFECTIVE version — the node's own, else the nearest
  // ancestor's (#357): a node with its own version leaves its ancestors'
  // scope, as in search_nodes and get_schedule. Sprint: the node OR any
  // ancestor carries it (unchanged).
  const inheritsTag = (leaf: Node, field: 'versionId' | 'cycleId', value: string): boolean => {
    if (field === 'versionId') return effectiveVersionId(leaf.id, nodeById) === value;
    let cur: Node | undefined = leaf;
    while (cur) {
      if (cur[field] === value) return true;
      cur = cur.parentId ? nodeById.get(cur.parentId) : undefined;
    }
    return false;
  };

  if (opts.versionId) {
    scopeLabel = `version ${opts.versionId}` + (opts.nodeId ? ` within ${scopeLabel}` : '');
    scopedNodes = scopedNodes.filter((n) => inheritsTag(n, 'versionId', opts.versionId!));
  }
  if (opts.cycleId) {
    scopeLabel = `sprint ${opts.cycleId} within ${scopeLabel}`;
    scopedNodes = scopedNodes.filter((n) => inheritsTag(n, 'cycleId', opts.cycleId!));
  }

  return { leaves: scopedNodes.filter(isLeaf), scopedNodes, scopeLabel };
}

export function computePlanLint(opts: LintOptions): LintReport | { error: string } {
  const { map, nodes, unitsPerDay, history, dismissals } = opts;
  const stalledDays = opts.stalledDays ?? DEFAULT_STALLED_DAYS;
  const now = opts.now ?? new Date();

  const scoped = scopeLeaves(nodes, {
    nodeId: opts.nodeId,
    versionId: opts.versionId,
    cycleId: opts.cycleId,
  });
  if ('error' in scoped) return { error: scoped.error };
  const { leaves, scopedNodes, scopeLabel } = scoped;
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const progressOf = (n: Node): number =>
    opts.computedProgress?.get(n.id) ?? n.percentComplete ?? 0;

  const unit = map.effortUnit ?? 'units';
  const incomplete = leaves.filter((l) => (l.percentComplete ?? 0) < 100);
  const totalEffort = leaves.reduce((s, l) => s + (l.effortEstimate ?? 0), 0);

  const inProgressStatusIds = new Set(
    (map.statusWorkflow ?? []).filter((s) => s.category === 'in_progress').map((s) => s.id),
  );
  const isInProgress = (n: Node) =>
    (n.status != null && inProgressStatusIds.has(n.status)) ||
    ((n.percentComplete ?? 0) > 0 && (n.percentComplete ?? 0) < 100);

  const finding = (n: Node, detail: string, actions?: LintAction[]): LintFinding => ({
    nodeId: n.id,
    nodeText: n.text,
    priority: n.priority ?? null,
    detail,
    dismissed: false,
    ...(actions && actions.length > 0 ? { actions } : {}),
  });
  const mapFinding = (detail: string): LintFinding => ({
    nodeId: null,
    nodeText: null,
    priority: null,
    detail,
    dismissed: false,
  });

  type RawRule = Omit<LintRuleReport, 'activeCount' | 'dismissedCount' | 'ruleMuted'>;
  const rules: RawRule[] = [];

  // 1. unestimated-leaf
  rules.push({
    ruleId: 'unestimated-leaf',
    severity: 'warn',
    title: 'Leaves without an effort estimate',
    why: 'Unestimated work is invisible to the forecast — your finish date is under-counting.',
    fix: 'Set an estimate on each; the AI estimator can draft one.',
    findings: incomplete.filter((l) => l.effortEstimate == null).map((l) => finding(l, 'no estimate')),
  });

  // 1b. ai-draft-estimate (#318) — the job drafts estimates for committed
  // work so the forecast is not blind; a draft must still read as a draft.
  rules.push({
    ruleId: 'ai-draft-estimate',
    severity: 'info',
    title: 'Estimates the AI drafted that nobody has confirmed',
    why: 'Drafts keep the forecast from counting this work as zero, but they are a model\'s guess from similar finished work, not the team\'s estimate.',
    fix: 'Accept the draft in the property panel, or set your own number — either one makes it a person\'s estimate.',
    findings: incomplete.filter((l) => l.effortEstimate != null && l.estimateSource === 'ai').map((l) => finding(l, `${l.effortEstimate} ${unit} (AI draft)`)),
  });

  // 2. oversized-leaf
  const oversizedAbs = OVERSIZED_DAYS * unitsPerDay;
  const shareRuleActive = totalEffort > 0 && leaves.length >= OVERSIZED_SHARE_MIN_LEAVES;
  rules.push({
    ruleId: 'oversized-leaf',
    severity: 'warn',
    title: `Oversized leaves (> ${OVERSIZED_DAYS} days${shareRuleActive ? ` or > ${OVERSIZED_MAP_SHARE * 100}% of the plan` : ''})`,
    why: 'Small pieces get estimated far more accurately — projects built from small chunks succeed dramatically more often.',
    fix: 'Split it into smaller children; the AI breakdown can suggest a split.',
    findings: incomplete
      .filter(
        (l) =>
          l.effortEstimate != null &&
          (l.effortEstimate > oversizedAbs ||
            (shareRuleActive && l.effortEstimate > OVERSIZED_MAP_SHARE * totalEffort)),
      )
      .sort((a, b) => (b.effortEstimate ?? 0) - (a.effortEstimate ?? 0))
      .map((l) => finding(l, `${l.effortEstimate} ${unit}`)),
  });

  // 3. stale-progress
  const staleCutoff = now.getTime() - stalledDays * 86_400_000;
  rules.push({
    ruleId: 'stale-progress',
    severity: 'warn',
    title: `In-progress work with no progress update in ${stalledDays}+ days`,
    why: 'A task that stops moving is usually stuck, not slow — surface it before it slips the schedule.',
    fix: 'Update its % complete, or flag what blocks it.',
    findings: history.ok
      ? incomplete
          .filter((l) => {
            if (!isInProgress(l)) return false;
            const last = history.lastProgressChange.get(l.id);
            return last == null || new Date(last).getTime() < staleCutoff;
          })
          .map((l) => {
            const last = history.lastProgressChange.get(l.id);
            return finding(
              l,
              last
                ? `${l.percentComplete ?? 0}%, last progress change ${last.slice(0, 10)}`
                : `${l.percentComplete ?? 0}%, no progress change on record`,
            );
          })
      : [],
    skipped: history.ok ? undefined : 'change history unavailable',
  });

  // 4. overdue-unreplanned
  const todayIso = now.toISOString().slice(0, 10);
  rules.push({
    ruleId: 'overdue-unreplanned',
    severity: 'warn',
    title: 'Overdue leaves never re-planned',
    why: 'Plans only work if they are amended when reality diverges — an ignored overdue date makes every downstream date fiction.',
    fix: 'Re-plan it: move the due date, split the remainder, or descope.',
    findings: history.ok
      ? incomplete
          .filter((l) => {
            if (!l.dueDate || l.dueDate.slice(0, 10) >= todayIso) return false;
            const evs = history.replanEvents.get(l.id) ?? [];
            return !evs.some((ts) => ts > l.dueDate!);
          })
          .map((l) => finding(l, `due ${l.dueDate!.slice(0, 10)}, ${l.percentComplete ?? 0}%`))
      : [],
    skipped: history.ok ? undefined : 'change history unavailable',
  });

  // 5. calibration-drift (map-level — always evaluated on the whole map)
  const calibrationLeaves = nodes.filter(
    (n) => isLeaf(n) && n.effortEstimate != null && n.actualEffort != null,
  );
  const calibEstimate = calibrationLeaves.reduce((s, n) => s + (n.effortEstimate ?? 0), 0);
  const calibActual = calibrationLeaves.reduce((s, n) => s + (n.actualEffort ?? 0), 0);
  const fudge = calibEstimate > 0 ? calibActual / calibEstimate : null;
  const drifted =
    fudge != null &&
    calibrationLeaves.length >= MIN_CALIBRATION_SAMPLES &&
    (fudge < CALIBRATION_LOW || fudge > CALIBRATION_HIGH);
  rules.push({
    ruleId: 'calibration-drift',
    severity: 'info',
    title: 'Estimation calibration drift (map-level)',
    why:
      fudge != null
        ? `Your estimates historically run ${fudge.toFixed(2)}× — the velocity-adjusted forecast already corrects for this; consider sizing new estimates accordingly.`
        : 'Once completed leaves carry both estimate and actual, the linter watches your calibration.',
    fix: 'See the estimation-accuracy breakdown for per-node detail.',
    findings: drifted
      ? [mapFinding(`fudge factor ${fudge!.toFixed(2)}× over ${calibrationLeaves.length} completed leaves`)]
      : [],
  });

  // 6. no-done-criteria
  rules.push({
    ruleId: 'no-done-criteria',
    severity: 'info',
    title: `Sizeable leaves (≥ ${DONE_CRITERIA_MIN_DAYS} days) without a done-definition`,
    why: 'A task without a definition of done tends to be 90% finished forever — one sentence of "done means…" prevents it.',
    fix: 'Add a sentence to the description. Nodes linked to a requirement are exempt.',
    findings: incomplete
      .filter(
        (l) =>
          l.requirementId == null &&
          l.effortEstimate != null &&
          l.effortEstimate >= DONE_CRITERIA_MIN_DAYS * unitsPerDay &&
          (l.description ?? '').trim() === '',
      )
      .map((l) => finding(l, `${l.effortEstimate} ${unit}`)),
  });

  // 7. stale-plan (map-level)
  const mapIncomplete = nodes.filter(isLeaf).some((l) => (l.percentComplete ?? 0) < 100);
  rules.push({
    ruleId: 'stale-plan',
    severity: 'info',
    title: `Stale plan (no changes in ${STALE_PLAN_DAYS}+ days, map-level)`,
    why: 'A plan that is not touched weekly is a document, not a plan — a 2-minute review keeps the forecast honest.',
    fix: 'Do a short review: update the progress and dates that changed.',
    findings:
      history.ok && mapIncomplete && !history.anyRecentEvent
        ? [mapFinding(`map is incomplete with no recorded change in ${STALE_PLAN_DAYS} days`)]
        : [],
    skipped: history.ok ? undefined : 'change history unavailable',
  });

  // 8. dates-without-dependencies (map-level)
  const datedLeaves = nodes.filter((n) => isLeaf(n) && (n.dueDate || n.startDate));
  const totalDeps = nodes.reduce((s, n) => s + (n.dependencies?.length ?? 0), 0);
  rules.push({
    ruleId: 'dates-without-dependencies',
    severity: 'info',
    title: 'Scheduled plan with zero dependencies (map-level)',
    why: 'Without dependencies the schedule assumes everything can happen in parallel — the critical path is what makes a finish date real.',
    fix: 'Add dependencies between sequential tasks.',
    findings:
      datedLeaves.length >= MIN_DATED_LEAVES_FOR_DEPS && totalDeps === 0
        ? [mapFinding(`${datedLeaves.length} dated leaves, 0 dependencies`)]
        : [],
  });

  // 9. sprint-state (map-level, #324) — the Sprint panel's own signals,
  // so Plan Health and the panel cannot disagree about a sprint. ONE
  // summary finding, like every map-level rule: dismissing a map-level
  // finding mutes the rule, so per-sprint findings would let one dismiss
  // silence every other sprint's problem.
  const sprintProblems: string[] = [];
  for (const sprint of opts.sprints ?? []) {
    if (sprint.status === 'completed') continue;
    const sig = sprintSignals({ sprint, sprints: opts.sprints!, items: [], now });
    if (sig.stateIssue) sprintProblems.push(`"${sprint.name}": ${sig.stateIssue}`);
    if (sig.overlaps.length > 0) {
      sprintProblems.push(`"${sprint.name}" overlaps ${sig.overlaps.map((n) => `"${n}"`).join(', ')} of the same version`);
    }
  }
  const sprintFindings: LintFinding[] =
    sprintProblems.length > 0 ? [mapFinding(`${sprintProblems.length} sprint problem(s): ${sprintProblems.join('; ')}`)] : [];
  rules.push({
    ruleId: 'sprint-state',
    severity: 'warn',
    title: 'Sprint state disagrees with its dates (map-level)',
    why: 'A sprint that ended while still "planned", or never got activated, means the sprint view and every sprint-scoped number describe a plan nobody is running.',
    fix: 'Start, complete or re-date the sprint (Sprint panel); move overlapping sprints apart.',
    findings: sprintFindings,
    skipped: opts.sprints ? undefined : 'sprints not loaded',
  });

  // ── Requirements pack (map-wide — the register is map-global) ──
  const mustRequirements = nodes.filter(
    (n) => n.requirementId != null && n.requirementPriority === 'must',
  );
  const subtreeEstimate = (root: Node): number => {
    let sum = 0;
    const stack = [root];
    while (stack.length) {
      const n = stack.pop()!;
      if (isLeaf(n)) sum += n.effortEstimate ?? 0;
      else for (const cid of n.childrenIds) {
        const c = nodeById.get(cid);
        if (c) stack.push(c);
      }
    }
    return sum;
  };
  const hasVersionTag = (node: Node): boolean => {
    let cur: Node | undefined = node;
    while (cur) {
      if (cur.versionId != null) return true;
      cur = cur.parentId ? nodeById.get(cur.parentId) : undefined;
    }
    return false;
  };

  // 9. uncovered-requirement
  rules.push({
    ruleId: 'uncovered-requirement',
    severity: 'warn',
    title: 'Must-requirements with no estimated work (map-level)',
    why: 'A requirement without estimated implementation work exists only on paper — the forecast has no idea it is missing.',
    fix: 'Break the requirement into estimated child tasks, or estimate the node itself.',
    findings: mustRequirements
      .filter((r) => progressOf(r) < 99.5 && subtreeEstimate(r) === 0)
      .map((r) => finding(r, `${r.requirementId}: no estimated work in its subtree`)),
  });

  // 10. stale-acceptance — staleness mirrors the requirements register:
  // progress moved by more than a point, or the node was edited (revision).
  const acceptances = opts.acceptances ?? [];
  rules.push({
    ruleId: 'stale-acceptance',
    severity: 'warn',
    title: 'Accepted requirements changed since sign-off (map-level)',
    why: 'A sign-off is a snapshot — when the work changes afterwards, the acceptance silently stops meaning anything.',
    fix: 'Re-review with the acceptor: re-accept, or revoke until the change is verified.',
    findings: acceptances
      .map((a) => ({ a, node: nodeById.get(a.nodeId) }))
      .filter((x): x is { a: AcceptanceInfo; node: Node } => x.node != null)
      .filter(
        ({ a, node }) =>
          Math.abs(progressOf(node) - a.progressAtAcceptance) > 1 ||
          node.revision !== a.nodeRevisionAtAcceptance,
      )
      .map(({ a, node }) =>
        finding(
          node,
          // Name the gate: with two verdicts per node, "re-review with the
          // acceptor" is only actionable if you know which one went stale.
          `${a.gate ?? 'business'} gate signed by ${a.userName} on ${a.acceptedAt.slice(0, 10)} at ${a.progressAtAcceptance.toFixed(0)}% (rev ${a.nodeRevisionAtAcceptance}) — now ${progressOf(node).toFixed(0)}% (rev ${node.revision})`,
        ),
      ),
    skipped: opts.acceptances == null ? 'acceptance data unavailable' : undefined,
  });

  // 11. unscheduled-must
  rules.push({
    ruleId: 'unscheduled-must',
    severity: 'info',
    title: 'Must-requirements with no target version (map-level)',
    why: 'A must-requirement with no release assignment is committed scope floating outside every plan.',
    fix: 'Tag it with a version so the release forecast owns it.',
    findings: mustRequirements
      .filter((r) => progressOf(r) < 99.5 && !hasVersionTag(r))
      .map((r) => finding(r, `${r.requirementId}: no target version`)),
  });

  // ── Sync pack — evaluated on the scoped nodes (parents included) ──
  // Each rule compares two sources that should agree: status vs progress,
  // parent vs children, node vs linked issue, node vs code, blocker vs
  // status, claim trail vs delivery. They never decide which side is
  // right — the finding names both sides so a person can.
  const isDoneStatus = buildDonePredicate(map.statusWorkflow);
  const isDone = (n: Node) => isDoneStatus(n.status);
  // The issue a node stands for: its first forge link that is an issue (not
  // a PR) and carries a synced state. lint/fix.ts picks the same link, so a
  // fix acts on the issue the finding named.
  const forgeLinkOf = (n: Node) =>
    (n.externalLinks ?? []).find((l) => isForgeLink(l) && !l.isPullRequest && l.state != null) ?? null;
  const shortStatus = (n: Node) => n.status ?? 'no status';

  // 12. status-progress-mismatch
  rules.push({
    ruleId: 'status-progress-mismatch',
    severity: 'warn',
    title: 'Status and % complete disagree',
    why: 'Views group by status, forecasts read % complete — when the two disagree, the map is done in one view and open in another.',
    fix: 'Set progress to 100 when closing a task, or reopen its status. An automated done-step must write both.',
    findings: leaves
      .filter((l) => {
        const pct = l.percentComplete ?? 0;
        if (isDone(l) && pct < 100) return true;
        return pct >= 100 && l.status != null && !isDone(l);
      })
      .map((l) =>
        finding(
          l,
          `status ${shortStatus(l)}, ${l.percentComplete ?? 0}% complete`,
          // Reopen first: it undoes a claim, mark-done fabricates a number.
          isDone(l) ? act('reopen', 'mark-done') : act('mark-done'),
        ),
      ),
  });

  // 13. done-parent-open-child
  rules.push({
    ruleId: 'done-parent-open-child',
    severity: 'warn',
    title: 'Done parents with unfinished children',
    why: 'A parent computes its progress from its children — marking it done while a child is open hides that child from every rollup.',
    fix: 'Finish or move the open children, or reopen the parent.',
    findings: scopedNodes
      .filter((n) => !isLeaf(n) && isDone(n) && progressOf(n) < 99.5)
      .map((n) =>
        finding(n, `status ${shortStatus(n)}, children at ${progressOf(n).toFixed(0)}%`, act('reopen')),
      ),
  });

  // 14. issue-state-mismatch
  rules.push({
    ruleId: 'issue-state-mismatch',
    severity: 'warn',
    title: 'Node and linked issue disagree on open/closed',
    why: 'The issue tracker and the map are two views of one ticket — when they disagree, one of them is lying to whoever reads it.',
    fix: 'Decide which side is right: close the issue, or reopen the node (status and progress).',
    findings: scopedNodes
      .map((n) => ({ n, link: forgeLinkOf(n) }))
      .filter((x): x is { n: Node; link: NonNullable<ReturnType<typeof forgeLinkOf>> } => x.link != null)
      .filter(({ n, link }) => (isDone(n) && link.state === 'open') || (!isDone(n) && link.state === 'closed'))
      .map(({ n, link }) =>
        finding(
          n,
          isDone(n)
            ? `node done, ${link.externalId} still open`
            : `${link.externalId} closed, node ${shortStatus(n)}`,
          // A parent's progress is a rollup, so only the issue side is
          // fixable there; a leaf may also be moved to match the issue.
          isDone(n)
            ? isLeaf(n) ? act('close-issue', 'reopen') : act('close-issue')
            : isLeaf(n) ? act('mark-done', 'reopen-issue') : act('reopen-issue'),
        ),
      ),
  });

  // 15. done-without-pr (forge-backed; the caller decides which nodes it checked)
  const forgePrs = opts.forgePrs;
  rules.push({
    ruleId: 'done-without-pr',
    severity: 'info',
    title: `Done tickets with no pull request behind them${opts.forgePrsCap ? ` (${opts.forgePrsCap} most recent checked)` : ''}`,
    why: 'A ticket marked done with nothing in the repository referencing it is either non-code work or a claim nobody verified — worth a look either way.',
    fix: 'Confirm the work landed; if it is non-code work, dismiss the finding.',
    findings: forgePrs
      ? scopedNodes
          .filter((n) => isDone(n) && forgePrs.has(n.id) && forgePrs.get(n.id)!.prs.length === 0)
          .map((n) =>
            finding(n, `${forgePrs.get(n.id)!.externalId}: no pull request references it`, act('reopen')),
          )
      : [],
    skipped: forgePrs ? undefined : 'no forge connected or the forge was unreachable',
  });

  // 16. stale-blocked-reason — a blocker reason on a FINISHED node. On an
  // open node the reason itself holds it and its subtree out of the queue (core
  // dispatchHold), so a todo ticket flagged "waiting on Dan" is the
  // intended state, not a stale one — clearing it would hand it out.
  rules.push({
    ruleId: 'stale-blocked-reason',
    severity: 'info',
    title: 'Blocker text on finished nodes',
    why: 'The node is done but still says it is blocked — the map keeps showing it, and its parents, as blocked.',
    fix: 'Clear the reason.',
    findings: scopedNodes
      .filter((n) => (n.blockedReason ?? '').trim() !== '' && isDone(n))
      .map((n) => {
        const reason = n.blockedReason!.trim();
        return finding(
          n,
          `status ${shortStatus(n)}: "${reason.length > 80 ? reason.slice(0, 77) + '…' : reason}"`,
          act('clear-blocker'),
        );
      }),
  });

  // 17. claim-churn
  const pickups = history.claimPickups ?? new Map<string, number>();
  rules.push({
    ruleId: 'claim-churn',
    severity: 'warn',
    title: `Tickets picked up ${CLAIM_CHURN_MIN_PICKUPS}+ times in ${CLAIM_CHURN_HOURS} h`,
    why: 'A ticket that keeps bouncing back to the queue is a broken worker, not slow work — every bounce buries the change history a little deeper.',
    fix: 'Check the worker (a stuck prompt or a dirty worktree hands the ticket back on every tick); park the node as blocked until it is fixed.',
    findings: history.ok
      ? scopedNodes
          .filter((n) => (pickups.get(n.id) ?? 0) >= CLAIM_CHURN_MIN_PICKUPS)
          .sort((a, b) => (pickups.get(b.id) ?? 0) - (pickups.get(a.id) ?? 0))
          .map((n) => finding(n, `${pickups.get(n.id)} pickups in the last ${CLAIM_CHURN_HOURS} h`, act('park')))
      : [],
    skipped: history.ok ? undefined : 'change history unavailable',
  });

  // stalled-unclaimed — in progress, no claim, no change for hours: the
  // ticket a dead worker left behind. Same list as blocked_digest's
  // stalled group; the rule only scopes it.
  const leafIds = new Set(leaves.map((l) => l.id));
  rules.push({
    ruleId: 'stalled-unclaimed',
    severity: 'warn',
    title: `In progress, nobody working on it (no claim, no change for ${STALLED_AFTER_HOURS}+ h)`,
    why: 'A worker that dies mid-ticket leaves it in progress with no claim — the pull queue skips it (not todo) and the board shows it like live work, so nobody decides.',
    fix: 'Mark it done when it shipped, put it back in the queue (progress kept), or make the rest a person\'s step (needs-human). After a day it is also asked on the Questions card.',
    findings: (opts.stalled ?? [])
      .filter((s) => leafIds.has(s.nodeId))
      .map((s) => finding(nodeById.get(s.nodeId)!, describeStalled(s, now), act('mark-done', 'requeue', 'needs-human'))),
    skipped: opts.stalled ? undefined : 'change history unavailable',
  });

  // 18. duplicate-issue-link (#341) — two live nodes tracking the same
  // issue double-count its work and show it twice in every list. Keyed on
  // the issue id, or the URL for links imported without one. A node and its
  // own ancestor sharing a link (an issue split into sub-tickets) is
  // deliberate and not flagged; the oldest node of a group is the original.
  const isAncestor = (a: Node, b: Node): boolean => {
    for (let p = b.parentId ? nodeById.get(b.parentId) : undefined; p; p = p.parentId ? nodeById.get(p.parentId) : undefined) {
      if (p.id === a.id) return true;
    }
    return false;
  };
  // Every link counts under its issue id AND its URL, so a URL-only import
  // and a later id-carrying link to the same issue meet in one group.
  const byIssue = new Map<string, Node[]>();
  for (const n of nodes) {
    const keys = new Set<string>();
    for (const l of n.externalLinks ?? []) {
      if (l.externalId) keys.add(l.externalId.trim());
      const url = (l.url ?? '').trim().replace(/\/+$/, '');
      if (url) keys.add(url);
    }
    for (const k of keys) byIssue.set(k, [...(byIssue.get(k) ?? []), n]);
  }
  const inScope = new Set(scopedNodes.map((n) => n.id));
  const flagged = new Map<string, LintFinding>();
  for (const [issue, group] of byIssue) {
    // A node whose ancestor tracks the same issue is a sub-ticket of it, not
    // a copy — whatever the creation order. The oldest of the rest is the
    // original.
    const tops = group.filter((n) => !group.some((o) => o.id !== n.id && isAncestor(o, n)));
    if (tops.length < 2) continue;
    const ordered = [...tops].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    const original = ordered[0];
    for (const copy of ordered.slice(1)) {
      if (!inScope.has(copy.id) || flagged.has(copy.id)) continue;
      flagged.set(copy.id, finding(copy, `same issue as "${original.text}" (${issue})`));
    }
  }
  const duplicateFindings = [...flagged.values()];
  rules.push({
    ruleId: 'duplicate-issue-link',
    severity: 'warn',
    title: 'Two nodes track the same issue',
    why: 'A copy counts the issue\'s work twice, shows it twice in every list and splits its progress between two places.',
    fix: 'Delete the copy (it lands in the trash), or unlink the issue from it if it is really separate work.',
    findings: duplicateFindings,
  });

  // 19. broken-repo-connection (map-level, #513) — the map names a repo it
  // cannot reach, so every forge path for it has stopped without a word.
  rules.push({
    ruleId: 'broken-repo-connection',
    severity: 'warn',
    title: 'The map cannot reach its repo (map-level)',
    why: 'Issue sync, catch-up, webhooks, triage and the fleet all stop silently for a map whose repo connection is gone or refused — the map keeps looking fine while nothing reaches it.',
    fix: 'Reconnect the repo in the map\'s issue-tracker settings. If the map is done with that repo, dismiss the finding.',
    findings: opts.forgeProblem ? [mapFinding(opts.forgeProblem.message)] : [],
    skipped: opts.forgeProblem === undefined ? 'repo connection not checked' : undefined,
  });

  // 20. blocker-without-question — a manual blocker nobody is asked
  // about. "Blocked" ended up meaning four things on Navy (21.10.2026): a
  // question for Dan that never reached his card, a person's next step,
  // a wait on another ticket, and a leftover. Only the first two need a
  // person, and only an ask reaches one; a wait on a ticket is a
  // dependency (it clears itself).
  //
  // Since flag_blocker takes a kind (19.11.2026) a blocker with one reaches
  // its person by itself (a question row, a re-check date), and one without
  // is classified an hour after it was set — so this finds only blockers
  // younger than an hour (and ones from before blockedAt, until the
  // one-time classification ran). A fleet worker's own note keeps its path:
  // the blocker row on Your steps and the worker's asks.
  rules.push({
    ruleId: 'blocker-without-question',
    severity: 'warn',
    title: 'Blocked, but nobody is asked',
    why: 'A blocker holds the ticket (and everything below it) out of the queue, but only an ask on the Questions card reaches a person — the text alone waits until someone happens to open the node.',
    fix: 'Give it a kind (flag_blocker, or the Block choices in the panel): a question → an ask on the card; a person\'s step → "For a person" (needs-human, the text becomes the next step); work only a session has the access for (ssh, a signed-in browser) → session; waiting on a party outside → external, re-checked on a date; waiting on another ticket → a dependency, no blocker. Left alone it is classified an hour after it was set.',
    findings: opts.openAskNodeIds
      ? scopedNodes
          .filter((n) => isUnkindedBlocker(n) && !isDone(n) && !opts.openAskNodeIds!.has(n.id))
          .map((n) => {
            const reason = n.blockedReason!.trim();
            return finding(n, `"${reason.length > 80 ? reason.slice(0, 77) + '…' : reason}"`, act('needs-human'));
          })
      : [],
    skipped: opts.openAskNodeIds ? undefined : 'no Questions card (map not in a fleet)',
  });

  // 21. hold-on-parent — a skip tag or blocker on an open parent holds its
  // whole subtree (core dispatchHold). Meant for "this epic waits", but the
  // count is invisible: a needs-human tag on the Navy security-audit
  // umbrella held all 18 findings overnight (21.10.2026).
  const openLeaves = scopedNodes.filter((n) => (n.childrenIds?.length ?? 0) === 0 && !isDone(n));
  // A parent that waits for approval (#492), is parked (#655) or is a session's (`session` tag) holds its subtree on purpose: not this finding.
  const holds = parentHolds(openLeaves, { nodeMap: nodeById, isDone: isDoneStatus }).filter(
    (h) => (h.tag !== null && h.tag !== PARKED_HOLD_TAG && h.tag !== SESSION_HOLD_TAG) || h.blockedReason !== null,
  );
  rules.push({
    ruleId: 'hold-on-parent',
    severity: 'warn',
    title: 'A tag or blocker on a parent holds every ticket below it',
    why: 'The pull queue skips the whole subtree of a parent tagged needs-human (or kira-skip …) or carrying a blocker — nothing on the tickets themselves says so.',
    fix: 'Put the tag or blocker on the tickets that really wait; remove it from the parent. Dismiss the finding when holding the whole subtree is intended.',
    findings: holds.flatMap((h) => {
      const parent = nodeById.get(h.id);
      if (!parent) return [];
      const why = h.tag ? `tag ${h.tag}` : 'a blocker';
      return [finding(parent, `${why} holds ${h.count} open ticket${h.count === 1 ? '' : 's'} below it`)];
    }),
  });

  // 22. misfiled-repo — a ticket naming the repo another map plans. The
  // fleet clones this map's repo for it: on 19.11.2026 four claude-fleet
  // tickets in the MindBlown map sent workers to the wrong repo.
  const misfiled = opts.misfiled;
  rules.push({
    ruleId: 'misfiled-repo',
    severity: 'warn',
    title: 'Tickets naming the repo another map plans',
    why: 'One map plans one repo: the fleet works a ticket in this map\'s repo, so a ticket for another repo sends a worker to the wrong code (or nowhere).',
    fix: 'Move it to the map that plans its repo. If it really belongs here, dismiss the finding and take the misfiled? tag off.',
    findings: misfiled
      ? openLeaves
          .filter((n) => misfiled.has(n.id))
          .map((n) => {
            const m = misfiled.get(n.id)!;
            return finding(n, `names ${m.repo}, which map "${m.suggestedMapName}" plans`, act('move-to-map'));
          })
      : [],
    skipped: misfiled ? undefined : 'the map plans no repo',
  });

  // 23. dependency-outside-product (Products 5/7) — a dependency into a map
  // that is not in this map's product. Accepted only inside a product, so
  // it is left over from a map leaving its product. It still holds the
  // ticket until that node is done, so it is listed, not deleted.
  const outsideDeps = opts.outsideProductDeps;
  const scopedIds = new Set(scopedNodes.map((n) => n.id));
  rules.push({
    ruleId: 'dependency-outside-product',
    severity: 'warn',
    title: 'Depends on a map outside its product',
    why: 'A dependency may point into another map only when both maps are in the same product. This one was made while they were; since then a map left the product. It still holds the ticket out of the queue until that node is done.',
    fix: 'Remove the dependency (remove_dependency), or put the map back into the product.',
    findings: outsideDeps
      ? [...outsideDeps]
          .filter(([id]) => scopedIds.has(id))
          .flatMap(([id, labels]) => {
            const n = nodeById.get(id);
            return n ? [finding(n, `depends on a map outside its product: ${labels.join(', ')}`)] : [];
          })
      : [],
    skipped: outsideDeps ? undefined : 'cross-map dependencies not checked',
  });

  // ── Apply dismissals ──
  const mutedRules = new Set(dismissals.filter((d) => d.nodeId == null).map((d) => d.ruleId));
  const nodeDismissals = new Set(
    dismissals.filter((d) => d.nodeId != null).map((d) => `${d.ruleId}:${d.nodeId}`),
  );

  const reports: LintRuleReport[] = rules.map((r) => {
    const ruleMuted = mutedRules.has(r.ruleId);
    const findings = r.findings.map((f) => ({
      ...f,
      dismissed: ruleMuted || (f.nodeId != null && nodeDismissals.has(`${r.ruleId}:${f.nodeId}`)),
    }));
    const dismissedCount = findings.filter((f) => f.dismissed).length;
    return {
      ...r,
      findings,
      dismissedCount,
      activeCount: findings.length - dismissedCount,
      ruleMuted,
    };
  });

  return {
    scopeLabel,
    scope: {
      ...(opts.nodeId ? { nodeId: opts.nodeId } : {}),
      ...(opts.versionId ? { versionId: opts.versionId } : {}),
      ...(opts.cycleId ? { cycleId: opts.cycleId } : {}),
    },
    warnCount: reports.filter((r) => r.severity === 'warn').reduce((s, r) => s + r.activeCount, 0),
    infoCount: reports.filter((r) => r.severity === 'info').reduce((s, r) => s + r.activeCount, 0),
    rules: reports,
  };
}
