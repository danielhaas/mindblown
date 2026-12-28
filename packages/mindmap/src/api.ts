import type { WikiAnswerDecision, WikiAnswerDecisionInput, WikiQuestion, WikiQuestionAnswerInput, WikiQuestionForMe, WikiQuestionList } from '@mindblown/core';
import type {
  DecideProposalsInput,
  DecideProposalsResult,
  ShowcaseDraftReadiness,
  DocsFillReadiness,
  DocsFillStart,
  WikiSetupStatus,
  WikiSetupStepId,
  WikiCitationHit,
  CommentKind,
  LeaveRange,
  FlagBlockerKind,
  SessionTicket,
  Node,
  MindMap,
  Cycle,
  Version,
  ScheduledNode,
  CriticalPathResult,
  RequirementGate,
  RequirementStage,
  FleetRollup,
  FleetTickPayload,
  AgentOutput,
  AskRow,
  AskCounts,
  AskDocumentMeta,
  AskAnswerInput,
  AskWritePlan,
  AskRouteView,
  AskStep,
  AskSuggestResult,
  AskHelpItem,
  AskStatus,
  FleetJournal,
  FleetWithMaps,
  ProductWithMaps,
  ProductOverview,
  StalledLeaf,
  TrustPolicy,
  NodeApproval,
  PendingApprovalList,
  OpenProposalList,
  ProposalMergeTarget,
  DecideProposalInput,
  Proposal,
  DecisionList,
  PeoplePage,
  IdeaCreditProposals,
  IdeaCreditResult,
  PersonProfile,
  PersonProfileInput,
  ProposalDetail,
  NodeComment as ProposalComment,
  ProposeInput,
  ProposalDraftInput,
  ProposalDraftResult,
  ProposalPlusOneInput,
  ProposalPlusOneResult,
  ReporterCheckList,
  DeployedResult,
  ApproveInput,
  ApprovalAiNote,
  RejectInput,
  MisfiledRepo,
  WebhookEventStat,
  WebhookEvent,
  WebhookSubscription,
  SlackSettings,
  SuggestionList,
  SuggestionDismissal,
  SuggestionActResult,
  MapSetupView,
  PersonSetupView,
  Showcase,
  ShowcaseView,
  ShowcaseDive,
  ShowcaseDiveOpenResult,
  ShowcaseSource,
  ShowcaseAudience,
  ShowcaseChapter,
  ShowcaseChapterInput,
  ShowcaseDecisionInput,
  ShowcaseReview,
  ShowcaseSuggestion,
  ShowcaseChangeRequest,
  ShowcaseWrongCheck,
  ShowcaseWrongCheckInput,
  ShowcaseWrongInput,
  ShowcaseWrongOutcome,
  DocChange,
} from '@mindblown/core';
import type { ClaudeRefusalView, DocDriftRun, ForeignPredecessor } from '@mindblown/core';
import type { ProductAskAnswer, ProductAskInfo, ProductAskMap, ReaderAsk, ReaderAskDocs } from '@mindblown/core';
import type { MyIdeaRow, OutcomeDraft, OutcomeDraftRun } from '@mindblown/core';
import type { ProductWiki, ProductWikiSearch, WikiBookmark, WikiOverlapDecision, WikiOverlapDraft, WikiOverlaps, WikiPageRef, WikiTopic, WikiTopicSuggestion } from '@mindblown/core';
import type { DocPrDecision, WaitingDocChange, WaitingDocPrList, WaitingDocText } from '@mindblown/core';
import type { AskDiscussProposal, AskRecheck } from '@mindblown/core';
import type { MergePrResult, MergeReview, PrDiscussProposal, PrSummary, PrsWaitingList } from '@mindblown/core';
import { cachedResponse, clearApiCache, markOffline, markOnline, saveResponse } from './offline.js';
import { showToast } from './toast.js';
import { exitViewAs, getViewAs, type ViewAsSession } from './viewAs.js';
import { wikiOpening } from './wikiStart.js';

// Empty = same origin. In dev, Vite proxies `/api` and `/ws` to the server
// (see vite.config.ts); in production UI and API sit behind the same host
// anyway. The former default `http://localhost:3001` only worked when the
// browser ran on the same machine as the server — from any other machine it
// pointed at that machine's own localhost. If the API lives elsewhere, set
// VITE_API_URL explicitly.
const BASE_URL: string = import.meta.env.VITE_API_URL ?? '';

// ── Token helpers ────────────────────────────────────────────────

const TOKEN_KEY = 'mindblown_token';

/** This tab's credential: the "view as" session when there is one, else the sign-in. */
export function getToken(): string | null {
  return getViewAs()?.token ?? localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string): void {
  clearApiCache();
  localStorage.setItem(TOKEN_KEY, token);
}

export function clearToken(): void {
  // Signing out while viewing as someone ends that, not the admin's own sign-in.
  if (getViewAs()) return exitViewAs();
  clearApiCache();
  localStorage.removeItem(TOKEN_KEY);
}

// ── Types ────────────────────────────────────────────────────────

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  avatarUrl?: string | null;
  isAdmin?: boolean;
  createdAt?: string;
}

export type RegistrationMode = 'open' | 'invite_only' | 'allowlist';

export interface RegistrationPolicy {
  mode: RegistrationMode;
  allowlist: string[];
}

export function getRegistrationPolicy(): Promise<RegistrationPolicy> {
  return request('/api/system/registration-policy');
}

export function setRegistrationPolicy(policy: RegistrationPolicy): Promise<RegistrationPolicy> {
  return request('/api/system/registration-policy', {
    method: 'PUT',
    body: JSON.stringify(policy),
  });
}

export interface ViewAsPerson {
  id: string;
  name: string;
  email: string;
}

/** Admin-only: the people an admin may view the app as. */
export function listViewAsPeople(): Promise<{ people: ViewAsPerson[] }> {
  return request('/api/system/view-as');
}

/** Admin-only: a 30-minute read-only session as that person. */
export function startViewAs(userId: string): Promise<ViewAsSession> {
  return request('/api/system/view-as', { method: 'POST', body: JSON.stringify({ userId }) });
}

export function createLongLivedToken(): Promise<{ token: string }> {
  return request('/api/auth/long-lived-token', { method: 'POST' });
}

// ── API Keys (HTTP MCP, headless clients) ───────────────────────

export interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
}

export interface CreatedApiKey {
  id: string;
  name: string;
  key: string; // plaintext — shown ONCE
  prefix: string;
  createdAt: string;
  expiresAt: string | null;
}

export function listApiKeys(): Promise<{ keys: ApiKey[] }> {
  return request('/api/api-keys');
}

export function createApiKey(name: string, expiresInDays?: number): Promise<CreatedApiKey> {
  return request('/api/api-keys', {
    method: 'POST',
    body: JSON.stringify({ name, expiresInDays }),
  });
}

export function revokeApiKey(id: string): Promise<void> {
  return request(`/api/api-keys/${id}`, { method: 'DELETE' });
}

export interface FeedbackTicketResponse {
  success: boolean;
  issueNumber: number;
  url: string;
}

