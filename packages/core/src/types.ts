import type { LintAutoFix } from './lint.js';
import type { MergeRiskPolicy } from './mergeRisk.js';
// ── Branded ID types ────────────────────────────────────────────
/** Unique identifier. UUIDv7 for sortability + uniqueness. */
export type NodeId = string;
export type UserId = string;
export type MapId = string;
export type FleetId = string;
export type ProductId = string;
export type CycleId = string;
export type VersionId = string;

// ── Enums / Unions ──────────────────────────────────────────────

/** The four standard dependency types. */
export type DependencyType = 'FS' | 'SS' | 'FF' | 'SF';

/** Health signal, computed automatically. */
export type HealthSignal = 'on_track' | 'at_risk' | 'behind';

/** Priority levels. */
export type Priority = 'P0' | 'P1' | 'P2' | 'P3';

/** Effort unit, configured per map. */
export type EffortUnit = 'hours' | 'days' | 'points';

/** Layout algorithm setting. */
export type LayoutMode = 'radial' | 'tree_lr' | 'tree_td' | 'org_chart' | 'freeform';

/**
 * A custom field value. The shape depends on the field definition
 * on the Map (see MapSchema.customFieldDefs).
 */
export type CustomFieldValue =
  | string
  | number
  | boolean
  | string[] // multi-select
  | null;

// ── Dependency ──────────────────────────────────────────────────

/**
 * A dependency edge. Stored on the dependent (downstream) node.
 * "This node depends on `targetNodeId`."
 */
/**
 * flag_blocker's kinds. Only `question` and `external` leave a blocker on
 * the node; `person-step` becomes needs-human with the text as the next
 * step, `session` the `session` tag with the text as a session's next step,
 * `waits-on` a dependency (it clears itself).
 */
export const FLAG_BLOCKER_KINDS = ['question', 'person-step', 'session', 'external', 'waits-on'] as const;
export type FlagBlockerKind = (typeof FLAG_BLOCKER_KINDS)[number];

/** The kind a blocker carries on the node (Node.blockerInfo). */
export interface BlockerInfo {
  kind: 'question' | 'external';
  /** question: who answers it — default the map owner. */
  answerer?: string | null;
  /** question: the answers to offer, if any. */
  options?: string[];
  /** question: what an option does to the ticket, by option text (core asks.ts `option_next`); not listed = back to the fleet. */
  optionNext?: Record<string, 'fleet' | 'done' | 'mine'>;
  /** external: when to ask again whether the wait is over (ISO 8601). */
  recheckAt?: string | null;
  /** Set by the hourly classification of an unkinded blocker, not by a person. */
  auto?: boolean;
}

export interface Dependency {
  targetNodeId: NodeId;
  type: DependencyType;
  /** Lag in the map's effort unit. Positive = delay, negative = overlap. */
  lag: number;
}

// ── External Link ───────────────────────────────────────────────

/**
 * `ExternalLink.provider` values that denote a code forge issue (GitHub or
 * a self-hosted Gitea/Forgejo). The sync layer treats them alike; use
 * `isForgeLink` instead of comparing to `'github'`.
 */
export const FORGE_LINK_PROVIDERS: readonly string[] = ['github', 'gitea'];

export function isForgeLink(link: { provider: string }): boolean {
  return FORGE_LINK_PROVIDERS.includes(link.provider);
}

/** A map's issue tracker as the UI names it. */
export type ForgeKindName = 'github' | 'gitea';

/**
 * A map that names a repo but cannot reach it (#513): no connection binds
 * the repo (`unbound`), or the forge refuses the binding's token
 * (`refused`, 401/403 in catch-up). Every forge path for the map stops
 * silently in both cases, so the plan linter, the forge settings and the
 * Fleet tab say it out loud. `message` is the sentence all three show.
 */
/**
 * Who reported a node (#490): a MindBlown user (UI, REST, MCP key, intake)
 * or the author of the forge issue it was ingested from.
 */
export type NodeReporter =
  | { kind: 'user'; userId: string }
  | { kind: 'forge'; provider: ForgeKindName; login: string };

/** The authenticated user as reporter; null when there is none. */
export function userReporter(userId: string | null | undefined): NodeReporter | null {
  return userId ? { kind: 'user', userId } : null;
}

/**
 * The approval stamp (#492): whether the fleet may run a node. Stamped once
 * at creation from the map's trust policy (core `approvalAtCreation`); a
 * trusted person changes it later (#494). Fail-closed: the pull queue runs
 * only `approved` nodes, so a node without a stamp waits.
 */
export type ApprovalState = 'proposed' | 'approved' | 'rejected';

export interface NodeApproval {
  state: ApprovalState;
  /** What the fleet may do once approved: merge itself, or stop at an open PR. */
  merge: 'auto' | 'pr-only';
  /** The user who decided; null = by the trust policy at creation, or by the #492 backfill. */
  by: string | null;
  /** The right `by` decided with: on the trusted list, or the map access (admin / edit). Absent on older stamps and policy stamps. */
  role?: ApproverRole;
  at: string; // ISO 8601
}

/** Why a person may decide on a proposed ticket: the map's trusted list, or admin / edit access to the map. */
export type ApproverRole = 'trusted' | 'admin' | 'editor';

/** "Olga (editor)" — a decider's name with the right they decided with, when the stamp records one. */
export function withApproverRole(name: string, role: ApproverRole | undefined): string {
  return role ? `${name} (${role})` : name;
}

export interface ForgeProblem {
  kind: 'unbound' | 'refused';
  /** `owner/repo` the map names. */
  repo: string;
  message: string;
}

/**
 * Human name of a forge for labels, tooltips and notices: 'Gitea' for a
 * Gitea/Forgejo link or map, 'GitHub' otherwise (also the fallback while
 * the kind is unknown). Pass a link's `provider` or a map's `forgeKind`.
 */
export function forgeLabel(kind?: string | null): string {
  return kind === 'gitea' ? 'Gitea' : 'GitHub';
}

/**
 * An external link to an integration object (GitHub Issue, Jira ticket, etc.).
 */
export interface ExternalLink {
  provider: string; // 'github' | 'jira' | 'linear' | 'gitlab' | ...
  externalId: string; // e.g. 'octocat/repo#42'
  url: string; // direct link
  syncEnabled: boolean; // whether bidirectional sync is active
  lastSyncedAt: string | null; // ISO 8601

  /**
   * The external item's own open/closed state, as of last sync. Absent
   * on links written before this field existed — treat as unknown, not
   * open, in that case.
   */
  state?: 'open' | 'closed';

  /**
   * True when this "issue" link actually points at a pull request.
   * GitHub shares one number space between issues and PRs, so a node can
   * end up linked to `owner/repo#856` where 856 is a PR. Those links are
   * invisible to `fetchChangedIssues` (it filters PRs out of the list),
   * so they need the direct-resolve path — and the UI should not claim
   * they're issues. Absent = unknown / not yet resolved.
   */
  isPullRequest?: boolean;

