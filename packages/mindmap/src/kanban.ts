/**
 * Kanban card rules shared by the desktop and mobile boards.
 *
 * ── Done groups ──
 * The Done column, split by when the work was finished: Today, This week
 * (since Monday, local time) and Earlier. A long-lived map's Done column
 * grows into hundreds of cards; what a reader wants from it is "what got
 * done today / this week", with the history one click away.
 *
 * Cards without a completedAt (imported already done) go to Earlier.
 * Within a group the most recently finished card comes first.
 *
 * ── No-status groups ── see groupByPriority.
 */

import {
  BLOCKED_TAG,
  buildIsDonePredicate,
  buildTodoIds,
  dispatchHold,
  dispatchSkipTag,
  effectiveVersionId,
  EPIC_HOLD_TAG,
  SESSION_HOLD_TAG,
  FLEET_CHECK_TAG,
  FLEET_FIX_TAG,
  holdTagPerson,
  hasBrief,
  matchesDispatchGate,
  parseGateEntry,
  PROPOSAL_TAG,
  sameFilesHolds,
  sameFilesText,
  stepNotYetDue,
  type BlockedBy,
  type ForeignPredecessor,
  type ForeignStepPredecessor,
  type Node,
  type NodeMap,
  type StatusDef,
} from '@mindblown/core';
import { localDateTime, localDay } from './localTime.js';

/**
 * Which column a leaf's card sits in: the workflow step its status names
 * (by id, or by name case-insensitively), or `null` for the no-status column.
 *
 * A leaf with no recognised status that reached 100 % goes to the first
 * done-category column — it is done by the shared `isLeafDone` rule
 * (viewScope.ts), and parking it under "no status" made a finished map look
 * full of open tickets. An explicit status always wins, so dragging such a
 * card back out of Done sticks instead of snapping back.
 */
export function kanbanColumnId(
  node: { status: string | null; percentComplete: number | null },
  workflow: readonly StatusDef[],
): string | null {
  if (node.status) {
    const status = node.status.toLowerCase();
    const match = workflow.find((s) => s.id === node.status || s.name.toLowerCase() === status);
    if (match) return match.id;
  }
  if ((node.percentComplete ?? 0) >= 100) {
    return workflow.find((s) => s.category === 'done')?.id ?? null;
  }
  return null;
}

/**
 * A cancelled ticket is off the board: a "cancelled" status the workflow
 * has no column for landed in Unset and counted as ready there (Navy,
 * 21.10.2026). A map whose workflow has a Cancelled column keeps showing it.
 */
export function hiddenFromBoard(
  node: { status: string | null; tags?: string[]; approval?: { state: string } | null },
  workflow: readonly StatusDef[],
): boolean {
  if (isUndecidedProposal(node)) return true;
  if (!node.status || !/^cancel+ed$/i.test(node.status)) return false;
  const status = node.status.toLowerCase();
  return !workflow.some((s) => s.id === node.status || s.name.toLowerCase() === status);
}

/**
 * A proposal (tagged `proposal`) stays off the board until it is accepted:
 * filed from the wiki with no status and no priority, open ones swelled
 * "No status" from 20 to 43 in one session (PM round, 03.12.2026). They are
 * decided on the wiki's Proposals pane; accepted, they come on as tickets.
 * A declined one never does.
 */
export function isUndecidedProposal(node: { tags?: string[]; approval?: { state: string } | null }): boolean {
  if (!(node.tags ?? []).some((t) => t.toLowerCase() === PROPOSAL_TAG)) return false;
  return node.approval?.state !== 'approved';
}

export type DoneGroupKey = 'today' | 'week' | 'earlier';

export interface DoneGroup<T> {
  key: DoneGroupKey;
  label: string;
  items: T[];
  /** Whether the group starts expanded — Earlier starts folded. */
  defaultOpen: boolean;
}

