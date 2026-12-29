/**
 * Pull-queue predicates shared by the server (get_next_ticket) and the
 * mindmap client (Dispatch card in the PM cockpit).
 *
 * The client renders "what would the fleet pull right now?" from the map it
 * already holds, so it must apply exactly the fence the server applies —
 * a second, slightly different reading of the gate would show a healthy
 * queue while every satellite gets `reason: empty`, or the reverse. Same
 * reason the PR gates moved into core: one predicate, two consumers.
 * `selectPullCandidates` (server) builds on `pullableNodes`, `matchesDispatchGate`
 * and `hasBrief` from here; `dispatchQueueSnapshot` is the read-only view.
 *
 * Vocabulary is deliberately tiny: `version:<versionId>` and `type:bug`.
 * Unknown entries match NOTHING (fail-closed): a typo in the gate empties
 * the queue loudly instead of silently opening the fence.
 */
import { isParkedByTag } from './parked.js';
import type { ApprovalState, Node, PhaseDef, StatusDef } from './types.js';
import { isForgeLink } from './types.js';
import { effectiveVersionId } from './versions.js';
import { isReady, type ForeignDone } from './dependencies.js';
import { MISFILED_TAG } from './misfiled.js';
import { isReviewCorrection, isReviewStep } from './review.js';
import { buildIsDonePredicate, buildInProgressIds, buildTodoIds } from './statusWorkflow.js';
import { proseMirrorToPlainText } from './richtext.js';
import { fileOverlap } from './fileScopes.js';

/**
 * What the pull's predicates read of a node. The server's pull loads only
 * these columns: a predicate that needs another field adds it here, and the
 * server's column list stops compiling until it loads it.
 */
export type DispatchNode = Pick<
  Node,
  | 'id'
  | 'parentId'
  | 'childrenIds'
  | 'text'
  | 'description'
  | 'externalLinks'
  | 'status'
  | 'priority'
  | 'tags'
  | 'parked'
  | 'approval'
  | 'blockedReason'
  | 'blockedAt'
  | 'dependencies'
  | 'versionId'
  | 'phaseId'
  | 'scopes'
  | 'linkedPr'
  | 'claimedBySession'
  | 'claimedAt'
  | 'startedAt'
  | 'createdAt'
>;
type DispatchNodeMap = ReadonlyMap<string, DispatchNode>;

/** Default ranking when `dispatchPolicy` is empty. */
export const DEFAULT_DISPATCH_POLICY = ['bugs', 'priority', 'age'];

/**
 * The default on a map planned in milestones (#675): within bugs and
 * priority, the earlier milestone's tickets go out first.
 */
export const PHASED_DISPATCH_POLICY = ['bugs', 'priority', 'milestone', 'age'];

const MILESTONE_TITLE = /^\s*(m\d+\b|milestone\b|phase\b|stage\b|step\b)/i;

/**
 * Whether the root's children read as milestones ("M1 test VM", "Phase 2 —
 * pilot", …): at least two of them do, and at least half. Usually the
 * root's children are functional areas (the map is organised by *what*,
 * not *when*), and ranking by them would be noise.
 */
export function hasMilestoneRoots(nodes: readonly Pick<Node, 'id' | 'parentId' | 'text' | 'childrenIds'>[]): boolean {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  return nodes
    .filter((n) => n.parentId === null)
    .some((root) => {
      const kids = root.childrenIds.map((id) => byId.get(id)).filter((k) => k !== undefined);
      const shaped = kids.filter((k) => MILESTONE_TITLE.test(k.text ?? '')).length;
      return shaped >= 2 && shaped * 2 >= kids.length;
    });
}

/**
 * What an empty `dispatchPolicy` sorts by on this map: with `milestone`
 * when the map has phases or milestone-shaped root children
 * (`hasMilestoneRoots`), else bugs › priority › age.
 */
export function defaultDispatchPolicy(
  phases: readonly PhaseDef[] | null | undefined,
  nodes: readonly Pick<Node, 'id' | 'parentId' | 'text' | 'childrenIds'>[] = [],
): string[] {
  const planned = (phases ?? []).length > 0 || hasMilestoneRoots(nodes);
  return [...(planned ? PHASED_DISPATCH_POLICY : DEFAULT_DISPATCH_POLICY)];
}

/** Every FIXED key `dispatchPolicy` understands, in the order the UI offers
 *  them. The one parametric key (`mix:bugs=<N>`, below) is deliberately not
 *  in this list — it is not a chip the UI toggles but a valued entry with
 *  its own control, and every consumer that iterates "the plain keys"
 *  (chip pickers, per-key comparators) must not see it. */
export const DISPATCH_POLICY_KEYS = ['bugs', 'size', 'priority', 'milestone', 'age'] as const;
export type DispatchPolicyKey = (typeof DISPATCH_POLICY_KEYS)[number];

/** Prefix of the one parametric policy entry, `mix:bugs=<N>`. */
export const MIX_BUGS_PREFIX = 'mix:bugs=';
/** The full valid shape: integer N in 0–100, no leading zeros, no signs. */
export const MIX_BUGS_REGEX = /^mix:bugs=(100|[1-9]?[0-9])$/;

/**
 * Parse the `mix:bugs=<N>` entry out of a dispatchPolicy — the ONE shared
 * reading of the parametric key (server weave, cockpit control, MCP schema
 * all lean on this file so no second parser can drift).
 *
 * Returns the FIRST valid entry's ratio, or null when none is present.
 * Invalid shapes (`mix:bugs=101`, `mix:bugs=x`, `mix:bugs=`) are simply
 * not matched — downstream they behave like any unknown policy key:
 * inert in the sort, rejected at the tool layer.
 */
export function parseMixBugs(policy: string[]): { ratio: number } | null {
  for (const entry of policy) {
    const m = MIX_BUGS_REGEX.exec(entry);
    if (m) return { ratio: Number(m[1]) };
  }
  return null;
}

/** Tag auto-applied to ready nodes the pull queue refuses to hand out. */
export const NEEDS_BRIEF_TAG = 'needs-brief';

