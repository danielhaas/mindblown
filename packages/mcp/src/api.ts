/**
 * MindBlown API client for the MCP server.
 * Uses native fetch (Node.js 18+) to communicate with the backend.
 *
 * Configuration model:
 * - The default (process-wide) baseUrl + token come from env vars and
 *   serve the stdio MCP binary which is single-user per process.
 * - Concurrent callers (the HTTP-hosted MCP route inside the API server)
 *   override with `runWithApiContext({baseUrl, token}, async () => …)`
 *   which uses AsyncLocalStorage to bind the override to the duration
 *   of one tool call. This avoids rewriting 30+ exported functions to
 *   thread a config parameter through every signature.
 */

import type { WikiAnswerDecision, WikiAnswerDecisionInput, WikiQuestion, WikiQuestionAnswerInput, WikiQuestionForMe, WikiQuestionList } from '@mindblown/core';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { AskCheck, AskCheckInput, AskHelpItem, ForeignPredecessor, AskRouteView, AskSuggestResult, DecideProposalInput, DecisionEntry, IdeaCreditProposals, IdeaCreditResult, OutcomeDraft, OutcomeDraftRun, PeoplePage, PersonProfile, PersonProfileInput, Proposal, ProposalDetail, ProposeInput } from '@mindblown/core';
import type { CommentKind, LintRun, NodeComment, RequirementGate, LeaveRange, AnswererSetting, SlackSettings, MapSetupView, PersonSetupView, SuggestionList, SuggestionDismissal, Showcase, ShowcaseView, ShowcaseChapter, ShowcaseChapterInput, ShowcaseSuggestion, ShowcaseSuggestionStatus, DocDriftRun, DocChange, DocsFillReadiness, DocsFillStart, ReaderVisibility, WikiSetupStatus, WikiCitationHit, ReaderAsk, WikiBookmark, WikiTopic, ProductWiki, ProductWikiSearch, WikiTopicSuggestion, WikiOverlaps, WikiOverlapDraft, WikiPageRef } from '@mindblown/core';
import type { WikiOverlapDecideInput, PriorArtRunView, FlagBlockerInput, FlagBlockerResult, FleetJournalResult, FleetStatusResult, AskListOptions, AskListResult, AskAnswerResult, AskRouteInput, FleetCheckResult, AttachmentText, ReadAttachmentOptions, GetNextTicketResult, RepoDocsList, RepoDocText, ReaderVisibilityView, ProposeDocEditInput, ProposeDocEditResult, ReadRepoFileOptions, RepoFilePage, RepoSearchResult, CreateWebhookInput, UpdateWebhookInput, WebhookPingResult, MoveNodeToMapResult } from '@mindblown/tool-kit';
import type { AskAnswerInput, DeployedResult, MergePrResult, PrSummary, PrsWaitingList, FleetWithMaps, ProductWithMaps, ProductOverview, PendingApprovalList, WaitingOnHumansResult, ReporterCheckList, StalledLeaf, TrustPolicy, MergeRiskPolicy, WebhookEventStat, WebhookSubscription } from '@mindblown/core';

/**
 * Light-weight shape of a Fastify `app.inject(...)` response. We only
 * use these three fields, and we intentionally don't pull `fastify` into
 * the `@mindblown/mcp` package's dependency closure to type this — the
 * package still has to ship as a standalone stdio binary with no
 * Fastify import.
 */
export interface InjectResponse {
  statusCode: number;
  body: string;
  // Compatible with Node's `OutgoingHttpHeaders` shape (which Fastify's
  // `inject` returns) — `number` shows up there for things like
  // `content-length`. We don't actually read headers in the client,
  // but the type has to match what Fastify hands us.
  headers: Record<string, string | string[] | number | undefined>;
}

export interface InjectOptions {
  method: string;
  url: string;
  headers?: Record<string, string>;
  payload?: unknown;
}

/**
 * In-process Fastify request injector. Provided by the HTTP-MCP route so
 * tool calls run through Fastify's full lifecycle (preHandlers, auth,
 * permission checks) without taking a localhost TCP round-trip.
 *
 * Stdio MCP doesn't have a Fastify instance to bind here, so this stays
 * undefined and `request()` falls back to plain `fetch(baseUrl + path)`.
 */
export type Injector = (opts: InjectOptions) => Promise<InjectResponse>;

interface ApiContext {
  baseUrl: string;
  token: string;
  injector?: Injector;
}

// New env vars (`MINDBLOWN_MCP_URL` + `MINDBLOWN_MCP_TOKEN`) match the
// HTTP-MCP-era documentation, with the older `MINDBLOWN_API_URL` +
// `MINDBLOWN_TOKEN` kept as fallback so unmigrated stdio configs keep
// working through one release cycle.
const DEFAULT_API_URL =
  process.env.MINDBLOWN_MCP_URL ?? process.env.MINDBLOWN_API_URL ?? 'http://localhost:3001';
const DEFAULT_TOKEN = process.env.MINDBLOWN_MCP_TOKEN ?? process.env.MINDBLOWN_TOKEN ?? '';

const apiContextStorage = new AsyncLocalStorage<ApiContext>();

function getContext(): ApiContext {
  return (
    apiContextStorage.getStore() ?? { baseUrl: DEFAULT_API_URL, token: DEFAULT_TOKEN }
  );
}

/**
 * Run `fn` with `ctx` as the current API context. All `api.*` calls inside
 * `fn` (including transitive ones) will use `ctx.baseUrl` + `ctx.token`.
 *
 * Used by the HTTP-hosted MCP route to scope a Claude Code request to a
 * specific user's API key without rewriting every api function.
 */
export function runWithApiContext<T>(ctx: ApiContext, fn: () => Promise<T>): Promise<T> {
  return apiContextStorage.run(ctx, fn);
}

/**
 * Test-only helper: read the current effective api context. Used by unit
 * tests to assert AsyncLocalStorage isolation across concurrent calls.
 * Not part of the public surface — but harmless to leak (read-only).
 */
export function __peekApiContext(): ApiContext {
  return getContext();
}

// ── Types matching API responses ────────────────────────────────

export interface MapSummary {
  id: string;
  workspaceId: string;
  name: string;
  description: string | null;
  rootNodeId: string;
  effortUnit: string;
  healthThreshold: number;
  computedProgress: number;
  healthSignal: string;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string | null;
  /** #491 — only on the reply to an update that set it. */
  trustPolicy?: TrustPolicy;
}

export interface NodeWithComputed {
  id: string;
  mapId: string;
  parentId: string | null;
  childrenIds: string[];
  text: string;
  description: string | null;
  effortEstimate: number | null;
  /** 'ai' = an AI draft estimate (#318); null/absent = a person's. */
  estimateSource?: 'ai' | null;
  /** 'ai' = the description is a brief drafted by AI; null/absent = a person's. */
  descriptionSource?: 'ai' | null;
  /** What the node will change (repo paths or tags) — the same-files hold reads them. */
  scopes?: string[];
  /** 'ai' = the scopes are drafted by AI; null/absent = a person's. */
  scopesSource?: 'ai' | null;
  /** How what was built differs from the idea, and why (My page 2/7). */
  ideaOutcomeNote?: string | null;
  /** 'ai' = the outcome note is an AI draft; null/absent = a person's. */
  ideaOutcomeNoteSource?: 'ai' | null;
  /** Parked branch (#655): not scheduled, not pulled by the fleet. */
  parked?: boolean;
  actualEffort: number | null;
  percentComplete: number | null;
  status: string | null;
  blockedReason: string | null;
  assigneeIds: string[];
  priority: string | null;
  dueDate: string | null;
  startDate: string | null;
  tags: string[];
  dependencies: Array<{ targetNodeId: string; type: string; lag: number }>;
  versionId: string | null;
  cycleId: string | null;
  externalLinks: Array<{ provider: string; externalId: string; url: string; syncEnabled: boolean; lastSyncedAt: string | null }>;
  collapsed: boolean;
  createdAt: string;
  updatedAt: string;
  /** Set when the node's status entered a done-category (core Node field). */
  completedAt: string | null;
  /** Set when work on the node started (core Node field). */
  startedAt: string | null;
  /** The worker's own ETA (core Node field). */
  expectedDoneAt: string | null;
  /** Lead time (#654): a wait on someone outside the team; absent on older servers. */
  leadTime?: number | null;
  /** When we asked (YYYY-MM-DD). */
  requestedAt?: string | null;
  /** Who we wait on. */
  waitingOn?: string | null;
  revision: number;
  // Requirements register — non-null requirementId marks a requirement.
  requirementId: string | null;
  requirementPriority: 'must' | 'should' | 'could' | null;
  requirementText: string | null;
  // References a PhaseDef.id from the map's `phases` list (statusWorkflow
  // idiom). null = no phase assigned.
  phaseId: string | null;
  verificationText: string | null;
  verificationUrl: string | null;
  verificationVideoUrl: string | null;
  verificationVideoPosterUrl: string | null;
  /**
   * Files and links hung on the node. Present here — this type is a
   * hand-maintained mirror, so it does not inherit from core — because MCP
   * is how agents read a map: leaving it out would make anything a person
   * attached invisible to exactly the readers who most need to see it,
   * with a green suite.
   */
  attachments: Array<{
    id: string;
    kind: 'file' | 'link';
    url: string;
    title: string;
    mimeType?: string | null;
    sizeBytes?: number | null;
    addedAt: string;
    addedBy?: string | null;
  }>;
  // Orchestration substrate (#111) — surfaced for slot accounting (#153).
  claimedBySession: string | null;
  claimedAt: string | null;
  /** Who asked for the node (#490); server-set, read-only. null = unknown. */
  reportedBy?:
    | { kind: 'user'; userId: string }
    | { kind: 'forge'; provider: string; login: string }
    | null;
  /** The approval stamp (#492); server-set, read-only. Only approved nodes are dispatched. */
  approval?: { state: 'proposed' | 'approved' | 'rejected'; merge: 'auto' | 'pr-only'; by: string | null; at: string } | null;
  computedEffort: number;
  computedProgress: number;
  healthSignal: string;
  isBlocked: boolean;
  blockedBy: {
    manual: boolean;
    predecessorIds: string[];
    blockedDescendantCount: number;
  };
}

/** Pull-queue profile routing thresholds (mirrors core ProfilePolicy, #262). */
export interface ProfilePolicy {
  /** Heavy-class floor in hours. Omitted = one day (the map's hoursPerDay). */
  heavyMinHours?: number;
  /** Light-eligible ceiling in hours. Omitted = 2. */
  lightMaxHours?: number;
}

/** Project phase definition (mirrors core PhaseDef; statusWorkflow idiom). */
export interface PhaseDef {
  id: string;
  name: string;
  position: number;
  color?: string;
  targetDate?: string | null;
}

export interface MapDetail {
  map: MapSummary & {
    statusWorkflow: Array<{ id: string; name: string; category: string; color: string; position: number }>;
    baselines: unknown[];
    wipLimit: number | null;
    /** Project phase definitions; `position` = canonical phase order. */
    phases?: PhaseDef[];
    /** #110 — public-holiday calendar; null/absent = every day counts. */
    holidayJurisdiction?: string | null;
    holidayOverrides?: { add: string[]; remove: string[] };
    /** #664 — who does the map's work, one user id per worker track. */
    workers?: string[];
    deployProbe?: string | null;
  };
  nodes: NodeWithComputed[];
  /** Dependency targets in another map of the product (Products 5/7); names hidden for maps the caller cannot view. */
  foreignPredecessors?: ForeignPredecessor[];
  /** In-progress leaves nobody is working on (core findStalled); absent on older servers. */
  stalled?: StalledLeaf[];
}

export interface ScheduleResult {
  schedule: Array<{
    nodeId: string;
    computedStart: number;
    computedEnd: number;
    duration: number;
    /** Projected end past the node's due date, in scheduler units (#113). */
    dueOverrun?: number;
    /** A lead-time leaf: waiting on someone outside the team, not work (#654). */
    waiting?: boolean;
  }>;
  /** Waits not asked for yet and the last day to ask without delaying the plan (#654). */
  askBy?: Array<{ nodeId: string; text: string; waitingOn: string | null; latestAskDate: string }>;
  /** Nodes whose projected end lands after their due date, worst first (#113). */
  dueViolations?: Array<{ nodeId: string; text: string; dueDate: string; projectedEnd: string; lateDays: number }>;
  criticalPath: {
    path: string[];
    totalDuration: number;
    float: Record<string, number>;
  };
  projectStartDate: string;
  effortUnit: 'hours' | 'days' | 'points';
  unitsPerDay: number;
  /** Parallel work tracks the schedule projects onto; default 1. */
  workerCount?: number;
  /** Fraction of calendar time reaching planned work (0.05–1.0); default 1. */
  focusFactor?: number;
  /**
   * #110 — null: day offsets are calendar days. Otherwise offsets are working
   * days (Mon–Fri minus `holidays`); turn them into dates with
   * makeDayMapper(projectStartDate, new Set(holidays)).
   */
  workingCalendar?: { jurisdiction: string | null; holidays: string[] } | null;
  /**
   * #664 — personal leave inside the projected work: per person, their
   * worker track (null = only through assigned nodes), the ranges with
   * their working days, and the leave days themselves. Absent on older servers.
   */
  leave?: Array<{
    userId: string;
    name: string;
    track: number | null;
    ranges: Array<{ startDate: string; endDate: string; note: string | null; workingDays: number }>;
    days: string[];
  }>;
  versionId?: string | null;
  crossVersionDependencies?: Array<{
    fromNodeId: string;
    fromText: string;
    toNodeId: string;
    toText: string;
    type: string;
  }>;
  /**
   * Products 6/7 — predecessors in another map of the product: their bar
   * from their own map's schedule (first and last day), a fixed constraint
   * here. mapId/mapName/text are null for a caller who cannot view that map.
   * `behind`: health behind in its map, or projected past its due date.
   */
  foreignPredecessors?: Array<{
    nodeId: string;
    mapId: string | null;
    mapName: string | null;
    text: string | null;
    done: boolean;
    start: string;
    end: string;
    behind: boolean;
    dependents: Array<{ nodeId: string; type: string; lag: number }>;
  }>;
}