/** Local midnight today and local Monday 00:00 of this week, as epoch ms. */
export function doneGroupBounds(now: Date = new Date()): { todayStart: number; weekStart: number } {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const daysSinceMonday = (today.getDay() + 6) % 7;
  const monday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - daysSinceMonday);
  return { todayStart: today.getTime(), weekStart: monday.getTime() };
}

export function groupDone<T>(
  items: T[],
  completedAt: (item: T) => string | null | undefined,
  now: Date = new Date(),
): DoneGroup<T>[] {
  const { todayStart, weekStart } = doneGroupBounds(now);
  const at = (item: T): number => {
    const iso = completedAt(item);
    const t = iso ? Date.parse(iso) : NaN;
    return Number.isFinite(t) ? t : -Infinity;
  };
  const sorted = [...items].sort((a, b) => at(b) - at(a));
  const groups: DoneGroup<T>[] = [
    { key: 'today', label: 'Today', items: [], defaultOpen: true },
    { key: 'week', label: 'This week', items: [], defaultOpen: true },
    { key: 'earlier', label: 'Earlier', items: [], defaultOpen: false },
  ];
  for (const item of sorted) {
    const t = at(item);
    if (t >= todayStart) groups[0].items.push(item);
    else if (t >= weekStart) groups[1].items.push(item);
    else groups[2].items.push(item);
  }
  return groups;
}

// ── No-status groups ──

/**
 * The no-status column, split by priority. It holds whatever never got a
 * status — go-live decisions next to someday ideas — and grows into the
 * tallest column on the board. P0/P1 start open so the urgent ones stand
 * out; P2, P3 and unprioritised start folded. Empty groups are left out.
 */
export type PriorityGroupKey = 'P0' | 'P1' | 'P2' | 'P3' | 'none';

export interface PriorityGroup<T> {
  key: PriorityGroupKey;
  label: string;
  items: T[];
  defaultOpen: boolean;
}

export function groupByPriority<T>(
  items: T[],
  priority: (item: T) => string | null | undefined,
): PriorityGroup<T>[] {
  const groups: PriorityGroup<T>[] = [
    { key: 'P0', label: 'P0', items: [], defaultOpen: true },
    { key: 'P1', label: 'P1', items: [], defaultOpen: true },
    { key: 'P2', label: 'P2', items: [], defaultOpen: false },
    { key: 'P3', label: 'P3', items: [], defaultOpen: false },
    { key: 'none', label: 'No priority', items: [], defaultOpen: false },
  ];
  for (const item of items) {
    const p = priority(item);
    (groups.find((g) => g.key === p) ?? groups[4]).items.push(item);
  }
  return groups.filter((g) => g.items.length > 0);
}

// ── Started ──

/**
 * When work on an in-progress card began (node.startedAt): a short relative
 * label for the card ("started 3h ago", "started Oct 3" once older than two
 * weeks) and the exact local date and time for the hover title.
 * null when the node has no start on record.
 */
export function startedLabel(
  startedAt: string | null | undefined,
  now: Date = new Date(),
): { short: string; full: string } | null {
  const t = startedAt ? Date.parse(startedAt) : NaN;
  if (!Number.isFinite(t)) return null;
  const started = new Date(t);
  const minutes = Math.max(0, Math.floor((now.getTime() - t) / 60_000));
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const ago =
    minutes < 1 ? 'just now'
      : minutes < 60 ? `${minutes}m ago`
        : hours < 24 ? `${hours}h ago`
          : days < 14 ? `${days}d ago`
            : started.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  return { short: `started ${ago}`, full: `Started ${localDateTime(started)}` };
}

// ── Due ──

/**
 * A card's due date (node.dueDate). The column is a calendar date
 * ("2026-11-13"), not an instant: it reads as that same day in every zone —
 * parsed as UTC midnight it would show the day before west of Greenwich.
 * It is overdue once the viewer's own day is past it. A full timestamp (older
 * data) is read on the viewer's clock. null without a due date.
 */
