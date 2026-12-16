/**
 * GitHub implementation of `ForgeClient`.
 *
 * Together with `constants.ts` this is the only place in the codebase that
 * knows GitHub's host names. Everything else receives them through
 * `ForgeEndpoint`. GitHub Enterprise Server works by passing its own
 * `apiBaseUrl` / `webBaseUrl`.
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
import { FORGE_REQUEST_TIMEOUT_MS, GITHUB_API_BASE, GITHUB_WEB_BASE } from './constants.js';
import { walkIssueScan } from './pagination.js';
import { checkRunCheck, commitStatusCheck, githubMergeMethod, pullRequestDetail, pullRequestFiles, type RawCheckRun, type RawCommitStatus, type RawPullRequest } from './pullRequests.js';

export { GITHUB_API_BASE, GITHUB_WEB_BASE, GITHUB_ENDPOINT } from './constants.js';

export interface GitHubForgeOptions {
  token: string;
  apiBaseUrl?: string | null;
  webBaseUrl?: string | null;
  /** Transport override for tests / injected shims. Defaults to the global `fetch`, read at call time. */
  fetchImpl?: ForgeFetch;
}

const defaultFetch: ForgeFetch = (url, init) => fetch(url, init);

function stripSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function isOk(res: ForgeResponse): boolean {
  return res.ok ?? (res.status >= 200 && res.status < 300);
}

export class GitHubForge implements ForgeClient {
  readonly endpoint: ForgeEndpoint;
  readonly token: string;
  private readonly fetchImpl: ForgeFetch;