export interface VersionInfo {
  id: string;
  mapId: string;
  name: string;
  description: string | null;
  status: string;
  targetDate: string | null;
  sortOrder: number;
  /** Ship-date ground truth — stamped on the transition into 'released'. */
  releasedAt?: string | null;
  createdAt: string;
  updatedAt?: string | null;
  /**
   * Order lint (#331), present on create/update responses: target dates
   * that contradict the sortOrder / name order of the map's versions. The
   * write succeeded regardless — this is advice, not a rejection.
   */
  warnings?: string[];
}

export interface CycleInfo {
  id: string;
  mapId: string;
  versionId: string | null;
  name: string;
  startDate: string;
  endDate: string;
  status: string;
  createdAt: string;
}

export interface CycleDetail {
  cycle: CycleInfo;
  nodes: NodeWithComputed[];
  progress: number;
  totalNodes: number;
  completedNodes: number;
}

// ── API Error ───────────────────────────────────────────────────

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

// ── Request helper ──────────────────────────────────────────────

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const ctx = getContext();
  const headers: Record<string, string> = {
    ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
    ...(init?.headers as Record<string, string> ?? {}),
  };
  if (ctx.token) {
    headers['Authorization'] = `Bearer ${ctx.token}`;
  }

  // Fast path: in-process Fastify inject. Skips localhost TCP round-trip
  // (~1-2 ms per call) but still runs every preHandler/auth check
  // because Fastify's `inject` is the full request lifecycle.
  if (ctx.injector) {
    const method = (init?.method ?? 'GET').toUpperCase();
    // Pass the body through as a parsed payload when possible. The
    // request body shape on our API surface is always JSON; the
    // wrappers stringify before calling. Fastify's inject accepts
    // either string or object as `payload`, so pass the raw string
    // — that preserves byte-for-byte equivalence with fetch.
    const payload =
      init?.body == null ? undefined : (init.body as string | Buffer);
    const res = await ctx.injector({
      method,
      url: path,
      headers,
      payload,
    });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      let parsed: unknown = {};
      try {
        parsed = res.body ? JSON.parse(res.body) : {};
      } catch {
        /* non-JSON body — fall through with empty obj */
      }
      throw new ApiError(
        res.statusCode,
        (parsed as any)?.error?.message ?? `HTTP ${res.statusCode}`,
        (parsed as any)?.error?.code,
      );
    }
    if (res.statusCode === 204 || !res.body) return undefined as unknown as T;
    return JSON.parse(res.body) as T;
  }

  const res = await fetch(`${ctx.baseUrl}${path}`, {
    ...init,
    headers,
  });

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(
      res.status,
      (body as any)?.error?.message ?? res.statusText,
      (body as any)?.error?.code,
    );
  }

  if (res.status === 204) return undefined as unknown as T;
  return res.json() as Promise<T>;
}

/**
 * Raw-text GET for endpoints that return non-JSON bodies (e.g. the
 * Markdown requirements export). Mirrors request()'s auth + injector
 * fast path but returns the body verbatim.
 */
async function requestText(path: string): Promise<string> {
  const ctx = getContext();
  const headers: Record<string, string> = {};
  if (ctx.token) headers['Authorization'] = `Bearer ${ctx.token}`;

  // The error body is JSON ({ error: { code, message } }) even when the
  // success body is not — surface its message ("Unknown time zone …").
  const fail = (status: number, body: string, fallback: string): never => {
    let parsed: { error?: { message?: string; code?: string } } = {};
    try {
      parsed = body ? JSON.parse(body) : {};
    } catch {
      /* not JSON */
    }
    throw new ApiError(status, parsed.error?.message ?? fallback, parsed.error?.code);
  };

  if (ctx.injector) {
    const res = await ctx.injector({ method: 'GET', url: path, headers });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      return fail(res.statusCode, res.body ?? '', `HTTP ${res.statusCode}`);
    }
    return res.body ?? '';
  }

  const res = await fetch(`${ctx.baseUrl}${path}`, { headers });
  if (!res.ok) return fail(res.status, await res.text().catch(() => ''), res.statusText);
  return res.text();
}

export interface AcceptanceRow {
  id: string;
  nodeId: string;
  userId: string;
  userName: string;
  acceptedAt: string;
  progressAtAcceptance: number;
  nodeRevisionAtAcceptance: number;
  decision: 'accepted' | 'rejected';
  comment: string | null;
  /** Optional: rows written before the gate split read as 'business'. */
  gate?: RequirementGate;
}

export function getAcceptances(mapId: string): Promise<{ acceptances: AcceptanceRow[] }> {
  return request<{ acceptances: AcceptanceRow[] }>(`/api/maps/${mapId}/acceptances`);
}

export function acceptRequirement(
  mapId: string,
  nodeId: string,
  verdict?: {
    decision?: 'accepted' | 'rejected';
    comment?: string;
    gate?: RequirementGate;
  },
): Promise<AcceptanceRow> {
  return request<AcceptanceRow>(`/api/maps/${mapId}/nodes/${nodeId}/acceptance`, {
    method: 'POST',
    body: JSON.stringify(verdict ?? {}),
  });
}

export function revokeAcceptance(
  mapId: string,
  nodeId: string,
  gate?: RequirementGate,
): Promise<{ success: boolean }> {
  // Gate rides in the query string — the route rejects a DELETE body.
  const qs = gate ? `?gate=${gate}` : '';
  return request<{ success: boolean }>(
    `/api/maps/${mapId}/nodes/${nodeId}/acceptance${qs}`,
    { method: 'DELETE' },
  );
}

export interface RequirementsExportFilter {
  status?: 'open' | 'partial' | 'done';
  priority?: 'must' | 'should' | 'could';
  /** Version id, or 'none' for "no release assigned (own or inherited)". */
  release?: string;
  releaseMode?: 'cumulative' | 'exact';
}

export function exportRequirements(
  mapId: string,
  filter: RequirementsExportFilter = {},
): Promise<string> {
  const params = new URLSearchParams();
  if (filter.status) params.set('status', filter.status);
  if (filter.priority) params.set('priority', filter.priority);
  if (filter.release) params.set('release', filter.release);
  if (filter.releaseMode) params.set('releaseMode', filter.releaseMode);
  const q = params.toString();
  return requestText(`/api/maps/${mapId}/requirements-export${q ? `?${q}` : ''}`);
}

// ── Maps ────────────────────────────────────────────────────────

export function listMaps(): Promise<MapSummary[]> {
  return request<MapSummary[]>('/api/maps');
}

export function getMap(mapId: string): Promise<MapDetail> {
  return request<MapDetail>(`/api/maps/${mapId}`);
}

export function createMap(
  name: string,
  description?: string,
  workspaceId = 'default',
  options?: { aiPolicy?: 'any' | 'local' | 'none' },
): Promise<any> {
  return request('/api/maps', {
    method: 'POST',
    body: JSON.stringify({
      name,
      description,
      workspaceId,
      ...(options?.aiPolicy ? { aiPolicy: options.aiPolicy } : {}),
    }),
  });
}

export function updateMap(
  mapId: string,
  fields: {
    name?: string;
    description?: string | null;
    wipLimit?: number | null;
    projectStartDate?: string | null;
    hoursPerDay?: number;
    workerCount?: number;
    focusFactor?: number;
    maxActiveClaims?: number;
    dispatchGate?: string[];
    dispatchPolicy?: string[];
    profilePolicy?: ProfilePolicy | null;
    fleetId?: string | null;
    fleetShare?: number;
    fleetCanEditCi?: boolean;
    productId?: string | null;
    autoImportNewIssues?: boolean;
    githubInstallationId?: string | null;
    githubRepoOwner?: string | null;
    githubRepoName?: string | null;
    aiPolicy?: 'any' | 'local' | 'none';
    aiEstimateDrafts?: boolean;
    aiBriefDrafts?: boolean;
    docDriftSweep?: boolean;
    docsFill?: boolean;
    wikiEditsNeedApproval?: boolean;
    aiSortWikiPages?: boolean;
    askWikiQuestions?: boolean;
    holdSameFiles?: boolean;
    lintAutoFix?: Partial<Record<string, boolean>>;
    holidayJurisdiction?: string | null;
    holidayOverrides?: { add: string[]; remove: string[] };
    workers?: string[];
    deployProbe?: string | null;
    phases?: PhaseDef[];
    archived?: boolean;
    setupCompleted?: boolean;
    trustPolicy?: TrustPolicy | null;
    mergeRisk?: Partial<MergeRiskPolicy> | null;
  },
): Promise<MapSummary> {
  return request<MapSummary>(`/api/maps/${mapId}`, {
    method: 'PUT',
    body: JSON.stringify(fields),
  });
}

// ── Fleets (#477) ──────────────────────────────────────────────

export function listFleets(): Promise<FleetWithMaps[]> {
  return request<FleetWithMaps[]>('/api/fleets');
}

export function createFleet(name: string, maxActiveClaims?: number): Promise<FleetWithMaps> {
  return request<FleetWithMaps>('/api/fleets', {
    method: 'POST',
    body: JSON.stringify(maxActiveClaims === undefined ? { name } : { name, maxActiveClaims }),
  });
}

export function updateFleet(fleetId: string, fields: { name?: string; maxActiveClaims?: number; autoCheckBlockers?: boolean }): Promise<FleetWithMaps> {
  return request<FleetWithMaps>(`/api/fleets/${encodeURIComponent(fleetId)}`, {
    method: 'PATCH',
    body: JSON.stringify(fields),
  });
}

export function listProducts(): Promise<ProductWithMaps[]> {
  return request<ProductWithMaps[]>('/api/products');
}

export function createProduct(name: string): Promise<ProductWithMaps> {
  return request<ProductWithMaps>('/api/products', { method: 'POST', body: JSON.stringify({ name }) });
}

export function getProductOverview(productId: string): Promise<ProductOverview> {
  return request<ProductOverview>(`/api/products/${encodeURIComponent(productId)}/overview`);
}

const productWikiPath = (productId: string) => `/api/products/${encodeURIComponent(productId)}/wiki`;

export function getProductWiki(productId: string): Promise<ProductWiki> {
  return request<ProductWiki>(productWikiPath(productId));
}

export function searchProductWiki(productId: string, query: string): Promise<ProductWikiSearch> {
  return request<ProductWikiSearch>(`${productWikiPath(productId)}/search?q=${encodeURIComponent(query)}`);
}

export function getWikiOverlaps(productId: string): Promise<WikiOverlaps> {
  return request<WikiOverlaps>(`${productWikiPath(productId)}/overlaps`);
}

export function checkWikiOverlaps(productId: string): Promise<WikiOverlaps> {
  return request<WikiOverlaps>(`${productWikiPath(productId)}/overlaps/check`, { method: 'POST', body: '{}' });
}

export function draftWikiOverlap(productId: string, groupId: string, input: { decision: 'main' | 'merge'; main: WikiPageRef; covered?: WikiPageRef[] }): Promise<WikiOverlapDraft> {
  return request<WikiOverlapDraft>(`${productWikiPath(productId)}/overlaps/${encodeURIComponent(groupId)}/draft`, { method: 'POST', body: JSON.stringify(input) });
}

export function decideWikiOverlap(productId: string, groupId: string, input: WikiOverlapDecideInput): Promise<WikiOverlaps> {
  return request<WikiOverlaps>(`${productWikiPath(productId)}/overlaps/${encodeURIComponent(groupId)}/decide`, { method: 'POST', body: JSON.stringify(input) });
}

export function removeWikiMainPage(productId: string, mapId: string, path: string): Promise<void> {
  return request<void>(`${productWikiPath(productId)}/main-page?${new URLSearchParams({ mapId, path })}`, { method: 'DELETE' });
}

export async function setProductSharedTopics(productId: string, on: boolean): Promise<WikiTopic[]> {
  return (await request<{ topics: WikiTopic[] }>(`${productWikiPath(productId)}/shared-topics`, { method: 'PUT', body: JSON.stringify({ on }) })).topics;
}

export async function addProductWikiTopics(productId: string, names: string[]): Promise<WikiTopic[]> {
  return (await request<{ topics: WikiTopic[] }>(`${productWikiPath(productId)}/topics`, { method: 'POST', body: JSON.stringify({ names }) })).topics;
}