export function dueLabel(
  dueDate: string | null | undefined,
  now: Date = new Date(),
): { short: string; full: string; overdue: boolean } | null {
  if (!dueDate) return null;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(dueDate)
    ? dueDate
    : Number.isFinite(Date.parse(dueDate)) ? localDay(new Date(dueDate)) : null;
  if (!day) return null;
  const [y, m, d] = day.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  const short = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  const full = `Due ${date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })} (end of day, your local time)`;
  return { short, full, overdue: day < localDay(now) };
}

// ── ETA ──

/**
 * The worker's own ETA on an in-progress card (node.expectedDoneAt): "ETA
 * 15:40" today, "ETA Oct 22, 15:40" on another day, "overdue 2h" once
 * past; the exact time with its zone for the hover title. All on the
 * viewer's clock — "today" ends at their midnight, not the server's.
 * null without an ETA.
 */
export function etaLabel(
  expectedDoneAt: string | null | undefined,
  now: Date = new Date(),
): { short: string; full: string; overdue: boolean } | null {
  const t = expectedDoneAt ? Date.parse(expectedDoneAt) : NaN;
  if (!Number.isFinite(t)) return null;
  const eta = new Date(t);
  const full = `ETA ${localDateTime(eta)}`;
  if (t < now.getTime()) {
    const minutes = Math.floor((now.getTime() - t) / 60_000);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);
    const late = minutes < 60 ? `${Math.max(1, minutes)}m` : hours < 24 ? `${hours}h` : `${days}d`;
    return { short: `overdue ${late}`, full, overdue: true };
  }
  const time = eta.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const sameDay = eta.toDateString() === now.toDateString();
  const day = sameDay ? '' : `${eta.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, `;
  return { short: `ETA ${day}${time}`, full, overdue: false };
}

// ── Took / planned ──