export function submitFeedbackTicket(input: {
  title: string;
  description: string;
  page: string;
}): Promise<FeedbackTicketResponse> {
  return request('/api/feedback/ticket', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export interface AuthResponse {
  user: AuthUser;
  token: string;
}

export interface Comment {
  id: string;
  nodeId: string;
  userId: string;
  userName?: string;
  text: string;
  /** 'fleet-note' = a note to the fleet agent running the ticket (claude-fleet#92). Absent from older servers. */
  kind?: CommentKind;
  /** fleet-note: when the worker picked it up; null until then. */
  deliveredAt?: string | null;
  /** fleet-note: withdrawn by a person with edit — it no longer holds the PR. Absent from older servers. */
  withdrawnAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Permission {
  id: string;
  mapId: string;
  userId: string;
  userName?: string;
  userEmail?: string;
  permission: 'view' | 'edit' | 'admin';
  /** Onboarding 1/6: the role named in the invite ("Contributor") — display only. */
  roleLabel?: string | null;
  /** My page 1/7: the map opens on My page for them (a landing default, not access). */
  ideaGiver?: boolean;
  /** My page 3/7: the map's external documents came from them (one per map). */
  externalDocsSource?: boolean;
  /** 'fleet' = a fleet's service user (#481). */
  userKind?: 'person' | 'fleet';
  isOwner?: boolean;
}

export interface PendingInvite {
  id: string;
  mapId: string;
  email: string;
  permission: string;
  roleLabel?: string | null;
  invitedBy: string;
  createdAt: string;
  pending: true;
}

export interface PermissionsResponse {
  permissions: Permission[];
  pendingInvites: PendingInvite[];
}

export interface GitHubIssueStatus {
  externalId: string;
  url?: string;
  state?: string;
  title?: string;
  labels?: string[];
  assignees?: string[];
  updatedAt?: string;
  error?: string;
}

export interface GitHubStatusResponse {
  linked: boolean;
  issues: GitHubIssueStatus[];
  status?: string;
}

export interface MapSummary extends MindMap {
  computedProgress: number;
  healthSignal: string;
}

export interface NodeWithComputed extends Node {
  computedEffort: number;
  computedProgress: number;
  healthSignal: string;
}

export interface MapDetail {
  map: MindMap;
  nodes: NodeWithComputed[];
  /** Dependency targets in another map of the product (Products 5/7); absent when none. */
  foreignPredecessors?: ForeignPredecessor[];
}

// ── Helpers ──────────────────────────────────────────────────────

/**
 * Fired on `window` after every successful write (POST/PUT/PATCH/DELETE):
 * a setting saved in any Settings panel, a node edited. Lists derived from
 * that state (the setup catalogue) refetch on it instead of each panel
 * having to announce its own saves.
 */
export const API_WRITE_EVENT = 'mindblown:api-write';

function notifyApiWrite(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(API_WRITE_EVENT));
}

/** Same refusal within this window = one toast (a burst of optimistic writes). */
const REFUSED_DEDUPE_MS = 3000;
let lastRefused: { text: string; at: number } | null = null;

/**
 * A write the server refused for lack of permission (403) says so on screen —
 * every one, whichever panel sent it. Optimistic edits roll back silently in
 * the store; without this the person believes the change (or the comment) was
 * saved.
 */
export function announceWriteRefused(serverMessage: string | undefined): void {
  const why = (serverMessage ?? '').trim().replace(/\.$/, '');
  const text = why ? `Not saved — ${why.charAt(0).toLowerCase()}${why.slice(1)}.` : 'Not saved — you may not change this.';
  const now = Date.now();
  if (lastRefused && lastRefused.text === text && now - lastRefused.at < REFUSED_DEDUPE_MS) return;
  lastRefused = { text, at: now };
  showToast(text, undefined, { warn: true });
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getToken();
  const headers: Record<string, string> = {
    ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
    ...(init?.headers as Record<string, string> ?? {}),
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const url = `${BASE_URL}${path}`;
  const isGet = (init?.method ?? 'GET').toUpperCase() === 'GET';
  // The offline copies are shared by every tab and belong to the signed-in
  // user: a "view as" tab neither reads nor fills them.
  const viewAs = getViewAs() !== null;
  let res: Response;
  try {
    // A write may have changed what a running read returns: the next read asks again.
    res = await (isGet ? fetch(url, { ...init, headers }) : fetch(url, { ...init, headers }).finally(dropSharedReads));
  } catch (err) {
    // No response at all: serve the last copy of a read, read-only (#572).
    if (err instanceof TypeError) {
      const hit = isGet && !viewAs ? await cachedResponse(url) : null;
      markOffline(hit?.cachedAt);
      if (hit) return hit.data as T;
    }
    throw err;
  }
  markOnline();
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    if (viewAs && res.status === 401 && getViewAs()) exitViewAs(); // the 30 minutes are over
    if (!isGet && res.status === 403) announceWriteRefused(body?.error?.message);
    throw new ApiError(
      res.status,
      body?.error?.message ?? res.statusText,
      body?.error?.code,
      body?.error,
    );
  }
  if (!isGet) notifyApiWrite();
  if (res.status === 204) return undefined as unknown as T;
  const data = await res.json();
  if (isGet && !viewAs) void saveResponse(url, data);
  return data;
}

/** Reads on their way, by path: who asks for the same thing meanwhile gets the same answer. */
const running = new Map<string, Promise<unknown>>();

/**
 * From here on a read asks the server again instead of joining one already
 * on its way. After every write, and when the server says something changed.
 */
export function dropSharedReads(): void {
  running.clear();
}

/** A GET that several places ask for at the same time: sent once. Nothing is kept once it is answered or failed. */
function sharedGet<T>(path: string, send: () => Promise<T> = () => request<T>(path)): Promise<T> {
  const known = running.get(path);
  if (known) return known as Promise<T>;
  const read = send().finally(() => {
    if (running.get(path) === read) running.delete(path);
  });
  running.set(path, read);
  return read;
}

/** A GET the wiki's first page does not need: while the wiki opens, it is sent once the page shows (wikiStart.ts). */
function laterGet<T>(path: string): Promise<T> {
  const shown = wikiOpening();
  return sharedGet<T>(path, shown ? () => shown.then(() => request<T>(path)) : undefined);
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
    /** Full error object from the server — carries extras like the current
     *  node on REVISION_CONFLICT. */
    public details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

// ── Auth ─────────────────────────────────────────────────────────

export function login(email: string, password: string): Promise<AuthResponse> {
  return request<AuthResponse>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
}

export function register(email: string, password: string, name: string): Promise<AuthResponse> {
  return request<AuthResponse>('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({ email, password, name }),
  });
}

export function getMe(): Promise<AuthUser> {
  return request<AuthUser>('/api/auth/me');
}

/**
 * Every session issued before the change ends with it (#315), this one
 * included — the answer carries a fresh session token, stored here.
 */
export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  const { token } = await request<{ token: string }>('/api/auth/change-password', {
    method: 'POST',
    body: JSON.stringify({ currentPassword, newPassword }),
  });
  setToken(token);
}

/** The daily mail with open questions (#597): the signed-in person's switch. */
export function getDigestMail(): Promise<{ enabled: boolean }> {
  return request<{ enabled: boolean }>('/api/me/digest-mail');
}

export function setDigestMail(enabled: boolean): Promise<{ enabled: boolean }> {
  return request<{ enabled: boolean }>('/api/me/digest-mail', {
    method: 'PUT',
    body: JSON.stringify({ enabled }),
  });
}

/** The weekly "what changed" message (Onboarding 5/6). */
export interface MyWeeklyMap {
  mapId: string;
  mapName: string;
  mapEnabled: boolean;
  weekday: number;
  enabled: boolean;
  /** Where it goes now: a Slack DM or mail; null = neither reaches the person. */
  channel?: 'slack' | 'mail' | null;
  /** My page 7/7: the person is this map's idea-giver — they get the short mail too. */
  ideaGiver?: boolean;
  /** Their switch for that short mail. */
  ideaMail?: boolean;
}

export function getMyWeekly(): Promise<{ maps: MyWeeklyMap[] }> {
  return request<{ maps: MyWeeklyMap[] }>('/api/me/weekly-digest');
}

export function setMyWeekly(mapId: string, enabled: boolean): Promise<{ mapId: string; enabled: boolean }> {
  return request<{ mapId: string; enabled: boolean }>(`/api/me/weekly-digest/${mapId}`, {
    method: 'PUT',
    body: JSON.stringify({ enabled }),
  });
}

/** My page 7/7: the idea-giver's short mail, on or off for one map. */
export function setMyIdeaMail(mapId: string, ideaMail: boolean): Promise<{ mapId: string; ideaMail: boolean }> {
  return request<{ mapId: string; ideaMail: boolean }>(`/api/me/weekly-digest/${mapId}`, {
    method: 'PUT',
    body: JSON.stringify({ ideaMail }),
  });
}

export interface IdeaMailPreview {
  optedOut: boolean;
  wouldSend: boolean;
  subject: string;
  text: string;
  html: string;
}

/** The idea-giver's short mail as it would go now (yourself only). */
export function previewMyIdeaMail(mapId: string): Promise<IdeaMailPreview> {
  return request<IdeaMailPreview>(`/api/maps/${mapId}/idea-mail/preview`);
}

export interface MapWeekly {
  enabled: boolean;
  weekday: number;
  canManage?: boolean;
  members?: Array<{ userId: string; name: string; permission: 'view' | 'edit' | 'admin'; optedOut: boolean }>;
}

export function getMapWeekly(mapId: string): Promise<MapWeekly> {
  return request<MapWeekly>(`/api/maps/${mapId}/weekly-digest`);
}

export function setMapWeekly(mapId: string, patch: { enabled?: boolean; weekday?: number }): Promise<MapWeekly> {
  return request<MapWeekly>(`/api/maps/${mapId}/weekly-digest`, { method: 'PUT', body: JSON.stringify(patch) });
}

export interface WeeklyPreview {
  userId: string;
  mapEnabled: boolean;
  weekday: number;
  optedOut: boolean;
  channel: 'slack' | 'mail' | null;
  wouldSend: boolean;
  subject: string;
  text: string;
  html: string;
}

export function previewMapWeekly(mapId: string, userId?: string): Promise<WeeklyPreview> {
  const q = userId ? `?userId=${encodeURIComponent(userId)}` : '';
  return request<WeeklyPreview>(`/api/maps/${mapId}/weekly-digest/preview${q}`);
}

/** Slack DMs (#690): the signed-in person's link and muted maps. */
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

export function adminResetPassword(email: string): Promise<{ email: string; tempPassword: string }> {
  return request<{ email: string; tempPassword: string }>('/api/system/reset-password', {
    method: 'POST',
    body: JSON.stringify({ email }),
  });
}

// ── Comments ────────────────────────────────────────────────────

export function fetchComments(mapId: string, nodeId: string, kind?: CommentKind): Promise<Comment[]> {
  return request<Comment[]>(`/api/maps/${mapId}/nodes/${nodeId}/comments${kind ? `?kind=${kind}` : ''}`);
}

export function createComment(mapId: string, nodeId: string, text: string, kind?: CommentKind): Promise<Comment> {
  return request<Comment>(`/api/maps/${mapId}/nodes/${nodeId}/comments`, {
    method: 'POST',
    body: JSON.stringify(kind ? { text, kind } : { text }),
  });
}

/** Withdraw a note to the agent (edit on the map): ends its hold on the ticket's PR. */
export function withdrawFleetNote(mapId: string, nodeId: string, commentId: string): Promise<Comment> {
  return request<Comment>(`/api/maps/${mapId}/nodes/${nodeId}/comments/${commentId}/withdraw`, { method: 'POST' });
}

export function updateComment(commentId: string, text: string): Promise<Comment> {
  return request<Comment>(`/api/comments/${commentId}`, {
    method: 'PUT',
    body: JSON.stringify({ text }),
  });
}

export function deleteComment(commentId: string): Promise<void> {
  return request<void>(`/api/comments/${commentId}`, {
    method: 'DELETE',
  });
}

// ── Permissions / Sharing ───────────────────────────────────────

export function fetchPermissions(mapId: string): Promise<PermissionsResponse> {
  return request<PermissionsResponse>(`/api/maps/${mapId}/permissions`);
}

export interface MapMember {
  userId: string;
  name: string;
  /** Only for the map's admins, and on the caller's own row. */
  email?: string;
  permission: 'view' | 'edit' | 'admin';
  /** The role named in the invite ("Contributor") — display only. */
  roleLabel?: string | null;
  /** 'fleet' = a fleet's service user (#481). */
  kind?: 'person' | 'fleet';
}

/**
 * People who can be assigned work on this map. Unlike fetchPermissions,
 * readable by anyone with view access — the assignee picker needs the
 * candidate list without exposing the sharing surface.
 */
export function fetchMapMembers(mapId: string): Promise<{ members: MapMember[] }> {
  return sharedGet<{ members: MapMember[] }>(`/api/maps/${mapId}/members`);
}

/** Onboarding 1/6: the role named to the invitee (display only) and a personal line for the mail. */
export interface InviteExtras {
  roleLabel?: string | null;
  note?: string | null;
}

export function shareMap(mapId: string, email: string, permission: string, extras: InviteExtras = {}): Promise<Permission | PendingInvite> {
  return request<Permission | PendingInvite>(`/api/maps/${mapId}/share`, {
    method: 'POST',
    body: JSON.stringify({ email, permission, ...extras }),
  });
}

/** Someone from a map the caller administers, to invite here (#847). */
export interface ShareSuggestion {
  userId: string;
  name: string;
  email: string;
  fromMap: string;
}

/** People from the caller's other maps for the Share dialog (#847); admins of the map only. */
export function fetchShareSuggestions(mapId: string): Promise<{ people: ShareSuggestion[] }> {
  return request<{ people: ShareSuggestion[] }>(`/api/maps/${mapId}/share-suggestions`);
}

/** The signed-in person's own membership on a map (Onboarding 1/6). */
export interface MyMapAccess {
  permission: 'view' | 'edit' | 'admin' | null;
  roleLabel: string | null;
  invitedByName: string | null;
  /** True until they dismiss the one-line welcome — only for people someone invited. */
  welcome: boolean;
  /** My page 1/7: the owner marked them as idea-giver — the map lands on My page. */
  ideaGiver?: boolean;
}

export function fetchMyMapAccess(mapId: string): Promise<MyMapAccess> {
  return sharedGet<MyMapAccess>(`/api/maps/${mapId}/access`);
}

export function markWelcomeSeen(mapId: string): Promise<void> {
  return request<void>(`/api/maps/${mapId}/access/welcome-seen`, { method: 'POST' });
}

/** My page 1/7: mark a member as the map's idea-giver (admins). */
export function setIdeaGiver(mapId: string, userId: string, ideaGiver: boolean): Promise<{ mapId: string; userId: string; ideaGiver: boolean }> {
  return request(`/api/maps/${mapId}/permissions/${encodeURIComponent(userId)}/idea-giver`, {
    method: 'PUT',
    body: JSON.stringify({ ideaGiver }),
  });
}

/** My page 3/7: name the member the map's external documents came from (admins; one per map). */
export function setExternalDocsSource(mapId: string, userId: string, externalDocsSource: boolean): Promise<{ mapId: string; userId: string; externalDocsSource: boolean }> {
  return request(`/api/maps/${mapId}/permissions/${encodeURIComponent(userId)}/external-docs-source`, {
    method: 'PUT',
    body: JSON.stringify({ externalDocsSource }),
  });
}

/** My page 3/7: the "Credit ideas" AI pass for one person (admins). Writes nothing. */
export function proposeIdeaCredits(mapId: string, userId: string): Promise<IdeaCreditProposals> {
  return request(`/api/maps/${mapId}/people/${encodeURIComponent(userId)}/credit-ideas/propose`, { method: 'POST', body: JSON.stringify({}) });
}

/** My page 3/7: credit the confirmed nodes to the person, in one go (admins). */
export function creditIdeas(mapId: string, userId: string, nodeIds: string[]): Promise<IdeaCreditResult> {
  return request(`/api/maps/${mapId}/people/${encodeURIComponent(userId)}/credit-ideas`, { method: 'POST', body: JSON.stringify({ nodeIds }) });
}

export function revokePermission(mapId: string, userId: string): Promise<void> {
  return request<void>(`/api/maps/${mapId}/permissions/${userId}`, {
    method: 'DELETE',
  });
}

export function revokePendingInvite(mapId: string, email: string): Promise<void> {
  return request<void>(`/api/maps/${mapId}/invites/${encodeURIComponent(email)}`, {
    method: 'DELETE',
  });
}

export function generatePublicLink(mapId: string): Promise<{ publicToken: string }> {
  return request<{ publicToken: string }>(`/api/maps/${mapId}/public-link`, {
    method: 'POST',
  });
}

// ── GitHub App Integration ──────────────────────────────────────

export interface GitHubInstallStatus {
  connected: boolean;
  identity: {
    githubLogin: string;
    avatarUrl: string | null;
    githubUserId: string;
  } | null;
  installations: Array<{
    installationId: string;
    accountLogin: string;
    accountType: string;
  }>;
  appConfigured: boolean;
}

export interface GitHubRepoInfo {
  id: number;
  fullName: string;
  name: string;
  owner: string;
  private: boolean;
  htmlUrl: string;
  description: string | null;
}

export function getGitHubInstallUrl(): Promise<{ installUrl: string }> {
  return request('/api/auth/github/install');
}

// ── Gitea sign-in + repo picker (#369) ─────────────────────────

export interface GiteaAuthStatus {
  configured: boolean;
  instanceUrl: string | null;
  connected: boolean;
  identity: { login: string } | null;
  /** The workspace's current OAuth-bound repository, when `workspaceId` was passed. */
  binding: { repo: string; viaThisIdentity: boolean } | null;
}

export interface GiteaRepoInfo {
  id: number;
  fullName: string;
  name: string;
  owner: string;
  private: boolean;
  htmlUrl: string;
  description: string | null;
  canPush: boolean | null;
}

export function getGiteaAuthStatus(workspaceId?: string): Promise<GiteaAuthStatus> {
  const qs = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : '';
  return request(`/api/auth/gitea/status${qs}`);
}

export function getGiteaAuthorizeUrl(): Promise<{ authorizeUrl: string; instanceUrl: string }> {
  return request('/api/auth/gitea/authorize');
}

export function getGiteaRepositories(): Promise<{ instanceUrl: string; login: string; repositories: GiteaRepoInfo[] }> {
  return request('/api/integrations/gitea/repositories');
}

export function bindGiteaRepo(
  workspaceId: string,
  owner: string,
  repo: string,
  webhookSecret?: string,
  /** The map that plans this repo (#421). */
  mapId?: string,
): Promise<{ id: string; provider: string; enabled: boolean; repo: string }> {
  return request('/api/integrations/gitea/bind', {
    method: 'POST',
    body: JSON.stringify({ workspaceId, owner, repo, webhookSecret, mapId }),
  });
}

export function disconnectGitea(): Promise<{ disconnected: boolean }> {
  return request('/api/auth/gitea/disconnect', { method: 'POST' });
}

export function getGitHubInstallStatus(): Promise<GitHubInstallStatus> {
  return request('/api/auth/github/status');
}

export function getGitHubRepositories(installationId?: string): Promise<{
  installationId: string;
  repositories: GitHubRepoInfo[];
}> {
  const qs = installationId ? `?installationId=${encodeURIComponent(installationId)}` : '';
  return request(`/api/integrations/github/repositories${qs}`);
}

export interface CreatedRepo {
  fullName: string;
  owner: string;
  name: string;
  private: boolean;
  htmlUrl: string;
}

/** Create a repo with the user's own GitHub token, in one of their installations' accounts. */
export function createGitHubRepository(input: {
  installationId: string;
  name: string;
  private: boolean;
  description?: string;
}): Promise<CreatedRepo & { installationId: string; reachable: boolean; addAccessUrl?: string }> {
  return request('/api/integrations/github/repositories', { method: 'POST', body: JSON.stringify(input) });
}

/** Create a repo in the signed-in user's Gitea account. */
export function createGiteaRepository(input: { name: string; private: boolean; description?: string }): Promise<CreatedRepo> {
  return request('/api/integrations/gitea/repositories', { method: 'POST', body: JSON.stringify(input) });
}

export function disconnectGitHub(): Promise<{ disconnected: boolean }> {
  return request('/api/auth/github/disconnect', { method: 'POST' });
}

// ── GitHub Integration (legacy PAT) ────────────────────────────

export type ForgeKind = 'github' | 'gitea';

/** Self-hosted forge location; omitted for github.com. */
export interface ForgeConnectOptions {
  kind?: ForgeKind;
  /** Instance URL, e.g. `https://git.example.com` (Gitea) or a GHES API URL. */
  apiBaseUrl?: string;
  webBaseUrl?: string;
}

export function connectGitHub(
  workspaceId: string,
  token: string,
  owner: string,
  repo: string,
  webhookSecret?: string,
  forge?: ForgeConnectOptions,
  /** The map that plans this repo (#421). */
  mapId?: string,
): Promise<{ id: string; provider: string; enabled: boolean }> {
  return request(`/api/integrations/github/connect`, {
    method: 'POST',
    body: JSON.stringify({ workspaceId, token, owner, repo, webhookSecret, mapId, ...(forge ?? {}) }),
  });
}

export interface ForgeTestResult {
  ok: boolean;
  kind: ForgeKind;
  endpoint: { kind: ForgeKind; apiBaseUrl: string; webBaseUrl: string };
  fullName: string;
  defaultBranch: string;
  canPush: boolean | null;
  webhookUrl: string;
}

/** "Test connection": reads the repo with the credentials the connect form holds; stores nothing. */
export function testForgeConnection(
  token: string,
  owner: string,
  repo: string,
  forge?: ForgeConnectOptions,
): Promise<ForgeTestResult> {
  return request(`/api/integrations/forge/test`, {
    method: 'POST',
    body: JSON.stringify({ token, owner, repo, ...(forge ?? {}) }),
  });
}

/** The repo webhook of the workspace's forge binding (#386): what to configure, and whether the repo has it. */
export interface ForgeWebhookState {
  kind: string;
  repo: string;
  /** Null when the server has no PUBLIC_URL (then `readError` says so). */
  url: string | null;
  contentType: string;
  events: string[];
  secretStored: boolean;
  hook: { id: number; active: boolean; events: string[] } | null;
  missingEvents?: string[];
  /** Why the hook state is unknown: no PUBLIC_URL, or the token may not list the repo's hooks. */
  readError?: string;
}

export type ForgeWebhookSetupResult =
  | { status: 'created' | 'updated'; hookId: number; url: string; events: string[] }
  | { status: 'failed'; reason: string; hint?: string };

/** `repo` ("owner/name") picks the map's connection; a workspace holds one per repo. */
export function getForgeWebhook(workspaceId: string, repo?: string): Promise<ForgeWebhookState> {
  const q = `workspaceId=${encodeURIComponent(workspaceId)}${repo ? `&repo=${encodeURIComponent(repo)}` : ''}`;
  return request(`/api/integrations/forge/webhook?${q}`);
}

export function setUpForgeWebhook(workspaceId: string, repo?: string): Promise<ForgeWebhookSetupResult> {
  return request(`/api/integrations/forge/webhook`, {
    method: 'POST',
    body: JSON.stringify({ workspaceId, ...(repo ? { repo } : {}) }),
  });
}

export function linkGitHubIssue(
  mapId: string,
  nodeId: string,
  owner: string,
  repo: string,
  issueNumber: number,
): Promise<{ node: Node; issue: any }> {
  return request(`/api/maps/${mapId}/nodes/${nodeId}/github/link`, {
    method: 'POST',
    body: JSON.stringify({ owner, repo, issueNumber }),
  });
}

export function createGitHubIssue(
  mapId: string,
  nodeId: string,
): Promise<{ node: Node; issue: any }> {
  return request(`/api/maps/${mapId}/nodes/${nodeId}/github/create`, {
    method: 'POST',
  });
}

export function importGitHubIssues(
  mapId: string,
  createdBy: string,
  parentNodeId?: string,
): Promise<{ imported: number; nodes: Array<{ nodeId: string; issueNumber: number }> }> {
  return request(`/api/maps/${mapId}/github/import`, {
    method: 'POST',
    body: JSON.stringify({ createdBy, parentNodeId }),
  });
}

export function getGitHubStatus(mapId: string, nodeId: string): Promise<GitHubStatusResponse> {
  return request<GitHubStatusResponse>(`/api/maps/${mapId}/nodes/${nodeId}/github/status`);
}

export interface GitHubSyncOverview {
  repo: string;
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
  return request<GitHubSyncOverview>(`/api/maps/${mapId}/github/sync-overview${qs}`);
}

export interface GitHubReconcileResult {
  repo: string;
  fetched: number;
  applied: number;
  skipped: number;
  noTransition: number;
  /** Nodes auto-created in the ingest pass (issues with no linked node yet). */
  ingested: number;
  /**
   * Count of per-issue / per-inbox errors raised during the ingest pass.
   * When >0 the server deliberately does NOT bump `lastSyncedAt` so the next
   * catch-up tick will re-fetch the failed issues. Surfaced in the UI as an
   * inline warning so partial failures are observable to the operator.
   */
  ingestErrored: number;
  /**
   * Count of node-update errors hit during the state-sync loop. Same retry
   * semantics as `ingestErrored` — the next tick will retry the window.
   */
  stateSyncErrored: number;
  durationMs: number;
  since: string | null;
  error?: string;
}

export function reconcileGitHub(mapId: string): Promise<GitHubReconcileResult> {
  return request<GitHubReconcileResult>(`/api/maps/${mapId}/github/reconcile`, {
    method: 'POST',
  });
}

/** Result of a backfill ingest dry-run: candidates the server would import. */
export interface GitHubIngestDryRunResult {
  wouldImport: number;
  candidates: number[];
}

/** Result of a backfill ingest commit: nodes actually imported into the inbox. */
export interface GitHubIngestCommitResult {
  imported: number;
  capped: boolean;
  total: number;
}

/**
 * Backfill any unlinked GitHub issues (open + closed-within-30d) into
 * the map's Inbox. Dry-run first to surface the count, then commit on
 * user confirmation.
 */
export function ingestNewIssues(
  mapId: string,
  opts: { dryRun: true },
): Promise<GitHubIngestDryRunResult>;
export function ingestNewIssues(
  mapId: string,
  opts?: { dryRun?: false },
): Promise<GitHubIngestCommitResult>;
export function ingestNewIssues(
  mapId: string,
  opts: { dryRun?: boolean } = {},
): Promise<GitHubIngestDryRunResult | GitHubIngestCommitResult> {
  const qs = opts.dryRun ? '?dryRun=true' : '';
  return request(`/api/maps/${mapId}/github/ingest-new${qs}`, {
    method: 'POST',
  });
}

// ── Maps ─────────────────────────────────────────────────────────

export function fetchMaps(): Promise<MapSummary[]> {
  return laterGet<MapSummary[]>('/api/maps');
}

export function fetchMap(
  id: string,
  opts?: {
    /**
     * Heavy display-only fields to strip from every node in the payload
     * (server allowlist: 'description', 'externalLinks'). Used by the
     * mobile app; omitted fields are absent from the JSON, so consumers
     * must fetch the full node (fetchNode) before rendering them.
     */
    omit?: Array<'description' | 'externalLinks'>;
  },
): Promise<MapDetail> {
  const q = opts?.omit?.length ? `?omit=${opts.omit.join(',')}` : '';
  return laterGet<MapDetail>(`/api/maps/${id}${q}`);
}

/** In-progress leaves nobody is working on (core findStalled). */
export function fetchStalled(mapId: string): Promise<{ stalled: StalledLeaf[] }> {
  return laterGet<{ stalled: StalledLeaf[] }>(`/api/maps/${mapId}/stalled`);
}

export function fetchNode(mapId: string, nodeId: string): Promise<Node> {
  return request<Node>(`/api/maps/${mapId}/nodes/${nodeId}`);
}

export interface NodeActor {
  nodeId: string;
  userId: string;
  userName: string;
}

/** Who last touched each node — the Workload view's attribution fallback. */
export function fetchNodeActors(mapId: string): Promise<{ actors: NodeActor[] }> {
  return request<{ actors: NodeActor[] }>(`/api/maps/${mapId}/nodes/actors`);
}

export function createMap(
  name: string,
  options: { aiPolicy?: 'any' | 'local' | 'none'; description?: string } = {},
): Promise<{ map: MindMap }> {
  // createdBy will be inferred from the auth token on the server,
  // but we send it as fallback for compatibility
  return request<{ map: MindMap }>('/api/maps', {
    method: 'POST',
    body: JSON.stringify({
      name,
      workspaceId: 'default',
      createdBy: 'current-user',
      ...(options.aiPolicy ? { aiPolicy: options.aiPolicy } : {}),
      ...(options.description ? { description: options.description } : {}),
    }),
  });
}

export function updateMap(id: string, fields: Record<string, unknown>): Promise<MindMap> {
  return request<MindMap>(`/api/maps/${id}`, {
    method: 'PUT',
    body: JSON.stringify(fields),
  });
}

/** Who may run the fleet on a map (#491). Admin only. */
export function getTrustPolicy(mapId: string): Promise<{ policy: TrustPolicy; isDefault: boolean }> {
  return request(`/api/maps/${mapId}/trust-policy`);
}

/** Can this map draft a showcase, and why not (admin). */
export function getShowcaseDraftReadiness(mapId: string): Promise<ShowcaseDraftReadiness> {
  return request<ShowcaseDraftReadiness>(`/api/maps/${mapId}/showcase/draft`);
}

/** "Draft a showcase": a ticket on the map for its fleet; an open one comes back as it is. `docsFill`: the docs fill the first draft started. */
export function draftShowcase(mapId: string, audience: string): Promise<{ node: { id: string; text: string }; created: boolean; docsFill?: DocsFillStart | null }> {
  return request(`/api/maps/${mapId}/showcase/draft`, { method: 'POST', body: JSON.stringify({ audience }) });
}

/** Import the fleet's draft now (admin): a draft PR merged without MindBlown hearing of it. A 409 says why it could not. */
export function importShowcaseDraft(mapId: string): Promise<{ imported: true; chapters: number; openQuestions: number }> {
  return request(`/api/maps/${mapId}/showcase/draft/import`, { method: 'POST', body: JSON.stringify({}) });
}

/** Fill the docs (Showcase 16, admin): can the map fill its docs, is a fill under way, is it offered. */
export function getDocsFill(mapId: string): Promise<DocsFillReadiness> {
  return request<DocsFillReadiness>(`/api/maps/${mapId}/showcase/docs-fill`);
}

/** "Fill the docs": the gap check and a ticket for the map's fleet (none when every page is covered). */
export function startDocsFill(mapId: string): Promise<DocsFillStart> {
  return request(`/api/maps/${mapId}/showcase/docs-fill`, { method: 'POST', body: JSON.stringify({}) });
}

/** The Wiki setup card (admin): every step before the map's wiki is ready for readers. */
export function getWikiSetup(mapId: string): Promise<WikiSetupStatus> {
  return laterGet<WikiSetupStatus>(`/api/maps/${mapId}/wiki-setup`);
}

/** The steps the owner does not want on this map. */
export function setWikiSetupDismissed(mapId: string, dismissed: WikiSetupStepId[]): Promise<{ dismissed: WikiSetupStepId[] }> {
  return request(`/api/maps/${mapId}/wiki-setup/dismissed`, { method: 'PUT', body: JSON.stringify({ dismissed }) });
}

/** "File a fix": a ticket for the fleet to rewrite the docs and tour sections that cite files hidden from readers. */
export function fileWikiReaderFix(mapId: string): Promise<{ node: Node | null; created: boolean; hits: WikiCitationHit[]; message: string }> {
  return request(`/api/maps/${mapId}/wiki-setup/reader-fix`, { method: 'POST', body: JSON.stringify({}) });
}

/**
 * The quick version of a map with no showcase (Showcase 13, admin): written in seconds from the README,
 * docs and map, stored as the draft showcase. 409 when the map already has one.
 */
export function buildQuickShowcase(mapId: string): Promise<{ showcase: Showcase; chapters: number; via: 'ai' | 'assembled'; fallback: string | null }> {
  return request(`/api/maps/${mapId}/showcase/quick`, { method: 'POST', body: JSON.stringify({}) });
}

/** Start an empty showcase (a draft with no chapters) — for a map that cannot draft one. */
export function startEmptyShowcase(mapId: string): Promise<unknown> {
  return request(`/api/maps/${mapId}/showcase`, { method: 'PUT', body: JSON.stringify({}) });
}

/** Save the map's trust policy; null goes back to the defaults. Returns the policy now in force. */
export async function saveTrustPolicy(mapId: string, policy: TrustPolicy | null): Promise<TrustPolicy> {
  const res = await request<MindMap & { trustPolicy: TrustPolicy }>(`/api/maps/${mapId}`, {
    method: 'PUT',
    body: JSON.stringify({ trustPolicy: policy }),
  });
  return res.trustPolicy;
}

/**
 * Fetch the requirements register rendered as a Markdown
 * requirements document. Raw text — not JSON.
 */
/**
 * Fetch the requirements register as a Word document (docx) — the
 * format business consumers actually open. Returns a Blob for download.
 */
/**
 * Filter mirror of the Requirements view's filter bar — forwarded to the
 * export route so the document matches what's on screen.
 */
export interface RequirementsExportFilter {
  status?: RequirementStage;
  priority?: 'must' | 'should' | 'could';
  /** Version id, or 'none' for "no release assigned". */
  release?: string;
  releaseMode?: 'cumulative' | 'exact';
  hideDone?: boolean;
  acceptance?: AcceptanceFilter;
}

/** Mirrors the server's RegisterFilter['acceptance']. */
export type AcceptanceFilter =
  | 'none'
  | 'mine-open'
  | 'rejected'
  | 'it-open'
  | 'business-open';

function requirementsExportQuery(format: string, filter: RequirementsExportFilter): string {
  const params = new URLSearchParams({ format });
  if (filter.status) params.set('status', filter.status);
  if (filter.priority) params.set('priority', filter.priority);
  if (filter.release) {
    params.set('release', filter.release);
    if (filter.releaseMode === 'exact' && filter.release !== 'none') {
      params.set('releaseMode', 'exact');
    }
  }
  if (filter.hideDone) params.set('hideDone', '1');
  if (filter.acceptance) params.set('acceptance', filter.acceptance);
  return `?${params.toString()}`;
}

export async function exportRequirementsDocx(
  mapId: string,
  filter: RequirementsExportFilter = {},
): Promise<Blob> {
  const token = getToken();
  const query = requirementsExportQuery('docx', filter);
  const res = await fetch(`${BASE_URL}/api/maps/${mapId}/requirements-export${query}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) throw new Error(`Export failed: HTTP ${res.status}`);
  return res.blob();
}

export async function exportRequirements(mapId: string): Promise<string> {
  const token = getToken();
  const res = await fetch(`${BASE_URL}/api/maps/${mapId}/requirements-export`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) throw new Error(`Export failed: HTTP ${res.status}`);
  return res.text();
}

// ── Markdown timeline + wiki publish (#637) ──────────────────────

/** The viewer's IANA zone, for the "generated" stamp (#595). */
export function viewerTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** The map as a Markdown timeline for readers outside the project. */
export async function exportTimelineMarkdown(
  mapId: string,
  opts: { rootNodeId?: string; detail?: 'summary' | 'full' } = {},
): Promise<string> {
  const token = getToken();
  const qs = new URLSearchParams({ tz: viewerTimeZone() });
  if (opts.rootNodeId) qs.set('root', opts.rootNodeId);
  if (opts.detail) qs.set('detail', opts.detail);
  const res = await fetch(`${BASE_URL}/api/maps/${mapId}/export.md?${qs}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(res.status, body?.error?.message ?? `Export failed: HTTP ${res.status}`, body?.error?.code);
  }
  return res.text();
}

export interface WikiStatus {
  configured: boolean;
  provider: 'outline';
  baseUrl: string | null;
  collectionId: string | null;
  document: { id: string; url: string; publishedAt: string } | null;
}

export interface WikiPublishResult {
  documentId: string;
  documentUrl: string;
  created: boolean;
  publishedAt: string;
}

export async function getWikiStatus(mapId: string): Promise<WikiStatus> {
  return (await request<{ wiki: WikiStatus }>(`/api/maps/${mapId}/wiki`)).wiki;
}

/** Workspace owner: the Outline connection. Leave token empty to keep the stored one. */
export async function saveWikiSettings(
  mapId: string,
  input: { baseUrl: string; token?: string; collectionId: string },
): Promise<WikiStatus> {
  return (await request<{ wiki: WikiStatus }>(`/api/maps/${mapId}/wiki`, { method: 'PUT', body: JSON.stringify(input) })).wiki;
}

export function publishToWiki(mapId: string): Promise<WikiPublishResult> {
  return request<WikiPublishResult>(`/api/maps/${mapId}/wiki/publish`, {
    method: 'POST',
    body: JSON.stringify({ tz: viewerTimeZone() }),
  });
}

// ── Media uploads ────────────────────────────────────────────────

export interface UploadedMedia {
  id: string;
  /** Absolute URL — this is what goes into `verificationVideoUrl`. */
  url: string;
  /** Name on disk — carries `.bin` for anything served as a download. */
  filename: string;
  /** Name to show a person. Use this, not `filename`. */
  displayName: string;
  contentType: string;
  size: number;
}

/**
 * Upload one file and get back the URL it is reachable at.
 *
 * XMLHttpRequest rather than `fetch` for the one thing `fetch` still
 * cannot do: report upload progress. A 90 MB clip over a domestic uplink
 * is a minute of silence otherwise, and users re-click buttons that look
 * dead.
 *
 * `Content-Type` is deliberately not set — the browser has to supply the
 * multipart boundary along with it, and setting the header by hand strips
 * the boundary and leaves the server unable to parse the body.
 */
export function uploadMedia(
  file: File,
  onProgress?: (fraction: number) => void,
): Promise<UploadedMedia> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.append('file', file);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${BASE_URL}/api/media`);
    const token = getToken();
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);

    xhr.upload.addEventListener('progress', (e) => {
      if (e.lengthComputable && e.total > 0) onProgress?.(e.loaded / e.total);
    });

    xhr.addEventListener('load', () => {
      let body: { error?: { message?: string; code?: string } } = {};
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        // Non-JSON body (a proxy error page, say) — fall through to the
        // status-code message below.
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(body as unknown as UploadedMedia);
      } else {
        if (xhr.status === 403) announceWriteRefused(body?.error?.message);
        reject(
          new ApiError(
            xhr.status,
            body?.error?.message ?? `Upload fehlgeschlagen (HTTP ${xhr.status})`,
            body?.error?.code,
            body?.error as Record<string, unknown> | undefined,
          ),
        );
      }
    });

    xhr.addEventListener('error', () => reject(new ApiError(0, 'Netzwerkfehler beim Hochladen')));
    xhr.addEventListener('abort', () => reject(new ApiError(0, 'Upload abgebrochen')));

    xhr.send(form);
  });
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

export function fetchAcceptances(mapId: string): Promise<{ acceptances: AcceptanceRow[] }> {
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
): Promise<void> {
  // Gate as a query param: the route rejects a DELETE body.
  const qs = gate ? `?gate=${gate}` : '';
  return request<void>(`/api/maps/${mapId}/nodes/${nodeId}/acceptance${qs}`, {
    method: 'DELETE',
  });
}

// ── Nodes ────────────────────────────────────────────────────────

export function createNode(
  mapId: string,
  parentId: string,
  text: string,
  position?: number,
  coords?: { x: number; y: number },
  /**
   * Extra node fields to set atomically at create time (e.g.
   * requirementId). Preferred over a follow-up updateNode when the
   * caller only has a temp id — the store skips the API for temp ids,
   * so post-create enrichment can silently fail to persist.
   */
  fields?: Partial<Node>,
): Promise<Node> {
  return request<Node>(`/api/maps/${mapId}/nodes`, {
    method: 'POST',
    body: JSON.stringify({
      ...(fields ?? {}),
      parentId,
      text,
      createdBy: 'current-user',
      position,
      x: coords?.x,
      y: coords?.y,
    }),
  });
}

/** Per-item result of PATCH /nodes/bulk (#115) — items succeed or fail independently. */
export type BulkNodeUpdateResult =
  | { id: string; ok: true; node: Node }
  | { id: string; ok: false; status: number; error: { code: string; message: string; current?: Node } };

/** Several node updates in one request; each runs the single-node PUT path. */
export function bulkUpdateNodes(
  mapId: string,
  updates: Array<{ id: string; fields: Partial<Node>; expectedRevision?: number }>,
): Promise<{ results: BulkNodeUpdateResult[]; updated: number; failed: number }> {
  return request(`/api/maps/${mapId}/nodes/bulk`, {
    method: 'PATCH',
    body: JSON.stringify({ updates }),
  });
}

export function updateNode(
  mapId: string,
  nodeId: string,
  fields: Partial<Node>,
  expectedRevision?: number,
): Promise<Node> {
  const body =
    expectedRevision !== undefined ? { ...fields, expectedRevision } : fields;
  return request<Node>(`/api/maps/${mapId}/nodes/${nodeId}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
}

