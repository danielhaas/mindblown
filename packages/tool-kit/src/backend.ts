/**
 * ToolBackend is the abstract execution surface tool handlers call through.
 *
 * Two implementations exist:
 * - packages/mcp: HTTP client (api.ts) — talks to a remote MindBlown server
 * - packages/server: direct DB — runs inside the server process
 *
 * Adding a new backend method requires adding it to both implementations.
 */

import type { WikiAnswerDecision, WikiAnswerDecisionInput, WikiQuestion, WikiQuestionAnswerInput, WikiQuestionForMe, WikiQuestionList } from '@mindblown/core';
import type { MapDetail, MapSummary, MoveNodeToMapResult, NodeWithComputed, PhaseDef, ProfilePolicy } from './types.js';
import type { AskCheck, AskCheckInput, AskHelpItem, AskRouteView, AskSuggestResult, DecideProposalInput, DecisionEntry, IdeaCreditProposals, IdeaCreditResult, OutcomeDraft, OutcomeDraftRun, PeoplePage, PersonProfile, PersonProfileInput, Proposal, ProposalDetail, ProposeInput } from '@mindblown/core';
import type { CommentKind, NodeComment, AskAnswerInput, AskCounts, AskDocumentMeta, AskRow, SessionTicket, AskStatus, AskWritePlan, FleetJournal, FleetRollup, FleetTickPayload, FleetWithMaps, ProductWithMaps, ProductOverview, PendingApprovalList, ReporterCheckList, WaitingOnHumansResult, DeployedResult, PrSummary, MergePrResult, PrsWaitingList, TrustPolicy, MergeRiskPolicy, WebhookEvent, WebhookEventStat, WebhookSubscription, LeaveRange, AnswererSetting, SlackSettings, MapSetupView, PersonSetupView, SuggestionList, SuggestionDismissal, Showcase, ShowcaseView, ShowcaseChapter, ShowcaseChapterInput, ShowcaseSuggestion, ShowcaseSuggestionStatus, DocDriftRun, DocChange, ReaderAsk, DocsFillReadiness, DocsFillStart, ReaderVisibility, WikiSetupStatus, WikiCitationHit, WikiBookmark, WikiTopic, ProductWiki, ProductWikiSearch, WikiTopicSuggestion, WikiOverlaps, WikiOverlapDraft, WikiPageRef } from '@mindblown/core';

/** What MindBlown last received from the Leidang fleet (GET /api/maps/:id/fleet, /api/fleets/:id/fleet). */
export interface FleetStatusResult {
  /** The fleet the telemetry belongs to (#479); null = the map has no fleet. Absent from pre-#479 servers. */
  fleetId?: string | null;
  /**
   * `mapIds` = the maps the host serves that the reader can view (#479). Claims
   * on maps the reader can't view come as `claim: { redacted: true }`.
   */
  hosts: { host: string; generatedAt: string; receivedAt: string; mapIds?: string[]; rollup: FleetRollup }[];
  ticks: { id: string; tickAt: string; receivedAt: string; payload: FleetTickPayload }[];
  /** Server clock at read time — staleness is judged against this, not the caller's clock. */
  now: string;
  /** The tick window the server applied (defaults and clamps included) — absent from pre-history servers. */
  window?: { since: string | null; until: string | null; limit: number };
}

/** History window for `getFleetStatus` — `since` ISO 8601; without it the read is "latest 20 ticks". */
export interface FleetStatusOptions {
  since?: string;
  limit?: number;
}

/** Window for `getFleetJournal` — ISO 8601; the server defaults to the trailing 24 h and caps at 31 days. */
export interface FleetJournalOptions {
  from?: string;
  to?: string;
}

/** GET /api/maps/:id/fleet-journal — what the fleet did in the window, assembled by core `buildFleetJournal`. */
export interface FleetJournalResult {
  journal: FleetJournal;
  /** Fleet-wide read (#479): the maps covered — entries name theirs by `mapId`. */
  maps?: { id: string; name: string }[];
  now: string;
}

// ── Asks inbox (/leidang-asks) ─────────────────────────────────────

export interface AskListOptions {
  /** Default open. */
  status?: AskStatus | 'all';
  hint?: string;
  answerer?: string;
  /** Rows answered at/after this ISO timestamp. */
  since?: string;
  limit?: number;
  /** Fleet read only (Products 3/7): only the product's maps — no fleet-level asks. */
  productId?: string;
  /** Also the steps not due yet (Delegate 2/3, Ask.waitingFor) — list_asks folds them. */
  notYet?: boolean;
}

/** GET /api/maps/:id/asks, /api/fleets/:id/asks */
/** route_ask: exactly one of userId / to / anyone. */
export interface AskRouteInput {
  userId?: string | null;
  /** A member by user id, email or name (core matchMember). */
  to?: string;
  anyone?: boolean;
  whoKnows?: string | null;
  urgent?: boolean;
}

export interface AskListResult {
  items: AskRow[];
  counts: AskCounts;
  /** When the collector last pushed — null until the first push. */
  pushedAt: string | null;
  meta: AskDocumentMeta | null;
  /** #479: which map's push `meta` is from (its counts are that project's); null = fleet-wide push. */
  pushedFor?: string | null;
  now: string;
  /** Fleet read (#479): the maps covered — rows name theirs by `mapId` (null = fleet-level). */
  maps?: { id: string; name: string }[];
  /** With `notYet`: the tickets that wait for a session (flag_blocker kind session). */
  sessions?: SessionTicket[];
}

/** POST /api/maps/:id/asks/:askId/answer */
/** fleet_check_blockers: which blocker rows went to the fleet, and which could not. */
export interface FleetCheckResult {
  sent: Array<{ askId: string; mapId: string; action: 'fleet-fix' | 'fleet-check' }>;
  failed: Array<{ askId: string; mapId: string; error: string }>;
}

export type AskAnswerResult = AskAnswerWritten | AskAlreadyResolved;

/** A derived ask whose cause is settled (its PR closed, its ticket done): nothing was written. */
export interface AskAlreadyResolved {
  /** Why the ask is gone. */
  alreadyResolved: string;
  ok: true;
  ask: null;
  plan: null;
  node: null;
}

export interface AskAnswerWritten {
  alreadyResolved?: undefined;
  ask: AskRow;
  plan: AskWritePlan;
  /** False when a planned write failed — the row's `writes` say which. */
  ok: boolean;
  node: { id: string; status: string | null } | null;
}

// ── Triage shapes (#96 Phase 3) ────────────────────────────────────
// Mirrors the persisted `triage_decisions` row, plus the per-request
// filter set the HTTP route accepts.

export type TriageDecisionKind = 'place' | 'skip' | 'uncertain';

export interface TriageDecisionRow {
  id: string;
  mapId: string;
  externalId: string;
  issueTitle: string;
  issueState: 'open' | 'closed';
  decision: TriageDecisionKind;
  reason: string;
  confidence: number;
  placedNodeId: string | null;
  decidedAt: string;
  decidedBy: 'auto' | 'operator';
  reviewed: boolean;
  reviewedAt: string | null;
  reviewedBy: string | null;
}

export interface TriageListFilters {
  reviewed?: boolean;
  decision?: TriageDecisionKind;
  minConfidence?: number;
  maxConfidence?: number;
  issueState?: 'open' | 'closed';
  since?: string;
  limit?: number;
}

export interface TriageListResult {
  mapId: string;
  /**
   * Total number of rows matching the filter set, BEFORE the limit is
   * applied. Phase 3 follow-up (#104 item 12) — surfaces the true match
   * count so the MCP tool can render "Showing N of M". Prior to this
   * change `total` reflected the returned page size, which was useless
   * when the limit clipped the result set.
   */
  total: number;
  /**
   * Number of rows in `decisions` (after the server-side limit clip).
   * `returned <= total`; when they differ the MCP tool renders the
   * "of M total" suffix on its summary line.
   */
  returned: number;
  decisions: TriageDecisionRow[];
}

export interface TriageActionResult {
  decisionId: string;
  status: string;
  nodeId?: string | null;
  decision?: TriageDecisionKind;
  confidence?: number;
  reason?: string;
  parentNodeId?: string | null;
  placedNodeId?: string | null;
}

// ── Not-in-MindBlown unified view (#140) ─────────────────────────
// One result shape covers four buckets: skip + reviewed (skipped),
// skip + unreviewed (pending-skipped), uncertain, and orphans (GH
// issues that have no triage_decisions row + no node in the map).
// The orphan branch needs a live GitHub fetch; if it's unavailable
// (no integration / API error) the route still returns the decision-
// row buckets and signals via `orphansAvailable`/`orphansError`.

