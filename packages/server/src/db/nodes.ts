import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { linksAnyExternalId } from './externalLinkFilter.js';
import { db } from './connection.js';
import { nodes, nodeColumns, type NodeRow, maps, versions, changeEvents, mediaOwners, reporterChecks } from './schema.js';
import { dbNodeToCore } from './helpers.js';
import { recordClaimTransition, recordFieldChanges } from './events.js';
import { defaultVersionForNewLeaf, hasCycle, resolveStatusDef, isForgeLink, isPrematureCloseLink, BLOCKED_TAG, MISFILED_TAG, WORKER_WAIT_NOTE } from '@mindblown/core';
import type { Node as CoreNode, BlockerInfo, Dependency, DependencyType, ExternalLink, LinkedPrState, NodeApproval, NodeReporter, Priority, CustomFieldValue, NodeMap, StatusDef } from '@mindblown/core';
import { invalidateMapContext } from '../sync/mapContext.js';
import { approvalForNewNode } from '../services/trustPolicy.js';
import { ParentValidationError } from '../lib/parentError.js';
import { loadForeignNodes } from './foreignDeps.js';

// Soft-delete filter shared by every read that returns user-visible nodes.
// Audit / pre-delete-snapshot paths in routes/nodes.ts deliberately bypass
// this and read the row regardless of deleted_at.
export const notDeleted = isNull(nodes.deletedAt);

/**
 * Node lives on a map that is not archived. Every cross-map node scan
 * that an unattended path uses to find its target (webhook branches,
 * catch-up, label sync, PR sync, parent rollup, trash GC) ANDs this in,
 * so an archived map's nodes are simply never found by a robot. A plain
 * SQL fragment, not a subquery builder: this module is imported by
 * route tests that stub `db`, and must load without touching it.
 */
export const onActiveMap = sql`${nodes.mapId} IN (SELECT ${maps.id} FROM ${maps} WHERE ${maps.archivedAt} IS NULL)`;

/**
 * A handle that can issue queries — either the global `db` or a transaction
 * handle (`tx`) from `db.transaction(async (tx) => ...)`. Both expose the
 * same drizzle query-builder surface (`select`, `insert`, `update`, ...);
 * `PgTransaction` extends `PgDatabase`, so a tx is structurally assignable
 * to this type modulo the `$client` field that only `db` carries (and which
 * we don't use here). Callers that want their `createNode`/`updateNode`
 * writes to roll back with an outer transaction pass the `tx` they got
 * from `db.transaction`; callers that don't care (the default) get
 * autocommit on the global `db`.
 *
 * We extract the tx type via `Parameters` to avoid a brittle dependency
 * on drizzle's private export paths.
 */
type DrizzleTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type DbHandle = typeof db | DrizzleTx;

/**
 * Thrown by updateNode when the caller passed an expectedRevision and the
 * row's current revision doesn't match — i.e. someone else wrote first.
 * Carries the current node so the route can return it to the client.
 */
export class RevisionConflictError extends Error {
  constructor(public current: CoreNode) {
    super(`Node ${current.id} was modified by someone else (revision ${current.revision})`);
    this.name = 'RevisionConflictError';
  }
}

/**
 * Thrown when a single updateNode call mixes `tags` (replace) with
 * `tagsAppend`/`tagsRemove` (merge). The two modes are mutually
 * exclusive so the caller can't silently lose tags they thought
 * they were keeping.
 */
export class TagsModeConflictError extends Error {
  constructor() {
    super('Cannot combine `tags` (replace) with `tagsAppend`/`tagsRemove` (merge) in the same update.');
    this.name = 'TagsModeConflictError';
  }
}

/**
 * Thrown when a create/update would give a node a requirementId that
 * another (non-deleted) node in the same map already carries. Requirement
 * IDs are stable business identifiers (e.g. 'MAN-01') — two nodes with
 * the same ID would make the requirements register ambiguous.
 */
export class RequirementIdConflictError extends Error {
  constructor(requirementId: string, existingNodeId?: string) {
    super(
      existingNodeId
        ? `Requirement ID "${requirementId}" is already used by node ${existingNodeId} in this map.`
        : `Requirement ID "${requirementId}" is already used by another node in this map.`,
    );
    this.name = 'RequirementIdConflictError';
  }
}

/**
 * True when a thrown pg error is a unique-violation (23505) on the
 * per-map requirement_id partial index. The app-level precheck catches
 * the sequential case with a friendlier message; this catches the
 * concurrent-create race the precheck can't see.
 */
function isRequirementIdUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; constraint?: string } | null;
  return e?.code === '23505' && e?.constraint === 'nodes_map_requirement_id_unique';
}

/**
 * Per-map uniqueness guard for requirementId. Application-level (no DB
 * constraint) — modeled on the dependency-duplicate guard below. Throws
 * RequirementIdConflictError when another non-deleted node in the map
 * already carries the ID.
 */
async function assertRequirementIdAvailable(
  handle: DbHandle,
  mapId: string,
  requirementId: string,
  excludeNodeId?: string,
): Promise<void> {
  const conditions = [
    eq(nodes.mapId, mapId),
    eq(nodes.requirementId, requirementId),
    notDeleted,
  ];
  if (excludeNodeId) conditions.push(ne(nodes.id, excludeNodeId));
  const [existing] = await handle
    .select({ id: nodes.id })
    .from(nodes)
    .where(and(...conditions))
    .limit(1);
  if (existing) throw new RequirementIdConflictError(requirementId, existing.id as string);
}

// ── Tag merge math (exported for unit tests) ──────────────────────
//
// Used by updateNode to resolve `tagsAppend` / `tagsRemove` into a
// concrete `tags` array given the node's current tag set. Pure function
// so we can test it without a DB connection.
//
//   - tagsRemove is applied first; tags not present are no-ops.
//   - tagsAppend is then unioned in, preserving the existing order and
//     appending new tags after — dedup'd against the post-remove set.
//   - When tagsAppend and tagsRemove both name the same tag, append
//     wins (the final array contains it). This matches the natural
//     "swap one tag for another" use case where the caller asks to
//     re-add the same value as one being removed.
export function mergeTags(
  current: string[],
  append: string[] | undefined,
  remove: string[] | undefined,
): string[] {
  const removeSet = new Set(remove ?? []);
  const kept = current.filter((t) => !removeSet.has(t));
  if (!append || append.length === 0) return kept;
  return [...kept, ...append.filter((t) => !kept.includes(t))];
}

// ── Done is 100 % ─────────────────────────────────────────────────
//
// A leaf in a done-category status is 100 % complete: views group by
// status, forecasts and rollups read % complete, so the two must agree.
// A write that moves a leaf into done without a percentComplete gets
// 100; one that names both a done status and less than 100 is refused
// (DoneProgressConflictError → 400) rather than guessed at. Parents
// compute their progress from their children and are left alone.

export class DoneProgressConflictError extends Error {
  constructor(status: string, percentComplete: number) {
    super(
      `Status "${status}" is done but percentComplete is ${percentComplete} — a done leaf is 100 % complete. ` +
        `Send percentComplete 100 (or leave it out), or pick a status that is not done.`,
    );
    this.name = 'DoneProgressConflictError';
  }
}

/**
 * Progress for a leaf written with a done status: 100 unless the write
 * names a number, and a number below 100 is refused.
 */
function doneLeafProgress(status: string, percentComplete: number | null | undefined): number {
  if (typeof percentComplete === 'number' && percentComplete < 100) {
    throw new DoneProgressConflictError(status, percentComplete);
  }
  return typeof percentComplete === 'number' ? percentComplete : 100;
}

/** A blocker the fleet worker wrote itself (core WORKER_WAIT_NOTE, same rule as holdsCapSlot). */
export function isWorkerNote(blockedReason: string | null | undefined): boolean {
  return WORKER_WAIT_NOTE.test((blockedReason ?? '').trim());
}

/**
 * A fleet worker's note sent to a node that has children and no claim — a
 * container (`releaseNewContainer`). On it the note would hold the whole
 * subtree; the write that raced the release (15.12.2026, loke-support#733)
 * brought it back. Refused (→ 409) so the worker sees it was not applied.
 * A blocker a person writes is not a worker note and goes through.
 */
export class WorkerNoteOnContainerError extends Error {
  constructor(nodeId: string) {
    super(
      `Node ${nodeId} has children and no claim: a fleet worker's blocker note is not stored on a container — ` +
        `it would hold every ticket below it. The write was not applied. The children are the work; ` +
        `flag the blocker on the child it concerns, or have a person set it on the container.`,
    );
    this.name = 'WorkerNoteOnContainerError';
  }
}

// ── Phase reference validation ────────────────────────────────────
//
// `nodes.phase_id` references a PhaseDef.id in `maps.phases` (jsonb,
// statusWorkflow idiom — no FK possible). Writes with an unknown id are
// rejected with PhaseIdValidationError → 400, so a typo'd/stale id
// can't silently orphan a node. null always passes (clears the phase).

export class PhaseIdValidationError extends Error {
  constructor(phaseId: string) {
    super(
      `Unknown phaseId "${phaseId}" — it does not reference a phase of this map. ` +
        `Add the phase to the map first (update_map phases / PUT /api/maps/:id).`,
    );
    this.name = 'PhaseIdValidationError';
  }
}

/**
 * Assert `phaseId` (when non-null) references a PhaseDef of the map.
 * Exported for unit tests (mergeTags pattern — testable with a stub
 * handle, no Postgres needed).
 */
export async function assertPhaseIdKnown(
  handle: DbHandle,
  mapId: string,
  phaseId: string | null | undefined,
): Promise<void> {
  if (phaseId == null) return;
  const [map] = await handle
    .select({ phases: maps.phases })
    .from(maps)
    .where(eq(maps.id, mapId));
  const defs = ((map?.phases as Array<{ id: string }>) ?? []);
  if (!defs.some((p) => p.id === phaseId)) {
    throw new PhaseIdValidationError(phaseId);
  }
}

export { ParentValidationError };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Assert `parentId` is a live node of `mapId` — every path that sets a
 * parent goes through here before it writes. nodes.parent_id has no
 * foreign key, so nothing else would stop an orphan: a missing, trashed
 * or other-map parent used to be saved as-is, outside any childrenOrder.
 * Returns the parent row so the caller needn't read it again.
 *
 * A plain read, no row lock — accepted: create, move and reorder mostly
 * run outside a transaction, so a FOR SHARE would hold nothing past this
 * statement. A parent deleted in the same instant can still end up with
 * a child the delete didn't see (a live node under a trashed parent); that
 * needs two people or agents acting on the same node within milliseconds.
 */
export async function assertParentInMap(
  handle: DbHandle,
  mapId: string,
  parentId: string,
): Promise<NodeRow> {
  const [parent] = UUID.test(parentId)
    ? await handle.select(nodeColumns).from(nodes).where(eq(nodes.id, parentId))
    : [];
  if (!parent) {
    throw new ParentValidationError('PARENT_NOT_FOUND', `Parent ${parentId} not found — no node has that id`);
  }
  if (parent.deletedAt != null) {
    throw new ParentValidationError(
      'PARENT_NOT_FOUND',
      `Parent ${parentId} not found — it is deleted (in the Trash); restore it or pick another parent`,
    );
  }
  if (parent.mapId !== mapId) {
    throw new ParentValidationError(
      'PARENT_IN_OTHER_MAP',
      `Parent ${parentId} is in another map (${parent.mapId}), not in map ${mapId} — use move_node_to_map to move a node between maps`,
      // The routes name that map only to a caller who can view it (parentErrorFor).
      { parentId, mapId: parent.mapId },
    );
  }
  return parent;
}

// ── Auto-status from progress ─────────────────────────────────────
//
// When percentComplete moves but status is left untouched, we promote
// the status through the workflow's todo / in_progress / done categories:
//
//   0  (or null) → first status with category="todo"
//   1..99        → first status with category="in_progress"
//   100          → first status with category="done"
//
// To avoid clobbering manual choices, we leave the status alone when:
//   - the current status' category is already the target category
//     (so custom workflows like "Coding → Review → QA" all under
//     in_progress don't collapse to a single bucket), OR
//   - the current status uses a custom category outside the trio
//     above (e.g. "blocked"), so blocked/at_risk/etc. survive.

const AUTO_CATEGORIES = new Set(['todo', 'in_progress', 'done']);

