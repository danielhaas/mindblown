/**
 * Gitea / Forgejo implementation of `ForgeClient` (#368).
 *
 * Gitea's REST API under `/api/v1` mirrors GitHub's for the paths the sync
 * layer uses, with the deltas below verified against Gitea 1.27.3
 * (git.project.li, 2026-09-24):
 *
 *   - auth header is `Authorization: token <PAT>`;
 *   - list page size is `limit`, not `per_page`; `Link: rel="next"` and
 *     `X-Total-Count` are sent, so the shared walker works;
 *   - `/issues?type=issues` excludes pull requests (GitHub mixes them in);
 *     there is no `sort`/`direction` on the issue list;
 *   - `POST /issues` takes label IDs, not names; `POST|PUT /issues/{n}/labels`
 *     accept names, but an unknown name is silently dropped (GitHub → 422);
 *   - `DELETE /issues/{n}/labels/{id}` needs the ID (a name → 404) and
 *     answers 204 whether or not the label was on the issue;
 *   - `PATCH /issues/{n}` ignores `labels` and `state_reason` (no such
 *     concept) and answers 201; milestones are addressed by `id`;
 *   - `assignees` is `null` when empty; `milestone` has `id` but no `number`;
 *   - an empty LIST answers `200 null`, not `[]` (measured on an issue
 *     timeline, 2026-10-10) — every list read goes through `requestList`,
 *     the shared walker or `addIssueLabels`' own parse, which all read it
 *     as empty;
 *   - there is no `/issues/{n}/events` — the timeline carries `close`,
 *     `reopen` and `pull_ref` (with `ref_action: closes|none`) entries;
 *   - a webhook carries both `X-Gitea-*` and GitHub-compatible headers;
 *     label changes arrive as `issues.label_updated`, not `labeled`;
 *   - a PR review arrives as its own event per verdict — event
 *     `pull_request_approved|rejected|comment`, type
 *     `pull_request_review_approved|rejected|comment`, action `reviewed`,
 *     `review: { type, content }`, reviewer in `sender` (measured
 *     2026-10-10, see `normalizeGiteaReviewDelivery`).
 */

import {
  ForgeApiError,
  type CreateIssueInput,
  type ForgeClient,
  type ForgeEndpoint,
  type ForgeFetch,
  type ForgeIssue,
  type ForgePullRequest,
  type ForgeRawResponse,
  type ForgeRequestInit,
  type ForgeResponse,
  type IssueCloseEvent,
  type IssuesListQuery,
  type ListPullRequestsQuery,
  type MilestoneRef,
  type CreatePullRequestInput,
  type PutFileInput,
  type DeleteFileInput,
  type PutFileResult,
  type RepoTree,
  type RequestOptions,
  type UpdateIssueInput,
  type ForgeCheck,
  type ForgePullRequestDetail,
  type ForgePullRequestFile,
  PR_FILE_MAX_PAGES,
  type MergePullRequestInput,
  type RepoMergeSettings,
} from './types.js';
import { blobBytes, contentsPath, encodeRef, toBase64, treeFiles, type RawBlob, type RawPutFile, type RawTree } from './contents.js';
import { FORGE_REQUEST_TIMEOUT_MS } from './constants.js';
import { walkIssueScan } from './pagination.js';
import { commitStatusCheck, giteaMergeMethod, pullRequestDetail, pullRequestFiles, type RawCommitStatus, type RawPullRequest } from './pullRequests.js';

/** 20 pages × 1000 entries — beyond that the Docs tab reports a partial listing. */
const TREE_MAX_PAGES = 20;

export interface GiteaForgeOptions {
  token: string;
  /** Root URL of the instance (`https://git.example`) or its API root (`…/api/v1`). */
  apiBaseUrl: string;
  /** Root URL for web links; defaults to `apiBaseUrl` with `/api/v1` stripped. */
  webBaseUrl?: string | null;
  fetchImpl?: ForgeFetch;
}

interface GiteaLabel {
  id: number;
  name: string;
  color: string;
}

interface GiteaMilestone {
  id: number;
  title: string;
  state: 'open' | 'closed';
  description?: string | null;
  due_on?: string | null;
  created_at?: string;
}

interface GiteaIssueRaw {
  id: number;
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  labels: Array<{ name: string }> | null;
  assignees: Array<{ login: string; id: number }> | null;
  milestone: GiteaMilestone | null;
  html_url: string;
  created_at: string;
  updated_at: string;
  closed_at?: string | null;
  pull_request?: { merged?: boolean; merged_at: string | null } | null;
}