export type NotInMindBlownKind =
  | 'skipped'
  | 'pending-skipped'
  | 'uncertain'
  | 'orphan';

export interface NotInMindBlownItem {
  kind: NotInMindBlownKind;
  // Decision-row buckets carry these; orphans have neither.
  triageDecisionId?: string;
  decision?: 'skip' | 'uncertain';
  reason?: string;
  confidence?: number;
  decidedAt?: string;
  // Always set.
  externalId: string;
  issueTitle: string;
  issueState: 'open' | 'closed';
  issueUrl: string;
}

export interface NotInMindBlownFilters {
  bucket?: NotInMindBlownKind | 'all' | 'orphans';
  limit?: number;
  since?: string;
}

export interface NotInMindBlownResult {
  mapId: string;
  bucket: string;
  total: number;
  returned: number;
  orphansAvailable: boolean;
  orphansError: string | null;
  items: NotInMindBlownItem[];
}

// ── Orchestration substrate (#111) ─────────────────────────────────

export interface ReadyNode {
  id: string;
  text: string;
  status: string | null;
  priority: string | null;
  priorityRank: number | null;
  scopes: string[];
  claimedBySession: string | null;
  claimedAt: string | null;
  parentId: string | null;
  /** Ancestor titles below the root, top-down — where the leaf sits (#323). */
  breadcrumb?: string[];
  /** Nodes that list this one as a dependency predecessor — what waits on it. */
  dependents?: number;
}

/** Which sprint(s) a ready_nodes call was scoped to (#323). */
export interface ReadySprintScope {
  /** 'active' = the map's active sprint(s); 'all' = no sprint filter; 'cycle' = one named sprint. */
  mode: 'active' | 'all' | 'cycle';
  cycles: Array<{ id: string; name: string }>;
  /** Set when the requested scope could not apply (e.g. no active sprint → whole map). */
  note?: string;
}

export interface ReadyNodesResult {
  mapId: string;
  ready: ReadyNode[];
  total: number;
  returned: number;
  sprintScope?: ReadySprintScope;
  /**
   * Ready leaves held by a missing approval (#492), on the ticket or an
   * open ancestor — work a trusted person still has to let through. Not
   * counted in `total`.
   */
  awaitingApproval: Array<{ id: string; text: string; approval: 'proposed' | 'rejected'; heldBy: { id: string; text: string } | null }>;
  /**
   * Ready leaves inside the dispatch gate but without a brief (core
   * `hasBrief`) — get_next_ticket refuses them. Map-wide, not in `total`.
   */
  needsBrief?: Array<{ id: string; text: string; reason: string }>;
  /**
   * Ready leaves the map's dispatch gate keeps out — the fleet never pulls
   * them. `missedGate` = the gate entries they fail. Map-wide, not in `total`.
   */
  outsideGate?: Array<{ id: string; text: string; reason: string; missedGate: string[] }>;
  /**
   * Leaves filed less than 2 minutes ago (core JUST_FILED_GRACE_MS) — not
   * pulled yet, so the filer can add children and dependencies first.
   * Map-wide, not in `total`.
   */
  justFiled?: Array<{ id: string; text: string; pullableInSeconds: number }>;
  /**
   * Ready leaves that wait for a ticket in flight on the same files (core
   * `sameFilesHolds`: their scopes overlap with its open PR's files or its
   * scopes) — get_next_ticket passes them over. `reason` reads
   * `waits for "<ticket>": same files (<areas>)`. Map-wide, not in `total`.
   */
  sameFiles?: Array<{ id: string; text: string; reason: string; waitsFor: { id: string; text: string }; areas: string[] }>;
}

export interface ClaimNodeResult {
  node: { id: string; text: string; claimedBySession: string | null; claimedAt: string | null };
  claimed: boolean;
  warned: boolean;
  warning?: string;
}

export interface ReleaseNodeResult {
  node: { id: string; text: string };
  /** True when this call actually cleared a claim; false when nothing was claimed. */
  released: boolean;
  /**
   * True when the node was already unclaimed at call time (#118 issue 5).
   * `released` is false in this case — the call is a no-op success.
   * Callers logging "claim cleared" should suppress when this is true.
   */
  alreadyReleased?: boolean;
}

/** flag_blocker's input (`POST /api/maps/:id/nodes/:nodeId/flag-blocker`). */
export interface FlagBlockerInput {
  /** Omitted = unkinded free text: classified after an hour. */
  kind?: 'question' | 'person-step' | 'session' | 'external' | 'waits-on';
  reason: string;
  answerer?: string;
  options?: string[];
  /** What choosing an option does to the ticket, by option text; not listed = back to the fleet. */
  optionNext?: Record<string, 'fleet' | 'done' | 'mine'>;
  recheckDays?: number;
  /** person-step: when the step is done. */
  doneMeans?: string;
  waitsOn?: string;
}

/** What flag_blocker wrote. */
export interface FlagBlockerResult {
  node: NodeWithComputed;
  kind: FlagBlockerInput['kind'] | null;
  /** waits-on: the ticket the node now depends on. */
  dependsOn?: { id: string; text: string };
  /** The node is in a parked branch: these parked nodes (nearest first) hold its ask until un-parked (#701). */
  heldByParked?: { id: string; text: string }[];
}

/** Result of releasing a parked ("blocked") ticket back into the queue. */
export interface UnblockNodeResult {
  node: { id: string; text: string; status: string | null; claimedBySession: string | null };
  /**
   * True when the status was moved back to the workflow's todo status —
   * i.e. the ticket is pullable again. False when the node is done, still
   * claimed by a session, or already in todo.
   */
  statusReset: boolean;
  /**
   * Set when the `blocked` label could not be taken off the linked issue
   * (#622). The node is unblocked regardless.
   */
  labelError?: string;
}

export interface ConflictEntry {
  id: string;
  text: string;
  status: string | null;
  claimedBySession: string | null;
  overlappingScopes: string[];
}

/** Nodes sharing one GitHub issue link — the duplicate-node pattern. */
export interface DuplicateLinkGroup {
  externalId: string;
  nodes: Array<{
    id: string;
    text: string;
    percentComplete: number | null;
    hasChildren: boolean;
  }>;
}

// ── Pull queue: get_next_ticket (Leidang) ──────────────────────────

/**
 * Self-contained work brief handed to a pulling session. The receiving
 * worker has a fresh context and no memory — everything it needs to
 * start must be in here (or one hop away via the GitHub links).
 */
export interface TicketBrief {
  id: string;
  mapId: string;
  text: string;
  /** Description rendered to plain text (ProseMirror walked). */
  description: string;
  priority: string | null;
  priorityRank: number | null;
  tags: string[];
  scopes: string[];
  /** Effective version (own or ancestor-inherited). */
  versionId: string | null;
  effortEstimate: number | null;
  githubLinks: Array<{ externalId: string; url: string }>;
  claimedAt: string | null;
  /**
   * A check run ("Fleet can fix it" on a blocker): the blocker it was
   * handed out past. The worker gets past it, or writes down what a person
   * must do.
   */
  check?: { blockedReason: string };
  /**
   * Approved work that stops at an open PR (#492, claude-fleet#70): the
   * worker opens the PR, marks the node done and leaves the merge to a
   * person. Absent = trusted work, merged and deployed as before. Names
   * are display names (a forge login for a forge author); approvedBy null =
   * approved by the map's trust policy.
   */
  approval?: { merge: 'pr-only'; reportedBy: string | null; approvedBy: string | null };
  /**
   * Questions a trusted person posted on the linked issue (approve & ask)
   * and approved without waiting for: the worker picks a sensible default
   * for each and lists what it assumed in the PR description. Comments on
   * the issue are not approved text — the worker does not act on them.
   */
  openQuestions?: { questions: string[]; askedAt: string };
}