/** Gate entry that fences the queue to bug-tagged tickets. */
export const GATE_BUGS_ONLY = 'type:bug';
export const GATE_VERSION_PREFIX = 'version:';
/**
 * Gate entry that fences the queue to the current milestone (#675): only the
 * earliest milestone with work an agent can do is handed out
 * (`milestoneFence`). A standalone entry — not a term inside an `|` entry.
 */
export const GATE_MILESTONE_CURRENT = 'milestone:current';

/** Bug detection for gate/policy purposes: node carries the "bug" or
 *  "type:bug" tag, case-insensitive (node.tags mirrors GitHub labels, and
 *  the label mirror writes `type:bug`, so both spellings must count). */
export function isBugNode(node: Pick<Node, 'tags'>): boolean {
  return node.tags.some((t) => {
    const tag = t.toLowerCase();
    return tag === 'bug' || tag === 'type:bug';
  });
}

/**
 * A title this long is a request in itself, not a label: "Done tickets
 * should show how long they needed …" (28.10.2026) was typed in the app
 * as a title alone and refused as briefless. The worker prompt carries the
 * title on its Ticket line, so the text reaches the agent either way.
 */
export const TITLE_BRIEF_MIN_WORDS = 10;

/**
 * Empty-brief guard: a ticket is dispatchable only if the worker gets a
 * self-contained brief — a non-empty description, a linked GitHub
 * issue it can read (inbound sync copies issue bodies into the
 * description, so a linked node normally carries the text locally too),
 * or a title of at least TITLE_BRIEF_MIN_WORDS words.
 * This is the predicate; the `needs-brief` TAG is only the trace the pull
 * leaves behind and is never removed when a brief is added later.
 */
export function hasBrief(node: Pick<Node, 'text' | 'description' | 'externalLinks'>): boolean {
  if (proseMirrorToPlainText(node.description).trim() !== '') return true;
  if ((node.text ?? '').trim().split(/\s+/).filter(Boolean).length >= TITLE_BRIEF_MIN_WORDS) return true;
  return node.externalLinks.some((l) => isForgeLink(l));
}

/** Tag the fleet's give-up path (blocked.sh) sets next to status=blocked + blockedReason. */
export const BLOCKED_TAG = 'blocked';

/**
 * "Fleet can fix it" on a worker's red-CI or merge-conflict blocker: the
 * worker that holds the claim runs its agent on the PR branch again, then
 * drops the tag (claude-fleet fleet-worker fix_pr).
 */
export const FLEET_FIX_TAG = 'fleet-fix';

/**
 * The note a fleet worker writes on a claim it keeps while its PR waits on
 * a person (red CI, a conflict, no CI, a refused merge). Session ids have no
 * spaces. Server SQL twin: db/fleets `holdsCapSlotSql`.
 */
export const WORKER_WAIT_NOTE = /^Fleet worker [^ ]+: /;

/**
 * A claim that uses up the map's / fleet's cap. The one exception: the
 * worker's own wait note on its PR, with no fix asked for — the worker
 * follows the PR but runs no agent, so the slot is free for the next
 * ticket. Every other blocker still counts: a person's Stop lands while the
 * agent runs, and a fix run (fleet-fix / fleet-check tag) is an agent.
 */
export function holdsCapSlot(node: Pick<Node, 'claimedBySession' | 'blockedReason' | 'tags'>): boolean {
  if (node.claimedBySession === null) return false;
  const waiting =
    WORKER_WAIT_NOTE.test((node.blockedReason ?? '').trim()) && !node.tags.includes(FLEET_FIX_TAG) && !node.tags.includes(FLEET_CHECK_TAG);
  return !waiting;
}