  /**
   * Node state captured the moment the external system drove the node
   * to "complete". Used to revert progress/status when the external
   * system reopens the item (e.g. GitHub issue reopened).
   */
  previousPercentComplete?: number | null;
  previousStatus?: string | null;

  /**
   * sha256 (hex) of the issue body the MIRROR path last wrote into
   * `node.description` — stamped at ingest-create and on every applied
   * inbound body edit. The description guard compares the node's
   * current description against THIS (what the mirror wrote), not
   * against what GitHub currently holds: after outbound sync pushes a
   * curated text into the GH body the two are equal, and a
   * GH-side-state comparison would misread the curation as a mirror
   * and let the next body edit wipe it. Absent on legacy links —
   * the guard then falls back to a prior-body equality check and
   * stamps the hash lazily on the first applied edit.
   */
  descriptionMirrorHash?: string;

  /**
   * SHA of the merge commit that landed the work for this issue on the
   * repo's DEFAULT branch, plus the PR it came from. Written by the
   * `pull_request.closed + merged=true` webhook handler and by the
   * closed-issue audit (`auditClosedIssues`).
   *
   * This is the ONLY durable proof MindBlown holds that an issue's work
   * actually shipped. `node.linkedPr` cannot serve that role: the mirror
   * is deliberately CLEARED on a default-branch merge, so five minutes
   * after the merge the node looks exactly like a node that never had a
   * PR. Closing an issue as COMPLETED requires this field (or a live
   * probe against GitHub) — see `issueCloseAction` in `linkedPr.ts`.
   *
   * Absent on links written before the field existed and on issues that
   * never had a merged PR.
   */
  mergeCommitSha?: string | null;
  /** PR number whose merge produced `mergeCommitSha`. */
  mergedPrNumber?: number | null;

  /**
   * The open PR for which the catch-up already judged this issue's close
   * (#295/#309): it either reopened a premature close or found the close
   * genuine (a commit, not planned, work landed). Settled once per PR — a
   * person who closes the issue again during that PR keeps that close, and
   * a genuine close is not re-asked every tick.
   */
  closeCheckedForPr?: number | null;
}

/**
 * GH PR state mirrored onto a node, populated by `pull_request.*` /
 * `pull_request_review.*` / `check_suite.completed` webhooks.
 *
 * The PR is linked to the node by parsing `Closes #NNNN` (or
 * `Fixes #NNNN`) from the PR body, same convention the existing
 * `pull_request.closed` (merged=true) handler uses.
 */
export interface LinkedPrState {
  number: number;
  repo: string; // e.g. 'octocat/foo'
  url: string;
  head: string; // head branch
  base: string; // base branch (usually main / release/v1)
  author: string | null;
  draft: boolean;
  /** open / closed / merged */
  state: 'open' | 'closed' | 'merged';
  /**
   * Set (to false) when the PR merged to something OTHER than the
   * repo's default branch (release/v1 hotfix flow) — the work is
   * merged, but it has NOT landed on main, so the issue-close gate
   * stays armed. Absent on 'open'/'closed' mirrors and on legacy
   * 'merged' mirrors (treat absent as landed — pre-flag behavior).
   */
  landedOnDefault?: boolean;
  /** GitHub's mergeable flag. `null` while GitHub is still computing it. */
  mergeable: boolean | null;
  /** Files changed in the PR — paths only, used by Kira's risky-paths gate. */
  changedFiles: string[];
  /** All reviews on the PR; Ray's verdict lives here in body. */
  reviews: Array<{
    author: string;
    /** APPROVED | CHANGES_REQUESTED | COMMENTED | DISMISSED */
    state: string;
    body: string;
    submittedAt: string;
  }>;
  /** Roll-up CI state for the latest commit on the PR head. */
  checks: {
    /** success | failure | pending | null (no checks yet) */
    state: string | null;
    failures: string[];
  };
  /**
   * ISO time the mirror's head was last pushed — set when the mirror is
   * created and when the head sha changes (core nextHeadSince), kept
   * otherwise: a reopen is no push. "No checks yet" within NO_CI_GRACE_MS
   * of it means CI has not started, not that there is no CI (#750); a note
   * to the agent picked up after it holds the PR (core noteHold.ts).
   * Absent on older mirrors.
   */
  headSince?: string;
  /** The head commit `headSince` is about — a webhook with the same sha is no push. Absent on older mirrors. */
  headSha?: string;
  /** ISO timestamp of the most recent webhook update. */
  lastSyncedAt: string;
}

// ── Attachment ──────────────────────────────────────────────────

/**
 * A file or a link somebody hung on a node.
 *
 * Kept apart from `ExternalLink` on purpose. That type is integration
 * state — sync flags, the remote's open/closed status, whether a GitHub
 * number turned out to be a PR — and the sync jobs both read and write
 * it. A URL a person pasted has none of that and must not be walked over
 * by a sync pass, so it lives here.
 *
 * `kind` is the only structural difference between the two cases: a file
 * is something we host and therefore know the size and type of, a link
 * points somewhere we know nothing about. Everything else is shared, so
 * the UI renders one list rather than two.
 */
export interface Attachment {
  id: string;
  kind: 'file' | 'link';
  /** Absolute URL. For files, the one `POST /api/media` minted. */
  url: string;
  /** What the list shows. Defaults to the filename or the host. */
  title: string;
  /** Files only — what the server accepted it as. */
  mimeType?: string | null;
  /** Files only. */
  sizeBytes?: number | null;
  addedAt: string;
  addedBy?: UserId | null;
}

// ── Node ────────────────────────────────────────────────────────

/**
 * The core Node. Every field except id, mapId, and text is optional.
 * This is the canonical shape — the database stores this, the API
 * sends this, and every view reads from this.
 */
export interface Node {
  // ── Identity ──────────────────────────────────────────────
  id: NodeId;
  mapId: MapId;

  // ── Tree structure ────────────────────────────────────────
  parentId: NodeId | null; // null = root node
  childrenIds: NodeId[]; // ordered array — position = sort order

  // ── Content ───────────────────────────────────────────────
  text: string; // title / label shown on the node
  description: string | null; // rich text (stored as HTML or ProseMirror JSON)

  // ── Spatial position (mindmap) ────────────────────────────
  x: number | null; // null = use auto-layout
  y: number | null;
  collapsed: boolean; // whether children are hidden in mindmap view