export interface SkippedTicket {
  id: string;
  text: string;
  /**
   * needs-brief: no description and no linked issue; human-only: tagged for
   * a person (#266) or flagged with a blocker; awaiting-approval: not
   * approved yet (#492), on the ticket or an open ancestor; milestone: the
   * gate `milestone:current` holds it until `waitingFor` is done (#675);
   * same-files: a ticket in flight (`waitsFor`) changes the same files
   * (`areas`) — it waits until that one is done, released, blocked or waits
   * on a person for 2 hours (core sameFilesHolds).
   */
  reason: 'needs-brief' | 'human-only' | 'awaiting-approval' | 'milestone' | 'same-files';
  /** The milestone a `milestone` ticket waits for; the ticket's title a `same-files` one waits for. */
  waitingFor?: string;
  /** same-files: the ticket in flight it waits for. */
  waitsFor?: { id: string; text: string };
  /** same-files: the files or narrow areas both touch. */
  areas?: string[];
  /** The skip tag, for human-only. */
  tag?: string;
  /** The manual blocker text, for human-only. */
  blockedReason?: string;
  /** The stamp's state, for awaiting-approval. */
  approval?: 'proposed' | 'rejected';
  /** The open ancestor carrying the tag/blocker/stamp, when the hold is inherited. */
  heldBy?: { id: string; text: string };
  /** The node's map — set on fleet pulls, which look at several maps. */
  mapId?: string;
}

/** Why one map of a fleet pull gave no ticket (#478). */
export interface FleetPullMapOutcome {
  mapId: string;
  name: string;
  /** hold = the map's cap is 0; cap = the map is at its own ceiling; empty = nothing dispatchable; archived = on hold by archive. */
  reason: 'hold' | 'cap' | 'empty' | 'archived';
  /** With `empty`: ready tickets this map's gate keeps out. */
  gatedOut?: GatedOutCount;
}

/**
 * Ready tickets outside the dispatch gate — what an idle fleet would take
 * if the gate let them in. Set with `empty` only, when there are any.
 */
export interface GatedOutCount {
  count: number;
  /** Of them, with no version (own or inherited). */
  unversioned: number;
}

export interface GetNextTicketResult {
  granted: boolean;
  /**
   * Set when granted is false: `hold` = the map's cap is 0, `cap` = the map's
   * active claims have reached its ceiling, `fleet_cap` = the map's fleet is
   * at its total cap (a fleet cap of 0 = no limit, never this) although the
   * map itself is not, `empty` = nothing
   * dispatchable inside the gate. A fleet pull reports `hold` / `cap` only
   * when every map it looked at said so; `maps` has the per-map reasons.
   */
  reason?: 'hold' | 'cap' | 'fleet_cap' | 'empty';
  /** Currently claimed node count (incl. the fresh claim when granted) — the map's, or on a fleet pull the fleet's. */
  active: number;
  cap: number;
  ticket?: TicketBrief;
  /** Ready nodes refused for having no brief (auto-tagged needs-brief). */
  skipped: SkippedTicket[];
  /** The granted ticket's map (fleet pulls; map pulls set it too). */
  mapId?: string;
  mapName?: string;
  /** Set when the map belongs to a fleet: claims across all its maps against the fleet cap. */
  fleet?: { id: string; name: string; active: number; cap: number };
  /** Fleet pulls only: maps that gave nothing, and why. */
  maps?: FleetPullMapOutcome[];
  /**
   * With `empty`: ready tickets the gate keeps out (summed over the maps on
   * a fleet pull). "empty" then means "nothing inside the gate", not
   * "nothing to do" — the map owner gets a question about them.
   */
  gatedOut?: GatedOutCount;
  /**
   * Granted: where the ticket's code lives — the map's forge binding (#507).
   * null = the map has no repo connected. No credential here; a fleet key
   * fetches those per ticket (POST /api/fleets/:id/repo-credentials).
   */
  repo?: TicketRepo | null;
}

/** A map's repo, without credentials (#507). */
export interface TicketRepo {
  forge: 'github' | 'gitea';
  owner: string;
  name: string;
  /** The repo's page, e.g. https://gitea.example/dan/crm2. */
  webUrl: string;
  /** HTTPS clone URL. */
  cloneUrl: string;
  apiBaseUrl: string;
}

/**
 * A map's repo plus what the fleet may do with it — the body of
 * POST /api/fleets/:id/repo-credentials (#507).
 */
export interface TicketRepoCredentials extends TicketRepo {
  token: string;
  /**
   * HTTPS user for git with the token as password. Both forges accept it:
   * GitHub takes `x-access-token` for PATs and App tokens, Gitea ignores
   * the user when the password is a token.
   */
  gitUsername: 'x-access-token';
  /**
   * The map's `fleetCanEditCi`, on every forge. Only a GitHub App token
   * enforces it by itself (no Workflows permission when false); a PAT,
   * Gitea token or a push over SSH can change CI regardless, so the worker
   * refuses workflow changes itself when this is false.
   */
  canEditCi: boolean;
}

export interface ConflictScanResult {
  /** null in map-wide mode (no candidate given). */
  candidateId: string | null;
  candidateScopes: string[];
  conflicts: ConflictEntry[];
  /**
   * GitHub links attached to more than one node. Per-candidate scans
   * restrict this to the candidate's own links; map-wide scans (no
   * candidateNodeId) report every duplicated link in the map.
   */
  duplicateLinks: DuplicateLinkGroup[];
}

/** Options of the Markdown timeline export (#637). */
export interface ExportMarkdownOptions {
  /** Render this subtree instead of the whole map. */
  rootNodeId?: string;
  /** 'summary' (default) leaves out node ids and effort; 'full' adds them. */
  detail?: 'summary' | 'full';
  /** IANA zone for the "generated" stamp; default UTC. */
  timeZone?: string;
}

/** What publish_to_wiki did (#637). */
export interface WikiPublishResult {
  documentId: string;
  documentUrl: string;
  /** true = the first publish created the page; false = it updated the same one. */
  created: boolean;
  publishedAt: string;
}

export interface FrozenBaseline {
  id: string;
  name: string;
  createdAt: string;
  /** Nodes whose projected bar the baseline holds. */
  nodeCount: number;
  /** Oldest baselines dropped to stay at the per-map cap (10). */
  dropped?: string[];
}

/** A prior-art run on a node (`GET/POST /api/maps/:id/nodes/:nodeId/prior-art`). */
export interface PriorArtRunView {
  runId: string;
  nodeId: string;
  mapId: string;
  state: 'running' | 'done' | 'failed';
  startedAt: string;
  finishedAt?: string;
  /** When done: the attached report — pass to `read_attachment`. */
  attachmentId?: string;
  error?: string;
}