async function deriveAutoStatus(
  mapId: string,
  currentStatus: string | null,
  newProgress: number | null | undefined,
  handle: DbHandle = db,
): Promise<string | undefined> {
  const targetCategory: 'todo' | 'in_progress' | 'done' =
    newProgress == null || newProgress <= 0
      ? 'todo'
      : newProgress >= 100
        ? 'done'
        : 'in_progress';

  const [map] = await handle
    .select({ statusWorkflow: maps.statusWorkflow })
    .from(maps)
    .where(eq(maps.id, mapId));
  const workflow = ((map?.statusWorkflow as StatusDef[]) ?? []);
  if (workflow.length === 0) return undefined;

  if (currentStatus != null) {
    const currentDef = workflow.find(
      (s) => s.id === currentStatus || s.name.toLowerCase() === currentStatus.toLowerCase(),
    );
    if (currentDef && !AUTO_CATEGORIES.has(currentDef.category)) return undefined;
    if (currentDef && currentDef.category === targetCategory) return undefined;
  }

  const sorted = [...workflow].sort((a, b) => a.position - b.position);
  const target = sorted.find((s) => s.category === targetCategory);
  return target?.id;
}

// ── Create ─────────────────────────────────────────────────────────

export interface CreateNodeInput {
  mapId: string;
  parentId: string;
  text: string;
  createdBy: string;
  /**
   * Who asked for the node (#490). Set by the server from the
   * authenticated user or the forge issue author — never from a request
   * body. Omit = unknown (null).
   */
  reportedBy?: NodeReporter | null;
  position?: number; // index in parent's children_order; omit = append
  x?: number; // explicit canvas position; omit = auto-layout
  y?: number;
  effortEstimate?: number;
  /** 'ai' = the estimate is an AI draft (#318). */
  estimateSource?: 'ai' | null;
  /** 'ai' = the description is a brief drafted by AI. */
  descriptionSource?: 'ai' | null;
  /** How what was built differs from the idea, and why (My page 2/7). */
  ideaOutcomeNote?: string | null;
  /** 'ai' = the outcome note is an AI draft a person has not approved. */
  ideaOutcomeNoteSource?: 'ai' | null;
  percentComplete?: number;
  status?: string;
  priority?: Priority;
  startDate?: string;
  dueDate?: string;
  autoProgress?: 'off' | 'children';
  /** Parked branch (#655). */
  parked?: boolean;
  priorityRank?: number | null;
  completedAt?: string | null;
  /** The worker's own ETA (ISO 8601); null clears it. */
  expectedDoneAt?: string | null;
  /** Lead time (#654): a wait on someone outside the team, map effort unit. */
  leadTime?: number | null;
  /** When we asked (YYYY-MM-DD). */
  requestedAt?: string | null;
  /** Who we wait on. */
  waitingOn?: string | null;
  requirementId?: string | null;
  requirementPriority?: 'must' | 'should' | 'could' | null;
  requirementText?: string | null;
  phaseId?: string | null;
  verificationText?: string | null;
  verificationUrl?: string | null;
  verificationVideoUrl?: string | null;
  verificationVideoPosterUrl?: string | null;
  assigneeIds?: string[];
  /** Rich text (ProseMirror JSON) or a plain markdown string — same as UpdateNodeInput. */
  description?: unknown;
  tags?: string[];
  scopes?: string[];
  /** 'ai' = the scopes are an AI draft (same files, 23.12.2026). */
  scopesSource?: 'ai' | null;
  versionId?: string | null;
  cycleId?: string | null;
}

/** The version createNode gave a node by default — the answer says so ("added to V1"). */
export interface VersionDefault {
  id: string;
  name: string;
}

const versionDefaults = new WeakMap<CoreNode, VersionDefault>();

/** The active version createNode gave this node because it came without one, or null. */
export function versionDefaultOf(node: CoreNode): VersionDefault | null {
  return versionDefaults.get(node) ?? null;
}

/**
 * The version a new node gets when the caller named none (`versionId`
 * undefined — an explicit null keeps it unversioned): in a map whose gate
 * names versions, the active one (core defaultVersionForNewLeaf), unless
 * the node inherits a version from its parent chain already or is created
 * done. Every create path passes through createNode — create_node, the
 * intake, agents, forge import, bulk — so a ticket filed without a version
 * no longer lands outside the gate where the fleet never sees it.
 */
async function versionDefaultFor(handle: DbHandle, input: CreateNodeInput, done: boolean): Promise<VersionDefault | null> {
  if (input.versionId !== undefined || done) return null;
  const [mapRow] = await handle.select({ gate: maps.dispatchGate }).from(maps).where(eq(maps.id, input.mapId));
  const gate = (mapRow?.gate as string[] | null) ?? [];
  if (gate.length === 0) return null;
  const rows = await handle
    .select({ id: versions.id, name: versions.name, status: versions.status, sortOrder: versions.sortOrder })
    .from(versions)
    .where(eq(versions.mapId, input.mapId));
  const active = defaultVersionForNewLeaf(gate, rows);
  if (!active) return null;
  // Inherited from the parent chain: the node is in that version already.
  const seen = new Set<string>();
  for (let id: string | null = input.parentId; id && !seen.has(id); ) {
    seen.add(id);
    const [p] = await handle.select({ parentId: nodes.parentId, versionId: nodes.versionId }).from(nodes).where(eq(nodes.id, id));
    if (!p) break;
    if (p.versionId) return null;
    id = p.parentId;
  }
  return { id: active.id, name: active.name };
}

export async function createNode(
  input: CreateNodeInput,
  /**
   * Optional transaction handle. When provided, the insert + parent
   * children_order update participate in the caller's tx and roll back
   * with it. When omitted (the common case), writes go through the
   * global `db` handle and autocommit individually.
   */
  txHandle?: DbHandle,
  /**
   * Server-side only, never from a request body: the stamp to write
   * instead of the trust policy's. A proposal (Contributions 1/5) is
   * `proposed` whoever filed it; the node proposals are filed under is
   * `approved`, so it never holds its subtree.
   *
   * `creatorSession`: the session the creating request names (create_node
   * sessionId). A fleet worker adding a child under its own claim keeps it.
   */
  opts: { approval?: NodeApproval; creatorSession?: string | null } = {},
): Promise<CoreNode> {
  const handle: DbHandle = txHandle ?? db;
  const now = new Date();

  // Refuse before anything is written: a node under a parent that isn't a
  // live node of this map would be saved as an invisible orphan.
  if (input.parentId != null) {
    await assertParentInMap(handle, input.mapId, input.parentId);
  }

  if (input.requirementId != null) {
    await assertRequirementIdAvailable(handle, input.mapId, input.requirementId);
  }

  // phaseId must reference a PhaseDef of this map (null = no phase).
  if (input.phaseId != null) {
    await assertPhaseIdKnown(handle, input.mapId, input.phaseId);
  }

  let statusDef: StatusDef | undefined;
  if (input.status != null) {
    const [mapRow] = await handle
      .select({ statusWorkflow: maps.statusWorkflow })
      .from(maps)
      .where(eq(maps.id, input.mapId));
    statusDef = resolveStatusDef((mapRow?.statusWorkflow as StatusDef[]) ?? [], input.status);
  }

  // A new node is a leaf: created done means 100 % (see doneLeafProgress).
  let percentComplete = input.percentComplete ?? null;
  if (statusDef?.category === 'done') {
    percentComplete = doneLeafProgress(input.status as string, input.percentComplete);
  }

  // A node created already in flight (agents pass status / progress on
  // create_node) starts now — same rule as updateNode.
  let startedAt: Date | null = null;
  if (percentComplete != null && percentComplete > 0 && percentComplete < 100) {
    startedAt = now;
  } else if (statusDef?.category === 'in_progress') {
    startedAt = now;
  }

  // The approval stamp (#492), from the reporter against the map's trust
  // policy — every create path passes through here, so none can skip it.
  const approval = opts.approval ?? (await approvalForNewNode(input.mapId, input.reportedBy ?? null, now));
  const versionDefault = await versionDefaultFor(handle, input, statusDef?.category === 'done');

  // Create the node
  let row;
  try {
    [row] = await handle.insert(nodes).values({
      mapId: input.mapId,
      parentId: input.parentId,
      childrenOrder: [],
      text: input.text,
      collapsed: false,
      x: input.x ?? null,
      y: input.y ?? null,
      effortEstimate: input.effortEstimate ?? null,
      estimateSource: input.effortEstimate != null && input.estimateSource === 'ai' ? 'ai' : null,
      descriptionSource: input.description != null && input.descriptionSource === 'ai' ? 'ai' : null,
      ideaOutcomeNote: input.ideaOutcomeNote ?? null,
      ideaOutcomeNoteSource: input.ideaOutcomeNote != null && input.ideaOutcomeNoteSource === 'ai' ? 'ai' : null,
      percentComplete,
      status: input.status ?? null,
      priority: input.priority ?? null,
      startDate: input.startDate ?? null,
      dueDate: input.dueDate ?? null,
      autoProgress: input.autoProgress ?? 'off',
      parked: input.parked ?? false,
      priorityRank: input.priorityRank ?? null,
      completedAt: input.completedAt ? new Date(input.completedAt) : null,
      startedAt,
      expectedDoneAt: input.expectedDoneAt ? new Date(input.expectedDoneAt) : null,
      leadTime: input.leadTime ?? null,
      requestedAt: input.requestedAt ?? null,
      waitingOn: input.waitingOn ?? null,
      requirementId: input.requirementId ?? null,
      requirementPriority: input.requirementPriority ?? null,
      requirementText: input.requirementText ?? null,
      phaseId: input.phaseId ?? null,
      verificationText: input.verificationText ?? null,
      verificationUrl: input.verificationUrl ?? null,
      verificationVideoUrl: input.verificationVideoUrl ?? null,
      verificationVideoPosterUrl: input.verificationVideoPosterUrl ?? null,
      assigneeIds: input.assigneeIds ?? [],
      // Every field below used to be silently dropped on create (hardcoded
      // or absent) while updateNode accepted it — REST returned 201 and the
      // caller only found out on the round trip (#389, #346).
      description: input.description ?? null,
      tags: input.tags ?? [],
      scopes: input.scopes ?? [],
      scopesSource: (input.scopes ?? []).length > 0 && input.scopesSource === 'ai' ? 'ai' : null,
      versionId: input.versionId ?? versionDefault?.id ?? null,
      cycleId: input.cycleId ?? null,
      customFields: {},
      dependencies: [],
      externalLinks: [],
      attachments: [],
      createdAt: now,
      updatedAt: now,
      createdBy: input.createdBy,
      reportedBy: input.reportedBy ?? null,
      approval,
    }).returning(nodeColumns);
  } catch (err) {
    if (isRequirementIdUniqueViolation(err)) {
      throw new RequirementIdConflictError(input.requirementId as string);
    }
    throw err;
  }

  // Add to parent's children_order
  const [parent] = await handle
    .select(nodeColumns)
    .from(nodes)
    .where(and(eq(nodes.id, input.parentId), notDeleted));
  if (parent) {
    const order = (parent.childrenOrder as string[]) ?? [];
    const idx = input.position;
    if (idx != null && idx >= 0 && idx < order.length) {
      order.splice(idx, 0, row.id);
    } else {
      order.push(row.id);
    }
    await handle.update(nodes)
      .set({ childrenOrder: order, updatedAt: now })
      .where(eq(nodes.id, input.parentId));
  }

  const releasedParent = parent && releasesOnFirstChild(parent.claimedBySession, opts.creatorSession)
    ? await releaseNewContainer(handle, parent, row.id as string)
    : null;

  // Triage map-context cache invalidation (#92, #93). A new node may
  // be a depth-1 epic the next triage call should see. Cheap to call
  // unconditionally — the cache key is mapId, so a wasted invalidation
  // only forces one extra DB round-trip on the next triage.
  invalidateMapContext(input.mapId);

  const created = dbNodeToCore(row as unknown as Record<string, unknown>);
  if (versionDefault) versionDefaults.set(created, versionDefault);
  if (releasedParent) releasedParents.set(created, releasedParent);
  return created;
}

const releasedParents = new WeakMap<CoreNode, CoreNode>();

/** A fleet worker's claim session, e.g. "claudia:slot1:fleet-worker". */
const FLEET_WORKER_SESSION = /:fleet-worker$/;

/**
 * Does a new child release its parent's claim? Only a fleet worker's claim,
 * and only when someone else adds the child: a worker or a person's session
 * breaking down the ticket it holds (ai_breakdown, create_node under its own
 * claim) keeps it.
 */
function releasesOnFirstChild(claimedBySession: string | null, creatorSession: string | null | undefined): boolean {
  if (claimedBySession == null || !FLEET_WORKER_SESSION.test(claimedBySession)) return false;
  return creatorSession !== claimedBySession;
}

/**
 * The parent createNode released because this node was its first child
 * (`releaseNewContainer`), as it is now — the caller broadcasts it. Null
 * when the parent was not a claimed leaf.
 */