  // ── Task properties (all optional — gradual enrichment) ───
  effortEstimate: number | null; // leaf-only input; null = unestimated
  /**
   * Who the estimate came from (#318): 'ai' = a draft the estimate job wrote
   * when the node became committed work; null / absent = a person or agent
   * set it. Any write of effortEstimate without this field clears it, so a
   * draft never masquerades as a real estimate once someone touches it.
   */
  estimateSource?: 'ai' | null;
  /**
   * Who wrote the description (19.11.2026): 'ai' = a brief the brief-draft
   * job wrote for a ticket that had none, so the fleet could take it — shown
   * as "Brief drafted by AI — edit or accept" until a person edits or
   * accepts it. null / absent = a person or agent wrote it. Any write of
   * description without this field clears it.
   */
  descriptionSource?: 'ai' | null;
  /**
   * How what was built differs from the idea, and why — one line for the
   * idea-giver (My page 2/7). A done or in-progress node with a note reads
   * "built differently". null / absent = built as asked (or not yet built).
   */
  ideaOutcomeNote?: string | null;
  /**
   * Who wrote the outcome note, same idiom as `descriptionSource`: 'ai' = a
   * draft a person has not approved yet (My page hides it); null = a
   * person's. Any write of the note without this field clears it.
   */
  ideaOutcomeNoteSource?: 'ai' | null;
  actualEffort: number | null; // leaf-only input; null = unrecorded. Same unit as effortEstimate. Used to compute estimation accuracy.
  percentComplete: number | null; // leaf-only input; 0–100; null = unset
  status: string | null; // references a status from Map.statusWorkflow
  blockedReason: string | null; // null = not manually blocked; string = blocker description
  /**
   * When the current blockedReason was set (ISO 8601). Written by the DB
   * layer whenever the reason text changes; null with no blocker. An
   * unkinded blocker older than an hour is classified (core blockers.ts).
   */
  blockedAt?: string | null;
  /**
   * What kind of wait the blocker is (flag_blocker's `kind`): a question to
   * a person (an ask on the Questions card) or a party outside (re-checked
   * on a date). null = unkinded free text — classified after an hour.
   * Cleared whenever the reason text changes without one.
   */
  blockerInfo?: BlockerInfo | null;
  /**
   * Lead time (#654): how long this node waits on someone outside the team
   * (a sign-off, credentials, a VM another team creates), in the map's
   * effort unit. Not worker effort: a lead-time leaf takes no worker slot
   * and counts toward neither effort nor progress roll-ups, but the
   * scheduler holds everything after it until the wait is over.
   * null / absent / 0 = not a wait.
   */
  leadTime?: number | null;
  /** When we asked (ISO 8601 date, #654). Starts the lead-time clock. */
  requestedAt?: string | null;
  /** Who we are waiting on, free text (#654). */
  waitingOn?: string | null;
  assigneeIds: UserId[]; // zero or more assignees
  priority: Priority | null;
  dueDate: string | null; // ISO 8601 date
  startDate: string | null; // ISO 8601 date
  tags: string[]; // freeform labels
  customFields: Record<string, CustomFieldValue>;

  // ── Dependencies ──────────────────────────────────────────
  dependencies: Dependency[]; // "this node depends on ..."

  // ── Version / Sprint ──────────────────────────────────────
  versionId: VersionId | null; // which version this node targets
  cycleId: CycleId | null; // which sprint this node is worked in

  // ── Integrations ──────────────────────────────────────────
  externalLinks: ExternalLink[];

  // ── Attachments ───────────────────────────────────────────
  /** Files and links a person hung on this node. See `Attachment`. */
  attachments: Attachment[];

  // ── Sibling ordering (Gantt slice 1) ─────────────────────────
  /**
   * Fractional ranking for sibling reordering (Linear-style).
   * Resolved sibling order = priorityRank ASC NULLS LAST → priority enum
   * (P0 < P1 < P2 < P3) → createdAt ASC.
   * null = no explicit rank (sorts after ranked siblings).
   */
  priorityRank: number | null;

  /**
   * ISO 8601 timestamp of when this node was marked done. Set when status
   * transitions into a 'done' workflow category OR percentComplete hits 100;
   * cleared when either un-dones. Used by the Gantt scheduler to position
   * done bars at their actual close date in the past.
   * null = either not done, or done before the column existed (no history).
   */
  completedAt: string | null;

  /**
   * ISO 8601 timestamp of when work on this node started. Set the first time
   * status moves into an 'in_progress' workflow category OR percentComplete
   * goes above 0; kept through done (so start→done is the cycle time);
   * cleared when the node goes back to todo. Shown on In-Progress Kanban cards.
   * null = not started, or started before the column existed and not backfilled.
   */
  startedAt: string | null;

  /**
   * ISO 8601 timestamp of when the worker on this node expects to be done —
   * its own ETA, set when it starts (set_progress etaMinutes, or update_node
   * expectedDoneAt). Kept through done so the promise can be compared with
   * completedAt; cleared together with startedAt when the node goes back to
   * todo. Shown on In-Progress Kanban cards ("overdue" once past).
   */
  expectedDoneAt: string | null;

  // ── Orchestration substrate (#111) ────────────────────────────

  /**
   * The session ID that has claimed this node for active work.
   * null = unclaimed / available for dispatch.
   * Set by `claim_node`, cleared by `release_node` or `set_status('done')`.
   */
  claimedBySession: string | null;

  /**
   * ISO 8601 timestamp when the current claim was set.
   * null when `claimedBySession` is null.
   * Used by the stale-claim sweeper to auto-release claims older than N hours.
   */
  claimedAt: string | null;

  /**
   * Free-form scope tags declaring what work this node touches.
   * Examples: `apps/workflows`, `model:Mandate`, `migration:workflows`,
   * `frontend:contacts`. Used by `conflict_scan` to surface in-flight
   * nodes that might conflict with a candidate being dispatched.
   * Empty array = no scopes declared (no conflict-detection).
   */
  scopes: string[];

  /**
   * Who wrote the scopes, same idiom as `descriptionSource`: 'ai' = drafted
   * by the map's AI (the brief-draft job) for a ticket that had none, so the
   * same-files hold can see what it will touch. null / absent = a person's
   * or an agent's — never overwritten by the AI. Any write of scopes
   * without this field clears it.
   */
  scopesSource?: 'ai' | null;

  /**
   * GH PR state mirrored onto this node, populated by the
   * `pull_request.*` / `pull_request_review.*` / `check_suite.completed`
   * webhook handlers in the MindBlown server. Lets Kira / other
   * dispatch automation read PR state without polling the GH API.
   * `null` when no PR currently references this node's linked issue.
   * Optional so existing fixtures / synthetic nodes don't have to
   * include it explicitly.
   */
  linkedPr?: LinkedPrState | null;

  // ── Requirements register ─────────────────────────────────
  /**
   * Stable business requirement ID (e.g. "MAN-01"). Non-null marks this
   * node as a requirement: it appears in the Requirements view and the
   * `requirements_overview` MCP register. Unique per map (application-
   * level check in the DB layer). The requirement's status is never
   * stored — it derives from progress rollup (100 → done, >0 → partial,
   * else open).
   */
  requirementId: string | null;