interface GiteaTimelineEntry {
  type?: string;
  user?: { login?: string } | null;
  created_at?: string;
  ref_action?: string;
  ref_commit_sha?: string;
  ref_issue?: {
    number?: number;
    pull_request?: unknown;
    repository?: { full_name?: string };
  } | null;
}

const defaultFetch: ForgeFetch = (url, init) => fetch(url, init);

function stripSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function isOk(res: ForgeResponse): boolean {
  return res.ok ?? (res.status >= 200 && res.status < 300);
}

/** Derive `{apiBaseUrl, webBaseUrl}` for a Gitea instance from whatever the operator typed. */
export function giteaEndpoint(apiOrRootUrl: string, webBaseUrl?: string | null): ForgeEndpoint {
  const root = stripSlash(apiOrRootUrl).replace(/\/api\/v1$/, '');
  return {
    kind: 'gitea',
    apiBaseUrl: `${root}/api/v1`,
    webBaseUrl: stripSlash(webBaseUrl || root),
  };
}

/**
 * Bring a Gitea issue onto the shared `ForgeIssue` shape: `assignees` null
 * → [], milestone gains `number` (= its id). Pure; also used on webhook
 * payloads by the server.
 */
export function normalizeGiteaIssue(input: object): ForgeIssue {
  const raw = input as unknown as GiteaIssueRaw;
  return {
    ...raw,
    labels: raw.labels ?? [],
    assignees: raw.assignees ?? [],
    milestone: raw.milestone
      ? {
          id: raw.milestone.id,
          number: raw.milestone.id,
          title: raw.milestone.title,
          description: raw.milestone.description ?? null,
          state: raw.milestone.state,
          due_on: raw.milestone.due_on ?? null,
          created_at: raw.milestone.created_at ?? '',
        }
      : null,
    // GitHub shows `pull_request` only on PRs; Gitea sends null on issues.
    pull_request: raw.pull_request ?? undefined,
  } as ForgeIssue;
}

/**
 * Map a Gitea webhook `action` onto the GitHub vocabulary the ingest
 * switches on. Anything not listed passes through unchanged.
 */
export function normalizeGiteaWebhookAction(event: string, action: string | undefined): string | undefined {
  if (!action) return action;
  if (event === 'issues' || event === 'pull_request') {
    if (action === 'label_updated') return 'labeled';
    if (action === 'label_cleared') return 'unlabeled';
  }
  return action;
}

/** Gitea's review event type → GitHub's `review.state`. */
const GITEA_REVIEW_STATES: Record<string, string> = {
  pull_request_review_approved: 'approved',
  pull_request_review_rejected: 'changes_requested',
  pull_request_review_comment: 'commented',
};

/**
 * A Gitea review delivery in GitHub's shape: event `pull_request_review`,
 * action `submitted`, `review: { user, state, body, submitted_at }` — what
 * the review handler reads. Keyed on `X-Gitea-Event-Type`, because the
 * event name of a review comment is the generic `pull_request_comment`;
 * only the type (and action `reviewed`) says "review". Null for anything
 * that is not a review.
 */
export function normalizeGiteaReviewDelivery(
  eventType: string | undefined,
  payload: { action?: unknown; review?: unknown; sender?: unknown },
): {
  event: 'pull_request_review';
  action: 'submitted';
  review: { user: { login: string }; state: string; body: string | null; submitted_at: string | null };
} | null {
  const state = eventType ? GITEA_REVIEW_STATES[eventType] : undefined;
  if (!state || payload.action !== 'reviewed') return null;
  const review = (payload.review ?? {}) as { content?: string | null };
  const sender = (payload.sender ?? {}) as { login?: string };
  return {
    event: 'pull_request_review',
    action: 'submitted',
    review: {
      user: { login: sender.login ?? 'unknown' },
      state,
      body: review.content ?? null,
      // Gitea sends no submission time; the handler stamps "now".
      submitted_at: null,
    },
  };
}

/** Tries of an issue write that Gitea refuses with 409 "the issue is already changed". */
const ISSUE_CHANGED_TRIES = 3;
/** Backoff before try n+1: n × this. */
const ISSUE_CHANGED_BACKOFF_MS = 250;