export function releasedParentOf(node: CoreNode): CoreNode | null {
  return releasedParents.get(node) ?? null;
}

/**
 * A fleet-claimed leaf that gains its first child from someone other than
 * the claimer (`releasesOnFirstChild`) becomes a container: its children
 * are the work. The claim goes (the worker sees it gone and stops,
 * as on a release) and a fleet worker's own blocker note goes with it — on
 * a container it would hold the whole subtree (03.12.2026: the fleet pulled
 * an epic filed a minute before its tickets; its stale blocker parked the
 * fleet for 1.5 h). A blocker a person wrote stays. Claim trail: released,
 * "became a container".
 */
async function releaseNewContainer(
  handle: DbHandle,
  parentRow: NodeRow,
  childId: string,
): Promise<CoreNode | null> {
  const [sibling] = await handle
    .select({ id: nodes.id })
    .from(nodes)
    .where(and(eq(nodes.parentId, parentRow.id), ne(nodes.id, childId), notDeleted))
    .limit(1);
  if (sibling) return null;
  const before = dbNodeToCore(parentRow as unknown as Record<string, unknown>);
  const patch: UpdateNodeInput = { claimedBySession: null, claimedAt: null };
  if (isWorkerNote(before.blockedReason)) {
    patch.blockedReason = null;
    if (before.tags.includes(BLOCKED_TAG)) patch.tags = before.tags.filter((t) => t !== BLOCKED_TAG);
  }
  const updated = await updateNode(before.id, patch, undefined, handle);
  if (!updated) return null;
  await recordFieldChanges(updated.mapId, updated.id, null, before, updated).catch(() => {});
  await recordClaimTransition(updated.mapId, updated.id, null, before, updated, { reason: 'container' }).catch(() => {});
  return updated;
}

// ── Get ────────────────────────────────────────────────────────────

export async function getNode(nodeId: string): Promise<CoreNode | null> {
  const [row] = await db
    .select(nodeColumns)
    .from(nodes)
    .where(and(eq(nodes.id, nodeId), notDeleted));
  if (!row) return null;
  return dbNodeToCore(row as unknown as Record<string, unknown>);
}

/**
 * Which map a node belongs to, deleted or not — the one fact the route
 * guard (#403) needs to refuse a node id under the wrong map's URL. A
 * single-column lookup rather than `getNode`, so the guard's extra query
 * per request stays cheap and never masks the handler's own lookup.
 */
export async function getNodeMapId(nodeId: string): Promise<string | null> {
  const [row] = await db
    .select({ mapId: nodes.mapId })
    .from(nodes)
    .where(eq(nodes.id, nodeId));
  return row?.mapId ?? null;
}

/**
 * The release a node belongs to by the rule used everywhere else
 * (`effectiveVersionId` in core): its own `versionId`, else the nearest
 * tagged ancestor. Walks live rows one parent at a time — a handful of
 * point reads, not a map load — so the delete route can stamp the
 * inherited version into the change-log snapshot (#333: the Overview
 * attributes scope change per release, and a deleted node has no chain
 * left to walk on the client).
 */
export async function resolveInheritedVersionId(nodeId: string): Promise<string | null> {
  const seen = new Set<string>();
  let cur = await getNode(nodeId);
  while (cur) {
    if (cur.versionId != null) return cur.versionId;
    if (!cur.parentId || seen.has(cur.parentId)) return null;
    seen.add(cur.parentId);
    cur = await getNode(cur.parentId);
  }
  return null;
}

// ── Update ─────────────────────────────────────────────────────────

/**
 * The estimate_source an update writes (#318), or undefined for "leave it".
 * An explicit value wins; otherwise writing an estimate makes it a person's
 * (null) — whoever sets the number owns it, so a draft never outlives an
 * edit.
 */
export function estimateSourceUpdate(input: Pick<UpdateNodeInput, 'effortEstimate' | 'estimateSource'>): 'ai' | null | undefined {
  if (input.estimateSource !== undefined) return input.estimateSource === 'ai' ? 'ai' : null;
  if (input.effortEstimate !== undefined) return null;
  return undefined;
}

/**
 * The description_source an update writes, or undefined for "leave it".
 * Same rule as the estimate: an explicit value wins; otherwise writing a
 * description makes it a person's (null), so an AI brief never outlives an edit.
 */
export function descriptionSourceUpdate(input: Pick<UpdateNodeInput, 'description' | 'descriptionSource'>): 'ai' | null | undefined {
  if (input.descriptionSource !== undefined) return input.descriptionSource === 'ai' ? 'ai' : null;
  if (input.description !== undefined) return null;
  return undefined;
}

/**
 * The scopes_source an update writes, or undefined for "leave it": an
 * explicit value wins; otherwise writing scopes makes them a person's (null),
 * so an AI draft never outlives an edit.
 */
export function scopesSourceUpdate(input: Pick<UpdateNodeInput, 'scopes' | 'scopesSource'>): 'ai' | null | undefined {
  if (input.scopesSource !== undefined) return input.scopesSource === 'ai' ? 'ai' : null;
  if (input.scopes !== undefined) return null;
  return undefined;
}

/**
 * The idea_outcome_note_source an update writes, or undefined for "leave it".
 * Same rule as the description: an explicit value wins; otherwise writing
 * the note makes it a person's (null).
 */
export function ideaOutcomeNoteSourceUpdate(
  input: Pick<UpdateNodeInput, 'ideaOutcomeNote' | 'ideaOutcomeNoteSource'>,
): 'ai' | null | undefined {
  if (input.ideaOutcomeNoteSource !== undefined) return input.ideaOutcomeNoteSource === 'ai' ? 'ai' : null;
  if (input.ideaOutcomeNote !== undefined) return null;
  return undefined;
}

export interface UpdateNodeInput {
  text?: string;
  description?: unknown;
  x?: number | null;
  y?: number | null;
  collapsed?: boolean;
  effortEstimate?: number | null;
  /**
   * 'ai' marks the estimate as an AI draft (#318); null accepts it as a
   * person's. Omitted while effortEstimate is written = null: whoever sets
   * an estimate owns it.
   */
  estimateSource?: 'ai' | null;
  /**
   * 'ai' marks the description as a brief drafted by AI; null accepts it
   * as a person's. Omitted while description is written = null.
   */
  descriptionSource?: 'ai' | null;
  /** How what was built differs from the idea, and why (My page 2/7). */
  ideaOutcomeNote?: string | null;
  /** 'ai' = an AI draft; null = a person's. Omitted while the note is written = null. */
  ideaOutcomeNoteSource?: 'ai' | null;
  actualEffort?: number | null;
  percentComplete?: number | null;
  status?: string | null;
  blockedReason?: string | null;
  /**
   * The blocker's kind (flag_blocker). Omitted while blockedReason is
   * written: a new reason text clears it (unkinded, classified after an
   * hour), the same text keeps it. A cleared reason clears it always.
   */
  blockerInfo?: BlockerInfo | null;
  assigneeIds?: string[];
  priority?: Priority | null;
  dueDate?: string | null;
  startDate?: string | null;
  tags?: string[];
  /**
   * Add tags without clobbering the existing set. Dedup on merge.
   * Cannot be combined with `tags` (replace) in the same call —
   * the DB layer throws TagsModeConflictError so callers don't
   * silently lose intent.
   */
  tagsAppend?: string[];
  /** Remove tags from the existing set (no-op for tags not present). */
  tagsRemove?: string[];
  customFields?: Record<string, CustomFieldValue>;
  dependencies?: Dependency[];
  versionId?: string | null;
  cycleId?: string | null;
  externalLinks?: ExternalLink[];
  autoProgress?: 'off' | 'children';
  /** Parked branch (#655). */
  parked?: boolean;
  priorityRank?: number | null;
  completedAt?: string | null;
  /** The worker's own ETA (ISO 8601); null clears it. */
  expectedDoneAt?: string | null;
  /** Lead time (#654): a wait on someone outside the team, map effort unit. */
  leadTime?: number | null;
  /** When we asked (YYYY-MM-DD). */
  requestedAt?: string | null;
  /** Who we wait on. */
  waitingOn?: string | null;
  requirementId?: string | null;
  requirementPriority?: 'must' | 'should' | 'could' | null;
  requirementText?: string | null;
  phaseId?: string | null;
  verificationText?: string | null;
  verificationUrl?: string | null;
  verificationVideoUrl?: string | null;
  verificationVideoPosterUrl?: string | null;
  // Orchestration substrate (#111)
  claimedBySession?: string | null;
  claimedAt?: string | null;
  scopes?: string[];
  /** 'ai' = the scopes are an AI draft; omitted on a scopes write = a person's (scopesSourceUpdate). */
  scopesSource?: 'ai' | null;
  // PR-state mirror written by the GH webhook handlers.
  linkedPr?: LinkedPrState | null;
}