export async function updateProductWikiTopic(productId: string, topicId: string, input: { name?: string; position?: number; forProduct?: boolean }): Promise<WikiTopic[]> {
  return (await request<{ topics: WikiTopic[] }>(`${productWikiPath(productId)}/topics/${encodeURIComponent(topicId)}`, { method: 'PATCH', body: JSON.stringify(input) })).topics;
}

export function setProductFirstPages(productId: string, topicId: string, pages: WikiPageRef[]): Promise<{ topic: WikiTopic; pages: WikiPageRef[] }> {
  return request(`${productWikiPath(productId)}/topics/${encodeURIComponent(topicId)}/first-pages`, { method: 'PUT', body: JSON.stringify({ pages }) });
}

export async function deleteProductWikiTopic(productId: string, topicId: string): Promise<WikiTopic[]> {
  return (await request<{ topics: WikiTopic[] }>(`${productWikiPath(productId)}/topics/${encodeURIComponent(topicId)}`, { method: 'DELETE' })).topics;
}

export function deleteMap(mapId: string): Promise<void> {
  return request<void>(`/api/maps/${mapId}`, {
    method: 'DELETE',
  });
}

/** Freeze the current projection as a baseline (#113); the server returns the map. */
export async function freezeBaseline(
  mapId: string,
  name?: string,
): Promise<{ id: string; name: string; createdAt: string; nodeCount: number; dropped?: string[] }> {
  const map = await request<{ baselines: Array<{ id: string; name: string; createdAt: string; nodes: Record<string, unknown> }>; droppedBaselines?: string[] }>(
    `/api/maps/${mapId}/baseline`,
    { method: 'POST', body: JSON.stringify(name ? { name } : {}) },
  );
  const b = map.baselines[map.baselines.length - 1];
  return { id: b.id, name: b.name, createdAt: b.createdAt, nodeCount: Object.keys(b.nodes ?? {}).length, dropped: map.droppedBaselines ?? [] };
}

// ── Personal leave (#664) ──────────────────────────────────────

export async function listLeave(): Promise<LeaveRange[]> {
  return (await request<{ leave: LeaveRange[] }>('/api/me/leave')).leave;
}

export function addLeave(input: { startDate: string; endDate: string; note?: string | null }): Promise<LeaveRange> {
  return request<LeaveRange>('/api/me/leave', { method: 'POST', body: JSON.stringify(input) });
}

export async function removeLeave(leaveId: string): Promise<void> {
  await request<void>(`/api/me/leave/${encodeURIComponent(leaveId)}`, { method: 'DELETE' });
}

export function getAnswererName(): Promise<AnswererSetting> {
  return request<AnswererSetting>('/api/me/answerer-name');
}

export function setAnswererName(answererName: string | null): Promise<AnswererSetting> {
  return request<AnswererSetting>('/api/me/answerer-name', { method: 'PUT', body: JSON.stringify({ answererName }) });
}

// ── Slack DMs (#690): always the caller's own link ──
export function getMapSetup(mapId: string): Promise<MapSetupView> {
  return request<MapSetupView>(`/api/maps/${mapId}/setup`);
}

export function getPersonSetup(): Promise<PersonSetupView> {
  return request<PersonSetupView>('/api/me/setup');
}

// ── Setup suggestions (#723): always the caller's own ──
export function listSuggestions(mapId?: string): Promise<SuggestionList> {
  return request<SuggestionList>(mapId ? `/api/maps/${mapId}/suggestions` : '/api/me/suggestions');
}

export function dismissSuggestion(mapId: string, key: string, choice: SuggestionDismissal): Promise<{ ok: true; choice: SuggestionDismissal; until: string | null }> {
  return request(`/api/maps/${mapId}/suggestions/${encodeURIComponent(key)}/dismiss`, { method: 'POST', body: JSON.stringify({ choice }) });
}

/** A forecast was read here (the MCP computes it itself, so the server would not know). */
export function noteForecastRead(mapId: string): Promise<{ ok: true }> {
  return request(`/api/maps/${mapId}/forecast-read`, { method: 'POST', body: JSON.stringify({}) });
}

export function getSlackSettings(): Promise<SlackSettings> {
  return request<SlackSettings>('/api/me/slack');
}

export function startSlackLink(slackUserId: string): Promise<SlackSettings> {
  return request<SlackSettings>('/api/me/slack/link', { method: 'POST', body: JSON.stringify({ slackUserId }) });
}

export function verifySlackLink(code: string): Promise<SlackSettings> {
  return request<SlackSettings>('/api/me/slack/verify', { method: 'POST', body: JSON.stringify({ code }) });
}

export function setSlackMuted(mutedMapIds: string[]): Promise<SlackSettings> {
  return request<SlackSettings>('/api/me/slack/muted', { method: 'PUT', body: JSON.stringify({ mutedMapIds }) });
}

export function setSlackDigest(digest: boolean): Promise<SlackSettings> {
  return request<SlackSettings>('/api/me/slack/digest', { method: 'PUT', body: JSON.stringify({ digest }) });
}

export function unlinkSlack(): Promise<SlackSettings> {
  return request<SlackSettings>('/api/me/slack', { method: 'DELETE' });
}

/** The map (or a subtree) as a Markdown timeline (#637). */
export function exportMarkdown(
  mapId: string,
  opts: { rootNodeId?: string; detail?: 'summary' | 'full'; timeZone?: string } = {},
): Promise<string> {
  const qs = new URLSearchParams();
  if (opts.rootNodeId) qs.set('root', opts.rootNodeId);
  if (opts.detail) qs.set('detail', opts.detail);
  if (opts.timeZone) qs.set('tz', opts.timeZone);
  const q = qs.toString();
  return requestText(`/api/maps/${encodeURIComponent(mapId)}/export.md${q ? `?${q}` : ''}`);
}

/** Publish the timeline to the workspace's wiki (#637). */
export function publishToWiki(
  mapId: string,
): Promise<{ documentId: string; documentUrl: string; created: boolean; publishedAt: string }> {
  return request(`/api/maps/${encodeURIComponent(mapId)}/wiki/publish`, { method: 'POST', body: JSON.stringify({}) });
}

// ── Showcase ───────────────────────────────────────────────────

export function getShowcase(mapId: string): Promise<ShowcaseView> {
  return request<ShowcaseView>(`/api/maps/${encodeURIComponent(mapId)}/showcase`);
}

export async function updateShowcaseChapter(mapId: string, chapterId: string, fields: ShowcaseChapterInput): Promise<ShowcaseChapter> {
  const r = await request<{ chapter: ShowcaseChapter }>(
    `/api/maps/${encodeURIComponent(mapId)}/showcase/chapters/${encodeURIComponent(chapterId)}`,
    { method: 'PATCH', body: JSON.stringify(fields) },
  );
  return r.chapter;
}

export async function listShowcaseSuggestions(mapId: string, opts: { status?: ShowcaseSuggestionStatus } = {}): Promise<ShowcaseSuggestion[]> {
  const q = opts.status ? `?status=${encodeURIComponent(opts.status)}` : '';
  return (await request<{ suggestions: ShowcaseSuggestion[] }>(`/api/maps/${encodeURIComponent(mapId)}/showcase/suggestions${q}`)).suggestions;
}

export function draftShowcase(
  mapId: string,
  input: { audience?: string },
): Promise<{ node: { id: string; text: string; status: string | null }; created: boolean; docsFill?: DocsFillStart | null }> {
  return request(`/api/maps/${encodeURIComponent(mapId)}/showcase/draft`, { method: 'POST', body: JSON.stringify(input) });
}

export function buildQuickShowcase(mapId: string): Promise<{ showcase: Showcase; chapters: number; via: 'ai' | 'assembled'; fallback: string | null }> {
  return request(`/api/maps/${encodeURIComponent(mapId)}/showcase/quick`, { method: 'POST', body: JSON.stringify({}) });
}

export function importShowcaseDraft(mapId: string): Promise<{ imported: true; chapters: number; openQuestions: number }> {
  return request(`/api/maps/${encodeURIComponent(mapId)}/showcase/draft/import`, { method: 'POST', body: JSON.stringify({}) });
}

export function addAnswerToDocs(mapId: string, question: string): Promise<DocChange> {
  return request(`/api/maps/${encodeURIComponent(mapId)}/showcase/ask/docs`, { method: 'POST', body: JSON.stringify({ question }) });
}

export async function listDocChanges(mapId: string): Promise<DocChange[]> {
  return (await request<{ changes: DocChange[] }>(`/api/maps/${encodeURIComponent(mapId)}/showcase/doc-changes`)).changes;
}

export async function listReaderAsks(mapId: string): Promise<ReaderAsk[]> {
  return (await request<{ asks: ReaderAsk[] }>(`/api/maps/${encodeURIComponent(mapId)}/reader-asks`)).asks;
}

export async function listProductReaderAsks(productId: string): Promise<ReaderAsk[]> {
  return (await request<{ asks: ReaderAsk[] }>(`${productWikiPath(productId)}/asks`)).asks;
}

export function getDocsFill(mapId: string): Promise<DocsFillReadiness> {
  return request(`/api/maps/${encodeURIComponent(mapId)}/showcase/docs-fill`);
}

export function startDocsFill(mapId: string): Promise<DocsFillStart> {
  return request(`/api/maps/${encodeURIComponent(mapId)}/showcase/docs-fill`, { method: 'POST', body: JSON.stringify({}) });
}

// ── Wiki bookmarks (Wiki bookmarks 2/3) ─────────────────────────

const wikiQuestionsUrl = (mapId: string) => `/api/maps/${encodeURIComponent(mapId)}/wiki/questions`;

/** The open questions on the map's wiki pages. */
export function listWikiQuestions(mapId: string): Promise<WikiQuestionList> {
  return request<WikiQuestionList>(wikiQuestionsUrl(mapId));
}

/** Those the caller is asked now. */
export function listWikiQuestionsForMe(mapId: string): Promise<{ items: WikiQuestionForMe[] }> {
  return request<{ items: WikiQuestionForMe[] }>(`${wikiQuestionsUrl(mapId)}/for-me`);
}

export function sendWikiQuestions(mapId: string): Promise<{ sent: number }> {
  return request<{ sent: number }>(`${wikiQuestionsUrl(mapId)}/send`, { method: 'POST', body: '{}' });
}

export function setWikiQuestionPerson(mapId: string, questionId: string, input: { to: string } | { anyone: true }): Promise<{ question: WikiQuestion }> {
  return request<{ question: WikiQuestion }>(`${wikiQuestionsUrl(mapId)}/${encodeURIComponent(questionId)}/person`, { method: 'PUT', body: JSON.stringify(input) });
}

export function answerWikiQuestion(mapId: string, questionId: string, input: WikiQuestionAnswerInput): Promise<{ state: 'answered' | 'returned' }> {
  return request<{ state: 'answered' | 'returned' }>(`${wikiQuestionsUrl(mapId)}/${encodeURIComponent(questionId)}/answer`, { method: 'POST', body: JSON.stringify(input) });
}

export function decideWikiAnswer(mapId: string, questionId: string, input: WikiAnswerDecisionInput): Promise<WikiAnswerDecision> {
  return request<WikiAnswerDecision>(`${wikiQuestionsUrl(mapId)}/${encodeURIComponent(questionId)}/change`, { method: 'POST', body: JSON.stringify(input) });
}

export async function listWikiBookmarks(mapId: string): Promise<WikiBookmark[]> {
  return (await request<{ bookmarks: WikiBookmark[] }>(`/api/maps/${encodeURIComponent(mapId)}/wiki/bookmarks`)).bookmarks;
}

export function bookmarkWikiPage(mapId: string, input: { docPath: string; headingId?: string; label?: string; scope?: 'mine' | 'team' }): Promise<{ bookmark: WikiBookmark; created: boolean }> {
  return request(`/api/maps/${encodeURIComponent(mapId)}/wiki/bookmarks`, { method: 'POST', body: JSON.stringify(input) });
}

export async function removeWikiBookmark(mapId: string, bookmarkId: string): Promise<void> {
  await request<void>(`/api/maps/${encodeURIComponent(mapId)}/wiki/bookmarks/${encodeURIComponent(bookmarkId)}`, { method: 'DELETE' });
}

export async function updateWikiBookmark(mapId: string, bookmarkId: string, input: { label?: string; position?: number }): Promise<WikiBookmark> {
  return (
    await request<{ bookmark: WikiBookmark }>(`/api/maps/${encodeURIComponent(mapId)}/wiki/bookmarks/${encodeURIComponent(bookmarkId)}`, { method: 'PATCH', body: JSON.stringify(input) })
  ).bookmark;
}

// ── Wiki topics ─────────────────────────────────────────────────

export async function addWikiTopics(mapId: string, names: string[]): Promise<WikiTopic[]> {
  return (await request<{ topics: WikiTopic[] }>(`/api/maps/${encodeURIComponent(mapId)}/wiki/topics`, { method: 'POST', body: JSON.stringify({ names }) })).topics;
}