/**
 * Gitea checks an issue edit against the issue's content version and
 * answers 409 "the issue is already changed" when something else wrote
 * the issue in between — on 19.11.2026 the decision comment answer_ask had
 * just posted, so the outbound sync of the fleet-fix tag was lost. Gitea
 * reads the issue fresh on each request, so sending the write again after
 * a short wait is the re-read; any other error, or the last 409, throws.
 */
async function retryAlreadyChanged<T>(write: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await write();
    } catch (err) {
      const changed = err instanceof ForgeApiError && err.status === 409 && /already changed/i.test(err.body);
      if (!changed || attempt >= ISSUE_CHANGED_TRIES) throw err;
      await new Promise((r) => setTimeout(r, ISSUE_CHANGED_BACKOFF_MS * attempt));
    }
  }
}

export class GiteaForge implements ForgeClient {
  readonly endpoint: ForgeEndpoint;
  readonly token: string;
  private readonly fetchImpl: ForgeFetch;
  /** Label id lookup per repo, filled on first use; invalidated when we create one. */
  private labelCache = new Map<string, Map<string, GiteaLabel>>();

  constructor(opts: GiteaForgeOptions) {
    this.token = opts.token;
    this.endpoint = giteaEndpoint(opts.apiBaseUrl, opts.webBaseUrl);
    this.fetchImpl = opts.fetchImpl ?? defaultFetch;
  }

  // ── Transport ───────────────────────────────────────────────────

  private url(pathOrUrl: string): string {
    return pathOrUrl.startsWith('http') ? pathOrUrl : `${this.endpoint.apiBaseUrl}${pathOrUrl}`;
  }