export interface ToolBackend {
  listMaps(): Promise<MapSummary[]>;
  getMap(mapId: string): Promise<MapDetail>;
  createMap(
    name: string,
    description?: string,
    options?: { aiPolicy?: 'any' | 'local' | 'none' },
  ): Promise<{ id: string; name: string }>;
  updateMap(
    mapId: string,
    fields: {
      name?: string;
      description?: string | null;
      wipLimit?: number | null;
      projectStartDate?: string | null;
      hoursPerDay?: number;
      workerCount?: number;
      /** #664 — who does the map's work, one user id per worker track. */
      workers?: string[];
      focusFactor?: number;
      maxActiveClaims?: number;
      dispatchGate?: string[];
      dispatchPolicy?: string[];
      profilePolicy?: ProfilePolicy | null;
      fleetId?: string | null;
      fleetShare?: number;
      fleetCanEditCi?: boolean;
      /** Products epic — the product the map belongs to; null takes it out. */
      productId?: string | null;
      autoImportNewIssues?: boolean;
      aiPolicy?: 'any' | 'local' | 'none';
      aiEstimateDrafts?: boolean;
      aiBriefDrafts?: boolean;
      docDriftSweep?: boolean;
      docsFill?: boolean;
      /** Admin only: wiki edits by people wait for approval instead of going live at once. */
      wikiEditsNeedApproval?: boolean;
      /** Admin only: the AI sorts new wiki pages into the map's topics. */
      aiSortWikiPages?: boolean;
      /** Admin only: people are asked the open questions on wiki pages. */
      askWikiQuestions?: boolean;
      /** The pull holds tickets on the same files as work in flight (core sameFilesHolds). */
      holdSameFiles?: boolean;
      lintAutoFix?: Partial<Record<string, boolean>>;
      holidayJurisdiction?: string | null;
      holidayOverrides?: { add: string[]; remove: string[] };
      deployProbe?: string | null;
      phases?: PhaseDef[];
      archived?: boolean;
      /** Guided onboarding: finish (true) or reopen (false) the setup checklist. */
      setupCompleted?: boolean;
      /** #491 — admin only; null = back to the defaults. */
      trustPolicy?: TrustPolicy | null;
      /** #740 — admin and a person only; null = back to the defaults. */
      mergeRisk?: Partial<MergeRiskPolicy> | null;
    },
  ): Promise<MapSummary>;
  deleteMap(mapId: string): Promise<void>;
  // ── Fleets (#477) — not map-scoped: the server scopes them to the caller ──
  listFleets(): Promise<FleetWithMaps[]>;
  createFleet(name: string, maxActiveClaims?: number): Promise<FleetWithMaps>;
  updateFleet(fleetId: string, fields: { name?: string; maxActiveClaims?: number; autoCheckBlockers?: boolean }): Promise<FleetWithMaps>;
  // ── Products (Products epic) — not map-scoped: the server scopes them to the caller ──
  listProducts(): Promise<ProductWithMaps[]>;
  createProduct(name: string): Promise<ProductWithMaps>;
  /** Products 2/7: per visible map + combined — finish, remaining, health, risks (GET /api/products/:id/overview). */
  getProductOverview(productId: string): Promise<ProductOverview>;
  /** The wikis of the product's maps as one, as the caller may see each — `GET /api/products/:id/wiki`. */
  getProductWiki(productId: string): Promise<ProductWiki>;
  /** Its pages that match, best first — `GET /api/products/:id/wiki/search?q=`. */
  searchProductWiki(productId: string, query: string): Promise<ProductWikiSearch>;
  /** Pages that cover the same subject: the last check and what waits for a decision — `GET …/wiki/overlaps`. */
  getWikiOverlaps(productId: string): Promise<WikiOverlaps>;
  /** Start the check (owner); it runs in the background — `POST …/wiki/overlaps/check`. */
  checkWikiOverlaps(productId: string): Promise<WikiOverlaps>;
  /** The texts a decision would save; saves nothing — `POST …/wiki/overlaps/:groupId/draft`. */
  draftWikiOverlap(productId: string, groupId: string, input: { decision: 'main' | 'merge'; main: WikiPageRef; covered?: WikiPageRef[] }): Promise<WikiOverlapDraft>;
  /** `POST …/wiki/overlaps/:groupId/decide`. */
  decideWikiOverlap(productId: string, groupId: string, input: WikiOverlapDecideInput): Promise<WikiOverlaps>;
  /** The page has no main page any more — `DELETE …/wiki/main-page`. */
  removeWikiMainPage(productId: string, mapId: string, path: string): Promise<void>;
  /** One topic list for all maps of the product, or each map's own again (owner) — `PUT …/wiki/shared-topics`. Answers the product's list. */
  setProductSharedTopics(productId: string, on: boolean): Promise<WikiTopic[]>;
  /** The product's topic list (owner); like the map ones below — `POST/PATCH/DELETE /api/products/:id/wiki/topics`. */
  addProductWikiTopics(productId: string, names: string[]): Promise<WikiTopic[]>;
  updateProductWikiTopic(productId: string, topicId: string, input: { name?: string; position?: number; forProduct?: boolean }): Promise<WikiTopic[]>;
  deleteProductWikiTopic(productId: string, topicId: string): Promise<WikiTopic[]>;
  /** The first pages of one of its topics, over all maps; edit on the maps of the pages — `PUT …/wiki/topics/:topicId/first-pages`. */
  setProductFirstPages(productId: string, topicId: string, pages: WikiPageRef[]): Promise<{ topic: WikiTopic; pages: WikiPageRef[] }>;
  /** Freeze the current projected schedule as a named baseline (#113). */
  freezeBaseline(mapId: string, name?: string): Promise<FrozenBaseline>;
  /** The map (or a subtree) as a Markdown timeline for readers outside the project (#637). */
  exportMarkdown(mapId: string, opts?: ExportMarkdownOptions): Promise<string>;
  // ── Personal leave (#664) — not map-scoped: the caller's own days off ──
  listLeave(): Promise<LeaveRange[]>;
  addLeave(input: { startDate: string; endDate: string; note?: string | null }): Promise<LeaveRange>;
  removeLeave(leaveId: string): Promise<void>;
  // ── Answerer name — not map-scoped: the name the caller's asks are filed under ──
  getAnswererName(): Promise<AnswererSetting>;
  /** null clears it (back to the first name). */
  setAnswererName(name: string | null): Promise<AnswererSetting>;
  // ── Slack DMs (#690) — not map-scoped: always the caller's own link ──
  getSlackSettings(): Promise<SlackSettings>;
  /** DMs that Slack account a six-digit code; the link counts once verifySlackLink gets it back. */
  startSlackLink(slackUserId: string): Promise<SlackSettings>;
  verifySlackLink(code: string): Promise<SlackSettings>;
  /** Replace the list of maps whose items are not DM'd. */
  setSlackMuted(mapIds: string[]): Promise<SlackSettings>;
  /** The daily digest also as one Slack DM (#712), independent of the mail. */
  setSlackDigest(digest: boolean): Promise<SlackSettings>;
  unlinkSlack(): Promise<SlackSettings>;
  // ── Setup catalogue — every capability, on or off ──
  /** The map's capabilities (map admins; REST GET /api/maps/:id/setup). */
  getMapSetup(mapId: string): Promise<MapSetupView>;
  /** The caller's own capabilities (REST GET /api/me/setup); not map-scoped. */
  getPersonSetup(): Promise<PersonSetupView>;
  // ── Setup suggestions (#723) — always the caller's own ──
  /** Open suggestions (REST GET /api/maps/:id/suggestions, or /api/me/suggestions without a mapId). */
  listSuggestions(mapId?: string): Promise<SuggestionList>;
  /** Not now (7 days) / Never (REST POST /api/maps/:id/suggestions/:key/dismiss). */
  dismissSuggestion(mapId: string, key: string, choice: SuggestionDismissal): Promise<{ ok: true; choice: SuggestionDismissal; until: string | null }>;
  /** Push the timeline to the workspace's wiki: create the page once, update it after (#637). */
  publishToWiki(mapId: string): Promise<WikiPublishResult>;
  // ── Showcase: the map's guided read-through ──
  /** The showcase with the dives the caller may see (REST GET /api/maps/:id/showcase). */
  getShowcase(mapId: string): Promise<ShowcaseView>;
  /** Change one chapter — map admins (REST PATCH /api/maps/:id/showcase/chapters/:chapterId). */
  updateShowcaseChapter(mapId: string, chapterId: string, fields: ShowcaseChapterInput): Promise<ShowcaseChapter>;
  /** Reader suggestions: all for an admin, the caller's own otherwise (REST GET /api/maps/:id/showcase/suggestions). Deciding is not here: a person decides in the UI. */
  listShowcaseSuggestions(mapId: string, opts?: { status?: ShowcaseSuggestionStatus }): Promise<ShowcaseSuggestion[]>;
  /**
   * "Draft a showcase" — map admins (REST POST /api/maps/:id/showcase/draft): a ticket on the map for its
   * fleet to write the draft from the code. An open draft ticket comes back as it is (`created: false`).
   * A map without a repo or a fleet, or with a published showcase, is refused with the reason.
   */
  draftShowcase(
    mapId: string,
    input: { audience?: string },
  ): Promise<{ node: { id: string; text: string; status: string | null }; created: boolean; docsFill?: DocsFillStart | null }>;
  /**
   * The quick version of a map with no showcase — map admins (REST POST /api/maps/:id/showcase/quick):
   * written in seconds from the README, docs and map (the map's AI within its policy, else assembled),
   * stored as the draft showcase. Refused (409) when the map has a showcase.
   */
  buildQuickShowcase(mapId: string): Promise<{ showcase: Showcase; chapters: number; via: 'ai' | 'assembled'; fallback: string | null }>;
  /**
   * Import the fleet's draft now — map admins (REST POST /api/maps/:id/showcase/draft/import): reads
   * docs/showcase-draft.md from the default branch and stores it as the draft showcase, as a draft
   * ticket's merge does. For a merge MindBlown did not hear of. A file that cannot be read or parsed,
   * or a published showcase, is refused with the reason.
   */
  importShowcaseDraft(mapId: string): Promise<{ imported: true; chapters: number; openQuestions: number }>;
  /**
   * "Add this to the docs" (Showcase 15, REST POST /api/maps/:id/showcase/ask/docs — view is enough): the map's AI
   * writes a docs/ section on the question's topic from the code, a second AI call checks it, and the PR merges
   * on its own when every guard holds — else it waits for a person, with the reasons.
   */
  addAnswerToDocs(mapId: string, question: string): Promise<DocChange>;
  /** Docs written from readers' questions, newest first — map admins (REST GET /api/maps/:id/showcase/doc-changes). */
  listDocChanges(mapId: string): Promise<DocChange[]>;
  /**
   * Readers' questions on the wiki ("Ask about this project", #811), newest first — a map admin gets
   * everyone's, anyone else only their own (REST GET /api/maps/:id/reader-asks).
   */
  listReaderAsks(mapId: string): Promise<ReaderAsk[]>;
  /** The same for the wiki of a product: one's own, and those whose maps one can all open and administers one of (REST GET /api/products/:id/wiki/asks). */
  listProductReaderAsks(productId: string): Promise<ReaderAsk[]>;
  /** Fill the docs (Showcase 16) — map admins (REST GET /api/maps/:id/showcase/docs-fill): can it fill, under way, offered. */
  getDocsFill(mapId: string): Promise<DocsFillReadiness>;
  /**
   * Start a docs fill — map admins (REST POST /api/maps/:id/showcase/docs-fill): the gap check, then a
   * "Fill the docs" ticket for the map's fleet (none when every page is covered; an open one comes back as it is).
   */
  startDocsFill(mapId: string): Promise<DocsFillStart>;
  // ── Open questions on wiki pages (services/wikiQuestions) ──
  /** The questions on the map's pages: who is asked, and for editors the answers — `GET /api/maps/:id/wiki/questions`. */
  listWikiQuestions(mapId: string): Promise<WikiQuestionList>;
  /** Those the caller is asked now — `GET …/wiki/questions/for-me`. */
  listWikiQuestionsForMe(mapId: string): Promise<{ items: WikiQuestionForMe[] }>;
  /** Send the first collection off (admin) — `POST …/wiki/questions/send`. */
  sendWikiQuestions(mapId: string): Promise<{ sent: number }>;
  /** Choose who is asked (edit) — `PUT …/wiki/questions/:qid/person`. */
  setWikiQuestionPerson(mapId: string, questionId: string, input: { to: string } | { anyone: true }): Promise<{ question: WikiQuestion }>;
  /** Answer one, or hand it back — `POST …/wiki/questions/:qid/answer`. */
  answerWikiQuestion(mapId: string, questionId: string, input: WikiQuestionAnswerInput): Promise<{ state: 'answered' | 'returned' }>;
  /** Approve, drop or draft again what an answer changes on its page (edit) — `POST …/wiki/questions/:qid/change`. */
  decideWikiAnswer(mapId: string, questionId: string, input: WikiAnswerDecisionInput): Promise<WikiAnswerDecision>;
  // ── Wiki bookmarks (2/3 own list, 3/3 team "Start here") — view for your own, edit for the team's ──
  /** The map's team bookmarks, then the caller's own, each by position — `GET /api/maps/:id/wiki/bookmarks`. */
  listWikiBookmarks(mapId: string): Promise<WikiBookmark[]>;
  /** Bookmark a page (no headingId) or one of its sections, to your own list or the team's (edit) — `POST …/wiki/bookmarks`. Already there → that one, `created: false`. */
  bookmarkWikiPage(mapId: string, input: { docPath: string; headingId?: string; label?: string; scope?: 'mine' | 'team' }): Promise<{ bookmark: WikiBookmark; created: boolean }>;
  /** Remove one of the caller's own, or a team one (edit) — `DELETE …/wiki/bookmarks/:bookmarkId`. */
  removeWikiBookmark(mapId: string, bookmarkId: string): Promise<void>;
  /** Rename and/or move one of the caller's own, or a team one (edit) — `PATCH …/wiki/bookmarks/:bookmarkId`. */
  updateWikiBookmark(mapId: string, bookmarkId: string, input: { label?: string; position?: number }): Promise<WikiBookmark>;
  // ── Wiki topics (edit on the map; read them with listRepoDocs). Each change answers the whole list, in order. ──
  /** Add topics at the end — `POST /api/maps/:id/wiki/topics`. Throws when a name is there already. */
  addWikiTopics(mapId: string, names: string[]): Promise<WikiTopic[]>;
  /** Rename, move (position 1 = first) and/or, on a list a product's maps share, mark "for the whole product" — `PATCH …/wiki/topics/:topicId`. */
  updateWikiTopic(mapId: string, topicId: string, input: { name?: string; position?: number; forProduct?: boolean }): Promise<WikiTopic[]>;
  /** Its pages lose their topic; no page is deleted — `DELETE …/wiki/topics/:topicId`. */
  deleteWikiTopic(mapId: string, topicId: string): Promise<WikiTopic[]>;
  /** The up to 3 pages that come first in a topic, in order; [] = none — `PUT …/wiki/topics/:topicId/first-pages`. */
  setWikiFirstPages(mapId: string, topicId: string, paths: string[]): Promise<{ topic: WikiTopic; pages: string[] }>;
  /** One page's topic, null = none — `PUT …/wiki/page-topic`. */
  setWikiPageTopic(mapId: string, path: string, topicId: string | null): Promise<{ path: string; topic: WikiTopic | null }>;
  /**
   * "Propose a structure" — `POST …/wiki/topic-suggestion { structure: true }`: the map's AI proposes what the map has none of
   * (topics, "Start here" pages). Only stored; a person approves it in the Wiki tab. One that waits comes back as it is.
   */
  proposeWikiStructure(mapId: string): Promise<WikiTopicSuggestion | null>;
  /** The suggestion for the map's topics that waits for a person, null = none — `GET …/wiki/topic-suggestion`. Edit on the map. */
  getWikiTopicSuggestion(mapId: string): Promise<WikiTopicSuggestion | null>;
  /** The Wiki setup card — map admins (REST GET /api/maps/:id/wiki-setup): every step before the wiki is ready for readers. */
  getWikiSetup(mapId: string): Promise<WikiSetupStatus>;
  /**
   * The card's "File a fix" — map admins (REST POST /api/maps/:id/wiki-setup/reader-fix): a ticket for the fleet to
   * rewrite the docs and tour sections that cite files hidden from readers. None when nothing cites one; an open one comes back as it is.
   */
  fileWikiReaderFix(mapId: string): Promise<{ node: { id: string; text: string } | null; created: boolean; hits: WikiCitationHit[]; message: string }>;

