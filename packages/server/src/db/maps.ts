import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { withMapLeave } from './leave.js';
import { buildBaseline, capBaselines } from '../lib/mapSchedule.js';
import { db } from './connection.js';
import { maps, mapPermissions, nodes, nodeColumns } from './schema.js';
import { dbMapToCore, dbNodeToCore } from './helpers.js';
import { notDeleted } from './nodes.js';
import { recordMapFieldChanges } from './events.js';
import { FLEET_RETIRED, FleetUserForbiddenError, isFleetUser } from './fleets.js';
import { moveMapTopics } from './wikiTopics.js';
import type { MindMap, Node as CoreNode, StatusDef, PhaseDef, CustomFieldDef, LayoutMode, EffortUnit, Baseline, ProfilePolicy, AiPolicy, TrustPolicy, LintAutoFix, MergeRiskPolicy } from '@mindblown/core';
import { capOnFleetConnect, clampFleetShare, clampFocusFactor, isAiPolicy, sanitizeLintAutoFix } from '@mindblown/core';
import { withForeignSchedule } from '../lib/foreignSchedule.js';

// ── Create ─────────────────────────────────────────────────────────

export interface CreateMapInput {
  name: string;
  description?: string;
  workspaceId: string;
  createdBy: string;
  effortUnit?: EffortUnit;
  /** Per-map AI policy (#375), chosen at creation. Invalid → 'any'. */
  aiPolicy?: AiPolicy;
}

export async function createMap(input: CreateMapInput): Promise<{ map: MindMap; rootNode: CoreNode }> {
  // A fleet key reaches only its connected maps (#481); a map it created
  // would make it admin of something outside that. Here, so REST, MCP and
  // the in-app chat all hit it.
  if (await isFleetUser(input.createdBy)) throw new FleetUserForbiddenError('maps');
  const now = new Date();

  // Create the map first (without rootNodeId)
  const [mapRow] = await db.insert(maps).values({
    name: input.name,
    description: input.description ?? null,
    workspaceId: input.workspaceId,
    createdBy: input.createdBy,
    effortUnit: input.effortUnit ?? 'days',
    aiPolicy: isAiPolicy(input.aiPolicy) ? input.aiPolicy : 'any',
    createdAt: now,
    updatedAt: now,
  }).returning();

  // Create the root node
  const [rootRow] = await db.insert(nodes).values({
    mapId: mapRow.id,
    parentId: null,
    childrenOrder: [],
    text: input.name,
    collapsed: false,
    assigneeIds: [],
    tags: [],
    customFields: {},
    dependencies: [],
    externalLinks: [],
    attachments: [],
    createdAt: now,
    updatedAt: now,
    createdBy: input.createdBy,
  }).returning(nodeColumns);

  // Update map with rootNodeId
  const [updatedMap] = await db.update(maps)
    .set({ rootNodeId: rootRow.id })
    .where(eq(maps.id, mapRow.id))
    .returning();

  return {
    map: dbMapToCore(updatedMap as unknown as Record<string, unknown>),
    rootNode: dbNodeToCore(rootRow as unknown as Record<string, unknown>),
  };
}

// ── Get (settings only) ────────────────────────────────────────────

/** The map's status workflow without loading its nodes; null = no such map. */
export async function getStatusWorkflow(mapId: string): Promise<StatusDef[] | null> {
  const [row] = await db.select({ statusWorkflow: maps.statusWorkflow }).from(maps).where(eq(maps.id, mapId));
  if (!row) return null;
  return (row.statusWorkflow as StatusDef[]) ?? [];
}

/** The map as `getMap` has it, without loading its nodes; null = no such map. */
export async function getMapSettings(mapId: string): Promise<MindMap | null> {
  const [row] = await db.select().from(maps).where(eq(maps.id, mapId));
  return row ? dbMapToCore(row as unknown as Record<string, unknown>) : null;
}

// ── Get (with all nodes) ───────────────────────────────────────────

/**
 * The map bound to `owner/repo` through a GitHub App installation, oldest
 * first if several are (case-insensitive, like GitHub). null = none.
 */