export async function updateWikiTopic(mapId: string, topicId: string, input: { name?: string; position?: number; forProduct?: boolean }): Promise<WikiTopic[]> {
  return (
    await request<{ topics: WikiTopic[] }>(`/api/maps/${encodeURIComponent(mapId)}/wiki/topics/${encodeURIComponent(topicId)}`, { method: 'PATCH', body: JSON.stringify(input) })
  ).topics;
}

export async function deleteWikiTopic(mapId: string, topicId: string): Promise<WikiTopic[]> {
  return (await request<{ topics: WikiTopic[] }>(`/api/maps/${encodeURIComponent(mapId)}/wiki/topics/${encodeURIComponent(topicId)}`, { method: 'DELETE' })).topics;
}

export function setWikiFirstPages(mapId: string, topicId: string, pages: string[]): Promise<{ topic: WikiTopic; pages: string[] }> {
  return request(`/api/maps/${encodeURIComponent(mapId)}/wiki/topics/${encodeURIComponent(topicId)}/first-pages`, { method: 'PUT', body: JSON.stringify({ pages }) });
}

export function setWikiPageTopic(mapId: string, path: string, topicId: string | null): Promise<{ path: string; topic: WikiTopic | null }> {
  return request(`/api/maps/${encodeURIComponent(mapId)}/wiki/page-topic`, { method: 'PUT', body: JSON.stringify({ path, topicId }) });
}

export async function proposeWikiStructure(mapId: string): Promise<WikiTopicSuggestion | null> {
  return (
    await request<{ suggestion: WikiTopicSuggestion | null }>(`/api/maps/${encodeURIComponent(mapId)}/wiki/topic-suggestion`, { method: 'POST', body: JSON.stringify({ structure: true }) })
  ).suggestion;
}

export async function getWikiTopicSuggestion(mapId: string): Promise<WikiTopicSuggestion | null> {
  return (await request<{ suggestion: WikiTopicSuggestion | null }>(`/api/maps/${encodeURIComponent(mapId)}/wiki/topic-suggestion`)).suggestion;
}

export function getWikiSetup(mapId: string): Promise<WikiSetupStatus> {
  return request(`/api/maps/${encodeURIComponent(mapId)}/wiki-setup`);
}

export function fileWikiReaderFix(mapId: string): Promise<{ node: { id: string; text: string } | null; created: boolean; hits: WikiCitationHit[]; message: string }> {
  return request(`/api/maps/${encodeURIComponent(mapId)}/wiki-setup/reader-fix`, { method: 'POST', body: JSON.stringify({}) });
}

export function getSchedule(mapId: string, versionId?: string): Promise<ScheduleResult> {
  const qs = versionId ? `?versionId=${encodeURIComponent(versionId)}` : '';
  return request<ScheduleResult>(`/api/maps/${mapId}/schedule${qs}`);
}

// ── Nodes ───────────────────────────────────────────────────────

export function createNode(
  mapId: string,
  parentId: string,
  text: string,
  fields?: Record<string, unknown>,
): Promise<NodeWithComputed> {
  return request<NodeWithComputed>(`/api/maps/${mapId}/nodes`, {
    method: 'POST',
    body: JSON.stringify({ parentId, text, ...fields }),
  });
}

export function getNode(mapId: string, nodeId: string): Promise<NodeWithComputed> {
  return request<NodeWithComputed>(`/api/maps/${mapId}/nodes/${nodeId}`);
}

export function updateNode(
  mapId: string,
  nodeId: string,
  fields: Record<string, unknown>,
): Promise<NodeWithComputed> {
  return request<NodeWithComputed>(`/api/maps/${mapId}/nodes/${nodeId}`, {
    method: 'PUT',
    body: JSON.stringify(fields),
  });
}

export function deleteNode(mapId: string, nodeId: string): Promise<void> {
  return request<void>(`/api/maps/${mapId}/nodes/${nodeId}`, {
    method: 'DELETE',
  });
}

export function moveNode(
  mapId: string,
  nodeId: string,
  newParentId: string,
  position?: number,
): Promise<NodeWithComputed> {
  return request<NodeWithComputed>(`/api/maps/${mapId}/nodes/${nodeId}/move`, {
    method: 'PUT',
    body: JSON.stringify({ newParentId, position }),
  });
}

/** Re-home a node (and its subtree) in another map (wrong-map guard). */
export function moveNodeToMap(
  fromMapId: string,
  nodeId: string,
  toMapId: string,
  parentId?: string,
): Promise<MoveNodeToMapResult> {
  return request<MoveNodeToMapResult>(`/api/maps/${fromMapId}/nodes/${nodeId}/move-to-map`, {
    method: 'POST',
    body: JSON.stringify({ toMapId, ...(parentId ? { parentId } : {}) }),
  });
}

// ── Soft-delete + restore (#107) ────────────────────────────────

export interface DeletedNodeSummary {
  id: string;
  mapId: string;
  parentId: string | null;
  text: string;
  deletedAt: string;
  effortEstimate: number | null;
  percentComplete: number | null;
}

export async function restoreNode(
  mapId: string,
  nodeId: string,
  opts?: { recursive?: boolean },
): Promise<{ restoredIds: string[]; node: NodeWithComputed | null }> {
  const res = await request<{
    restoredIds: string[];
    affectedParentIds: string[];
    node: NodeWithComputed | null;
  }>(`/api/maps/${mapId}/nodes/${nodeId}/restore`, {
    method: 'POST',
    body: JSON.stringify({ recursive: opts?.recursive === true }),
  });
  return { restoredIds: res.restoredIds, node: res.node };
}

export async function listDeleted(
  mapId: string,
  opts?: { sinceDays?: number; limit?: number },
): Promise<DeletedNodeSummary[]> {
  const params = new URLSearchParams();
  if (opts?.sinceDays != null) params.set('sinceDays', String(opts.sinceDays));
  if (opts?.limit != null) params.set('limit', String(opts.limit));
  const qs = params.toString();
  const res = await request<{ deleted: DeletedNodeSummary[] }>(
    `/api/maps/${mapId}/trash${qs ? `?${qs}` : ''}`,
  );
  return res.deleted;
}

// ── Cycles / Sprints ────────────────────────────────────────────

export function listCycles(mapId: string): Promise<CycleInfo[]> {
  return request<CycleInfo[]>(`/api/cycles?mapId=${encodeURIComponent(mapId)}`);
}

export function getCycle(cycleId: string): Promise<CycleDetail> {
  return request<CycleDetail>(`/api/cycles/${cycleId}`);
}

export function createCycle(
  mapId: string,
  name: string,
  startDate: string,
  endDate: string,
  versionId?: string,
): Promise<CycleInfo> {
  return request<CycleInfo>('/api/cycles', {
    method: 'POST',
    body: JSON.stringify({ mapId, name, startDate, endDate, versionId }),
  });
}

export function updateCycle(
  cycleId: string,
  fields: { name?: string; startDate?: string; endDate?: string; status?: 'planned' | 'active' | 'completed'; versionId?: string | null },
): Promise<CycleInfo> {
  return request<CycleInfo>(`/api/cycles/${cycleId}`, {
    method: 'PUT',
    body: JSON.stringify(fields),
  });
}

export function assignNodeToCycle(cycleId: string, nodeId: string): Promise<any> {
  return request(`/api/cycles/${cycleId}/assign`, {
    method: 'POST',
    body: JSON.stringify({ nodeId }),
  });
}

export function unassignNodeFromCycle(cycleId: string, nodeId: string): Promise<any> {
  return request(`/api/cycles/${cycleId}/assign/${nodeId}`, {
    method: 'DELETE',
  });
}

export function rolloverCycle(fromCycleId: string, targetCycleId: string): Promise<any> {
  return request(`/api/cycles/${fromCycleId}/rollover`, {
    method: 'POST',
    body: JSON.stringify({ targetCycleId }),
  });
}

// ── Repository creation (the caller's own GitHub / Gitea sign-in) ──

export function getGitHubInstallStatus(): Promise<{
  connected: boolean;
  identity: { githubLogin: string } | null;
  installations: Array<{ installationId: string; accountLogin: string; accountType: string }>;
  appConfigured: boolean;
}> {
  return request('/api/auth/github/status');
}

export function getGiteaAuthStatus(): Promise<{ configured: boolean; connected: boolean; identity: { login: string } | null }> {
  return request('/api/auth/gitea/status');
}

export interface CreatedRepo {
  fullName: string;
  owner: string;
  name: string;
  private: boolean;
  htmlUrl: string;
}

export function createGitHubRepository(input: {
  installationId: string;
  name: string;
  private: boolean;
  description?: string;
}): Promise<CreatedRepo & { installationId: string; reachable: boolean; addAccessUrl?: string }> {
  return request('/api/integrations/github/repositories', { method: 'POST', body: JSON.stringify(input) });
}

export function createGiteaRepository(input: { name: string; private: boolean; description?: string }): Promise<CreatedRepo> {
  return request('/api/integrations/gitea/repositories', { method: 'POST', body: JSON.stringify(input) });
}

/** Is the caller admin on the map? The permissions list is admin-only, so its answer says. */
export async function isMapAdmin(mapId: string): Promise<boolean> {
  try {
    await request(`/api/maps/${mapId}/permissions`);
    return true;
  } catch (err) {
    if (err instanceof ApiError && err.status === 403) return false;
    throw err;
  }
}

export function bindGiteaRepo(workspaceId: string, owner: string, repo: string, mapId: string): Promise<{ id: string; repo: string }> {
  return request('/api/integrations/gitea/bind', { method: 'POST', body: JSON.stringify({ workspaceId, owner, repo, mapId }) });
}

// ── GitHub Integration ─────────────────────────────────────────

export function connectGitHubRepo(
  workspaceId: string,
  owner: string,
  repo: string,
  token: string,
  webhookSecret?: string,
  forge?: { kind?: 'github' | 'gitea'; apiBaseUrl?: string; webBaseUrl?: string },
  /** The map that plans this repo (#421). */
  mapId?: string,
): Promise<{
  id: string;
  provider: string;
  enabled: boolean;
  /** Gitea only: the repo webhook set up after connecting (#386). */
  webhook?:
    | { status: 'created' | 'updated'; hookId: number; url: string; events: string[] }
    | { status: 'failed'; reason: string; hint?: string };
}> {
  return request('/api/integrations/github/connect', {
    method: 'POST',
    body: JSON.stringify({ workspaceId, owner, repo, token, webhookSecret, mapId, ...(forge ?? {}) }),
  });
}

export function importGitHubIssues(
  mapId: string,
  createdBy: string,
  parentNodeId?: string,
  includeAll?: boolean,
): Promise<{
  imported: number;
  linked: number;
  skipped: number;
  nodes: Array<{ nodeId: string; issueNumber: number }>;
  linkedNodes: Array<{ nodeId: string; issueNumber: number }>;
  skippedNodes: Array<{ nodeId: string; issueNumber: number }>;
  versions: Record<string, string>;
  /** The map's forge, so tool output can say "Gitea" instead of "GitHub". */
  forgeKind?: string;
}> {
  return request(`/api/maps/${mapId}/github/import`, {
    method: 'POST',
    body: JSON.stringify({ createdBy, parentNodeId, includeAll }),
  });
}

export function linkGitHubIssue(
  mapId: string,
  nodeId: string,
  owner: string,
  repo: string,
  issueNumber: number,
  allowDuplicate?: boolean,
): Promise<any> {
  return request(`/api/maps/${mapId}/nodes/${nodeId}/github/link`, {
    method: 'POST',
    body: JSON.stringify({ owner, repo, issueNumber, ...(allowDuplicate ? { allowDuplicate: true } : {}) }),
  });
}

export function createGitHubIssueFromNode(
  mapId: string,
  nodeId: string,
): Promise<{
  node: { id: string; externalLinks: Array<{ provider: string; externalId: string; url: string }> };
  issue: { number: number; html_url: string; title: string };
}> {
  return request(`/api/maps/${mapId}/nodes/${nodeId}/github/create`, {
    method: 'POST',
  });
}

export interface GitHubSyncOverview {
  repo: string;
  /** The map's forge ('github' | 'gitea'); the onlyInGitHub fields keep their names on Gitea maps. */
  forgeKind?: string;
  includeClosed: boolean;
  counts: {
    synced: number;
    onlyInMindBlown: number;
    onlyInGitHub: number;
  };
  synced: Array<{
    nodeId: string;
    text: string;
    externalId: string;
    issueNumber: number;
    issueUrl: string;
    issueState: 'open' | 'closed';
    issueTitle: string;
  }>;
  onlyInMindBlown: Array<{ nodeId: string; text: string }>;
  onlyInGitHub: Array<{
    issueNumber: number;
    title: string;
    state: 'open' | 'closed';
    url: string;
  }>;
}

export function getGitHubSyncOverview(
  mapId: string,
  includeClosed = false,
): Promise<GitHubSyncOverview> {
  const qs = includeClosed ? '?includeClosed=true' : '';
  return request(`/api/maps/${mapId}/github/sync-overview${qs}`);
}

// ── Scope simulation ──────────────────────────────────────────

export type SimulationPatch =
  | { action: 'remove'; nodeId: string }
  | { action: 'add'; parentId: string; text: string; effortEstimate: number; dueDate?: string | null }
  | {
      action: 'update';
      nodeId: string;
      effortEstimate?: number | null;
      startDate?: string | null;
      dueDate?: string | null;
      percentComplete?: number | null;
    };