  createNode(
    mapId: string,
    parentId: string,
    text: string,
    fields?: Record<string, unknown>,
  ): Promise<NodeWithComputed>;
  /** One node with its description as stored — read before a step line is written into it. */
  getNode(mapId: string, nodeId: string): Promise<NodeWithComputed>;
  updateNode(
    mapId: string,
    nodeId: string,
    fields: Record<string, unknown>,
  ): Promise<NodeWithComputed>;
  deleteNode(mapId: string, nodeId: string): Promise<void>;
  moveNode(
    mapId: string,
    nodeId: string,
    newParentId: string,
    position?: number,
  ): Promise<NodeWithComputed>;
  /** Re-home a node (and its subtree) in another map of the same workspace (wrong-map guard). */
  moveNodeToMap(
    fromMapId: string,
    nodeId: string,
    toMapId: string,
    parentId?: string,
  ): Promise<MoveNodeToMapResult>;

  // ── Soft-delete + restore (#107) ───────────────────────────────
  restoreNode(
    mapId: string,
    nodeId: string,
    opts?: { recursive?: boolean },
  ): Promise<{ restoredIds: string[]; node: NodeWithComputed | null }>;
  listDeleted(
    mapId: string,
    opts?: { sinceDays?: number; limit?: number },
  ): Promise<
    Array<{
      id: string;
      mapId: string;
      parentId: string | null;
      text: string;
      deletedAt: string;
      effortEstimate: number | null;
      percentComplete: number | null;
    }>
  >;

  // ── Triage (#96 Phase 3) ────────────────────────────────────────
  listTriageDecisions(mapId: string, filters: TriageListFilters): Promise<TriageListResult>;
  overrideTriage(
    mapId: string,
    decisionId: string,
    body: {
      decision: TriageDecisionKind;
      parentNodeId?: string;
      reason?: string;
    },
  ): Promise<TriageActionResult>;
  reclassifyTriage(mapId: string, decisionId: string): Promise<TriageActionResult>;
  confirmTriage(mapId: string, decisionId: string): Promise<TriageActionResult>;

  // ── Not-in-MindBlown unified view (#140) ────────────────────────
  listNotInMindBlown(
    mapId: string,
    filters: NotInMindBlownFilters,
  ): Promise<NotInMindBlownResult>;