export async function findAppBoundMapIdForRepo(owner: string, repo: string): Promise<string | null> {
  const [row] = await db
    .select({ id: maps.id })
    .from(maps)
    .where(
      and(
        sql`lower(${maps.githubRepoOwner}) = ${owner.toLowerCase()}`,
        sql`lower(${maps.githubRepoName}) = ${repo.toLowerCase()}`,
        sql`${maps.githubInstallationId} is not null`,
      ),
    )
    .orderBy(maps.createdAt)
    .limit(1);
  return row?.id ?? null;
}

export async function getMap(mapId: string): Promise<{ map: MindMap; nodes: CoreNode[] } | null> {
  const [mapRow] = await db.select().from(maps).where(eq(maps.id, mapId));
  if (!mapRow) return null;

  const nodeRows = await db
    .select(nodeColumns)
    .from(nodes)
    .where(and(eq(nodes.mapId, mapId), notDeleted));

  return {
    map: dbMapToCore(mapRow as unknown as Record<string, unknown>),
    nodes: nodeRows.map((r) => dbNodeToCore(r as unknown as Record<string, unknown>)),
  };
}

/**
 * The map with every node, the trash included (My page 2/7: a dropped idea
 * is one that went to the trash). Callers must not treat the result as the
 * live map — `deletedAt` is set on the trashed rows.
 */
export async function getMapIncludingTrash(mapId: string): Promise<{ map: MindMap; nodes: CoreNode[] } | null> {
  const [mapRow] = await db.select().from(maps).where(eq(maps.id, mapId));
  if (!mapRow) return null;
  const nodeRows = await db.select(nodeColumns).from(nodes).where(eq(nodes.mapId, mapId));
  return {
    map: dbMapToCore(mapRow as unknown as Record<string, unknown>),
    nodes: nodeRows.map((r) => dbNodeToCore(r as unknown as Record<string, unknown>)),
  };
}

// ── List ───────────────────────────────────────────────────────────

export async function listMaps(): Promise<MindMap[]> {
  const rows = await db.select().from(maps).orderBy(maps.createdAt);
  return rows.map((r) => dbMapToCore(r as unknown as Record<string, unknown>));
}

/** Ids of the live (not archived) maps bound to this GitHub repo; case-insensitive. */
export async function listMapIdsBoundToRepo(owner: string, repo: string): Promise<string[]> {
  const rows = await db
    .select({ id: maps.id })
    .from(maps)
    .where(and(
      sql`lower(${maps.githubRepoOwner}) = ${owner.toLowerCase()}`,
      sql`lower(${maps.githubRepoName}) = ${repo.toLowerCase()}`,
      sql`${maps.archivedAt} is null`,
    ));
  return rows.map((r) => r.id);
}

/**
 * Lists maps a user can see: ones they created plus ones explicitly shared
 * via mapPermissions. The detail/update/delete routes already enforce ACL
 * per request — this just keeps unshared maps off the home screen.
 */
export async function listMapsForUser(userId: string): Promise<MindMap[]> {
  const sharedMapIds = db
    .select({ mapId: mapPermissions.mapId })
    .from(mapPermissions)
    .where(eq(mapPermissions.userId, userId));

  const rows = await db
    .select()
    .from(maps)
    .where(or(eq(maps.createdBy, userId), inArray(maps.id, sharedMapIds)))
    .orderBy(maps.createdAt);
  return rows.map((r) => dbMapToCore(r as unknown as Record<string, unknown>));
}

// ── Update ─────────────────────────────────────────────────────────

