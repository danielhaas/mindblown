import {
  pgTable,
  uuid,
  text,
  real,
  doublePrecision,
  boolean,
  jsonb,
  timestamp,
  date,
  integer,
  primaryKey,
  unique,
  index,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { getTableColumns } from 'drizzle-orm';
import type { EarlierWikiAnswer, WikiAnswerChange, WikiAnswerRefusal, WikiQuestionDecline, ProductAskSource, WikiOverlapChange, WikiOverlapDecision, WikiPageRef } from '@mindblown/core';

// ── Users ──────────────────────────────────────────────────────────

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  /** The name asks are filed under on the Questions card ("Dan"); null = first name (core answererName). */
  answererName: text('answerer_name'),
  passwordHash: text('password_hash'),
  avatarUrl: text('avatar_url'),
  isAdmin: boolean('is_admin').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /** Last password change or admin reset; JWTs issued before it are refused (#315). */
  passwordChangedAt: timestamp('password_changed_at', { withTimezone: true }),
  /**
   * 'person' or 'fleet' (#481). A fleet user is a fleet's service identity:
   * no password, no login, reached only through API keys its fleet's owner
   * issues; its map grants follow the fleet's connections (db/maps.ts).
   */
  kind: text('kind').notNull().default('person'),
});

// ── "View as" log ──────────────────────────────────────────────────
// One row per started session: which admin looked at the app as whom.
// No foreign keys, emails copied: the log outlives both accounts.