export interface MapProjection {
  totalScope: number;
  totalDone: number;
  totalRemaining: number;
  weightedProgress: number;
  leafCount: number;
  noEstimateCount: number;
  plannedFinishDate: string | null;
  plannedFinishOffsetDays: number | null;
}

export function simulateMap(
  mapId: string,
  patches: SimulationPatch[],
): Promise<{ before: MapProjection; after: MapProjection }> {
  return request(`/api/maps/${mapId}/simulate`, {
    method: 'POST',
    body: JSON.stringify({ patches }),
  });
}

// ── Change history ────────────────────────────────────────────

export interface ChangeEvent {
  id: string;
  mapId: string;
  nodeId: string | null;
  userId: string | null;
  eventType:
    | 'node.created'
    | 'node.deleted'
    | 'node.restored'
    | 'node.moved'
    | 'node.field_changed'
    | 'version.field_changed'
    | 'map.field_changed'
    // Claim trail (payloads: ClaimedEvent / ReleasedEvent / PrMergedEvent in @mindblown/core)
    | 'node.claimed'
    | 'node.released'
    | 'node.pr_merged';
  fieldName: string | null;
  oldValue: unknown;
  newValue: unknown;
  createdAt: string;
}

export function getChangeHistory(
  mapId: string,
  opts: {
    nodeId?: string;
    eventType?: string;
    /** Several types in one query; the route takes them comma-separated in `eventType`. */
    eventTypes?: readonly string[];
    fieldName?: string;
    sinceDays?: number;
    limit?: number;
  } = {},
): Promise<{ events: ChangeEvent[] }> {
  const params = new URLSearchParams();
  if (opts.nodeId) params.set('nodeId', opts.nodeId);
  if (opts.eventTypes && opts.eventTypes.length > 0) params.set('eventType', opts.eventTypes.join(','));
  else if (opts.eventType) params.set('eventType', opts.eventType);
  if (opts.fieldName) params.set('fieldName', opts.fieldName);
  if (opts.sinceDays != null) params.set('sinceDays', String(opts.sinceDays));
  if (opts.limit != null) params.set('limit', String(opts.limit));
  const qs = params.toString();
  return request<{ events: ChangeEvent[] }>(`/api/maps/${mapId}/changes${qs ? `?${qs}` : ''}`);
}

// ── Plan lint ─────────────────────────────────────────────────

export interface LintFinding {
  nodeId: string | null;
  nodeText: string | null;
  priority: string | null;
  detail: string;
  dismissed: boolean;
  /** One-click fixes the finding offers (apply with applyLintFix). */
  actions?: Array<{ id: string; label: string }>;
}

export interface LintFixOutcome {
  action: string;
  node: { id: string; text: string; status: string | null; percentComplete: number | null };
  changedFields: string[];
  issue?: { externalId: string; state: 'open' | 'closed' };
  /** move-to-map: where the node went and what did not come along. */
  moved?: { toMapId: string; toMapName: string; movedIds: string[]; notes: string[] };
}