  /** MoSCoW-style requirement priority (must/should/could). */
  requirementPriority: 'must' | 'should' | 'could' | null;

  /**
   * Business phrasing of the requirement for the register and doc export.
   * Kept separate from `text` (which may be a ticket-style title synced to
   * GitHub) and deliberately NOT in the GitHub outbound SYNC_FIELDS.
   * null = fall back to `text`.
   */
  requirementText: string | null;

  // ── Phase ─────────────────────────────────────────────────
  /**
   * Reference to a `PhaseDef.id` from the map's `phases` list (same
   * idiom as `status` → `Map.statusWorkflow`, and same shape as
   * versionId/cycleId). Lightweight by design — a phase is a label
   * with an order, NOT a heavy entity (the April-removed Milestones):
   * no rollup, no health, no scheduling. null = no phase assigned.
   */
  phaseId: string | null;
  /**
   * How to verify this requirement: markdown with numbered
   * steps, expected result and test data, written for a non-technical
   * reviewer. Rendered on the review surface next to the accept/reject
   * actions. Like `requirementText`, NOT in the GitHub SYNC_FIELDS.
   */
  verificationText: string | null;

  /**
   * Deep link to where this requirement is verified (e.g. a staging URL).
   * Rendered as an "open" button on the review surface.
   */
  verificationUrl: string | null;

  /**
   * Link to a short demo video showing the requirement in action (e.g. a
   * screen recording). Rendered as a "watch video" button on the review
   * surface next to `verificationUrl`. Optional companion to the written
   * how-to-verify text — a non-technical reviewer who can't follow the steps
   * can watch instead. Like the other two, NOT in the GitHub SYNC_FIELDS.
   */
  verificationVideoUrl: string | null;

  /**
   * Still image shown in the player before the clip is started — the
   * `poster` attribute of the `<video>` on the review surface.
   *
   * Not cosmetic, and not something `preload="metadata"` already covers:
   * the browser paints frame 0, and frame 0 of a screen recording is the
   * blank page the recorder was still waiting on. Measured against the two
   * clips that exist: MAN-01 is blank white for ~1 s, PEN-01 for ~3 s. A
   * `#t=N` media fragment would paint a later frame, but it also *moves
   * the playhead*, so pressing play would skip the start of the very
   * instructions the clip exists to give.
   *
   * Meaningless without `verificationVideoUrl` — a poster with no video is
   * not rendered anywhere, and `verificationOf` does not count it as
   * documentation on its own. Like the other verification fields, NOT in
   * the GitHub SYNC_FIELDS.
   */
  verificationVideoPosterUrl: string | null;

  // ── Auto-progress (parent-epic rollup) ────────────────────
  /**
   * When set to `'children'`, the server auto-computes percentComplete on this
   * node by counting closed/open GitHub child issues whose titles reference
   * this node's linked issue (e.g. `[#NNNN-followup] ...`). See
   * `packages/server/src/sync/parentEpicRollup.ts` for the supported patterns.
   * `'off'` (default) leaves manual progress authoritative.
   */
  autoProgress: 'off' | 'children';

  // ── Parked ("later") ──────────────────────────────────────
  /**
   * Parked branch (#655): the node and its subtree stay in the map for
   * context but are not planned. The scheduler leaves them out (no dates,
   * no critical path, not in the total duration), parents' rollups count
   * them separately (`parkedEffort`), the timeline export lists them under
   * "Later", and the fleet never pulls them (a dispatch hold). Optional so
   * fixtures need not set it; absent = false.
   */
  parked?: boolean;

  // ── Metadata ──────────────────────────────────────────────
  createdAt: string; // ISO 8601
  updatedAt: string; // ISO 8601
  createdBy: UserId;
  /**
   * Who asked for this node (#490). Set at creation from the caller, never
   * changed by ordinary edits. The one later rewrite is a credit (My page
   * 3/7): the map's owner/admins name the person the idea came from
   * (`reportedBy: <userId>` on the node update, or "Credit ideas"); agents
   * and editors cannot. null = unknown (created before the column existed).
   */
  reportedBy: NodeReporter | null;
  /**
   * The approval stamp (#492). Set by the server at creation, never accepted
   * from callers. null = no stamp (the map root, or a write path that
   * skipped it) — the pull queue holds it like `proposed`.
   */
  approval: NodeApproval | null;
  // Bumps on every successful update. Clients send their last-seen value
  // as expectedRevision so concurrent edits don't silently clobber.
  revision: number;

  // ── Soft delete ───────────────────────────────────────────
  // Non-null = node is in the trash. Set by deleteNode, cleared by
  // restoreNode. GC hard-deletes rows after the retention window.
  // Reads must filter `WHERE deletedAt IS NULL` unless they're an
  // audit/snapshot path.
  deletedAt: string | null;
}

// ── Computed values (returned alongside nodes, never stored) ────

export interface ComputedNodeValues {
  computedEffort: number;
  computedProgress: number;
  healthSignal: HealthSignal;
  isBlocked: boolean;
  blockedBy: BlockedBy;
  /** Effort in parked branches below this node (#655), left out of `computedEffort`. 0 = none. */
  parkedEffort?: number;
}

/** Detail behind isBlocked — which signals fired. */
export interface BlockedBy {
  manual: boolean; // true if blockedReason is set on this node
  predecessorIds: NodeId[]; // FS predecessors with progress < 100
  blockedDescendantCount: number; // leaves under this parent that are blocked
}

// ── Map schema types ────────────────────────────────────────────

/** Custom field definition — lives on the map, values live on nodes. */
export interface CustomFieldDef {
  id: string;
  name: string;
  type:
    | 'text'
    | 'number'
    | 'date'
    | 'select'
    | 'multi_select'
    | 'person'
    | 'checkbox'
    | 'url';
  options?: string[]; // for select / multi_select
  required: boolean;
}

/**
 * A project phase (e.g. "M1 – Foundation"). Lives on the map (same
 * pattern as StatusDef in `statusWorkflow`); nodes reference it via
 * `Node.phaseId`. Stable `id` so phases can be renamed without touching
 * nodes; `position` is the canonical phase order.
 */
export interface PhaseDef {
  id: string; // stable — rename without touching nodes
  name: string; // e.g. 'M1 – Foundation'
  position: number; // canonical sort order
  color?: string; // optional hex, unused in v1 UI
  targetDate?: string | null; // optional ISO date; deliberately in the model, unused in v1
}

/** A status in the workflow. */
export interface StatusDef {
  id: string;
  name: string; // e.g. 'Todo', 'In Progress', 'Done'
  category: 'todo' | 'in_progress' | 'done'; // for view grouping and auto-progress
  color: string; // hex
  position: number; // sort order
}