  request(pathOrUrl: string, init: ForgeRequestInit = {}): Promise<ForgeResponse> {
    return this.fetchImpl(this.url(pathOrUrl), {
      method: init.method ?? 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `token ${this.token}`,
        'Content-Type': 'application/json',
        ...(init.headers ?? {}),
      },
      body: init.body,
      // No forge call may hang a request handler or a sync tick forever
      // (#312): callers that pass their own signal keep it.
      signal: init.signal ?? AbortSignal.timeout(FORGE_REQUEST_TIMEOUT_MS),
    });
  }

  async requestJson<T>(
    pathOrUrl: string,
    init: { method?: string; body?: unknown } = {},
    opts: RequestOptions = {},
  ): Promise<T> {
    const res = await this.request(pathOrUrl, {
      method: init.method,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: opts.signal,
    });
    if (!isOk(res)) {
      throw new ForgeApiError(res.status, await res.text(), 'gitea');
    }
    if (res.status === 204) return undefined as unknown as T;
    return (await res.json()) as T;
  }

  /** A one-page list read; Gitea's `null` for an empty list reads as `[]`. */
  private async requestList<T>(pathOrUrl: string, init: { method?: string; body?: unknown } = {}): Promise<T[]> {
    return (await this.requestJson<T[] | null>(pathOrUrl, init)) ?? [];
  }

  private async raw(pathOrUrl: string, init: ForgeRequestInit): Promise<ForgeRawResponse> {
    const res = await this.request(pathOrUrl, init);
    return { status: res.status, bodyText: await res.text() };
  }

  // ── Labels (Gitea addresses them by id) ─────────────────────────

  private async labelsOf(owner: string, repo: string, refresh = false): Promise<Map<string, GiteaLabel>> {
    const key = `${owner}/${repo}`;
    const cached = this.labelCache.get(key);
    if (cached && !refresh) return cached;
    const all = await walkIssueScan<GiteaLabel>(
      `/repos/${owner}/${repo}/labels?limit=100`,
      this,
      'repo labels',
      key,
    );
    // Organisation-level labels apply to the repo too and resolve by name
    // on POST/PUT; a user owner has no org (404) and is skipped.
    try {
      const orgLabels = await walkIssueScan<GiteaLabel>(
        `/orgs/${owner}/labels?limit=100`,
        this,
        'org labels',
        owner,
      );
      all.push(...orgLabels);
    } catch (err) {
      // 404: user-owned repo, no org. 403: a scoped token without
      // read:organization — the repo's own labels are all we can see.
      if (!(err instanceof ForgeApiError && (err.status === 404 || err.status === 403))) throw err;
    }
    // Repo labels win on a name clash (listed first).
    const map = new Map<string, GiteaLabel>();
    for (const l of all) if (!map.has(l.name)) map.set(l.name, l);
    this.labelCache.set(key, map);
    return map;
  }

  /** Resolve names to ids, creating labels that don't exist yet (GitHub does this implicitly on issue create). */
  private async ensureLabelIds(owner: string, repo: string, names: string[]): Promise<number[]> {
    let map = await this.labelsOf(owner, repo);
    const ids: number[] = [];
    for (const name of names) {
      let l = map.get(name);
      if (!l) {
        l = await this.requestJson<GiteaLabel>(`/repos/${owner}/${repo}/labels`, {
          method: 'POST',
          body: { name, color: '#ededed' },
        });
        map = await this.labelsOf(owner, repo, true);
      }
      ids.push(l.id);
    }
    return ids;
  }

  // ── Issues ──────────────────────────────────────────────────────

  normalizeIssue<T extends object>(raw: T): T & ForgeIssue {
    return normalizeGiteaIssue(raw) as T & ForgeIssue;
  }

  async createIssue(owner: string, repo: string, input: CreateIssueInput): Promise<ForgeIssue> {
    const labels = await this.ensureLabelIds(owner, repo, input.labels);
    const raw = await this.requestJson<GiteaIssueRaw>(`/repos/${owner}/${repo}/issues`, {
      method: 'POST',
      body: { title: input.title, body: input.body, labels },
    });
    return normalizeGiteaIssue(raw);
  }

  async updateIssue(owner: string, repo: string, issueNumber: number, patch: UpdateIssueInput): Promise<ForgeIssue> {
    const fields: Record<string, unknown> = {};
    if (patch.title !== undefined) fields.title = patch.title;
    if (patch.body !== undefined) fields.body = patch.body;
    if (patch.state !== undefined) fields.state = patch.state;
    if (patch.milestone !== undefined) fields.milestone = patch.milestone ?? 0;
    // `state_reason` has no Gitea equivalent — dropped.

    let issue: GiteaIssueRaw | null = null;
    if (Object.keys(fields).length > 0) {
      issue = await retryAlreadyChanged(() =>
        this.requestJson<GiteaIssueRaw>(`/repos/${owner}/${repo}/issues/${issueNumber}`, {
          method: 'PATCH',
          body: fields,
        }),
      );
    }
    if (patch.labels !== undefined) {
      // PUT replaces the set, like GitHub's PATCH `labels`. Names are
      // accepted; unknown ones are created first so none are dropped.
      await this.ensureLabelIds(owner, repo, patch.labels);
      const labels = await retryAlreadyChanged(() =>
        this.requestList<{ name: string }>(
          `/repos/${owner}/${repo}/issues/${issueNumber}/labels`,
          { method: 'PUT', body: { labels: patch.labels } },
        ),
      );
      if (issue) issue = { ...issue, labels };
    }
    if (!issue) {
      issue = await this.requestJson<GiteaIssueRaw>(`/repos/${owner}/${repo}/issues/${issueNumber}`);
    }
    return normalizeGiteaIssue(issue);
  }

  issuesListPath(owner: string, repo: string, query: IssuesListQuery): string {
    // No sort/direction on Gitea's issue list; `type=issues` keeps PRs out.
    const params = new URLSearchParams({
      state: query.state,
      limit: String(query.perPage),
      type: 'issues',
    });
    if (query.since) params.set('since', query.since);
    return `/repos/${owner}/${repo}/issues?${params.toString()}`;
  }

  async addIssueLabels(
    owner: string,
    repo: string,
    issueNumber: number,
    labels: string[],
    opts?: RequestOptions,
  ): Promise<ForgeRawResponse> {
    const res = await this.raw(`/repos/${owner}/${repo}/issues/${issueNumber}/labels`, {
      method: 'POST',
      body: JSON.stringify({ labels }),
      signal: opts?.signal,
    });
    if (res.status < 200 || res.status >= 300) return res;
    // Gitea answers 200 and silently drops names it doesn't know. Mirror
    // GitHub's 422 so the writeback's "create the label first" warning fires.
    let applied: Array<{ name: string }> = [];
    try {
      // `null` = nothing applied (Gitea's empty list).
      applied = (JSON.parse(res.bodyText) ?? []) as Array<{ name: string }>;
    } catch {
      return res;
    }
    // Case-insensitive: Gitea on MySQL/SQLite collates label names that way.
    const applied_lc = applied.map((l) => l.name.toLowerCase());
    const missing = labels.filter((name) => !applied_lc.includes(name.toLowerCase()));
    if (missing.length > 0) {
      return { status: 422, bodyText: `label(s) not found on ${owner}/${repo}: ${missing.join(', ')}` };
    }
    return res;
  }

  async removeIssueLabel(
    owner: string,
    repo: string,
    issueNumber: number,
    label: string,
    opts?: RequestOptions,
  ): Promise<ForgeRawResponse> {
    const map = await this.labelsOf(owner, repo);
    const l = map.get(label);
    if (!l) return { status: 404, bodyText: `label "${label}" does not exist on ${owner}/${repo}` };
    return this.raw(`/repos/${owner}/${repo}/issues/${issueNumber}/labels/${l.id}`, {
      method: 'DELETE',
      signal: opts?.signal,
    });
  }

  // ── Milestones ──────────────────────────────────────────────────

  async listMilestones(owner: string, repo: string): Promise<MilestoneRef[]> {
    const rows = await this.requestList<GiteaMilestone>(`/repos/${owner}/${repo}/milestones?state=all&limit=100`);
    return rows.map((m) => ({ ref: m.id, title: m.title, state: m.state }));
  }

  async searchIssues(owner: string, repo: string, query: string, opts?: { limit?: number }): Promise<ForgeIssue[]> {
    const limit = Math.max(1, Math.min(opts?.limit ?? 10, 50));
    const rows = await this.requestList<GiteaIssueRaw>(
      `/repos/${owner}/${repo}/issues?q=${encodeURIComponent(query.trim())}&type=issues&state=all&limit=${limit}`,
    );
    return rows.map((raw) => normalizeGiteaIssue(raw));
  }

  // ── Issue history (timeline) ────────────────────────────────────

  private timeline(owner: string, repo: string, issueNumber: number): Promise<GiteaTimelineEntry[]> {
    return walkIssueScan<GiteaTimelineEntry>(
      `/repos/${owner}/${repo}/issues/${issueNumber}/timeline?limit=100`,
      this,
      'issue timeline',
      `${owner}/${repo}#${issueNumber}`,
    );
  }

  async listCrossReferencingPullRequests(owner: string, repo: string, issueNumber: number): Promise<number[]> {
    const fullName = `${owner}/${repo}`;
    const seen: number[] = [];
    for (const ev of await this.timeline(owner, repo, issueNumber)) {
      if (ev.type !== 'pull_ref') continue;
      const src = ev.ref_issue;
      if (!src?.pull_request) continue;
      if (src.repository?.full_name && src.repository.full_name !== fullName) continue;
      if (typeof src.number !== 'number') continue;
      if (seen.includes(src.number)) continue;
      seen.push(src.number);
    }
    return seen;
  }

  async getLatestCloseEvent(owner: string, repo: string, issueNumber: number): Promise<IssueCloseEvent | null> {
    let latest: GiteaTimelineEntry | null = null;
    for (const ev of await this.timeline(owner, repo, issueNumber)) {
      if (ev.type === 'close') latest = ev;
    }
    if (!latest) return null;
    return {
      actor: latest.user?.login ?? null,
      commitId: latest.ref_commit_sha || null,
      createdAt: latest.created_at ?? null,
      // Gitea has no close reason.
      stateReason: null,
    };
  }

  // ── Pull requests ───────────────────────────────────────────────

  getPullRequest(owner: string, repo: string, prNumber: number): Promise<ForgePullRequest> {
    return this.requestJson<ForgePullRequest>(`/repos/${owner}/${repo}/pulls/${prNumber}`);
  }

  pullRequestsListPath(owner: string, repo: string, query: ListPullRequestsQuery): string {
    const params = new URLSearchParams({ state: query.state });
    // Gitea's sort vocabulary: recentupdate | leastupdate | oldest | (default = newest).
    const sort =
      query.sort === 'updated'
        ? query.direction === 'desc' ? 'recentupdate' : 'leastupdate'
        : query.direction === 'asc' ? 'oldest' : null;
    if (sort) params.set('sort', sort);
    params.set('limit', String(query.perPage));
    return `/repos/${owner}/${repo}/pulls?${params.toString()}`;
  }

  async listPullRequestFiles(owner: string, repo: string, prNumber: number): Promise<string[]> {
    const rows = await this.requestList<{ filename: string }>(
      `/repos/${owner}/${repo}/pulls/${prNumber}/files?limit=100`,
    );
    return rows.map((f) => f.filename);
  }

  async getPullRequestDetail(owner: string, repo: string, prNumber: number): Promise<ForgePullRequestDetail> {
    return pullRequestDetail(await this.requestJson<RawPullRequest>(`/repos/${owner}/${repo}/pulls/${prNumber}`));
  }

  /**
   * Every page — the server caps `limit` (MAX_RESPONSE_ITEMS, default 50),
   * so a full page of 50 or more means there may be another. Merge risk
   * (#740) must see every file.
   */
  async listPullRequestFileStats(owner: string, repo: string, prNumber: number): Promise<ForgePullRequestFile[]> {
    type Row = { filename: string; additions: number; deletions: number; previous_filename?: string | null; patch?: string | null };
    const rows: Row[] = [];
    for (let page = 1; page <= PR_FILE_MAX_PAGES; page++) {
      const batch = await this.requestList<Row>(`/repos/${owner}/${repo}/pulls/${prNumber}/files?limit=100${page > 1 ? `&page=${page}` : ''}`);
      rows.push(...batch);
      if (batch.length < 50) break;
    }
    return pullRequestFiles(rows);
  }

  /** Gitea / Forgejo Actions report as commit statuses; the combined read keeps the latest per context. */
  async listCommitChecks(owner: string, repo: string, sha: string): Promise<ForgeCheck[]> {
    const combined = await this.requestJson<{ statuses: RawCommitStatus[] | null } | null>(`/repos/${owner}/${repo}/commits/${sha}/status`);
    return (combined?.statuses ?? []).map(commitStatusCheck);
  }

  async getCommitDate(owner: string, repo: string, sha: string): Promise<string | null> {
    const raw = await this.requestJson<{ commit?: { committer?: { date?: string | null } | null; author?: { date?: string | null } | null } | null } | null>(
      `/repos/${owner}/${repo}/git/commits/${sha}`,
    );
    return raw?.commit?.committer?.date ?? raw?.commit?.author?.date ?? null;
  }

  async getRepoMergeSettings(owner: string, repo: string): Promise<RepoMergeSettings> {
    const raw = await this.requestJson<{ default_branch: string; default_merge_style?: string | null }>(`/repos/${owner}/${repo}`);
    return { defaultBranch: raw.default_branch, defaultMethod: giteaMergeMethod(raw.default_merge_style) };
  }

  /** Gitea: POST with `Do` + `head_commit_id`; a moved head is a 409 as on GitHub. */
  async mergePullRequest(owner: string, repo: string, prNumber: number, input: MergePullRequestInput): Promise<void> {
    // 200 with an empty body: not read as JSON.
    const res = await this.request(`/repos/${owner}/${repo}/pulls/${prNumber}/merge`, {
      method: 'POST',
      body: JSON.stringify({ Do: input.method, head_commit_id: input.headSha }),
    });
    if (!isOk(res)) throw new ForgeApiError(res.status, await res.text(), 'gitea');
  }

  /**
   * Gitea's compare has no behind count: the PR's `merge_base` (kept current
   * by Gitea's PR checker) against the base branch's tip. Different = the
   * base moved on (the exact count is not known: 1). The PR itself must
   * still be at `headSha`, else its merge_base is of another head.
   */
  async pullRequestBehindBy(owner: string, repo: string, pr: { number: number; base: string; headSha: string }): Promise<number | null> {
    const [raw, branch] = await Promise.all([
      this.requestJson<{ merge_base?: string | null; head?: { sha?: string | null } | null } | null>(`/repos/${owner}/${repo}/pulls/${pr.number}`),
      this.requestJson<{ commit?: { id?: string | null } | null } | null>(`/repos/${owner}/${repo}/branches/${encodeURIComponent(pr.base)}`),
    ]);
    const mergeBase = raw?.merge_base?.toLowerCase();
    const tip = branch?.commit?.id?.toLowerCase();
    if (!mergeBase || !tip || raw?.head?.sha?.toLowerCase() !== pr.headSha.toLowerCase()) return null;
    return mergeBase === tip ? 0 : 1;
  }

  /** `POST …/update?style=merge` (Gitea ≥ 1.13): merges the base into the head branch; 409 on a conflict. */
  async updatePullRequestBranch(owner: string, repo: string, prNumber: number, _input: { headSha: string }): Promise<void> {
    // 200 with an empty body: not read as JSON.
    const res = await this.request(`/repos/${owner}/${repo}/pulls/${prNumber}/update?style=merge`, { method: 'POST' });
    if (!isOk(res)) throw new ForgeApiError(res.status, await res.text(), 'gitea');
  }

  async getCommitParents(owner: string, repo: string, sha: string): Promise<string[]> {
    const raw = await this.requestJson<{ parents?: Array<{ sha: string }> | null } | null>(`/repos/${owner}/${repo}/git/commits/${sha}`);
    return (raw?.parents ?? []).map((p) => p.sha);
  }

  // ── Repo contents ───────────────────────────────────────────────

  /**
   * Gitea pages a recursive tree (`truncated` on every page but the last;
   * per_page clamps at `[api] DEFAULT_GIT_TREES_PER_PAGE`, 1000 by default).
   * Walks at most `TREE_MAX_PAGES` pages and reports `truncated` past that.
   */
  async getRepoTree(owner: string, repo: string, ref: string): Promise<RepoTree> {
    const files: RepoTree['files'] = [];
    let sha = '';
    for (let page = 1; page <= TREE_MAX_PAGES; page++) {
      const raw = await this.requestJson<RawTree>(
        `/repos/${owner}/${repo}/git/trees/${encodeRef(ref)}?recursive=true&per_page=1000&page=${page}`,
      );
      sha = raw.sha;
      files.push(...treeFiles(raw));
      if (!raw.truncated) return { sha, files, truncated: false };
    }
    return { sha, files, truncated: true };
  }

  async getBlob(owner: string, repo: string, sha: string): Promise<Uint8Array> {
    return blobBytes(await this.requestJson<RawBlob>(`/repos/${owner}/${repo}/git/blobs/${sha}`));
  }

  /** Gitea's code search (the repo indexer) is web-only — no API to call. */
  async searchCode(_owner: string, _repo: string, _query: string, _opts?: { limit?: number }): Promise<null> {
    return null;
  }

  // ── Repo writes ─────────────────────────────────────────────────

  async createBranch(owner: string, repo: string, name: string, from: string): Promise<void> {
    await this.requestJson(`/repos/${owner}/${repo}/branches`, { method: 'POST', body: { new_branch_name: name, old_branch_name: from } });
  }

  async deleteBranch(owner: string, repo: string, name: string): Promise<void> {
    await this.requestJson(`/repos/${owner}/${repo}/branches/${encodeURIComponent(name)}`, { method: 'DELETE' });
  }

  async putFile(owner: string, repo: string, input: PutFileInput): Promise<PutFileResult> {
    try {
      // Gitea: PUT updates (sha required), POST creates.
      const res = await this.requestJson<RawPutFile>(contentsPath(owner, repo, input.path), {
        method: input.blobSha ? 'PUT' : 'POST',
        body: { message: input.message, content: toBase64(input.content), ...(input.blobSha ? { sha: input.blobSha } : {}), branch: input.branch },
      });
      return { blobSha: res.content.sha, commitSha: res.commit.sha };
    } catch (err) {
      // Gitea's stale-sha answer is 422 "sha does not match"; GitHub's is 409.
      if (err instanceof ForgeApiError && err.status === 422 && /sha does not match/i.test(err.body)) {
        throw new ForgeApiError(409, err.body, 'gitea');
      }
      throw err;
    }
  }

  async deleteFile(owner: string, repo: string, input: DeleteFileInput): Promise<{ commitSha: string }> {
    const res = await this.requestJson<{ commit: { sha: string } }>(contentsPath(owner, repo, input.path), {
      method: 'DELETE',
      body: { message: input.message, sha: input.blobSha, branch: input.branch },
    });
    return { commitSha: res.commit.sha };
  }

  async createPullRequest(owner: string, repo: string, input: CreatePullRequestInput): Promise<{ number: number; url: string }> {
    const pr = await this.requestJson<{ number: number; html_url: string }>(`/repos/${owner}/${repo}/pulls`, { method: 'POST', body: input });
    return { number: pr.number, url: pr.html_url };
  }

  // ── URLs ────────────────────────────────────────────────────────

  issueWebUrl(owner: string, repo: string, issueNumber: number): string {
    return `${this.endpoint.webBaseUrl}/${owner}/${repo}/issues/${issueNumber}`;
  }
}