export interface UpdateMapInput {
  name?: string;
  description?: string | null;
  effortUnit?: EffortUnit;
  statusWorkflow?: StatusDef[];
  customFieldDefs?: CustomFieldDef[];
  defaultLayout?: LayoutMode;
  healthThreshold?: number;
  /**
   * Project phase definitions — full replacement array (statusWorkflow
   * idiom). Reorder = new `position` values; rename = same `id`, new
   * `name` (node phaseIds stay valid because ids are stable).
   */
  phases?: PhaseDef[];
  baselines?: Baseline[];
  wipLimit?: number | null;
  projectStartDate?: string | null;
  hoursPerDay?: number;
  workerCount?: number;
  /** #664 — who does the map's work, one user id per worker track. Validated by the route / tool. */
  workers?: string[];
  focusFactor?: number;
  /** Pull-queue claim cap (int ≥ 0; 0 = hold). */
  maxActiveClaims?: number;
  /** Pull-queue AND-filter: `version:<id>` / `type:bug`. Empty = open. */
  dispatchGate?: string[];
  /** Pull-queue ranking keys (bugs|priority|size|age, plus at most one
   *  parametric `mix:bugs=<0-100>` weave entry). Empty = default. The
   *  weave PHASE (maps.dispatch_mix_acc) is deliberately NOT updatable
   *  here — services/orchestration owns it, inside the grant tx. */
  dispatchPolicy?: string[];
  /** Profile routing table (#262); null clears = profile-blind queue. */
  profilePolicy?: ProfilePolicy | null;
  /**
   * Connect to a fleet (#477), null disconnects. Who may do it (admin on the
   * map, owner of the fleet) is checked by the callers through
   * services/fleets `authorizeMapFleetChange` — not here.
   */
  fleetId?: string | null;
  /** Weight inside the fleet (#478); clamped to 0.1–100. */
  fleetShare?: number;
  /**
   * Put the map in a product (Products epic), null takes it out. Who may do
   * it is checked by the callers through services/products
   * `authorizeMapProductChange` — not here.
   */
  productId?: string | null;
  githubInstallationId?: string | null;
  githubRepoOwner?: string | null;
  githubRepoName?: string | null;
  autoImportNewIssues?: boolean;
  githubInboxNodeId?: string | null;
  triageEnabled?: boolean;
  triageLabelWriteback?: boolean;
  /** Per-map AI policy (#375). Invalid values are ignored, not stored. */
  aiPolicy?: AiPolicy;
  /** Draft estimates for committed work (#318). */
  aiEstimateDrafts?: boolean;
  /** Draft briefs for briefless ready tickets. */
  aiBriefDrafts?: boolean;
  /** Weekly doc-drift sweep (opt-in). */
  docDriftSweep?: boolean;
  /** Fill the docs with the first showcase draft (Showcase 16). */
  docsFill?: boolean;
  /** Wiki edits wait for approval. Admin only, checked by the callers (services/mapRepoBinding `authorizeWikiSettingsChange`). */
  wikiEditsNeedApproval?: boolean;
  /** The AI sorts new wiki pages into the map's topics. Admin only, checked in the same place. */
  aiSortWikiPages?: boolean;
  askWikiQuestions?: boolean;
  /** The pull holds tickets on the same files as work in flight (core sameFilesHolds). */
  holdSameFiles?: boolean;
  /** Daily self-check auto-fixes per rule (core LintAutoFix) — full replacement. */
  lintAutoFix?: LintAutoFix;
  /**
   * The fleet's repo token may change CI workflows. Admin only, checked by
   * the callers (services/mapRepoBinding `authorizeFleetCiChange`). A
   * change of the repo binding clears it unless the same call sets it.
   */
  fleetCanEditCi?: boolean;
  /** #110 — date-holidays code; null clears. Validated by the route / tool. */
  holidayJurisdiction?: string | null;
  /** #110 — full replacement of the map's own days off. */
  holidayOverrides?: { add: string[]; remove: string[] };
  /** Deploy probe URL, 'none', or null. Validated by the route (core normalizeDeployProbe). */
  deployProbe?: string | null;
  /**
   * Archive switch. `true` stamps `archivedAt` now (idempotent — an
   * already-archived map keeps its original stamp), `false` clears it.
   * An archived map is read-only for every unattended path: no forge
   * ingest, no triage, no dispatch, no housekeeping, no snapshots — see
   * isMapArchived(). Humans can still open, edit and unarchive it.
   */
  archived?: boolean;
  /**
   * Setup checklist switch (guided onboarding), same shape as `archived`:
   * `true` stamps `setupCompletedAt` (kept if already set), `false` clears
   * it so the checklist shows again.
   */
  setupCompleted?: boolean;
  /**
   * Trust policy (#491); null = back to the defaults. Admin-only, so
   * updateMap ignores it: the callers gate it and write it through
   * services/trustPolicy.ts.
   */
  trustPolicy?: TrustPolicy | null;
  /**
   * Merge risk levels (#740); null = back to the defaults. Admin and a
   * person only: callers gate and normalize it first
   * (services/mergeRisk `authorizeMergeRiskChange`).
   */
  mergeRisk?: MergeRiskPolicy | null;
}