  constructor(opts: GitHubForgeOptions) {
    this.token = opts.token;
    this.endpoint = {
      kind: 'github',
      apiBaseUrl: stripSlash(opts.apiBaseUrl || GITHUB_API_BASE),
      webBaseUrl: stripSlash(opts.webBaseUrl || GITHUB_WEB_BASE),
    };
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
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.token}`,
        'X-GitHub-Api-Version': '2022-11-28',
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
      throw new ForgeApiError(res.status, await res.text(), 'github');
    }
    // 204 No Content
    if (res.status === 204) return undefined as unknown as T;
    return (await res.json()) as T;
  }

  private async raw(pathOrUrl: string, init: ForgeRequestInit): Promise<ForgeRawResponse> {
    const res = await this.request(pathOrUrl, init);
    return { status: res.status, bodyText: await res.text() };
  }

  // ── Issues ──────────────────────────────────────────────────────

  /** GitHub's REST shape IS the shared shape. */
  normalizeIssue<T extends object>(raw: T): T & ForgeIssue {
    return raw as T & ForgeIssue;
  }

  createIssue(owner: string, repo: string, input: CreateIssueInput): Promise<ForgeIssue> {
    return this.requestJson<ForgeIssue>(`/repos/${owner}/${repo}/issues`, {
      method: 'POST',
      body: { title: input.title, body: input.body, labels: input.labels },
    });
  }

  updateIssue(owner: string, repo: string, issueNumber: number, patch: UpdateIssueInput): Promise<ForgeIssue> {
    // GitHub takes every field in one PATCH: labels replace the set,
    // milestone is its `number`, state_reason is native.
    return this.requestJson<ForgeIssue>(`/repos/${owner}/${repo}/issues/${issueNumber}`, {
      method: 'PATCH',
      body: patch,
    });
  }

  issuesListPath(owner: string, repo: string, query: IssuesListQuery): string {
    const params = new URLSearchParams({
      state: query.state,
      per_page: String(query.perPage),
      sort: query.sort,
      direction: query.direction,
    });
    if (query.since) params.set('since', query.since);
    return `/repos/${owner}/${repo}/issues?${params.toString()}`;
  }

  // ── Labels ──────────────────────────────────────────────────────

  addIssueLabels(
    owner: string,
    repo: string,
    issueNumber: number,
    labels: string[],
    opts?: RequestOptions,
  ): Promise<ForgeRawResponse> {
    // POST /issues/{n}/labels is additive — GitHub merges with the existing set.
    return this.raw(`/repos/${owner}/${repo}/issues/${issueNumber}/labels`, {
      method: 'POST',
      body: JSON.stringify({ labels }),
      signal: opts?.signal,
    });
  }

  removeIssueLabel(
    owner: string,
    repo: string,
    issueNumber: number,
    label: string,
    opts?: RequestOptions,
  ): Promise<ForgeRawResponse> {
    return this.raw(
      `/repos/${owner}/${repo}/issues/${issueNumber}/labels/${encodeURIComponent(label)}`,
      { method: 'DELETE', signal: opts?.signal },
    );
  }

  // ── Milestones ──────────────────────────────────────────────────

  async listMilestones(owner: string, repo: string): Promise<MilestoneRef[]> {
    const rows = await this.requestJson<Array<{ number: number; title: string; state: 'open' | 'closed' }>>(
      `/repos/${owner}/${repo}/milestones?state=all&per_page=100`,
    );
    return rows.map((m) => ({ ref: m.number, title: m.title, state: m.state }));
  }

  async searchIssues(owner: string, repo: string, query: string, opts?: { limit?: number }): Promise<ForgeIssue[]> {
    const q = `repo:${owner}/${repo} is:issue ${query.trim()}`;
    const limit = Math.max(1, Math.min(opts?.limit ?? 10, 50));
    const res = await this.requestJson<{ items?: object[] }>(
      `/search/issues?q=${encodeURIComponent(q)}&per_page=${limit}&sort=updated&order=desc`,
    );
    return (res.items ?? []).map((raw) => this.normalizeIssue(raw));
  }

  // ── Issue history ───────────────────────────────────────────────

  async listCrossReferencingPullRequests(owner: string, repo: string, issueNumber: number): Promise<number[]> {
    interface TimelineEvent {
      event?: string;
      source?: {
        type?: string;
        issue?: {
          number?: number;
          pull_request?: unknown;
          repository?: { full_name?: string };
        };
      };
    }
    // Writing `Closes #N` in a PR body makes GitHub post a `cross-referenced`
    // timeline event on issue N, so the timeline is the reliable index of
    // "which PRs point here". Read to its END (ascending) — on a long-lived
    // ticket the closing PR sits behind page 1.
    const fullName = `${owner}/${repo}`;
    const events = await walkIssueScan<TimelineEvent>(
      `/repos/${owner}/${repo}/issues/${issueNumber}/timeline?per_page=100`,
      this,
      'issue timeline',
      `${fullName}#${issueNumber}`,
    );
    const seen: number[] = [];
    for (const ev of events) {
      if (ev.event !== 'cross-referenced') continue;
      const src = ev.source?.issue;
      if (!src?.pull_request) continue;
      if (src.repository?.full_name && src.repository.full_name !== fullName) continue;
      if (typeof src.number !== 'number') continue;
      if (seen.includes(src.number)) continue;
      seen.push(src.number);
    }
    return seen;
  }

  async getLatestCloseEvent(owner: string, repo: string, issueNumber: number): Promise<IssueCloseEvent | null> {
    interface RawEvent {
      event?: string;
      actor?: { login?: string } | null;
      commit_id?: string | null;
      created_at?: string;
      state_reason?: 'completed' | 'not_planned' | null;
    }
    const events = await walkIssueScan<RawEvent>(
      `/repos/${owner}/${repo}/issues/${issueNumber}/events?per_page=100`,
      this,
      'issue events',
      `${owner}/${repo}#${issueNumber}`,
    );
    let latest: RawEvent | null = null;
    for (const ev of events) {
      if (ev.event !== 'closed') continue;
      latest = ev;
    }
    if (!latest) return null;
    return {
      actor: latest.actor?.login ?? null,
      commitId: latest.commit_id ?? null,
      createdAt: latest.created_at ?? null,
      stateReason: latest.state_reason ?? null,
    };
  }

  // ── Pull requests ───────────────────────────────────────────────

  getPullRequest(owner: string, repo: string, prNumber: number): Promise<ForgePullRequest> {
    return this.requestJson<ForgePullRequest>(`/repos/${owner}/${repo}/pulls/${prNumber}`);
  }

  pullRequestsListPath(owner: string, repo: string, query: ListPullRequestsQuery): string {
    return (
      `/repos/${owner}/${repo}/pulls` +
      `?state=${query.state}&sort=${query.sort}&direction=${query.direction}&per_page=${query.perPage}`
    );
  }

  async listPullRequestFiles(owner: string, repo: string, prNumber: number): Promise<string[]> {
    const rows = await this.requestJson<Array<{ filename: string }>>(
      `/repos/${owner}/${repo}/pulls/${prNumber}/files?per_page=100`,
    );
    return rows.map((f) => f.filename);
  }

  async getPullRequestDetail(owner: string, repo: string, prNumber: number): Promise<ForgePullRequestDetail> {
    return pullRequestDetail(await this.requestJson<RawPullRequest>(`/repos/${owner}/${repo}/pulls/${prNumber}`));
  }

  /** Every page (GitHub lists up to 3000 files, 100 a page) — merge risk (#740) must see them all. */
  async listPullRequestFileStats(owner: string, repo: string, prNumber: number): Promise<ForgePullRequestFile[]> {
    type Row = { filename: string; additions: number; deletions: number; previous_filename?: string | null; patch?: string | null };
    const rows: Row[] = [];
    for (let page = 1; page <= PR_FILE_MAX_PAGES; page++) {
      const batch = await this.requestJson<Row[]>(`/repos/${owner}/${repo}/pulls/${prNumber}/files?per_page=100${page > 1 ? `&page=${page}` : ''}`);
      rows.push(...(batch ?? []));
      if (!batch || batch.length < 100) break;
    }
    return pullRequestFiles(rows);
  }

  /** Check runs (Actions and other apps) plus classic commit statuses — GitHub keeps them apart. */
  async listCommitChecks(owner: string, repo: string, sha: string): Promise<ForgeCheck[]> {
    const [runs, combined] = await Promise.all([
      this.requestJson<{ check_runs: RawCheckRun[] }>(`/repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=100`),
      this.requestJson<{ statuses: RawCommitStatus[] | null }>(`/repos/${owner}/${repo}/commits/${sha}/status?per_page=100`),
    ]);
    return [...(runs.check_runs ?? []).map(checkRunCheck), ...(combined.statuses ?? []).map(commitStatusCheck)];
  }

  async getCommitDate(owner: string, repo: string, sha: string): Promise<string | null> {
    const raw = await this.requestJson<{ commit?: { committer?: { date?: string | null } | null; author?: { date?: string | null } | null } | null } | null>(
      `/repos/${owner}/${repo}/commits/${sha}`,
    );
    return raw?.commit?.committer?.date ?? raw?.commit?.author?.date ?? null;
  }

  async getRepoMergeSettings(owner: string, repo: string): Promise<RepoMergeSettings> {
    const raw = await this.requestJson<{ default_branch: string; allow_squash_merge?: boolean; allow_merge_commit?: boolean; allow_rebase_merge?: boolean }>(`/repos/${owner}/${repo}`);
    return { defaultBranch: raw.default_branch, defaultMethod: githubMergeMethod(raw) };
  }

  async mergePullRequest(owner: string, repo: string, prNumber: number, input: MergePullRequestInput): Promise<void> {
    await this.requestJson(`/repos/${owner}/${repo}/pulls/${prNumber}/merge`, {
      method: 'PUT',
      body: { merge_method: input.method, sha: input.headSha },
    });
  }

  /** `compare/{base}...{head}`: `behind_by` = commits on the base the head lacks. */
  async pullRequestBehindBy(owner: string, repo: string, pr: { number: number; base: string; headSha: string }): Promise<number | null> {
    const raw = await this.requestJson<{ behind_by?: number | null } | null>(`/repos/${owner}/${repo}/compare/${encodeRef(pr.base)}...${pr.headSha}`);
    return typeof raw?.behind_by === 'number' ? raw.behind_by : null;
  }

  /** `PUT …/update-branch` pinned to the head; 202 = queued, the new head follows shortly. */
  async updatePullRequestBranch(owner: string, repo: string, prNumber: number, input: { headSha: string }): Promise<void> {
    await this.requestJson(`/repos/${owner}/${repo}/pulls/${prNumber}/update-branch`, {
      method: 'PUT',
      body: { expected_head_sha: input.headSha },
    });
  }

  async getCommitParents(owner: string, repo: string, sha: string): Promise<string[]> {
    const raw = await this.requestJson<{ parents?: Array<{ sha: string }> | null } | null>(`/repos/${owner}/${repo}/commits/${sha}`);
    return (raw?.parents ?? []).map((p) => p.sha);
  }

  // ── Repo contents ───────────────────────────────────────────────

  async getRepoTree(owner: string, repo: string, ref: string): Promise<RepoTree> {
    const raw = await this.requestJson<RawTree>(`/repos/${owner}/${repo}/git/trees/${encodeRef(ref)}?recursive=1`);
    return { sha: raw.sha, files: treeFiles(raw), truncated: !!raw.truncated };
  }

  async getBlob(owner: string, repo: string, sha: string): Promise<Uint8Array> {
    return blobBytes(await this.requestJson<RawBlob>(`/repos/${owner}/${repo}/git/blobs/${sha}`));
  }

  /** `GET /search/code` — indexes the default branch only; the query goes in as one quoted phrase. */
  async searchCode(owner: string, repo: string, query: string, opts?: { limit?: number }): Promise<string[]> {
    const phrase = query.replace(/"/g, ' ').trim();
    const limit = Math.max(1, Math.min(opts?.limit ?? 30, 100));
    const q = `"${phrase}" repo:${owner}/${repo}`;
    const res = await this.requestJson<{ items?: Array<{ path?: string }> }>(`/search/code?q=${encodeURIComponent(q)}&per_page=${limit}`);
    return (res.items ?? []).map((i) => i.path).filter((p): p is string => typeof p === 'string');
  }

  // ── Repo writes ─────────────────────────────────────────────────

  async createBranch(owner: string, repo: string, name: string, from: string): Promise<void> {
    const head = await this.requestJson<{ object: { sha: string } }>(`/repos/${owner}/${repo}/git/ref/heads/${encodeRef(from)}`);
    await this.requestJson(`/repos/${owner}/${repo}/git/refs`, { method: 'POST', body: { ref: `refs/heads/${name}`, sha: head.object.sha } });
  }

  async deleteBranch(owner: string, repo: string, name: string): Promise<void> {
    await this.requestJson(`/repos/${owner}/${repo}/git/refs/heads/${encodeRef(name)}`, { method: 'DELETE' });
  }

  async putFile(owner: string, repo: string, input: PutFileInput): Promise<PutFileResult> {
    const res = await this.requestJson<RawPutFile>(contentsPath(owner, repo, input.path), {
      method: 'PUT',
      body: { message: input.message, content: toBase64(input.content), ...(input.blobSha ? { sha: input.blobSha } : {}), branch: input.branch },
    });
    return { blobSha: res.content.sha, commitSha: res.commit.sha };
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

/** Build an issue's web URL for a known endpoint without a token. */
export function issueWebUrl(endpoint: ForgeEndpoint, ownerRepo: string, issueNumber: number | string): string {
  return `${stripSlash(endpoint.webBaseUrl)}/${ownerRepo}/issues/${issueNumber}`;
}