export function applyLintFix(
  mapId: string,
  body: { ruleId: string; nodeId: string; action: string; note?: string; doneMeans?: string },
): Promise<LintFixOutcome> {
  return request<LintFixOutcome>(`/api/maps/${mapId}/lint/fix`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export interface LintRuleReport {
  ruleId: string;
  severity: 'warn' | 'info';
  title: string;
  why: string;
  fix: string;
  findings: LintFinding[];
  activeCount: number;
  dismissedCount: number;
  ruleMuted: boolean;
  skipped?: string;
}

export interface LintReport {
  scopeLabel: string;
  scope?: {
    nodeId?: string;
    versionId?: string;
    cycleId?: string;
    defaultedToLane?: boolean;
    versionName?: string;
  };
  warnCount: number;
  infoCount: number;
  rules: LintRuleReport[];
}

export function getLint(
  mapId: string,
  opts: {
    nodeId?: string;
    versionId?: string;
    cycleId?: string;
    stalledDays?: number;
    rule?: string;
    scope?: 'all';
  } = {},
): Promise<LintReport> {
  const params = new URLSearchParams();
  if (opts.nodeId) params.set('nodeId', opts.nodeId);
  if (opts.versionId) params.set('versionId', opts.versionId);
  if (opts.cycleId) params.set('cycleId', opts.cycleId);
  if (opts.stalledDays != null) params.set('stalledDays', String(opts.stalledDays));
  if (opts.rule) params.set('rule', opts.rule);
  if (opts.scope) params.set('scope', opts.scope);
  const qs = params.toString();
  return request<LintReport>(`/api/maps/${mapId}/lint${qs ? `?${qs}` : ''}`);
}

// ── Daily self-check runs (server lint/daily.ts) ──────────────

/** The runs of one map, or of every map the caller can view (no mapId), from `days` days back. */
export function listLintRuns(opts: { mapId?: string; days?: number } = {}): Promise<{ runs: LintRun[] }> {
  const qs = opts.days != null ? `?days=${opts.days}` : '';
  return request<{ runs: LintRun[] }>(opts.mapId ? `/api/maps/${opts.mapId}/lint/runs${qs}` : `/api/lint/runs${qs}`);
}

/** Run the daily self-check on one map now (applies the safe fixes). */
export function runLintNow(mapId: string): Promise<LintRun> {
  return request<LintRun>(`/api/maps/${mapId}/lint/runs`, { method: 'POST', body: '{}' });
}

// ── Velocity (empirical focus factor) ─────────────────────────

export interface VelocityResponse {
  windowDays: number;
  unitsPerDay: number;
  workerCount: number;
  nominalCapacity: number;
  currentFocusFactor: number;
  completionEvents: number;
  estCompleted: number;
  deliveryRate: number;
  measuredFocusFactor: number;
  activeDays: number;
  estCompletedRaw: number;
  deliveryRateRaw: number;
  measuredFocusFactorRaw: number;
  bulkGroupsExcluded: number;
  bulkEventsExcluded: number;
  estCompletedExcludedAsBulk: number;
  sampleSufficient: boolean;
  /** Delivery rate ÷ nominal capacity, uncapped — the pace against the plan. */
  paceRatio?: number;
  /** Organic completed estimate per UTC day, oldest first. */
  daily?: Array<{ day: string; completed: number; completions: number }>;
  effortUnit: string;
  truncated: boolean;
  /** Net-of-rework rate + review latency from the connected repo; null if none. */
  repoThroughput: {
    repo: string;
    merged: number;
    medianLatencyHours: number;
    meanLatencyHours: number;
    maxLatencyHours: number;
    offlineMergeCount: number;
    reworkCount: number;
    reworkFraction: number;
    grossRatePerDay: number;
    netRatePerDay: number;
    truncated: boolean;
  } | null;
  /** Distilled NET rates (evidence-gated null) — what the forecasts run on. */
  rates?: {
    netEffortPerDay: number | null;
    netTicketsPerDay: number | null;
    windowDays?: number;
  };
}

export interface ForecastScorecardResponse {
  versionsScored: Array<{ id: string; name: string; shippedOn: string; snapshots: number }>;
  buckets: Array<{
    label: string;
    minLeadDays: number;
    maxLeadDays: number;
    planned: { samples: number; meanAbsErrorDays: number; biasDays: number } | null;
    velocity: { samples: number; meanAbsErrorDays: number; biasDays: number } | null;
    ticket: { samples: number; meanAbsErrorDays: number; biasDays: number } | null;
  }>;
  verdict: string | null;
}

export function getForecastScorecard(mapId: string): Promise<ForecastScorecardResponse> {
  return request<ForecastScorecardResponse>(`/api/maps/${mapId}/forecast-scorecard`);
}

export function getVelocity(
  mapId: string,
  opts: { windowDays?: number } = {},
): Promise<VelocityResponse> {
  const qs = opts.windowDays != null ? `?windowDays=${opts.windowDays}` : '';
  return request<VelocityResponse>(`/api/maps/${mapId}/velocity${qs}`);
}

/** One Releases row as status_digest reads it (subset of the server's ReleaseForecastRow). */
export interface ReleaseTrendRow {
  versionId: string;
  versionName: string;
  versionStatus: string;
  targetDate: string | null;
  remainingTickets: number;
  velocityAdjustedFinishDate: string | null;
  plannedFinishDate: string | null;
  evidence?: { state: string; note: string };
  trend?: {
    days: number;
    fromDate: string | null;
    fromVelocityFinishDate: string | null;
    fromPlannedFinishDate: string | null;
    plannedFinishDeltaDays: number | null;
    velocityFinishDeltaDays: number | null;
  };
}

/** Releases forecast with the projection's movement over the last `trendDays` (#321). */
export function getReleaseForecast(
  mapId: string,
  opts: { trendDays?: number } = {},
): Promise<{ releases: ReleaseTrendRow[] }> {
  const qs = opts.trendDays != null ? `?trendDays=${opts.trendDays}` : '';
  return request<{ releases: ReleaseTrendRow[] }>(`/api/maps/${mapId}/release-forecast${qs}`);
}

// ── Versions ──────────────────────────────────────────────────

export function listVersions(mapId: string): Promise<VersionInfo[]> {
  return request<VersionInfo[]>(`/api/versions?mapId=${encodeURIComponent(mapId)}`);
}

export function createVersion(
  mapId: string,
  name: string,
  description?: string,
  targetDate?: string,
): Promise<VersionInfo> {
  return request<VersionInfo>('/api/versions', {
    method: 'POST',
    body: JSON.stringify({ mapId, name, description, targetDate }),
  });
}

export function updateVersion(
  versionId: string,
  fields: {
    name?: string;
    description?: string | null;
    targetDate?: string | null;
    status?: 'planning' | 'active' | 'released' | 'archived';
  },
): Promise<VersionInfo> {
  return request<VersionInfo>(`/api/versions/${versionId}`, {
    method: 'PUT',
    body: JSON.stringify(fields),
  });
}

// ── AI ────────────────────────────────────────────────────────

export interface BreakdownSuggestion {
  text: string;
  estimate: number | null;
  /** Optional grouped children — categories with leaf descendants. */
  children?: BreakdownSuggestion[];
}

export interface BraindumpNode {
  text: string;
  estimate: number | null;
  children: BraindumpNode[];
}

export interface AiEstimateResult {
  /** Raw planning units — velocity corrections happen at forecast time. */
  estimate: number;
  rawEstimate: number;
  confidence: 'low' | 'medium' | 'high';
  notes?: string;
  samplesUsed: number;
  /** Evidence-gated; null = calibration below threshold, forecasts use 1.0. */
  fudgeFactor: number | null;
  calibrationNote: string | null;
  effortUnit: string;
}

export interface SemanticMatch {
  nodeId: string;
  text: string;
  score: number;
}

export interface AiStandupResult {
  narrative: string;
  recentlyChanged: number;
  inProgress: number;
  blocked: number;
  sinceHours: number;
}

export function aiBreakdown(
  mapId: string,
  nodeId: string,
  count?: number,
  hint?: string,
): Promise<{ suggestions: BreakdownSuggestion[] }> {
  return request<{ suggestions: BreakdownSuggestion[] }>('/api/ai/breakdown', {
    method: 'POST',
    body: JSON.stringify({ mapId, nodeId, count, hint }),
  });
}

export function aiBreakdownAccept(
  mapId: string,
  parentId: string,
  tasks: BreakdownSuggestion[],
  sessionId?: string,
): Promise<{ created: NodeWithComputed[] }> {
  return request<{ created: NodeWithComputed[] }>('/api/ai/breakdown/accept', {
    method: 'POST',
    body: JSON.stringify({ mapId, parentId, tasks, ...(sessionId ? { sessionId } : {}) }),
  });
}

export function aiBraindump(
  mapId: string,
  parentId: string,
  prose: string,
  maxDepth?: number,
  answers?: Array<{ question: string; answer: string }>,
  /** A prior-art report (markdown); the tree is planned around its verdict. */
  priorArt?: string,
): Promise<{ tree: BraindumpNode[] }> {
  return request<{ tree: BraindumpNode[] }>('/api/ai/braindump', {
    method: 'POST',
    body: JSON.stringify({ mapId, parentId, prose, maxDepth, answers, ...(priorArt ? { priorArt } : {}) }),
  });
}

export function aiPlanQuestions(mapId: string, prose: string, priorArt?: string): Promise<{ questions: string[] }> {
  return request<{ questions: string[] }>('/api/ai/braindump/questions', {
    method: 'POST',
    body: JSON.stringify({ mapId, prose, ...(priorArt ? { priorArt } : {}) }),
  });
}

// ── Ticket intake (#387) ─────────────────────────────────────────

export interface IntakeRef {
  nodeId: string;
  text: string;
  reason: string;
}

export interface IntakeDraft {
  title: string;
  description: string;
  parentId: string;
  parentText: string;
  parentReason: string;
  priority: 'P0' | 'P1' | 'P2' | 'P3' | null;
  versionId: string | null;
  versionName: string | null;
  phaseId: string | null;
  phaseName: string | null;
  tags: string[];
  dependencies: IntakeRef[];
  verdict: 'new' | 'covered' | 'extends' | 'regression';
  existing: Array<{
    nodeId: string | null;
    issueNumber: number | null;
    url: string | null;
    text: string;
    status: string | null;
    closedAt: string | null;
    fixedByPr: boolean;
    reason: string;
    recommendation: 'nothing' | 'comment' | 'reopen' | 'create';
  }>;
  estimate: {
    estimate: number;
    confidence: 'low' | 'medium' | 'high';
    notes?: string;
    samplesUsed: number;
    effortUnit: string;
  } | null;
}

export interface IntakeQuestion {
  id: string;
  question: string;
  options: string[];
  why: string | null;
}

export interface IntakeTurnResponse {
  intakeId: string;
  text: string;
  draft: IntakeDraft | null;
  questions: IntakeQuestion[];
  stepLimit: boolean;
  repoConnected: boolean;
  provider?: { name: string; model: string };
}

export interface IntakeAcceptDraft {
  title: string;
  description: string;
  parentId: string;
  priority?: 'P0' | 'P1' | 'P2' | 'P3' | null;
  versionId?: string | null;
  phaseId?: string | null;
  tags?: string[];
  effortEstimate?: number | null;
  dependencies?: Array<{ nodeId: string }>;
}

export interface IntakeAcceptResponse {
  node: { id: string; text: string };
  issue: {
    number: number;
    html_url: string;
    author?: { as: 'user' | 'binding'; login: string | null; fallbackReason?: string };
  } | null;
  issueError?: string;
  dependencyErrors?: string[];
}

export function aiIntake(
  mapId: string,
  message: string,
  opts: { intakeId?: string | null; parentHintId?: string | null } = {},
): Promise<IntakeTurnResponse> {
  return request<IntakeTurnResponse>('/api/ai/intake', {
    method: 'POST',
    body: JSON.stringify({
      mapId,
      message,
      intakeId: opts.intakeId ?? null,
      parentHintId: opts.parentHintId ?? null,
    }),
  });
}

export function aiIntakeAccept(
  mapId: string,
  draft: IntakeAcceptDraft,
  opts: {
    intakeId?: string | null;
    createIssue?: boolean;
    existing?: { nodeId?: string | null; issueNumber?: number | null } | null;
  } = {},
): Promise<IntakeAcceptResponse> {
  return request<IntakeAcceptResponse>('/api/ai/intake/accept', {
    method: 'POST',
    body: JSON.stringify({
      mapId,
      action: 'create',
      draft,
      existing: opts.existing ?? null,
      intakeId: opts.intakeId ?? null,
      createIssue: opts.createIssue === true,
    }),
  });
}

export interface IntakeExistingActionResponse {
  action: 'comment' | 'reopen' | 'none';
  existing?: {
    nodeId: string | null;
    issueNumber: number | null;
    commentUrl: string | null;
    author: { as: 'user' | 'binding'; login: string | null; fallbackReason?: string } | null;
    warnings: string[];
  };
}

export function aiIntakeExistingAction(
  mapId: string,
  action: 'comment' | 'reopen' | 'none',
  existing: { nodeId?: string | null; issueNumber?: number | null },
  note: string,
  opts: { intakeId?: string | null } = {},
): Promise<IntakeExistingActionResponse> {
  return request<IntakeExistingActionResponse>('/api/ai/intake/accept', {
    method: 'POST',
    body: JSON.stringify({ mapId, action, existing, note, intakeId: opts.intakeId ?? null }),
  });
}

export function aiBraindumpAccept(
  mapId: string,
  parentId: string,
  tree: BraindumpNode[],
): Promise<{ createdCount: number }> {
  return request<{ createdCount: number }>('/api/ai/braindump/accept', {
    method: 'POST',
    body: JSON.stringify({ mapId, parentId, tree }),
  });
}

export function aiEstimate(
  mapId: string,
  opts: { text?: string; nodeId?: string; hint?: string },
): Promise<AiEstimateResult> {
  return request<AiEstimateResult>('/api/ai/estimate', {
    method: 'POST',
    body: JSON.stringify({ mapId, ...opts }),
  });
}

export function aiSemanticSearch(
  mapId: string,
  q: string,
  limit?: number,
): Promise<{ matches: SemanticMatch[] }> {
  const params = new URLSearchParams({ mapId, q });
  if (limit != null) params.set('limit', String(limit));
  return request<{ matches: SemanticMatch[] }>(`/api/ai/search?${params.toString()}`);
}

export function aiStandup(mapId: string, sinceHours?: number): Promise<AiStandupResult> {
  return request<AiStandupResult>('/api/ai/standup', {
    method: 'POST',
    body: JSON.stringify({ mapId, sinceHours }),
  });
}

// ── Triage (#96 Phase 3) ──────────────────────────────────────

export type TriageDecisionKindApi = 'place' | 'skip' | 'uncertain';

export interface TriageDecisionRowApi {
  id: string;
  mapId: string;
  externalId: string;
  issueTitle: string;
  issueState: 'open' | 'closed';
  decision: TriageDecisionKindApi;
  reason: string;
  confidence: number;
  placedNodeId: string | null;
  decidedAt: string;
  decidedBy: 'auto' | 'operator';
  reviewed: boolean;
  reviewedAt: string | null;
  reviewedBy: string | null;
}

export interface TriageListFiltersApi {
  reviewed?: boolean;
  decision?: TriageDecisionKindApi;
  minConfidence?: number;
  maxConfidence?: number;
  issueState?: 'open' | 'closed';
  since?: string;
  limit?: number;
}

export interface TriageActionResultApi {
  decisionId: string;
  status: string;
  nodeId?: string | null;
  decision?: TriageDecisionKindApi;
  confidence?: number;
  reason?: string;
  parentNodeId?: string | null;
  placedNodeId?: string | null;
}

/** Is triage itself broken (#320)? Aggregated over the map's pending decisions. */
export interface TriagePipelineApi {
  broken: boolean;
  stale?: boolean;
  count: number;
  cause: string | null;
  since: string | null;
  pending: number;
}

export function getTriagePipeline(mapId: string): Promise<TriagePipelineApi> {
  return request<TriagePipelineApi>(`/api/maps/${mapId}/triage-pipeline`);
}

export function listTriageDecisions(
  mapId: string,
  filters: TriageListFiltersApi,
): Promise<{ mapId: string; total: number; returned: number; decisions: TriageDecisionRowApi[] }> {
  const params = new URLSearchParams();
  if (filters.reviewed != null) params.set('reviewed', String(filters.reviewed));
  if (filters.decision) params.set('decision', filters.decision);
  if (filters.minConfidence != null) params.set('minConfidence', String(filters.minConfidence));
  if (filters.maxConfidence != null) params.set('maxConfidence', String(filters.maxConfidence));
  if (filters.issueState) params.set('issueState', filters.issueState);
  if (filters.since) params.set('since', filters.since);
  if (filters.limit != null) params.set('limit', String(filters.limit));
  const qs = params.toString();
  // Phase 3 follow-up (#104 item 12): server returns both `total`
  // (full match count) and `returned` (page size after limit). Older
  // server responses that didn't have `returned` will still satisfy
  // the type with `undefined`; the MCP tool falls back to
  // `decisions.length` if needed.
  return request<{ mapId: string; total: number; returned: number; decisions: TriageDecisionRowApi[] }>(
    `/api/maps/${mapId}/triage-decisions${qs ? `?${qs}` : ''}`,
  );
}

export function overrideTriage(
  mapId: string,
  decisionId: string,
  body: { decision: TriageDecisionKindApi; parentNodeId?: string; reason?: string },
): Promise<TriageActionResultApi> {
  return request<TriageActionResultApi>(
    `/api/maps/${mapId}/triage-decisions/${decisionId}/override`,
    { method: 'POST', body: JSON.stringify(body) },
  );
}

export function reclassifyTriage(
  mapId: string,
  decisionId: string,
): Promise<TriageActionResultApi> {
  return request<TriageActionResultApi>(
    `/api/maps/${mapId}/triage-decisions/${decisionId}/reclassify`,
    { method: 'POST' },
  );
}

export function confirmTriage(
  mapId: string,
  decisionId: string,
): Promise<TriageActionResultApi> {
  return request<TriageActionResultApi>(
    `/api/maps/${mapId}/triage-decisions/${decisionId}/confirm`,
    { method: 'POST' },
  );
}

// ── Not-in-MindBlown unified view (#140) ─────────────────────────

export type NotInMindBlownKindApi =
  | 'skipped'
  | 'pending-skipped'
  | 'uncertain'
  | 'orphan';

export interface NotInMindBlownItemApi {
  kind: NotInMindBlownKindApi;
  triageDecisionId?: string;
  decision?: 'skip' | 'uncertain';
  reason?: string;
  confidence?: number;
  decidedAt?: string;
  externalId: string;
  issueTitle: string;
  issueState: 'open' | 'closed';
  issueUrl: string;
}

export interface NotInMindBlownFiltersApi {
  bucket?: NotInMindBlownKindApi | 'all' | 'orphans';
  limit?: number;
  since?: string;
}

export interface NotInMindBlownResultApi {
  mapId: string;
  bucket: string;
  total: number;
  returned: number;
  orphansAvailable: boolean;
  orphansError: string | null;
  items: NotInMindBlownItemApi[];
}

export function listNotInMindBlown(
  mapId: string,
  filters: NotInMindBlownFiltersApi,
): Promise<NotInMindBlownResultApi> {
  const params = new URLSearchParams();
  if (filters.bucket) {
    // Server accepts both 'orphan' (singular) and 'orphans' (plural)
    // — normalize to the canonical 'orphans' query value.
    params.set('bucket', filters.bucket === 'orphan' ? 'orphans' : filters.bucket);
  }
  if (filters.limit != null) params.set('limit', String(filters.limit));
  if (filters.since) params.set('since', filters.since);
  const qs = params.toString();
  return request<NotInMindBlownResultApi>(
    `/api/maps/${mapId}/triage-decisions/not-in-mindblown${qs ? `?${qs}` : ''}`,
  );
}

// ── Orchestration substrate (#111) ────────────────────────────

export interface ReadyNodeApi {
  id: string;
  text: string;
  status: string | null;
  priority: string | null;
  priorityRank: number | null;
  scopes: string[];
  claimedBySession: string | null;
  claimedAt: string | null;
  parentId: string | null;
  breadcrumb?: string[];
  dependents?: number;
}

export interface ReadyNodesResultApi {
  mapId: string;
  ready: ReadyNodeApi[];
  total: number;
  returned: number;
  sprintScope?: { mode: 'active' | 'all' | 'cycle'; cycles: Array<{ id: string; name: string }>; note?: string };
  awaitingApproval: Array<{ id: string; text: string; approval: 'proposed' | 'rejected'; heldBy: { id: string; text: string } | null }>;
  needsBrief?: Array<{ id: string; text: string; reason: string }>;
  outsideGate?: Array<{ id: string; text: string; reason: string; missedGate: string[] }>;
  justFiled?: Array<{ id: string; text: string; pullableInSeconds: number }>;
}

export interface ClaimNodeResultApi {
  node: { id: string; text: string; claimedBySession: string | null; claimedAt: string | null };
  claimed: boolean;
  warned: boolean;
  warning?: string;
}

export interface ReleaseNodeResultApi {
  node: { id: string; text: string };
  released: boolean;
  /** True when the node was already unclaimed (#118 issue 5 — no-op success). */
  alreadyReleased?: boolean;
}

export interface ConflictEntryApi {
  id: string;
  text: string;
  status: string | null;
  claimedBySession: string | null;
  overlappingScopes: string[];
}

export interface DuplicateLinkGroupApi {
  externalId: string;
  nodes: Array<{ id: string; text: string; percentComplete: number | null; hasChildren: boolean }>;
}

export interface ConflictScanResultApi {
  candidateId: string | null;
  candidateScopes: string[];
  conflicts: ConflictEntryApi[];
  duplicateLinks: DuplicateLinkGroupApi[];
}

export function readyNodes(
  mapId: string,
  opts: { limit?: number; scopeFilter?: string[]; sprint?: string } = {},
): Promise<ReadyNodesResultApi> {
  const params = new URLSearchParams();
  if (opts.limit !== undefined) params.set('limit', String(opts.limit));
  if (opts.sprint !== undefined) params.set('sprint', opts.sprint);
  if (opts.scopeFilter && opts.scopeFilter.length > 0) {
    params.set('scope', opts.scopeFilter.join(','));
  }
  const qs = params.toString();
  return request<ReadyNodesResultApi>(`/api/maps/${mapId}/nodes/ready${qs ? `?${qs}` : ''}`);
}

/** The tool-kit shape itself — a hand-kept mirror drifted once fleet pulls (#478) added fields. */
export type GetNextTicketResultApi = GetNextTicketResult;

export function getNextTicket(
  mapId: string,
  sessionId: string,
  profile?: string,
): Promise<GetNextTicketResultApi> {
  return request<GetNextTicketResultApi>(
    `/api/maps/${mapId}/pull-next`,
    { method: 'POST', body: JSON.stringify({ sessionId, ...(profile ? { profile } : {}) }) },
  );
}

/** Fleet-wide pull (#478). */
export function pullFleetTicket(
  fleetId: string,
  sessionId: string,
  opts: { profile?: string; mapIds?: string[] } = {},
): Promise<GetNextTicketResult> {
  return request<GetNextTicketResult>(`/api/fleets/${encodeURIComponent(fleetId)}/pull-next`, {
    method: 'POST',
    body: JSON.stringify({
      sessionId,
      ...(opts.profile ? { profile: opts.profile } : {}),
      ...(opts.mapIds ? { mapIds: opts.mapIds } : {}),
    }),
  });
}

export function claimNode(
  mapId: string,
  nodeId: string,
  sessionId: string,
): Promise<ClaimNodeResultApi> {
  return request<ClaimNodeResultApi>(
    `/api/maps/${mapId}/nodes/${nodeId}/claim`,
    { method: 'POST', body: JSON.stringify({ sessionId }) },
  );
}

export function releaseNode(
  mapId: string,
  nodeId: string,
  sessionId: string,
  reason?: string,
): Promise<ReleaseNodeResultApi> {
  return request<ReleaseNodeResultApi>(
    `/api/maps/${mapId}/nodes/${nodeId}/release`,
    { method: 'POST', body: JSON.stringify({ sessionId, ...(reason ? { reason } : {}) }) },
  );
}

/** What MindBlown last received from the Leidang fleet (fleet_status); `since`/`limit` select a tick history window. */
export function getFleetStatus(mapId: string, opts: { since?: string; limit?: number } = {}): Promise<FleetStatusResult> {
  const params = new URLSearchParams();
  if (opts.since !== undefined) params.set('since', opts.since);
  if (opts.limit !== undefined) params.set('limit', String(opts.limit));
  const qs = params.toString();
  return request<FleetStatusResult>(`/api/maps/${mapId}/fleet${qs ? `?${qs}` : ''}`);
}

/** What the fleet did in a window (fleet_journal). */
export function getFleetJournal(mapId: string, opts: { from?: string; to?: string } = {}): Promise<FleetJournalResult> {
  const params = new URLSearchParams();
  if (opts.from !== undefined) params.set('from', opts.from);
  if (opts.to !== undefined) params.set('to', opts.to);
  const qs = params.toString();
  return request<FleetJournalResult>(`/api/maps/${mapId}/fleet-journal${qs ? `?${qs}` : ''}`);
}

/** fleet_status for a whole fleet (#479). */
export function getFleetStatusForFleet(fleetId: string, opts: { since?: string; limit?: number } = {}): Promise<FleetStatusResult> {
  const params = new URLSearchParams();
  if (opts.since !== undefined) params.set('since', opts.since);
  if (opts.limit !== undefined) params.set('limit', String(opts.limit));
  const qs = params.toString();
  return request<FleetStatusResult>(`/api/fleets/${fleetId}/fleet${qs ? `?${qs}` : ''}`);
}

/** fleet_journal across a fleet's maps (#479). */
export function getFleetJournalForFleet(fleetId: string, opts: { from?: string; to?: string } = {}): Promise<FleetJournalResult> {
  const params = new URLSearchParams();
  if (opts.from !== undefined) params.set('from', opts.from);
  if (opts.to !== undefined) params.set('to', opts.to);
  const qs = params.toString();
  return request<FleetJournalResult>(`/api/fleets/${fleetId}/fleet-journal${qs ? `?${qs}` : ''}`);
}

// ── Asks inbox (/leidang-asks) ─────────────────────────────────────

function askQuery(opts: AskListOptions): string {
  const params = new URLSearchParams();
  if (opts.status) params.set('status', opts.status);
  if (opts.hint) params.set('hint', opts.hint);
  if (opts.answerer) params.set('answerer', opts.answerer);
  if (opts.since) params.set('since', opts.since);
  if (opts.limit !== undefined) params.set('limit', String(opts.limit));
  if (opts.productId) params.set('productId', opts.productId);
  if (opts.notYet) params.set('notYet', '1');
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

export function listAsks(mapId: string, opts: AskListOptions = {}): Promise<AskListResult> {
  return request<AskListResult>(`/api/maps/${mapId}/asks${askQuery(opts)}`);
}

/** list_asks for a whole fleet (#479). */
export function listAsksForFleet(fleetId: string, opts: AskListOptions = {}): Promise<AskListResult> {
  return request<AskListResult>(`/api/fleets/${fleetId}/asks${askQuery(opts)}`);
}

export function answerAsk(mapId: string, askId: string, input: AskAnswerInput): Promise<AskAnswerResult> {
  return request<AskAnswerResult>(`/api/maps/${mapId}/asks/${encodeURIComponent(askId)}/answer`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/** answer_ask through the fleet (#479); `mapId` disambiguates a shared ask id ('' = fleet-level). */
export function answerAskForFleet(fleetId: string, askId: string, input: AskAnswerInput, mapId?: string): Promise<AskAnswerResult> {
  const qs = mapId !== undefined ? `?mapId=${encodeURIComponent(mapId)}` : '';
  return request<AskAnswerResult>(`/api/fleets/${fleetId}/asks/${encodeURIComponent(askId)}/answer${qs}`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/** route_ask (Onboarding 3/6): to one member, or open to anyone on the map. */
export async function routeAsk(mapId: string, askId: string, input: AskRouteInput): Promise<AskRouteView> {
  const r = await request<{ route: AskRouteView }>(`/api/maps/${mapId}/asks/${encodeURIComponent(askId)}/route`, { method: 'PUT', body: JSON.stringify(input) });
  return r.route;
}

export function unrouteAsk(mapId: string, askId: string): Promise<{ removed: boolean }> {
  return request<{ removed: boolean }>(`/api/maps/${mapId}/asks/${encodeURIComponent(askId)}/route`, { method: 'DELETE' });
}

const askCheckPath = (base: string, askId: string, askMapId?: string) =>
  `${base}/asks/${encodeURIComponent(askId)}/check${askMapId !== undefined ? `?mapId=${encodeURIComponent(askMapId)}` : ''}`;

/** recommend_ask (Questions 3): what a check of an open ask found. */
export async function recommendAsk(mapId: string, askId: string, input: AskCheckInput): Promise<AskCheck> {
  return (await request<{ check: AskCheck }>(askCheckPath(`/api/maps/${mapId}`, askId), { method: 'PUT', body: JSON.stringify(input) })).check;
}

export async function recommendAskForFleet(fleetId: string, askId: string, input: AskCheckInput, mapId?: string): Promise<AskCheck> {
  return (await request<{ check: AskCheck }>(askCheckPath(`/api/fleets/${fleetId}`, askId, mapId), { method: 'PUT', body: JSON.stringify(input) })).check;
}

export function clearAskCheck(mapId: string, askId: string): Promise<{ removed: boolean }> {
  return request<{ removed: boolean }>(askCheckPath(`/api/maps/${mapId}`, askId), { method: 'DELETE' });
}

export function clearAskCheckForFleet(fleetId: string, askId: string, mapId?: string): Promise<{ removed: boolean }> {
  return request<{ removed: boolean }>(askCheckPath(`/api/fleets/${fleetId}`, askId, mapId), { method: 'DELETE' });
}

export function suggestAskAnswerers(mapId: string, askId: string): Promise<AskSuggestResult> {
  return request<AskSuggestResult>(`/api/maps/${mapId}/asks/${encodeURIComponent(askId)}/suggest`);
}

/** "Can you help?" — the map's open asks routed to the key's user or open to anyone. */
export function listAsksForMe(mapId: string): Promise<{ items: AskHelpItem[] }> {
  return request<{ items: AskHelpItem[] }>(`/api/maps/${mapId}/asks/for-me`);
}

/** fleet_check_blockers: every blocker row of the fleet → "Fleet can fix it". */
export function fleetCheckBlockers(fleetId: string, by?: string): Promise<FleetCheckResult> {
  return request<FleetCheckResult>(`/api/fleets/${fleetId}/asks/fleet-check`, { method: 'POST', body: JSON.stringify(by ? { by } : {}) });
}

/** `?productId=` (Products 3/7) — nothing without one. */
function productQuery(productId: string | undefined): string {
  return productId ? `?productId=${encodeURIComponent(productId)}` : '';
}

/** list_pending_approvals (#494): one map, a fleet, or every map the key can view. */
export function listPendingApprovals(scope: { mapId?: string; fleetId?: string; productId?: string }): Promise<PendingApprovalList> {
  const base = scope.mapId ? `/api/maps/${scope.mapId}` : scope.fleetId ? `/api/fleets/${scope.fleetId}` : '/api';
  return request<PendingApprovalList>(`${base}/approvals${productQuery(scope.productId)}`);
}

// ── Proposals (Contributions 1/5) ───────────────────────────────

export async function listProposals(mapId: string): Promise<Proposal[]> {
  return (await request<{ items: Proposal[] }>(`/api/maps/${mapId}/proposals`)).items;
}

export function getProposal(mapId: string, nodeId: string): Promise<ProposalDetail> {
  return request<ProposalDetail>(`/api/maps/${mapId}/proposals/${nodeId}`);
}

export function propose(mapId: string, input: ProposeInput): Promise<Proposal> {
  return request<Proposal>(`/api/maps/${mapId}/proposals`, { method: 'POST', body: JSON.stringify(input) });
}

export function commentOnProposal(mapId: string, nodeId: string, text: string): Promise<NodeComment> {
  return request<NodeComment>(`/api/maps/${mapId}/proposals/${nodeId}/comments`, { method: 'POST', body: JSON.stringify({ text }) });
}

export function supportProposal(mapId: string, nodeId: string, support: boolean): Promise<Proposal> {
  return request<Proposal>(`/api/maps/${mapId}/proposals/${nodeId}/support`, { method: support ? 'POST' : 'DELETE' });
}

export function decideProposal(mapId: string, nodeId: string, input: DecideProposalInput): Promise<Proposal> {
  return request<Proposal>(`/api/maps/${mapId}/proposals/${nodeId}/decide`, { method: 'POST', body: JSON.stringify(input) });
}

/** waiting_on_humans: one fleet, or every fleet the key can see. */
export function waitingOnHumans(fleetId?: string, productId?: string): Promise<WaitingOnHumansResult> {
  return request<WaitingOnHumansResult>(`${fleetId ? `/api/fleets/${fleetId}/waiting-on-humans` : '/api/waiting-on-humans'}${productQuery(productId)}`);
}

/** list_reporter_checks: one map, a fleet, or every map the key can view. */
export function listReporterChecks(scope: { mapId?: string; fleetId?: string }): Promise<ReporterCheckList> {
  const base = scope.mapId ? `/api/maps/${scope.mapId}` : scope.fleetId ? `/api/fleets/${scope.fleetId}` : '/api';
  return request<ReporterCheckList>(`${base}/reporter-checks`);
}

/** mark_deployed: the map's project went live — ask the waiting reporters. */
export function markDeployed(mapId: string): Promise<DeployedResult> {
  return request<DeployedResult>(`/api/maps/${mapId}/deployed`, { method: 'POST', body: JSON.stringify({}) });
}

/** pr_summary: the node's PR, read live from the map's forge. */
export function prSummary(mapId: string, nodeId: string): Promise<PrSummary> {
  return request<PrSummary>(`/api/maps/${mapId}/nodes/${nodeId}/pr`);
}

/** merge_pr: a refusal is a 409 — returned as `merged: false`, not thrown. `whenCiPasses`: approved while CI runs, `approved: true`. */
export async function mergePr(mapId: string, nodeId: string, input: { expectedHeadSha: string; method?: string; whenCiPasses?: boolean }): Promise<MergePrResult> {
  try {
    return await request<MergePrResult>(`/api/maps/${mapId}/nodes/${nodeId}/pr/merge`, { method: 'POST', body: JSON.stringify(input) });
  } catch (err) {
    if (err instanceof ApiError && err.status === 409 && err.code) {
      return { merged: false, code: err.code as Extract<MergePrResult, { code: string }>['code'], message: err.message };
    }
    throw err;
  }
}

/** prs_waiting: one map, a fleet, or every map the key can view. */
export function prsWaiting(scope: { mapId?: string; fleetId?: string }): Promise<PrsWaitingList> {
  const base = scope.mapId ? `/api/maps/${scope.mapId}` : scope.fleetId ? `/api/fleets/${scope.fleetId}` : '/api';
  return request<PrsWaitingList>(`${base}/prs/waiting`);
}

/** Release a parked ticket back into the queue (clear_blocker). */
export interface UnblockNodeResultApi {
  node: { id: string; text: string; status: string | null; claimedBySession: string | null };
  statusReset: boolean;
  /** Set when the `blocked` label could not be taken off the linked issue (#622). */
  labelError?: string;
}

export async function unblockNode(mapId: string, nodeId: string): Promise<UnblockNodeResultApi> {
  const res = await request<UnblockNodeResultApi>(`/api/maps/${mapId}/nodes/${nodeId}/unblock`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
  return {
    node: { id: res.node.id, text: res.node.text, status: res.node.status, claimedBySession: res.node.claimedBySession ?? null },
    statusReset: res.statusReset,
    ...(res.labelError ? { labelError: res.labelError } : {}),
  };
}

/** flag_blocker with a kind (`POST /api/maps/:id/nodes/:nodeId/flag-blocker`). */
export function flagBlocker(mapId: string, nodeId: string, input: FlagBlockerInput): Promise<FlagBlockerResult> {
  return request<FlagBlockerResult>(`/api/maps/${mapId}/nodes/${nodeId}/flag-blocker`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

// ── Attachments ───────────────────────────────────────────────────

export function addAttachment(
  mapId: string,
  nodeId: string,
  input: { kind: 'file' | 'link'; url: string; title?: string; mimeType?: string | null; sizeBytes?: number | null },
): Promise<NodeWithComputed> {
  return request<NodeWithComputed>(`/api/maps/${mapId}/nodes/${nodeId}/attachments`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function attachFile(
  mapId: string,
  nodeId: string,
  file: { filename: string; contentType?: string; contentBase64: string },
): Promise<NodeWithComputed> {
  return request<NodeWithComputed>(`/api/maps/${mapId}/nodes/${nodeId}/attachments/file`, {
    method: 'POST',
    body: JSON.stringify(file),
  });
}

export function removeAttachment(
  mapId: string,
  nodeId: string,
  attachmentId: string,
): Promise<NodeWithComputed> {
  return request<NodeWithComputed>(
    `/api/maps/${mapId}/nodes/${nodeId}/attachments/${encodeURIComponent(attachmentId)}`,
    { method: 'DELETE' },
  );
}

export function readAttachment(
  mapId: string,
  nodeId: string,
  attachmentId: string,
  opts: ReadAttachmentOptions = {},
): Promise<AttachmentText> {
  const q = new URLSearchParams();
  if (opts.offset != null) q.set('offset', String(opts.offset));
  if (opts.limit != null) q.set('limit', String(opts.limit));
  const qs = q.size > 0 ? `?${q}` : '';
  return request<AttachmentText>(
    `/api/maps/${mapId}/nodes/${nodeId}/attachments/${encodeURIComponent(attachmentId)}/text${qs}`,
  );
}

// ── Repo docs (#550) ─────────────────────────────────────────────

export function listRepoDocs(mapId: string): Promise<RepoDocsList> {
  return request<RepoDocsList>(`/api/maps/${mapId}/docs`);
}

export function readRepoDoc(mapId: string, path: string): Promise<RepoDocText> {
  return request<RepoDocText>(`/api/maps/${mapId}/docs/file?path=${encodeURIComponent(path)}`);
}

export function getReaderVisibility(mapId: string): Promise<ReaderVisibilityView> {
  return request<ReaderVisibilityView>(`/api/maps/${mapId}/docs/visibility`);
}

export function setReaderVisibility(mapId: string, setting: ReaderVisibility | null): Promise<ReaderVisibilityView> {
  return request<ReaderVisibilityView>(`/api/maps/${mapId}/docs/visibility`, { method: 'PUT', body: JSON.stringify(setting) });
}

export function readRepoFile(mapId: string, path: string, opts: ReadRepoFileOptions = {}): Promise<RepoFilePage> {
  const q = new URLSearchParams({ path });
  if (opts.offset !== undefined) q.set('offset', String(opts.offset));
  if (opts.limit !== undefined) q.set('limit', String(opts.limit));
  return request<RepoFilePage>(`/api/maps/${mapId}/repo/file?${q}`);
}

export function searchRepo(mapId: string, query: string, pathGlob?: string): Promise<RepoSearchResult> {
  const q = new URLSearchParams({ q: query });
  if (pathGlob) q.set('pathGlob', pathGlob);
  return request<RepoSearchResult>(`/api/maps/${mapId}/repo/search?${q}`);
}

export function listDocDriftRuns(mapId: string, limit?: number): Promise<{ runs: DocDriftRun[]; running: boolean }> {
  return request<{ runs: DocDriftRun[]; running: boolean }>(`/api/maps/${mapId}/doc-drift/runs${limit !== undefined ? `?limit=${limit}` : ''}`);
}

export async function runDocDriftNow(mapId: string): Promise<void> {
  await request<{ started: true }>(`/api/maps/${mapId}/doc-drift/runs`, { method: 'POST', body: '{}' });
}

export async function researchPriorArt(mapId: string, nodeId: string, hint?: string): Promise<PriorArtRunView> {
  const res = await request<{ run: PriorArtRunView }>(`/api/maps/${mapId}/nodes/${nodeId}/prior-art`, {
    method: 'POST',
    body: JSON.stringify(hint ? { hint } : {}),
  });
  return res.run;
}

export async function priorArtStatus(mapId: string, nodeId: string): Promise<PriorArtRunView | null> {
  const res = await request<{ run: PriorArtRunView | null }>(`/api/maps/${mapId}/nodes/${nodeId}/prior-art`);
  return res.run;
}

export function proposeRepoDocEdit(mapId: string, input: ProposeDocEditInput): Promise<ProposeDocEditResult> {
  return request<ProposeDocEditResult>(`/api/maps/${mapId}/docs/propose`, { method: 'POST', body: JSON.stringify(input) });
}

export function conflictScan(
  mapId: string,
  candidateNodeId?: string,
): Promise<ConflictScanResultApi> {
  // Empty/whitespace candidate = map-wide sweep (agents pass '' for "none").
  const candidate = candidateNodeId?.trim();
  return request<ConflictScanResultApi>(
    !candidate
      ? `/api/maps/${mapId}/conflict-scan`
      : `/api/maps/${mapId}/nodes/${candidate}/conflict-scan`,
  );
}

// ── Closed-issue audit (premature-close backfill) ────────────────

export interface ClosedIssueAuditFindingApi {
  externalId: string;
  issueNumber: number;
  title: string;
  url: string;
  verdict:
    | 'unbacked'
    | 'backed_by_pr'
    | 'backed_by_commit'
    | 'no_closing_pr'
    | 'skipped'
    | 'error';
  closedAt: string | null;
  closedBy: string | null;
  mergeCommitSha: string | null;
  closingPrs: number[];
  nodeId: string | null;
  reopened: boolean;
  error?: string;
}

export interface ClosedIssueAuditResultApi {
  repo: string;
  dryRun: boolean;
  inspected: number;
  unbacked: number;
  noClosingPr: number;
  reopened: number;
  truncated: boolean;
  findings: ClosedIssueAuditFindingApi[];
}

export function auditClosedIssues(
  mapId: string,
  opts: { dryRun?: boolean; closedBy?: string; since?: string; limit?: number },
): Promise<ClosedIssueAuditResultApi> {
  // `dryRun: true` is FORCED here, not defaulted.
  //
  // `requireAdmin` on the server route deliberately rejects API-key
  // auth, but the HTTP-MCP route mints a loopback session JWT from the
  // caller's `mb_…` key — so everything reaching the server through MCP
  // arrives looking like a session and passes that check. A leaked API
  // key must not be able to reopen every ticket in a repo through a
  // single tool call. The MCP surface therefore reports; the write mode
  // lives on the REST route behind a real admin session.
  const { dryRun: _ignored, ...rest } = opts;
  return request<ClosedIssueAuditResultApi>(
    `/api/maps/${mapId}/github/audit-closed-issues`,
    {
      method: 'POST',
      body: JSON.stringify({ ...rest, dryRun: true }),
    },
  );
}

// ── Outgoing webhooks ──────────────────────────────────────────────

export async function listWebhooks(mapId: string): Promise<WebhookSubscription[]> {
  return (await request<{ webhooks: WebhookSubscription[] }>(`/api/maps/${mapId}/webhooks`)).webhooks;
}

export async function webhookStats(mapId: string): Promise<WebhookEventStat[]> {
  return (await request<{ stats: WebhookEventStat[] }>(`/api/maps/${mapId}/webhooks/stats`)).stats;
}

export async function createWebhook(mapId: string, input: CreateWebhookInput): Promise<WebhookSubscription & { secret: string }> {
  const res = await request<{ webhook: WebhookSubscription & { secret: string } }>(`/api/maps/${mapId}/webhooks`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.webhook;
}

export async function updateWebhook(mapId: string, webhookId: string, patch: UpdateWebhookInput): Promise<WebhookSubscription> {
  const res = await request<{ webhook: WebhookSubscription }>(`/api/maps/${mapId}/webhooks/${encodeURIComponent(webhookId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
  return res.webhook;
}

export function deleteWebhook(mapId: string, webhookId: string): Promise<{ deleted: boolean; id: string }> {
  return request(`/api/maps/${mapId}/webhooks/${encodeURIComponent(webhookId)}`, { method: 'DELETE' });
}

export function pingWebhook(mapId: string, webhookId: string): Promise<WebhookPingResult> {
  return request(`/api/maps/${mapId}/webhooks/${encodeURIComponent(webhookId)}/ping`, { method: 'POST' });
}

// ── Comments / notes to the agent (claude-fleet#92) ────────────────

export function addComment(mapId: string, nodeId: string, input: { text: string; kind?: CommentKind }): Promise<NodeComment> {
  return request<NodeComment>(`/api/maps/${mapId}/nodes/${nodeId}/comments`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function listComments(mapId: string, nodeId: string, opts: { kind?: CommentKind; since?: string } = {}): Promise<NodeComment[]> {
  const params = new URLSearchParams();
  if (opts.kind) params.set('kind', opts.kind);
  if (opts.since) params.set('since', opts.since);
  const qs = params.toString();
  return request<NodeComment[]>(`/api/maps/${mapId}/nodes/${nodeId}/comments${qs ? `?${qs}` : ''}`);
}

export function ackFleetNote(mapId: string, nodeId: string, commentId: string, deliveredAt?: string): Promise<NodeComment> {
  return request<NodeComment>(`/api/maps/${mapId}/nodes/${nodeId}/comments/${commentId}`, {
    method: 'PATCH',
    body: JSON.stringify(deliveredAt ? { deliveredAt } : {}),
  });
}

export function withdrawFleetNote(mapId: string, nodeId: string, commentId: string): Promise<NodeComment> {
  return request<NodeComment>(`/api/maps/${mapId}/nodes/${nodeId}/comments/${commentId}/withdraw`, { method: 'POST' });
}

// ── Decisions (Onboarding 4/6) ──────────────────────────────────

export async function listDecisions(mapId: string, opts: { query?: string; docPath?: string } = {}): Promise<DecisionEntry[]> {
  const qs = new URLSearchParams();
  if (opts.query) qs.set('q', opts.query);
  if (opts.docPath) qs.set('docPath', opts.docPath);
  const tail = qs.toString();
  return (await request<{ items: DecisionEntry[] }>(`/api/maps/${mapId}/decisions${tail ? `?${tail}` : ''}`)).items;
}

// ── People (Onboarding 6/6) ─────────────────────────────────────

export function listPeople(mapId: string): Promise<PeoplePage> {
  return request<PeoplePage>(`/api/maps/${mapId}/people`);
}

export function setMyPeopleEntry(mapId: string, input: PersonProfileInput): Promise<PersonProfile> {
  return request<PersonProfile>(`/api/maps/${mapId}/people/me`, { method: 'PUT', body: JSON.stringify(input) });
}

/** My page 1/7: mark a member as the map's idea-giver (admin). */
export function setIdeaGiver(mapId: string, userId: string, ideaGiver: boolean): Promise<{ mapId: string; userId: string; ideaGiver: boolean }> {
  return request(`/api/maps/${mapId}/permissions/${encodeURIComponent(userId)}/idea-giver`, { method: 'PUT', body: JSON.stringify({ ideaGiver }) });
}

/** My page 3/7: name the member the map's external documents came from (admin). */
export function setExternalDocsSource(mapId: string, userId: string, externalDocsSource: boolean): Promise<{ mapId: string; userId: string; externalDocsSource: boolean }> {
  return request(`/api/maps/${mapId}/permissions/${encodeURIComponent(userId)}/external-docs-source`, { method: 'PUT', body: JSON.stringify({ externalDocsSource }) });
}

/** My page 3/7: the "Credit ideas" AI pass for one person (admin). */
export function proposeIdeaCredits(mapId: string, userId: string): Promise<IdeaCreditProposals> {
  return request(`/api/maps/${mapId}/people/${encodeURIComponent(userId)}/credit-ideas/propose`, { method: 'POST', body: JSON.stringify({}) });
}

/** My page 3/7: credit the confirmed nodes to the person (admin). */
export function creditIdeas(mapId: string, userId: string, nodeIds: string[]): Promise<IdeaCreditResult> {
  return request(`/api/maps/${mapId}/people/${encodeURIComponent(userId)}/credit-ideas`, { method: 'POST', body: JSON.stringify({ nodeIds }) });
}

/** My page 4/7: AI drafts of the "built differently" line (admin). */
export function draftOutcomeNotes(mapId: string, userId?: string): Promise<OutcomeDraftRun> {
  return request(`/api/maps/${mapId}/outcome-drafts/run`, { method: 'POST', body: JSON.stringify(userId ? { userId } : {}) });
}

/** My page 4/7: the AI-drafted outcome notes waiting for the owner (admin). */
export async function listOutcomeDrafts(mapId: string): Promise<OutcomeDraft[]> {
  return (await request<{ drafts: OutcomeDraft[] }>(`/api/maps/${mapId}/outcome-drafts`)).drafts;
}