export async function updateNode(
  nodeId: string,
  input: UpdateNodeInput,
  expectedRevision?: number,
  /**
   * Optional transaction handle. When provided, the update (and the
   * status-derivation / dependency-validation precheck reads) participate
   * in the caller's tx and roll back with it. When omitted, writes
   * autocommit on the global `db` handle.
   */
  txHandle?: DbHandle,
): Promise<CoreNode | null> {
  const handle: DbHandle = txHandle ?? db;

  // Validate dependencies if provided
  if (input.dependencies !== undefined) {
    await validateDependencies(nodeId, input.dependencies, handle);
  }

  // A worker note does not go onto a container (WorkerNoteOnContainerError).
  if (isWorkerNote(input.blockedReason)) {
    const [cur] = await handle
      .select({ claimedBySession: nodes.claimedBySession })
      .from(nodes)
      .where(and(eq(nodes.id, nodeId), notDeleted));
    if (cur && cur.claimedBySession == null) {
      const [child] = await handle
        .select({ id: nodes.id })
        .from(nodes)
        .where(and(eq(nodes.parentId, nodeId), notDeleted))
        .limit(1);
      if (child) throw new WorkerNoteOnContainerError(nodeId);
    }
  }

  // Resolve tags merge (append/remove) into a concrete `tags` write.
  // Replace-mode (`tags`) and merge-mode (`tagsAppend`/`tagsRemove`) are
  // mutually exclusive so callers can't accidentally clobber what they
  // also asked to add. When merging we read the current tags inside the
  // same handle (tx-safe) so a concurrent merge in another connection
  // doesn't race us into a lost-update — pair this with expectedRevision
  // for true serializability when the call chain demands it.
  if (input.tagsAppend !== undefined || input.tagsRemove !== undefined) {
    if (input.tags !== undefined) throw new TagsModeConflictError();
    const [row] = await handle
      .select({ tags: nodes.tags })
      .from(nodes)
      .where(and(eq(nodes.id, nodeId), notDeleted));
    if (row) {
      const current = (row.tags as string[]) ?? [];
      input.tags = mergeTags(current, input.tagsAppend, input.tagsRemove);
    }
    delete input.tagsAppend;
    delete input.tagsRemove;
  }

  // Per-map uniqueness of requirementId (application-level guard).
  if (input.requirementId != null) {
    const [row] = await handle
      .select({ mapId: nodes.mapId })
      .from(nodes)
      .where(and(eq(nodes.id, nodeId), notDeleted));
    if (row) {
      await assertRequirementIdAvailable(handle, row.mapId as string, input.requirementId, nodeId);
    }
  }

  // phaseId must reference a PhaseDef of this map (null clears it).
  if (input.phaseId != null) {
    const [row] = await handle
      .select({ mapId: nodes.mapId })
      .from(nodes)
      .where(and(eq(nodes.id, nodeId), notDeleted));
    if (row) {
      await assertPhaseIdKnown(handle, row.mapId as string, input.phaseId);
    }
  }

  // Auto-derive status from percentComplete when status is not explicitly set
  // in this update. See deriveAutoStatus for the exact rules.
  if (input.percentComplete !== undefined && input.status === undefined) {
    const [current] = await handle
      .select({ status: nodes.status, mapId: nodes.mapId })
      .from(nodes)
      .where(and(eq(nodes.id, nodeId), notDeleted));
    if (current) {
      const derived = await deriveAutoStatus(
        current.mapId as string,
        (current.status as string | null) ?? null,
        input.percentComplete,
        handle,
      );
      if (derived !== undefined) input.status = derived;
    }
  }

  // Done is 100 % on a leaf, and done ends the fleet worker's own wait
  // note ("Fleet worker <session>: …") with its `blocked` tag — the
  // ticket finished another way (merged by a person, marked done,
  // superseded). A blocker a person wrote stays. Reopening touches
  // neither: progress stays where it was.
  if (input.status != null || (input.percentComplete != null && input.percentComplete >= 100)) {
    const [cur] = await handle
      .select({
        status: nodes.status,
        childrenOrder: nodes.childrenOrder,
        blockedReason: nodes.blockedReason,
        tags: nodes.tags,
        statusWorkflow: maps.statusWorkflow,
      })
      .from(nodes)
      .innerJoin(maps, eq(maps.id, nodes.mapId))
      .where(and(eq(nodes.id, nodeId), notDeleted));
    if (cur) {
      const workflow = (cur.statusWorkflow as StatusDef[]) ?? [];
      const target = input.status !== undefined ? input.status : ((cur.status as string | null) ?? null);
      if (resolveStatusDef(workflow, target)?.category === 'done') {
        const isLeaf = ((cur.childrenOrder as string[] | null) ?? []).length === 0;
        if (isLeaf && input.status != null) {
          input.percentComplete = doneLeafProgress(input.status, input.percentComplete);
        }
        if (input.blockedReason === undefined && isWorkerNote(cur.blockedReason as string | null)) {
          input.blockedReason = null;
          const tags = input.tags ?? ((cur.tags as string[] | null) ?? []);
          if (tags.includes(BLOCKED_TAG)) input.tags = tags.filter((t) => t !== BLOCKED_TAG);
        }
      }
    }
  }

  // Wrong-map guard: a link to an issue in the map's own repo takes the
  // `misfiled?` hold off in the same write.
  if (input.externalLinks?.some((l) => isForgeLink(l) && !l.isPullRequest)) {
    const [cur] = await handle
      .select({ mapId: nodes.mapId, tags: nodes.tags })
      .from(nodes)
      .where(and(eq(nodes.id, nodeId), notDeleted));
    const tags = input.tags ?? ((cur?.tags as string[] | null | undefined) ?? []);
    if (cur && tags.some((t) => t.toLowerCase() === MISFILED_TAG)) {
      // Loaded here: services/misfiled.ts pulls in db/maps, which imports this module.
      const { linksEndMisfiledHold, withoutMisfiledHold } = await import('../services/misfiled.js');
      if (await linksEndMisfiledHold(cur.mapId as string, input.externalLinks)) input.tags = withoutMisfiledHold(tags);
    }
  }

  const updates: Record<string, unknown> = {
    updatedAt: new Date(),
    revision: sql`${nodes.revision} + 1`,
  };

  if (input.text !== undefined) updates.text = input.text;
  if (input.description !== undefined) updates.description = input.description;
  if (input.x !== undefined) updates.x = input.x;
  if (input.y !== undefined) updates.y = input.y;
  if (input.collapsed !== undefined) updates.collapsed = input.collapsed;
  if (input.effortEstimate !== undefined) updates.effortEstimate = input.effortEstimate;
  const source = estimateSourceUpdate(input);
  if (source !== undefined) updates.estimateSource = source;
  const descSource = descriptionSourceUpdate(input);
  if (descSource !== undefined) updates.descriptionSource = descSource;
  if (input.ideaOutcomeNote !== undefined) updates.ideaOutcomeNote = input.ideaOutcomeNote;
  const outcomeSource = ideaOutcomeNoteSourceUpdate(input);
  if (outcomeSource !== undefined) updates.ideaOutcomeNoteSource = outcomeSource;
  if (input.actualEffort !== undefined) updates.actualEffort = input.actualEffort;
  if (input.percentComplete !== undefined) updates.percentComplete = input.percentComplete;
  if (input.status !== undefined) updates.status = input.status;
  if (input.blockedReason !== undefined) {
    const reason = input.blockedReason?.trim() ? input.blockedReason : null;
    updates.blockedReason = input.blockedReason;
    // blocked_at follows the reason TEXT: a rewrite of the same text (a
    // worker's re-push) keeps the clock and the kind; a new text restarts
    // both. No reason → neither.
    const changed = sql`${nodes.blockedReason} IS DISTINCT FROM ${reason}`;
    updates.blockedAt = reason === null ? null : sql`CASE WHEN ${changed} THEN now() ELSE coalesce(${nodes.blockedAt}, now()) END`;
    if (reason === null) updates.blockerInfo = null;
    else if (input.blockerInfo === undefined) updates.blockerInfo = sql`CASE WHEN ${changed} THEN NULL ELSE ${nodes.blockerInfo} END`;
  }
  if (input.blockerInfo !== undefined && updates.blockerInfo === undefined) {
    updates.blockerInfo = input.blockerInfo;
  }
  if (input.assigneeIds !== undefined) updates.assigneeIds = input.assigneeIds;
  if (input.priority !== undefined) updates.priority = input.priority;
  if (input.dueDate !== undefined) updates.dueDate = input.dueDate;
  if (input.startDate !== undefined) updates.startDate = input.startDate;
  if (input.tags !== undefined) updates.tags = input.tags;
  if (input.customFields !== undefined) updates.customFields = input.customFields;
  if (input.dependencies !== undefined) updates.dependencies = input.dependencies;
  if (input.versionId !== undefined) updates.versionId = input.versionId;
  if (input.cycleId !== undefined) updates.cycleId = input.cycleId;
  if (input.externalLinks !== undefined) updates.externalLinks = input.externalLinks;
  if (input.autoProgress !== undefined) updates.autoProgress = input.autoProgress;
  if (input.parked !== undefined) updates.parked = input.parked;
  if (input.priorityRank !== undefined) updates.priorityRank = input.priorityRank;
  if (input.requirementId !== undefined) updates.requirementId = input.requirementId;
  if (input.requirementPriority !== undefined) updates.requirementPriority = input.requirementPriority;
  if (input.requirementText !== undefined) updates.requirementText = input.requirementText;
  if (input.phaseId !== undefined) updates.phaseId = input.phaseId;
  if (input.verificationText !== undefined) updates.verificationText = input.verificationText;
  if (input.verificationUrl !== undefined) updates.verificationUrl = input.verificationUrl;
  if (input.verificationVideoUrl !== undefined)
    updates.verificationVideoUrl = input.verificationVideoUrl;
  if (input.verificationVideoPosterUrl !== undefined)
    updates.verificationVideoPosterUrl = input.verificationVideoPosterUrl;
  // Orchestration substrate (#111)
  if (input.claimedBySession !== undefined) updates.claimedBySession = input.claimedBySession;
  if (input.claimedAt !== undefined) updates.claimedAt = input.claimedAt ? new Date(input.claimedAt) : null;
  if (input.scopes !== undefined) updates.scopes = input.scopes;
  const scopesSource = scopesSourceUpdate(input);
  if (scopesSource !== undefined) updates.scopesSource = scopesSource;
  if (input.expectedDoneAt !== undefined)
    updates.expectedDoneAt = input.expectedDoneAt ? new Date(input.expectedDoneAt) : null;
  if (input.linkedPr !== undefined) updates.linkedPr = input.linkedPr;
  if (input.leadTime !== undefined) updates.leadTime = input.leadTime;
  if (input.requestedAt !== undefined) updates.requestedAt = input.requestedAt;
  if (input.waitingOn !== undefined) updates.waitingOn = input.waitingOn;

  // Auto-release claim when status transitions to a 'done' category (#111)
  // + write completedAt timestamp for the Gantt scheduler (v0.17.6).
  // Both behaviors hinge on the same workflow lookup, so we do them
  // together. We only act when the caller doesn't already manipulate
  // those fields explicitly in this same call. startedAt rides the same
  // lookup and is never caller-set.
  const statusChanging = input.status !== undefined;
  const pctChanging = input.percentComplete !== undefined;
  const completedAtTouched = input.completedAt !== undefined;
  const claimTouched =
    input.claimedBySession !== undefined || input.claimedAt !== undefined;

  if (statusChanging || pctChanging) {
    // #118 issue 3 — single JOIN replaces the previous 2-query path
    // (SELECT node.mapId → SELECT map.statusWorkflow). Cuts the status-
    // update hot path from 3 queries to 2 (the original UPDATE still
    // fires below).
    const [row] = await handle
      .select({
        mapId: nodes.mapId,
        statusWorkflow: maps.statusWorkflow,
        startedAt: nodes.startedAt,
        completedAt: nodes.completedAt,
      })
      .from(nodes)
      .innerJoin(maps, eq(maps.id, nodes.mapId))
      .where(and(eq(nodes.id, nodeId), notDeleted));
    if (row) {
      const workflow = ((row.statusWorkflow as StatusDef[]) ?? []);
      const completedAtWasSet = row.completedAt != null;

      // Resolve whether the post-update node is "done":
      //   - status (if changing) → check its category in the workflow
      //   - percentComplete >= 100 (if changing) → done
      // Started: status enters an 'in_progress' category or progress
      // goes above 0. Back to todo: status enters a 'todo' category
      // (which is also what progress → 0 auto-derives above).
      let movingToDone = false;
      let movingFromDone = false;
      let movingToStarted = false;
      let movingToTodo = false;
      if (statusChanging && input.status !== null) {
        const targetDef = resolveStatusDef(workflow, input.status as string);
        if (targetDef?.category === 'done') movingToDone = true;
        else movingFromDone = true;
        if (targetDef?.category === 'in_progress') movingToStarted = true;
        if (targetDef?.category === 'todo') movingToTodo = true;
      } else if (statusChanging && input.status === null) {
        // Status cleared → no longer done.
        movingFromDone = true;
      }
      if (pctChanging && input.percentComplete !== null && input.percentComplete !== undefined) {
        if (input.percentComplete >= 100) movingToDone = true;
        else movingFromDone = true;
        if (input.percentComplete > 0 && input.percentComplete < 100) movingToStarted = true;
        if (input.percentComplete <= 0) movingToTodo = true;
      } else if (pctChanging && input.percentComplete === null) {
        movingFromDone = true;
        movingToTodo = true;
      }

      // First start wins: later progress ticks, a blocked detour or a
      // reopen keep the original start. Done keeps it too (cycle time).
      if (movingToStarted && row.startedAt == null) {
        updates.startedAt = new Date();
      } else if (movingToTodo && !movingToStarted && !movingToDone) {
        updates.startedAt = null;
        // Back in the queue: the last worker's ETA no longer holds —
        // unless this same call sets a new one.
        if (input.expectedDoneAt === undefined) updates.expectedDoneAt = null;
      }

      if (movingToDone && !claimTouched) {
        updates.claimedBySession = null;
        updates.claimedAt = null;
      }
      if (movingToDone && !completedAtTouched) {
        updates.completedAt = new Date();
      } else if (movingFromDone && !completedAtTouched && !movingToDone) {
        // Transitioning OUT of done with no overriding move-to-done in
        // the same call → clear the timestamp.
        updates.completedAt = null;
      }
      // A reopened node needs a fresh ETA — the old one would read
      // "overdue" the moment the card lands back in progress. Only out of
      // done: completedAt is the stamp that says the node was done.
      if (movingFromDone && !movingToDone && completedAtWasSet && input.expectedDoneAt === undefined) {
        updates.expectedDoneAt = null;
      }
    }
  }

  if (input.completedAt !== undefined) {
    updates.completedAt = input.completedAt ? new Date(input.completedAt) : null;
  }

  // Conditional update: when expectedRevision is provided, the WHERE clause
  // also matches on revision so a stale write affects 0 rows. We then look
  // up the current state to distinguish "not found" from "conflict" and
  // raise RevisionConflictError accordingly.
  const where =
    expectedRevision === undefined
      ? and(eq(nodes.id, nodeId), notDeleted)
      : and(eq(nodes.id, nodeId), eq(nodes.revision, expectedRevision), notDeleted);

  let row;
  try {
    [row] = await handle.update(nodes).set(updates).where(where).returning(nodeColumns);
  } catch (err) {
    if (isRequirementIdUniqueViolation(err)) {
      throw new RequirementIdConflictError(input.requirementId as string);
    }
    throw err;
  }
  if (row) {
    // Triage cache invalidation (#92, #93). Same rationale as createNode —
    // a depth-1 node's title/description may have just changed, which
    // changes the prompt the next triage call sends to Claude.
    invalidateMapContext(row.mapId as string);
    return dbNodeToCore(row as unknown as Record<string, unknown>);
  }

  // No row affected — either the node doesn't exist, or the revision was stale.
  if (expectedRevision !== undefined) {
    const current = await getNode(nodeId);
    if (current) throw new RevisionConflictError(current);
  }
  return null;
}

/**
 * Write a node's approval stamp (#494) — the one path that changes it
 * after creation. Not through updateNode: the stamp is a decision about
 * the ticket, not its content, so it does not bump `revision` (that
 * would mark requirement sign-offs stale). Written only while the stamp
 * is still `fromState` (null = no stamp). Returns the node, or null when
 * it is gone or someone decided first.
 */