/**
 * Pull-queue profile routing thresholds (#262). Presence of this object
 * on a map ACTIVATES profile-based eligibility in `get_next_ticket`;
 * `profilePolicy: null` (the default) keeps the queue profile-blind.
 *
 * Class rules built from signals that already exist (no difficulty tag):
 * - heavy-class ticket: P0 OR effort ≥ `heavyMinHours` — reserved for
 *   `profile: "heavy"` pullers (first refusal).
 * - light-eligible ticket: effort ≤ `lightMaxHours` AND priority P2/P3.
 * - unestimated tickets are eligible to EVERY profile (never starve).
 * - unknown/absent puller profile = standard (fail open).
 *
 * Thresholds are hours; node estimates are normalized from the map's
 * effortUnit via `hoursPerDay` before comparison. On `points` maps the
 * effort triggers are inert (points aren't time) — only the P0 heavy
 * trigger applies.
 */
export interface ProfilePolicy {
  /** Heavy-class floor in hours. Omitted = one day (`hoursPerDay`). */
  heavyMinHours?: number;
  /** Light-eligible ceiling in hours. Omitted = 2. */
  lightMaxHours?: number;
}

/** A baseline snapshot for plan-vs-actual comparison. */
export interface Baseline {
  id: string;
  name: string; // e.g. 'Sprint 3 plan', 'Q2 kickoff'
  createdAt: string;
  /** Snapshot of every node's key planning fields at the time of baseline. */
  nodes: Record<
    NodeId,
    {
      effortEstimate: number | null;
      percentComplete: number | null;
      startDate: string | null;
      dueDate: string | null;
      status: string | null;
      /** The projected bar when the baseline was frozen (#113), as the
       *  Gantt drew it (YYYY-MM-DD). Absent on baselines frozen before
       *  #113 — those fall back to startDate/dueDate. */
      plannedStart?: string;
      plannedEnd?: string;
    }
  >;
}

/**
 * The Map — a project, a plan, a collection of nodes.
 */
/**
 * A fleet of worker hosts (#477): the capacity several maps share. Its
 * `maxActiveClaims` is the total claim cap across every connected map;
 * 0 = no fleet-wide limit (#478). Each map keeps its own ceiling (0 = hold,
 * the default) and queue knobs, so nothing runs until a map opts in.
 */
export interface Fleet {
  id: FleetId;
  name: string;
  ownerId: UserId;
  maxActiveClaims: number;
  /**
   * Hand blocked tickets to the fleet without a click: every blocker that has
   * sat for a while gets one automatic "Fleet can fix it" (server
   * services/derivedAsks autoCheckBlockers). On by default for a new fleet.
   */
  autoCheckBlockers: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * A product (Products epic): the thing several maps together build. A map
 * belongs to at most one product (`MindMap.productId`); deleting the product
 * leaves its maps without one. Anyone who can view one of its maps sees the
 * product, with only the maps they can view.
 */
export interface Product {
  id: ProductId;
  workspaceId: string;
  name: string;
  ownerId: UserId;
  createdAt: string;
}

/** A product as one reader sees it (REST `GET /api/products`, `list_products`). */
export interface ProductWithMaps extends Product {
  /** Maps in the product the reader can view — the others are not named, nor counted. */
  maps: Array<{
    id: MapId;
    name: string;
    computedProgress: number;
    healthSignal: HealthSignal;
    archivedAt: string | null;
  }>;
  /** The reader owns the product: may rename or delete it. */
  isOwner: boolean;
}

/** One map's line on the product overview (Products 2/7). */
export interface ProductOverviewMap {
  id: MapId;
  name: string;
  archivedAt: string | null;
  computedProgress: number;
  healthSignal: HealthSignal;
  /** Remaining effort in the map's own unit — never converted. */
  remainingEffort: number;
  effortUnit: EffortUnit;
  /** completion_forecast's headline date (YYYY-MM-DD); null = no open work, or not forecastable. */
  forecastFinish: string | null;
  /** Why there is no date (or which model gave it) — the forecast headline's reason. */
  forecastNote: string;
  /** Open leaves: no forecast date with open work means the finish is unknown, not done. */
  openLeaves: number;
  openAsks: number;
  /** Open leaves that are blocked (manual blocker or unfinished predecessor) — blocked_digest's count. */
  blocked: number;
}

/** An at-risk or behind leaf on the product overview, with its map. */
export interface ProductOverviewRisk {
  mapId: MapId;
  mapName: string;
  nodeId: NodeId;
  text: string;
  healthSignal: Exclude<HealthSignal, 'on_track'>;
  percentComplete: number;
  dueDate: string | null;
}

/**
 * GET /api/products/:id/overview, `product_status`: is the whole product done,
 * how much is left, what is at risk — over the maps this reader can view only.
 */
export interface ProductOverview {
  product: Product & { isOwner: boolean };
  maps: ProductOverviewMap[];
  combined: {
    /** Remaining effort summed per unit — days are never added to hours. */
    remainingByUnit: Partial<Record<EffortUnit, number>>;
    /** Latest map forecast finish; null when no map has one. */
    forecastFinish: string | null;
    /** Maps with open work but no forecast date — the product finish can't be later-bounded by them. */
    unforecastMaps: number;
    /** Worst map health (worst-child-wins). */
    healthSignal: HealthSignal;
    onTrackMaps: number;
    openAsks: number;
    blocked: number;
  };
  /** At-risk/behind open leaves across the maps, behind first, max 10. */
  risks: ProductOverviewRisk[];
  /** How many there were before the cut to 10. */
  riskCount: number;
  /** Server day (YYYY-MM-DD) the overview was computed on — "N days left" counts from it. */
  today: string;
}

/**
 * A fleet as one reader sees it (REST `GET /api/fleets[/:id]`, `list_fleets`):
 * the connected maps this reader can view, plus how many others it can't.
 */
export interface FleetWithMaps extends Fleet {
  maps: Array<{
    id: MapId;
    name: string;
    fleetShare: number;
    /** The map's own ceiling inside the fleet (0 = this map is on hold). */
    maxActiveClaims: number;
    archivedAt: string | null;
  }>;
  /** Connected maps the reader has no view permission on — named nowhere. */
  hiddenMapCount: number;
  /** The reader owns the fleet: may rename it, set its cap, connect maps. */
  isOwner: boolean;
  /** Claims held now across every connected map (#480) — set against `maxActiveClaims`. */
  activeClaims?: number;
}

export interface MindMap {
  id: MapId;
  workspaceId: string;

  // ── Content ───────────────────────────────────────────────
  name: string;
  description: string | null;
  rootNodeId: NodeId; // every map has exactly one root

  // ── Configuration ─────────────────────────────────────────
  effortUnit: EffortUnit; // hours | days | points
  statusWorkflow: StatusDef[]; // ordered list of statuses
  customFieldDefs: CustomFieldDef[];
  defaultLayout: LayoutMode;
  healthThreshold: number; // 0–1, default 0.2 (at_risk if 20% behind pace)