export function deleteNode(mapId: string, nodeId: string): Promise<void> {
  return request<void>(`/api/maps/${mapId}/nodes/${nodeId}`, {
    method: 'DELETE',
  });
}

/**
 * Release a parked ticket back into the pull queue: blockedReason cleared,
 * `blocked` tag removed, status back to todo unless done. One call, one
 * write — the server owns the rule (core `planUnblock`).
 */
export function unblockNode(mapId: string, nodeId: string): Promise<{ node: Node; statusReset: boolean }> {
  return request<{ node: Node; statusReset: boolean }>(`/api/maps/${mapId}/nodes/${nodeId}/unblock`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

/** What a blocker is (flag_blocker's kind) and what it carries. */
export interface FlagBlockerBody {
  kind?: FlagBlockerKind;
  reason: string;
  answerer?: string;
  options?: string[];
  recheckDays?: number;
  /** person-step: when the step is done. */
  doneMeans?: string;
  waitsOn?: string;
}

/**
 * Flag a blocker with a kind: question → an ask on the Questions card,
 * person-step → needs-human with the text as the next step, session → the
 * session tag with the text as a session's next step, external →
 * re-checked on a date, waits-on → a dependency, no blocker.
 */
export function flagBlocker(
  mapId: string,
  nodeId: string,
  body: FlagBlockerBody,
): Promise<{ node: Node; kind: FlagBlockerKind | null; dependsOn?: { id: string; text: string } }> {
  return request(`/api/maps/${mapId}/nodes/${nodeId}/flag-blocker`, { method: 'POST', body: JSON.stringify(body) });
}

// ── Products (Products epic) ─────────────────────────────────────

/** Products the caller owns or one of whose maps the caller can view. */
export function listProducts(): Promise<ProductWithMaps[]> {
  return request<ProductWithMaps[]>('/api/products');
}

/** One product, with only the maps the caller can view (404 when the caller may not read it). */
export function fetchProduct(productId: string): Promise<ProductWithMaps> {
  return request<ProductWithMaps>(`/api/products/${productId}`);
}

/** Create a product; the caller becomes its owner. Put maps in it via updateMap({ productId }). */
export function createProduct(name: string): Promise<ProductWithMaps> {
  return request<ProductWithMaps>('/api/products', { method: 'POST', body: JSON.stringify({ name }) });
}

/** Products 2/7: per map the caller can view and combined — finish, remaining, health, risks. */
export function getProductOverview(productId: string): Promise<ProductOverview> {
  return request<ProductOverview>(`/api/products/${encodeURIComponent(productId)}/overview`);
}

// ── Fleets (#477) ────────────────────────────────────────────────

/** Fleets the caller owns or whose maps the caller can view. */
export function listFleets(): Promise<FleetWithMaps[]> {
  return request<FleetWithMaps[]>('/api/fleets');
}

/** Create a fleet; the caller becomes its owner. Connect maps via updateMap({ fleetId }). */
export function createFleet(name: string): Promise<FleetWithMaps> {
  return request<FleetWithMaps>('/api/fleets', { method: 'POST', body: JSON.stringify({ name }) });
}

/** One API key of a fleet's service user (#481) — prefix only after creation. */
export interface FleetCredential {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export function listFleetCredentials(fleetId: string): Promise<{ credentials: FleetCredential[] }> {
  return request(`/api/fleets/${fleetId}/credentials`);
}

/** Issue a key for the fleet; `key` is the plaintext, shown once. */
export function issueFleetCredential(fleetId: string, name: string): Promise<{ id: string; name: string; key: string; prefix: string }> {
  return request(`/api/fleets/${fleetId}/credentials`, { method: 'POST', body: JSON.stringify({ name }) });
}

export function revokeFleetCredential(fleetId: string, keyId: string): Promise<void> {
  return request(`/api/fleets/${fleetId}/credentials/${keyId}`, { method: 'DELETE' });
}

/** A machine waiting to be paired (#506) — what it reported when it registered. */
export interface PairingMachine {
  hostname: string;
  agent: string | null;
  model: string | null;
  slots: number;
  registeredAt: string;
  expiresAt: string;
}

/** Which machine shows this code. A wrong code counts against a per-user limit. */
export function lookupPairing(code: string): Promise<PairingMachine> {
  return request<PairingMachine>('/api/fleet-pairings/lookup', { method: 'POST', body: JSON.stringify({ code }) });
}

/** Pair the machine: a new fleet (`name`, default its hostname) or `fleetId`, one you own (`replaceKeys`: its other keys go). */
export function confirmPairing(
  code: string,
  target: { name?: string; fleetId?: string; replaceKeys?: boolean },
): Promise<{ fleetId: string; fleetName: string; created: boolean; machine: PairingMachine }> {
  return request('/api/fleet-pairings/confirm', { method: 'POST', body: JSON.stringify({ code, ...target }) });
}

/** Which projects' repo credentials the fleet fetched (#507) — per map and repo, owner only. */
export interface RepoHandout {
  mapId: string;
  mapName: string;
  repo: string;
  count: number;
  lastAt: string;
}

export function listRepoHandouts(fleetId: string): Promise<{ since: string; handouts: RepoHandout[] }> {
  return request(`/api/fleets/${fleetId}/repo-handouts`);
}

/** Rename a fleet (owner only). */
export function renameFleet(fleetId: string, name: string): Promise<FleetWithMaps> {
  return request<FleetWithMaps>(`/api/fleets/${fleetId}`, { method: 'PATCH', body: JSON.stringify({ name }) });
}

/** Switch the automatic blocker check on or off (owner only, PATCH /api/fleets/:id). */
export function setFleetAutoCheck(fleetId: string, autoCheckBlockers: boolean): Promise<FleetWithMaps> {
  return request<FleetWithMaps>(`/api/fleets/${fleetId}`, { method: 'PATCH', body: JSON.stringify({ autoCheckBlockers }) });
}

/** One fleet as this reader sees it — its cap, active claims and connected maps (#480). */
/** The webhooks that hear this map — its own and its workspace's (map admins; #698). */
export async function listMapWebhooks(mapId: string): Promise<WebhookSubscription[]> {
  return (await request<{ webhooks: WebhookSubscription[] }>(`/api/maps/${mapId}/webhooks`)).webhooks;
}

/** Send this map's events to a Slack channel (#692); the server checks who may. */
export async function connectSlackChannel(mapId: string, slackChannel: string, events: WebhookEvent[], groupByTicket = true): Promise<WebhookSubscription> {
  const body = { slackChannel, events, groupByTicket, description: 'Slack channel (map Settings)' };
  return (await request<{ webhook: WebhookSubscription }>(`/api/maps/${mapId}/webhooks`, { method: 'POST', body: JSON.stringify(body) })).webhook;
}

export async function updateMapWebhook(
  mapId: string,
  webhookId: string,
  patch: { events?: WebhookEvent[]; active?: boolean; groupByTicket?: boolean },
): Promise<WebhookSubscription> {
  return (await request<{ webhook: WebhookSubscription }>(`/api/maps/${mapId}/webhooks/${webhookId}`, { method: 'PATCH', body: JSON.stringify(patch) })).webhook;
}

export async function deleteMapWebhook(mapId: string, webhookId: string): Promise<void> {
  await request(`/api/maps/${mapId}/webhooks/${webhookId}`, { method: 'DELETE' });
}

/** One test message now; what the receiver (Slack) answered. */
export function pingMapWebhook(mapId: string, webhookId: string): Promise<{ delivered: boolean; status: number | null; error: string | null }> {
  return request(`/api/maps/${mapId}/webhooks/${webhookId}/ping`, { method: 'POST' });
}

/** The map's outgoing-webhook traffic per event (24 h): sent, and repeats the dedupe held back. */
export async function fetchWebhookStats(mapId: string): Promise<WebhookEventStat[]> {
  return (await request<{ stats: WebhookEventStat[] }>(`/api/maps/${mapId}/webhooks/stats`)).stats;
}

export function fetchFleetEntity(fleetId: string): Promise<FleetWithMaps> {
  return request<FleetWithMaps>(`/api/fleets/${fleetId}`);
}

// ── Leidang fleet telemetry ──────────────────────────────────────

/**
 * What a Fleet-tab section reads (#480): one map (`/api/maps/:id/…`, the
 * fleet narrowed to that map) or the whole fleet (`/api/fleets/:id/…`).
 * A bare string is a map id — the pre-#480 signature.
 */
export type FleetTarget = string | { mapId: string } | { fleetId: string };

function fleetBase(target: FleetTarget): string {
  if (typeof target === 'string') return `/api/maps/${target}`;
  return 'fleetId' in target ? `/api/fleets/${target.fleetId}` : `/api/maps/${target.mapId}`;
}

export interface FleetResponse {
  /** The fleet the telemetry belongs to; null = the map has no fleet. */
  fleetId?: string | null;
  /** `mapIds` = the maps the host serves that the reader can view. */
  hosts: { host: string; generatedAt: string; receivedAt: string; mapIds?: string[]; rollup: FleetRollup }[];
  ticks: { id: string; tickAt: string; receivedAt: string; payload: FleetTickPayload }[];
  /** Server clock — staleness is judged against it, not the browser's. */
  now: string;
  /** The tick window the server applied (defaults/clamps included); absent from pre-history servers. */
  window?: { since: string | null; until: string | null; limit: number };
}

export interface FleetWindowOptions {
  /** ISO 8601 — ticks received at/after this; default limit becomes 500 with it. */
  since?: string;
  until?: string;
  /** 1..500, newest kept. */
  limit?: number;
}

/** Last-known satellite rollups + recent orchestrator ticks; `opts` widens the ticks to a history window. */
export function fetchFleet(target: FleetTarget, opts: FleetWindowOptions = {}): Promise<FleetResponse> {
  const params = new URLSearchParams();
  if (opts.since !== undefined) params.set('since', opts.since);
  if (opts.until !== undefined) params.set('until', opts.until);
  if (opts.limit !== undefined) params.set('limit', String(opts.limit));
  const qs = params.toString();
  return request<FleetResponse>(`${fleetBase(target)}/fleet${qs ? `?${qs}` : ''}`);
}

/** #585: the last live-view tail a fleet worker reported for a running ticket; `output: null` = none. Needs edit on the map. */
export function fetchAgentOutput(mapId: string, nodeId: string): Promise<{ output: AgentOutput | null; now: string }> {
  return request(`/api/maps/${mapId}/nodes/${nodeId}/agent-output`);
}

/** What the fleet did in a window — the Journal section of the Fleet tab. Server defaults to 24 h, caps at 31 days. */
export function fetchFleetJournal(
  target: FleetTarget,
  opts: { from?: string; to?: string } = {},
): Promise<{ journal: FleetJournal; now: string; maps?: { id: string; name: string }[] }> {
  const params = new URLSearchParams();
  if (opts.from !== undefined) params.set('from', opts.from);
  if (opts.to !== undefined) params.set('to', opts.to);
  const qs = params.toString();
  return request(`${fleetBase(target)}/fleet-journal${qs ? `?${qs}` : ''}`);
}

// ── Asks inbox (/leidang-asks) ───────────────────────────────────

export interface AsksResponse {
  items: AskRow[];
  counts: AskCounts;
  pushedAt: string | null;
  meta: AskDocumentMeta | null;
  now: string;
  /** Fleet read (#480): the maps covered — rows name theirs by `mapId` (null = fleet-level). */
  maps?: { id: string; name: string }[];
  /** With `notYet`: the tickets that wait for a session. */
  sessions?: SessionTicket[];
}

export type AnswerAskResponse = AnswerAskWritten | AnswerAskResolved;

/** The ask went away because its cause is settled (its PR closed, its ticket done): nothing was written. */
export interface AnswerAskResolved {
  alreadyResolved: string;
  ok: true;
  ask: null;
  plan: null;
  node: null;
}

export interface AnswerAskWritten {
  alreadyResolved?: undefined;
  ask: AskRow;
  plan: AskWritePlan;
  ok: boolean;
  node: { id: string; status: string | null } | null;
}

/** The fleet's open human questions, as the orchestrator last pushed them. */
export function fetchAsks(target: FleetTarget, opts: { status?: AskStatus | 'all'; productId?: string | null; notYet?: boolean } = {}): Promise<AsksResponse> {
  const params = new URLSearchParams();
  if (opts.status) params.set('status', opts.status);
  // Delegate 2/3: also the steps not due yet (Ask.waitingFor), for a list that folds them.
  if (opts.notYet) params.set('notYet', '1');
  // Products 3/7: a fleet read cut to one product's maps.
  if (opts.productId && typeof target === 'object' && 'fleetId' in target) params.set('productId', opts.productId);
  const qs = params.toString();
  return laterGet<AsksResponse>(`${fleetBase(target)}/asks${qs ? `?${qs}` : ''}`);
}

/** Record an answer — the server writes ticket comment + node like leidang-asks-apply. */
export function answerAsk(mapId: string, askId: string, input: AskAnswerInput): Promise<AnswerAskResponse> {
  return request<AnswerAskResponse>(`/api/maps/${mapId}/asks/${encodeURIComponent(askId)}/answer`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/** Onboarding 3/6 — route an ask: `{ userId }` or `{ anyone: true }`, with a "who knows" hint. */
export async function routeAsk(
  mapId: string,
  askId: string,
  input: { userId?: string; anyone?: boolean; whoKnows?: string | null; urgent?: boolean },
): Promise<AskRouteView> {
  const r = await request<{ route: AskRouteView }>(`/api/maps/${mapId}/asks/${encodeURIComponent(askId)}/route`, { method: 'PUT', body: JSON.stringify(input) });
  return r.route;
}

/** Correct a to-do's two lines (Questions 11): they become the ticket's own. */
export async function saveAskStep(mapId: string, askId: string, input: { step?: string; doneMeans?: string }): Promise<AskStep> {
  return (await request<{ step: AskStep }>(`/api/maps/${mapId}/asks/${encodeURIComponent(askId)}/step`, { method: 'PUT', body: JSON.stringify(input) })).step;
}

export function unrouteAsk(mapId: string, askId: string): Promise<{ removed: boolean }> {
  return request<{ removed: boolean }>(`/api/maps/${mapId}/asks/${encodeURIComponent(askId)}/route`, { method: 'DELETE' });
}

/** Who might know (attribution) and every member the ask can go to. */
export function suggestAskAnswerers(mapId: string, askId: string): Promise<AskSuggestResult> {
  return request<AskSuggestResult>(`/api/maps/${mapId}/asks/${encodeURIComponent(askId)}/suggest`);
}

/** "Can you help?" in the wiki: the map's open asks routed to me or open to anyone. */
export function fetchAsksForMe(mapId: string): Promise<{ items: AskHelpItem[] }> {
  return laterGet<{ items: AskHelpItem[] }>(`/api/maps/${mapId}/asks/for-me`);
}

/** Answer through the fleet (#480) — `askMapId` picks the row ('' = fleet-level). */
export function answerFleetAsk(fleetId: string, askId: string, input: AskAnswerInput, askMapId: string | null): Promise<AnswerAskResponse> {
  const qs = `?mapId=${encodeURIComponent(askMapId ?? '')}`;
  return request<AnswerAskResponse>(`/api/fleets/${fleetId}/asks/${encodeURIComponent(askId)}/answer${qs}`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export interface FleetCheckResponse {
  sent: Array<{ askId: string; mapId: string; action: 'fleet-fix' | 'fleet-check' }>;
  failed: Array<{ askId: string; mapId: string; error: string }>;
}

/** "Let the fleet check all blockers": every blocker row of the fleet → Fleet can fix it. */
export function fleetCheckBlockers(fleetId: string, by: string): Promise<FleetCheckResponse> {
  return request<FleetCheckResponse>(`/api/fleets/${fleetId}/asks/fleet-check`, { method: 'POST', body: JSON.stringify({ by }) });
}

// ── Approvals (#494) ─────────────────────────────────────────────

export interface ApprovalResponse {
  approval: NodeApproval | null;
  writes: Array<{ kind: 'comment' | 'close'; target: string; done: boolean; error?: string }>;
  ok: boolean;
}

/** Proposed tickets on a map, or on a fleet's maps the reader can view. */
export function fetchApprovals(target: FleetTarget): Promise<PendingApprovalList> {
  return request<PendingApprovalList>(`${fleetBase(target)}/approvals`);
}

/** Every ticket waiting for approval on a map the reader can view — the Approvals page. */
export function fetchAllApprovals(productId?: string | null): Promise<PendingApprovalList> {
  return laterGet<PendingApprovalList>(`/api/approvals${productId ? `?productId=${encodeURIComponent(productId)}` : ''}`);
}

export function approveTicket(mapId: string, nodeId: string, input: ApproveInput): Promise<ApprovalResponse> {
  return request<ApprovalResponse>(`/api/maps/${mapId}/nodes/${nodeId}/approve`, { method: 'POST', body: JSON.stringify(input) });
}

export function rejectTicket(mapId: string, nodeId: string, input: RejectInput): Promise<ApprovalResponse> {
  return request<ApprovalResponse>(`/api/maps/${mapId}/nodes/${nodeId}/reject`, { method: 'POST', body: JSON.stringify(input) });
}

// ── Proposals: the decider's inbox (Contributions 4/5) ───────────

/** Proposals waiting for a decision on every map the reader can view, each with canDecide. */
export function fetchOpenProposals(): Promise<OpenProposalList> {
  return laterGet<OpenProposalList>('/api/proposals');
}

/** "Merge into…": the map's open tickets and other waiting proposals (edit). */
export function fetchProposalMergeTargets(mapId: string, nodeId: string): Promise<{ items: ProposalMergeTarget[] }> {
  return request<{ items: ProposalMergeTarget[] }>(`/api/maps/${mapId}/proposals/${nodeId}/merge-targets`);
}

/** Accept, merge into a ticket, or decline with a reason (required). */
export function decideProposal(mapId: string, nodeId: string, input: DecideProposalInput): Promise<Proposal> {
  return request<Proposal>(`/api/maps/${mapId}/proposals/${nodeId}/decide`, { method: 'POST', body: JSON.stringify(input) });
}

// ── Docs PRs waiting for a person (the Approvals page) ───────────

/** Docs PRs waiting for a person on every map the reader can view, each with canDecide. */
export function fetchWaitingDocPrs(): Promise<WaitingDocPrList> {
  return laterGet<WaitingDocPrList>('/api/doc-prs');
}

/** Merge (as the map's automation) or close a waiting docs PR (edit; merging needs a web session). */
export function decideDocPr(mapId: string, prNumber: number, decision: 'merge' | 'close'): Promise<DocPrDecision> {
  return request<DocPrDecision>(`/api/maps/${mapId}/doc-prs/${prNumber}/${decision}`, { method: 'POST' });
}

/** One map's doc changes whose PR waits — the wiki's "a fix is waiting" marker (view). */
export async function listWaitingDocChanges(mapId: string): Promise<WaitingDocChange[]> {
  return (await laterGet<{ items: WaitingDocChange[] }>(`/api/maps/${mapId}/docs/waiting-changes`)).items;
}

/** The page's text in a wiki edit that is not live yet (edit). */
export function readWaitingDocText(mapId: string, changeId: string): Promise<WaitingDocText> {
  return request<WaitingDocText>(`/api/maps/${mapId}/docs/waiting-changes/${changeId}`);
}

/** Several proposals of one map at once: merge into one target, decline with one reason, or spam (edit). */
export function decideProposals(mapId: string, input: DecideProposalsInput): Promise<DecideProposalsResult> {
  return request<DecideProposalsResult>(`/api/maps/${mapId}/proposals/decide-batch`, { method: 'POST', body: JSON.stringify(input) });
}

// ── Proposals in the wiki (Contributions 3/5) ────────────────────

/** Every proposal on the map, open or closed (view). */
/** The wiki's Decisions page (Onboarding 4/6): what was decided, newest first — what this viewer may see (view). */
export function listDecisions(mapId: string): Promise<DecisionList> {
  return laterGet<DecisionList>(`/api/maps/${mapId}/decisions`);
}

/** The wiki's People page (Onboarding 6/6): people with role, knows about, contributions; the fleet apart (view). */
export function listPeople(mapId: string): Promise<PeoplePage> {
  return request<PeoplePage>(`/api/maps/${mapId}/people`);
}

/** Your own People entry: what you know about, whether others see your contributions (view). */
export function setMyPeopleEntry(mapId: string, input: PersonProfileInput): Promise<PersonProfile> {
  return request<PersonProfile>(`/api/maps/${mapId}/people/me`, { method: 'PUT', body: JSON.stringify(input) });
}

export function listMapProposals(mapId: string): Promise<{ items: Proposal[] }> {
  return laterGet<{ items: Proposal[] }>(`/api/maps/${mapId}/proposals`);
}

/** One proposal with its comments (view). */
export function fetchProposal(mapId: string, nodeId: string): Promise<ProposalDetail> {
  return request<ProposalDetail>(`/api/maps/${mapId}/proposals/${nodeId}`);
}

/** +1 a proposal, or take the +1 back (view). */
export function supportProposal(mapId: string, nodeId: string, support: boolean): Promise<Proposal> {
  return request<Proposal>(`/api/maps/${mapId}/proposals/${nodeId}/support`, { method: support ? 'POST' : 'DELETE' });
}

/** A plain-text comment on a proposal (view). */
export function commentOnProposal(mapId: string, nodeId: string, text: string): Promise<ProposalComment> {
  return request<ProposalComment>(`/api/maps/${mapId}/proposals/${nodeId}/comments`, { method: 'POST', body: JSON.stringify({ text }) });
}

// ── Suggest a change / an idea (Contributions 2/5) ───────────────

/** The AI step: a sharpened proposal, at most two questions, and what already exists. Writes nothing. */
export function draftProposal(mapId: string, input: ProposalDraftInput): Promise<ProposalDraftResult> {
  return request<ProposalDraftResult>(`/api/maps/${mapId}/proposals/draft`, { method: 'POST', body: JSON.stringify(input) });
}

/** File the proposal as the reader edited it (view). */
export function proposeOnMap(mapId: string, input: ProposeInput): Promise<Proposal> {
  return request<Proposal>(`/api/maps/${mapId}/proposals`, { method: 'POST', body: JSON.stringify(input) });
}

/** "+1 instead": back an open ticket or proposal, with an optional comment (proposals only). */
export function plusOneProposal(mapId: string, input: ProposalPlusOneInput): Promise<ProposalPlusOneResult> {
  return request<ProposalPlusOneResult>(`/api/maps/${mapId}/proposals/plus-one`, { method: 'POST', body: JSON.stringify(input) });
}

// ── The reporter's check ─────────────────────────────────────────

export function fetchReporterChecks(target: FleetTarget): Promise<ReporterCheckList> {
  return request<ReporterCheckList>(`${fleetBase(target)}/reporter-checks`);
}

// ── Setup suggestions (#723): always the signed-in person's own ──────

export function fetchSuggestions(mapId: string): Promise<SuggestionList> {
  return request<SuggestionList>(`/api/maps/${mapId}/suggestions`);
}

export function dismissSuggestion(mapId: string, key: string, choice: SuggestionDismissal): Promise<{ ok: true; choice: SuggestionDismissal; until: string | null }> {
  return request(`/api/maps/${mapId}/suggestions/${encodeURIComponent(key)}/dismiss`, { method: 'POST', body: JSON.stringify({ choice }) });
}

/** Set it up: the one change the suggestion names, or which Settings panel to open. */
export function actOnSuggestion(mapId: string, key: string): Promise<SuggestionActResult> {
  return request<SuggestionActResult>(`/api/maps/${mapId}/suggestions/${encodeURIComponent(key)}/act`, { method: 'POST', body: JSON.stringify({}) });
}

/** The project was deployed: reopen the waiting issues and ask their reporters. */
export function markDeployed(mapId: string): Promise<DeployedResult & { ok: boolean }> {
  return request<DeployedResult & { ok: boolean }>(`/api/maps/${mapId}/deployed`, { method: 'POST', body: JSON.stringify({}) });
}

export interface CheckResponse {
  writes: Array<{ kind: 'comment' | 'close'; target: string; done: boolean; error?: string }>;
  ok: boolean;
}

export function reopenAfterCheck(mapId: string, nodeId: string, note: string): Promise<CheckResponse> {
  return request<CheckResponse>(`/api/maps/${mapId}/nodes/${nodeId}/reporter-check/reopen`, { method: 'POST', body: JSON.stringify({ note }) });
}

export function closeAfterCheck(mapId: string, nodeId: string): Promise<CheckResponse> {
  return request<CheckResponse>(`/api/maps/${mapId}/nodes/${nodeId}/reporter-check/close`, { method: 'POST', body: JSON.stringify({}) });
}

/** Post the questions on the linked issue; the ticket stays proposed. */
export function askReporter(mapId: string, nodeId: string, input: { questions: string[]; expectedRevision?: number }): Promise<ApprovalResponse> {
  return request<ApprovalResponse>(`/api/maps/${mapId}/nodes/${nodeId}/ask-reporter`, { method: 'POST', body: JSON.stringify(input) });
}

/** A note for the AI read of a proposed ticket (#844); "" removes it. The read runs again on the server. */
export function setApprovalAiNote(mapId: string, nodeId: string, note: string): Promise<{ aiNote: ApprovalAiNote | null }> {
  return request<{ aiNote: ApprovalAiNote | null }>(`/api/maps/${mapId}/nodes/${nodeId}/ai-note`, { method: 'PUT', body: JSON.stringify({ note }) });
}

// ── Attachments ──────────────────────────────────────────────────

export interface NewAttachment {
  kind: 'file' | 'link';
  url: string;
  title?: string;
  mimeType?: string | null;
  sizeBytes?: number | null;
}

/**
 * Hang a file or link on a node. Returns the updated node.
 *
 * Its own endpoint rather than `updateNode({ attachments })` so two people
 * adding at the same time don't overwrite each other with the list each
 * last read.
 */
export function addAttachment(
  mapId: string,
  nodeId: string,
  attachment: NewAttachment,
): Promise<Node> {
  return request<Node>(`/api/maps/${mapId}/nodes/${nodeId}/attachments`, {
    method: 'POST',
    body: JSON.stringify(attachment),
  });
}

export function removeAttachment(
  mapId: string,
  nodeId: string,
  attachmentId: string,
): Promise<Node> {
  return request<Node>(
    `/api/maps/${mapId}/nodes/${nodeId}/attachments/${attachmentId}`,
    { method: 'DELETE' },
  );
}

export function moveNode(
  mapId: string,
  nodeId: string,
  newParentId: string,
  position: number,
): Promise<Node> {
  return request<Node>(`/api/maps/${mapId}/nodes/${nodeId}/move`, {
    method: 'PUT',
    body: JSON.stringify({ newParentId, position }),
  });
}

/** move_node_to_map's answer (server services/moveToMap.ts). */
export interface MoveNodeToMapResponse {
  node: Node;
  movedIds: string[];
  fromMapId: string;
  toMapId: string;
  toMapName: string;
  notes: string[];
}

/** Re-home a node (and its subtree) in another map of the workspace — the wrong-map guard's Move. */
export function moveNodeToMap(
  fromMapId: string,
  nodeId: string,
  toMapId: string,
  parentId?: string,
): Promise<MoveNodeToMapResponse> {
  return request<MoveNodeToMapResponse>(`/api/maps/${fromMapId}/nodes/${nodeId}/move-to-map`, {
    method: 'POST',
    body: JSON.stringify({ toMapId, ...(parentId ? { parentId } : {}) }),
  });
}

export function reorderChildren(
  mapId: string,
  parentId: string,
  childrenIds: string[],
): Promise<{ success: true }> {
  return request<{ success: true }>(`/api/maps/${mapId}/nodes/reorder`, {
    method: 'PUT',
    body: JSON.stringify({ parentId, childrenIds }),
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

export function listDeleted(
  mapId: string,
  opts?: { sinceDays?: number; limit?: number },
): Promise<{ deleted: DeletedNodeSummary[] }> {
  const params = new URLSearchParams();
  if (opts?.sinceDays != null) params.set('sinceDays', String(opts.sinceDays));
  if (opts?.limit != null) params.set('limit', String(opts.limit));
  const qs = params.toString();
  return request<{ deleted: DeletedNodeSummary[] }>(
    `/api/maps/${mapId}/trash${qs ? `?${qs}` : ''}`,
  );
}

export function restoreNode(
  mapId: string,
  nodeId: string,
  opts?: { recursive?: boolean },
): Promise<{ restoredIds: string[]; affectedParentIds: string[]; node: Node | null }> {
  return request(`/api/maps/${mapId}/nodes/${nodeId}/restore`, {
    method: 'POST',
    body: JSON.stringify({ recursive: opts?.recursive === true }),
  });
}

// ── Schedule ─────────────────────────────────────────────────────

/**
 * Products 6/7 — a predecessor in another map of the product, as its own map
 * schedules it: a fixed date here. mapId/mapName/text are null for a viewer
 * who cannot view that map.
 */
export interface ForeignPredecessorBar {
  nodeId: string;
  mapId: string | null;
  mapName: string | null;
  text: string | null;
  done: boolean;
  /** First and last day (inclusive) of its bar. */
  start: string;
  end: string;
  /** Behind in its own map (health, or projected past its due date). */
  behind: boolean;
  dependents: Array<{ nodeId: string; type: string; lag: number }>;
}

export interface ScheduleResponse {
  schedule: ScheduledNode[];
  criticalPath: CriticalPathResult;
  projectStartDate: string;
  effortUnit: 'hours' | 'days' | 'points';
  unitsPerDay: number;
  workerCount: number;
  /** Fraction of calendar time reaching planned work (0.05–1.0); default 1. */
  focusFactor: number;
  /** Nodes whose projected end lands after their due date, worst first (#113). */
  dueViolations?: DueViolation[];
  /**
   * #110 — null: offsets are calendar days. Otherwise offsets are working
   * days (Mon–Fri minus `holidays`); map them with makeDayMapper.
   */
  workingCalendar?: { jurisdiction: string | null; holidays: string[] } | null;
  /** #664 — personal leave inside the projected work, per person / track. */
  leave?: ScheduleLeave[];
  /** Products 6/7 — predecessors in other maps of the product, with their dates. */
  foreignPredecessors?: ForeignPredecessorBar[];
  /** #664 — open leaves whose dates follow a person's leave: nodeId → userId. */
  nodeLeave?: Record<string, string>;
}

export interface ScheduleLeave {
  userId: string;
  name: string;
  /** The person's worker track (map `workers`), null = only via assigned nodes. */
  track: number | null;
  ranges: Array<{ startDate: string; endDate: string; note: string | null; workingDays: number }>;
  /** Working days of leave inside the projected work, 'YYYY-MM-DD'. */
  days: string[];
}

// ── Personal leave (#664) — the signed-in person's own days off ──

export function listMyLeave(): Promise<{ leave: LeaveRange[] }> {
  return request<{ leave: LeaveRange[] }>('/api/me/leave');
}

export function addMyLeave(input: { startDate: string; endDate: string; note?: string | null }): Promise<LeaveRange> {
  return request<LeaveRange>('/api/me/leave', { method: 'POST', body: JSON.stringify(input) });
}

export function removeMyLeave(id: string): Promise<void> {
  return request<void>(`/api/me/leave/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export interface DueViolation {
  nodeId: string;
  text: string;
  dueDate: string;
  projectedEnd: string;
  lateDays: number;
}

/** Freeze the current projection as a named baseline (#113); returns the
 *  map plus the names of the oldest baselines dropped to stay at 10. */
export function createBaseline(mapId: string, name?: string): Promise<MindMap & { droppedBaselines?: string[] }> {
  return request<MindMap & { droppedBaselines?: string[] }>(`/api/maps/${mapId}/baseline`, { method: 'POST', body: JSON.stringify(name ? { name } : {}) });
}

export function deleteBaseline(mapId: string, baselineId: string): Promise<MindMap> {
  return request<MindMap>(`/api/maps/${mapId}/baseline/${baselineId}`, { method: 'DELETE' });
}

/** Merged, not deployed — only for a map bound to the repo the server runs from. */
export interface DeployDrift {
  sha: string;
  undeployed: number;
  undeployedSince: string | null;
  checkedAt: string;
  commits: Array<{ sha: string; at: string; subject: string }>;
}

/** The map's drift, from its deploy probe (or the server's own checkout); `probeError` when the probe failed. */
export async function fetchDeployDrift(mapId: string): Promise<{ drift: DeployDrift | null; probeError: string | null }> {
  const r = await request<{ drift: DeployDrift | null; probeError?: string | null }>(`/api/maps/${mapId}/deploy-drift`);
  return { drift: r.drift, probeError: r.probeError ?? null };
}

export function fetchSchedule(mapId: string): Promise<ScheduleResponse> {
  return request<ScheduleResponse>(`/api/maps/${mapId}/schedule`);
}

// ── Cycles / Sprints ────────────────────────────────────────────

export function fetchCycles(mapId: string): Promise<Cycle[]> {
  return laterGet<Cycle[]>(`/api/cycles?mapId=${encodeURIComponent(mapId)}`);
}

export function createCycle(
  mapId: string,
  name: string,
  startDate: string,
  endDate: string,
): Promise<Cycle> {
  return request<Cycle>('/api/cycles', {
    method: 'POST',
    body: JSON.stringify({ mapId, name, startDate, endDate }),
  });
}

export function getCycle(id: string): Promise<Cycle> {
  return request<Cycle>(`/api/cycles/${id}`);
}

export function updateCycle(id: string, fields: Partial<Cycle>): Promise<Cycle> {
  return request<Cycle>(`/api/cycles/${id}`, {
    method: 'PUT',
    body: JSON.stringify(fields),
  });
}

export function deleteCycle(id: string): Promise<void> {
  return request<void>(`/api/cycles/${id}`, { method: 'DELETE' });
}

export function assignNodeToCycle(cycleId: string, nodeId: string): Promise<void> {
  return request<void>(`/api/cycles/${cycleId}/assign`, {
    method: 'POST',
    body: JSON.stringify({ nodeId }),
  });
}

export function unassignNodeFromCycle(cycleId: string, nodeId: string): Promise<void> {
  return request<void>(`/api/cycles/${cycleId}/assign/${nodeId}`, {
    method: 'DELETE',
  });
}

export function rolloverCycle(fromId: string, toId: string): Promise<void> {
  return request<void>(`/api/cycles/${fromId}/rollover`, {
    method: 'POST',
    body: JSON.stringify({ toId }),
  });
}

// ── Versions ────────────────────────────────────────────────────

export function fetchVersions(mapId: string): Promise<Version[]> {
  return laterGet<Version[]>(`/api/versions?mapId=${encodeURIComponent(mapId)}`);
}

export interface CreateVersionFields {
  name: string;
  description?: string | null;
  status?: Version['status'];
  targetDate?: string | null;
}

/** Create/update responses carry the order lint (#331) next to the version. */
export type VersionWriteResponse = Version & { warnings: string[] };

export function createVersion(mapId: string, fields: CreateVersionFields): Promise<VersionWriteResponse> {
  return request<VersionWriteResponse>('/api/versions', {
    method: 'POST',
    body: JSON.stringify({ mapId, ...fields }),
  });
}

export function updateVersion(id: string, fields: Partial<CreateVersionFields>): Promise<VersionWriteResponse> {
  return request<VersionWriteResponse>(`/api/versions/${id}`, {
    method: 'PUT',
    body: JSON.stringify(fields),
  });
}

export function deleteVersion(id: string): Promise<void> {
  return request<void>(`/api/versions/${id}`, { method: 'DELETE' });
}

// ── Forecast ────────────────────────────────────────────────────

export interface ForecastResult {
  scopeLabel: string;
  leaves: number;
  noEstimateLeaves: number;
  totalEffort: number;
  remainingEffort: number;
  effortUnit: string;
  fudgeFactor: number | null;
  calibrationLeafCount: number;
  /** Why the fudge is withheld (evidence gate); null when applied or no samples. */
  calibrationNote?: string | null;
  projectStartDate: string;
  plannedFinishDate: string | null;
  velocityAdjustedFinishDate: string | null;
  targetDate: string | null;
  targetSource: string | null;
  slipPlannedDays: number | null;
  slipVelocityDays: number | null;
}

export function fetchForecast(
  mapId: string,
  scope: { nodeId?: string; versionId?: string } = {},
): Promise<ForecastResult> {
  const qs = new URLSearchParams();
  if (scope.nodeId) qs.set('nodeId', scope.nodeId);
  if (scope.versionId) qs.set('versionId', scope.versionId);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return request<ForecastResult>(`/api/maps/${mapId}/forecast${suffix}`);
}

// ── Release Forecast (capacity-constrained, sequential) ────────

export interface ReleaseForecastRow {
  versionId: string;
  versionName: string;
  versionStatus: 'planning' | 'active' | 'released' | 'archived';
  sortOrder: number;
  targetDate: string | null;
  leaves: number;
  noEstimateLeaves: number;
  totalEffort: number;
  remainingEffort: number;
  /** Open (progress < 99.5%) leaves in scope — the ticket model's numerator. */
  remainingTickets: number;
  /** Where the projected span begins: the previous release's projected finish. */
  effectiveStartDate: string | null;
  plannedFinishDate: string | null;
  velocityAdjustedFinishDate: string | null;
  /** Diagnostic only — the table renders `confidence` instead of a second date. */
  ticketModelFinishDate: string | null;
  /** Open leaves with no estimate — invisible to the day model. */
  unestimatedOpenLeaves: number;
  /** How much to trust velocityAdjustedFinishDate, and why not more. */
  confidence: {
    level: 'agree' | 'caution' | 'unmeasured';
    divergenceDays: number | null;
    unestimatedOpenLeaves: number;
    note: string;
  };
  /**
   * How much of the release's own history stands behind the row (#343).
   * `not_measurable`: no completions of its own yet — no slip, no verdict.
   */
  evidence?: {
    state: 'not_measurable' | 'stalled' | 'provisional' | 'measured';
    ownCompletions: number;
    ownCompletionsEver: number;
    lastCompletion: string | null;
    required: number;
    windowDays: number;
    note: string;
  };
  /** Which population the ticket model's pace came from (#342). */
  ticketRateBasis?: string | null;
  slipPlannedDays: number | null;
  slipVelocityDays: number | null;
  slipTicketDays: number | null;
  // 7-day trend — positive = slipped later, negative = pulled in.
  // null until the snapshot job has a row from 7 days ago.
  plannedFinishDeltaDays7d: number | null;
  velocityFinishDeltaDays7d: number | null;
}

export interface ReleaseForecastResponse {
  projectStartDate: string;
  effortUnit: string;
  dailyCapacity: number;
  fudgeFactor: number | null;
  /** Fraction of calendar time reaching planned work (0.05–1.0); default 1. */
  focusFactor: number;
  calibrationLeafCount: number;
  /** Why the fudge is withheld (evidence gate); null when applied or no samples. */
  calibrationNote?: string | null;
  /**
   * Measured net rates. When `netEffortPerDay` is set it DRIVES the velocity
   * line and `focusFactor` is inert — measurement beats knob.
   */
  netEffortPerDay?: number | null;
  netTicketsPerDay?: number | null;
  ratesWindowDays?: number | null;
  releases: ReleaseForecastRow[];
  lastSnapshotAt: string | null;
}

export function fetchReleaseForecast(
  mapId: string,
  opts: { refresh?: boolean } = {},
): Promise<ReleaseForecastResponse> {
  const suffix = opts.refresh ? '?refresh=1' : '';
  return request<ReleaseForecastResponse>(`/api/maps/${mapId}/release-forecast${suffix}`);
}

// ── My page 2/7: "Your ideas" — the caller's credited nodes, trash included ──

export function fetchMyIdeas(mapId: string): Promise<{ ideas: MyIdeaRow[] }> {
  return request<{ ideas: MyIdeaRow[] }>(`/api/maps/${mapId}/my-ideas`);
}

/** Guided idea-giver setup, step 4: a person's My page as they get it, read only (admins). */
export interface MyPagePreview {
  person: { userId: string; name: string; ideaGiver: boolean; externalDocsSource: boolean };
  /** The same rows as their own fetchMyIdeas. */
  ideas: MyIdeaRow[];
  /** Asks routed to them, proposals they may decide. */
  waiting: { asks: AskHelpItem[]; proposals: Proposal[] };
  /** The short idea-giver mail they would get now; null when it could not be built. */
  mail: Omit<IdeaMailPreview, 'html'> | null;
}

export function fetchMyPagePreview(mapId: string, userId: string): Promise<MyPagePreview> {
  return request<MyPagePreview>(`/api/maps/${mapId}/my-page/preview/${encodeURIComponent(userId)}`);
}

// ── Change history (landing pages; mirrors the MCP change_history tool) ──

export interface ChangeEvent {
  id: string;
  mapId: string;
  nodeId: string | null;
  userId: string | null;
  eventType:
    | 'node.created'
    | 'node.deleted'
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

export function fetchChangeHistory(
  mapId: string,
  opts: {
    nodeId?: string;
    eventType?: ChangeEvent['eventType'];
    /** Several types in one query; the route takes them comma-separated in `eventType`. */
    eventTypes?: readonly ChangeEvent['eventType'][];
    fieldName?: string;
    sinceDays?: number;
    limit?: number;
  } = {},
): Promise<{ events: ChangeEvent[] }> {
  const qs = new URLSearchParams();
  if (opts.nodeId) qs.set('nodeId', opts.nodeId);
  if (opts.eventTypes && opts.eventTypes.length > 0) qs.set('eventType', opts.eventTypes.join(','));
  else if (opts.eventType) qs.set('eventType', opts.eventType);
  if (opts.fieldName) qs.set('fieldName', opts.fieldName);
  if (opts.sinceDays !== undefined) qs.set('sinceDays', String(opts.sinceDays));
  if (opts.limit !== undefined) qs.set('limit', String(opts.limit));
  const q = qs.toString();
  return request(`/api/maps/${mapId}/changes${q ? `?${q}` : ''}`);
}

// ── Calendar subscribe URL ─────────────────────────────────────

export type CalendarIcsView = 'full' | 'milestones' | 'owned';

export interface CalendarSubscribeUrlPair {
  httpsUrl: string;
  webcalUrl: string;
}

export interface CalendarSubscribeUrls {
  views: Record<CalendarIcsView, CalendarSubscribeUrlPair>;
}

export function fetchCalendarSubscribeUrl(mapId: string): Promise<CalendarSubscribeUrls> {
  return request<CalendarSubscribeUrls>(`/api/maps/${mapId}/calendar-url`);
}

// ── AI ─────────────────────────────────────────────────────────

export interface BreakdownSuggestion {
  text: string;
  estimate: number | null;
  /** Optional grouped children — when present, this entry is a category and
   * its estimate field should be ignored (parent auto-computes from leaves). */
  children?: BreakdownSuggestion[];
}

export function aiBreakdown(
  mapId: string,
  nodeId: string,
  count?: number,
  hint?: string,
): Promise<{ suggestions: BreakdownSuggestion[] }> {
  return request('/api/ai/breakdown', {
    method: 'POST',
    body: JSON.stringify({ mapId, nodeId, count, hint }),
  });
}

export function aiBreakdownAccept(
  mapId: string,
  parentId: string,
  tasks: BreakdownSuggestion[],
): Promise<{ created: Node[] }> {
  return request('/api/ai/breakdown/accept', {
    method: 'POST',
    body: JSON.stringify({ mapId, parentId, tasks }),
  });
}

export interface BraindumpNode {
  text: string;
  estimate: number | null;
  children: BraindumpNode[];
}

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
}

export interface ReadyNodesResponse {
  mapId: string;
  ready: ReadyNode[];
  total: number;
  returned: number;
}

export function fetchReadyNodes(
  mapId: string,
  opts: { limit?: number; scope?: string[] } = {},
): Promise<ReadyNodesResponse> {
  const params = new URLSearchParams();
  if (opts.limit !== undefined) params.set('limit', String(opts.limit));
  if (opts.scope && opts.scope.length > 0) params.set('scope', opts.scope.join(','));
  const qs = params.toString();
  return request<ReadyNodesResponse>(
    `/api/maps/${encodeURIComponent(mapId)}/nodes/ready${qs ? `?${qs}` : ''}`,
  );
}

export function aiBraindump(
  mapId: string,
  parentId: string,
  prose: string,
  maxDepth?: number,
  /** Answers to /braindump/questions, appended to the prose by the server. */
  answers?: Array<{ question: string; answer: string }>,
  /** A prior-art report (markdown); the server plans the tree around its verdict. */
  priorArt?: string,
): Promise<{ tree: BraindumpNode[] }> {
  return request('/api/ai/braindump', {
    method: 'POST',
    body: JSON.stringify({ mapId, parentId, prose, maxDepth, answers, ...(priorArt ? { priorArt } : {}) }),
  });
}

/** Up to three questions to ask before drafting a plan from `prose` (none when it covers what matters). */
export function aiBraindumpQuestions(mapId: string, prose: string, priorArt?: string): Promise<{ questions: string[] }> {
  return request('/api/ai/braindump/questions', {
    method: 'POST',
    body: JSON.stringify({ mapId, prose, ...(priorArt ? { priorArt } : {}) }),
  });
}

// ── Prior art (server ai/priorArt.ts) ────────────────────────────

export interface PriorArtRun {
  runId: string;
  nodeId: string;
  mapId: string;
  state: 'running' | 'done' | 'failed';
  startedAt: string;
  finishedAt?: string;
  /** The report's attachment on the node, once done. */
  attachmentId?: string;
  error?: string;
}

/** Start a prior-art run on a node (202). Refusals throw ApiError: 403 AI_POLICY, 503 AI_UNAVAILABLE, 409 already running. */
export function startPriorArt(mapId: string, nodeId: string, hint?: string): Promise<{ run: PriorArtRun }> {
  return request(`/api/maps/${encodeURIComponent(mapId)}/nodes/${encodeURIComponent(nodeId)}/prior-art`, {
    method: 'POST',
    body: JSON.stringify(hint?.trim() ? { hint } : {}),
  });
}

/** The node's latest run, or null when none since the server started. */
export function getPriorArt(mapId: string, nodeId: string): Promise<{ run: PriorArtRun | null }> {
  return request(`/api/maps/${encodeURIComponent(mapId)}/nodes/${encodeURIComponent(nodeId)}/prior-art`);
}

/** A stored document (e.g. a markdown report) as text, fetched with the session — documents need a signed-in caller. */
export async function fetchMediaText(url: string): Promise<string> {
  const token = getToken();
  const res = await fetch(url.startsWith('/') ? `${BASE_URL}${url}` : url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!res.ok) throw new ApiError(res.status, `Could not read the file (${res.status}).`);
  return res.text();
}

export function aiBraindumpAccept(
  mapId: string,
  parentId: string,
  tree: BraindumpNode[],
): Promise<{ createdCount: number }> {
  return request('/api/ai/braindump/accept', {
    method: 'POST',
    body: JSON.stringify({ mapId, parentId, tree }),
  });
}

// ── Ticket intake (#387) ─────────────────────────────────────────

export interface IntakeRef {
  nodeId: string;
  text: string;
  reason: string;
}

export interface IntakeEstimate {
  estimate: number;
  confidence: 'low' | 'medium' | 'high';
  notes?: string;
  samplesUsed: number;
  effortUnit: string;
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
  /** new | covered | extends | regression — see IntakeExisting for the tickets behind it. */
  verdict: IntakeVerdict;
  existing: IntakeExisting[];
  estimate: IntakeEstimate | null;
}

export type IntakeVerdict = 'new' | 'covered' | 'extends' | 'regression';
export type IntakeRecommendation = 'nothing' | 'comment' | 'reopen' | 'create';

/** An existing ticket the intake found: a map node, or an issue only on the repo. */
export interface IntakeExisting {
  nodeId: string | null;
  issueNumber: number | null;
  url: string | null;
  text: string;
  status: string | null;
  closedAt: string | null;
  /** Done and shipped by a merged PR — reopening is usually wrong. */
  fixedByPr: boolean;
  reason: string;
  recommendation: IntakeRecommendation;
}

export type IntakeAction = 'create' | 'comment' | 'reopen' | 'none';

export interface IntakeExistingActionResponse {
  action: 'comment' | 'reopen';
  existing: {
    nodeId: string | null;
    issueNumber: number | null;
    commentUrl: string | null;
    author: { as: 'user' | 'binding'; login: string | null; fallbackReason?: string } | null;
    warnings: string[];
  };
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
  /** Which backend drafted this turn (Claude runs the tool loop, a local model the JSON path). */
  provider?: { name: string; model: string };
}

/** What the accept step writes — the card's edited state, not the model's proposal. */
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
  /** The created node as stored (not computed) — mobile patches it into its local tree. */
  node: Node;
  issue: {
    number: number;
    html_url: string;
    /** Who the issue shows as author: the acting person, or the repo binding (App / connect token). */
    author?: { as: 'user' | 'binding'; login: string | null; fallbackReason?: string };
  } | null;
  issueError?: string;
  dependencyErrors?: string[];
  /** Set when the ticket names the repo another map plans (wrong-map guard). */
  misfiled?: MisfiledRepo;
  /** Set when the server gave the ticket the map's active version (its gate names versions). */
  versionDefault?: { id: string; name: string };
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
    /** "Create anyway" next to this existing ticket: a "relates to" line is appended. */
    existing?: { nodeId: string | null; issueNumber: number | null } | null;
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

/** Act on an existing ticket instead of creating one: comment, reopen, or record "nothing to do". */
export function aiIntakeExistingAction(
  mapId: string,
  action: 'comment' | 'reopen' | 'none',
  existing: { nodeId: string | null; issueNumber: number | null },
  note: string,
  opts: { intakeId?: string | null } = {},
): Promise<IntakeExistingActionResponse | { action: 'none' }> {
  return request('/api/ai/intake/accept', {
    method: 'POST',
    body: JSON.stringify({
      mapId,
      action,
      existing,
      note,
      intakeId: opts.intakeId ?? null,
    }),
  });
}

export interface GroupProposal {
  kind: 'group';
  memberIds: string[];
  suggestedLabel: string;
  reason: string;
}

export function aiRefineStructure(
  mapId: string,
  nodeId: string,
): Promise<{ proposals: GroupProposal[]; summary: string }> {
  return request('/api/ai/refine_structure', {
    method: 'POST',
    body: JSON.stringify({ mapId, nodeId }),
  });
}

export function aiRefineStructureApply(
  mapId: string,
  parentId: string,
  proposals: Array<Pick<GroupProposal, 'kind' | 'memberIds' | 'suggestedLabel'>>,
): Promise<{ createdCount: number; movedCount: number }> {
  return request('/api/ai/refine_structure/apply', {
    method: 'POST',
    body: JSON.stringify({ mapId, parentId, proposals }),
  });
}

export interface EstimateResult {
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

export function aiEstimate(
  mapId: string,
  opts: { text?: string; nodeId?: string; hint?: string },
): Promise<EstimateResult> {
  return request('/api/ai/estimate', {
    method: 'POST',
    body: JSON.stringify({ mapId, ...opts }),
  });
}

export interface SemanticMatch {
  nodeId: string;
  text: string;
  score: number;
}

export function aiSearch(
  mapId: string,
  q: string,
  limit = 10,
): Promise<{ matches: SemanticMatch[] }> {
  const params = new URLSearchParams({ mapId, q, limit: String(limit) });
  return request(`/api/ai/search?${params.toString()}`);
}

export function aiBackfillEmbeddings(mapId: string): Promise<{ embedded: number; skipped: number; total: number }> {
  return request('/api/ai/embeddings/backfill', {
    method: 'POST',
    body: JSON.stringify({ mapId }),
  });
}

export type AiProviderPreference = 'auto' | 'ollama' | 'anthropic';
export type AiProviderName = 'ollama' | 'anthropic';

export interface AiProviderSettings {
  preference: AiProviderPreference;
}

/**
 * Which AI features this server offers. All false = no-LLM mode; the UI
 * hides the matching affordances instead of showing buttons that 503.
 */
export interface AiCapabilities {
  enabled: boolean;
  chat: boolean;
  structured: boolean;
  embeddings: boolean;
  triage: boolean;
}

export interface AiConfigResponse {
  /** Any LLM configured at all (server-wide). */
  enabled: boolean;
  /** Effective flags — for the map when `aiConfig(mapId)` was asked, else server-wide. */
  capabilities: AiCapabilities;
  /** The map's AI policy (#375), present only when asked for a map. */
  policy?: 'any' | 'local' | 'none';
  model: string;
  active: { name: AiProviderName; model: string } | null;
  preference: AiProviderPreference;
  preferenceHonored: boolean;
  available: { ollama: boolean; anthropic: boolean };
  models: { ollama: string | null; anthropic: string | null };
  /** Reachability of the local backends (#429). */
  health?: { chat: AiBackendHealth; embeddings: AiBackendHealth };
  /** Claude refused (credit, key, overload…): the local model takes its calls until `until`. */
  claudeOutage?: { reason: string; until: string } | null;
  /** Claude refusals that keep coming back (credit, key, access) — shown between windows too, until Claude answers again. */
  claudeRefusals?: ClaudeRefusalView[];
}

export interface AiBackendHealth {
  configured: boolean;
  reachable: boolean | null;
  checkedAt: string | null;
  downSince: string | null;
  /** Only for a signed-in caller. */
  lastError: string | null;
}

export function aiConfig(mapId?: string): Promise<AiConfigResponse> {
  return sharedGet(mapId ? `/api/ai/config?mapId=${encodeURIComponent(mapId)}` : '/api/ai/config');
}

export function getAiProvider(): Promise<AiProviderSettings> {
  return request('/api/system/ai-provider');
}

export function setAiProvider(settings: AiProviderSettings): Promise<AiProviderSettings> {
  return request('/api/system/ai-provider', {
    method: 'PUT',
    body: JSON.stringify(settings),
  });
}

export interface ChatSSEEvent {
  type: 'delta' | 'tool_call' | 'tool_result' | 'step_limit' | 'ask_saved' | 'done' | 'error';
  content?: string;
  id?: string;
  name?: string;
  args?: Record<string, unknown>;
  result?: unknown;
  message?: string;
  code?: string;
  maxSteps?: number;
  /** ask_saved (surface 'showcase', #811/#814): the kept Ask, and whether its answer is going into the wiki. */
  askId?: string;
  docs?: ReaderAskDocs | null;
  docsNote?: string | null;
}

/**
 * Stream a chat conversation with the AI. Returns an async iterator of SSE events.
 * The AI can call tools (create/move/delete nodes) and we get notified of each step.
 *
 * If the underlying stream closes before a `done` or `error` event arrives
 * (e.g. server crash, proxy timeout, killed connection), the generator throws
 * an Error tagged `code: 'AI_DISCONNECTED'` so the UI can surface it instead
 * of silently leaving the user staring at a half-written reply.
 */
export async function* aiChat(
  mapId: string,
  messages: Array<{
    role: string;
    content: string;
    toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown>; result?: unknown }>;
  }>,
  options?: {
    selectedNodeId?: string | null;
    signal?: AbortSignal;
    /** 'showcase': "Ask about this project" — read-only tools, answers with sources. */
    surface?: 'showcase';
    /** surface 'showcase': the chapter the reader has open. */
    chapterId?: string | null;
    /** surface 'showcase': the wiki page the reader asks from — the AI reads it first. */
    page?: string | null;
    /** surface 'showcase': "Dive in more" — build a dive section on this topic of the chapter. */
    dive?: string | null;
    /** surface 'showcase': asked from My page's one box (6/7) — tickets linked, nothing written into the wiki. */
    origin?: 'my-page' | null;
  },
): AsyncGenerator<ChatSSEEvent> {
  yield* streamAnswer<ChatSSEEvent>(
    '/api/ai/chat',
    {
      mapId,
      messages,
      selectedNodeId: options?.selectedNodeId ?? null,
      ...(options?.surface ? { surface: options.surface, chapterId: options.chapterId ?? null } : {}),
      ...(options?.surface && options.page ? { page: options.page } : {}),
      ...(options?.surface && options.dive ? { dive: options.dive } : {}),
      ...(options?.surface && options.origin ? { origin: options.origin } : {}),
    },
    options?.signal,
  );
}

/** A turn of a Discuss conversation, as sent back on the next turn (tool calls with their results). */
export interface DiscussTurn {
  role: 'user' | 'assistant';
  content: string;
  toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown>; result?: unknown }>;
}

/** What Discuss sends while it runs (Questions 6). `proposal` waits for the person's confirm; nothing is recorded by it. */
export type DiscussEvent =
  | { type: 'delta'; content: string }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }
  | { type: 'tool_result'; id: string; name: string; result: string }
  | { type: 'proposal'; proposal: AskDiscussProposal }
  | { type: 'recheck'; recheck: AskRecheck }
  | { type: 'step_limit'; maxSteps: number }
  | { type: 'done' }
  | { type: 'error'; message: string; code?: string };

/** One turn of talking an ask through with the AI. No turns yet: the AI opens. */
export function discussAsk(mapId: string, askId: string, messages: DiscussTurn[], signal?: AbortSignal): AsyncGenerator<DiscussEvent> {
  return streamAnswer<DiscussEvent>(`/api/maps/${mapId}/asks/${encodeURIComponent(askId)}/discuss`, { messages }, signal);
}

/** What Discuss on a PR sends (Questions 10): the ask's events, with a Merge / Leave it proposal. */
export type PrDiscussEvent = Exclude<DiscussEvent, { type: 'proposal' } | { type: 'recheck' }> | { type: 'proposal'; proposal: PrDiscussProposal };

/** One turn of talking a waiting PR through with the AI. No turns yet: the AI opens. */
export function discussPr(mapId: string, nodeId: string, messages: DiscussTurn[], signal?: AbortSignal): AsyncGenerator<PrDiscussEvent> {
  return streamAnswer<PrDiscussEvent>(`/api/maps/${mapId}/nodes/${nodeId}/pr/discuss`, { messages }, signal);
}

// ── PRs that wait on a person (prs_waiting / pr_summary / merge_pr) ──

/** The open PRs a person has to act on: one map, one fleet, or every map the reader can view. */
export function fetchPrsWaiting(scope: { mapId: string } | { fleetId: string } | null): Promise<PrsWaitingList> {
  const path = !scope ? '/api/prs/waiting' : 'mapId' in scope ? `/api/maps/${scope.mapId}/prs/waiting` : `/api/fleets/${scope.fleetId}/prs/waiting`;
  return request<PrsWaitingList>(path);
}

/** pr_summary: the ticket's PR as the forge has it now — its head, CI and newest review. */
export function fetchPrSummary(mapId: string, nodeId: string): Promise<PrSummary> {
  return request<PrSummary>(`/api/maps/${mapId}/nodes/${nodeId}/pr`);
}

/** The newest merge-risk review of the ticket's PR (any head). */
export function fetchMergeReview(mapId: string, nodeId: string): Promise<MergeReview> {
  return request<MergeReview>(`/api/maps/${mapId}/nodes/${nodeId}/merge-review`);
}

/**
 * merge_pr at the head the person saw. A refusal (409: head moved, CI red,
 * conflicts …) throws an ApiError with its code and message.
 */
export function mergePr(mapId: string, nodeId: string, input: { expectedHeadSha: string; whenCiPasses?: boolean }): Promise<MergePrResult> {
  return request<MergePrResult>(`/api/maps/${mapId}/nodes/${nodeId}/pr/merge`, { method: 'POST', body: JSON.stringify(input) });
}

/** What an Ask in the product wiki sends while it runs; `answer` has the whole result. */
export type ProductAskEvent =
  | { type: 'maps'; maps: ProductAskMap[] }
  | { type: 'delta'; content: string }
  | { type: 'tool_call'; id: string; label: string }
  | { type: 'tool_result'; id: string }
  | ({ type: 'answer' } & ProductAskAnswer)
  | { type: 'done' }
  | { type: 'error'; message: string };

/** One question to the wiki of a product. `after`: the asks before it in this conversation. */
export function askProductWiki(productId: string, question: string, after: string[], signal?: AbortSignal): AsyncGenerator<ProductAskEvent> {
  return streamAnswer<ProductAskEvent>(`${productWikiUrl(productId)}/ask`, { question, after }, signal);
}

/** POST, and the server-sent events of the response one by one. */
async function* streamAnswer<E extends { type: string }>(path: string, body: unknown, signal?: AbortSignal): AsyncGenerator<E> {
  const token = getToken();
  const res = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(res.status, body?.error?.message ?? res.statusText, body?.error?.code);
  }

  const reader = res.body?.getReader();
  if (!reader) return;

  const decoder = new TextDecoder();
  let buffer = '';
  let sawTerminal = false;
  // Kept across reads: a long event arrives in several.
  let currentEvent = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';

    for (const line of lines) {
      if (line.startsWith('event: ')) {
        currentEvent = line.slice(7).trim();
      } else if (line.startsWith('data: ') && currentEvent) {
        try {
          const data = JSON.parse(line.slice(6));
          if (currentEvent === 'done' || currentEvent === 'error') sawTerminal = true;
          // The AI may just have written something.
          dropSharedReads();
          yield { type: currentEvent, ...data } as E;
        } catch { /* skip malformed */ }
        currentEvent = '';
      }
    }
  }

  if (!sawTerminal && !signal?.aborted) {
    const err = new Error('Connection to the AI was lost mid-response.');
    (err as Error & { code?: string }).code = 'AI_DISCONNECTED';
    throw err;
  }
}

// ── Triage decisions (#92, #93, #94) ─────────────────────────────
//
// Mirrors the server-side `triage_decisions` table. Operator drives
// review via three actions: confirm (mark reviewed), override (pick
// a different placement), and reclassify (re-run the LLM).

export type TriageDecisionKind = 'place' | 'skip' | 'uncertain';

export interface TriageDecision {
  id: string;
  mapId: string;
  externalId: string; // "owner/repo#NNN"
  issueTitle: string;
  issueState: 'open' | 'closed';
  decision: TriageDecisionKind;
  reason: string;
  confidence: number; // 0-100
  placedNodeId: string | null;
  /**
   * The LLM's most recent suggested parent (for `place` decisions).
   * Distinct from `placedNodeId` — the suggestion is the LLM's pick;
   * `placedNodeId` is set only when a node was actually created. On
   * low-confidence places, the suggestion is what the Override modal
   * pre-selects.
   *
   * Operator overrides do NOT update this field — it always reflects
   * the latest LLM suggestion, so the audit history can show "Claude
   * suggested X, operator chose Y".
   */
  suggestedParentNodeId: string | null;
  decidedAt: string;
  decidedBy: 'auto' | 'operator';
  reviewed: boolean;
  reviewedAt: string | null;
  reviewedBy: string | null;
  /** Web URL of the issue on the map's forge (github.com or self-hosted). */
  issueUrl?: string;
}

export interface ListTriageDecisionsFilters {
  reviewed?: boolean;
  decision?: TriageDecisionKind;
  limit?: number;
  /** Phase 2 (#95): inclusive lower bound on confidence (0–100). */
  minConfidence?: number;
  /** Phase 2 (#95): inclusive upper bound on confidence (0–100). */
  maxConfidence?: number;
  /** Phase 2 (#95): exact-match on the GH state captured at decision time. */
  issueState?: 'open' | 'closed';
  /** Phase 2 (#95): only rows decided at or after this ISO timestamp. */
  since?: string;
}

export interface ListTriageDecisionsResponse {
  mapId: string;
  total: number;
  decisions: TriageDecision[];
}

/** Is triage itself broken (#320)? One state over the map's pending decisions. */
export interface TriagePipelineResponse {
  broken: boolean;
  stale?: boolean;
  count: number;
  cause: string | null;
  since: string | null;
  pending: number;
}

export function fetchTriagePipeline(mapId: string): Promise<TriagePipelineResponse> {
  return request<TriagePipelineResponse>(`/api/maps/${mapId}/triage-pipeline`);
}

export function listTriageDecisions(
  mapId: string,
  filters: ListTriageDecisionsFilters = {},
): Promise<ListTriageDecisionsResponse> {
  const qs = new URLSearchParams();
  if (filters.reviewed !== undefined) qs.set('reviewed', String(filters.reviewed));
  if (filters.decision) qs.set('decision', filters.decision);
  if (filters.limit) qs.set('limit', String(filters.limit));
  if (filters.minConfidence !== undefined) qs.set('minConfidence', String(filters.minConfidence));
  if (filters.maxConfidence !== undefined) qs.set('maxConfidence', String(filters.maxConfidence));
  if (filters.issueState) qs.set('issueState', filters.issueState);
  if (filters.since) qs.set('since', filters.since);
  const q = qs.toString();
  return laterGet<ListTriageDecisionsResponse>(
    `/api/maps/${mapId}/triage-decisions${q ? `?${q}` : ''}`,
  );
}

export interface OverrideTriageBody {
  decision: TriageDecisionKind;
  parentNodeId?: string;
  reason?: string;
}

export interface OverrideTriageResponse {
  decisionId: string;
  status: 'placed' | 'moved' | 'already_placed' | 'skip' | 'uncertain';
  nodeId: string | null;
}

export function overrideTriageDecision(
  mapId: string,
  decisionId: string,
  body: OverrideTriageBody,
): Promise<OverrideTriageResponse> {
  return request<OverrideTriageResponse>(
    `/api/maps/${mapId}/triage-decisions/${decisionId}/override`,
    {
      method: 'POST',
      body: JSON.stringify(body),
    },
  );
}

export interface ReclassifyTriageResponse {
  decisionId: string;
  decision: TriageDecisionKind;
  confidence: number;
  reason: string;
  parentNodeId: string | null;
  /**
   * The (potentially-just-nulled) placedNodeId after reclassify. When
   * a previously-placed row reclassifies to skip/uncertain, the server
   * nulls this; surfacing it here saves the client a refetch.
   * (#100 Round 2 nit from Ray.)
   */
  placedNodeId: string | null;
  /**
   * The LLM's newly-suggested parent. Always reflects what was just
   * written to the row's `suggestedParentNodeId` column — null on
   * skip/uncertain, the suggested epic UUID on place.
   */
  suggestedParentNodeId: string | null;
}

export function reclassifyTriageDecision(
  mapId: string,
  decisionId: string,
): Promise<ReclassifyTriageResponse> {
  return request<ReclassifyTriageResponse>(
    `/api/maps/${mapId}/triage-decisions/${decisionId}/reclassify`,
    { method: 'POST' },
  );
}

export interface ConfirmTriageResponse {
  decisionId: string;
  status: 'confirmed';
  nodeId: string | null;
}

/**
 * Confirm a triage decision (mark reviewed). Hits the dedicated
 * `/confirm` route — does NOT send a `parentNodeId`. The original
 * implementation routed through `overrideTriageDecision` with
 * `parentNodeId: decision.placedNodeId`, which fell through the
 * override's already-placed branch and self-loop'd the node
 * (`moveNode(placedNodeId, placedNodeId)`). Ray flagged this on the
 * #100 review — splitting into a dedicated route makes the misuse
 * impossible at the API boundary.
 */
export function confirmTriageDecision(
  mapId: string,
  decision: TriageDecision,
): Promise<ConfirmTriageResponse> {
  return request<ConfirmTriageResponse>(
    `/api/maps/${mapId}/triage-decisions/${decision.id}/confirm`,
    { method: 'POST' },
  );
}

// ── Bulk variants (#95 Phase 2) ──────────────────────────────────
//
// Each variant accepts `{ decisionIds: string[] }` and returns
// `{ mapId, results: BulkTriageItem[] }` where each item is either
// `{ id, status, ... }` (success) or `{ id, error: { code, message } }`
// (per-item failure). HTTP is always 200 unless the whole batch is
// rejected (bad auth, malformed body) — a single bad row in an
// otherwise-valid batch is reported per-item, not as a batch-level error.

export interface BulkTriageItemOk {
  id: string;
  status: string;
  nodeId?: string | null;
  decision?: TriageDecisionKind;
  confidence?: number;
  reason?: string;
  placedNodeId?: string | null;
  /**
   * Populated by bulk-reclassify per-item results — mirrors the
   * single-reclassify response shape so the UI can pre-select the
   * new LLM suggestion in the Override modal without a refetch.
   */
  suggestedParentNodeId?: string | null;
}

export interface BulkTriageItemErr {
  id: string;
  error: { code: string; message: string };
}

export type BulkTriageItem = BulkTriageItemOk | BulkTriageItemErr;

/**
 * Phase 3 follow-up (#102 item 8): `results` preserves the order of the
 * submitted `decisionIds` array AFTER dedupe — the server strips repeated
 * ids (UI double-tap) before iterating, so a request with
 * `decisionIds=['a', 'b', 'a']` yields a 2-item `results` array `[a, b]`,
 * not 3 items. Callers that need to correlate `results[i]` to a specific
 * input id should match on `results[i].id` rather than relying on
 * positional alignment with the raw submitted array.
 *
 * `mapId` echoes the path parameter so a client that received the response
 * via a fan-out (multiple maps) can route results.
 */
export interface BulkTriageResponse {
  mapId: string;
  results: BulkTriageItem[];
}

export function bulkConfirmTriageDecisions(
  mapId: string,
  decisionIds: string[],
): Promise<BulkTriageResponse> {
  return request<BulkTriageResponse>(
    `/api/maps/${mapId}/triage-decisions/bulk-confirm`,
    {
      method: 'POST',
      body: JSON.stringify({ decisionIds }),
    },
  );
}

export function bulkOverrideTriageDecisions(
  mapId: string,
  decisionIds: string[],
  parentNodeId: string,
): Promise<BulkTriageResponse> {
  return request<BulkTriageResponse>(
    `/api/maps/${mapId}/triage-decisions/bulk-override`,
    {
      method: 'POST',
      body: JSON.stringify({ decisionIds, parentNodeId }),
    },
  );
}

export function bulkReclassifyTriageDecisions(
  mapId: string,
  decisionIds: string[],
): Promise<BulkTriageResponse> {
  return request<BulkTriageResponse>(
    `/api/maps/${mapId}/triage-decisions/bulk-reclassify`,
    {
      method: 'POST',
      body: JSON.stringify({ decisionIds }),
    },
  );
}

// ── Not-in-MindBlown unified view (#140) ─────────────────────────
//
// Surfaces every GitHub ticket that isn't currently a node in this map,
// split into four buckets:
//   - 'skipped'         — decision=skip AND reviewed=true
//   - 'pending-skipped' — decision=skip AND reviewed=false
//   - 'uncertain'       — decision=uncertain
//   - 'orphan'          — no triage row + no node carrying the externalId
//
// The orphan bucket needs a live GitHub fetch via importGitHubIssues; if
// GitHub isn't configured (or the API call fails) we still return the
// decision-row buckets and signal the orphan-bucket state via
// `orphansAvailable` + `orphansError`.

export type NotInMindBlownBucket =
  | 'skipped'
  | 'pending-skipped'
  | 'uncertain'
  | 'orphan';

export interface NotInMindBlownItem {
  kind: NotInMindBlownBucket;

  // Decision-row buckets (skipped/pending-skipped/uncertain) carry these.
  // Orphans have neither.
  triageDecisionId?: string;
  decision?: 'skip' | 'uncertain';
  reason?: string;
  confidence?: number;
  decidedAt?: string;

  // Common fields — always set.
  externalId: string; // "owner/repo#NNN"
  issueTitle: string;
  issueState: 'open' | 'closed';
  issueUrl: string;
}

export interface ListNotInMindBlownFilters {
  /** Narrow to one bucket (or pass 'all' / omit to get everything). */
  bucket?: NotInMindBlownBucket | 'all' | 'orphans';
  /** Default 50, hard cap 200. */
  limit?: number;
  /** ISO timestamp — applies only to decision-row buckets. */
  since?: string;
}

export interface ListNotInMindBlownResponse {
  mapId: string;
  bucket: string;
  total: number;
  returned: number;
  /** False when GitHub isn't configured or the import call failed. */
  orphansAvailable: boolean;
  /** Set when orphansAvailable is false, explains why. */
  orphansError: string | null;
  items: NotInMindBlownItem[];
  /**
   * Pre-pagination per-bucket counts. Reflects the true backlog size
   * even when `items` is short (default limit=50, hard cap 200). The
   * "Not in MindBlown" view uses these to label the trigger banner +
   * size the drift-audit slider correctly — without them the slider
   * caps at min(orphanCount, items.length) which is wrong whenever
   * the orphan tail is bigger than the page.
   *
   * Optional for compatibility with pre-2026-06-08 servers; UI falls
   * back to counting `items` when the field is absent.
   */
  counts?: {
    orphan: number;
    skipped: number;
    'pending-skipped': number;
    uncertain: number;
  };
}

export interface OrphanImportBody {
  externalId: string;
  issueTitle: string;
  issueState?: 'open' | 'closed';
  parentNodeId: string;
  reason?: string;
}

export interface OrphanImportResponse {
  decisionId: string | null;
  nodeId: string | null;
  status: 'imported';
}

export function importOrphanIssue(
  mapId: string,
  body: OrphanImportBody,
): Promise<OrphanImportResponse> {
  return request<OrphanImportResponse>(
    `/api/maps/${mapId}/triage-decisions/orphan-import`,
    {
      method: 'POST',
      body: JSON.stringify(body),
    },
  );
}

export interface OrphanSkipBody {
  externalId: string;
  issueTitle: string;
  issueState?: 'open' | 'closed';
  reason?: string;
}

export interface OrphanSkipResponse {
  decisionId: string | null;
  status: 'skipped';
}

export function skipOrphanIssue(
  mapId: string,
  body: OrphanSkipBody,
): Promise<OrphanSkipResponse> {
  return request<OrphanSkipResponse>(
    `/api/maps/${mapId}/triage-decisions/orphan-skip`,
    {
      method: 'POST',
      body: JSON.stringify(body),
    },
  );
}

/**
 * Manual per-map drift audit. Pushes a single batch of orphans through
 * auto-backfill (= per-issue triage + placement), instead of waiting for
 * the daily scheduled sweep to chew through them ~50/day.
 *
 * - `max` is the upper bound on issues processed in this one call.
 *   Pass undefined to process every drifted issue in one shot.
 * - Returns counters the caller renders in a toast / inline summary.
 */
export interface DriftAuditRunResponse {
  mapId: string;
  mapName: string;
  drift: { onlyInGitHub: number; exampleIssues: number[] };
  autoBackfill: {
    totalImported: number;
    totalManualPending: number;
    outcomes: Array<
      | { mapId: string; mapName: string; kind: 'healed'; imported: number }
      | { mapId: string; mapName: string; kind: 'over-cap'; pending: number }
      | { mapId: string; mapName: string; kind: 'failed'; pending: number; reason: string }
    >;
  };
  counts: {
    driftedIssues: number;
    /**
     * Total orphans actually run through Claude this batch. Sum of
     * placed + skipped + uncertain. Reflects the operator's slider
     * cap, NOT the full orphan count (which is driftedIssues).
     */
    triaged: number;
    /** Decision='place' → node was auto-created. */
    placed: number;
    /** Decision='skip' → triage row, no node. Finished, not pending. */
    skipped: number;
    /** Decision='uncertain' → goes to Pending review tab. */
    uncertain: number;
    /** Per-issue ingest failures (network, LLM timeout, etc.). */
    errored: number;
    /**
     * Orphans NOT processed this run because they were above the
     * operator's slider cap. These remain orphans and need another
     * audit run to clear.
     */
    queuedForNextRun: number;
    elapsedMs: number;
    /** @deprecated Use `placed` instead. Kept for the old banner. */
    imported?: number;
    /** @deprecated Use `queuedForNextRun` instead. */
    manualPending?: number;
  };
}

export function runDriftAuditForMap(
  mapId: string,
  opts: { max?: number } = {},
): Promise<DriftAuditRunResponse> {
  const qs = new URLSearchParams();
  if (opts.max != null) qs.set('max', String(opts.max));
  const q = qs.toString();
  return request<DriftAuditRunResponse>(
    `/api/maps/${mapId}/triage-decisions/drift-audit/run${q ? `?${q}` : ''}`,
    { method: 'POST' },
  );
}

export function listNotInMindBlown(
  mapId: string,
  filters: ListNotInMindBlownFilters = {},
): Promise<ListNotInMindBlownResponse> {
  const qs = new URLSearchParams();
  if (filters.bucket) {
    // Server accepts 'orphan' as a bucket value but the user-facing
    // filter is plural ('orphans'); honor either spelling on the way
    // out. The server validation matches both.
    qs.set('bucket', filters.bucket === 'orphan' ? 'orphans' : filters.bucket);
  }
  if (filters.limit) qs.set('limit', String(filters.limit));
  if (filters.since) qs.set('since', filters.since);
  const q = qs.toString();
  return request<ListNotInMindBlownResponse>(
    `/api/maps/${mapId}/triage-decisions/not-in-mindblown${q ? `?${q}` : ''}`,
  );
}

// ── Plan lint (plan-health panel, docs/plan-linter.md) ────────────

export interface LintAction {
  id: string;
  label: string;
  /** Safe to apply to every finding of the rule in one click. */
  bulk: boolean;
}

export interface LintFinding {
  nodeId: string | null;
  nodeText: string | null;
  priority: string | null;
  detail: string;
  dismissed: boolean;
  /** One-click fixes the finding offers, most conservative first. */
  actions?: LintAction[];
}

export interface LintFixOutcome {
  action: string;
  changedFields: string[];
  issue?: { externalId: string; state: 'open' | 'closed' };
}

export function applyLintFix(
  mapId: string,
  ruleId: string,
  nodeId: string,
  action: string,
): Promise<LintFixOutcome> {
  return request<LintFixOutcome>(`/api/maps/${mapId}/lint/fix`, {
    method: 'POST',
    body: JSON.stringify({ ruleId, nodeId, action }),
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
  warnCount: number;
  infoCount: number;
  rules: LintRuleReport[];
}

export function fetchLint(mapId: string): Promise<LintReport> {
  return request<LintReport>(`/api/maps/${mapId}/lint`);
}

/** nodeId null mutes the rule for the whole map. */
export function dismissLintFinding(
  mapId: string,
  ruleId: string,
  nodeId: string | null,
): Promise<unknown> {
  return request(`/api/maps/${mapId}/lint/dismissals`, {
    method: 'POST',
    body: JSON.stringify({ ruleId, nodeId }),
  });
}

export function undismissLintFinding(
  mapId: string,
  ruleId: string,
  nodeId: string | null,
): Promise<unknown> {
  const params = new URLSearchParams({ ruleId });
  if (nodeId) params.set('nodeId', nodeId);
  return request(`/api/maps/${mapId}/lint/dismissals?${params}`, { method: 'DELETE' });
}

/** Pace for the Cockpit (#pace): the server's velocity measurement, daily series included. */
export interface VelocityPaceResponse {
  windowDays: number;
  nominalCapacity: number;
  effortUnit: string;
  paceRatio: number;
  daily: Array<{ day: string; completed: number; completions: number }>;
  bulkEventsExcluded: number;
}

export function fetchVelocity(mapId: string, windowDays = 14): Promise<VelocityPaceResponse> {
  return request<VelocityPaceResponse>(`/api/maps/${mapId}/velocity?windowDays=${windowDays}`);
}

// ── Repo docs (#550) — mirrors tool-kit RepoDocsList / RepoDocText ──

export interface RepoDocsList {
  /** `fileWebUrlBase` + an encoded repo path = that file on the branch, on the forge. */
  repo: { owner: string; name: string; branch: string; webUrl: string; fileWebUrlBase: string };
  treeSha: string;
  /**
   * `readerHidden` (editors only): readers of the map don't see this doc, and why. Readers get no such doc.
   * `title`: a wiki page's own title; absent for other files.
   * `topicByAi` (editors only): the map's AI chose the topic and no person has confirmed it. `topicWeakFit`: and the page only half fits it.
   * `mainPage`: the page that explains this one's subject in full; `mapName` when it is on another map.
   * `topicFirst`: its place among the picked first pages of its topic, 1 = first.
   */
  docs: { path: string; sha: string; size: number; title?: string; readerHidden?: string; mainPage?: { mapId: string; path: string; title: string; mapName?: string }; topicId?: string; topicByAi?: true; topicWeakFit?: true; topicFirst?: number }[];
  /** The map's wiki topics, in order; a reader gets only those with a page they may see. Of a product's shared list only its owner gets all. */
  topics?: WikiTopic[];
  /** The topics are the product's, one list for all its maps. `canEdit`: this person may change that list. */
  sharedTopics?: { productId: string; productName: string; canEdit: boolean };
  /** Editors only: suggested topics wait for a review in "Edit topics". */
  topicSuggestionWaits?: true;
  truncated: boolean;
}

export interface RepoDocText {
  path: string;
  sha: string;
  size: number;
  text: string;
  /** False: not valid UTF-8 — the server refuses a proposal, so no Edit. */
  utf8: boolean;
  webUrl: string;
}

export function listRepoDocs(mapId: string): Promise<RepoDocsList> {
  return sharedGet<RepoDocsList>(`/api/maps/${mapId}/docs`);
}

/** What readers may see (Team onboarding 2/6) — mirrors core ReaderVisibility / tool-kit ReaderVisibilityView. */
export interface ReaderVisibility {
  hidden: string[];
  shown: string[];
  hideFlagged: boolean;
}

export interface ReaderVisibilityView {
  setting: ReaderVisibility;
  /** The map never set it: `setting` is the defaults. */
  isDefault: boolean;
  defaults: ReaderVisibility;
  /** The docs readers don't see now, with why. */
  hiddenDocs: { path: string; reason: string }[];
}

/** Admin only. */
export function getReaderVisibility(mapId: string): Promise<ReaderVisibilityView> {
  return request<ReaderVisibilityView>(`/api/maps/${mapId}/docs/visibility`);
}

/** Admin only; null = back to the defaults. */
export function setReaderVisibility(mapId: string, setting: ReaderVisibility | null): Promise<ReaderVisibilityView> {
  return request<ReaderVisibilityView>(`/api/maps/${mapId}/docs/visibility`, { method: 'PUT', body: JSON.stringify(setting) });
}

/** The doc-drift sweep's runs, newest first (Wiki 5/5 reads them for the pages' freshness). */
export function listDocDriftRuns(mapId: string, limit = 50): Promise<{ runs: DocDriftRun[]; running: boolean }> {
  return laterGet(`/api/maps/${mapId}/doc-drift/runs?limit=${limit}`);
}

// ── Wiki bookmarks — your own (2/3, view is enough) and the team's "Start here" (3/3, edit to change) ──

const wikiQuestionsUrl = (mapId: string) => `/api/maps/${encodeURIComponent(mapId)}/wiki/questions`;

/** The open questions on the map's wiki pages. */
export function listWikiQuestions(mapId: string): Promise<WikiQuestionList> {
  return laterGet<WikiQuestionList>(wikiQuestionsUrl(mapId));
}

/** Those the caller is asked now. */
export function listWikiQuestionsForMe(mapId: string): Promise<{ items: WikiQuestionForMe[] }> {
  return laterGet<{ items: WikiQuestionForMe[] }>(`${wikiQuestionsUrl(mapId)}/for-me`);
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

/** The team's bookmarks, then your own (`scope` on each), each by position. */
export async function listWikiBookmarks(mapId: string): Promise<WikiBookmark[]> {
  return (await request<{ bookmarks: WikiBookmark[] }>(`/api/maps/${mapId}/wiki/bookmarks`)).bookmarks;
}

/** Bookmark a page (no headingId) or a section, to your own list or the team's (`scope: 'team'`, edit); already there → that one. */
export async function addWikiBookmark(mapId: string, input: { docPath: string; headingId?: string | null; label?: string; scope?: 'mine' | 'team' }): Promise<WikiBookmark> {
  return (await request<{ bookmark: WikiBookmark }>(`/api/maps/${mapId}/wiki/bookmarks`, { method: 'POST', body: JSON.stringify(input) })).bookmark;
}

/** Remove one of your own, or unpin a team one (edit). */
export async function removeWikiBookmark(mapId: string, bookmarkId: string): Promise<void> {
  await request<void>(`/api/maps/${mapId}/wiki/bookmarks/${encodeURIComponent(bookmarkId)}`, { method: 'DELETE' });
}

/** Rename and/or move one of your own, or a team one (edit). */
export async function updateWikiBookmark(mapId: string, bookmarkId: string, patch: { label?: string; position?: number }): Promise<WikiBookmark> {
  return (await request<{ bookmark: WikiBookmark }>(`/api/maps/${mapId}/wiki/bookmarks/${encodeURIComponent(bookmarkId)}`, { method: 'PATCH', body: JSON.stringify(patch) })).bookmark;
}

// ── Wiki topics (edit on the map; the list itself comes with listRepoDocs) ──

export function addWikiTopics(mapId: string, names: string[]): Promise<unknown> {
  return request(`/api/maps/${mapId}/wiki/topics`, { method: 'POST', body: JSON.stringify({ names }) });
}

/** `forProduct`: the mark "for the whole product", on a list the maps of a product share. */
export interface WikiTopicPatch {
  name?: string;
  position?: number;
  forProduct?: boolean;
}

/** Rename, move (position 1 = first) and/or mark. */
export function updateWikiTopic(mapId: string, topicId: string, patch: WikiTopicPatch): Promise<unknown> {
  return request(`/api/maps/${mapId}/wiki/topics/${encodeURIComponent(topicId)}`, { method: 'PATCH', body: JSON.stringify(patch) });
}

/** Its pages are "Not sorted yet" again. */
export function deleteWikiTopic(mapId: string, topicId: string): Promise<unknown> {
  return request(`/api/maps/${mapId}/wiki/topics/${encodeURIComponent(topicId)}`, { method: 'DELETE' });
}

export function setWikiPageTopic(mapId: string, path: string, topicId: string | null): Promise<unknown> {
  return request(`/api/maps/${mapId}/wiki/page-topic`, { method: 'PUT', body: JSON.stringify({ path, topicId }) });
}

/** The up to 3 pages that come first in a topic, in order; [] = none. */
export function setWikiFirstPages(mapId: string, topicId: string, pages: string[]): Promise<unknown> {
  return request(`/api/maps/${mapId}/wiki/topics/${encodeURIComponent(topicId)}/first-pages`, { method: 'PUT', body: JSON.stringify({ pages }) });
}

/** The map's AI proposes; nothing changes until approved. */
export async function suggestWikiTopics(mapId: string): Promise<WikiTopicSuggestion | null> {
  return (await request<{ suggestion: WikiTopicSuggestion | null }>(`/api/maps/${mapId}/wiki/topic-suggestion`, { method: 'POST', body: '{}' })).suggestion;
}

/** "Propose a structure": what the map has none of, topics and/or "Start here" pages. One that waits comes back as it is. */
export async function suggestWikiStructure(mapId: string): Promise<WikiTopicSuggestion | null> {
  return (await request<{ suggestion: WikiTopicSuggestion | null }>(`/api/maps/${mapId}/wiki/topic-suggestion`, { method: 'POST', body: JSON.stringify({ structure: true }) })).suggestion;
}

export async function getWikiTopicSuggestion(mapId: string): Promise<WikiTopicSuggestion | null> {
  return (await request<{ suggestion: WikiTopicSuggestion | null }>(`/api/maps/${mapId}/wiki/topic-suggestion`)).suggestion;
}

export function approveWikiTopicSuggestion(mapId: string, id: string, reviewed: Pick<WikiTopicSuggestion, 'topics' | 'pages'> & { startHere: string[] }): Promise<unknown> {
  return request(`/api/maps/${mapId}/wiki/topic-suggestion/${encodeURIComponent(id)}/approve`, { method: 'POST', body: JSON.stringify(reviewed) });
}

export async function dropWikiTopicSuggestion(mapId: string, id: string): Promise<void> {
  await request<void>(`/api/maps/${mapId}/wiki/topic-suggestion/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// ── The product wiki: the wikis of all maps of a product the reader can view ──

const productWikiUrl = (productId: string) => `/api/products/${encodeURIComponent(productId)}/wiki`;

export function getProductWiki(productId: string): Promise<ProductWiki> {
  return request<ProductWiki>(productWikiUrl(productId));
}

/** Whether a question can be asked there now, and which maps an answer leaves out. */
export function getProductAskInfo(productId: string): Promise<ProductAskInfo> {
  return request<ProductAskInfo>(`${productWikiUrl(productId)}/ask`);
}

/** One of the questions asked there, with the doc change its answer started. */
export function getProductAsk(productId: string, askId: string): Promise<ReaderAsk & { docChange: DocChange | null }> {
  return request(`${productWikiUrl(productId)}/asks/${askId}`);
}

/** "Add this to the docs"; `mapId` when the reader had to choose the map. */
export function addProductAskToDocs(productId: string, askId: string, mapId?: string): Promise<DocChange> {
  return request(`${productWikiUrl(productId)}/asks/${askId}/docs`, { method: 'POST', body: JSON.stringify(mapId ? { mapId } : {}) });
}

export function rateProductAsk(productId: string, askId: string, rating: 'up' | 'down', note?: string): Promise<ReaderAsk> {
  return request(`${productWikiUrl(productId)}/asks/${askId}/rating`, { method: 'POST', body: JSON.stringify({ rating, note: note ?? null }) });
}

export function searchProductWiki(productId: string, query: string): Promise<ProductWikiSearch> {
  return request<ProductWikiSearch>(`${productWikiUrl(productId)}/search?q=${encodeURIComponent(query)}`);
}

/** Pages that cover the same subject: the last check, and the groups that wait or are being saved. */
export function getWikiOverlaps(productId: string): Promise<WikiOverlaps> {
  return request<WikiOverlaps>(`${productWikiUrl(productId)}/overlaps`);
}

/** Owner only. It runs in the background: ask `getWikiOverlaps` until it is done. */
export function checkWikiOverlaps(productId: string): Promise<WikiOverlaps> {
  return request<WikiOverlaps>(`${productWikiUrl(productId)}/overlaps/check`, { method: 'POST', body: '{}' });
}

/** Saves nothing. */
export function draftWikiOverlap(productId: string, groupId: string, input: { decision: 'main' | 'merge'; main: WikiPageRef; covered: WikiPageRef[] }): Promise<WikiOverlapDraft> {
  return request<WikiOverlapDraft>(`${productWikiUrl(productId)}/overlaps/${encodeURIComponent(groupId)}/draft`, { method: 'POST', body: JSON.stringify(input) });
}

export function decideWikiOverlap(
  productId: string,
  groupId: string,
  input: { decision: WikiOverlapDecision; main?: WikiPageRef; changes?: Array<WikiPageRef & { baseSha: string; text: string }> },
): Promise<WikiOverlaps> {
  return request<WikiOverlaps>(`${productWikiUrl(productId)}/overlaps/${encodeURIComponent(groupId)}/decide`, { method: 'POST', body: JSON.stringify(input) });
}

export async function removeWikiMainPage(productId: string, page: WikiPageRef): Promise<void> {
  await request<void>(`${productWikiUrl(productId)}/main-page?${new URLSearchParams({ mapId: page.mapId, path: page.path })}`, { method: 'DELETE' });
}

/** Owner only, like every change to the product's list. On: seeded from the maps' lists. Off: the product's list is deleted, each map has its own again. */
export function setProductSharedTopics(productId: string, on: boolean): Promise<unknown> {
  return request(`${productWikiUrl(productId)}/shared-topics`, { method: 'PUT', body: JSON.stringify({ on }) });
}

export function addProductWikiTopics(productId: string, names: string[]): Promise<unknown> {
  return request(`${productWikiUrl(productId)}/topics`, { method: 'POST', body: JSON.stringify({ names }) });
}

export function updateProductWikiTopic(productId: string, topicId: string, patch: WikiTopicPatch): Promise<unknown> {
  return request(`${productWikiUrl(productId)}/topics/${encodeURIComponent(topicId)}`, { method: 'PATCH', body: JSON.stringify(patch) });
}

export function deleteProductWikiTopic(productId: string, topicId: string): Promise<unknown> {
  return request(`${productWikiUrl(productId)}/topics/${encodeURIComponent(topicId)}`, { method: 'DELETE' });
}

/** Over all maps of the product; edit on the maps of the pages. */
export function setProductFirstPages(productId: string, topicId: string, pages: WikiPageRef[]): Promise<unknown> {
  return request(`${productWikiUrl(productId)}/topics/${encodeURIComponent(topicId)}/first-pages`, { method: 'PUT', body: JSON.stringify({ pages }) });
}

/** In a product's suggestion a page's `path` is its key (core productPageKey). */
export async function suggestProductWikiTopics(productId: string): Promise<WikiTopicSuggestion | null> {
  return (await request<{ suggestion: WikiTopicSuggestion | null }>(`${productWikiUrl(productId)}/topic-suggestion`, { method: 'POST', body: '{}' })).suggestion;
}

export async function getProductWikiTopicSuggestion(productId: string): Promise<WikiTopicSuggestion | null> {
  return (await request<{ suggestion: WikiTopicSuggestion | null }>(`${productWikiUrl(productId)}/topic-suggestion`)).suggestion;
}

export function approveProductWikiTopicSuggestion(productId: string, id: string, reviewed: Pick<WikiTopicSuggestion, 'topics' | 'pages'>): Promise<unknown> {
  return request(`${productWikiUrl(productId)}/topic-suggestion/${encodeURIComponent(id)}/approve`, { method: 'POST', body: JSON.stringify(reviewed) });
}

export async function dropProductWikiTopicSuggestion(productId: string, id: string): Promise<void> {
  await request<void>(`${productWikiUrl(productId)}/topic-suggestion/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function readRepoDoc(mapId: string, path: string): Promise<RepoDocText> {
  return request<RepoDocText>(`/api/maps/${mapId}/docs/file?path=${encodeURIComponent(path)}`);
}

/** #552 — branch + commit + PR, merged at once when `live`; else `reason` says why it waits. 409 CONFLICT when the doc moved on since `baseSha`. `baseSha: null` = a new page, with its `topicId` if it has one; 409 EXISTS when one is there. */
export function proposeRepoDocEdit(
  mapId: string,
  input: { path: string; text: string; baseSha: string | null; message?: string; topicId?: string },
): Promise<{ path: string; branch: string; commitSha: string; pullRequest: { number: number; url: string }; live?: boolean; reason?: string }> {
  return request(`/api/maps/${mapId}/docs/propose`, { method: 'POST', body: JSON.stringify(input) });
}

/** An image a doc embeds — fetched with the token, since an <img src> carries none. Revalidated by ETag (the blob sha) on every fetch. */
export async function fetchRepoImage(mapId: string, path: string): Promise<Blob> {
  const token = getToken();
  const res = await fetch(`${BASE_URL}/api/maps/${mapId}/docs/image?path=${encodeURIComponent(path)}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) throw new ApiError(res.status, `Image failed: HTTP ${res.status}`);
  return res.blob();
}

// ── Setup catalogue ─────────────────────────────────────────────

/** The map's capabilities, on or off (map admins). */
export function getMapSetup(mapId: string): Promise<MapSetupView> {
  return request(`/api/maps/${mapId}/setup`);
}

/** The signed-in person's own capabilities. */
export function getMySetup(): Promise<PersonSetupView> {
  return request('/api/me/setup');
}

// ── Showcase (core showcase.ts; server routes/showcase.ts) ──────

/** The map's showcase as this reader sees it; `showcase` null = none yet (or a draft, for a non-admin). */
export function getShowcase(mapId: string): Promise<ShowcaseView> {
  return sharedGet(`/api/maps/${mapId}/showcase`);
}

/** Publish or take back to draft (map admins). */
export function setShowcaseStatus(mapId: string, status: Showcase['status']): Promise<{ showcase: Showcase }> {
  return request(`/api/maps/${mapId}/showcase`, { method: 'PUT', body: JSON.stringify({ status }) });
}

/** Where a reader's question to the map owner went (server services/showcaseQuestion). */
export interface ShowcaseQuestionOutcome {
  node: { id: string; text: string };
  answerer: string;
  onQuestionsCard: boolean;
}

/** Send a question the showcase chat could not answer to the map owner (view is enough). */
export function askShowcaseOwner(mapId: string, question: string, context?: string | null): Promise<ShowcaseQuestionOutcome> {
  return request(`/api/maps/${mapId}/showcase/questions`, { method: 'POST', body: JSON.stringify({ question, context: context ?? undefined }) });
}

/** My page 6/7: "I have an idea" — a parked (later) node through the ticket intake, credited to the caller (an idea-giver or edit; 20 a day). */
export function addMyPageIdea(mapId: string, text: string): Promise<{ node: { id: string; text: string; parentId: string | null } }> {
  return request(`/api/maps/${mapId}/my-page/ideas`, { method: 'POST', body: JSON.stringify({ text }) });
}

/** My page 6/7: how long a question takes on this map — the median of its answered Asks; null = none timed yet. */
export function fetchMyPageAskTiming(mapId: string): Promise<{ policy: 'any' | 'local' | 'none'; typicalMs: number | null; samples: number }> {
  return request(`/api/maps/${mapId}/my-page/ask-timing`);
}

/** "This is wrong" (Showcase 8/12): the map's AI says whether the reader wants a product change or a text fix (view is enough). */
export function checkShowcaseWrong(mapId: string, input: ShowcaseWrongCheckInput): Promise<ShowcaseWrongCheck> {
  return request(`/api/maps/${mapId}/showcase/wrong/check`, { method: 'POST', body: JSON.stringify(input) });
}

/**
 * "Add this to the docs" (Showcase 15, view is enough): the map's AI writes a docs/ section on the
 * question's topic from the code; a second check; merged on its own when every guard holds, else a PR that waits.
 */
export function addAnswerToDocs(mapId: string, question: string): Promise<DocChange> {
  return request(`/api/maps/${mapId}/showcase/ask/docs`, { method: 'POST', body: JSON.stringify({ question }) });
}

export type DocChangeResult = DocChange;

/** A reader's Ask (#811) with the doc change its answer started (#814) — the asker or a map admin. */
export function getReaderAsk(mapId: string, askId: string): Promise<ReaderAsk & { docChange: DocChange | null }> {
  return request(`/api/maps/${mapId}/reader-asks/${askId}`);
}

/** Thumbs up / down on the asker's own answer (#819); a thumbs down files a ticket for the operator. */
export function rateReaderAsk(mapId: string, askId: string, rating: 'up' | 'down' | null, note?: string): Promise<ReaderAsk> {
  return request(`/api/maps/${mapId}/reader-asks/${askId}/rating`, { method: 'POST', body: JSON.stringify({ rating, note: note ?? null }) });
}

/** Readers' questions on the map: a map admin gets everyone's, anyone else their own. */
export async function listReaderAsks(mapId: string): Promise<ReaderAsk[]> {
  return (await request<{ asks: ReaderAsk[] }>(`/api/maps/${mapId}/reader-asks`)).asks;
}

/** Docs written from readers' questions (admins: the Showcase review). */
export async function listDocChanges(mapId: string): Promise<DocChange[]> {
  return (await request<{ changes: DocChange[] }>(`/api/maps/${mapId}/showcase/doc-changes`)).changes;
}

/** Open a revert PR for a doc change that merged on its own (admins). `reason` shows on the wiki's Decisions page. */
export function revertDocChange(mapId: string, changeId: string, reason?: string): Promise<DocChange> {
  return request(`/api/maps/${mapId}/showcase/doc-changes/${changeId}/revert`, { method: 'POST', body: JSON.stringify(reason?.trim() ? { reason: reason.trim() } : {}) });
}

/** File the reader's confirmed case: a ticket on the map (reported by them) or a text-fix suggestion (a wiki page: a docs change). */
export function reportShowcaseWrong(mapId: string, input: ShowcaseWrongInput): Promise<ShowcaseWrongOutcome> {
  return request(`/api/maps/${mapId}/showcase/wrong`, { method: 'POST', body: JSON.stringify(input) });
}

/** The open "This is wrong" tickets on wiki paragraphs (Wiki 4/5), for the badges (view is enough). */
export async function listWikiChangeRequests(mapId: string): Promise<ShowcaseChangeRequest[]> {
  return (await laterGet<{ changeRequests: ShowcaseChangeRequest[] }>(`/api/maps/${mapId}/docs/change-requests`)).changeRequests;
}

/** A private dive on a chapter (edit on the map): only its creator sees it until the owner keeps it. */
export function createShowcaseDive(
  mapId: string,
  chapterId: string,
  dive: { title: string; body: string; sources?: ShowcaseSource[] },
): Promise<{ dive: ShowcaseDive }> {
  return request(`/api/maps/${mapId}/showcase/chapters/${chapterId}/dives`, { method: 'POST', body: JSON.stringify(dive) });
}

/**
 * "Dive in more": the dive this reader gets for a topic of a chapter — in
 * the showcase, their own, or another reader's reused — counted as an
 * open; `dive: null` = nobody built it, build it (edit on the map).
 */
export function openShowcaseDiveTopic(mapId: string, chapterId: string, title: string): Promise<ShowcaseDiveOpenResult> {
  return request(`/api/maps/${mapId}/showcase/chapters/${chapterId}/dives/open`, { method: 'POST', body: JSON.stringify({ title }) });
}

/** A reader opened a dive they see: count it (the owner sees the count). */
export function markShowcaseDiveOpened(mapId: string, diveId: string): Promise<void> {
  return request(`/api/maps/${mapId}/showcase/dives/${diveId}/opened`, { method: 'POST' });
}

/** Ask the owner to keep a dive in the showcase (its creator, edit on the map). */
export function suggestKeepShowcaseDive(mapId: string, diveId: string): Promise<{ suggestion: ShowcaseSuggestion }> {
  return request(`/api/maps/${mapId}/showcase/suggestions`, { method: 'POST', body: JSON.stringify({ kind: 'keep-dive', diveId }) });
}

/** Replace the audiences and their suggested paths (map admins). */
export function setShowcaseAudiences(mapId: string, audiences: ShowcaseAudience[]): Promise<{ showcase: Showcase }> {
  return request(`/api/maps/${mapId}/showcase`, { method: 'PUT', body: JSON.stringify({ audiences }) });
}

/** Edit a chapter (map admins): title, body, example, sources, position, status. */
export function updateShowcaseChapter(mapId: string, chapterId: string, patch: ShowcaseChapterInput): Promise<{ chapter: ShowcaseChapter }> {
  return request(`/api/maps/${mapId}/showcase/chapters/${chapterId}`, { method: 'PATCH', body: JSON.stringify(patch) });
}

/** What waits for the owner: pending suggestions with what they change, private dives by opens (map admins). */
export function getShowcaseReview(mapId: string): Promise<ShowcaseReview> {
  return request(`/api/maps/${mapId}/showcase/review`);
}

/** Suggestions: all of them for an admin, the caller's own otherwise. */
export function listShowcaseSuggestions(mapId: string, status?: ShowcaseSuggestion['status']): Promise<{ suggestions: ShowcaseSuggestion[] }> {
  return request(`/api/maps/${mapId}/showcase/suggestions${status ? `?status=${status}` : ''}`);
}

/** Approve (optionally with the owner's edits) or reject a suggestion — a person in the UI, never an agent. */
export function decideShowcaseSuggestion(mapId: string, suggestionId: string, input: ShowcaseDecisionInput): Promise<{ suggestion: ShowcaseSuggestion }> {
  return request(`/api/maps/${mapId}/showcase/suggestions/${suggestionId}/decision`, { method: 'POST', body: JSON.stringify(input) });
}

/** A flagged chapter or dive still holds: clear its "may be out of date" (map admins). */
export function markShowcaseSectionFresh(mapId: string, kind: 'chapter' | 'dive', sectionId: string): Promise<void> {
  return request(`/api/maps/${mapId}/showcase/sections/${kind}/${sectionId}/fresh`, { method: 'POST' });
}

/** Promote a reader's private dive into the showcase (map admins). */
export function publishShowcaseDive(mapId: string, diveId: string): Promise<void> {
  return request(`/api/maps/${mapId}/showcase/dives/${diveId}/publish`, { method: 'POST' });
}

/** My page 4/7: the AI-drafted outcome notes waiting for the owner (admins). */
export function fetchOutcomeDrafts(mapId: string): Promise<{ drafts: OutcomeDraft[] }> {
  return request<{ drafts: OutcomeDraft[] }>(`/api/maps/${mapId}/outcome-drafts`);
}

/** My page 4/7: draft outcome notes now for the idea-givers' credited nodes (admins). */
export function runOutcomeDrafts(mapId: string, userId?: string): Promise<OutcomeDraftRun> {
  return request<OutcomeDraftRun>(`/api/maps/${mapId}/outcome-drafts/run`, { method: 'POST', body: JSON.stringify(userId ? { userId } : {}) });
}