export async function setApproval(nodeId: string, approval: NodeApproval, fromState: string | null): Promise<CoreNode | null> {
  const [row] = await db
    .update(nodes)
    .set({ approval, updatedAt: new Date() })
    .where(
      and(
        eq(nodes.id, nodeId),
        notDeleted,
        fromState === null ? sql`${nodes.approval} IS NULL` : sql`${nodes.approval}->>'state' = ${fromState}`,
      ),
    )
    .returning(nodeColumns);
  return row ? dbNodeToCore(row as unknown as Record<string, unknown>) : null;
}

/**
 * Credit a node to whoever the idea came from (My page 3/7) — the one path
 * that rewrites `reportedBy` after creation. Not through updateNode, so no
 * generic writer that spreads a caller's fields can reach it; the gate
 * (admins only, a person on the map) lives in services/ideaCredit. Like
 * setApproval it does not bump `revision`: who asked is not the content.
 */
export async function setReportedBy(nodeId: string, reporter: NodeReporter): Promise<CoreNode | null> {
  const [row] = await db
    .update(nodes)
    .set({ reportedBy: reporter, updatedAt: new Date() })
    .where(and(eq(nodes.id, nodeId), notDeleted))
    .returning(nodeColumns);
  return row ? dbNodeToCore(row as unknown as Record<string, unknown>) : null;
}

/**
 * Proposed nodes on these maps (#494), oldest first. Which maps count is
 * the caller's: lists over several maps pass live ones only
 * (lib/waitingMaps), a read naming an archived map still sees its
 * proposals. Done ones are left to the caller, which knows each map's
 * workflow.
 */
export async function listProposedNodes(mapIds: string[]): Promise<CoreNode[]> {
  if (mapIds.length === 0) return [];
  const rows = await db
    .select(nodeColumns)
    .from(nodes)
    .where(and(inArray(nodes.mapId, mapIds), notDeleted, sql`${nodes.approval}->>'state' = 'proposed'`))
    .orderBy(nodes.createdAt);
  return rows.map((r) => dbNodeToCore(r as unknown as Record<string, unknown>));
}

export type TaggedTicket = Pick<CoreNode, 'id' | 'text' | 'status'>;

/** The map's live nodes with this tag, newest first — without loading the map. */
export async function listTicketsByTag(mapId: string, tag: string): Promise<TaggedTicket[]> {
  return db
    .select({ id: nodes.id, text: nodes.text, status: nodes.status })
    .from(nodes)
    .where(and(eq(nodes.mapId, mapId), notDeleted, sql`${nodes.tags} @> ${JSON.stringify([tag])}::jsonb`))
    .orderBy(desc(nodes.createdAt));
}

/**
 * Finished tickets that may owe their reporter a check (services/reporterCheck.ts):
 * reported on a forge, let through by a person (the approval gate), finished
 * since `since`. Done-ness and the issue's state are read by the caller.
 */
export async function listReporterCheckCandidates(since: Date): Promise<CoreNode[]> {
  const rows = await db
    .select(nodeColumns)
    .from(nodes)
    .where(
      and(
        notDeleted,
        onActiveMap,
        sql`${nodes.reportedBy}->>'kind' = 'forge'`,
        sql`${nodes.approval}->>'state' = 'approved'`,
        sql`${nodes.approval}->>'by' IS NOT NULL`,
        sql`${nodes.completedAt} >= ${since}`,
      ),
    );
  return rows.map((r) => dbNodeToCore(r as unknown as Record<string, unknown>));
}

/**
 * Refresh the cached open/closed `state` on a single GitHub external link
 * without touching anything else on the node.
 *
 * Deliberately NOT routed through updateNode: that bumps `revision` and
 * `updatedAt` on every call. `state` is a mirror of GitHub, not user
 * content, and the catchup repairs it in bulk — a revision bump there
 * would mark every requirement acceptance on those nodes as stale (the
 * requirements view compares node.revision against the revision captured
 * at sign-off) and would churn updatedAt for thousands of untouched
 * nodes. So this writes the jsonb column alone.
 *
 * Returns false when the node is gone or carries no such link.
 */
export async function setExternalLinkState(
  nodeId: string,
  externalId: string,
  state: 'open' | 'closed',
  isPullRequest?: boolean,
  handle: DbHandle = db,
): Promise<boolean> {
  return patchExternalLink(
    nodeId,
    externalId,
    isPullRequest === undefined ? { state } : { state, isPullRequest },
    handle,
  );
}

/**
 * Merge `patch` into one forge link — the jsonb column alone, for the
 * same reasons as `setExternalLinkState` (no revision bump, no stale
 * requirement acceptances). Returns false when the node is gone or
 * carries no such link.
 */
export async function patchExternalLink(
  nodeId: string,
  externalId: string,
  patch: Partial<Pick<ExternalLink, 'state' | 'isPullRequest' | 'closeCheckedForPr'>>,
  handle: DbHandle = db,
): Promise<boolean> {
  const [row] = await handle
    .select({ externalLinks: nodes.externalLinks })
    .from(nodes)
    .where(and(eq(nodes.id, nodeId), notDeleted));
  if (!row) return false;

  const links = (row.externalLinks as ExternalLink[]) ?? [];
  let found = false;
  const next = links.map((l) => {
    if (!isForgeLink(l) || l.externalId !== externalId) return l;
    found = true;
    return { ...l, ...patch };
  });
  if (!found) return false;

  await handle
    .update(nodes)
    .set({ externalLinks: next })
    .where(and(eq(nodes.id, nodeId), notDeleted));
  return true;
}

// ── Attachments ──────────────────────────────────────────────────

export class AttachmentValidationError extends Error {}

/** Only `http:`/`https:`, parsed rather than prefix-matched. */
function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

const MAX_ATTACHMENTS_PER_NODE = 50;
const MAX_URL_LENGTH = 2048;
const MAX_TITLE_LENGTH = 200;

export interface NewAttachment {
  kind: "file" | "link";
  url: string;
  title?: string;
  mimeType?: string | null;
  sizeBytes?: number | null;
}

/**
 * Validate one attachment request and turn it into the row we store.
 *
 * Pure, and exported, because every rule worth arguing about lives here —
 * which schemes may become an `<a href>`, how a title is derived when the
 * caller gave none, that a link never carries a file's size. `addAttachment`
 * below is this plus one SQL statement, and a stub-handle test cannot see
 * into SQL. Keeping the rules on this side of the line is what keeps them
 * verifiable.
 */