  // ── Orchestration substrate (#111) ──────────────────────────────
  readyNodes(
    mapId: string,
    opts?: { limit?: number; scopeFilter?: string[]; sprint?: string },
  ): Promise<ReadyNodesResult>;
  claimNode(mapId: string, nodeId: string, sessionId: string): Promise<ClaimNodeResult>;
  getNextTicket(mapId: string, sessionId: string, profile?: string): Promise<GetNextTicketResult>;
  /**
   * Fleet-wide pull (#478, `POST /api/fleets/:id/pull-next`): the next ticket
   * from any connected map the caller may work on, narrowed to `mapIds`
   * (the projects this worker has checked out) when given.
   */
  pullFleetTicket(
    fleetId: string,
    sessionId: string,
    opts?: { profile?: string; mapIds?: string[] },
  ): Promise<GetNextTicketResult>;
  /** `reason` is free text for the claim trail (why the holder let go); it never gates the release. */
  releaseNode(mapId: string, nodeId: string, sessionId: string, reason?: string): Promise<ReleaseNodeResult>;
  /**
   * Release a parked ticket back into the pull queue: blockedReason
   * cleared, `blocked` tag removed, status back to todo unless done
   * (`POST /api/maps/:id/nodes/:nodeId/unblock`).
   */
  unblockNode(mapId: string, nodeId: string): Promise<UnblockNodeResult>;
  /**
   * Flag a blocker with a kind — question (an ask on the Questions card),
   * person-step (needs-human), session (the session tag), external (re-checked on a date) or waits-on
   * (a dependency, no blocker).
   */
  flagBlocker(mapId: string, nodeId: string, input: FlagBlockerInput): Promise<FlagBlockerResult>;
  conflictScan(mapId: string, candidateNodeId?: string): Promise<ConflictScanResult>;
  /**
   * Last-known satellite rollups + recent orchestrator ticks (read-only); `since` widens the ticks to a history window.
   * Through a map: that map's fleet, hosts narrowed to the ones serving the map.
   */
  getFleetStatus(mapId: string, opts?: FleetStatusOptions): Promise<FleetStatusResult>;
  /** The same for a whole fleet (#479): every host, claims on maps the caller can't view redacted. */
  getFleetStatusForFleet(fleetId: string, opts?: FleetStatusOptions): Promise<FleetStatusResult>;
  /** What the fleet did in a window — ticks, claims, delivered nodes with PR/effort, follow-ups, knob writes (read-only). */
  getFleetJournal(mapId: string, opts?: FleetJournalOptions): Promise<FleetJournalResult>;
  /** The journal across a fleet's maps the caller can view (#479); every entry names its map. */
  getFleetJournalForFleet(fleetId: string, opts?: FleetJournalOptions): Promise<FleetJournalResult>;

  // ── Asks inbox (/leidang-asks) ──────────────────────────────────
  /** The fleet's open human questions as the collector pushed them (read-only) — through a map: that map's. */
  listAsks(mapId: string, opts?: AskListOptions): Promise<AskListResult>;
  /** The whole fleet's asks the caller may see (#479): every viewable map, fleet-level ones for a reader of all maps. */
  listAsksForFleet(fleetId: string, opts?: AskListOptions): Promise<AskListResult>;
  /** Record an answer and write it like `leidang-asks-apply` (ticket comment, node, worker flag). */
  answerAsk(mapId: string, askId: string, input: AskAnswerInput): Promise<AskAnswerResult>;
  /** The same through the fleet (#479); `mapId` picks between rows sharing an ask id ('' = fleet-level). */
  answerAskForFleet(fleetId: string, askId: string, input: AskAnswerInput, mapId?: string): Promise<AskAnswerResult>;
  /** "Fleet can fix it" on every blocker row of the fleet's maps the caller may edit. */
  fleetCheckBlockers(fleetId: string, by?: string): Promise<FleetCheckResult>;
  /**
   * Onboarding 3/6 — route an open ask on a map to one member (view access
   * included) or open it to anyone on the map. Edit on the map.
   */
  routeAsk(mapId: string, askId: string, input: AskRouteInput): Promise<AskRouteView>;
  /** Take the route back — the ask is the owner's again. */
  unrouteAsk(mapId: string, askId: string): Promise<{ removed: boolean }>;
  /**
   * Questions 3 — what a check of an open ask found: a recommendation (an
   * option, or free text) or moot, with the reason and evidence. Edit on the
   * map. Returns the check the ask shows now.
   */
  recommendAsk(mapId: string, askId: string, input: AskCheckInput): Promise<AskCheck>;
  /** The same through the fleet; `mapId` picks between rows sharing an ask id ('' = fleet-level). */
  recommendAskForFleet(fleetId: string, askId: string, input: AskCheckInput, mapId?: string): Promise<AskCheck>;
  /** Take a written check back. */
  clearAskCheck(mapId: string, askId: string): Promise<{ removed: boolean }>;
  clearAskCheckForFleet(fleetId: string, askId: string, mapId?: string): Promise<{ removed: boolean }>;
  /** Who might know (attribution on the ask's area) and every member it can go to. Edit on the map. */
  suggestAskAnswerers(mapId: string, askId: string): Promise<AskSuggestResult>;
  /** "Can you help?": the map's open asks routed to the caller or open to anyone. View on the map. */
  listAsksForMe(mapId: string): Promise<{ items: AskHelpItem[] }>;

  // ── Approvals (#494) ────────────────────────────────────────────
  /** Proposed tickets: one map, a fleet's maps, or (neither) every map the caller can view — `productId` keeps that product's maps. */
  listPendingApprovals(scope: { mapId?: string; fleetId?: string; productId?: string }): Promise<PendingApprovalList>;

  // ── Proposals (Contributions 1/5) ───────────────────────────────
  /** Every proposal on the map, oldest first (view on the map). */
  listProposals(mapId: string): Promise<Proposal[]>;
  /** One proposal with its comments (view on the map). */
  getProposal(mapId: string, nodeId: string): Promise<ProposalDetail>;
  /** File a proposal: a proposed node reported by the caller (view on the map). */
  propose(mapId: string, input: ProposeInput): Promise<Proposal>;
  /** A plain-text comment on a proposal (view on the map). */
  commentOnProposal(mapId: string, nodeId: string, text: string): Promise<NodeComment>;
  /** +1 a proposal, or (false) take the +1 back — one per user (view on the map). */
  supportProposal(mapId: string, nodeId: string, support: boolean): Promise<Proposal>;
  /** Accept, merge into a ticket, or decline with a reason (edit on the map; accept needs a web session). */
  decideProposal(mapId: string, nodeId: string, input: DecideProposalInput): Promise<Proposal>;

  // ── Decisions (Onboarding 4/6) ──────────────────────────────────
  /**
   * The map's decisions, newest first (view on the map): decided proposals,
   * answered asks, reverted doc changes. `query` searches them, `docPath`
   * keeps the ones about one wiki page. A reader gets only what they may see.
   */
  listDecisions(mapId: string, opts?: { query?: string; docPath?: string }): Promise<DecisionEntry[]>;

  // ── People (Onboarding 6/6) ─────────────────────────────────────
  /** The map's People page (view): people with role, knows about, contributions; fleets apart as agents. */
  listPeople(mapId: string): Promise<PeoplePage>;
  /** The caller's own entry: what they know about, whether their contributions are hidden (view; people only). */
  setMyPeopleEntry(mapId: string, input: PersonProfileInput): Promise<PersonProfile>;
  /**
   * My page 1/7 (admin): mark a member as the map's idea-giver — the map then
   * opens on My page for them. Access does not change; people only, not a fleet.
   */
  setIdeaGiver(mapId: string, userId: string, ideaGiver: boolean): Promise<{ mapId: string; userId: string; ideaGiver: boolean }>;
  /**
   * My page 3/7 (admin): name the member the map's external documents came
   * from (attached files, imported specs) — at most one per map.
   */
  setExternalDocsSource(mapId: string, userId: string, externalDocsSource: boolean): Promise<{ mapId: string; userId: string; externalDocsSource: boolean }>;
  /** My page 3/7 (admin; never an agent): the AI pass — nodes that look like this person's ideas, a reason each. Writes nothing. */
  proposeIdeaCredits(mapId: string, userId: string): Promise<IdeaCreditProposals>;
  /** My page 3/7 (admin; never an agent): credit these nodes to the person in one go. */
  creditIdeas(mapId: string, userId: string, nodeIds: string[]): Promise<IdeaCreditResult>;
  /**
   * My page 4/7 (admin): AI drafts of the "built differently, because …" line
   * for the idea-givers' (or one person's) credited nodes that are done or
   * being built and have no note yet. Drafts stay hidden until approved.
   */
  draftOutcomeNotes(mapId: string, userId?: string): Promise<OutcomeDraftRun>;
  /** My page 4/7 (admin): every AI-drafted outcome note waiting for the owner. */
  listOutcomeDrafts(mapId: string): Promise<OutcomeDraft[]>;