/** A span of minutes, compact: "45m", "2h 10m", "3h", "2d 4h". */
export function formatSpan(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${Math.max(1, m)}m`;
  const hours = Math.floor(m / 60);
  if (hours < 24) return m % 60 ? `${hours}h ${m % 60}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`;
}

function spanMinutes(from: string | null | undefined, to: string | null | undefined): number | null {
  const a = from ? Date.parse(from) : NaN;
  const b = to ? Date.parse(to) : NaN;
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return null;
  return (b - a) / 60_000;
}

/**
 * What the worker planned (startedAt → expectedDoneAt, its ETA) and, once
 * done, what it took (startedAt → completedAt): "planned 45m", "took 1h 10m".
 * `over` when it took longer than planned. Either side null when the
 * timestamps for it are missing.
 */
export function durationLabels(node: {
  startedAt: string | null | undefined;
  completedAt?: string | null | undefined;
  expectedDoneAt: string | null | undefined;
}): { took: string | null; planned: string | null; over: boolean } {
  const took = spanMinutes(node.startedAt, node.completedAt);
  const planned = spanMinutes(node.startedAt, node.expectedDoneAt);
  return {
    took: took == null ? null : `took ${formatSpan(took)}`,
    planned: planned == null ? null : `planned ${formatSpan(planned)}`,
    over: took != null && planned != null && took > planned,
  };
}

// ── Blocked ──

/**
 * What a card shows: a manual block, a hold for a person, a dependency
 * wait, or nothing.
 */
export type CardBlock = { kind: 'fleet' | 'blocked' | 'human' | 'waiting' | 'later' | 'files' | 'brief' | 'session'; detail: string } | null;

interface BlockableNode {
  status: string | null;
  blockedReason?: string | null;
  tags: string[];
  startDate?: string | null;
}

/**
 * Tickets held for a person, keyed by id, with the hover text: a skip tag
 * (needs-human, kira-skip …) on the ticket, or a skip tag or manual blocker
 * on an open parent — `dispatchHold`, the rule the pull queue skips by —
 * or a proposed / rejected approval stamp (#492). An epic leaf is held
 * too, but for the fleet, not for a person: left out. So is a node with no
 * stamp at all (the root, an optimistic stub before the server answers).
 * Nor is a person's step that cannot be done yet (core `stepNotYetDue`,
 * the rule the Questions card asks by): the card says Waiting or Later.
 * `foreign`: the map's predecessors in other maps (the map read's
 * foreignPredecessors) — a step waiting for an open one is not due either.
 */
export function personHolds(nodes: Node[], workflow: StatusDef[], now: Date = new Date(), foreign: ForeignPredecessor[] = []): Map<string, string> {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const ancestors = { nodeMap, isDone: buildIsDonePredicate(workflow), foreign: foreignStepOf(foreign) };
  const holds = new Map<string, string>();
  for (const n of nodes) {
    const text = personHold(n, ancestors, now)?.detail;
    if (text) holds.set(n.id, text);
  }
  return holds;
}

/** Another map's predecessors as core stepWaitingFor reads them. */
function foreignStepOf(foreign: ForeignPredecessor[]): ForeignStepPredecessor {
  const byId = new Map(foreign.map((f) => [f.id, f]));
  return (id) => {
    const f = byId.get(id);
    return f && { title: f.text, mapId: f.mapId, done: f.done };
  };
}

/** One node's `personHolds` entry, with the open ancestor that carries it (null = the ticket itself). */
function personHold(
  n: Node,
  ancestors: { nodeMap: NodeMap; isDone: (status: string | null) => boolean; foreign?: ForeignStepPredecessor },
  now: Date = new Date(),
): { detail: string; heldBy: { id: string; text: string } | null } | null {
  const hold = dispatchHold(n, ancestors);
  if (!hold) return null;
  // A session builds it (core SESSION_HOLD_TAG): held from the fleet, but for nobody.
  if (hold.tag === SESSION_HOLD_TAG) return null;
  if (hold.heldBy) {
    const why = hold.tag
      ? `is tagged ${hold.tag}`
      : hold.blockedReason
        ? `is blocked: ${hold.blockedReason.trim()}`
        : `is ${hold.approval} — waits for approval`;
    return { detail: `Needs a person: parent "${hold.heldBy.text}" ${why}`, heldBy: hold.heldBy };
  }
  if (hold.tag && hold.tag !== EPIC_HOLD_TAG) {
    // Only a real skip tag (not a park) and only with no approval hold of its own:
    // a proposed or rejected step still needs a person now.
    const notDue =
      dispatchSkipTag(n) !== null && !(hold.approval && n.approval) && stepNotYetDue(n, ancestors.nodeMap, now, ancestors.isDone, ancestors.foreign);
    if (notDue) return null;
    return { detail: `Needs a person: tagged ${hold.tag}`, heldBy: null };
  }
  if (hold.approval && n.approval) {
    return { detail: hold.approval === 'rejected' ? 'Rejected: the fleet will not run it' : 'Needs a person: waits for approval', heldBy: null };
  }
  return null;
}

/**
 * Who a person's hold waits on, by name: a `needs-<name>` tag on the ticket
 * or on an ancestor ("needs-dan" → "Dan"), the nearest first. Null when no
 * tag names anyone (needs-human, a proposed stamp) — then it is the map
 * owner's, who answers by default (BlockerInfo.answerer).
 */
export function holdPersonName(node: Pick<Node, 'tags' | 'parentId'>, nodeMap: NodeMap): string | null {
  const seen = new Set<string>();
  for (let n: Pick<Node, 'tags' | 'parentId'> | undefined = node; n; n = n.parentId ? nodeMap.get(n.parentId) : undefined) {
    for (const t of n.tags ?? []) {
      const person = holdTagPerson(t);
      if (person) return person;
    }
    if (!n.parentId || seen.has(n.parentId)) break;
    seen.add(n.parentId);
  }
  return null;
}

const firstName = (name: string): string => name.trim().split(/\s+/)[0] ?? '';

/**
 * The amber card badge (PM round, 03.12.2026): "NEEDS YOU" read as "needs
 * me" to every viewer. "Needs you" only when the viewer is the one it waits
 * on, "Needs Dan" when that is someone else we can name, "Needs a person"
 * otherwise. `named`: holdPersonName; `owner`: the map owner, who holds the
 * unnamed ones — `name` null while the member list is not loaded.
 */
export function needsLabel(
  named: string | null,
  viewer: { id: string; name: string } | null,
  owner: { id: string; name: string | null } | null,
): string {
  const viewerName = viewer ? firstName(viewer.name).toLowerCase() : null;
  if (named) return viewerName && named.toLowerCase() === viewerName ? 'Needs you' : `Needs ${named}`;
  if (owner && viewer && owner.id === viewer.id) return 'Needs you';
  if (owner?.name && firstName(owner.name)) return `Needs ${firstName(owner.name)}`;
  return 'Needs a person';
}

/**
 * A parent tagged as a person's step waits on its own open Finish-to-Start
 * predecessors (the stepNotYetDue rule). Core computeIsBlocked reads those
 * on leaves only, so without this the parent's detail view said neither
 * "Needs you" (personHold: not due yet) nor "Waiting on". Ids, [] otherwise.
 */
export function parentStepWaitsOn(node: Node, nodeMap: NodeMap, workflow: StatusDef[]): string[] {
  if (node.childrenIds.length === 0 || dispatchSkipTag(node) === null) return [];
  const isDone = buildIsDonePredicate(workflow);
  if (isDone(node.status)) return [];
  return (node.dependencies ?? [])
    .filter((dep) => stepNotYetDue({ dependencies: [dep], startDate: null }, nodeMap, new Date(), isDone))
    .map((dep) => dep.targetNodeId);
}

/**
 * What a ticket's detail view puts on top (#610): the things that hold it
 * for a person, each with the action that resolves it. Same rules as the
 * card badge (`cardBlockState`, `personHolds`), so the section shows when
 * — and only when — the card says Blocked, Needs you or Needs brief.
 *
 *   - approval: its own stamp is proposed → Approve / Edit & approve / Reject;
 *   - blocked: a manual blocker (reason, blocked tag or status) → Unblock;
 *     the reason, '' when only the tag or status says so;
 *   - brief: the pull queue refuses it for want of a brief → write one.
 *     Only when the description and links are known (not undefined —
 *     the mobile board loads nodes without them);
 *   - other: any other hold for a person (a skip tag, a parent's hold, a
 *     rejected stamp) — the reason, and the parent that carries it.
 *
 * Done work and a ticket the fleet already has back (Fleet fixing /
 * checking) wait on nobody. Open questions come from the asks inbox, not
 * from the node — the section fetches those itself.
 */
export interface NodeWaits {
  approval: boolean;
  blocked: string | null;
  brief: boolean;
  other: { detail: string; heldBy: { id: string; text: string } | null } | null;
}

export function nodeWaits(node: Node, nodes: Node[] | NodeMap, workflow: StatusDef[]): NodeWaits {
  const none: NodeWaits = { approval: false, blocked: null, brief: false, other: null };
  const isDone = buildIsDonePredicate(workflow);
  if (isDone(node.status)) return none;
  if (node.tags.includes(FLEET_FIX_TAG) || node.tags.includes(FLEET_CHECK_TAG)) return none;
  const nodeMap: NodeMap = nodes instanceof Map ? nodes : new Map(nodes.map((n) => [n.id, n]));
  const reason = (node.blockedReason ?? '').trim();
  const blocked = reason !== '' || node.tags.includes(BLOCKED_TAG) || (node.status ?? '').toLowerCase() === 'blocked' ? reason : null;
  const approval = node.approval?.state === 'proposed';
  const hold = personHold(node, { nodeMap, isDone });
  // The own proposed stamp has its buttons; a blocker held on the ticket itself is `blocked`.
  const other = hold && !(approval && !hold.heldBy) ? hold : null;
  const category = node.status ? (workflow.find((w) => w.id === node.status || w.name.toLowerCase() === node.status!.toLowerCase())?.category ?? null) : null;
  const slim = node as Partial<Node>;
  const brief = slim.description !== undefined && slim.externalLinks !== undefined && needsBriefOnBoard(node, category);
  return { approval, blocked, brief, other };
}

/** Nothing waits on a person: the detail view shows no extra section. */
export function nothingWaits(w: NodeWaits): boolean {
  return !w.approval && w.blocked === null && !w.brief && w.other === null;
}

/**
 * The Blocked panel's rule (core computeIsBlocked), so the board and the
 * panel always show the same set:
 *   - blocked: a blocked reason (manual), plus the two other markers the
 *     fleet's park path writes — the `blocked` tag and a status named
 *     "blocked";
 *   - human: held for a person (`personHolds`), passed in as its hover text;
 *   - waiting: a finish-to-start predecessor that is not 100% done;
 *   - later: outside the dispatch gate (`outsideGate`), passed in as its hover text;
 *   - files: waits for a ticket in flight on the same files (`sameFilesWaits`), passed in as its text;
 *   - session: tagged `session` — a Claude session builds it, the fleet stays off;
 *   - brief: no description and no linked issue (`needsBriefOnBoard`).
 * Done work is never shown as blocked.
 */
export function cardBlockState(
  node: BlockableNode,
  blockedBy: Pick<BlockedBy, 'manual' | 'predecessorIds'> | null | undefined,
  isDone: boolean,
  titleOf: (id: string) => string,
  personHold: string | null = null,
  laterNote: string | null = null,
  needsBrief = false,
  sameFilesNote: string | null = null,
): CardBlock {
  if (isDone) return null;
  // Handed back with "Fleet can fix it" (mindblown#539/#540): the fleet has
  // it, not a person — until the worker reports back.
  if (node.tags.includes(FLEET_FIX_TAG)) return { kind: 'fleet', detail: 'Fleet fixing — the worker reworks its PR (CI log or conflict); it merges once CI is green' };
  if (node.tags.includes(FLEET_CHECK_TAG)) {
    const reason = (node.blockedReason ?? '').trim();
    return { kind: 'fleet', detail: `Fleet checking — next in the queue, to get past: ${reason || 'its blocker'}` };
  }
  const manual =
    Boolean(blockedBy?.manual) ||
    (node.blockedReason ?? '').trim() !== '' ||
    node.tags.includes(BLOCKED_TAG) ||
    (node.status ?? '').toLowerCase() === 'blocked';
  if (manual) {
    const reason = (node.blockedReason ?? '').trim();
    return { kind: 'blocked', detail: reason ? `Blocked: ${reason}` : 'Blocked' };
  }
  if (personHold) return { kind: 'human', detail: personHold };
  const preds = blockedBy?.predecessorIds ?? [];
  if (preds.length > 0) {
    return { kind: 'waiting', detail: `Waiting on: ${preds.map(titleOf).join(', ')}` };
  }
  if (laterNote) return { kind: 'later', detail: laterNote };
  if (sameFilesNote) return { kind: 'files', detail: sameFilesNote };
  // A person's step whose start date is ahead (personHolds left it out): planned, not due.
  if (node.startDate && Date.parse(node.startDate) > Date.now() && dispatchSkipTag(node) !== null) {
    return { kind: 'later', detail: `A person's step, due from ${node.startDate.slice(0, 10)}` };
  }
  if (node.tags.some((t) => t.toLowerCase() === SESSION_HOLD_TAG)) {
    return { kind: 'session', detail: 'A session builds it — the fleet stays off. Remove the session tag to hand it to the fleet' };
  }
  if (needsBrief) return { kind: 'brief', detail: NEEDS_BRIEF_NOTE };
  return null;
}