  // ── Phases ────────────────────────────────────────────────
  /**
   * Project phases of this map (statusWorkflow idiom): definitions live
   * here, nodes reference them via `phaseId`. `position` is the
   * canonical order. Rename/reorder by replacing the array via map
   * update — node phaseIds stay valid because ids are stable.
   *
   * Updates are replace-mode, last-writer-wins: there is no
   * optimistic-concurrency guard on map-level fields, so two concurrent
   * full-array writes silently drop each other's additions (same
   * trade-off as statusWorkflow/customFieldDefs).
   */
  phases: PhaseDef[];

  // ── Baselines ─────────────────────────────────────────────
  baselines: Baseline[];

  // ── WIP limits (kanban) ───────────────────────────────────
  /**
   * Soft cap on the number of nodes that may sit in an "in_progress"
   * category status at once. Enforced as a warning by set_status.
   * null = no limit.
   */
  wipLimit: number | null;

  // ── Gantt / scheduling ────────────────────────────────────
  /**
   * Calendar anchor for the Gantt view. Day 0 of the computed
   * schedule maps to this date. null = fall back to today.
   * ISO 8601 date (YYYY-MM-DD).
   */
  projectStartDate: string | null;
  /**
   * Conversion factor when effortUnit is 'hours': number of working
   * hours per calendar day. Used to map effort-unit offsets to
   * calendar days in the Gantt. Ignored for 'days'. Default 8.
   */
  hoursPerDay: number;

  /**
   * Number of parallel work tracks the scheduler projects onto.
   * View-only knob — the underlying plan (priorities + estimates + deps)
   * doesn't change. 1 = strict serial single-worker view. Default 1.
   */
  workerCount: number;

  /**
   * Who does the map's work (#664): user ids, one per worker track — track
   * t is `workers[t]`. Their personal leave pauses the work on their track;
   * an assigned node follows its assignee's leave instead. Empty / absent =
   * nobody's leave applies. Server source: `maps.workers`.
   */
  workers?: string[];

  /**
   * Fraction of calendar time that actually reaches planned-ticket work
   * (0.05–1.0). Captures the drag of meetings, support, firefighting and
   * unplanned work — a team spending half its time on planned tickets has a
   * focus factor of 0.5, so the same estimated effort takes twice as long in
   * calendar terms. Applied to the *velocity-adjusted* forecast line only
   * (planned finish stays the idealised scheduler baseline), orthogonal to
   * the estimation fudge factor. Default 1.0 = no capacity leakage.
   * On a holiday calendar (#110) it scales working days — weekends and
   * holidays are already out, so do not lower it for them.
   */
  focusFactor: number;

  // ── Pull queue (Leidang) ──────────────────────────────────
  /**
   * This map's cap on concurrently claimed nodes for the pull queue
   * (`get_next_ticket`). Counted across ALL sessions — the constraint it
   * models (CI capacity) is shared, not per-worker. 0 = hold: the queue
   * grants nothing and the fleet drains naturally. Default 0 so a map
   * must opt in before workers can pull from it. In a fleet (#478) it is
   * the map's ceiling; the fleet's own cap limits all its maps together.
   */
  maxActiveClaims: number;
  /**
   * AND-filter fencing what `get_next_ticket` may hand out. Tiny
   * deliberate vocabulary: `version:<versionId>` (effective version via
   * the explicit-assignment-wins ancestor walk) and `type:bug` (node
   * tagged "bug" or "type:bug", case-insensitive — the GitHub label
   * mirror writes `type:bug`). Empty = no fence. A ticket outside the gate is
   * invisible to the pull queue, not deprioritized.
   */
  dispatchGate: string[];
  /**
   * Ordered sort keys ranking the gated ready set: `bugs` (bug-tagged
   * first), `priority` (priorityRank then P0–P3), `size` (effort
   * estimate ascending, nulls last), `age` (oldest first). Empty =
   * default `["bugs", "priority", "age"]`.
   *
   * Exactly ONE parametric entry exists besides the fixed keys:
   * `mix:bugs=<N>` (integer 0–100, at most one entry) deterministically
   * interleaves bug and non-bug tickets at N:(100−N) — the remaining
   * keys sort within each class, N=0 is inert (exactly the ordering
   * without the entry), N=100 hands out all bugs first, and a drained
   * class is back-filled gaplessly by the other. The weave PHASE is
   * persisted server-side per map (maps.dispatch_mix_acc, advanced only
   * on actual grants) so consecutive single-ticket pulls walk the
   * pattern instead of restarting it — internal queue state, not
   * configurable and deliberately absent from this type. Asymmetry by
   * design: the tool schema rejects a second mix entry, the server
   * tolerates one (the first valid entry wins). No weights, no
   * expressions beyond that — an ordered list is still the whole policy
   * language.
   */
  dispatchPolicy: string[];
  /**
   * Profile routing table for `get_next_ticket(sessionId, profile)`.
   * null (default) = profile-blind queue — the parameter stays inert
   * exactly as before #262. See {@link ProfilePolicy} for the rules.
   * Routing only FILTERS eligibility; dispatchPolicy ranking is
   * untouched.
   */
  profilePolicy: ProfilePolicy | null;

  // ── Fleet (#477) ──────────────────────────────────────────
  /**
   * The worker fleet this map is connected to. A map has at most one
   * fleet; a fleet serves any number of maps. null = no fleet. The map's
   * own pull-queue knobs above stay per project: `maxActiveClaims` is this
   * map's ceiling inside the fleet (0 still holds the map), gate / policy /
   * profile decide what is ready here and in which order.
   */
  fleetId: FleetId | null;
  /**
   * This map's weight when its fleet picks between projects (weighted
   * round-robin, #478). 0.1–100, default 1. Inert while the map has no
   * fleet or is the fleet's only map.
   */
  fleetShare: number;
  /**
   * The fleet's repo token may change CI workflows (`.github/workflows/*`).
   * Off by default: CI code can read the repo's secrets, so fleet-written
   * code doesn't get to change it (#507). The setup wizard turns it on for
   * a repo it creates, which has no secrets yet. GitHub App maps only; a
   * PAT/OAuth token goes out as is anyway. Cleared when the map's repo
   * changes. Only the map's creator turns it on; any admin turns it off. Server source: `maps.fleet_can_edit_ci`.
   */
  fleetCanEditCi?: boolean;
  /**
   * Merge risk levels (#740, core mergeRisk.ts): from which level a reviewed
   * fleet PR waits for a person, plus the map's own sensitive and safe path
   * globs. Null/absent = defaults (only `high` waits). Admin and a person
   * only — a fleet key never changes it. Server source: `maps.merge_risk`.
   */
  mergeRisk?: MergeRiskPolicy | null;
  /** Name of `fleetId`, derived at read time by GET /api/maps/:id. Not stored. */
  fleetName?: string | null;

  // ── Product (Products epic) ───────────────────────────────
  /** The product this map belongs to (0..1); null = none. */
  productId: ProductId | null;
  /** Name of `productId`, derived at read time by GET /api/maps/:id. Not stored. */
  productName?: string | null;