export const viewAsSessions = pgTable('view_as_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  adminId: uuid('admin_id').notNull(),
  adminEmail: text('admin_email').notNull(),
  targetId: uuid('target_id').notNull(),
  targetEmail: text('target_email').notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── Personal leave (#664) ──────────────────────────────────────────
// A person's days off, both ends inclusive. Applied on every map whose
// work that person does (maps.workers, node assignees).

export const userLeave = pgTable('user_leave', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  startDate: date('start_date').notNull(),
  endDate: date('end_date').notNull(),
  note: text('note'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── System-wide key/value settings ────────────────────────────────

export const systemSettings = pgTable('system_settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── API Keys (per-user, GitHub-PAT style) ─────────────────────────
//
// Headless clients (the HTTP MCP at /mcp, future CLI tools) authenticate
// with a long-lived per-user secret rather than a session JWT. Plaintext
// looks like `mb_<32-char base64url>`; only the scrypt hash is stored.
// `keyPrefix` keeps the first 8 plaintext chars so the management UI
// can show "mb_abc12345…" without exposing the full secret.

export const apiKeys = pgTable('api_keys', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  keyHash: text('key_hash').notNull(),
  keyPrefix: text('key_prefix').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
});

// ── Workspaces ─────────────────────────────────────────────────────

export const workspaces = pgTable('workspaces', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  ownerId: uuid('owner_id').notNull().references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── Maps ───────────────────────────────────────────────────────────

export const maps = pgTable('maps', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id),
  name: text('name').notNull(),
  description: text('description'),
  rootNodeId: uuid('root_node_id'), // set after root node is created
  effortUnit: text('effort_unit').notNull().default('days'),
  statusWorkflow: jsonb('status_workflow').notNull().default([
    { id: 'todo', name: 'Todo', category: 'todo', color: '#9ca3af', position: 0 },
    { id: 'in_progress', name: 'In Progress', category: 'in_progress', color: '#3b82f6', position: 1 },
    { id: 'done', name: 'Done', category: 'done', color: '#22c55e', position: 2 },
  ]),
  customFieldDefs: jsonb('custom_field_defs').notNull().default([]),
  defaultLayout: text('default_layout').notNull().default('tree_lr'),
  healthThreshold: real('health_threshold').notNull().default(0.2),
  baselines: jsonb('baselines').notNull().default([]),
  // Project phases (statusWorkflow idiom): PhaseDef[] — {id, name, position,
  // color?, targetDate?}. Nodes reference entries via nodes.phase_id; stable
  // ids make renames free. position = canonical phase order.
  phases: jsonb('phases').notNull().default([]), // PhaseDef[]
  wipLimit: real('wip_limit'),
  projectStartDate: date('project_start_date'),
  hoursPerDay: real('hours_per_day').notNull().default(8),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: uuid('created_by').notNull().references(() => users.id),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  // Guided onboarding: the owner finished or dismissed the setup checklist.
  setupCompletedAt: timestamp('setup_completed_at', { withTimezone: true }),
  publicToken: text('public_token'),
  githubInstallationId: text('github_installation_id'),
  githubRepoOwner: text('github_repo_owner'),
  githubRepoName: text('github_repo_name'),
  // Per-map opt-in: when true, new GitHub issues on the bound repo are
  // auto-imported as nodes under the GitHub Inbox. Default false so
  // existing maps don't flood retroactively when this column lands.
  autoImportNewIssues: boolean('auto_import_new_issues').notNull().default(false),
  // Cached "GitHub Inbox" node id — created lazily on first ingest and
  // refreshed when the stored node is gone (deleted by the user).
  // Deliberately no FK so deleting the node doesn't cascade-mutate this
  // column; ensureInboxNode() detects the dangling ref and recreates.
  githubInboxNodeId: uuid('github_inbox_node_id'),
  // Per-map opt-in for the AI triage pipeline (#92, #93). When true, new
  // GitHub issues bound to this map go through `triageIssue()` before
  // any node is created; the decision is persisted in `triage_decisions`
  // and high-confidence place-decisions auto-create the node under the
  // suggested parent. Default false → ingest behaves exactly like
  // before (flat under the GitHub Inbox).
  triageEnabled: boolean('triage_enabled').notNull().default(false),
  // Per-map AI policy (#375): 'any' | 'local' | 'none' — which LLM this
  // map's content may reach; consulted by every AI entry point.
  aiPolicy: text('ai_policy').notNull().default('any'),
  // Draft estimates for committed work (#318).
  aiEstimateDrafts: boolean('ai_estimate_drafts').notNull().default(true),
  // Draft briefs for briefless ready tickets (services/briefDrafts.ts).
  aiBriefDrafts: boolean('ai_brief_drafts').notNull().default(true),
  // Weekly doc-drift sweep (services/docDrift.ts) — opt-in.
  docDriftSweep: boolean('doc_drift_sweep').notNull().default(false),
  // Fill the docs with the first showcase draft (services/docsFill.ts) — on for new maps.
  docsFill: boolean('docs_fill').notNull().default(true),
  // "Wiki edits need approval first" (services/wikiEdits.ts): off = a person's save in the Wiki tab goes live at once.
  wikiEditsNeedApproval: boolean('wiki_edits_need_approval').notNull().default(false),
  // "Sort new pages with AI" (services/wikiTopicSort.ts).
  aiSortWikiPages: boolean('ai_sort_wiki_pages').notNull().default(true),
  // "Ask people the open questions on wiki pages" (services/wikiQuestions.ts) — opt-in. Null sent-at: collected, shown to the admin only.
  askWikiQuestions: boolean('ask_wiki_questions').notNull().default(false),
  wikiQuestionsSentAt: timestamp('wiki_questions_sent_at', { withTimezone: true }),
  // "Hold tickets on the same files" (core dispatch sameFilesHolds).
  holdSameFiles: boolean('hold_same_files').notNull().default(true),
  // Daily self-check (lint/daily.ts): rule id → false switches that rule's
  // auto-fix off. {} = every safe fix on.
  lintAutoFix: jsonb('lint_auto_fix').notNull().default({}),
  // Public holidays (#110): date-holidays code ('LI', 'CH-ZH') + the map's own
  // days off. Either one set = the schedule runs on a working calendar.
  holidayJurisdiction: text('holiday_jurisdiction'),
  holidayOverrides: jsonb('holiday_overrides').notNull().default({ add: [], remove: [] }),
  // Merged, not live: URL returning the deployed commit, 'none', or null = not set.
  deployProbe: text('deploy_probe'),
  // Per-map opt-in for Phase 3 GitHub label write-back (#96). When true,
  // finalized triage decisions write `triage:placed` / `triage:skipped`
  // labels back to the source GitHub issue. Default false so existing
  // maps don't suddenly mutate their bound repos. Best-effort: a label
  // write failure never blocks the triage flow. Uncertain decisions do
  // NOT write labels — intermediate state would just noise up GitHub.
  triageLabelWriteback: boolean('triage_label_writeback').notNull().default(false),

  // ── Orchestration substrate (#111) ───────────────────────────
  // How long (in hours) a claim may sit without a progress update before the
  // stale-claim sweeper auto-releases it. Default 4 h. REAL so operators can
  // set fractional hours (e.g. 0.5 for 30-minute stale threshold during
  // short sessions).
  staleClaimHours: real('stale_claim_hours').notNull().default(4),

  // ── Scheduler view knob (v0.17.1) ──────────────────────────────
  // Number of parallel work tracks the schedule projects onto. View
  // knob only — the underlying plan (priorities + estimates + deps)
  // doesn't change. workerCount=1 = strict serial single-worker view;
  // higher = more parallelism. Stored as REAL to allow fractional
  // values later if useful.
  workerCount: real('worker_count').notNull().default(1),
  // Who does the map's work (#664): user ids, one per worker track. Their
  // personal leave (user_leave) pauses the work on their track.
  workers: jsonb('workers').notNull().default([]), // string[]

  // ── Forecast capacity knob: focusFactor ────────────────────────
  // Fraction of calendar time that reaches planned-ticket work (0.05–1.0).
  // Discounts the velocity-adjusted completion forecast to absorb meetings /
  // support / firefighting / unplanned work. Default 1 = no leakage.
  focusFactor: real('focus_factor').notNull().default(1),

  // ── Pull queue (Leidang) ────────────────────────────────────────
  // Fleet-wide cap on concurrently claimed nodes for get_next_ticket.
  // 0 = hold (grants nothing) — the safe default until a map opts in.
  maxActiveClaims: integer('max_active_claims').notNull().default(0),
  // AND-filter fencing the pull queue: `version:<id>` / `type:bug`.
  // Empty array = no fence.
  dispatchGate: jsonb('dispatch_gate').notNull().default([]), // string[]
  // Ordered ranking keys for the gated ready set (bugs|priority|size|age).
  // Empty array = default ["bugs","priority","age"].
  dispatchPolicy: jsonb('dispatch_policy').notNull().default([]), // string[]
  // Profile routing table (#262): {heavyMinHours?, lightMaxHours?}.
  // NULL = profile-blind queue (the pre-#262 behavior) — deliberately
  // nullable with no default object so existing maps stay untouched.
  profilePolicy: jsonb('profile_policy'), // ProfilePolicy | null
  // Persisted Bresenham weave phase (0–99) for the dispatchPolicy
  // `mix:bugs=<N>` entry. get_next_ticket hands out ONE ticket per pull,
  // so the phase must survive across pulls — a per-call accumulator would
  // restart every pull at slot 1, which is a non-bug for every N < 100
  // (spec inversion). Advanced only on an actual grant, inside the grant
  // transaction. Internal queue state, NOT a knob: not exposed via
  // REST/MCP/UI, not audited, not reset on policy changes (0–99 is
  // ratio-agnostic; a changed N converges on its own).
  dispatchMixAcc: integer('dispatch_mix_acc').notNull().default(0),

  // ── Fleet (#477) ────────────────────────────────────────────────
  // The worker fleet this map is connected to (0..1). Deleting the fleet
  // disconnects the map; the map's own queue knobs above stay put.
  fleetId: uuid('fleet_id').references(() => fleets.id, { onDelete: 'set null' }),
  // Weight when the fleet picks between its maps (#478); 0.1–100.
  fleetShare: real('fleet_share').notNull().default(1),
  // The fleet's repo token may change CI workflows (off: #507's default).
  fleetCanEditCi: boolean('fleet_can_edit_ci').notNull().default(false),

  // ── Product (Products epic) ─────────────────────────────────────
  // The product the map belongs to (0..1). Deleting the product leaves the map without one.
  productId: uuid('product_id').references(() => products.id, { onDelete: 'set null' }),

  // ── Trust (#491) ────────────────────────────────────────────────
  // TrustPolicy | null — who may run the fleet on this map. NULL = the
  // defaults (services/trustPolicy.ts), computed on read.
  trustPolicy: jsonb('trust_policy'),
  // MergeRiskPolicy | null (#740, core mergeRisk.ts) — from which level a
  // reviewed fleet PR waits for a person. NULL = the defaults.
  mergeRisk: jsonb('merge_risk'),
  // ReaderVisibility | null (Onboarding 2/6, core readerVisibility.ts) — repo
  // files hidden from users below edit. NULL = the defaults.
  readerVisibility: jsonb('reader_visibility'),
  // The weekly "what changed" message to every member (Onboarding 5/6,
  // services/weeklyDigest.ts): on unless the owner switched it off, sent on
  // `weekly_digest_day` (0 = Sunday … 6 = Saturday; NULL = Friday).
  weeklyDigest: boolean('weekly_digest').notNull().default(true),
  weeklyDigestDay: integer('weekly_digest_day'),
  // The Wiki setup card (core wikiSetup.ts, services/wikiSetup.ts): the step
  // ids the owner does not want — they do not count against "Wiki ready". NULL = none.
  wikiSetupDismissed: jsonb('wiki_setup_dismissed'),
});

// ── Fleets (#477) ──────────────────────────────────────────────────
// A fleet of worker hosts that several maps can share. max_active_claims
// is the total claim cap across every connected map (0 = no fleet-wide
// limit); the map's own max_active_claims stays its ceiling inside the
// fleet (0 = hold there).
export const fleets = pgTable('fleets', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  ownerId: uuid('owner_id').notNull().references(() => users.id),
  maxActiveClaims: integer('max_active_claims').notNull().default(0),
  /** Blocked tickets go to the fleet without a click (core Fleet.autoCheckBlockers). */
  autoCheckBlockers: boolean('auto_check_blockers').notNull().default(true),
  /** Weighted round-robin credit per connected map id (#478) — internal pull state, not a knob. */
  pullDeficits: jsonb('pull_deficits').$type<Record<string, number>>().notNull().default({}),
  /** The fleet's service user (#481, users.kind = 'fleet') — the identity its API keys act as. */
  serviceUserId: uuid('service_user_id').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── Products (Products epic) ───────────────────────────────────────
// What several maps together build. Read rules live in services/products.ts.
export const products = pgTable('products', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id),
  name: text('name').notNull(),
  ownerId: uuid('owner_id').notNull().references(() => users.id),
  // Its maps use one wiki topic list, the product's (db/wikiTopics.ts).
  sharedWikiTopics: boolean('shared_wiki_topics').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── Fleet pairings (#506) ──────────────────────────────────────────
// A machine registers itself without a credential and shows a short code;
// its owner types the code into MindBlown, and the machine collects its
// fleet key once with the secret it kept. Only hashes of code and secret
// are stored. Unconfirmed rows live 10 minutes, every row at most a day.
export const fleetPairings = pgTable('fleet_pairings', {
  id: uuid('id').primaryKey().defaultRandom(),
  codeHash: text('code_hash').notNull().unique(),
  secretHash: text('secret_hash').notNull(),
  hostname: text('hostname').notNull(),
  agent: text('agent'),
  model: text('model'),
  slots: integer('slots').notNull().default(1),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
  confirmedBy: uuid('confirmed_by').references(() => users.id, { onDelete: 'cascade' }),
  fleetId: uuid('fleet_id').references(() => fleets.id, { onDelete: 'cascade' }),
  /** Re-pair into an existing fleet: its other keys are revoked when the machine collects. */
  replaceKeys: boolean('replace_keys').notNull().default(false),
  collectedAt: timestamp('collected_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── Nodes ──────────────────────────────────────────────────────────

export const nodes = pgTable('nodes', {
  id: uuid('id').primaryKey().defaultRandom(),
  mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
  parentId: uuid('parent_id'), // self-referencing, null = root
  childrenOrder: jsonb('children_order').notNull().default([]), // uuid[] as jsonb array
  text: text('text').notNull(),
  description: jsonb('description'), // rich text as ProseMirror JSON
  x: real('x'),
  y: real('y'),
  collapsed: boolean('collapsed').notNull().default(false),
  effortEstimate: real('effort_estimate'),
  estimateSource: text('estimate_source'), // 'ai' = draft (#318); null = person
  descriptionSource: text('description_source'), // 'ai' = brief drafted by AI; null = person
  ideaOutcomeNote: text('idea_outcome_note'), // how what was built differs from the idea (My page 2/7)
  ideaOutcomeNoteSource: text('idea_outcome_note_source'), // 'ai' = AI draft; null = person
  actualEffort: real('actual_effort'),
  percentComplete: real('percent_complete'),
  status: text('status'),
  blockedReason: text('blocked_reason'),
  // When the reason text was last set, and its kind (flag_blocker): null =
  // unkinded free text, classified after an hour (services/blockers.ts).
  blockedAt: timestamp('blocked_at', { withTimezone: true }),
  blockerInfo: jsonb('blocker_info'),
  assigneeIds: jsonb('assignee_ids').notNull().default([]), // uuid[]
  priority: text('priority'),
  dueDate: date('due_date'),
  startDate: date('start_date'),
  tags: jsonb('tags').notNull().default([]), // text[]
  customFields: jsonb('custom_fields').notNull().default({}),
  dependencies: jsonb('dependencies').notNull().default([]), // Dependency[]
  versionId: uuid('version_id'),
  cycleId: uuid('cycle_id'),
  externalLinks: jsonb('external_links').notNull().default([]), // ExternalLink[]
  // Files and links a person hung on the node. jsonb rather than its own
  // table because that is how every other list on a node is stored here
  // (dependencies, tags, externalLinks, scopes), and because the node
  // payload the API already ships whole is where the UI wants them.
  attachments: jsonb('attachments').notNull().default([]), // Attachment[]
  // Parent-epic auto-progress rollup. 'off' (default) = manual progress is
  // authoritative; 'children' = computed from linked GitHub child PRs via
  // parentEpicRollup. See packages/server/src/sync/parentEpicRollup.ts.
  autoProgress: text('auto_progress').notNull().default('off'),
  // Parked branch (#655): kept in the map, left out of the schedule, the
  // export's timeline and the fleet's pull — for the node and its subtree.
  parked: boolean('parked').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: uuid('created_by').notNull().references(() => users.id),
  // Optimistic-locking counter — bumps on every successful update.
  revision: integer('revision').notNull().default(1),
  // Semantic search — jsonb float array; see packages/server/src/ai/embeddings.ts
  embedding: jsonb('embedding'),
  embeddingText: text('embedding_text'),
  embeddingUpdatedAt: timestamp('embedding_updated_at', { withTimezone: true }),
  // Soft delete — non-null = in the Trash. Reads must filter `WHERE
  // deleted_at IS NULL` unless they're an audit/snapshot path. GC hard-deletes
  // rows after the retention window. See packages/server/src/db/nodes.ts.
  deletedAt: timestamp('deleted_at', { withTimezone: true }),

  // ── Gantt slice 1 (#109) ──────────────────────────────────────
  // Fractional ranking for drag-to-reorder within a sibling group.
  // null = no explicit rank (sorts after ranked siblings in resolved order).
  priorityRank: real('priority_rank'),

  // ── Completion timestamp (v0.17.6) ────────────────────────────
  // Set when status transitions into a 'done' workflow category OR
  // percentComplete hits 100; cleared when either un-dones. Used by
  // the Gantt to position done bars at their actual close date in
  // the past instead of piling them on the today line.
  completedAt: timestamp('completed_at', { withTimezone: true }),

  // Set when work starts (status → 'in_progress' category or
  // percentComplete > 0) and nothing is stamped yet; kept through done,
  // cleared when the node goes back to todo. Kanban In-Progress cards.
  startedAt: timestamp('started_at', { withTimezone: true }),

  // The worker's own ETA for this node. Caller-set; kept through done,
  // cleared with started_at when the node goes back to todo.
  expectedDoneAt: timestamp('expected_done_at', { withTimezone: true }),

  // ── Lead time (#654) ──────────────────────────────────────────
  // A wait on someone outside the team: how long (map effort unit), when
  // we asked, and who we wait on. Not worker effort.
  leadTime: real('lead_time'),
  requestedAt: date('requested_at'),
  waitingOn: text('waiting_on'),

  // ── Requirements register ─────────────────────────────────────
  // requirement_id: stable business requirement ID (e.g. 'MAN-01').
  //   Non-null marks the node as a requirement. Unique per map,
  //   enforced application-level in nodes.ts (no DB constraint).
  // requirement_priority: MoSCoW priority — 'must' | 'should' | 'could'.
  requirementId: text('requirement_id'),
  requirementPriority: text('requirement_priority'),
  // Business phrasing for register/doc export; NOT GitHub-synced.
  requirementText: text('requirement_text'),
  // How to verify (markdown) + deep link + demo video for
  // the review surface. Like requirement_text, NOT GitHub-synced.
  verificationText: text('verification_text'),
  verificationUrl: text('verification_url'),
  verificationVideoUrl: text('verification_video_url'),
  // Still frame for the video's <video poster>. Only meaningful alongside
  // verification_video_url.
  verificationVideoPosterUrl: text('verification_video_poster_url'),

  // ── Phase ─────────────────────────────────────────────────────
  // References a PhaseDef.id from maps.phases (statusWorkflow idiom,
  // same shape as version_id/cycle_id). TEXT, no FK — phase defs live
  // in the maps.phases jsonb, not a table. Validated app-level in
  // db/nodes.ts (unknown id → PhaseIdValidationError → 400).
  phaseId: text('phase_id'),

  // ── Orchestration substrate (#111) ───────────────────────────
  // claimed_by_session: session ID that owns this node for active work.
  //   null = unclaimed / available.
  // claimed_at: when the current claim was set; used by stale-claim sweeper.
  // scopes: free-form tags for conflict detection (e.g. 'apps/workflows',
  //   'model:Mandate'). Stored as JSONB text[]. Empty = no declared scopes.
  claimedBySession: text('claimed_by_session'),
  claimedAt: timestamp('claimed_at', { withTimezone: true }),
  scopes: jsonb('scopes').notNull().default([]),
  scopesSource: text('scopes_source'), // 'ai' = scopes drafted by AI; null = person
  // linked_pr: GH PR state mirrored onto the node so dispatch/review
  // automation (Kira) can read it without polling GitHub.
  // Populated by `pull_request.opened` / `.synchronize` / `.reopened` /
  // `pull_request_review.submitted` / `check_suite.completed` webhooks.
  // Cleared on `pull_request.closed`. Null when no PR currently
  // references this issue.
  linkedPr: jsonb('linked_pr'),
  // reported_by: who asked for this node (#490) — NodeReporter JSON
  // ({kind:'user',userId} | {kind:'forge',provider,login}). Written once
  // on insert, never updated. Null = unknown (pre-#490 rows).
  reportedBy: jsonb('reported_by'),
  // approval (#492): NodeApproval JSON ({state, merge, by, at}). Stamped on
  // insert from the map's trust policy; null = no stamp, which the pull
  // queue holds (fail-closed). Existing rows: services/approvalBackfill.ts.
  approval: jsonb('approval'),
});

/**
 * The node columns without the AI search data. `embedding` is a float array
 * per row; fetching and parsing it is most of what a full select of a map
 * costs, on the event loop. Every read of whole node rows, `.returning()`
 * included, passes this: `db.select(nodeColumns).from(nodes)`. Code that
 * needs the embedding (ai/embeddings.ts) names the columns itself.
 * Guarded by db/__tests__/nodeColumns.test.ts.
 */
const { embedding: _embedding, embeddingText: _embeddingText, ...withoutEmbedding } = getTableColumns(nodes);
export const nodeColumns = withoutEmbedding;

/** A row read with `nodeColumns`. */
export type NodeRow = Omit<typeof nodes.$inferSelect, 'embedding' | 'embeddingText'>;

// ── Map Permissions ───────────────────────────────────────────────

export const mapPermissions = pgTable('map_permissions', {
  mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  permission: text('permission').notNull(), // 'view' | 'edit' | 'admin'
  // Onboarding 1/6: the role the inviter named ("Contributor", free text) —
  // display only, never an access level; who invited them; when they
  // dismissed the one-line welcome (null = not yet; only shown with invitedBy).
  roleLabel: text('role_label'),
  invitedBy: uuid('invited_by').references(() => users.id, { onDelete: 'set null' }),
  welcomeSeenAt: timestamp('welcome_seen_at', { withTimezone: true }),
  // My page 1/7: the owner marked them as an idea-giver — the map opens on
  // My page for them. A lens default (mindmap roles.ts), never an access level.
  ideaGiver: boolean('idea_giver').notNull().default(false),
  // My page 3/7: the member the map's external documents came from (files
  // attached or uploaded, imported specs). At most one per map — the write
  // clears the others. Ideas from those documents are credited to them.
  externalDocsSource: boolean('external_docs_source').notNull().default(false),
}, (table) => [
  primaryKey({ columns: [table.mapId, table.userId] }),
]);

// ── Pending Invites ──────────────────────────────────────────────

export const pendingInvites = pgTable('pending_invites', {
  id: uuid('id').primaryKey().defaultRandom(),
  mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
  email: text('email').notNull(),
  permission: text('permission').notNull(), // 'view' | 'edit' | 'admin'
  invitedBy: uuid('invited_by').notNull().references(() => users.id),
  // Onboarding 1/6: carried onto the membership when the invite resolves.
  roleLabel: text('role_label'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── Comments ──────────────────────────────────────────────────────

export const comments = pgTable('comments', {
  id: uuid('id').primaryKey().defaultRandom(),
  nodeId: uuid('node_id').notNull().references(() => nodes.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id),
  text: text('text').notNull(),
  // 'comment' | 'fleet-note' (core CommentKind) — a fleet note is for the agent running the ticket.
  kind: text('kind').notNull().default('comment'),
  // fleet-note: when the fleet worker picked it up; null until then.
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  // fleet-note: withdrawn by a person with edit — ends the merge hold, not handed to the agent.
  withdrawnAt: timestamp('withdrawn_at', { withTimezone: true }),
  withdrawnBy: uuid('withdrawn_by').references(() => users.id, { onDelete: 'set null' }),
  // fleet-note: the PR that merged while no worker had picked the note up (the follow-up ask to its author).
  missedByPr: integer('missed_by_pr'),
  // fleet-note: the PR it held, picked up STUCK_NOTE_AFTER_MS ago with no push since (the ask to its author).
  stuckOnPr: integer('stuck_on_pr'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── GitHub App Installations ─────────────────────────────────────

export const githubInstallations = pgTable('github_installations', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  installationId: text('installation_id').notNull(), // GitHub's numeric ID (stored as text)
  accountLogin: text('account_login').notNull(), // GitHub user or org login
  accountType: text('account_type').notNull(), // 'User' | 'Organization'
  accountId: text('account_id').notNull(), // GitHub account numeric ID
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── User GitHub Identities (OAuth) ──────────────────────────────

export const userGithubIdentities = pgTable('user_github_identities', {
  id: uuid('id').primaryKey().defaultRandom(),
  // One identity per (user, forge kind) — the unique index lives in the
  // migration (`uq_user_github_identities_user_kind`, #369).
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  /** 'github' | 'gitea' — which forge this identity signs in to. */
  kind: text('kind').notNull().default('github'),
  githubUserId: text('github_user_id').notNull(),
  githubLogin: text('github_login').notNull(),
  avatarUrl: text('avatar_url'),
  encryptedAccessToken: text('encrypted_access_token').notNull(),
  encryptedRefreshToken: text('encrypted_refresh_token'),
  tokenExpiresAt: timestamp('token_expires_at', { withTimezone: true }),
  scopes: text('scopes'), // comma-separated
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── Integrations ──────────────────────────────────────────────────

export const integrations = pgTable('integrations', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id),
  provider: text('provider').notNull(), // 'github' | 'jira' | 'linear' | 'gitlab'
  config: jsonb('config').notNull().default({}), // provider-specific: { owner, repo, token, webhookSecret }
  enabled: boolean('enabled').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── GitHub Repo Sync State ───────────────────────────────────────
// Tracks the last successful catch-up reconcile per (owner, repo) so
// the periodic catch-up can ask GitHub for "issues updated since X"
// instead of refetching the world. Webhooks remain the realtime path;
// this table backstops missed deliveries (downtime, signature mismatch).

export const githubRepoSync = pgTable('github_repo_sync', {
  owner: text('owner').notNull(),
  repo: text('repo').notNull(),
  lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A merged PR the post-merge flow (sync/prMerged.ts applyMergedPr) has run
 * for, keyed by lower-cased "owner/repo" and PR number. The Gitea merge
 * catch-up (sync/mergedPrCatchup.ts) skips these, so a PR the webhook or a
 * merge through MindBlown already handled is not run twice.
 */
export const forgeMergedPrs = pgTable(
  'forge_merged_prs',
  {
    repo: text('repo').notNull(),
    prNumber: integer('pr_number').notNull(),
    source: text('source').notNull(),
    appliedAt: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.repo, t.prNumber] })],
);

// ── Versions ──────────────────────────────────────────────────────

export const versions = pgTable('versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id),
  mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  description: text('description'),
  status: text('status').notNull().default('planning'),
  targetDate: date('target_date'),
  sortOrder: real('sort_order').notNull().default(0),
  // Ship-date ground truth for the forecast scorecard: set on the status
  // transition into 'released', cleared when a release is reopened.
  releasedAt: timestamp('released_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  // Audit (#331): stamped by updateVersion; null on rows that predate it.
  updatedAt: timestamp('updated_at', { withTimezone: true }),
});

// ── Release Snapshots ────────────────────────────────────────────
// Daily history of each version's projected finish date so the
// Releases view can show "slipped +5d this week" trend indicators
// and alerts can diff two snapshots. Written by the hourly
// snapshotReleaseForecasts job (upserts today's row) and on-demand
// via ?refresh=1 on GET /api/maps/:id/release-forecast.
//
// versionId is intentionally not a FK — when a version is deleted
// the history rows stay around as read-only audit trail. version_name
// is denormalized for the same reason.

export const releaseSnapshots = pgTable('release_snapshots', {
  id: uuid('id').primaryKey().defaultRandom(),
  mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
  versionId: uuid('version_id').notNull(),
  versionName: text('version_name').notNull(),
  snapshotDate: date('snapshot_date').notNull(),
  targetDate: date('target_date'),
  plannedFinishDate: date('planned_finish_date'),
  velocityAdjustedFinishDate: date('velocity_adjusted_finish_date'),
  ticketModelFinishDate: date('ticket_model_finish_date'),
  remainingTickets: real('remaining_tickets'),
  remainingEffort: real('remaining_effort').notNull(),
  totalEffort: real('total_effort').notNull(),
  leaves: real('leaves').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── Change Events ─────────────────────────────────────────────────
// Append-only log of node mutations — the substrate for burnup, status
// digest, and any other "what changed since X" feature. Writes happen
// fire-and-forget from the write routes so a logging failure never takes
// down a mutation.

export const changeEvents = pgTable('change_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
  nodeId: uuid('node_id'), // null for 'map.*' events, kept for deleted nodes
  userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
  eventType: text('event_type').notNull(), // 'node.created' | 'node.deleted' | 'node.moved' | 'node.field_changed' | 'version.field_changed'
  fieldName: text('field_name'), // set when eventType = '*.field_changed'
  oldValue: jsonb('old_value'),
  newValue: jsonb('new_value'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── Triage Decisions (#92, #93) ───────────────────────────────────
// Per-issue AI triage outcome. Written by the triage pipeline before a
// node is created; persisted regardless of decision so operators can
// audit + override. UNIQUE on (map_id, external_id) so re-triage is an
// idempotent upsert. `placed_node_id` is non-FK on purpose — when the
// auto-created node is later deleted, the decision row stays around as
// audit trail (same convention as `release_snapshots.version_id`).
// `decided_by`: 'auto' for pipeline-produced rows, 'operator' once an
// override or reclassify has been applied.

export const triageDecisions = pgTable('triage_decisions', {
  id: uuid('id').primaryKey().defaultRandom(),
  mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
  externalId: text('external_id').notNull(), // "owner/repo#NNN"
  issueTitle: text('issue_title').notNull(),
  issueState: text('issue_state').notNull(), // 'open' | 'closed'
  // NodeReporter of the issue author, so a later operator "place" stamps the
  // node's approval from the author (#492). Null on operator orphan rows.
  issueReporter: jsonb('issue_reporter'),
  decision: text('decision').notNull(), // 'skip' | 'place' | 'uncertain'
  reason: text('reason').notNull(),
  confidence: integer('confidence').notNull(), // 0-100
  placedNodeId: uuid('placed_node_id'),
  // Suggested parent from the LLM's most recent triage call. Set on every
  // `place` decision (regardless of auto-apply). Distinct from
  // placed_node_id: this carries the LLM's suggestion; placed_node_id
  // carries where the node was actually created (auto-applied or
  // operator-placed). Lets the Override modal pre-select the LLM's
  // suggested epic on low-confidence places, instead of asking the
  // operator to guess from the `reason` text. FK-less (matches
  // placed_node_id convention) — when the suggested node is later
  // deleted, the decision row stays around and the UI shows
  // "Suggested: <id> (no longer exists)" rather than cascading.
  // Operator overrides do NOT update this field — the column always
  // reflects the latest LLM suggestion, so the audit history can show
  // "Claude suggested X, operator chose Y".
  suggestedParentNodeId: uuid('suggested_parent_node_id'),
  // The LLM's release-lane pick, sibling of suggestedParentNodeId with
  // the same semantics: always the latest auto-triage suggestion,
  // FK-less, untouched by operator overrides. Without it, every
  // deferred (non-auto-applied) decision silently dropped the lane the
  // LLM read from the issue, and the operator-confirm paths fell back
  // to the plain active lane.
  suggestedVersionId: uuid('suggested_version_id'),
  decidedAt: timestamp('decided_at', { withTimezone: true }).notNull().defaultNow(),
  decidedBy: text('decided_by').notNull(), // 'auto' | 'operator'
  reviewed: boolean('reviewed').notNull().default(false),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  reviewedBy: uuid('reviewed_by').references(() => users.id),
  // SHA-256 of JSON.stringify({title, body, labels: sorted, state}). Populated
  // lazily by the next auto-triage call; existing rows keep NULL until they're
  // re-evaluated. When the freshly-computed hash matches this column, the LLM
  // call is short-circuited (#142). Operators bypass via `force=true` on the
  // reclassify route.
  lastInputHash: text('last_input_hash'),
});

// ── Triage Decision History (#96, Phase 3) ────────────────────────
// Append-only audit log for every mutation of a `triage_decisions` row.
// Written by `recordTriageHistory()` from each call site that mutates a
// triage row (auto-ingest, override, reclassify, confirm, reopen-sync,
// bulk variants). Cascades on `triage_decisions` delete because the
// decision row is the natural lifecycle anchor — if the operator deletes
// a triage row, its history rides along.
//
// `changed_by` is either the literal string 'auto' (the pipeline) or a
// stringified userId. It's text rather than a nullable users(id) FK so
// the 'auto' sentinel doesn't need a synthetic user row, and so deleting
// an operator user doesn't drop their audit trail.

export const triageDecisionHistory = pgTable('triage_decision_history', {
  id: uuid('id').primaryKey().defaultRandom(),
  decisionId: uuid('decision_id').notNull().references(() => triageDecisions.id, { onDelete: 'cascade' }),
  changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
  changedBy: text('changed_by').notNull(), // 'auto' | userId
  changeType: text('change_type').notNull(), // 'created' | 'overridden' | 'reclassified' | 'confirmed' | 'state_synced'
  previousDecision: text('previous_decision'), // null on 'created'
  newDecision: text('new_decision').notNull(),
  previousConfidence: integer('previous_confidence'),
  newConfidence: integer('new_confidence'),
  previousParentNodeId: uuid('previous_parent_node_id'),
  newParentNodeId: uuid('new_parent_node_id'),
  reason: text('reason'), // snapshot of the new decision's reason
});

// ── Cycles ─────────────────────────────────────────────────────────

export const cycles = pgTable('cycles', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id),
  mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
  versionId: uuid('version_id').references(() => versions.id),
  name: text('name').notNull(),
  startDate: date('start_date').notNull(),
  endDate: date('end_date').notNull(),
  status: text('status').notNull().default('planned'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── Requirement acceptances (sign-off) ──────────────────────────────
//
// Human sign-off per requirement node per user — orthogonal to the
// derived status. Append-only history: revoking sets revoked_at, a
// re-acceptance is a NEW row. Active acceptance = revoked_at IS NULL
// (enforced unique per node+user via partial index in migrate.ts).
// progress/revision snapshots power the "changed since acceptance"
// staleness flag on the read side.

export const requirementAcceptances = pgTable('requirement_acceptances', {
  id: uuid('id').primaryKey().defaultRandom(),
  mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
  nodeId: uuid('node_id').notNull().references(() => nodes.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }).notNull().defaultNow(),
  progressAtAcceptance: real('progress_at_acceptance').notNull(),
  nodeRevisionAtAcceptance: integer('node_revision_at_acceptance').notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  // Verdict of this sign-off: 'accepted' | 'rejected'. The partial unique
  // index means one ACTIVE verdict per (node, user) — switching verdict is
  // revoke + new row, same append-only semantics as re-acceptance.
  decision: text('decision').notNull().default('accepted'),
  // Reviewer comment — mandatory for 'rejected' (enforced in the route).
  comment: text('comment'),
  // Which gate this verdict answers: 'it' (does it work?) or 'business'
  // (is it what we asked for?). Default 'business' so pre-split rows keep
  // meaning what they meant. The active-unique index spans the gate, so a
  // user holds at most one live verdict PER GATE per node.
  gate: text('gate').notNull().default('business'),
});

// ── Lint dismissals (plan-health panel, docs/plan-linter.md) ───────
// One row = "stop showing this lint finding". node_id NULL mutes the
// rule for the whole map. node_id is non-FK on purpose (same convention
// as triage_decisions.placed_node_id): when the node is deleted the
// dismissal simply becomes inert instead of cascading. Uniqueness of
// (map_id, node_id, rule_id) is enforced application-level in the
// route (NULL node_id makes a DB unique constraint awkward pre-PG15).
export const lintDismissals = pgTable('lint_dismissals', {
  id: uuid('id').primaryKey().defaultRandom(),
  mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
  nodeId: uuid('node_id'),
  ruleId: text('rule_id').notNull(),
  dismissedBy: uuid('dismissed_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── Leidang fleet telemetry ───────────────────────────────────────
// Last-known satellite rollup per (fleet, host) — overwritten on every push
// (rollup.sh, every ~2 min). A row that stops being refreshed IS the
// host-down signal; nothing here is a session register. `payload` is the
// rollup document verbatim (core `FleetRollup`, v1 or v2). Keyed by fleet
// since #479: a host reports once for every project it serves. `map_id` is
// the map route a rollup came in through (what a v1 rollup serves); null
// when pushed to the fleet route.

export const fleetStatus = pgTable(
  'fleet_status',
  {
    fleetId: uuid('fleet_id').notNull().references(() => fleets.id, { onDelete: 'cascade' }),
    host: text('host').notNull(),
    mapId: uuid('map_id').references(() => maps.id, { onDelete: 'set null' }),
    generatedAt: timestamp('generated_at', { withTimezone: true }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    payload: jsonb('payload').notNull(),
  },
  (t) => [primaryKey({ columns: [t.fleetId, t.host] })],
);

// One row per orchestrator tick (decision.json + the numbers it judged
// from); trimmed per fleet on insert to TICK_RETENTION_DAYS of received_at
// plus a TICK_HARD_CAP row guard (db/fleet.ts). `map_id` = the map route
// it came in through, if any (#479).
export const fleetTicks = pgTable('fleet_ticks', {
  id: uuid('id').primaryKey().defaultRandom(),
  fleetId: uuid('fleet_id').notNull().references(() => fleets.id, { onDelete: 'cascade' }),
  mapId: uuid('map_id').references(() => maps.id, { onDelete: 'set null' }),
  tickAt: timestamp('tick_at', { withTimezone: true }).notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  payload: jsonb('payload').notNull(),
});

// ── Asks inbox ────────────────────────────────────────────────────
// The fleet's open human questions, one row per collector item, pushed
// whole every orchestrator tick (PUT /maps/:id/asks). MindBlown never
// derives this list itself — the collector is the truth; what lives here
// is the answer state. `payload` is the collector item verbatim (core `Ask`).
// Keyed by fleet since #479: `map_id` is the project the ask is about, null
// for a fleet-level ask. Unique on (fleet, ask, map) with NULLS NOT DISTINCT
// — two projects' collectors may reuse an ask id (`ticket-12` in two repos).
export const asks = pgTable(
  'asks',
  {
    fleetId: uuid('fleet_id').notNull().references(() => fleets.id, { onDelete: 'cascade' }),
    mapId: uuid('map_id').references(() => maps.id, { onDelete: 'cascade' }),
    askId: text('ask_id').notNull(),
    payload: jsonb('payload').notNull(),
    pushedAt: timestamp('pushed_at', { withTimezone: true }).notNull().defaultNow(),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    status: text('status').notNull().default('open'), // open | answered | later | delegated
    answer: jsonb('answer'), // AskAnswerInput
    answeredBy: text('answered_by'),
    answeredAt: timestamp('answered_at', { withTimezone: true }),
    writes: jsonb('writes').notNull().default([]), // AskWrite[]
    workerPending: boolean('worker_pending').notNull().default(false),
    // Which collector pushed it (meta.sources_read): a push replaces only its own rows.
    pushedBy: text('pushed_by'),
  },
  (t) => [unique('asks_fleet_ask_map_uq').on(t.fleetId, t.askId, t.mapId).nullsNotDistinct()],
);

// The AI check of a question open more than a day (services/askObsoleteCheck.ts):
// is it still relevant? One row per (map, ask id) — pushed or derived ask —
// keyed to the ticket's state it read (the node's updated_at and the
// question's hash): until either changes the AI is not asked again. A
// `probably_obsolete` verdict is a badge only; it never closes the ask.
export const askObsoleteChecks = pgTable(
  'ask_obsolete_checks',
  {
    mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
    askId: text('ask_id').notNull(),
    nodeId: uuid('node_id').notNull().references(() => nodes.id, { onDelete: 'cascade' }),
    nodeUpdatedAt: timestamp('node_updated_at', { withTimezone: true }).notNull(),
    questionHash: text('question_hash').notNull(),
    // What the map's tickets the ticket mentions said when read (#844); NULL = none.
    linkedHash: text('linked_hash'),
    verdict: text('verdict').notNull(), // relevant | probably_obsolete
    reason: text('reason').notNull(),
    provider: text('provider').notNull(),
    checkedAt: timestamp('checked_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.mapId, t.askId] })],
);

// AI check reads that failed, per ask (services/askObsoleteCheck.ts): after
// OBSOLETE_FAILURE_LIMIT failures in a row the ask is skipped for
// OBSOLETE_FAILURE_BACKOFF_MS, so the daily cap moves on to younger asks.
// Gone after a read that works.
export const askObsoleteFailures = pgTable(
  'ask_obsolete_failures',
  {
    mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
    askId: text('ask_id').notNull(),
    failures: integer('failures').notNull(),
    lastFailedAt: timestamp('last_failed_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.mapId, t.askId] })],
);

// What a check of an open ask found (Questions 3, core askCheck.ts): a
// recommendation or a moot verdict, with reason and evidence. Written by the
// fleet's check pass. Apart from `asks` for the same reason as `ask_routes`,
// and keyed like `asks`: a fleet-level ask (no map) can be checked too.
export const askChecks = pgTable(
  'ask_checks',
  {
    fleetId: uuid('fleet_id').notNull().references(() => fleets.id, { onDelete: 'cascade' }),
    mapId: uuid('map_id').references(() => maps.id, { onDelete: 'cascade' }),
    askId: text('ask_id').notNull(),
    verdict: text('verdict').notNull(), // recommend | moot
    recommendation: text('recommendation'), // NULL when moot
    reason: text('reason').notNull(),
    evidence: jsonb('evidence').notNull().default([]), // string[]
    // The ask as it was checked (core askCheckFingerprint): other wording or options = stale.
    fingerprint: text('fingerprint').notNull(),
    checkedAt: timestamp('checked_at', { withTimezone: true }).notNull(),
    checkedBy: text('checked_by').notNull(),
  },
  (t) => [unique('ask_checks_fleet_ask_map_uq').on(t.fleetId, t.askId, t.mapId).nullsNotDistinct()],
);

// The fleet's check pass asked to look at an open ask again (Questions 6,
// Discuss): what to verify, by whom, when. Open while no check newer than
// it is written (core openRecheck). The newest request replaces the one before.
export const askRechecks = pgTable(
  'ask_rechecks',
  {
    fleetId: uuid('fleet_id').notNull().references(() => fleets.id, { onDelete: 'cascade' }),
    mapId: uuid('map_id').references(() => maps.id, { onDelete: 'cascade' }),
    askId: text('ask_id').notNull(),
    question: text('question').notNull(),
    requestedBy: text('requested_by').notNull(),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull(),
  },
  (t) => [unique('ask_rechecks_fleet_ask_map_uq').on(t.fleetId, t.askId, t.mapId).nullsNotDistinct()],
);

// Who an ask is routed to (Onboarding 3/6): one map member (view access
// included) or anyone on the map. Apart from `asks` because a push rewrites
// those rows and an open derived ask (services/derivedAsks.ts) has none.
// Keyed by (map, ask id) — a fleet-level ask has no members to route to.
export const askRoutes = pgTable(
  'ask_routes',
  {
    mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
    askId: text('ask_id').notNull(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }), // null = anyone on the map
    whoKnows: text('who_knows'),
    urgent: boolean('urgent').notNull().default(false),
    source: text('source').notNull(), // 'asker' | 'member'
    routedBy: uuid('routed_by').references(() => users.id, { onDelete: 'set null' }),
    routedAt: timestamp('routed_at', { withTimezone: true }).notNull().defaultNow(),
    // The routed person's one message about it (mail now, or their next digest).
    notifiedAt: timestamp('notified_at', { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.mapId, t.askId] }), index('ask_routes_user_idx').on(t.userId)],
);

// The People page (Onboarding 6/6): what each person says they know about
// on a map (also feeds "Who knows?" on an ask), and whether they hide their
// contribution list. Set by the person themselves; one row per (map, user).
export const mapMemberProfiles = pgTable(
  'map_member_profiles',
  {
    mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    knowsAbout: text('knows_about'),
    hideContributions: boolean('hide_contributions').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.mapId, t.userId] })],
);

// The last push's meta (tick id, generated_at, the collector's own counts)
// — one row per (fleet, map) the push came for, map null for a fleet-wide
// push; overwritten on every push.
// Which map an uploaded document belongs to (#292): the map it was first
// attached on. Access to a document = view on that map, while a live node
// there still references it. Video and images are public and not tracked.
export const mediaOwners = pgTable('media_owners', {
  mediaId: text('media_id').primaryKey(),
  mapId: uuid('map_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── Approval pushes (#493) ─────────────────────────────────────────
// When a map last got a "tickets waiting for approval" push, and which
// proposed tickets have had their one 24 h reminder.
export const approvalNotifications = pgTable('approval_notifications', {
  mapId: uuid('map_id').primaryKey().references(() => maps.id, { onDelete: 'cascade' }),
  lastPushedAt: timestamp('last_pushed_at', { withTimezone: true }).notNull(),
});

export const approvalReminders = pgTable('approval_reminders', {
  nodeId: uuid('node_id').primaryKey().references(() => nodes.id, { onDelete: 'cascade' }),
  remindedAt: timestamp('reminded_at', { withTimezone: true }).notNull(),
});

// ── AI read of proposed tickets ─────────────────────────────────────
// One row per node: the AI's verdict on the text whose hash it carries
// (services/approvalReview.ts). A text edit changes the hash, so the
// row goes stale and the next tick reads the ticket again.
export const approvalReviews = pgTable('approval_reviews', {
  nodeId: uuid('node_id').primaryKey().references(() => nodes.id, { onDelete: 'cascade' }),
  textHash: text('text_hash').notNull(),
  verdict: text('verdict').notNull(),
  reason: text('reason').notNull(),
  questions: jsonb('questions').$type<string[]>().notNull(),
  provider: text('provider').notNull(),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }).notNull(),
  // A trusted person posted the questions on the issue (Ask the reporter).
  askedAt: timestamp('asked_at', { withTimezone: true }),
  // The questions as posted (the person's edit of the AI's) — what the worker gets.
  askedQuestions: jsonb('asked_questions').$type<string[]>(),
  // The map's other tickets the read also saw (#844): `#1222`, … NULL = none.
  linkedRefs: jsonb('linked_refs').$type<string[]>(),
  // The ticket's own text (title + description) the questions were asked about (#844):
  // the asked state outlives a re-read for a note or a linked ticket. NULL = text_hash (before #844).
  askedTextHash: text('asked_text_hash'),
});

// A trusted person's note for the AI read of a proposed ticket (#844).
// Its own row so a new read never overwrites it; it is part of what the
// read's hash covers, so saving one makes the next tick read again.
export const approvalAiNotes = pgTable('approval_ai_notes', {
  nodeId: uuid('node_id').primaryKey().references(() => nodes.id, { onDelete: 'cascade' }),
  note: text('note').notNull(),
  setBy: uuid('set_by').references(() => users.id, { onDelete: 'set null' }),
  setAt: timestamp('set_at', { withTimezone: true }).notNull(),
});

// ── AI brief drafts ─────────────────────────────────────────────────
// One row per node the brief-draft job tried (services/briefDrafts.ts),
// keyed by a hash of the title it read: `drafted` (the brief is in the
// description) or `question` (the AI could not write one — its question
// goes to the brief row). A title edit makes the row stale: tried again.
export const briefDrafts = pgTable('brief_drafts', {
  nodeId: uuid('node_id').primaryKey().references(() => nodes.id, { onDelete: 'cascade' }),
  textHash: text('text_hash').notNull(),
  outcome: text('outcome').notNull(),
  question: text('question'),
  provider: text('provider'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── AI drafts of a review's sections ────────────────────────────────
// One row per review step the draft job read (services/reviewDrafts.ts),
// keyed by a hash of its description. All three null = nothing to draft.
export const reviewDrafts = pgTable('review_drafts', {
  nodeId: uuid('node_id').primaryKey().references(() => nodes.id, { onDelete: 'cascade' }),
  textHash: text('text_hash').notNull(),
  idea: text('idea'),
  built: text('built'),
  tested: text('tested'),
  provider: text('provider'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── AI drafts of a to-do's two lines ────────────────────────────────
// One row per person's step the draft job read (services/stepDrafts.ts),
// keyed by a hash of its description. Both lines null = the AI could not
// tell what is left. `status_only`: its "Next step" line is no action.
export const stepDrafts = pgTable('step_drafts', {
  nodeId: uuid('node_id').primaryKey().references(() => nodes.id, { onDelete: 'cascade' }),
  textHash: text('text_hash').notNull(),
  statusOnly: boolean('status_only').notNull().default(false),
  step: text('step'),
  doneMeans: text('done_means'),
  provider: text('provider'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── The reporter's check ────────────────────────────────────────────
// One row per ticket an outside reporter filed and a person approved: after
// the merge and the next deploy the reporter is asked on the issue to check
// the fix (services/reporterCheck.ts). `state` / `outcome` as core
// ReporterCheckState / ReporterCheckOutcome.
export const reporterChecks = pgTable('reporter_checks', {
  nodeId: uuid('node_id').primaryKey().references(() => nodes.id, { onDelete: 'cascade' }),
  mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
  issueRef: text('issue_ref').notNull(),
  issueUrl: text('issue_url').notNull(),
  reporter: text('reporter').notNull(),
  state: text('state').notNull(),
  outcome: text('outcome'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  askedAt: timestamp('asked_at', { withTimezone: true }),
  remindedAt: timestamp('reminded_at', { withTimezone: true }),
  replyAt: timestamp('reply_at', { withTimezone: true }),
  replyUrl: text('reply_url'),
  replyExcerpt: text('reply_excerpt'),
  doneAt: timestamp('done_at', { withTimezone: true }),
  // The merge commit this round is about: a new one starts the next round.
  mergeSha: text('merge_sha'),
});

// ── Daily mail with open questions (#597) ──────────────────────────
// One row per person: the local day of the last digest round (a second
// tick or a restart on that day sends nothing), the opt-out switch, and
// the failed sends of `failedOn` (#602: retried up to a cap per day).
export const digestMails = pgTable('digest_mails', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  lastSentOn: date('last_sent_on', { mode: 'string' }),
  enabled: boolean('enabled').notNull().default(true),
  failedOn: date('failed_on', { mode: 'string' }),
  failures: integer('failures').notNull().default(0),
});

// ── Weekly "what changed" (Onboarding 5/6) ─────────────────────────
// One row per (person, map): the person's opt-out for that map, the local
// day of the last weekly round, and failed sends that day (retried like
// digest_mails). No row = on, never sent.
export const weeklyDigests = pgTable(
  'weekly_digests',
  {
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
    enabled: boolean('enabled').notNull().default(true),
    lastSentOn: date('last_sent_on', { mode: 'string' }),
    failedOn: date('failed_on', { mode: 'string' }),
    failures: integer('failures').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.userId, t.mapId] })],
);

// ── The idea-giver's short mail (My page 7/7) ──────────────────────
// One row per (idea-giver, map): their own switch, the local day of the
// last round (at most one mail a day), when the news was last looked at
// (the next mail tells what came after), and failed sends that day.
// No row = on, never checked.
export const ideaGiverMails = pgTable(
  'idea_giver_mails',
  {
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
    enabled: boolean('enabled').notNull().default(true),
    lastSentOn: date('last_sent_on', { mode: 'string' }),
    checkedAt: timestamp('checked_at', { withTimezone: true }),
    failedOn: date('failed_on', { mode: 'string' }),
    failures: integer('failures').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.userId, t.mapId] })],
);

// ── Slack DMs (#690) ────────────────────────────────────────────────
// slack_links: a person's Slack account. A code DM'd to that account
// proves it is theirs (verified_at); only verified links get DMs, and one
// Slack account links one person (partial unique index in migrate.ts).
// slack_messages: the DM ledger, one row per (person, item) — the DM to
// edit once the item stops waiting. A row without channel was recorded
// at link time (what was already open is not DM'd).
export const slackLinks = pgTable('slack_links', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  slackUserId: text('slack_user_id').notNull(),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  codeHash: text('code_hash'),
  codeExpiresAt: timestamp('code_expires_at', { withTimezone: true }),
  codeAttempts: integer('code_attempts').notNull().default(0),
  mutedMapIds: jsonb('muted_map_ids').$type<string[]>().notNull().default([]),
  seededAt: timestamp('seeded_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  // The daily digest as one DM (#712): opt-in, and its once-a-day bookkeeping (like digest_mails).
  digest: boolean('digest').notNull().default(false),
  digestSentOn: date('digest_sent_on', { mode: 'string' }),
  digestFailedOn: date('digest_failed_on', { mode: 'string' }),
  digestFailures: integer('digest_failures').notNull().default(0),
});

// Every code sent, kept a day — the throttle on starting a link (per
// person and per Slack account). Separate from slack_links so unlinking
// does not reset it.
export const slackLinkStarts = pgTable('slack_link_starts', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  slackUserId: text('slack_user_id').notNull(),
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
});

// ── Merge risk reviews (#740) ───────────────────────────────────────
// One row per review of one PR head; the newest per head counts. Kept as a
// history to check the levels later against reverts and hotfixes.
export const mergeReviews = pgTable(
  'merge_reviews',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
    nodeId: uuid('node_id').notNull().references(() => nodes.id, { onDelete: 'cascade' }),
    repo: text('repo').notNull(),
    prNumber: integer('pr_number').notNull(),
    headSha: text('head_sha').notNull(),
    floorTier: text('floor_tier').notNull(),
    reviewerTier: text('reviewer_tier').notNull(),
    tier: text('tier').notNull(),
    reasons: jsonb('reasons').notNull().default([]),
    summary: text('summary'),
    decision: text('decision').notNull(),
    reviewedBy: uuid('reviewed_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('merge_reviews_node_idx').on(t.nodeId, t.createdAt), index('merge_reviews_map_idx').on(t.mapId, t.createdAt)],
);

// ── "Merge when CI passes" (services/prMergeApprovals.ts) ──────────
// A person's approval of one PR head while CI runs; MindBlown merges it as
// them once CI is green. At most one per ticket; the row goes when it is
// carried out or lapses. `claimed_at` = a merge attempt in flight (the
// webhook and the sweep never both merge). The Slack columns name the DM
// the approval came from, rewritten when it merges or lapses.
export const prMergeApprovals = pgTable(
  'pr_merge_approvals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
    nodeId: uuid('node_id').notNull().references(() => nodes.id, { onDelete: 'cascade' }),
    repo: text('repo').notNull(),
    prNumber: integer('pr_number').notNull(),
    headSha: text('head_sha').notNull(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    method: text('method'),
    approvedAt: timestamp('approved_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    slackChannel: text('slack_channel'),
    slackTs: text('slack_ts'),
    slackSummary: text('slack_summary'),
    /** The base moved since the checks ran: the PR branch was updated from it then; the approval follows that update. */
    baseUpdatedAt: timestamp('base_updated_at', { withTimezone: true }),
  },
  (t) => [unique('pr_merge_approvals_node_key').on(t.nodeId), index('pr_merge_approvals_repo_idx').on(t.repo, t.prNumber)],
);

export const slackMessages = pgTable(
  'slack_messages',
  {
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    itemKey: text('item_key').notNull(),
    channel: text('channel'),
    ts: text('ts'),
    summary: text('summary').notNull(),
    postedAt: timestamp('posted_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.itemKey] })],
);

export const asksPushes = pgTable(
  'asks_pushes',
  {
    fleetId: uuid('fleet_id').notNull().references(() => fleets.id, { onDelete: 'cascade' }),
    mapId: uuid('map_id').references(() => maps.id, { onDelete: 'cascade' }),
    pushedAt: timestamp('pushed_at', { withTimezone: true }).notNull().defaultNow(),
    meta: jsonb('meta').notNull(),
  },
  (t) => [unique('asks_pushes_fleet_map_uq').on(t.fleetId, t.mapId).nullsNotDistinct()],
);

// ── Repo credential handouts (#507) ────────────────────────────────
// A fleet key fetched a project's repo credentials: which fleet, which
// map, which repo, when — never the token. The owner reads it on the
// fleet page. Kept 30 days.
export const fleetRepoHandouts = pgTable('fleet_repo_handouts', {
  id: uuid('id').primaryKey().defaultRandom(),
  fleetId: uuid('fleet_id').notNull().references(() => fleets.id, { onDelete: 'cascade' }),
  mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
  repo: text('repo').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── Outgoing webhooks ──────────────────────────────────────────────
// A URL subscribed to a map's events (map_id set) or to every map of a
// workspace (map_id null). `secret` signs each delivery (HMAC-SHA256);
// encrypted at rest when ENCRYPTION_KEY is set. `events` empty = all.
// last_* = the outcome of the latest delivery attempt, for the owner.
export const webhookSubscriptions = pgTable('webhook_subscriptions', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  mapId: uuid('map_id').references(() => maps.id, { onDelete: 'cascade' }),
  url: text('url').notNull(),
  secret: text('secret').notNull(),
  events: jsonb('events').notNull().default([]),
  active: boolean('active').notNull().default(true),
  /** A Slack channel target: one thread per ticket (slack_ticket_threads). Existing rows keep false. */
  groupByTicket: boolean('group_by_ticket').notNull().default(false),
  description: text('description'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastDeliveryAt: timestamp('last_delivery_at', { withTimezone: true }),
  lastStatus: integer('last_status'),
  lastError: text('last_error'),
});

// What went out, per (event, map, key) — the dedupe ledger: the same key
// is not sent again within 24 h unless its state was reset in between (an
// ask answered, a queue granted, a blocker cleared). Persisted so a
// restart or a second collector can't re-announce (services/webhooks.ts).
export const webhookSent = pgTable(
  'webhook_sent',
  {
    event: text('event').notNull(),
    mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
    dedupeKey: text('dedupe_key').notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.event, t.mapId, t.dedupeKey] })],
);

// Hourly counts per map and event: sent = reached the subscribers,
// suppressed = held back by the ledger. The next loop shows up here.
export const webhookEventStats = pgTable(
  'webhook_event_stats',
  {
    mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
    event: text('event').notNull(),
    hour: timestamp('hour', { withTimezone: true }).notNull(),
    sent: integer('sent').notNull().default(0),
    suppressed: integer('suppressed').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.mapId, t.event, t.hour] })],
);

// A question posted to a Slack channel target (#692): where it is, so it
// can be edited to "answered" wherever the answer comes from, and so a
// click in the channel can claim it (services/slackChannel.ts).
export const slackChannelPosts = pgTable(
  'slack_channel_posts',
  {
    subscriptionId: uuid('subscription_id').notNull().references(() => webhookSubscriptions.id, { onDelete: 'cascade' }),
    itemKey: text('item_key').notNull(),
    channel: text('channel').notNull(),
    ts: text('ts').notNull(),
    summary: text('summary').notNull(),
    postedAt: timestamp('posted_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  // + slack_channel_posts_key_idx on item_key (migrate.ts): "answered" looks rows up by key.
  (t) => [primaryKey({ columns: [t.subscriptionId, t.itemKey] })],
);

/**
 * A ticket's thread in a Slack channel (a groupByTicket connection): the
 * parent message holding its state line, the events as replies. One open
 * row per (subscription, node) — slack_ticket_threads_open_idx, partial
 * unique (migrate.ts); claimed before the parent is posted (parent_ts
 * null meanwhile), so two racing first events post one parent.
 */
export const slackTicketThreads = pgTable('slack_ticket_threads', {
  id: uuid('id').primaryKey().defaultRandom(),
  subscriptionId: uuid('subscription_id').notNull().references(() => webhookSubscriptions.id, { onDelete: 'cascade' }),
  mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
  /** No foreign key: a deleted ticket's thread is still edited to its end. */
  nodeId: text('node_id').notNull(),
  nodeText: text('node_text').notNull(),
  channel: text('channel').notNull(),
  parentTs: text('parent_ts'),
  /** The parent is posted, its parent_ts not written yet (services/slackChannel.ts ticketThread). */
  pendingParentTs: text('pending_parent_ts'),
  stateLine: text('state_line').notNull(),
  openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
  lastPostAt: timestamp('last_post_at', { withTimezone: true }).notNull().defaultNow(),
  closedAt: timestamp('closed_at', { withTimezone: true }),
});

/** A conversation with the bot in Slack (#707): a channel thread (key = its root ts) or the DM (key 'dm'). */
export const slackThreads = pgTable(
  'slack_threads',
  {
    channel: text('channel').notNull(),
    threadKey: text('thread_key').notNull(),
    mapId: uuid('map_id').references(() => maps.id, { onDelete: 'cascade' }),
    messages: jsonb('messages').notNull().default([]),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.channel, t.threadKey] })],
);

// ── Wiki publish (#637) ──────────────────────────────────────────
// The wiki document a map's timeline is published to: created on the first
// publish, updated in place after that (a one-way push). The Outline base
// URL, token and collection live on the workspace's `integrations` row
// (provider 'outline').
export const mapWikiDocuments = pgTable('map_wiki_documents', {
  mapId: uuid('map_id').primaryKey().references(() => maps.id, { onDelete: 'cascade' }),
  provider: text('provider').notNull().default('outline'),
  documentId: text('document_id').notNull(),
  documentUrl: text('document_url').notNull(),
  publishedAt: timestamp('published_at', { withTimezone: true }).notNull().defaultNow(),
  publishedBy: uuid('published_by').references(() => users.id, { onDelete: 'set null' }),
});

// ── Daily self-check (lint/daily.ts) ─────────────────────────────
// One row per map and local day: the fixes the run applied, the findings
// it put on the Questions card (lint-<rule>-<node>, derived from the
// newest row) and the hygiene counts for the daily mail. A second run the
// same day (on demand) replaces the row.
export const lintRuns = pgTable(
  'lint_runs',
  {
    mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
    day: text('day').notNull(),
    ranAt: timestamp('ran_at', { withTimezone: true }).notNull().defaultNow(),
    fixed: jsonb('fixed').notNull().default([]),
    asked: jsonb('asked').notNull().default([]),
    digest: jsonb('digest').notNull().default({}),
    error: text('error'),
  },
  (t) => [primaryKey({ columns: [t.mapId, t.day] })],
);

// ── Doc-drift sweep (services/docDrift.ts) ────────────────────────
// One row per run: the docs it looked at, each clean / stale (with the
// ticket it filed) / open / skipped / error — what the owner sees.
export const docDriftRuns = pgTable(
  'doc_drift_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
    ranAt: timestamp('ran_at', { withTimezone: true }).notNull().defaultNow(),
    trigger: text('trigger').notNull(),
    provider: text('provider'),
    docsTotal: integer('docs_total').notNull().default(0),
    docs: jsonb('docs').notNull().default([]),
    // The published showcase's sections it checked (Showcase 14).
    showcase: jsonb('showcase').notNull().default([]),
    tokensUsed: integer('tokens_used').notNull().default(0),
    error: text('error'),
  },
  (t) => [index('doc_drift_runs_map_idx').on(t.mapId, t.ranAt)],
);

// ── Docs written from questions (Showcase 15, services/askDocs.ts) ──
// One row per "Add this to the docs": the doc change, its PR, the second
// check, and whether it merged on its own or waits for a person.
export const docChanges = pgTable(
  'doc_changes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
    // 'ask' (Showcase 15) | 'fill' (a page of a docs fill, Showcase 16) | 'wrong' | 'proposal' | 'edit' (a wiki page saved but not live yet)
    source: text('source').notNull().default('ask'),
    askedBy: uuid('asked_by').references(() => users.id, { onDelete: 'set null' }),
    topic: text('topic').notNull(),
    path: text('path').notNull(),
    heading: text('heading').notNull(),
    created: boolean('created').notNull().default(false),
    section: text('section').notNull(),
    // source 'wrong' (Wiki 4/5): the paragraph `section` replaced — what a revert puts back.
    replaced: text('replaced'),
    sources: jsonb('sources').notNull().default([]),
    status: text('status').notNull(),
    check: jsonb('check'),
    reasons: jsonb('reasons').notNull().default([]),
    prNumber: integer('pr_number'),
    prUrl: text('pr_url'),
    branch: text('branch'),
    headSha: text('head_sha'),
    mergeCommit: text('merge_commit'),
    revertPrNumber: integer('revert_pr_number'),
    revertPrUrl: text('revert_pr_url'),
    // Onboarding 4/6: why it was taken back, by whom, when — an entry of the wiki's Decisions page.
    revertReason: text('revert_reason'),
    revertedBy: uuid('reverted_by').references(() => users.id, { onDelete: 'set null' }),
    revertedAt: timestamp('reverted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    mergedAt: timestamp('merged_at', { withTimezone: true }),
  },
  (t) => [index('doc_changes_map_idx').on(t.mapId, t.createdAt)],
);

// A reader's Ask on the wiki / showcase (#811): the question, the final
// answer and the tools it called, kept so the map's admins can see what
// readers asked and how it went. Private: the asker and the map's admins.
// Exactly one of map_id and product_id is set. Asked in a product's wiki:
// used_map_ids are the maps the answer used, which its access hangs on
// (services/productAsk), docs_map_id the one its answer is added to.
export const readerAsks = pgTable(
  'reader_asks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    mapId: uuid('map_id').references(() => maps.id, { onDelete: 'cascade' }),
    productId: uuid('product_id').references(() => products.id, { onDelete: 'cascade' }),
    usedMapIds: jsonb('used_map_ids').$type<string[]>(),
    sources: jsonb('sources').$type<ProductAskSource[]>(),
    docsMapId: uuid('docs_map_id').references(() => maps.id, { onDelete: 'set null' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    question: text('question').notNull(),
    answer: text('answer').notNull().default(''),
    outcome: text('outcome').notNull(),
    toolCalls: jsonb('tool_calls').notNull().default([]),
    steps: integer('steps').notNull().default(0),
    error: text('error'),
    provider: text('provider'),
    model: text('model'),
    page: text('page'),
    chapterId: uuid('chapter_id'),
    durationMs: integer('duration_ms').notNull().default(0),
    // #814: 'adding' | 'added' | 'skipped' | 'failed' — the answer into the wiki on its own.
    docs: text('docs'),
    docsNote: text('docs_note'),
    docChangeId: uuid('doc_change_id').references(() => docChanges.id, { onDelete: 'set null' }),
    // #819: the asker's thumbs ('up' | 'down'), the note sent with a thumbs down, the ticket it filed.
    rating: text('rating'),
    ratingNote: text('rating_note'),
    ratedAt: timestamp('rated_at', { withTimezone: true }),
    ratingNodeId: uuid('rating_node_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('reader_asks_map_idx').on(t.mapId, t.createdAt), index('reader_asks_product_idx').on(t.productId, t.createdAt)],
);


// ── Wiki bookmarks (Wiki bookmarks 2/3) ───────────────────────────
// A saved wiki page (heading_id null) or section. user_id set = that
// reader's own list; null = the map's team list (3/3). Unique per
// (map, user, page, heading) with NULLs equal — an expression index on
// COALESCE in migrate.ts (wiki_bookmarks_unique_idx), which drizzle's
// `unique()` cannot express.
export const wikiBookmarks = pgTable(
  'wiki_bookmarks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    docPath: text('doc_path').notNull(),
    headingId: text('heading_id'),
    label: text('label').notNull(),
    position: doublePrecision('position').notNull().default(0),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('wiki_bookmarks_map_user_idx').on(t.mapId, t.userId)],
);

// ── Wiki topics (core wikiTopics.ts, services/wikiTopics.ts) ──────
// The ordered topic list of a map or of a product: exactly one of the two
// ids is set. Positions are renumbered 1…n on a move.
export const wikiTopics = pgTable(
  'wiki_topics',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    mapId: uuid('map_id').references(() => maps.id, { onDelete: 'cascade' }),
    productId: uuid('product_id').references(() => products.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    position: integer('position').notNull(),
    // A product's list only (services/wikiTopicSharing.ts): the owner marked
    // the topic "for the whole product", and the maps its name came from
    // (map ids; one that is deleted stays in it).
    forProduct: boolean('for_product').notNull().default(false),
    fromMaps: jsonb('from_maps').$type<string[]>().default([]),
  },
  (t) => [index('wiki_topics_map_idx').on(t.mapId, t.position), index('wiki_topics_product_idx').on(t.productId, t.position)],
);

// The topic of a page, by path; no row = not sorted. A row may name a path
// that is not in the repo (a new page whose PR is open, a deleted file):
// it is never listed, only applied to the files that are there.
// A row without a topic says why the page has none: a person took it away
// (set_by 'person'; the AI leaves the page alone), or the AI found none that
// fits (set_by 'ai'; asked_for = the text and topic list it was asked about).
export const wikiPageTopics = pgTable(
  'wiki_page_topics',
  {
    mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
    docPath: text('doc_path').notNull(),
    topicId: uuid('topic_id').references(() => wikiTopics.id, { onDelete: 'cascade' }),
    setBy: text('set_by').$type<'person' | 'ai'>().notNull().default('person'),
    askedFor: text('asked_for'),
    // The AI chose the topic, and it only half fits.
    weakFit: boolean('weak_fit').notNull().default(false),
    // Its place among the picked first pages of the topic; null = not picked.
    firstRank: integer('first_rank'),
  },
  (t) => [primaryKey({ columns: [t.mapId, t.docPath] })],
);

// The same for the topics of a product's list. A table of its own, so what a
// map sorted into its own list is still there when it goes back to it.
export const wikiProductPageTopics = pgTable(
  'wiki_product_page_topics',
  {
    mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
    docPath: text('doc_path').notNull(),
    topicId: uuid('topic_id').references(() => wikiTopics.id, { onDelete: 'cascade' }),
    setBy: text('set_by').$type<'person' | 'ai'>().notNull().default('person'),
    askedFor: text('asked_for'),
    // The AI chose the topic, and it only half fits.
    weakFit: boolean('weak_fit').notNull().default(false),
    // Its place among the picked first pages of the topic; null = not picked.
    firstRank: integer('first_rank'),
  },
  (t) => [primaryKey({ columns: [t.mapId, t.docPath] })],
);

// A suggestion for a product's list. scope_id = the product (pages of all
// its maps, `path` is core productPageKey) or one of its maps.
export const wikiProductTopicSuggestions = pgTable('wiki_product_topic_suggestions', {
  scopeId: uuid('scope_id').primaryKey(),
  productId: uuid('product_id').notNull().references(() => products.id, { onDelete: 'cascade' }),
  id: uuid('id').notNull().defaultRandom(),
  topics: jsonb('topics').notNull(),
  pages: jsonb('pages').notNull(),
  // One map's "Start here" proposal (scope_id = the map), as on wikiTopicSuggestions.
  startHere: jsonb('start_here').notNull().default([]),
  // Why, in one line; null when a person asked for it.
  reason: text('reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── Pages that cover the same subject (services/wikiOverlaps.ts) ──
// The last overlap check of a product.
export const wikiOverlapChecks = pgTable('wiki_overlap_checks', {
  productId: uuid('product_id').primaryKey().references(() => products.id, { onDelete: 'cascade' }),
  status: text('status').$type<'running' | 'done' | 'failed'>().notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  error: text('error'),
  // Ids of the maps whose AI policy is 'none'.
  leftOut: jsonb('left_out').$type<string[]>().notNull().default([]),
  localOnly: boolean('local_only').notNull().default(false),
  notAsked: integer('not_asked').notNull().default(0),
});

// One group of pages. decision null = it waits for a person; 'keep' = no
// overlap (`sketches` tells later whether a page changed); 'main' / 'merge' =
// being saved (`settled` false) or done.
export const wikiOverlapGroups = pgTable(
  'wiki_overlap_groups',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    productId: uuid('product_id').notNull().references(() => products.id, { onDelete: 'cascade' }),
    pages: jsonb('pages').$type<WikiPageRef[]>().notNull(),
    about: text('about').notNull().default(''),
    // Every page the AI read when it wrote `about`: who can't open one of them does not get that line.
    aboutFrom: jsonb('about_from').$type<WikiPageRef[]>().notNull().default([]),
    problem: text('problem'),
    decision: text('decision').$type<WikiOverlapDecision>(),
    decidedBy: uuid('decided_by').references(() => users.id, { onDelete: 'set null' }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    // The decision came from a person's browser: its saves go live as theirs do.
    webSession: boolean('web_session').notNull().default(false),
    main: jsonb('main').$type<WikiPageRef>(),
    changes: jsonb('changes').$type<StoredOverlapChange[]>().notNull().default([]),
    sketches: jsonb('sketches').$type<Record<string, number[]>>().notNull().default({}),
    settled: boolean('settled').notNull().default(false),
    // One worker at a time saves its pages; a crashed one's claim runs out.
    busyUntil: timestamp('busy_until', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('wiki_overlap_groups_product_idx').on(t.productId)],
);

/** A page's new text as the person approved it, and how far it is. */
export interface StoredOverlapChange extends WikiOverlapChange {
  baseSha: string;
  text: string;
  /** The main page went live, but its approved text was not read back yet. */
  unconfirmed?: boolean;
}

// The page that explains a page's subject in full.
export const wikiMainPages = pgTable(
  'wiki_main_pages',
  {
    mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
    docPath: text('doc_path').notNull(),
    mainMapId: uuid('main_map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
    mainPath: text('main_path').notNull(),
    // The decision, and the id the link in the page's text carries.
    groupId: uuid('group_id').notNull().references(() => wikiOverlapGroups.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.mapId, t.docPath] })],
);

// The AI's suggestion that waits for a person — one per map, gone once
// approved or dropped. topics: string[]; pages: { path, topic }[].
export const wikiTopicSuggestions = pgTable('wiki_topic_suggestions', {
  mapId: uuid('map_id').primaryKey().references(() => maps.id, { onDelete: 'cascade' }),
  id: uuid('id').notNull().defaultRandom(),
  topics: jsonb('topics').notNull(),
  pages: jsonb('pages').notNull(),
  // The proposed "Start here" pages: [{ path, reason }].
  startHere: jsonb('start_here').notNull().default([]),
  // Why, in one line; null when a person asked for it.
  reason: text('reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// The structure check of a map's pages (services/wikiTopicSort.ts), per topic
// list it used (list_id = the map's own or its product's): the last question
// the AI answered, and the pages of suggestions a person dropped, as they
// were then (core WikiDroppedPage[]).
export const wikiStructureChecks = pgTable(
  'wiki_structure_checks',
  {
    mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
    listId: uuid('list_id').notNull(),
    askedFor: text('asked_for'),
    dropped: jsonb('dropped').notNull().default([]),
  },
  (t) => [primaryKey({ columns: [t.mapId, t.listId] })],
);

// ── Setup suggestions (#723) ──────────────────────────────────────
// One row per (person, map, suggestion key): what the last sweep found
// (`suggestion`, `holds`), when it was first shown, and the person's
// Not now (until) / Never. A row whose trigger stopped holding stays, so
// a Never is kept and a Not now is re-shown only if the trigger holds again.
export const setupSuggestions = pgTable(
  'setup_suggestions',
  {
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
    suggestionKey: text('suggestion_key').notNull(),
    suggestion: jsonb('suggestion').notNull(),
    holds: boolean('holds').notNull().default(true),
    detectedAt: timestamp('detected_at', { withTimezone: true }).notNull().defaultNow(),
    shownAt: timestamp('shown_at', { withTimezone: true }),
    notNowUntil: timestamp('not_now_until', { withTimezone: true }),
    never: boolean('never').notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.userId, t.mapId, t.suggestionKey] })],
);

// The last completion_forecast / remaining_work read of a map (#723): a
// forecast somebody reads is one the estimates should feed.
export const forecastReads = pgTable('forecast_reads', {
  mapId: uuid('map_id').primaryKey().references(() => maps.id, { onDelete: 'cascade' }),
  readAt: timestamp('read_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── Showcase: a map's guided read-through (core showcase.ts) ────
// At most one per map. Chapters in reading order, dives per chapter
// (published / a reader's private / suggested / rejected), and reader
// suggestions the map's admins decide (services/showcase.ts).
export const showcases = pgTable('showcases', {
  id: uuid('id').primaryKey().defaultRandom(),
  mapId: uuid('map_id').notNull().unique().references(() => maps.id, { onDelete: 'cascade' }),
  status: text('status').notNull().default('draft'),
  audiences: jsonb('audiences').notNull().default([]),
  sourceCommit: text('source_commit'),
  openQuestions: jsonb('open_questions').notNull().default([]),
  // Showcase 13: the quick version (core showcaseQuick.ts) — the fleet's draft replaces it.
  quick: boolean('quick').notNull().default(false),
  freshnessCheckedAt: timestamp('freshness_checked_at', { withTimezone: true }),
  freshnessMerge: text('freshness_merge'),
  publishedBy: uuid('published_by').references(() => users.id, { onDelete: 'set null' }),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const showcaseChapters = pgTable(
  'showcase_chapters',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    showcaseId: uuid('showcase_id').notNull().references(() => showcases.id, { onDelete: 'cascade' }),
    position: integer('position').notNull().default(0),
    title: text('title').notNull(),
    readingMinutes: real('reading_minutes').notNull().default(0),
    body: text('body').notNull().default(''),
    example: text('example'),
    sources: jsonb('sources').notNull().default([]),
    status: text('status').notNull().default('draft'),
    sourceCommit: text('source_commit'),
    stale: jsonb('stale'),
    diveTopics: jsonb('dive_topics').notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('showcase_chapters_showcase_idx').on(t.showcaseId, t.position)],
);

export const showcaseDives = pgTable(
  'showcase_dives',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    chapterId: uuid('chapter_id').notNull().references(() => showcaseChapters.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    sources: jsonb('sources').notNull().default([]),
    state: text('state').notNull().default('private'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    opens: integer('opens').notNull().default(0),
    sourceCommit: text('source_commit'),
    stale: jsonb('stale'),
    // A reader's copy of another reader's dive on the same topic (Showcase 7/12).
    reusedFrom: uuid('reused_from').references((): AnyPgColumn => showcaseDives.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('showcase_dives_chapter_idx').on(t.chapterId)],
);

export const showcaseSuggestions = pgTable(
  'showcase_suggestions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    showcaseId: uuid('showcase_id').notNull().references(() => showcases.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    chapterId: uuid('chapter_id').references(() => showcaseChapters.id, { onDelete: 'cascade' }),
    paragraph: integer('paragraph'),
    diveId: uuid('dive_id').references(() => showcaseDives.id, { onDelete: 'cascade' }),
    text: text('text'),
    suggestedBy: uuid('suggested_by').references(() => users.id, { onDelete: 'set null' }),
    status: text('status').notNull().default('pending'),
    decidedBy: uuid('decided_by').references(() => users.id, { onDelete: 'set null' }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('showcase_suggestions_showcase_idx').on(t.showcaseId, t.status)],
);

// "This is wrong" → a change to the product (Showcase 8/12): the ticket a
// reader filed against a chapter paragraph or a dive. The paragraph shows
// "Change requested" until the ticket is done; then done_at is set and the
// section flagged for a rewrite. Wiki 4/5: or against a paragraph of a wiki
// page — map_id + doc_path + quote, no showcase (a map without one has a wiki).
export const showcaseChangeRequests = pgTable(
  'showcase_change_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    showcaseId: uuid('showcase_id').references(() => showcases.id, { onDelete: 'cascade' }),
    chapterId: uuid('chapter_id').references(() => showcaseChapters.id, { onDelete: 'cascade' }),
    paragraph: integer('paragraph'),
    diveId: uuid('dive_id').references(() => showcaseDives.id, { onDelete: 'cascade' }),
    mapId: uuid('map_id').references(() => maps.id, { onDelete: 'cascade' }),
    docPath: text('doc_path'),
    quote: text('quote'),
    nodeId: uuid('node_id').notNull().references(() => nodes.id, { onDelete: 'cascade' }),
    requestedBy: uuid('requested_by').references(() => users.id, { onDelete: 'set null' }),
    doneAt: timestamp('done_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('showcase_change_requests_showcase_idx').on(t.showcaseId), index('showcase_change_requests_map_idx').on(t.mapId)],
);

// Proposals (Contributions 1/5; core proposals.ts): a proposal is a node in
// the approval gate's `proposed` state with the proposer as reporter. What
// the node does not carry sits here, one row per proposal node. Comments are
// the node's plain comments.
export const nodeProposals = pgTable(
  'node_proposals',
  {
    nodeId: uuid('node_id').primaryKey().references(() => nodes.id, { onDelete: 'cascade' }),
    mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(), // 'change' | 'addition'
    anchor: jsonb('anchor'), // { docPath, quote } for a change; null for an addition
    declineReason: text('decline_reason'),
    mergedInto: uuid('merged_into').references((): AnyPgColumn => nodes.id, { onDelete: 'set null' }),
    // The decider's optional note on a merge: what became of the part the target does not cover.
    mergeNote: text('merge_note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    // Contributions 5/5: the proposer heard about the decision (claimed once).
    decisionNotifiedAt: timestamp('decision_notified_at', { withTimezone: true }),
    // Contributions 5/5: seen done — the ship message went out and the docs update ran (claimed once).
    shippedAt: timestamp('shipped_at', { withTimezone: true }),
    // The wiki change that credits the proposer, when the docs update made one.
    shipDocChangeId: uuid('ship_doc_change_id').references((): AnyPgColumn => docChanges.id, { onDelete: 'set null' }),
    // Abuse controls: an editor marked it spam — declined without a reason, hidden from everyone but editors.
    spamAt: timestamp('spam_at', { withTimezone: true }),
    // The server's duplicate check at filing: the open ticket or proposal it looks like (a flag, nothing merged).
    duplicateOf: uuid('duplicate_of').references((): AnyPgColumn => nodes.id, { onDelete: 'set null' }),
  },
  (t) => [index('node_proposals_map_idx').on(t.mapId)],
);

// One +1 per user and proposal.
export const proposalSupporters = pgTable(
  'proposal_supporters',
  {
    nodeId: uuid('node_id').notNull().references(() => nodes.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.nodeId, t.userId] })],
);

/** What an answer does to its page (services/wikiAnswers.ts). `reason` null while `saved` = live. */
export interface StoredAnswerChange extends Pick<WikiAnswerChange, 'id' | 'state' | 'lines' | 'reason'> {
  /** In this state since: a draft or a save a restart cut off shows by it. */
  at: string;
  unclear: boolean;
  /** The page it was drafted from; null without a draft. */
  base: { path: string; sha: string } | null;
  text: string | null;
  already: string | null;
  elsewhere: string[];
  pr: { number: number; url: string } | null;
  /** Why the last draft was refused: drafting it again tells the AI. */
  refused?: WikiAnswerRefusal | null;
}

// Open questions on wiki pages (services/wikiQuestions.ts): one row per list
// item under "To confirm". For people only — apart from `asks`, so they never
// block a ticket or reach the fleet. A row whose question left its page is
// closed, not deleted: put back, it is the same question.
export const wikiQuestions = pgTable(
  'wiki_questions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    mapId: uuid('map_id').notNull().references(() => maps.id, { onDelete: 'cascade' }),
    docPath: text('doc_path').notNull(),
    section: text('section').notNull(),
    question: text('question').notNull(),
    position: integer('position').notNull().default(0),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }), // null = anyone who can edit the map
    why: text('why'), // why MindBlown suggested this person; null once somebody chose
    askedAt: timestamp('asked_at', { withTimezone: true }), // null = waits for a free place
    notifiedAt: timestamp('notified_at', { withTimezone: true }), // their digest had it
    returnedAt: timestamp('returned_at', { withTimezone: true }), // somebody asked could not answer; null once an editor chose again
    declines: jsonb('declines').$type<WikiQuestionDecline[]>().notNull().default([]),
    answer: text('answer'),
    answeredBy: uuid('answered_by').references(() => users.id, { onDelete: 'set null' }),
    answeredByName: text('answered_by_name'),
    answeredAt: timestamp('answered_at', { withTimezone: true }),
    answeredQuestion: text('answered_question'), // the wording the answer was given to
    answerChange: jsonb('answer_change').$type<StoredAnswerChange>(),
    earlierAnswers: jsonb('earlier_answers').$type<EarlierWikiAnswer[]>().notNull().default([]), // given to another wording, or unclear and asked again
    closedAt: timestamp('closed_at', { withTimezone: true }), // gone from the page
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('wiki_questions_map_idx').on(t.mapId), index('wiki_questions_user_idx').on(t.userId)],
);