const NEEDS_BRIEF_NOTE = 'Needs a brief — no description, no linked issue and a short title, so the fleet will not take it';

/**
 * An open ticket the pull queue refuses for want of a brief (core
 * `hasBrief`): no description, no linked issue, a short title. Only in a todo-category or
 * the no-status column — running work already has its worker. Needs the
 * full node: a board loaded with `?omit=description` (mobile) cannot tell.
 */
export function needsBriefOnBoard(
  node: Pick<Node, 'text' | 'description' | 'externalLinks'>,
  columnCategory: string | null,
): boolean {
  if (columnCategory !== null && columnCategory !== 'todo') return false;
  return !hasBrief(node);
}

/**
 * Open tickets the fleet holds back because a ticket in flight changes the
 * same files (core `sameFilesHolds` — the pull's and ready_nodes' own
 * predicate), keyed by id, with the card text: `Waits for "<ticket>": same
 * files (<areas>)`. Only todo-category or no-status leaves, unclaimed, held
 * for no person. Nothing when the map's `holdSameFiles` is off.
 */
export function sameFilesWaits(nodes: Node[], workflow: StatusDef[], enabled: boolean, now: Date = new Date()): Map<string, string> {
  const out = new Map<string, string>();
  if (!enabled) return out;
  const hold = sameFilesHolds(nodes, { workflow, enabled, now });
  const nodeMap = new Map(nodes.map((n) => [n.id, n])) as NodeMap;
  const ancestors = { nodeMap, isDone: buildIsDonePredicate(workflow) };
  const todoIds = buildTodoIds(workflow);
  const hasChild = new Set(nodes.map((n) => n.parentId).filter((p): p is string => p !== null));
  for (const n of nodes) {
    if (n.parentId === null || hasChild.has(n.id) || n.claimedBySession !== null) continue;
    if (n.status !== null && !todoIds.has(n.status)) continue;
    if (dispatchHold(n, ancestors) !== null) continue;
    const h = hold(n);
    if (h) {
      const text = sameFilesText(h);
      out.set(n.id, text.charAt(0).toUpperCase() + text.slice(1));
    }
  }
  return out;
}