// The archive check lives in ./archived.ts (kept out of this module's
// import graph on purpose). Re-exported so callers keep the
// `mapDb.isMapArchived(id)` spelling.
export { isMapArchived } from './archived.js';

/**
 * Update map settings. `userId` attributes the change_events rows written
 * for audited fields (dispatch knobs etc., see AUDITED_MAP_FIELDS); null
 * for system writes. The before-row is read first so the diff is against
 * what was persisted, not against what the caller assumed.
 */
function repoBindingChanges(before: MindMap, input: UpdateMapInput): boolean {
  const fields = ['githubInstallationId', 'githubRepoOwner', 'githubRepoName'] as const;
  return fields.some((f) => input[f] !== undefined && (input[f] ?? null) !== (before[f] ?? null));
}

export async function updateMap(
  mapId: string,
  input: UpdateMapInput,
  userId: string | null = null,
): Promise<MindMap | null> {
  const [beforeRow] = await db.select().from(maps).where(eq(maps.id, mapId));
  if (!beforeRow) return null;
  const before = dbMapToCore(beforeRow as unknown as Record<string, unknown>);

  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (input.name !== undefined) updates.name = input.name;
  if (input.description !== undefined) updates.description = input.description;
  if (input.effortUnit !== undefined) updates.effortUnit = input.effortUnit;
  if (input.statusWorkflow !== undefined) updates.statusWorkflow = input.statusWorkflow;
  if (input.customFieldDefs !== undefined) updates.customFieldDefs = input.customFieldDefs;
  if (input.defaultLayout !== undefined) updates.defaultLayout = input.defaultLayout;
  if (input.healthThreshold !== undefined) updates.healthThreshold = input.healthThreshold;
  if (input.phases !== undefined) updates.phases = input.phases;
  if (input.baselines !== undefined) updates.baselines = input.baselines;
  if (input.wipLimit !== undefined) updates.wipLimit = input.wipLimit;
  if (input.projectStartDate !== undefined) updates.projectStartDate = input.projectStartDate;
  if (input.hoursPerDay !== undefined) updates.hoursPerDay = input.hoursPerDay;
  if (input.workerCount !== undefined) updates.workerCount = input.workerCount;
  if (input.workers !== undefined) updates.workers = input.workers;
  if (input.focusFactor !== undefined) updates.focusFactor = clampFocusFactor(input.focusFactor);
  if (input.maxActiveClaims !== undefined) updates.maxActiveClaims = Math.max(0, Math.floor(input.maxActiveClaims));
  if (input.dispatchGate !== undefined) updates.dispatchGate = input.dispatchGate;
  if (input.dispatchPolicy !== undefined) updates.dispatchPolicy = input.dispatchPolicy;
  if (input.profilePolicy !== undefined) updates.profilePolicy = input.profilePolicy;
  if (input.fleetId !== undefined) updates.fleetId = input.fleetId;
  const connectCap = capOnFleetConnect(before, input);
  if (connectCap !== undefined) updates.maxActiveClaims = connectCap;
  if (input.fleetShare !== undefined) updates.fleetShare = clampFleetShare(input.fleetShare);
  if (input.productId !== undefined) updates.productId = input.productId;
  if (input.githubInstallationId !== undefined) updates.githubInstallationId = input.githubInstallationId;
  if (input.githubRepoOwner !== undefined) updates.githubRepoOwner = input.githubRepoOwner;
  if (input.githubRepoName !== undefined) updates.githubRepoName = input.githubRepoName;
  if (input.autoImportNewIssues !== undefined) updates.autoImportNewIssues = input.autoImportNewIssues;
  if (input.githubInboxNodeId !== undefined) updates.githubInboxNodeId = input.githubInboxNodeId;
  if (input.triageEnabled !== undefined) updates.triageEnabled = input.triageEnabled;
  if (input.triageLabelWriteback !== undefined) updates.triageLabelWriteback = input.triageLabelWriteback;
  if (input.aiPolicy !== undefined && isAiPolicy(input.aiPolicy)) updates.aiPolicy = input.aiPolicy;
  if (typeof input.aiEstimateDrafts === 'boolean') updates.aiEstimateDrafts = input.aiEstimateDrafts;
  if (typeof input.aiBriefDrafts === 'boolean') updates.aiBriefDrafts = input.aiBriefDrafts;
  if (typeof input.docDriftSweep === 'boolean') updates.docDriftSweep = input.docDriftSweep;
  if (typeof input.docsFill === 'boolean') updates.docsFill = input.docsFill;
  if (typeof input.wikiEditsNeedApproval === 'boolean') updates.wikiEditsNeedApproval = input.wikiEditsNeedApproval;
  if (typeof input.aiSortWikiPages === 'boolean') updates.aiSortWikiPages = input.aiSortWikiPages;
  if (typeof input.askWikiQuestions === 'boolean') updates.askWikiQuestions = input.askWikiQuestions;
  // Switched on, or another repo's pages: an admin looks at the questions first, then sends them off.
  if ((input.askWikiQuestions === true && !before.askWikiQuestions) || repoBindingChanges(before, input)) updates.wikiQuestionsSentAt = null;
  if (typeof input.holdSameFiles === 'boolean') updates.holdSameFiles = input.holdSameFiles;
  if (input.lintAutoFix !== undefined) updates.lintAutoFix = sanitizeLintAutoFix(input.lintAutoFix);
  // CI access was granted for one repo; another repo may hold secrets.
  if (typeof input.fleetCanEditCi === 'boolean') updates.fleetCanEditCi = input.fleetCanEditCi;
  else if (repoBindingChanges(before, input)) updates.fleetCanEditCi = false;
  if (input.mergeRisk !== undefined) updates.mergeRisk = input.mergeRisk;
  if (input.holidayJurisdiction !== undefined) updates.holidayJurisdiction = input.holidayJurisdiction;
  if (input.holidayOverrides !== undefined) updates.holidayOverrides = input.holidayOverrides;
  if (input.deployProbe !== undefined) updates.deployProbe = input.deployProbe;
  // Boolean only: a raw REST caller sending `archived: null` must not
  // unarchive by accident (the tool-kit schema already rejects it).
  if (typeof input.archived === 'boolean') {
    if (!input.archived) updates.archivedAt = null;
    else if (before.archivedAt == null) updates.archivedAt = new Date();
  }
  if (typeof input.setupCompleted === 'boolean') {
    if (!input.setupCompleted) updates.setupCompletedAt = null;
    else if (before.setupCompletedAt == null) updates.setupCompletedAt = new Date();
  }

  const [row] = await db.update(maps).set(updates).where(eq(maps.id, mapId)).returning();
  if (!row) return null;
  const updated = dbMapToCore(row as unknown as Record<string, unknown>);
  // Asks are keyed by fleet (#479); the map routes read the map's current
  // fleet. A map that moves takes its rows along — answer state and
  // pending worker notes included — or they would be stranded on the old
  // fleet. A disconnect leaves them where they are; nothing reads them
  // until the map joins a fleet again, and then they move.
  if (updated.fleetId && updated.fleetId !== before.fleetId) await moveMapAsks(mapId, updated.fleetId);
  // The fleet's service user (#481) has edit on exactly the maps its fleet
  // is connected to: connecting is the one step that gives a fleet access.
  if (updated.fleetId !== before.fleetId) await syncFleetGrant(mapId);
  // One topic list for a product's wiki: a map that joins brings its topics, one that leaves goes back to its own.
  if (updated.productId !== before.productId) await moveMapTopics(mapId, updated.productId ?? null);
  await recordMapFieldChanges(
    mapId,
    userId,
    before as unknown as Record<string, unknown>,
    updated as unknown as Record<string, unknown>,
  );
  return updated;
}