/** A blocker the fleet worker wrote about its own PR that an agent can work on: red CI, a merge conflict. */
export function fleetCanFix(blockedReason: string | null | undefined): boolean {
  return /^Fleet worker \S+: (CI failed on PR #\d+|PR #\d+ has merge conflicts)/.test((blockedReason ?? '').trim());
}

/**
 * "Fleet can fix it" on any other blocker: the queue hands the ticket out
 * again ahead of the rest, gate and blocker notwithstanding, with the
 * blocker in the brief — the agent gets past it or writes down what a
 * person must do (server orchestration claimFromMap, fleet-worker check).
 */
export const FLEET_CHECK_TAG = 'fleet-check';

/**
 * Tags only MindBlown sets and only MindBlown (the fleet worker) drops.
 * The inbound label mirror never adds or removes them — the node's own
 * value wins — so a failed outbound label write (Gitea 409, 19.11.2026)
 * can't make the next label sync strip "Fleet can fix it" before the
 * worker saw it, and a stale label left on the issue can't re-arm it.
 */
export const MINDBLOWN_LOCAL_TAGS: readonly string[] = [FLEET_FIX_TAG, FLEET_CHECK_TAG, MISFILED_TAG];

/**
 * Which fix "Fleet can fix it" means: the worker's red-CI / conflict note →
 * the worker reworks its PR; else a check run. Not the MindBlown claim: the
 * worker follows its PR from its own claim file, and the node's claim can
 * be gone (released, swept) while it does — on 22.10.2026 three such PRs
 * were sent to the queue as fresh check runs, one of them over its open PR.
 */
export function fleetFixAction(blockedReason: string | null | undefined): 'fleet-fix' | 'fleet-check' {
  return fleetCanFix(blockedReason) ? 'fleet-fix' : 'fleet-check';
}

export interface UnblockPlan {
  /** New status, or undefined when the status stays as it is. */
  status?: string | null;
  /** Tags to remove — empty when the node never carried the blocked tag. */
  tagsRemove: string[];
}

/**
 * What "release this ticket back to the queue" writes, given the node and
 * the map's workflow. Three fields latch a parked ticket out of the pull
 * queue (status, blockedReason, tag); undoing one of them leaves it stuck
 * and invisible — the old clear_blocker did exactly that.
 *
 * Status rule: back to the workflow's first todo status (null when the
 * map has none — null is the todo category too) for `blocked` (not a
 * workflow status), null, and any workflow status outside `done` — an
 * in_progress ticket whose worker gave up is re-queued too, the queue is
 * where it gets picked up again. Left alone: done (finished work is never
 * re-opened), a status id the workflow does not know other than `blocked`
 * (e.g. a legacy `cancelled` on a map without it — no guessing), and a
 * node that is STILL CLAIMED: a PM click must not pull the ticket from
 * under a running worker, and a claimed node is not pullable anyway, so a
 * status flip would only lie about "pullable again". blocked.sh releases
 * its own claim before it stops, so the fleet path never hits this.
 */
export function planUnblock(
  node: Pick<Node, 'status' | 'tags' | 'claimedBySession'>,
  workflow: StatusDef[],
): UnblockPlan {
  const tagsRemove = node.tags.includes(BLOCKED_TAG) ? [BLOCKED_TAG] : [];
  const current = node.status;
  const def =
    current === null
      ? undefined
      : workflow.find((s) => s.id === current || s.name.toLowerCase() === current.toLowerCase());
  if (def?.category === 'done') return { tagsRemove };
  if (node.claimedBySession) return { tagsRemove };
  if (def === undefined && current !== null && current !== BLOCKED_TAG) return { tagsRemove };
  const target = workflow.find((s) => s.category === 'todo')?.id ?? null;
  if (current === target) return { tagsRemove };
  return { status: target, tagsRemove };
}

/** Separates the alternatives of one OR-entry: `type:bug|version:<id>`. */
export const GATE_OR = '|';

export type GateTerm =
  | { kind: 'version'; raw: string; versionId: string }
  | { kind: 'bugs'; raw: string };

export type GateEntry =
  | GateTerm
  /** Any one of `options` (#265) — e.g. "bugs, or the release". */
  | { kind: 'any'; raw: string; options: GateTerm[] }
  /** `milestone:current` (#675) — applied by `milestoneFence`, not per node. */
  | { kind: 'milestone'; raw: string }
  | { kind: 'unknown'; raw: string };

/**
 * Classify each gate entry so a UI can render/validate it.
 *
 * Entries AND together; inside one entry, `|` ORs its terms (#265). That is
 * how "bugs first, the release as fallback" is said: gate
 * `["type:bug|version:X"]` + policy `bugs` first — bugs from anywhere get
 * first refusal, the release takes the remaining capacity, and nothing else
 * leaks in. An OR-entry with any term the server cannot read is unknown as
 * a whole (fail-closed, like any other unknown entry).
 */
export function parseGateEntry(raw: string): GateEntry {
  if (raw === GATE_MILESTONE_CURRENT) return { kind: 'milestone', raw };
  if (raw.includes(GATE_OR)) {
    const options = raw.split(GATE_OR).map(parseGateTerm);
    if (options.length < 2 || options.some((o) => o === null)) return { kind: 'unknown', raw };
    return { kind: 'any', raw, options: options as GateTerm[] };
  }
  return parseGateTerm(raw) ?? { kind: 'unknown', raw };
}

function parseGateTerm(raw: string): GateTerm | null {
  if (raw === GATE_BUGS_ONLY) return { kind: 'bugs', raw };
  if (raw.startsWith(GATE_VERSION_PREFIX) && raw.length > GATE_VERSION_PREFIX.length) {
    return { kind: 'version', raw, versionId: raw.slice(GATE_VERSION_PREFIX.length) };
  }
  return null;
}

/** Every version id a gate names, inside OR-entries too. */
export function gateVersionIds(gate: string[]): string[] {
  return gate.flatMap((g) => {
    const p = parseGateEntry(g);
    if (p.kind === 'version') return [p.versionId];
    if (p.kind === 'any') return p.options.flatMap((o) => (o.kind === 'version' ? [o.versionId] : []));
    return [];
  });
}

/**
 * AND-filter over the map's dispatchGate; an entry with `|` matches when any
 * of its terms does (#265). Empty gate = no fence. `version:` matches the
 * node's EFFECTIVE version (own or inherited from the nearest versioned
 * ancestor), not only `node.versionId`. `milestone:current` passes here:
 * which milestone is current depends on the whole map, so `milestoneFence`
 * applies it on top.
 */
export function matchesDispatchGate(node: DispatchNode, gate: string[], nodeMap: DispatchNodeMap): boolean {
  return missedGateEntries(node, gate, nodeMap).length === 0;
}

/**
 * The gate entries a node fails, in gate order — the reason it is outside
 * the gate (ready_nodes' "Outside the dispatch gate"). Empty = inside.
 */
export function missedGateEntries(node: DispatchNode, gate: string[], nodeMap: DispatchNodeMap): string[] {
  const term = (t: GateTerm): boolean =>
    t.kind === 'bugs' ? isBugNode(node) : effectiveVersionId(node.id, nodeMap) === t.versionId;
  return gate.filter((entry) => {
    const parsed = parseGateEntry(entry);
    if (parsed.kind === 'any') return !parsed.options.some(term);
    if (parsed.kind === 'unknown') return true;
    if (parsed.kind === 'milestone') return false;
    return !term(parsed);
  });
}

/**
 * The pullable set BEFORE the gate: a non-root LEAF in a todo status (or
 * no status), unclaimed, with every dependency predecessor done. The
 * server's `selectPullCandidates` starts from exactly this set.
 *
 * Leaves only, same rule as ready_nodes (#323): a node with children is a
 * container — its children are the work. The pull handed out an untagged
 * container ("Phase 2.5: Make it fun", 25.10.2026); the worker could only
 * flag a blocker on it, which held its whole subtree and emptied the queue.
 * "Has children" is read from `parentId` of the nodes passed in, so a
 * deleted child (not in the list) does not keep its parent a container.
 *
 * A leaf filed less than JUST_FILED_GRACE_MS ago is not pullable yet: it
 * is returned in `justFiled` instead (03.12.2026 — the fleet pulled an epic
 * and its tickets in the minute between create_node and the children and
 * dependencies that followed). Only the leaf's own `createdAt` counts.
 *
 * `foreignDone`: predecessors in another map of the product (the server
 * reads them) — see `isReady`.
 */
export function pullableNodes<N extends DispatchNode>(
  nodes: N[],
  workflow: StatusDef[],
  now: Date = new Date(),
  foreignDone?: ForeignDone,
): { pullable: N[]; nodeMap: Map<string, N>; justFiled: N[] } {
  const isDone = buildIsDonePredicate(workflow);
  const todoIds = buildTodoIds(workflow);
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const hasChild = new Set(nodes.map((n) => n.parentId).filter((p): p is string => p !== null));
  const open = nodes.filter(
    (n) =>
      n.parentId !== null &&
      !hasChild.has(n.id) &&
      (n.status === null || todoIds.has(n.status)) &&
      n.claimedBySession === null &&
      isReady(n, nodeMap, isDone, foreignDone),
  );
  const pullable = open.filter((n) => justFiledWaitMs(n, now) === 0);
  const justFiled = open.filter((n) => justFiledWaitMs(n, now) > 0);
  return { pullable, nodeMap, justFiled };
}

/**
 * How long a just-filed leaf stays out of the pull: whoever files a ticket
 * set gets this long to add the children and dependencies before the fleet
 * can take any of it. A constant on purpose — no per-map knob.
 */
export const JUST_FILED_GRACE_MS = 2 * 60_000;

/** Milliseconds until a node is past the just-filed grace; 0 = past it (or no readable `createdAt`). */
export function justFiledWaitMs(node: Pick<Node, 'createdAt'>, now: Date = new Date()): number {
  const created = Date.parse(node.createdAt ?? '');
  if (!Number.isFinite(created)) return 0;
  return Math.max(0, created + JUST_FILED_GRACE_MS - now.getTime());
}

/**
 * Tags that mark a ticket as NOT agent-actionable (#266) — the pre-Leidang
 * Kira dispatcher's SKIP_LABELS plus `needs-human`. A ticket carrying one
 * is never granted by get_next_ticket: it needs a person (a token scope, a
 * decision, credentials), and every worker turn spent on it came back
 * blocked. Case-insensitive. `misfiled?` (core misfiled.ts): the ticket
 * names another map's repo — held until it is moved or a person confirms.
 */
export const DISPATCH_SKIP_TAGS = ['kira-skip', 'needs-human', 'needs-daniel-input', 'needs-rita-review', MISFILED_TAG] as const;

/**
 * Any other `needs-<name>` tag holds the ticket for that person too
 * (19.11.2026): "Test live: …" tickets tagged `needs-dan` were held only by
 * their missing brief, so a drafted brief would have handed them to the
 * fleet. `needs-brief` is not a person — it is the pull's own trace.
 */
const PERSON_HOLD_TAG = /^needs-([a-z0-9][a-z0-9_]*)(?:-[a-z0-9_-]+)?$/;

/** The person a `needs-<name>` hold tag names ("needs-dan" → "Dan"), or null — null for needs-human and the fixed list. */
export function holdTagPerson(tag: string): string | null {
  const t = tag.toLowerCase();
  if (t === NEEDS_BRIEF_TAG || (DISPATCH_SKIP_TAGS as readonly string[]).includes(t)) return null;
  const m = PERSON_HOLD_TAG.exec(t);
  return m ? m[1].charAt(0).toUpperCase() + m[1].slice(1) : null;
}

/** A tag that holds a ticket for a person: the fixed list, or `needs-<name>`. Case-insensitive. */
export function isDispatchSkipTag(tag: string): boolean {
  return (DISPATCH_SKIP_TAGS as readonly string[]).includes(tag.toLowerCase()) || holdTagPerson(tag) !== null;
}

/** `needs-<field>` tags the housekeeping sweeps set: a field to fill in, not a person's name. */
const BOOKKEEPING_TAGS: readonly string[] = ['needs-version', 'needs-priority'];

/**
 * A hold tag whose ticket must say what the person has to do ("Next step",
 * "Done means" — stepText.ts) when it is added. The housekeeping tags hold a
 * ticket too, but nobody can write a step for them.
 */
export function isPersonStepTag(tag: string): boolean {
  return isDispatchSkipTag(tag) && !BOOKKEEPING_TAGS.includes(tag.toLowerCase());
}

/** The skip tag a node carries, or null — the first match, as written on the node. */
export function dispatchSkipTag(node: Pick<Node, 'tags'>): string | null {
  // `?? []`: lint and test fixtures build nodes without tags.
  return (node.tags ?? []).find(isDispatchSkipTag) ?? null;
}

/** The tag a parked branch is held under (#655) — it shows where a skip tag would. */
export const PARKED_HOLD_TAG = 'parked';

/**
 * A session does this ticket itself (30.11.2026): a Claude session that files
 * an issue it means to build tags it `session` (`gh issue create --label
 * session`), so the fleet never races it (#582, #586/#587). Held like a
 * parked branch — the ticket and its subtree — but for nobody: not a
 * person's step, not stalled. Remove the tag to hand the ticket to the fleet.
 */
export const SESSION_HOLD_TAG = 'session';

/** Whether a node carries the `session` tag. Case-insensitive. */
export function isSessionHeld(node: Pick<Node, 'tags'>): boolean {
  return (node.tags ?? []).some((t) => t.toLowerCase() === SESSION_HOLD_TAG);
}

/** The tag an epic leaf is held under (it shows where a skip tag would). */
export const EPIC_HOLD_TAG = 'epic';

const EPIC_TAGS = new Set(['epic', 'type:epic']);
// "#482 Epic: …", "Epic – …", "[EPIC] Source & Ingestion", "epic(compliance): …".
// Needs the colon, dash or brackets: "epic (danielhaas/epic)" is a repo name,
// not an epic — a scope must touch "epic" with no space.
const EPIC_TITLE = /^\s*(#\d+\s+)?(\[epic\]|epic(\([^)]*\))?!?\s*[:\-–—])/i;

/**
 * An epic sitting in the map as a leaf: its work lives in other issues or
 * sub-issues, not in the node. The pull handed #482 to an agent as if it
 * were a ticket (20.10.2026). Tag `epic` / `type:epic`, or a title that
 * starts with "Epic:", "epic(scope):" or "[EPIC]".
 */
export function isEpicLeaf(node: Pick<Node, 'tags' | 'text'>): boolean {
  return (node.tags ?? []).some((t) => EPIC_TAGS.has(t.toLowerCase())) || EPIC_TITLE.test(node.text ?? '');
}

/** Why a ticket waits for a person: a skip tag, a manual blocker, a missing approval, or several. */
export interface DispatchHold {
  tag: string | null;
  blockedReason: string | null;
  /** Not approved (#492): `proposed` waits for a trusted person, `rejected` stays out. null = approved. */
  approval: Exclude<ApprovalState, 'approved'> | null;
  /** The open ancestor that carries the hold, or null when it is on the ticket itself. */
  heldBy: { id: string; text: string } | null;
}

type HoldFields = Pick<Node, 'tags' | 'blockedReason' | 'approval' | 'parked'>;

/**
 * `self`: the ticket must carry an approved stamp, and no stamp waits like
 * `proposed` (fail-closed, #492). An ancestor holds only with an explicit
 * proposed or rejected stamp: the map root carries none.
 */
function ownHold(node: HoldFields, self: boolean): Omit<DispatchHold, 'heldBy'> | null {
  // A parked branch (#655) is "later": held like a skip tag, on the node and its subtree.
  // The tag `parked` holds the ticket it is on, not its subtree (isParkedByTag).
  // A `session` tag: a session builds it, the fleet stays off (SESSION_HOLD_TAG).
  const tag =
    dispatchSkipTag(node) ?? (node.parked === true || (self && isParkedByTag(node)) ? PARKED_HOLD_TAG : isSessionHeld(node) ? SESSION_HOLD_TAG : null);
  const blockedReason = node.blockedReason?.trim() ? node.blockedReason : null;
  const state = node.approval?.state ?? (self ? 'proposed' : 'approved');
  const approval = state === 'approved' ? null : state;
  return tag === null && blockedReason === null && approval === null ? null : { tag, blockedReason, approval };
}

/**
 * Whether a ticket is held for a person, or null when an agent may take it.
 * A skip tag (#266) or a manual blocker (`blockedReason`, set by
 * flag_blocker / the Blocked panel) — a flagged ticket keeps its todo
 * status, so without this the queue handed "waiting on Dan" straight to a
 * worker. Shared by get_next_ticket, ready_nodes and the Dispatch card.
 *
 * With `ancestors`, a hold on an OPEN ancestor holds the whole subtree: an
 * epic waiting on a decision makes its sub-tickets just as stuck. A done
 * ancestor's leftover reason does not count — it would silently freeze
 * every ticket added under it later (plan-lint flags that text instead).
 * The nearest holding ancestor wins.
 *
 * An epic leaf (`isEpicLeaf`) is held too, under the tag `epic`, but only
 * on the ticket itself: an epic ancestor with children is the normal tree
 * shape, and its sub-tickets are the work.
 *
 * A review step's own skip tag does not hold the corrections its reviewer
 * filed under it (review.ts): the step waits for them, not they for it.
 *
 * The approval gate (#492): the ticket runs only with an `approved` stamp,
 * and a proposed or rejected open ancestor holds its subtree.
 */
export function dispatchHold(
  node: HoldFields & { parentId?: string | null; text?: string },
  ancestors?: { nodeMap: DispatchNodeMap; isDone: (status: string | null) => boolean },
): DispatchHold | null {
  const own =
    ownHold(node, true) ??
    (isEpicLeaf({ tags: node.tags, text: node.text ?? '' }) ? { tag: EPIC_HOLD_TAG, blockedReason: null, approval: null } : null);
  if (own) return { ...own, heldBy: null };
  if (!ancestors) return null;
  const seen = new Set<string>();
  let below: Pick<Node, 'tags'> = node;
  for (let id = node.parentId ?? null; id !== null && !seen.has(id); ) {
    seen.add(id);
    const a = ancestors.nodeMap.get(id);
    if (!a) break;
    if (!ancestors.isDone(a.status)) {
      const waitsForIt = isReviewStep(a) && isReviewCorrection(below);
      const hold = ownHold(waitsForIt ? { ...a, tags: a.tags.filter((t) => !isDispatchSkipTag(t)) } : a, false);
      if (hold) return { ...hold, heldBy: { id: a.id, text: a.text } };
    }
    below = a;
    id = a.parentId;
  }
  return null;
}

/**
 * The approval part of `dispatchHold` alone (#492): the ticket's own stamp
 * (no stamp = proposed), else the nearest proposed / rejected open
 * ancestor. For paths that skip the other holds on purpose — a "Fleet can
 * fix it" check run goes past its blocker, never past the approval gate.
 */
export function approvalHold(
  node: Pick<Node, 'approval'> & { parentId?: string | null },
  ancestors: { nodeMap: DispatchNodeMap; isDone: (status: string | null) => boolean },
): DispatchHold['approval'] {
  const own = node.approval?.state ?? 'proposed';
  if (own !== 'approved') return own;
  const seen = new Set<string>();
  for (let id = node.parentId ?? null; id !== null && !seen.has(id); ) {
    seen.add(id);
    const a = ancestors.nodeMap.get(id);
    if (!a) break;
    const state = a.approval?.state;
    if (!ancestors.isDone(a.status) && (state === 'proposed' || state === 'rejected')) return state;
    id = a.parentId;
  }
  return null;
}

/** An open parent whose skip tag or blocker holds tickets below it. */
export interface ParentHold {
  id: string;
  text: string;
  tag: string | null;
  blockedReason: string | null;
  approval: DispatchHold['approval'];
  /** Tickets below it that would otherwise be pullable. */
  count: number;
}

/**
 * The parents holding tickets, most first. A hold on a parent holds its
 * whole subtree (dispatchHold) — meant for "this epic waits on a
 * decision", but nothing shows how much it takes out of the queue: a
 * needs-human tag on the Navy security-audit umbrella silently held all
 * 18 of its findings (21.10.2026). Shared by the Dispatch card and the
 * hold-on-parent lint rule.
 */
export function parentHolds(
  tickets: Array<Pick<Node, 'tags' | 'blockedReason' | 'approval' | 'parentId' | 'text'>>,
  ancestors: { nodeMap: DispatchNodeMap; isDone: (status: string | null) => boolean },
): ParentHold[] {
  const byParent = new Map<string, ParentHold>();
  for (const t of tickets) {
    const hold = dispatchHold(t, ancestors);
    if (!hold?.heldBy) continue;
    const prev = byParent.get(hold.heldBy.id);
    if (prev) prev.count++;
    else byParent.set(hold.heldBy.id, { id: hold.heldBy.id, text: hold.heldBy.text, tag: hold.tag, blockedReason: hold.blockedReason, approval: hold.approval, count: 1 });
  }
  return [...byParent.values()].sort((a, b) => b.count - a.count || a.text.localeCompare(b.text));
}

/** A node's milestone (#675): its rank (0 = earliest) and its name. */
export interface MilestoneRef {
  rank: number;
  name: string;
}

/**
 * Which milestone each node belongs to, in plan order (#675).
 *
 * On a map with phases: the node's phase — its own `phaseId` or the nearest
 * ancestor's, the same inheritance the views use — ranked by
 * `PhaseDef.position`. A node in no phase (or one the map no longer has)
 * has no milestone.
 *
 * Without phases: the root child the node sits under, in the root's child
 * order — the order the timeline export keeps for milestones without
 * projected dates. Deliberately not the projected dates themselves: those
 * come from the scheduler, which this order would then feed back into.
 * The root itself has no milestone.
 */
export function milestoneOrder(nodes: DispatchNode[], phases: readonly PhaseDef[] | null | undefined): (nodeId: string) => MilestoneRef | null {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const memo = new Map<string, MilestoneRef | null>();
  const sorted = [...(phases ?? [])].sort((a, b) => a.position - b.position);
  if (sorted.length > 0) {
    const refs = new Map(sorted.map((p, i) => [p.id, { rank: i, name: p.name }]));
    return (nodeId) => {
      if (memo.has(nodeId)) return memo.get(nodeId)!;
      const seen = new Set<string>();
      let ref: MilestoneRef | null = null;
      for (let n = byId.get(nodeId); n && !seen.has(n.id); n = n.parentId ? byId.get(n.parentId) : undefined) {
        seen.add(n.id);
        if (n.phaseId) {
          ref = refs.get(n.phaseId) ?? null;
          break;
        }
      }
      memo.set(nodeId, ref);
      return ref;
    };
  }
  return (nodeId) => {
    if (memo.has(nodeId)) return memo.get(nodeId)!;
    const seen = new Set<string>();
    let ref: MilestoneRef | null = null;
    for (let n = byId.get(nodeId); n && n.parentId !== null && !seen.has(n.id); n = byId.get(n.parentId)) {
      seen.add(n.id);
      const parent = byId.get(n.parentId);
      if (parent && parent.parentId === null) {
        const rank = parent.childrenIds.indexOf(n.id);
        if (rank >= 0) ref = { rank, name: n.text };
        break;
      }
    }
    memo.set(nodeId, ref);
    return ref;
  };
}

/** Whether the gate carries `milestone:current`. */
export function hasMilestoneGate(gate: readonly string[]): boolean {
  return gate.includes(GATE_MILESTONE_CURRENT);
}

/** What `milestone:current` does to the in-gate set right now. */
export interface MilestoneFence {
  /** The milestone being handed out; null = no fence (no gate entry, or nothing an agent can do anywhere). */
  current: MilestoneRef | null;
  /** Whether the fence holds this node back: it sits in a later milestone than `current`. */
  waits(nodeId: string): boolean;
}

/**
 * The `milestone:current` fence (#675): hand out only from the earliest
 * milestone that still has work an agent can do — a ready leaf inside the
 * gate with no hold and a brief, or a leaf an agent is running on (a claim
 * that takes a cap slot, no hold on it). So the fleet finishes the
 * milestone before it runs ahead.
 *
 * A milestone whose open leaves all wait on something else — a person
 * (skip tag, blocker, approval, no brief), a dependency, a PR review, a
 * parked branch — does not keep the gate: it moves on to the next one, and
 * the fleet never sits idle on work only people can finish. Leaves in no
 * milestone are not fenced (they rank last under the `milestone` key).
 * Without the gate entry nothing waits.
 */
export function milestoneFence(
  nodes: DispatchNode[],
  opts: { workflow: StatusDef[]; gate: string[]; phases?: readonly PhaseDef[] | null; now?: Date; foreignDone?: ForeignDone },
  milestoneOf: (nodeId: string) => MilestoneRef | null = milestoneOrder(nodes, opts.phases),
): MilestoneFence {
  const none: MilestoneFence = { current: null, waits: () => false };
  if (!hasMilestoneGate(opts.gate)) return none;
  const { pullable, nodeMap } = pullableNodes(nodes, opts.workflow, opts.now, opts.foreignDone);
  const isDone = buildIsDonePredicate(opts.workflow);
  const ancestors = { nodeMap, isDone };
  const hasChild = new Set(nodes.map((n) => n.parentId).filter((p): p is string => p !== null));
  const ready = pullable.filter((n) => hasBrief(n));
  const running = nodes.filter((n) => n.parentId !== null && !hasChild.has(n.id) && !isDone(n.status) && holdsCapSlot(n));
  let current: MilestoneRef | null = null;
  for (const n of [...ready, ...running]) {
    const m = milestoneOf(n.id);
    if (m === null || (current !== null && m.rank >= current.rank)) continue;
    if (!matchesDispatchGate(n, opts.gate, nodeMap) || dispatchHold(n, ancestors) !== null) continue;
    current = m;
  }
  if (current === null) return none;
  const cur = current;
  return {
    current: cur,
    waits: (id) => {
      const m = milestoneOf(id);
      return m !== null && m.rank > cur.rank;
    },
  };
}

// ── Same files (23.12.2026) ──────────────────────────────────────

/**
 * How long an in-flight ticket that waits on a person (any blocker: a
 * question, red CI, a refused merge) still holds the tickets on its files.
 * After that the held ones go: no deadlock behind a person who is away.
 */
export const SAME_FILES_RELEASE_MS = 2 * 60 * 60_000;

/** A person's "start it anyway": a ticket with this tag is never held for the same files. Case-insensitive. */
export const START_ANYWAY_TAG = 'start-anyway';

/** Why a ready ticket waits: an in-flight ticket changes the same files. */
export interface SameFilesHold {
  waitsFor: { id: string; text: string };
  /** The files or narrow areas both touch (core fileOverlap). */
  areas: string[];
}

/** The card / ready_nodes / get_next_ticket text: `waits for "<ticket>": same files (<areas>)`. */
export function sameFilesText(hold: SameFilesHold): string {
  const areas = hold.areas.slice(0, 3).join(', ') + (hold.areas.length > 3 ? `, +${hold.areas.length - 3}` : '');
  return `waits for "${hold.waitsFor.text}": same files (${areas})`;
}

/**
 * What an in-flight ticket changes: its open PR's real changed files
 * (`linkedPr.changedFiles`, refreshed by the PR webhook and the merge-risk
 * review), else — still being built — its scopes.
 */
export function inFlightFiles(node: Pick<Node, 'scopes' | 'linkedPr'>): string[] {
  const pr = node.linkedPr;
  if (pr && pr.state === 'open' && (pr.changedFiles ?? []).length > 0) return pr.changedFiles;
  return node.scopes ?? [];
}

/**
 * Whether a ticket is work in flight that holds the tickets on its files: a
 * leaf, not done, claimed or in an in-progress status — and not let go:
 * not blocked (the `blocked` tag or status the give-up path writes), not
 * waiting on a person for SAME_FILES_RELEASE_MS or longer (a blocker with
 * no "Fleet can fix it" run on it). Released to the queue = unclaimed in
 * a todo status = not in flight.
 */
export function holdsItsFiles(
  node: DispatchNode,
  ctx: { isDone: (status: string | null) => boolean; inProgressIds: Set<string>; now: Date },
): boolean {
  if (ctx.isDone(node.status)) return false;
  if (node.claimedBySession === null && !(node.status !== null && ctx.inProgressIds.has(node.status))) return false;
  if ((node.tags ?? []).includes(BLOCKED_TAG) || (node.status ?? '').toLowerCase() === BLOCKED_TAG) return false;
  const fixing = (node.tags ?? []).includes(FLEET_FIX_TAG) || (node.tags ?? []).includes(FLEET_CHECK_TAG);
  if ((node.blockedReason ?? '').trim() !== '' && !fixing) {
    const since = Date.parse(node.blockedAt ?? '');
    if (!Number.isFinite(since) || ctx.now.getTime() - since >= SAME_FILES_RELEASE_MS) return false;
  }
  return true;
}

/**
 * The same-files hold, one predicate for get_next_ticket, ready_nodes, the
 * Dispatch card and the Kanban card: a ready ticket whose `scopes` overlap
 * (core `fileOverlap`: the same file or a narrow area, common files never
 * alone) with what a ticket in flight changes (`inFlightFiles`,
 * `holdsItsFiles`) waits for it. The pull passes it over for the next
 * ready ticket without overlap; when none is left, nothing is granted.
 *
 * Never held: a P0, a ticket tagged `start-anyway` (a person's call), a
 * ticket without scopes (nothing to compare), or any ticket while the map's
 * `holdSameFiles` is off. A person can always start a held ticket by hand
 * (claim it, or drag it to In progress): the hold is the pull's, not a lock.
 * The ticket it waits for is the earliest-started one it overlaps with.
 */
export function sameFilesHolds(
  nodes: DispatchNode[],
  opts: { workflow: StatusDef[]; enabled: boolean; now?: Date },
): (node: DispatchNode) => SameFilesHold | null {
  if (!opts.enabled) return () => null;
  const ctx = { isDone: buildIsDonePredicate(opts.workflow), inProgressIds: buildInProgressIds(opts.workflow), now: opts.now ?? new Date() };
  const hasChild = new Set(nodes.map((n) => n.parentId).filter((p): p is string => p !== null));
  const startedAt = (n: DispatchNode) => n.claimedAt ?? n.startedAt ?? n.createdAt ?? '';
  const inFlight = nodes
    .filter((n) => n.parentId !== null && !hasChild.has(n.id) && holdsItsFiles(n, ctx))
    .map((n) => ({ node: n, files: inFlightFiles(n) }))
    .filter((f) => f.files.length > 0)
    .sort((a, b) => startedAt(a.node).localeCompare(startedAt(b.node)) || a.node.id.localeCompare(b.node.id));
  if (inFlight.length === 0) return () => null;
  return (node) => {
    if (node.priority === 'P0') return null;
    if ((node.tags ?? []).some((t) => t.toLowerCase() === START_ANYWAY_TAG)) return null;
    if ((node.scopes ?? []).length === 0) return null;
    for (const f of inFlight) {
      if (f.node.id === node.id) continue;
      const areas = fileOverlap(node.scopes, f.files);
      if (areas.length > 0) return { waitsFor: { id: f.node.id, text: f.node.text }, areas };
    }
    return null;
  };
}

export type DispatchState = 'hold' | 'full' | 'empty' | 'running';

export interface DispatchQueueSnapshot {
  /** Nodes currently claimed by any session (what the cap counts). */
  activeClaims: number;
  cap: number;
  /** Pullable before the gate. */
  pullable: number;
  /** Pullable, inside the gate, WITH a brief — what a pull can actually grant. */
  inGate: number;
  /**
   * Pullable and inside the gate but without a brief — the pull refuses
   * these (and tags them `needs-brief`). Counted by the predicate, not the
   * tag, so a ticket that got its brief later drops out of this number.
   */
  needsBrief: number;
  /** Grantable (inGate) tickets without an effort estimate. */
  unestimated: number;
  /** Pullable, inside the gate, but held for a person (skip tag or manual blocker, on it or an open ancestor — `dispatchHold`) — never granted. */
  humanOnly: number;
  /** Pullable, inside the gate, but not approved (#492), on it or an open ancestor — never granted until a trusted person approves. Not in `humanOnly`. */
  awaitingApproval: number;
  /** The open parents behind `humanOnly` / `awaitingApproval` that hold tickets through their subtree, most first. */
  heldByParents: ParentHold[];
  /**
   * Pullable tickets with NO effective version while the gate fences on a
   * version — invisible to the fleet until someone versions them. The
   * release-focus failure mode named in the Leidang design.
   */
  unversionedOutsideGate: number;
  /** Gate entries the server cannot interpret — each one empties the queue. */
  unknownGateEntries: string[];
  /**
   * `milestone:current` (#675): the milestone being handed out, and the
   * grantable tickets in later milestones that wait for it — not in `inGate`.
   */
  currentMilestone: string | null;
  milestoneWaiting: number;
  /** Briefed, in-gate tickets that wait for a ticket in flight on the same files (`sameFilesHolds`) — not in `inGate`. */
  sameFilesWaiting: number;
  /** Grantable ticket ids, for drill-down lists. */
  inGateIds: string[];
  /** The `needsBrief` tickets — each a brief row on the Questions card. */
  needsBriefIds: string[];
  state: DispatchState;
}

/**
 * What the pull queue looks like right now, from a full node list — the
 * FLEET-WIDE reading, i.e. what a *heavy* puller could be granted.
 * Profile routing (`profilePolicy`, server `isProfileEligible`) is not
 * modelled: it reserves P0/big tickets for heavy pullers, so a fleet with
 * only standard/light workers can receive fewer than `inGate` — how many
 * depends on the fleet's composition, which the map does not know. The
 * card says so when a profilePolicy is set. Known limitation.
 *
 * `state` precedence mirrors the server's refusal order: hold (cap 0) →
 * full (claims ≥ cap) → empty (nothing grantable inside the gate) →
 * running. "empty" with a cap > 0 is the phase-change signal from the
 * design (queue ran dry), OR a fail-closed gate, OR every in-gate ticket
 * lacking a brief — `unknownGateEntries` and `needsBrief` tell them apart.
 */
export function dispatchQueueSnapshot(
  nodes: Node[],
  opts: { workflow: StatusDef[]; cap: number; gate: string[]; phases?: readonly PhaseDef[] | null; now?: Date; holdSameFiles?: boolean },
): DispatchQueueSnapshot {
  const cap = Math.max(0, Math.floor(opts.cap));
  const activeClaims = nodes.filter(holdsCapSlot).length;
  const { pullable, nodeMap } = pullableNodes(nodes, opts.workflow, opts.now);
  const gatedAll = pullable.filter((n) => matchesDispatchGate(n, opts.gate, nodeMap));
  // Tickets held for a person (#266, blockers) are inside the gate but never granted.
  const ancestors = { nodeMap, isDone: buildIsDonePredicate(opts.workflow) };
  const holds = new Map(gatedAll.map((n) => [n.id, dispatchHold(n, ancestors)]));
  const gated = gatedAll.filter((n) => holds.get(n.id) === null);
  // Same split as the server's skipped[] reasons: any approval hold counts as awaiting approval.
  const awaitingApproval = gatedAll.filter((n) => holds.get(n.id)?.approval != null).length;
  const fence = milestoneFence(nodes, opts);
  const briefed = gated.filter(hasBrief);
  const sameFiles = sameFilesHolds(nodes, { workflow: opts.workflow, enabled: opts.holdSameFiles ?? false, now: opts.now });
  const unfenced = briefed.filter((n) => !fence.waits(n.id));
  const inGate = unfenced.filter((n) => sameFiles(n) === null);
  const gateHasVersion = gateVersionIds(opts.gate).length > 0;
  // Unversioned tickets the gate keeps out — with `type:bug|version:X` an
  // unversioned bug is inside, so count against the gate itself.
  const unversionedOutsideGate = gateHasVersion
    ? pullable.filter((n) => effectiveVersionId(n.id, nodeMap) === null && !matchesDispatchGate(n, opts.gate, nodeMap)).length
    : 0;
  const unknownGateEntries = opts.gate.filter((g) => parseGateEntry(g).kind === 'unknown');

  let state: DispatchState;
  if (cap === 0) state = 'hold';
  else if (activeClaims >= cap) state = 'full';
  else if (inGate.length === 0) state = 'empty';
  else state = 'running';

  return {
    activeClaims,
    cap,
    pullable: pullable.length,
    inGate: inGate.length,
    needsBrief: gated.length - unfenced.length,
    unestimated: inGate.filter((n) => n.effortEstimate === null).length,
    humanOnly: gatedAll.length - gated.length - awaitingApproval,
    awaitingApproval,
    heldByParents: parentHolds(gatedAll, ancestors),
    unversionedOutsideGate,
    unknownGateEntries,
    currentMilestone: fence.current?.name ?? null,
    milestoneWaiting: briefed.length - unfenced.length,
    sameFilesWaiting: unfenced.length - inGate.length,
    inGateIds: inGate.map((n) => n.id),
    needsBriefIds: gated.filter((n) => !hasBrief(n)).map((n) => n.id),
    state,
  };
}

/**
 * Ready work the gate keeps out: pullable leaves (`pullableNodes`) that
 * `matchesDispatchGate` refuses and no hold keeps for a person — the
 * tickets an idle fleet would take if the gate let them in. On Navy
 * (19.11.2026) the gate named V1/V2, everything left there was a person's,
 * and 10 such tickets sat outside it while the pull said `empty`.
 * Empty gate = nothing is outside. `byVersion` counts the versioned ones
 * per effective version id.
 */
export interface GatedOutReady {
  ids: string[];
  unversioned: number;
  byVersion: Record<string, number>;
}

export function gatedOutReady(nodes: DispatchNode[], opts: { workflow: StatusDef[]; gate: string[]; foreignDone?: ForeignDone }): GatedOutReady {
  const out: GatedOutReady = { ids: [], unversioned: 0, byVersion: {} };
  if (opts.gate.length === 0) return out;
  const { pullable, nodeMap } = pullableNodes(nodes, opts.workflow, undefined, opts.foreignDone);
  const ancestors = { nodeMap, isDone: buildIsDonePredicate(opts.workflow) };
  for (const n of pullable) {
    if (matchesDispatchGate(n, opts.gate, nodeMap) || dispatchHold(n, ancestors) !== null) continue;
    out.ids.push(n.id);
    const v = effectiveVersionId(n.id, nodeMap);
    if (v === null) out.unversioned++;
    else out.byVersion[v] = (out.byVersion[v] ?? 0) + 1;
  }
  return out;
}

/**
 * The version a new unversioned leaf gets by default: in a map whose gate
 * names versions, the active one (status `active`, the first by sort order
 * when several are). No gate version or no active version → null, the
 * leaf stays unversioned. Without it a ticket filed by an agent, the intake
 * or the forge import landed outside the gate and the fleet never saw it.
 */
export function defaultVersionForNewLeaf<V extends { id: string; status: string; sortOrder: number }>(
  gate: string[],
  versions: V[],
): V | null {
  if (gateVersionIds(gate).length === 0) return null;
  return [...versions].filter((v) => v.status === 'active').sort((a, b) => a.sortOrder - b.sortOrder)[0] ?? null;
}