/**
 * Open tickets the fleet will not take because the map's dispatch gate
 * fences them out — a later version, or no version while the gate names
 * one (21.10.2026: Navy's Unset and V3/V4 cards looked ready, the fleet sat
 * idle). Keyed by id, with the hover text. Only todo-category or no-status
 * tickets: the gate decides what is pulled, not what is already running.
 * An empty gate fences nothing.
 */
export function outsideGate(
  nodes: Node[],
  gate: readonly string[],
  workflow: StatusDef[],
  versionName: (id: string) => string | null = () => null,
): Map<string, string> {
  const out = new Map<string, string>();
  if (gate.length === 0) return out;
  const nodeMap = new Map(nodes.map((n) => [n.id, n])) as NodeMap;
  const todoIds = buildTodoIds(workflow);
  const term = (t: string): string => {
    const p = parseGateEntry(t);
    return p.kind === 'bugs' ? 'bugs' : p.kind === 'version' ? (versionName(p.versionId) ?? 'a version') : t;
  };
  const takes = gate
    .map((g) => {
      const p = parseGateEntry(g);
      return p.kind === 'any' ? p.options.map((o) => term(o.raw)).join(', ') : term(g);
    })
    .join(' and ');
  for (const n of nodes) {
    if (n.parentId === null || n.childrenIds.length > 0) continue;
    if (n.status !== null && !todoIds.has(n.status)) continue;
    if (matchesDispatchGate(n, [...gate], nodeMap)) continue;
    const v = effectiveVersionId(n.id, nodeMap);
    const is = v ? (versionName(v) ?? 'another version') : 'in no version';
    out.set(n.id, `Later — the fleet takes ${takes}; this ticket is ${is}`);
  }
  return out;
}