/**
 * Re-key a map's asks onto `fleetId`. A row the new fleet already holds for
 * this map wins over an older copy (same ask id, other fleet); the push
 * meta is a snapshot the next push rewrites, so only the new fleet's stays.
 */
async function moveMapAsks(mapId: string, fleetId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`
      DELETE FROM asks a USING asks b
      WHERE a.map_id = ${mapId} AND b.map_id = ${mapId} AND a.ask_id = b.ask_id
        AND a.fleet_id <> ${fleetId} AND b.fleet_id = ${fleetId}
    `);
    await tx.execute(sql`UPDATE asks SET fleet_id = ${fleetId} WHERE map_id = ${mapId} AND fleet_id <> ${fleetId}`);
    await tx.execute(sql`DELETE FROM asks_pushes WHERE map_id = ${mapId} AND fleet_id <> ${fleetId}`);
  });
}

/**
 * Make the fleet grants on this map match its fleet as it is now: no fleet
 * user but the current fleet's holds a grant here, and that one holds
 * `edit` — set, not merged, so a fleet user never holds more. Derived from
 * maps.fleet_id under a row lock rather than from the before/after of one
 * update, so two moves racing each other (A→B, A→C) still end with the
 * grant of whichever fleet the map is connected to.
 */
async function syncFleetGrant(mapId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const locked = await tx.execute(sql`SELECT fleet_id FROM maps WHERE id = ${mapId} FOR UPDATE`);
    const fleetId = (locked.rows[0] as { fleet_id: string | null } | undefined)?.fleet_id ?? null;
    await tx.execute(sql`
      DELETE FROM map_permissions p USING users u
      WHERE p.map_id = ${mapId} AND p.user_id = u.id AND u.kind IN ('fleet', ${FLEET_RETIRED})
        AND NOT EXISTS (SELECT 1 FROM fleets f WHERE f.id = ${fleetId} AND f.service_user_id = u.id)
    `);
    if (fleetId) {
      await tx.execute(sql`
        INSERT INTO map_permissions (map_id, user_id, permission)
        SELECT ${mapId}, f.service_user_id, 'edit' FROM fleets f
        WHERE f.id = ${fleetId} AND f.service_user_id IS NOT NULL
        ON CONFLICT (map_id, user_id) DO UPDATE SET permission = 'edit'
      `);
    }
  });
}