  // ── Waiting on humans ───────────────────────────────────────────
  /** Is the fleet idle, and what waits on whom — one fleet, or (none) every fleet the caller can see; `productId` keeps that product's maps. */
  waitingOnHumans(fleetId?: string, productId?: string): Promise<WaitingOnHumansResult>;
  // No approve/reject (#606): deciding happens on the approval card only.

  // ── The reporter's check ────────────────────────────────────────
  /** Outside reporters checking a deployed fix: one map, a fleet's maps, or every map the caller can view. */
  listReporterChecks(scope: { mapId?: string; fleetId?: string }): Promise<ReporterCheckList>;
  /** The map was deployed: reopen each waiting issue and ask its reporter (edit on the map). */
  markDeployed(mapId: string): Promise<DeployedResult>;
  // No reopen/close: deciding a reply means reading the reporter's untrusted text — the card only.

  // ── Comments / notes to the agent (claude-fleet#92) ─────────────
  /** A comment on a node (edit on the map); kind 'fleet-note' = a note to the agent running the ticket. */
  addComment(mapId: string, nodeId: string, input: { text: string; kind?: CommentKind }): Promise<NodeComment>;
  /** The node's comments, oldest first (view on the map); filter by kind and by created after `since` (ISO). */
  listComments(mapId: string, nodeId: string, opts?: { kind?: CommentKind; since?: string }): Promise<NodeComment[]>;
  /** The fleet worker picked a note up (edit on the map); `deliveredAt` ISO, default now; a second mark keeps the first time. */
  ackFleetNote(mapId: string, nodeId: string, commentId: string, deliveredAt?: string): Promise<NodeComment>;
  /** Withdraw a note to the agent (edit on the map): it no longer holds the ticket's PR from a merge; recorded in the ticket's history. */
  withdrawFleetNote(mapId: string, nodeId: string, commentId: string): Promise<NodeComment>;

  // ── A person merges a fleet PR (Tracer's voice merges) ──────────
  /** The node's PR, read live from the map's forge (view on the map). */
  prSummary(mapId: string, nodeId: string): Promise<PrSummary>;
  /** Merge it — only on a person's explicit decision; refusals come back as `merged: false`. */
  mergePr(mapId: string, nodeId: string, input: { expectedHeadSha: string; method?: 'merge' | 'squash' | 'rebase'; whenCiPasses?: boolean }): Promise<MergePrResult>;
  /** Open PRs waiting on a person: one map, a fleet's maps, or every map the caller can view. */
  prsWaiting(scope: { mapId?: string; fleetId?: string }): Promise<PrsWaitingList>;

  // ── Closed-issue audit (premature-close backfill) ───────────────
  auditClosedIssues(
    mapId: string,
    opts: ClosedIssueAuditOptions,
  ): Promise<ClosedIssueAuditResult>;

  // ── Attachments (files and links hung on a node) ────────────────
  /** Hang a link (or an already-uploaded file's URL) on a node — `POST …/attachments`. Answers the whole node. */
  addAttachment(mapId: string, nodeId: string, input: NewAttachmentInput): Promise<NodeWithComputed>;
  /** Upload bytes held in memory and hang them on the node in one step — `POST …/attachments/file`. */
  attachFile(mapId: string, nodeId: string, file: InlineFileInput): Promise<NodeWithComputed>;
  /** Drop one attachment by id — `DELETE …/attachments/:attachmentId`. */
  removeAttachment(mapId: string, nodeId: string, attachmentId: string): Promise<NodeWithComputed>;
  /**
   * One page of a stored file's text — `GET …/attachments/:attachmentId/text`.
   * Answers `readable: false` with a reason for a link, an external file or
   * a type with no text in it; throws only for a missing node/attachment.
   */
  readAttachment(mapId: string, nodeId: string, attachmentId: string, opts?: ReadAttachmentOptions): Promise<AttachmentText>;

  // ── Repo docs (#550) ────────────────────────────────────────────
  /** The markdown files on the default branch of the map's repo — `GET /api/maps/:id/docs`. Throws when the map has no repo. */
  listRepoDocs(mapId: string): Promise<RepoDocsList>;
  /** One markdown file's text — `GET /api/maps/:id/docs/file?path=`. Throws for a path that is not a doc of the repo. */
  readRepoDoc(mapId: string, path: string): Promise<RepoDocText>;
  /** Branch + commit + pull request with the new text — `POST /api/maps/:id/docs/propose` (#552). Throws on a stale `baseSha`, and with `baseSha: null` (a new page) on a path that exists. */
  proposeRepoDocEdit(mapId: string, input: ProposeDocEditInput): Promise<ProposeDocEditResult>;
  /** Lines of any text file of the repo's default branch — `GET /api/maps/:id/repo/file`. Refused by the map's AI policy, for a binary file, a `..` path or a path not in the repo. */
  readRepoFile(mapId: string, path: string, opts?: ReadRepoFileOptions): Promise<RepoFilePage>;
  /** Literal, case-insensitive search over the repo's text files — `GET /api/maps/:id/repo/search`. Refused by the map's AI policy. */
  searchRepo(mapId: string, query: string, pathGlob?: string): Promise<RepoSearchResult>;
  /** What readers may see (Onboarding 2/6) — `GET /api/maps/:id/docs/visibility` (admin). */
  getReaderVisibility(mapId: string): Promise<ReaderVisibilityView>;
  /** Save it — `PUT /api/maps/:id/docs/visibility` (admin); null = back to the defaults. */
  setReaderVisibility(mapId: string, setting: ReaderVisibility | null): Promise<ReaderVisibilityView>;

  // ── Doc-drift sweep (map setting docDriftSweep) ─────────────────
  /** The map's sweep runs, newest first — `GET /api/maps/:id/doc-drift/runs`. */
  listDocDriftRuns(mapId: string, limit?: number): Promise<{ runs: DocDriftRun[]; running: boolean }>;
  /** Start a run now — `POST /api/maps/:id/doc-drift/runs` (edit; refused while the setting is off or a run is going). */
  runDocDriftNow(mapId: string): Promise<void>;

  // ── Prior art (Claude web search → markdown report on the node) ──
  /** Start a run — `POST /api/maps/:id/nodes/:nodeId/prior-art` (edit). Throws the refusal (running, no Claude, AI policy). */
  researchPriorArt(mapId: string, nodeId: string, hint?: string): Promise<PriorArtRunView>;
  /** The node's latest run, or null — `GET …/prior-art` (view). */
  priorArtStatus(mapId: string, nodeId: string): Promise<PriorArtRunView | null>;

  // ── Outgoing webhooks ───────────────────────────────────────────
  /** The map's subscriptions and its workspace's — `GET /api/maps/:id/webhooks`. Never the secret. */
  listWebhooks(mapId: string): Promise<WebhookSubscription[]>;
  /** Traffic per event on the map: sent this hour, sent / held back as a repeat in 24 h — `GET …/webhooks/stats`. */
  webhookStats(mapId: string): Promise<WebhookEventStat[]>;
  /** Subscribe a URL — `POST /api/maps/:id/webhooks`. The answer carries the signing secret, this once. */
  createWebhook(mapId: string, input: CreateWebhookInput): Promise<WebhookSubscription & { secret: string }>;
  /** `PATCH /api/maps/:id/webhooks/:webhookId`. */
  updateWebhook(mapId: string, webhookId: string, patch: UpdateWebhookInput): Promise<WebhookSubscription>;
  /** `DELETE /api/maps/:id/webhooks/:webhookId`. */
  deleteWebhook(mapId: string, webhookId: string): Promise<{ deleted: boolean; id: string }>;
  /** One signed `ping` now, no retries — `POST …/webhooks/:webhookId/ping`. */
  pingWebhook(mapId: string, webhookId: string): Promise<WebhookPingResult>;
}

// ── Outgoing webhooks ──────────────────────────────────────────────

export interface CreateWebhookInput {
  /** http(s) URL — or `slackChannel` instead. */
  url?: string;
  /** A Slack channel id (#692): the map's activity is posted to that channel. */
  slackChannel?: string;
  /** Empty / absent = every event. */
  events?: WebhookEvent[];
  /** A Slack channel: one thread per ticket (default true for a channel). */
  groupByTicket?: boolean;
  /** 'workspace' = every map of the map's workspace (workspace owner only). Default 'map'. */
  scope?: 'map' | 'workspace';
  description?: string;
  /** Bring your own signing secret (≥ 16 chars); else the server generates one. */
  secret?: string;
}