  // ── Metadata ──────────────────────────────────────────────
  createdAt: string;
  updatedAt: string;
  createdBy: UserId;
  archivedAt: string | null;
  /**
   * Guided onboarding (setup.ts): when the owner finished or dismissed the
   * setup checklist. null = a new project still showing it. Maps from
   * before the checklist count as set up. Absent = unknown, never shown.
   */
  setupCompletedAt?: string | null;

  // ── GitHub integration ──────────────────────────────────
  githubInstallationId?: string | null;
  githubRepoOwner?: string | null;
  githubRepoName?: string | null;
  /**
   * When true, new GitHub issues on the bound repo are auto-imported as
   * nodes under the map's GitHub Inbox (lazy-created child of root).
   * Default is `false` so existing maps don't flood retroactively on
   * the next catchup sweep — the frontend defaults this to checked on
   * first GitHub connect, so new connections opt in naturally.
   * See packages/server/src/sync/githubIngest.ts for the ingest pipeline.
   */
  autoImportNewIssues?: boolean;
  /**
   * ID of the "GitHub Inbox" node — a child of root that holds
   * auto-ingested issue nodes. Lazily created on first ingest and
   * persisted here so it survives node deletions (the deletion case
   * is handled by treating a dangling ID as "recreate on next ingest").
   */
  githubInboxNodeId?: string | null;
  /**
   * Which issue tracker the map syncs with, derived at read time from the
   * binding (GitHub App installation → github; else the workspace's
   * enabled forge integration). Not stored; null when nothing is bound.
   * The UI labels links, the inbox and the settings with it (`forgeLabel`).
   */
  forgeKind?: ForgeKindName | null;
  /**
   * Derived at read time like `forgeKind`: set when the map names a repo
   * it cannot reach (#513). null = fine, or no repo named.
   */
  forgeProblem?: ForgeProblem | null;
  /**
   * Per-map opt-in for the AI triage pipeline. When true, new GitHub
   * issues bound to this map go through the LLM triage classifier
   * before any node is created; high-confidence place decisions
   * auto-create the node, low-confidence ones wait in the Triage panel.
   * Default false → ingest behaves like vanilla auto-import.
   * Server source: `maps.triage_enabled`.
   */
  triageEnabled?: boolean;
  /**
   * Per-map opt-in for GitHub label write-back. When true, finalized
   * triage decisions write `triage:placed` / `triage:skipped` labels
   * back to the source GitHub issue. Best-effort: a label write failure
   * never blocks the triage flow. Requires `triageEnabled` to do anything.
   * Server source: `maps.triage_label_writeback`.
   */
  triageLabelWriteback?: boolean;
  /**
   * Which LLM this map's content may reach (#375):
   *   - `any`   (default) follow the server-wide provider preference;
   *   - `local` only the local OpenAI-compatible backend — never Claude;
   *             with no local backend configured, AI is simply off here;
   *   - `none`  no AI at all for this map, embeddings included.
   * Every AI entry point (chat, structured features, semantic search,
   * node embedding, issue triage) consults it. Server source:
   * `maps.ai_policy`. Absent = `any`.
   */
  aiPolicy?: AiPolicy;
  /**
   * Draft estimates for committed work (#318): when true (the default), the
   * server's estimate job gives unestimated leaves that are in a todo /
   * in-progress status or in the active version an AI estimate marked
   * `estimateSource: 'ai'`. Local model only; off when `aiPolicy` is none.
   * Server source: `maps.ai_estimate_drafts`.
   */
  aiEstimateDrafts?: boolean;
  /**
   * Draft briefs (19.11.2026): when true (the default), a ready, approved
   * leaf with no brief (core hasBrief) and no person hold gets a
   * description drafted by the map's AI, marked `descriptionSource: 'ai'`,
   * so the fleet can take it; when the AI cannot, its question goes to the
   * brief row on the Questions card. Off when `aiPolicy` is none.
   * Server source: `maps.ai_brief_drafts`.
   */
  aiBriefDrafts?: boolean;
  /**
   * Doc-drift sweep (opt-in, default false): once a week the map's AI
   * checks the repo's markdown docs against the code and files one
   * "Docs: …" ticket per stale doc (server services/docDrift.ts). Off when
   * `aiPolicy` is none or the map has no repo. Server source:
   * `maps.doc_drift_sweep`.
   */
  docDriftSweep?: boolean;
  /**
   * Fill the docs (Showcase 16): the first showcase draft also has the
   * fleet write the missing reference pages (architecture, API, data
   * model, run/test, glossary) — server services/docsFill.ts. Default true
   * for maps created from Showcase 16 on, false for the maps before it.
   * Server source: `maps.docs_fill`.
   */
  docsFill?: boolean;
  /**
   * "Wiki edits need approval first" (default false): what a person saves in
   * the Wiki tab waits as a PR on the Approvals page instead of going live
   * at once (server services/wikiEdits.ts). Changed by map admins only.
   * Server source: `maps.wiki_edits_need_approval`.
   */
  wikiEditsNeedApproval?: boolean;
  /**
   * "Sort new pages with AI" (default true): the map's AI puts a wiki page
   * without a topic into one of the map's topics (server
   * services/wikiTopicSort.ts). Off when `aiPolicy` is none. Changed by map
   * admins only. Server source: `maps.ai_sort_wiki_pages`.
   */
  aiSortWikiPages?: boolean;
  /**
   * "Ask people the open questions on wiki pages" (default false): the
   * questions under "To confirm", "Open questions" or "Offene Fragen" are
   * collected and put to a person (server services/wikiQuestions.ts).
   * Changed by map admins only. Server source: `maps.ask_wiki_questions`.
   */
  askWikiQuestions?: boolean;
  /**
   * "Hold tickets on the same files" (default true, 23.12.2026): a ready
   * ticket whose scopes overlap with what a ticket in flight changes waits
   * for it — the pull hands out the next ready ticket without overlap
   * (core dispatch `sameFilesHolds`). Off = the scopes are not looked at.
   * Server source: `maps.hold_same_files`.
   */
  holdSameFiles?: boolean;
  /**
   * The daily self-check's auto-fixes (server lint/daily.ts), opt-in: rule
   * id → true switches that rule's safe fix on; missing or false = off, its
   * findings become asks. No rule on = the map is not in the daily run. Only rules whose handling is `auto`
   * (core LINT_DAILY) are read. Server source: `maps.lint_auto_fix`.
   */
  lintAutoFix?: LintAutoFix;
  /**
   * Public holidays (#110): a `date-holidays` code — country (`LI`, `AT`) or
   * country-region (`CH-ZH`, `DE-BY`). Null = none. Setting it (or any
   * override) puts the map on a working calendar: the schedule skips
   * weekends and these holidays when it turns effort days into dates.
   * Server source: `maps.holiday_jurisdiction`.
   */
  holidayJurisdiction?: string | null;
  /** Company days off added to, and jurisdiction holidays removed from, the calendar ('YYYY-MM-DD'). */
  holidayOverrides?: HolidayOverrides;
  /**
   * How to see what this map's project runs in production: a URL that
   * returns the deployed commit (JSON `{"commit": "<sha>"}` or a plain
   * sha), or `none` — nothing is deployed. Null = not set yet (the fleet
   * asks once). The server compares it with the bound repo's default
   * branch: merged, not live (core deployProbe.ts). Server source:
   * `maps.deploy_probe`.
   */
  deployProbe?: string | null;
}

export interface HolidayOverrides {
  add: string[];
  remove: string[];
}

/** Per-map AI policy — see `MindMap.aiPolicy`. */
export type AiPolicy = 'any' | 'local' | 'none';
export const AI_POLICIES: readonly AiPolicy[] = ['any', 'local', 'none'];
export function isAiPolicy(v: unknown): v is AiPolicy {
  return v === 'any' || v === 'local' || v === 'none';
}

// ── Comments ────────────────────────────────────────────────────

/**
 * What a comment on a node is. `fleet-note` is a person's note to the
 * fleet agent running the ticket (claude-fleet#92): the worker polls for
 * them, hands them to the agent and marks each one delivered.
 */
export type CommentKind = 'comment' | 'fleet-note';
export const COMMENT_KINDS: readonly CommentKind[] = ['comment', 'fleet-note'];
export function isCommentKind(v: unknown): v is CommentKind {
  return v === 'comment' || v === 'fleet-note';
}

/** A comment on a node as the API returns it. */
export interface NodeComment {
  id: string;
  nodeId: string;
  userId: string;
  /** The author's name — a fleet note is handed to the agent under it. */
  userName?: string | null;
  text: string;
  kind: CommentKind;
  /** fleet-note: when the worker picked it up; null until then (always null for a plain comment). */
  deliveredAt: string | null;
  /** fleet-note: withdrawn by a person with edit — it no longer holds the PR or goes to the agent. Absent/null = not withdrawn. */
  withdrawnAt?: string | null;
  withdrawnBy?: string | null;
  createdAt: string;
  updatedAt: string;
}

// ── User / Workspace / Team ─────────────────────────────────────

export interface User {
  id: UserId;
  email: string;
  name: string;
  /** The name asks are filed under on the Questions card; null = first name. */
  answererName?: string | null;
  avatarUrl: string | null;
  createdAt: string;
}

export interface Workspace {
  id: string;
  name: string;
  slug: string; // URL-friendly identifier
  ownerId: UserId;
  createdAt: string;
}

export interface WorkspaceMember {
  workspaceId: string;
  userId: UserId;
  role: 'owner' | 'admin' | 'member' | 'viewer';
  joinedAt: string;
}

export interface MapPermission {
  mapId: MapId;
  userId: UserId;
  permission: 'view' | 'edit' | 'admin';
}

// ── Version ─────────────────────────────────────────────────────

export interface Version {
  id: VersionId;
  mapId: MapId;
  name: string; // e.g. 'V1', 'V2', '1.0'
  description: string | null;
  status: 'planning' | 'active' | 'released' | 'archived';
  targetDate: string | null; // ISO 8601 date
  sortOrder: number; // display ordering
  /** Ship-date ground truth — set on the transition into 'released',
   *  cleared if the release is reopened. Anchors the forecast scorecard. */
  releasedAt: string | null;
  createdAt: string;
  /** Last write through updateVersion. Null for rows that predate the
   *  column (#331) — the change_events trail starts at the same point. */
  updatedAt?: string | null;
}

// ── Cycle / Sprint ──────────────────────────────────────────────

export interface Cycle {
  id: CycleId;
  mapId: MapId;
  versionId: VersionId | null; // which version this sprint belongs to
  name: string; // e.g. 'Sprint 14', 'April cycle'
  startDate: string; // ISO 8601
  endDate: string;
  status: 'planned' | 'active' | 'completed';
  createdAt: string;
}

// ── Integration ─────────────────────────────────────────────────

export interface Integration {
  id: string;
  workspaceId: string;
  provider: string; // 'github' | 'jira' | 'linear' | 'gitlab'
  config: Record<string, unknown>; // provider-specific
  enabled: boolean;
  createdAt: string;
}

export interface SyncLogEntry {
  id: string;
  integrationId: string;
  nodeId: NodeId;
  direction: 'inbound' | 'outbound';
  fieldsSynced: string[]; // e.g. ['status', 'assigneeIds']
  timestamp: string;
  status: 'success' | 'conflict' | 'error';
  errorMessage: string | null;
}

export interface FieldMapping {
  integrationId: string;
  mindblownField: string; // e.g. 'status', 'priority', 'assigneeIds'
  externalField: string; // e.g. 'state', 'priority', 'assignees'
  valueMapping?: Record<string, string>;
}

/**
 * Is this a lead-time leaf (#654): a wait on someone outside the team.
 * Only leaves wait; a parent's lead time is ignored like its estimate.
 */
export function isLeadTimeNode(node: Pick<Node, 'childrenIds' | 'leadTime'>): boolean {
  return node.childrenIds.length === 0 && (node.leadTime ?? 0) > 0;
}

// ── Scheduling result types ─────────────────────────────────────

export interface ScheduledNode {
  nodeId: NodeId;
  computedStart: number; // days from project start (epoch-like offset)
  computedEnd: number;
  duration: number;
  /** Set when the node has a due date and its projected end lands after it
   *  (#113): how far past, in scheduler units. Absent = on time / no due date. */
  dueOverrun?: number;
  /** True for a lead-time leaf (#654): the bar is a wait on someone
   *  outside the team, not worker effort. */
  waiting?: boolean;
}

export interface CriticalPathResult {
  /** Ordered chain of node IDs on the critical path. */
  path: NodeId[];
  /** Total project duration. */
  totalDuration: number;
  /** Float per node (0 = on critical path). */
  float: Record<NodeId, number>;
}

// ── Wiki bookmarks (Wiki bookmarks 2/3) ─────────────────────────

/**
 * A saved wiki page or section. `mine` = the reader's own list (per user,
 * per map); `team` = the map's shared list (Wiki bookmarks 3/3). Opened
 * through the 1/3 section link: `?page=<docPath>&at=<headingId>`.
 */
export interface WikiBookmark {
  id: string;
  mapId: string;
  scope: 'mine' | 'team';
  /** Repo path of the doc, as list_docs prints it. */
  docPath: string;
  /** The heading's anchor id; null = the page itself. */
  headingId: string | null;
  label: string;
  position: number;
  createdBy: string | null;
  createdAt: string;
}

// ── Convenience: a lookup map ───────────────────────────────────

export type NodeMap = Map<NodeId, Node>;