// ── Delete ─────────────────────────────────────────────────────────

export async function deleteMap(mapId: string): Promise<boolean> {
  // Nodes cascade-delete via FK
  const result = await db.delete(maps).where(eq(maps.id, mapId)).returning();
  return result.length > 0;
}

// ── Baseline ───────────────────────────────────────────────────────

/**
 * Freeze a baseline. Keeps the newest MAX_BASELINES; `dropped` names the
 * oldest ones that made room, so callers can say so.
 */
export async function createBaseline(mapId: string, name: string): Promise<{ map: MindMap; dropped: string[] } | null> {
  const data = await getMap(mapId);
  if (!data) return null;

  // The Gantt's dates, other maps' predecessors included (Products 6/7).
  const baseline = buildBaseline(await withForeignSchedule(await withMapLeave(data)), name);

  const { kept, dropped } = capBaselines([...(data.map.baselines ?? []), baseline]);

  const map = await updateMap(mapId, { baselines: kept });
  return map ? { map, dropped } : null;
}

/** Remove one baseline; null when the map or the baseline does not exist. */
export async function deleteBaseline(mapId: string, baselineId: string): Promise<MindMap | null> {
  const data = await getMap(mapId);
  if (!data) return null;
  const existing = data.map.baselines ?? [];
  if (!existing.some((b) => b.id === baselineId)) return null;
  return updateMap(mapId, { baselines: existing.filter((b) => b.id !== baselineId) });
}