export interface UpdateWebhookInput {
  url?: string;
  /** Point the webhook at a Slack channel instead (#692). */
  slackChannel?: string;
  events?: WebhookEvent[];
  /** A Slack channel: one thread per ticket. */
  groupByTicket?: boolean;
  active?: boolean;
  description?: string | null;
}

export interface WebhookPingResult {
  delivered: boolean;
  status: number | null;
  error: string | null;
}

/** `changes`: one per covered page, and with "merge" one for the main page. Not used by "keep". */
export interface WikiOverlapDecideInput {
  decision: 'main' | 'merge' | 'keep';
  main?: WikiPageRef;
  changes?: Array<WikiPageRef & { baseSha: string; text: string }>;
}

// ── Repo docs ──────────────────────────────────────────────────────

export interface RepoDocsList {
  /** `fileWebUrlBase` + a repo path (each segment URI-encoded) = that file on the branch, on the forge. */
  repo: { owner: string; name: string; branch: string; webUrl: string; fileWebUrlBase: string };
  /** The branch tree's sha: unchanged = no file changed. */
  treeSha: string;
  /**
   * Sorted by path. `sha` is the blob's — it changes exactly when the file does.
   * `readerHidden`: why users below edit do not see it (only edit and admin
   * users get such a doc at all — for readers it is left out).
   * `title`: a wiki page's first heading, else its file name; absent for
   * other files, and when it could not be read just now.
   * `topicId`: the page's wiki topic, one of `topics`; absent = not sorted.
   * Not in `topics`: its name may not go to the AI that asked.
   * `mainPage`: the page that explains this one's subject in full; `mapName` when it is on another map. Only when the caller can open it.
   */
  docs: { path: string; sha: string; size: number; title?: string; readerHidden?: string; mainPage?: { mapId: string; path: string; title: string; mapName?: string }; topicId?: string; /** Edit only: the map's AI chose the topic and no person has confirmed it. */ topicByAi?: true; /** With topicByAi: the page only half fits the topic. */ topicWeakFit?: true; /** Its place among the picked first pages of its topic, 1 = first. */ topicFirst?: number }[];
  /** The map's wiki topics, in order; a caller below edit gets only those with a page they may see. Of a list a product's maps share, only the owner gets all. */
  topics?: WikiTopic[];
  /** Set when `topics` is the list all maps of the product share; `canEdit`: the caller owns the product and may change it. */
  sharedTopics?: { productId: string; productName: string; canEdit: boolean };
  /** Edit only: suggested topics wait for a person in the Wiki tab's "Edit topics". */
  topicSuggestionWaits?: true;
  /** The forge cut a very large tree short; `docs` is incomplete. */
  truncated: boolean;
}

export interface RepoDocText {
  path: string;
  sha: string;
  size: number;
  text: string;
  /** False: the file is not valid UTF-8 (shown with U+FFFD) and propose_doc_edit refuses it. */
  utf8: boolean;
  /** The file on the forge's web UI. */
  webUrl: string;
  /** Why users below edit do not see this doc (set for edit and admin users only — a reader gets a 404). */
  readerHidden?: string;
}

/** The map's reader visibility (Onboarding 2/6): the setting, the defaults, the docs it hides now. */
export interface ReaderVisibilityView {
  setting: ReaderVisibility;
  /** True: the map never set it — `setting` is the defaults. */
  isDefault: boolean;
  defaults: ReaderVisibility;
  /** The repo's docs hidden from users below edit, with the reason. */
  hiddenDocs: { path: string; reason: string }[];
}

export interface ProposeDocEditInput {
  path: string;
  /** The whole new file text. */
  text: string;
  /** `sha` of the version the edit was made against (from read_doc / the list); null = create a page that does not exist yet. */
  baseSha: string | null;
  /** Commit message and PR title; defaults to `docs: update <path>` (`docs: add <path>` for a new page). */
  message?: string;
  /** New pages only: the wiki topic it gets once it is merged. */
  topicId?: string;
}

export interface ProposeDocEditResult {
  path: string;
  branch: string;
  commitSha: string;
  pullRequest: { number: number; url: string };
  /** True: merged, readers see it now. False: the PR waits (`reason`). Absent from older servers, which never merged. */
  live?: boolean;
  /** Why it is not live yet, in plain words. */
  reason?: string;
}

// ── Repo code (read-only, behind the map's AI policy) ──────────────

export interface ReadRepoFileOptions {
  /** First line to return, 1-based. Default 1. */
  offset?: number;
  /** Lines to return. The server defaults to 400 and caps at 2000; a page also stops at 64 KB. */
  limit?: number;
}

export interface RepoFilePage {
  repo: { owner: string; name: string; branch: string };
  path: string;
  sha: string;
  size: number;
  webUrl: string;
  /** 1-based, inclusive. `endLine < startLine` = nothing left (offset past the end). */
  startLine: number;
  endLine: number;
  totalLines: number;
  text: string;
}

export interface RepoSearchMatch {
  path: string;
  /** 1-based. */
  line: number;
  /** The matching line, cut at 300 characters. */
  text: string;
}

export interface RepoSearchResult {
  repo: { owner: string; name: string; branch: string };
  query: string;
  pathGlob: string | null;
  /** `forge` = the forge's code search picked the files (GitHub); `tree` = a bounded walk of the tree. */
  method: 'forge' | 'tree';
  matches: RepoSearchMatch[];
  filesScanned: number;
  /** Why the result may miss matches (a cap hit, a truncated tree); null when complete. */
  incomplete: string | null;
}

// ── Attachments ────────────────────────────────────────────────────

export interface ReadAttachmentOptions {
  /** Character offset the page starts at. Default 0. */
  offset?: number;
  /** Page size in characters. The server defaults to 20 000 and caps at 200 000. */
  limit?: number;
}

export interface AttachmentTextPage {
  readable: true;
  attachmentId: string;
  /** The name a person knows the file by. */
  filename: string;
  contentType: string;
  sizeBytes: number;
  /** Length of the whole extracted text, before paging. */
  totalChars: number;
  offset: number;
  text: string;
  /** More text follows this page — call again with `offset + text.length`. */
  truncated: boolean;
  /** PDFs only. */
  pages?: number | null;
}

export interface AttachmentNotReadable {
  readable: false;
  attachmentId: string;
  /** `link` | `external` | `missing` | `too_large` | `binary` | `unreadable` */
  reason: string;
  message: string;
  url: string;
}

export type AttachmentText = AttachmentTextPage | AttachmentNotReadable;

export interface NewAttachmentInput {
  kind: 'file' | 'link';
  url: string;
  title?: string;
  mimeType?: string | null;
  sizeBytes?: number | null;
}

/** A file sent inline. The server caps the decoded size (8 MB) and names the multipart route for anything bigger. */
export interface InlineFileInput {
  filename: string;
  contentType?: string;
  contentBase64: string;
}

// ── Closed-issue audit (premature-close backfill) ─────────────────

export interface ClosedIssueAuditOptions {
  /**
   * Write mode. Omitted or `true` = report only. Pass `false` to reopen
   * every unbacked issue and roll its node back off done.
   *
   * Note the MCP tool never sends `false` — see `tools/githubAudit.ts`.
   */
  dryRun?: boolean;
  /** Only audit closes made by this GitHub login. */
  closedBy?: string;
  /** Only look at issues updated at/after this ISO timestamp. */
  since?: string;
  /** Ceiling on issues inspected (API budget). */
  limit?: number;
}

export type ClosedIssueAuditVerdict =
  | 'unbacked'
  | 'backed_by_pr'
  | 'backed_by_commit'
  | 'no_closing_pr'
  | 'skipped'
  | 'error';

export interface ClosedIssueAuditFinding {
  externalId: string;
  issueNumber: number;
  title: string;
  url: string;
  verdict: ClosedIssueAuditVerdict;
  closedAt: string | null;
  closedBy: string | null;
  mergeCommitSha: string | null;
  closingPrs: number[];
  nodeId: string | null;
  reopened: boolean;
  error?: string;
}

export interface ClosedIssueAuditResult {
  repo: string;
  dryRun: boolean;
  inspected: number;
  unbacked: number;
  /** Closed with no merge commit AND no PR ever referencing them. Never acted on. */
  noClosingPr: number;
  reopened: number;
  /** The sweep was cut short (fetch valve or `limit`) — it is a sample. */
  truncated: boolean;
  findings: ClosedIssueAuditFinding[];
}