export function buildAttachment(
  input: NewAttachment,
  addedBy: string | null = null,
  now: Date = new Date(),
): CoreNode["attachments"][number] {
  // `typeof` rather than truthiness: the route only checks that the field
  // is present, so `{"url": 5}` reaches here, and `.trim()` on a number is
  // a TypeError — a 500 for what is plainly a bad request.
  if (typeof input.url !== "string") {
    throw new AttachmentValidationError("url must be a string");
  }
  if (input.title !== undefined && typeof input.title !== "string") {
    throw new AttachmentValidationError("title must be a string");
  }
  if (input.kind !== "file" && input.kind !== "link") {
    throw new AttachmentValidationError('kind must be "file" or "link"');
  }

  const raw = input.url.trim();
  if (!isHttpUrl(raw)) {
    throw new AttachmentValidationError(
      "URL must start with http:// or https://",
    );
  }

  // Store what the parser resolved rather than the raw string. The two
  // differ for inputs a browser would normalise anyway (stray control
  // characters, backslashes), and storing the canonical form means no
  // consumer has to wonder which one it got.
  const parsed = new URL(raw);

  // Measured on `href`, not on the input: percent-encoding expands a URL
  // of multi-byte characters roughly sixfold, so a 2048-char input can
  // store as ~12k. Capping the raw string would let 50 attachments put
  // ~600 KB of jsonb on one node while the number looked like 100.
  if (parsed.href.length > MAX_URL_LENGTH) {
    throw new AttachmentValidationError(
      `URL is longer than ${MAX_URL_LENGTH} characters`,
    );
  }

  // A title always renders, so derive one rather than showing a raw URL:
  // the filename for something we host, the host for a link elsewhere.
  const last = decodeURIComponent(
    parsed.pathname.split("/").filter(Boolean).pop() ?? "",
  );
  const fallbackTitle = input.kind === "file" && last ? last : parsed.host;

  return {
    id: randomUUID(),
    kind: input.kind,
    url: parsed.href,
    // Control characters stripped before the cap: Postgres rejects \u0000
    // inside a jsonb string, so a NUL in the title would reach the
    // `::jsonb` cast and come back as a 500 for what is a bad request.
    // (`url` needs no such guard — the URL parser percent-encodes it.)
    title: ((input.title ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim() ||
      fallbackTitle).slice(0, MAX_TITLE_LENGTH),
    mimeType: input.kind === "file" ? (input.mimeType ?? null) : null,
    sizeBytes: input.kind === "file" ? (input.sizeBytes ?? null) : null,
    addedAt: now.toISOString(),
    addedBy,
  };
}

/**
 * Append one attachment.
 *
 * Its own function rather than a field on `updateNode`, and — the part that
 * actually earns that — the append happens **in Postgres**, as
 * `attachments || '[…]'::jsonb`, with the per-node ceiling as a predicate
 * on the same statement.
 *
 * The first cut read the array, appended in JS, and wrote it back. That
 * narrows the lost-update window from a user's whole editing session to a
 * DB round-trip, which is better but is not "avoided": two fleet agents
 * appending to the same node inside one tick still interleave, and one
 * attachment vanishes behind a 201. jsonb concat closes it outright, and
 * the ceiling predicate closes the same race on the limit check.
 *
 * Zero rows back means the WHERE matched nothing — either the node is gone
 * or it is full. One extra read on that path tells the two apart, so the
 * caller gets a message worth reading.
 */
export async function addAttachment(
  nodeId: string,
  input: NewAttachment,
  addedBy: string | null = null,
  handle: DbHandle = db,
): Promise<CoreNode> {
  const attachment = buildAttachment(input, addedBy);

  const [updated] = await handle
    .update(nodes)
    .set({
      attachments: sql`${nodes.attachments} || ${JSON.stringify([attachment])}::jsonb`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(nodes.id, nodeId),
        notDeleted,
        sql`jsonb_array_length(${nodes.attachments}) < ${MAX_ATTACHMENTS_PER_NODE}`,
      ),
    )
    .returning(nodeColumns);

  if (!updated) {
    const [row] = await handle
      .select({ id: nodes.id })
      .from(nodes)
      .where(and(eq(nodes.id, nodeId), notDeleted));
    throw new AttachmentValidationError(
      row
        ? `At most ${MAX_ATTACHMENTS_PER_NODE} attachments per node`
        : `Node ${nodeId} not found`,
    );
  }

  // An uploaded document belongs to the map it is first attached on
  // (#292): pasting its link onto another map later grants nothing there.
  const mediaId = /\/api\/media\/([0-9a-f]{40})\//.exec(attachment.url)?.[1];
  if (mediaId) {
    await handle.insert(mediaOwners).values({ mediaId, mapId: updated.mapId }).onConflictDoNothing();
  }

  return dbNodeToCore(updated);
}

/**
 * Drop one attachment by id.
 *
 * One statement, like `addAttachment`, and for a reason that is easy to
 * get wrong: the first cut left this as read-modify-write on the grounds
 * that removal is idempotent, so only remove-vs-remove could lose and that
 * costs a re-click. That analysis enumerated the wrong pair. Once the
 * append became atomic, **remove-vs-add** was the losable case, and it is
 * silent:
 *
 *   t0  remove reads [X, Z]
 *   t1  add runs `|| '[Y]'`, commits, answers 201 — the adder sees Y
 *   t2  remove writes [Z] wholesale — Y is gone, no error, nothing to retry
 *
 * That is exactly the failure the jsonb concat was introduced to remove,
 * re-entering through the other door — and the fleet hits it the moment an
 * agent attaches material while someone prunes the same node. So the
 * removal rebuilds the array in Postgres too, and the `@>` predicate
 * reproduces the old null semantics exactly: zero rows means the node is
 * gone *or* the attachment was not there, which is the 404 either way.
 *
 * The stored file, if any, is deliberately left on disk — see the
 * housekeeping note in deploy/README.md. Removing it here would break the
 * case where the same URL was pasted onto a second node, and node deletion
 * is a soft delete with a restore path regardless.
 */
export async function removeAttachment(
  nodeId: string,
  attachmentId: string,
  handle: DbHandle = db,
): Promise<CoreNode | null> {
  const [updated] = await handle
    .update(nodes)
    .set({
      attachments: sql`COALESCE((SELECT jsonb_agg(e)
        FROM jsonb_array_elements(${nodes.attachments}) e
        -- IS DISTINCT FROM, not <>: an element with a missing or null id
        -- would compare NULL, which is not TRUE, so <> would silently drop
        -- it on every removal. Unreachable today (buildAttachment always
        -- assigns a uuid and is the only write path) — this is the line
        -- that keeps it unreachable.
        WHERE e->>'id' IS DISTINCT FROM ${attachmentId}), '[]'::jsonb)`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(nodes.id, nodeId),
        notDeleted,
        sql`${nodes.attachments} @> ${JSON.stringify([{ id: attachmentId }])}::jsonb`,
      ),
    )
    .returning(nodeColumns);

  return updated ? dbNodeToCore(updated) : null;
}

/**
 * GitHub links for `owner/repo` that still carry no `state` mirror.
 *
 * The catchup's main loop iterates the issues GitHub *lists* as changed,
 * so it can only repair links it happens to encounter. Two kinds of link
 * are never listed: pull requests (filtered out of the issues list) and
 * issues that haven't changed since the sync cursor. This query finds
 * them so they can be resolved directly, one API call each.
 *
 * Bounded by `limit` — this is a repair trickle running on every tick,
 * not a bulk backfill, and it must not blow the repo's API budget.
 */
export async function findLinksMissingState(
  repoFullName: string,
  limit: number,
): Promise<Array<{ nodeId: string; externalId: string }>> {
  const rows = await db
    .select({ id: nodes.id, externalLinks: nodes.externalLinks })
    .from(nodes)
    .where(and(isNotNull(nodes.externalLinks), notDeleted, onActiveMap));

  const out: Array<{ nodeId: string; externalId: string }> = [];
  for (const row of rows) {
    for (const l of (row.externalLinks as ExternalLink[]) ?? []) {
      if (!isForgeLink(l) || l.state !== undefined) continue;
      if (!l.externalId.startsWith(`${repoFullName}#`)) continue;
      out.push({ nodeId: row.id, externalId: l.externalId });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

/**
 * Done nodes whose issue was closed while their PR is still open
 * (#295/#309): the node reads done, `linked_pr.state` is `open`, but the
 * synced forge link to `repoFullName` is already `closed` with no merge
 * commit or close snapshot behind it (`isPrematureCloseLink`), not yet
 * judged for this PR (`closeCheckedForPr`). The shape a close leaves when it beat the PR to the
 * mirror: done before `gh pr create`, or the PR not yet visible to the
 * outbound landing probe. Oldest mirror first, at most `limit`.
 */
export async function findPrematureCloseCandidates(
  repoFullName: string,
  limit: number,
): Promise<Array<{ nodeId: string; externalId: string; prNumber: number }>> {
  const rows = await db
    .select({
      id: nodes.id,
      percentComplete: nodes.percentComplete,
      status: nodes.status,
      externalLinks: nodes.externalLinks,
      linkedPr: nodes.linkedPr,
    })
    .from(nodes)
    .where(
      and(
        isNotNull(nodes.linkedPr),
        sql`${nodes.externalLinks}::text LIKE ${`%"${repoFullName}#%`}`,
        sql`${nodes.linkedPr}->>'state' = 'open'`,
        notDeleted,
        onActiveMap,
      ),
    );

  const out: Array<{ nodeId: string; externalId: string; prNumber: number; at: string }> = [];
  for (const row of rows) {
    const looksDone = row.percentComplete === 100 || row.status === 'done';
    const pr = row.linkedPr as LinkedPrState | null;
    if (!looksDone || !pr || pr.state !== 'open') continue;
    const link = ((row.externalLinks as ExternalLink[]) ?? []).find(
      (l) => l.externalId.startsWith(`${repoFullName}#`) && isPrematureCloseLink(l, pr.number),
    );
    if (!link) continue;
    out.push({ nodeId: row.id, externalId: link.externalId, prNumber: pr.number, at: pr.lastSyncedAt ?? '' });
  }
  out.sort((a, b) => a.at.localeCompare(b.at));
  return out.slice(0, limit).map(({ at: _at, ...c }) => c);
}

/**
 * Nodes whose PR mirror still calls the PR open (#423, #308), for the
 * catch-up to ask the forge whether it really is.
 *
 * Done nodes, with their synced forge link to `repoFullName` still
 * `open`: the normal shape while the PR is in review — and the stuck
 * shape when the PR died and its `pull_request.closed` delivery never
 * arrived (the issue close stays held forever). Not-done nodes with any
 * synced link to the repo (#308): a lost delivery leaves a phantom open
 * PR that `/api/prs/open` keeps reporting. The caller tells the cases
 * apart by asking the forge. Oldest mirror first; the caller applies its
 * own recheck window and budget.
 */
/**
 * A node whose PR mirror still says `open`. `mirrorOnly`: the node is done
 * and its issue already closed (the work landed through another PR) — nothing
 * is held, only the mirror has to learn the PR is gone (#752).
 */
export interface HeldCloseCandidate {
  nodeId: string;
  externalId: string;
  prNumber: number;
  mirrorSyncedAt: string | null;
  done: boolean;
  mirrorOnly: boolean;
}

export async function findHeldCloseCandidates(
  repoFullName: string,
): Promise<Array<HeldCloseCandidate>> {
  const rows = await db
    .select({
      id: nodes.id,
      percentComplete: nodes.percentComplete,
      status: nodes.status,
      externalLinks: nodes.externalLinks,
      linkedPr: nodes.linkedPr,
    })
    .from(nodes)
    .where(
      and(
        isNotNull(nodes.linkedPr),
        // Coarse prefilter on the repo (an `_` in a name over-matches; the
        // exact check below decides) — every tick, for every repo.
        sql`${nodes.externalLinks}::text LIKE ${`%"${repoFullName}#%`}`,
        sql`${nodes.linkedPr}->>'state' = 'open'`,
        notDeleted,
        onActiveMap,
      ),
    );

  const out: HeldCloseCandidate[] = [];
  for (const row of rows) {
    const looksDone = row.percentComplete === 100 || row.status === 'done';
    const pr = row.linkedPr as LinkedPrState | null;
    if (!pr || pr.state !== 'open') continue;
    const link = ((row.externalLinks as ExternalLink[]) ?? []).find(
      (l) =>
        isForgeLink(l) &&
        l.syncEnabled &&
        // A done node's link with no known state (legacy) is left out, as before.
        (!looksDone || l.state === 'open' || l.state === 'closed') &&
        l.externalId.startsWith(`${repoFullName}#`),
    );
    if (!link) continue;
    // Done with its issue already closed: no close is held, but the mirror
    // still lists a PR that may be long gone (#752) — check it too.
    const mirrorOnly = looksDone && link.state === 'closed';
    out.push({ nodeId: row.id, externalId: link.externalId, prNumber: pr.number, mirrorSyncedAt: pr.lastSyncedAt ?? null, done: looksDone, mirrorOnly });
  }
  out.sort((a, b) => (a.mirrorSyncedAt ?? '').localeCompare(b.mirrorSyncedAt ?? ''));
  return out;
}

/**
 * Find the node linked to a GitHub externalId (`owner/repo#123`).
 *
 * Lifted out of `routes/integrations.ts` so the sync modules
 * (`prAbandon`, `closedIssueAudit`) resolve nodes the same way the
 * webhook handler does instead of each growing its own scan.
 */
/**
 * Live nodes on `mapId` that carry a forge link to `externalId` (#314 —
 * one issue, one node). Used by the manual link route and the title
 * auto-link before they add a second node to an issue.
 */
/**
 * For each of `externalIds`, the oldest node of the map (other than
 * `exceptId`) whose forge link is that issue — one query (#844). Oldest
 * first, so the pick holds still while nodes change.
 */
export async function findMapNodesLinkingIssues(
  mapId: string,
  externalIds: string[],
  exceptId: string,
): Promise<Map<string, { id: string; text: string; description: unknown }>> {
  const out = new Map<string, { id: string; text: string; description: unknown }>();
  if (externalIds.length === 0) return out;
  const rows = await db
    .select({ id: nodes.id, text: nodes.text, description: nodes.description, externalLinks: nodes.externalLinks })
    .from(nodes)
    .where(and(eq(nodes.mapId, mapId), notDeleted, linksAnyExternalId(externalIds)))
    .orderBy(asc(nodes.createdAt), asc(nodes.id));
  for (const r of rows) {
    if (r.id === exceptId) continue;
    for (const l of (r.externalLinks as ExternalLink[]) ?? []) {
      if (isForgeLink(l) && externalIds.includes(l.externalId) && !out.has(l.externalId)) out.set(l.externalId, { id: r.id, text: r.text, description: r.description });
    }
  }
  return out;
}

export async function findMapNodesLinkingIssue(
  mapId: string,
  externalId: string,
): Promise<Array<{ id: string; text: string }>> {
  const rows = await db
    .select({ id: nodes.id, text: nodes.text, externalLinks: nodes.externalLinks })
    .from(nodes)
    .where(and(eq(nodes.mapId, mapId), notDeleted, linksAnyExternalId([externalId])));
  return rows
    .filter((r) => ((r.externalLinks as ExternalLink[]) ?? []).some((l) => isForgeLink(l) && l.externalId === externalId))
    .map((r) => ({ id: r.id as string, text: r.text as string }));
}

/** A map's nodes whose PR mirror is open (prs_waiting). */
export async function listOpenLinkedPrNodes(
  mapId: string,
): Promise<Array<{ id: string; text: string; linkedPr: LinkedPrState }>> {
  const rows = await db
    .select({ id: nodes.id, text: nodes.text, linkedPr: nodes.linkedPr })
    .from(nodes)
    .where(and(eq(nodes.mapId, mapId), notDeleted, sql`${nodes.linkedPr}->>'state' = 'open'`));
  return rows
    .filter((r) => r.linkedPr != null)
    .map((r) => ({ id: r.id as string, text: r.text as string, linkedPr: r.linkedPr as LinkedPrState }));
}

export async function findNodeIdByExternalId(
  externalId: string,
): Promise<string | null> {
  const rows = await db
    .select({ id: nodes.id, externalLinks: nodes.externalLinks })
    .from(nodes)
    .where(and(notDeleted, onActiveMap, linksAnyExternalId([externalId])));
  for (const row of rows) {
    const links = (row.externalLinks as ExternalLink[]) ?? [];
    if (links.some((l) => isForgeLink(l) && l.externalId === externalId)) {
      return row.id;
    }
  }
  return null;
}

/**
 * The node a merged PR names by id (`MindBlown: <id>`): a full UUID or a
 * prefix, looked up only on active maps bound to the PR's repo, so a PR
 * in one repo can never reach another project's nodes. Every match is
 * returned; more than one means the prefix is ambiguous.
 */
export async function findNodeIdsByIdOnRepoMaps(idOrPrefix: string, repoFullName: string): Promise<string[]> {
  const slash = repoFullName.indexOf('/');
  if (slash <= 0 || !/^[0-9a-f-]{8,36}$/.test(idOrPrefix)) return [];
  const owner = repoFullName.slice(0, slash).toLowerCase();
  const repo = repoFullName.slice(slash + 1).toLowerCase();
  const rows = await db
    .select({ id: nodes.id })
    .from(nodes)
    .innerJoin(maps, eq(maps.id, nodes.mapId))
    .where(
      and(
        notDeleted,
        isNull(maps.archivedAt),
        sql`lower(${maps.githubRepoOwner}) = ${owner}`,
        sql`lower(${maps.githubRepoName}) = ${repo}`,
        sql`${nodes.id}::text LIKE ${`${idOrPrefix}%`}`,
      ),
    )
    .limit(2);
  return rows.map((r) => r.id as string);
}

// ── Delete (with descendants) ──────────────────────────────────────

/**
 * Walk a node subtree (inclusive) and return all GitHub externalLinks with
 * syncEnabled=true. Used to fire outbound closes before destructive deletes.
 */
export async function collectGitHubLinksInSubtree(
  rootNodeId: string,
): Promise<ExternalLink[]> {
  const collected: ExternalLink[] = [];
  const queue: string[] = [rootNodeId];
  while (queue.length > 0) {
    const currentId = queue.shift()!;
    const [row] = await db
      .select({ externalLinks: nodes.externalLinks })
      .from(nodes)
      .where(eq(nodes.id, currentId));
    if (row) {
      const links = (row.externalLinks as ExternalLink[]) ?? [];
      for (const l of links) {
        if (isForgeLink(l) && l.syncEnabled) collected.push(l);
      }
    }
    const children = await db
      .select({ id: nodes.id })
      .from(nodes)
      .where(eq(nodes.parentId, currentId));
    for (const c of children) queue.push(c.id);
  }
  return collected;
}

/**
 * Result of a soft-delete: the set of node IDs that moved to the Trash, and
 * the index the root occupied in its parent's children_order at the moment
 * of delete (so restoreNode can splice it back into the same position).
 * parentChildIndex is null when the deleted node was the map root (which
 * deleteNode refuses) or when its parent_id was null.
 */
export interface DeleteResult {
  deletedIds: string[];
  parentChildIndex: number | null;
}

export async function deleteNode(nodeId: string): Promise<DeleteResult> {
  // Get the node — read the row whether or not it's already soft-deleted.
  // Idempotent re-deletes are a no-op (return empty).
  const [node] = await db.select(nodeColumns).from(nodes).where(eq(nodes.id, nodeId));
  if (!node) return { deletedIds: [], parentChildIndex: null };
  if (node.deletedAt) return { deletedIds: [], parentChildIndex: null };

  // BFS the subtree — include any nodes still live (deletedAt IS NULL) under
  // this root. Trash items underneath stay in the trash without bumping
  // their deleted_at.
  const toDelete: string[] = [];
  const queue: string[] = [nodeId];

  while (queue.length > 0) {
    const currentId = queue.shift()!;
    toDelete.push(currentId);

    const children = await db.select({ id: nodes.id })
      .from(nodes)
      .where(and(eq(nodes.parentId, currentId), notDeleted));

    for (const child of children) {
      queue.push(child.id);
    }
  }

  // Capture the root's original position in its parent's children_order
  // BEFORE removing it. Used by restoreNode to splice the subtree back at
  // the same index. null when the deleted node had no parent.
  let parentChildIndex: number | null = null;
  if (node.parentId) {
    const [parent] = await db
      .select(nodeColumns)
      .from(nodes)
      .where(and(eq(nodes.id, node.parentId), notDeleted));
    if (parent) {
      const order = (parent.childrenOrder as string[]) ?? [];
      const idx = order.indexOf(nodeId);
      parentChildIndex = idx >= 0 ? idx : null;
      const filteredOrder = order.filter((id: string) => id !== nodeId);
      await db.update(nodes)
        .set({ childrenOrder: filteredOrder, updatedAt: new Date() })
        .where(eq(nodes.id, node.parentId));
    }
  }

  // Remove dependency edges pointing into the trashed subtree from surviving
  // nodes. We don't clean these up on restore — restoring a node doesn't
  // automatically reinstate other nodes' dependency edges to it. Users who
  // need that re-link it manually.
  const allMapNodes = await db
    .select(nodeColumns)
    .from(nodes)
    .where(and(eq(nodes.mapId, node.mapId as string), notDeleted));
  const deleteSet = new Set(toDelete);

  for (const n of allMapNodes) {
    if (deleteSet.has(n.id)) continue;
    const deps = (n.dependencies as Dependency[]) ?? [];
    const filtered = deps.filter((d) => !deleteSet.has(d.targetNodeId));
    if (filtered.length !== deps.length) {
      await db.update(nodes)
        .set({ dependencies: filtered, updatedAt: new Date() })
        .where(eq(nodes.id, n.id));
    }
  }

  // Soft-delete: flip deleted_at on the subtree instead of dropping rows.
  // The row stays so restoreNode (or a pg backup) can recover it; the GC
  // job hard-deletes after the retention window.
  if (toDelete.length > 0) {
    await db.update(nodes)
      .set({ deletedAt: new Date() })
      .where(inArray(nodes.id, toDelete));
  }

  invalidateMapContext(node.mapId as string);

  return { deletedIds: toDelete, parentChildIndex };
}

// ── Restore (undelete) ────────────────────────────────────────────

export class RestoreError extends Error {
  constructor(public code: 'NOT_DELETED' | 'PARENT_IN_TRASH' | 'NOT_FOUND', message: string) {
    super(message);
    this.name = 'RestoreError';
  }
}

export interface RestoreResult {
  restoredIds: string[];
  /** The node IDs whose children_order changed (the restored root's parent). */
  affectedParentIds: string[];
}

/**
 * Restore a soft-deleted node and its trashed descendants.
 *
 * Requires the root's parent to itself be live (not in the trash) — restoring
 * a node whose parent is gone has no obvious home. Callers can either restore
 * the parent first, or pass `{ recursive: true }` to walk up and restore the
 * whole chain of trashed ancestors.
 *
 * Position-preserving: reads the most-recent `node.deleted` event for this
 * node and splices into the parent at its original index (clamped to the
 * current children_order length).
 */
export async function restoreNode(
  nodeId: string,
  opts: { recursive?: boolean } = {},
): Promise<RestoreResult> {
  const [node] = await db.select(nodeColumns).from(nodes).where(eq(nodes.id, nodeId));
  if (!node) {
    throw new RestoreError('NOT_FOUND', `Node ${nodeId} not found`);
  }
  if (!node.deletedAt) {
    throw new RestoreError('NOT_DELETED', `Node ${nodeId} is not in the Trash`);
  }

  // Build the chain of ancestors that also need to be restored. We climb
  // parent_id while the parent itself is in the trash. If we reach a live
  // parent → fine. If we reach a null parent (root) without finding a live
  // one → fine. If non-recursive and the immediate parent is in the trash
  // → error.
  const ancestorChainToRestore: string[] = [];
  let p = node.parentId;
  while (p) {
    const [parentRow] = await db.select(nodeColumns).from(nodes).where(eq(nodes.id, p));
    if (!parentRow) break;
    if (!parentRow.deletedAt) break;
    if (!opts.recursive) {
      throw new RestoreError(
        'PARENT_IN_TRASH',
        `Parent ${p} is in the Trash. Restore it first, or pass recursive: true.`,
      );
    }
    ancestorChainToRestore.unshift(p);
    p = parentRow.parentId;
  }

  // BFS the subtree of trashed descendants under each restored root.
  // For each restored root we'll also splice it back into its parent's
  // children_order at the original index (from the most-recent delete event).
  const rootsToRestore = [...ancestorChainToRestore, nodeId];
  const allToRestore = new Set<string>();
  for (const rootId of rootsToRestore) {
    const queue: string[] = [rootId];
    while (queue.length > 0) {
      const currentId = queue.shift()!;
      allToRestore.add(currentId);
      const children = await db
        .select({ id: nodes.id })
        .from(nodes)
        .where(and(eq(nodes.parentId, currentId), isNotNull(nodes.deletedAt)));
      for (const child of children) queue.push(child.id);
    }
  }

  const affectedParentIds: string[] = [];
  for (const rootId of rootsToRestore) {
    const [rootRow] = await db.select(nodeColumns).from(nodes).where(eq(nodes.id, rootId));
    if (!rootRow?.parentId) continue;

    // Look up the most-recent delete event for this root to find the
    // original children_order index. Fall back to "append" when the event
    // wasn't recorded with an index (older events, or roots that lost their
    // parent).
    const [evt] = await db
      .select()
      .from(changeEvents)
      .where(
        and(
          eq(changeEvents.nodeId, rootId),
          eq(changeEvents.eventType, 'node.deleted'),
        ),
      )
      .orderBy(desc(changeEvents.createdAt))
      .limit(1);
    const stored = (evt?.oldValue ?? null) as
      | { parentChildIndex?: number | null }
      | null;
    const originalIndex =
      stored && typeof stored.parentChildIndex === 'number'
        ? stored.parentChildIndex
        : null;

    const [parent] = await db.select(nodeColumns).from(nodes).where(eq(nodes.id, rootRow.parentId));
    if (!parent) continue;
    const order = ((parent.childrenOrder as string[]) ?? []).filter(
      (id) => id !== rootId,
    );
    const insertAt =
      originalIndex == null
        ? order.length
        : Math.min(Math.max(0, originalIndex), order.length);
    order.splice(insertAt, 0, rootId);
    await db
      .update(nodes)
      .set({ childrenOrder: order, updatedAt: new Date() })
      .where(eq(nodes.id, rootRow.parentId));
    affectedParentIds.push(rootRow.parentId);
  }

  // Flip deleted_at = null on every restored row.
  const restoredIds = [...allToRestore];
  if (restoredIds.length > 0) {
    await db
      .update(nodes)
      .set({ deletedAt: null, updatedAt: new Date() })
      .where(inArray(nodes.id, restoredIds));
  }

  invalidateMapContext(node.mapId as string);

  return { restoredIds, affectedParentIds };
}

// ── List recently deleted (Trash view) ────────────────────────────

export interface DeletedNodeSummary {
  id: string;
  mapId: string;
  parentId: string | null;
  text: string;
  deletedAt: string;
  effortEstimate: number | null;
  percentComplete: number | null;
}

/**
 * List soft-deleted subtree roots in a map, newest first. A "subtree root"
 * is a trashed node whose parent isn't itself trashed — i.e. the actual
 * entry-point the user clicked Delete on. Internal descendants are excluded
 * so the Trash UI lists one row per deletion, not 99.
 */
export async function listDeleted(
  mapId: string,
  opts: { sinceDays?: number; limit?: number } = {},
): Promise<DeletedNodeSummary[]> {
  const conditions = [eq(nodes.mapId, mapId), isNotNull(nodes.deletedAt)];
  if (opts.sinceDays !== undefined) {
    const since = new Date(Date.now() - opts.sinceDays * 86_400_000);
    conditions.push(gte(nodes.deletedAt, since));
  }

  const rows = await db
    .select(nodeColumns)
    .from(nodes)
    .where(and(...conditions))
    .orderBy(desc(nodes.deletedAt))
    .limit(opts.limit ?? 500);

  // Filter to subtree roots: the row's parent isn't itself in the trash.
  // (A null parent is a root by definition.) We resolve parents from the
  // same `rows` set first; for parents outside the result we fall back to a
  // single follow-up SELECT.
  const trashed = new Set(rows.map((r) => r.id));
  const unknownParentIds = new Set<string>();
  for (const r of rows) {
    if (r.parentId && !trashed.has(r.parentId)) unknownParentIds.add(r.parentId);
  }
  let liveParents = new Set<string>();
  if (unknownParentIds.size > 0) {
    const parentRows = await db
      .select({ id: nodes.id, deletedAt: nodes.deletedAt })
      .from(nodes)
      .where(inArray(nodes.id, [...unknownParentIds]));
    for (const p of parentRows) {
      if (!p.deletedAt) liveParents.add(p.id);
    }
  }

  return rows
    .filter((r) => !r.parentId || liveParents.has(r.parentId))
    .map((r) => ({
      id: r.id,
      mapId: r.mapId as string,
      parentId: (r.parentId as string | null) ?? null,
      text: r.text as string,
      deletedAt: (r.deletedAt as Date).toISOString(),
      effortEstimate: (r.effortEstimate as number | null) ?? null,
      percentComplete: (r.percentComplete as number | null) ?? null,
    }));
}

// ── GC (hard-delete after retention window) ──────────────────────

/**
 * Permanently DROP rows that have been in the Trash longer than
 * retentionDays. Returns the IDs of rows actually deleted. Idempotent and
 * safe to run as a cron — picks up only rows whose deleted_at is past the
 * window, regardless of how many GC runs have happened since.
 */
export async function purgeExpiredTrash(retentionDays: number): Promise<string[]> {
  const cutoff = new Date(Date.now() - retentionDays * 86_400_000);
  const rows = await db
    .select({ id: nodes.id })
    .from(nodes)
    .where(and(isNotNull(nodes.deletedAt), sql`${nodes.deletedAt} < ${cutoff}`, onActiveMap));
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  await db.delete(nodes).where(inArray(nodes.id, ids));
  return ids;
}

// ── Move ───────────────────────────────────────────────────────────

export async function moveNode(
  nodeId: string,
  newParentId: string,
  position?: number,
): Promise<CoreNode | null> {
  const [node] = await db
    .select(nodeColumns)
    .from(nodes)
    .where(and(eq(nodes.id, nodeId), notDeleted));
  if (!node) return null;

  // Before the old parent lets go: a refused move leaves the node where it was.
  await assertParentInMap(db, node.mapId, newParentId);

  const now = new Date();

  // Remove from old parent's children_order
  if (node.parentId) {
    const [oldParent] = await db
      .select(nodeColumns)
      .from(nodes)
      .where(and(eq(nodes.id, node.parentId), notDeleted));
    if (oldParent) {
      const order = (oldParent.childrenOrder as string[]).filter((id: string) => id !== nodeId);
      await db.update(nodes)
        .set({ childrenOrder: order, updatedAt: now })
        .where(eq(nodes.id, node.parentId));
    }
  }

  // Add to new parent's children_order
  const [newParent] = await db
    .select(nodeColumns)
    .from(nodes)
    .where(and(eq(nodes.id, newParentId), notDeleted));
  if (!newParent) return null;

  // Remove any existing reference first to prevent duplicates
  const newOrder = ((newParent.childrenOrder as string[]) ?? []).filter((id: string) => id !== nodeId);
  if (position != null && position >= 0 && position <= newOrder.length) {
    newOrder.splice(position, 0, nodeId);
  } else {
    newOrder.push(nodeId);
  }

  await db.update(nodes)
    .set({ childrenOrder: newOrder, updatedAt: now })
    .where(eq(nodes.id, newParentId));

  // Update the node's parentId
  const [updated] = await db.update(nodes)
    .set({ parentId: newParentId, updatedAt: now })
    .where(eq(nodes.id, nodeId))
    .returning(nodeColumns);

  // Triage cache invalidation (#92, #93). A move can change whether a
  // node is depth-1 (epic-level) — either by promoting a child to be a
  // root-direct child or vice versa. Invalidate to force the next
  // triage call to rebuild from the DB.
  invalidateMapContext(node.mapId as string);

  return dbNodeToCore(updated as unknown as Record<string, unknown>);
}

// ── Move to another map (wrong-map guard) ──────────────────────────

/** What services/moveToMap.ts decided; this applies it in one transaction. */
export interface MoveToMapWrite {
  rootId: string;
  fromMapId: string;
  toMapId: string;
  fromParentId: string;
  toParentId: string;
  /** Every node of the moved subtree (root first) with the lists it keeps. */
  moved: Array<{
    id: string;
    externalLinks: ExternalLink[];
    dependencies: Dependency[];
    tags: string[];
    linkedPr: LinkedPrState | null;
  }>;
  /** Nodes left in the source map whose dependency on a moved node goes. */
  leftBehind: Array<{ id: string; dependencies: Dependency[] }>;
}

const MEDIA_ID = /\/api\/media\/([0-9a-f]{40})\//g;

/**
 * Re-home a subtree: same ids, so comments, attachments and the change log
 * go with it. Versions, sprints and phase are per map and cleared; a claim
 * is released. Uploaded documents the source map owned follow the node
 * (media_owners), and so do open reporter checks.
 */
export async function moveSubtreeToMap(w: MoveToMapWrite): Promise<CoreNode[]> {
  const now = new Date();
  const movedIds = w.moved.map((m) => m.id);
  const rows = await db.transaction(async (tx) => {
    const [oldParent] = await tx.select({ childrenOrder: nodes.childrenOrder }).from(nodes).where(eq(nodes.id, w.fromParentId));
    if (oldParent) {
      await tx
        .update(nodes)
        .set({ childrenOrder: ((oldParent.childrenOrder as string[]) ?? []).filter((id) => id !== w.rootId), updatedAt: now })
        .where(eq(nodes.id, w.fromParentId));
    }
    const [newParent] = await tx.select({ childrenOrder: nodes.childrenOrder }).from(nodes).where(eq(nodes.id, w.toParentId));
    await tx
      .update(nodes)
      .set({ childrenOrder: [...((newParent?.childrenOrder as string[]) ?? []).filter((id) => id !== w.rootId), w.rootId], updatedAt: now })
      .where(eq(nodes.id, w.toParentId));

    const out: Array<NodeRow> = [];
    for (const m of w.moved) {
      const [row] = await tx
        .update(nodes)
        .set({
          mapId: w.toMapId,
          ...(m.id === w.rootId ? { parentId: w.toParentId } : {}),
          versionId: null,
          cycleId: null,
          phaseId: null,
          claimedBySession: null,
          claimedAt: null,
          externalLinks: m.externalLinks,
          dependencies: m.dependencies,
          tags: m.tags,
          linkedPr: m.linkedPr,
          updatedAt: now,
          revision: sql`${nodes.revision} + 1`,
        })
        .where(and(eq(nodes.id, m.id), eq(nodes.mapId, w.fromMapId), notDeleted))
        .returning(nodeColumns);
      if (row) out.push(row);
    }
    for (const l of w.leftBehind) {
      await tx.update(nodes).set({ dependencies: l.dependencies, updatedAt: now }).where(eq(nodes.id, l.id));
    }
    if (movedIds.length > 0) {
      await tx.update(reporterChecks).set({ mapId: w.toMapId }).where(inArray(reporterChecks.nodeId, movedIds));
      const mediaIds = new Set<string>();
      for (const row of out) {
        const text = JSON.stringify([row.attachments, row.description, row.verificationUrl]);
        for (const m of text.matchAll(MEDIA_ID)) mediaIds.add(m[1]);
      }
      if (mediaIds.size > 0) {
        await tx
          .update(mediaOwners)
          .set({ mapId: w.toMapId })
          .where(and(inArray(mediaOwners.mediaId, [...mediaIds]), eq(mediaOwners.mapId, w.fromMapId)));
      }
    }
    return out;
  });
  invalidateMapContext(w.fromMapId);
  invalidateMapContext(w.toMapId);
  return rows.map((r) => dbNodeToCore(r as unknown as Record<string, unknown>));
}

// ── Reorder children ───────────────────────────────────────────────

export async function reorderChildren(
  mapId: string,
  parentId: string,
  newChildrenIds: string[],
): Promise<boolean> {
  const parent = await assertParentInMap(db, mapId, parentId);

  const existing = new Set((parent.childrenOrder as string[]) ?? []);
  const incoming = new Set(newChildrenIds);

  // Validate: must be the same set
  if (existing.size !== incoming.size) return false;
  for (const id of incoming) {
    if (!existing.has(id)) return false;
  }

  await db.update(nodes)
    .set({ childrenOrder: newChildrenIds, updatedAt: new Date() })
    .where(eq(nodes.id, parentId));

  return true;
}

// ── Dependency helpers ────────────────────────────────────────────

/**
 * Build a NodeMap from all nodes sharing the same mapId as `nodeId`.
 * Used for cycle detection via the core `hasCycle` function.
 */
async function buildNodeMapForNode(
  nodeId: string,
  handle: DbHandle = db,
): Promise<{ mapId: string; nodeMap: NodeMap }> {
  const [node] = await handle
    .select(nodeColumns)
    .from(nodes)
    .where(and(eq(nodes.id, nodeId), notDeleted));
  if (!node) throw new DependencyValidationError(`Node ${nodeId} not found`);

  const mapId = node.mapId as string;
  const allNodes = await handle
    .select(nodeColumns)
    .from(nodes)
    .where(and(eq(nodes.mapId, mapId), notDeleted));
  const nodeMap: NodeMap = new Map();
  for (const n of allNodes) {
    const coreNode = dbNodeToCore(n as unknown as Record<string, unknown>);
    nodeMap.set(coreNode.id, coreNode);
  }
  return { mapId, nodeMap };
}

/**
 * The graph a dependency check runs on (Products 5/7). Targets in the node's
 * own map need nothing more. A target in another map is accepted only when
 * both maps are in the same product — else DependencyValidationError — and
 * then the nodes of every map of that product join the graph, so the cycle
 * check sees a loop through any of them. A new target that is no live node
 * is refused (a stored one whose node was deleted since stays — it counts
 * as satisfied wherever it is read).
 */
async function dependencyGraphFor(
  nodeId: string,
  newTargetIds: string[],
  handle: DbHandle = db,
): Promise<{ mapId: string; nodeMap: NodeMap }> {
  const graph = await buildNodeMapForNode(nodeId, handle);
  const outside = newTargetIds.filter((id) => !graph.nodeMap.has(id));
  if (outside.length === 0) return graph;
  const foreign = await loadForeignNodes(outside, handle);
  const unknown = outside.find((id) => !foreign.has(id));
  if (unknown !== undefined) throw new DependencyValidationError(`Node ${unknown} not found`);

  const [own] = await handle.select({ productId: maps.productId }).from(maps).where(eq(maps.id, graph.mapId));
  const productId = own?.productId ?? null;
  for (const f of foreign.values()) {
    if (productId === null || f.productId !== productId) {
      throw new DependencyValidationError(
        `"${f.mapName}" is not in this map's product — a dependency may point into another map only when both maps are in the same product`,
        { mapId: f.mapId, nodeId: f.id },
      );
    }
  }

  const productMaps = await handle.select({ id: maps.id }).from(maps).where(eq(maps.productId, productId!));
  const otherMapIds = productMaps.map((m) => m.id).filter((id) => id !== graph.mapId);
  if (otherMapIds.length > 0) {
    const rows = await handle
      .select(nodeColumns)
      .from(nodes)
      .where(and(inArray(nodes.mapId, otherMapIds), notDeleted));
    for (const r of rows) {
      const n = dbNodeToCore(r as unknown as Record<string, unknown>);
      graph.nodeMap.set(n.id, n);
    }
  }
  return graph;
}

/**
 * Validate a full dependency array for a node.
 * Rejects self-references and circular dependencies, and targets in a map
 * outside this map's product. Only targets the node does not already
 * depend on are checked against the product: a map that left its product
 * keeps its stored cross-map dependencies (plan_lint lists them), and
 * saving the node must not fail on them.
 */
async function validateDependencies(
  nodeId: string,
  deps: Dependency[],
  handle: DbHandle = db,
): Promise<void> {
  // Check for self-references
  for (const dep of deps) {
    if (dep.targetNodeId === nodeId) {
      throw new DependencyValidationError(
        `A node cannot depend on itself (node ${nodeId})`,
      );
    }
  }

  // Check for circular dependencies by simulating the new dependency set
  if (deps.length > 0) {
    const [current] = await handle
      .select({ dependencies: nodes.dependencies })
      .from(nodes)
      .where(and(eq(nodes.id, nodeId), notDeleted));
    const had = new Set(((current?.dependencies as Dependency[] | null) ?? []).map((d) => d.targetNodeId));
    const { nodeMap } = await dependencyGraphFor(
      nodeId,
      deps.map((d) => d.targetNodeId).filter((id) => !had.has(id)),
      handle,
    );

    // Temporarily update the node's dependencies in the map for cycle detection
    const currentNode = nodeMap.get(nodeId);
    if (currentNode) {
      const tempNode = { ...currentNode, dependencies: deps };
      nodeMap.set(nodeId, tempNode);

      // Check each new dependency target for cycles
      for (const dep of deps) {
        // hasCycle checks: would "nodeId depends on dep.targetNodeId" create a cycle?
        // Since we already set the deps on the node, we need to check if
        // dep.targetNodeId can reach nodeId via the existing graph (excluding this edge).
        // We use a simpler approach: temporarily set deps, then check for cycles.
        if (hasCycle(nodeId, dep.targetNodeId, nodeMap)) {
          throw new DependencyValidationError(
            `Adding dependency ${nodeId} -> ${dep.targetNodeId} would create a circular dependency`,
          );
        }
      }
    }
  }
}

/**
 * Add a single dependency to a node with full validation.
 * Rejects self-references and circular dependencies.
 */
export async function addDependency(
  nodeId: string,
  targetNodeId: string,
  type: DependencyType,
  lag: number = 0,
): Promise<CoreNode> {
  // Self-reference check
  if (nodeId === targetNodeId) {
    throw new DependencyValidationError(
      `A node cannot depend on itself (node ${nodeId})`,
    );
  }

  const { nodeMap } = await dependencyGraphFor(nodeId, [targetNodeId]);

  const node = nodeMap.get(nodeId);
  if (!node) {
    throw new DependencyValidationError(`Node ${nodeId} not found`);
  }

  // Check for duplicate
  const alreadyExists = node.dependencies.some(
    (d) => d.targetNodeId === targetNodeId && d.type === type,
  );
  if (alreadyExists) {
    throw new DependencyValidationError(
      `Dependency already exists: ${nodeId} -> ${targetNodeId} (${type})`,
    );
  }

  // Circular dependency check using core hasCycle
  if (hasCycle(nodeId, targetNodeId, nodeMap)) {
    throw new DependencyValidationError(
      `Adding dependency ${nodeId} -> ${targetNodeId} would create a circular dependency`,
    );
  }

  const newDeps: Dependency[] = [...node.dependencies, { targetNodeId, type, lag }];

  const [row] = await db.update(nodes)
    .set({ dependencies: newDeps, updatedAt: new Date() })
    .where(eq(nodes.id, nodeId))
    .returning(nodeColumns);

  if (!row) {
    throw new DependencyValidationError(`Failed to update node ${nodeId}`);
  }

  return dbNodeToCore(row as unknown as Record<string, unknown>);
}

/**
 * Custom error class for dependency validation failures.
 */
export class DependencyValidationError extends Error {
  constructor(
    message: string,
    /** A target in a map outside the product — the route names that map only to a caller who can view it. */
    public readonly otherMap?: { mapId: string; nodeId: string },
  ) {
    super(message);
    this.name = 'DependencyValidationError';
  }
}
