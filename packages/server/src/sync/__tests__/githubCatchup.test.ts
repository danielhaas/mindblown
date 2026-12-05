/**
 * Tests for the Kuma push heartbeat wired into `runAllCatchups`.
 *
 * The reconcile body itself is heavily DB-bound and covered by manual
 * persona tests against `mind.project.li`; the unit-test angle here is
 * exclusively the observability hook:
 *
 *   - URL set + clean catchup → fetch called once with status=up
 *   - URL set + ingestErrored>0 → fetch called once with status=down
 *   - URL set + stateSyncErrored>0 → status=down
 *   - URL set + reconcile error string → status=down
 *   - URL unset → fetch NOT called
 *   - Kuma push throws → catchup results unchanged (no exception)
 *
 * We mock `discoverTargets` indirectly by stubbing the DB layer so
 * `runAllCatchups` sees zero targets (clean tick), then mock
 * `pushKumaHeartbeat` to capture what it would have sent.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── Mock the DB so discoverTargets returns nothing ────────────────
// runAllCatchups will then iterate zero repos → results=[]. The
// "exercises real per-repo paths" cases are deliberately out of scope
// here; we test the per-repo paths separately by calling
// `pushCatchupHeartbeat` directly with synthetic results.

// The SQL pre-filter (#310) is a raw jsonb predicate this file's drizzle
// stub can't evaluate; the JS check after it decides, so pass everything.
vi.mock('../../db/externalLinkFilter.js', () => ({ linksAnyExternalId: () => ({ __pred: true, check: () => true }) }));
vi.mock('drizzle-orm', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('drizzle-orm');
  return {
    ...actual,
    eq: () => ({ __pred: true }),
    and: () => ({ __pred: true }),
    inArray: () => ({ __pred: true }),
    isNotNull: () => ({ __pred: true }),
    isNull: () => ({ __pred: true }),
    sql: Object.assign(
      (..._args: unknown[]) => ({ __sql: true }),
      { raw: (s: string) => ({ __sql: true, raw: s }) },
    ),
  };
});

vi.mock('../../db/schema.js', () => ({
  maps: {},
  nodes: {},
  integrations: {},
  githubRepoSync: {},
}));

// Rows the mocked `db.select(...)` hands back. Defaults to empty so
// `discoverTargets` sees zero repos (the original behaviour every test
// below relied on); the link-state cases push node rows in and clear
// them again afterwards.
const dbRows = vi.hoisted(() => ({ current: [] as unknown[] }));

vi.mock('../../db/connection.js', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: async () => dbRows.current, // discoverTargets → empty by default
        then: (resolve: (v: unknown) => unknown) => Promise.resolve(dbRows.current).then(resolve),
      }),
    }),
    execute: async () => undefined,
  },
}));

vi.mock('../../db/nodes.js', () => ({
  getNode: vi.fn(),
  updateNode: vi.fn(),
  setExternalLinkState: vi.fn(),
  patchExternalLink: vi.fn(),
  // Default: no unresolved links, so the direct-resolve pass is a no-op
  // for every pre-existing case in this file.
  findLinksMissingState: vi.fn(async () => []),
  // Default: nothing held, so the held-close pass (#423) is a no-op too.
  findHeldCloseCandidates: vi.fn(async () => []),
  // Default: nothing closed prematurely (#295/#309).
  findPrematureCloseCandidates: vi.fn(async () => []),
  notDeleted: { __pred: true },
  onActiveMap: { __pred: true },
}));

vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));

// Local `GitHubApiError` stand-in so the SUT's `instanceof` check
// passes when tests throw it from the fetch mock. Class is defined
// inside the `vi.mock` factory (hoisted) and re-imported through the
// mocked module below — putting the class at top-level would be
// captured by the closure BEFORE the hoist, throwing TDZ.
vi.mock('@mindblown/integrations', () => {
  class MockGitHubApiError extends Error {
    readonly status: number;
    readonly body: string;
    constructor(status: number, body = '') {
      super(`GitHub API ${status}: ${body}`);
      this.name = 'GitHubApiError';
      this.status = status;
      this.body = body;
    }
  }
  return {
    fetchChangedIssues: vi.fn(async () => []),
    getGitHubIssue: vi.fn(async () => ({ number: 0, state: 'open' })),
    mintInstallationToken: vi.fn(async () => 'tok'),
    updateGitHubIssue: vi.fn(async () => ({ stateAction: 'held', holdReason: 'pr_not_landed' })),
    probeIssueLanded: vi.fn(async () => ({ closingPrs: [], defaultBranch: 'main', landed: null, inFlight: false })),
    reopenGitHubIssue: vi.fn(async () => ({})),
    extractClosingIssueRefs: (text: string) =>
      [...text.matchAll(/\b(?:closes|fixes|resolves)\s+#(\d+)/gi)].map((m) => Number(m[1])),
    GitHubApiError: MockGitHubApiError,
  };
});

vi.mock('../prSync.js', () => ({ handlePrClosed: vi.fn(async () => 1), releaseUnreferencedMirrors: vi.fn(async () => 1) }));

vi.mock('../parentEpicRollup.js', () => ({
  parseParentReferences: () => [],
  applyRollupForFetchedIssues: vi.fn(async () => undefined),
}));

vi.mock('../githubIngest.js', () => ({
  ingestNewIssuesForRepo: vi.fn(async () => ({ created: 0, errored: 0 })),
}));

// Mock pushKumaHeartbeat so we can observe + control its behaviour.
const pushKumaMock = vi.fn(
  async (_url: string, _status: string, _msg: string, _tag: string): Promise<void> => undefined,
);
vi.mock('../kumaPush.js', () => ({
  pushKumaHeartbeat: (url: string, status: string, msg: string, tag: string) =>
    pushKumaMock(url, status, msg, tag),
}));

// Mock the systemd watchdog ping so we can verify it fires only on
// fully-clean ticks (the failure mode the watchdog catches is a frozen
// catchup loop — pinging on partial failures defeats its purpose).
const sdWatchdogMock = vi.fn(async (): Promise<boolean> => true);
vi.mock('../sdNotify.js', () => ({
  sdNotifyWatchdog: () => sdWatchdogMock(),
}));

// ── SUT import (after mocks) ──────────────────────────────────────

import {
  runAllCatchups,
  pushCatchupHeartbeat,
  isHealthyTick,
  rowsBoundToMaps,
  UnservableBindingError,
  reconcileRepo,
  resolveUnlistedLinks,
  resolveHeldCloses,
  healPrematureCloses,
  _resetHeldCloseChecksForTests,
  computeStateUpdates,
  computeCursorAdvance,
  _resetAuthFailureCountersForTests,
  _getAuthFailureCountForTests,
  type ReconcileResult,
} from '../githubCatchup.js';
import { forgeRefusalFor, resetForgeRefusals } from '../forgeRefusals.js';
import { fetchChangedIssues, getGitHubIssue, GitHubApiError, updateGitHubIssue, probeIssueLanded, reopenGitHubIssue, type ForgeClient } from '@mindblown/integrations';
import { handlePrClosed, releaseUnreferencedMirrors } from '../prSync.js';
import type { ExternalLink, LinkedPrState } from '@mindblown/core';
import * as nodeDb from '../../db/nodes.js';

// Re-aliased for readability in tests: this is the mock class from
// the `vi.mock` factory above, not the real one.
const MockGitHubApiError = GitHubApiError;

function makeResult(overrides: Partial<ReconcileResult> = {}): ReconcileResult {
  return {
    repo: 'owner/repo',
    fetched: 0,
    applied: 0,
    skipped: 0,
    noTransition: 0,
    mirrorRepaired: 0,
    directResolved: 0,
    heldClosesResolved: 0,
    prematureClosesHealed: 0,
    stateSyncErrored: 0,
    ingested: 0,
    ingestErrored: 0,
    durationMs: 12,
    since: null,
    ...overrides,
  };
}

// ── Tests ─────────────────────────────────────────────────────────

describe('runAllCatchups → Kuma heartbeat', () => {
  beforeEach(() => {
    pushKumaMock.mockReset();
    pushKumaMock.mockResolvedValue(undefined);
    sdWatchdogMock.mockReset();
    sdWatchdogMock.mockResolvedValue(true);
    delete process.env.KUMA_GITHUB_CATCHUP_PUSH_URL;
  });

  afterEach(() => {
    delete process.env.KUMA_GITHUB_CATCHUP_PUSH_URL;
  });

  it('does not call pushKumaHeartbeat when the env var is unset', async () => {
    await runAllCatchups();
    expect(pushKumaMock).not.toHaveBeenCalled();
  });

  it('pushes status=up when the env var is set and the tick is clean (no repos)', async () => {
    process.env.KUMA_GITHUB_CATCHUP_PUSH_URL = 'https://kuma.example/api/push/abc';
    await runAllCatchups();
    expect(pushKumaMock).toHaveBeenCalledTimes(1);
    const [url, status, msg, tag] = pushKumaMock.mock.calls[0];
    expect(url).toBe('https://kuma.example/api/push/abc');
    expect(status).toBe('up');
    // Zero repos = zero of everything.
    expect(msg).toMatch(/repos=0/);
    expect(msg).toMatch(/fetched=0/);
    expect(msg).toMatch(/errored=0/);
    expect(tag).toContain('catchup heartbeat');
  });

  it('does not throw if pushKumaHeartbeat throws (push failure must not affect main flow)', async () => {
    process.env.KUMA_GITHUB_CATCHUP_PUSH_URL = 'https://kuma.example/api/push/abc';
    pushKumaMock.mockRejectedValueOnce(new Error('kuma down'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // The catchup must still resolve cleanly with its results array even
    // if the heartbeat rejects — Kuma being broken must NEVER break the
    // catchup loop.
    const results = await runAllCatchups();
    warnSpy.mockRestore();
    expect(Array.isArray(results)).toBe(true);
    expect(pushKumaMock).toHaveBeenCalledTimes(1);
  });
});

describe('pushCatchupHeartbeat (direct helper)', () => {
  beforeEach(() => {
    pushKumaMock.mockReset();
    pushKumaMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    delete process.env.KUMA_GITHUB_CATCHUP_PUSH_URL;
  });

  it('skips entirely when the env var is unset', async () => {
    delete process.env.KUMA_GITHUB_CATCHUP_PUSH_URL;
    await pushCatchupHeartbeat([makeResult({ fetched: 3, applied: 2 })]);
    expect(pushKumaMock).not.toHaveBeenCalled();
  });

  it('pushes status=up when every repo is clean', async () => {
    process.env.KUMA_GITHUB_CATCHUP_PUSH_URL = 'https://k/api/push/x';
    await pushCatchupHeartbeat([
      makeResult({ fetched: 5, applied: 3, ingested: 2 }),
      makeResult({ repo: 'b/c', fetched: 1, applied: 1 }),
    ]);
    expect(pushKumaMock).toHaveBeenCalledTimes(1);
    const [_url, status, msg] = pushKumaMock.mock.calls[0];
    expect(status).toBe('up');
    expect(msg).toMatch(/repos=2/);
    expect(msg).toMatch(/fetched=6/);
    expect(msg).toMatch(/applied=4/);
    expect(msg).toMatch(/ingested=2/);
    expect(msg).toMatch(/errored=0/);
  });

  it('pushes status=down when any repo has ingestErrored > 0', async () => {
    process.env.KUMA_GITHUB_CATCHUP_PUSH_URL = 'https://k/api/push/x';
    await pushCatchupHeartbeat([
      makeResult({ fetched: 5, applied: 3 }),
      makeResult({ repo: 'b/c', fetched: 2, ingestErrored: 1 }),
    ]);
    const [, status, msg] = pushKumaMock.mock.calls[0];
    expect(status).toBe('down');
    expect(msg).toMatch(/errored=1/);
  });

  it('pushes status=down when any repo has stateSyncErrored > 0', async () => {
    process.env.KUMA_GITHUB_CATCHUP_PUSH_URL = 'https://k/api/push/x';
    await pushCatchupHeartbeat([
      makeResult({ fetched: 3, stateSyncErrored: 1 }),
    ]);
    const [, status, msg] = pushKumaMock.mock.calls[0];
    expect(status).toBe('down');
    expect(msg).toMatch(/errored=1/);
  });

  it('pushes status=down when any repo has an error string set', async () => {
    process.env.KUMA_GITHUB_CATCHUP_PUSH_URL = 'https://k/api/push/x';
    await pushCatchupHeartbeat([
      makeResult({ error: 'fetch: 503' }),
    ]);
    const [, status] = pushKumaMock.mock.calls[0];
    expect(status).toBe('down');
  });

  it('pushes status=up when the only error is an auth failure — the auth_failed alarm owns that signal', async () => {
    process.env.KUMA_GITHUB_CATCHUP_PUSH_URL = 'https://k/api/push/x';
    await pushCatchupHeartbeat([
      makeResult({ fetched: 2, applied: 1 }),
      makeResult({
        repo: 'b/c',
        error: 'fetch: GitHub API 401: Bad credentials',
        authFailure: true,
      }),
    ]);
    const [, status, msg] = pushKumaMock.mock.calls[0];
    expect(status).toBe('up');
    expect(msg).toMatch(/authFailed=1/);
  });

  it('still pushes status=down when an auth failure coexists with a real error', async () => {
    process.env.KUMA_GITHUB_CATCHUP_PUSH_URL = 'https://k/api/push/x';
    await pushCatchupHeartbeat([
      makeResult({
        error: 'fetch: GitHub API 401: Bad credentials',
        authFailure: true,
      }),
      makeResult({ repo: 'b/c', error: 'fetch: 503' }),
    ]);
    const [, status, msg] = pushKumaMock.mock.calls[0];
    expect(status).toBe('down');
    expect(msg).toMatch(/authFailed=1/);
  });
});

describe('runAllCatchups → systemd watchdog', () => {
  beforeEach(() => {
    sdWatchdogMock.mockReset();
    sdWatchdogMock.mockResolvedValue(true);
    pushKumaMock.mockReset();
    pushKumaMock.mockResolvedValue(undefined);
    delete process.env.KUMA_GITHUB_CATCHUP_PUSH_URL;
  });

  it('pings the watchdog after a clean tick (zero repos, no errors)', async () => {
    // With the DB mocked to return zero targets, results is [], every()
    // returns true, isHealthyTick returns true → watchdog should fire.
    await runAllCatchups();
    expect(sdWatchdogMock).toHaveBeenCalledTimes(1);
  });

  it('does not throw when sdNotifyWatchdog rejects (notify failure must not affect main flow)', async () => {
    sdWatchdogMock.mockRejectedValueOnce(new Error('notify socket gone'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const results = await runAllCatchups();
    warnSpy.mockRestore();
    expect(Array.isArray(results)).toBe(true);
    expect(sdWatchdogMock).toHaveBeenCalledTimes(1);
  });
});

describe('rowsBoundToMaps', () => {
  const row = (workspaceId: string, owner: string, repo: string) => ({ workspaceId, config: { owner, repo } });
  it('keeps only rows a map in the same workspace syncs with', () => {
    const rows = [row('w1', 'dan', 'crm2'), row('w1', 'dan', 'xx2'), row('w2', 'dan', 'crm2')];
    const kept = rowsBoundToMaps(rows, [{ workspaceId: 'w1', owner: 'dan', repo: 'crm2' }]);
    expect(kept).toEqual([rows[0]]);
  });

  it('keeps nothing when no map is bound', () => {
    expect(rowsBoundToMaps([row('w1', 'dan', 'xx2')], [])).toEqual([]);
  });
});

describe('isHealthyTick', () => {
  it('returns true for an empty results array (sweep completed without crashing)', () => {
    expect(isHealthyTick([])).toBe(true);
  });

  it('returns true when every repo is clean', () => {
    expect(
      isHealthyTick([makeResult({ fetched: 3, applied: 2 })]),
    ).toBe(true);
  });

  it('returns false when any repo reports ingestErrored > 0', () => {
    expect(
      isHealthyTick([
        makeResult(),
        makeResult({ repo: 'b/c', ingestErrored: 1 }),
      ]),
    ).toBe(false);
  });

  it('returns false when any repo reports stateSyncErrored > 0', () => {
    expect(
      isHealthyTick([makeResult({ stateSyncErrored: 1 })]),
    ).toBe(false);
  });

  it('returns false when any repo carries an error string', () => {
    expect(
      isHealthyTick([makeResult({ error: 'fetch: 503' })]),
    ).toBe(false);
  });

  it('returns true when the only error is a per-repo auth failure (dead tenant token must not starve the watchdog)', () => {
    expect(
      isHealthyTick([
        makeResult({ fetched: 3, applied: 2 }),
        makeResult({
          repo: 'b/c',
          error: 'fetch: GitHub API 401: Bad credentials',
          authFailure: true,
        }),
      ]),
    ).toBe(true);
  });

  it('returns true when a repo is refused (404: deleted under its binding)', () => {
    expect(
      isHealthyTick([
        makeResult({ fetched: 3 }),
        makeResult({ repo: 'dan/xx2', error: 'fetch: Gitea API 404: not found', refused: true }),
      ]),
    ).toBe(true);
  });

  it('returns false when an auth-failure repo coexists with a real error elsewhere', () => {
    expect(
      isHealthyTick([
        makeResult({
          error: 'fetch: GitHub API 401: Bad credentials',
          authFailure: true,
        }),
        makeResult({ repo: 'b/c', ingestErrored: 1 }),
      ]),
    ).toBe(false);
  });
});

// ── 401-escalation tests (#75) ───────────────────────────────────
//
// Scenario: `fetchChangedIssues` throws a `GitHubApiError` with
// `status=401` (App install revoked, PAT expired, etc.). The catchup
// must track consecutive failures per repo and push a dedicated Kuma
// alarm once we cross `CATCHUP_AUTH_FAILURE_THRESHOLD`. On any
// successful fetch the counter resets.

const fetchChangedIssuesMock = vi.mocked(fetchChangedIssues);

// The integrations module is fully mocked above, so the "client" the
// reconciler receives is an opaque token-carrying stub — the mocked
// fetchChangedIssues/getGitHubIssue never call into it.
const fakeForge = {
  token: 'tok',
  endpoint: { kind: 'github', apiBaseUrl: 'https://api.github.com', webBaseUrl: 'https://github.com' },
} as unknown as ForgeClient;

function makeTarget(owner: string, repo: string) {
  return {
    owner,
    repo,
    resolveForge: async (): Promise<ForgeClient> => fakeForge,
  };
}

describe('reconcileRepo → 401 auth-failure escalation (#75)', () => {
  beforeEach(() => {
    _resetAuthFailureCountersForTests();
    pushKumaMock.mockReset();
    pushKumaMock.mockResolvedValue(undefined);
    fetchChangedIssuesMock.mockReset();
    delete process.env.KUMA_GITHUB_AUTH_FAILURE_PUSH_URL;
    delete process.env.CATCHUP_AUTH_FAILURE_THRESHOLD;
  });

  afterEach(() => {
    _resetAuthFailureCountersForTests();
    delete process.env.KUMA_GITHUB_AUTH_FAILURE_PUSH_URL;
    delete process.env.CATCHUP_AUTH_FAILURE_THRESHOLD;
  });

  it('marks a 404 fetch as refused, not as an auth failure', async () => {
    fetchChangedIssuesMock.mockRejectedValue(new MockGitHubApiError(404, 'not found'));
    const result = await reconcileRepo(makeTarget('o', 'r'));
    expect(result.refused).toBe(true);
    expect(result.authFailure).toBeUndefined();
    expect(isHealthyTick([result])).toBe(true);
  });

  it('a binding this server cannot serve (Gitea sign-in gone) is refused, not a sick loop', async () => {
    const result = await reconcileRepo({
      ...makeTarget('o', 'r'),
      resolveForge: async () => {
        throw new UnservableBindingError('integration i1 (gitea) cannot be served');
      },
    });
    expect(result.error).toMatch(/^token: .*cannot be served/);
    expect(result.refused).toBe(true);
    expect(isHealthyTick([result])).toBe(true);
  });

  it('a 5xx fetch stays a real error', async () => {
    fetchChangedIssuesMock.mockRejectedValue(new MockGitHubApiError(502, 'bad gateway'));
    const result = await reconcileRepo(makeTarget('o', 'r'));
    expect(result.refused).toBeUndefined();
    expect(isHealthyTick([result])).toBe(false);
  });

  it('does NOT push on the first 401 (counter below default threshold of 3)', async () => {
    process.env.KUMA_GITHUB_AUTH_FAILURE_PUSH_URL = 'https://kuma/api/push/auth';
    fetchChangedIssuesMock.mockRejectedValue(new MockGitHubApiError(401, 'Bad credentials'));

    const result = await reconcileRepo(makeTarget('o', 'r'));

    expect(result.error).toMatch(/^fetch: GitHub API 401/);
    expect(result.authFailure).toBe(true);
    expect(pushKumaMock).not.toHaveBeenCalled();
    expect(_getAuthFailureCountForTests('o/r')).toBe(1);
  });

  it('records a refused fetch for Plan health (#513) and clears it on the next good fetch', async () => {
    resetForgeRefusals();
    const target = (repo: string, bindingKey: string) => ({ ...makeTarget('o', repo), bindingKey });
    fetchChangedIssuesMock.mockRejectedValueOnce(new MockGitHubApiError(403, 'insufficient scope'));
    await reconcileRepo(target('r', 'row:a:1'));
    expect(forgeRefusalFor('row:a:1')?.status).toBe(403);

    fetchChangedIssuesMock.mockRejectedValueOnce(new MockGitHubApiError(403, 'API rate limit exceeded'));
    await reconcileRepo(target('r2', 'row:b:1'));
    expect(forgeRefusalFor('row:b:1')).toBeNull();

    fetchChangedIssuesMock.mockResolvedValueOnce({ issues: [], truncated: false });
    await reconcileRepo(target('r', 'row:a:1'));
    expect(forgeRefusalFor('row:a:1')).toBeNull();
  });

  it('does NOT push on the second consecutive 401', async () => {
    process.env.KUMA_GITHUB_AUTH_FAILURE_PUSH_URL = 'https://kuma/api/push/auth';
    fetchChangedIssuesMock.mockRejectedValue(new MockGitHubApiError(401, 'Bad credentials'));

    await reconcileRepo(makeTarget('o', 'r'));
    await reconcileRepo(makeTarget('o', 'r'));

    expect(pushKumaMock).not.toHaveBeenCalled();
    expect(_getAuthFailureCountForTests('o/r')).toBe(2);
  });

  it('pushes status=down msg=auth_failed:owner/repo on the third consecutive 401', async () => {
    process.env.KUMA_GITHUB_AUTH_FAILURE_PUSH_URL = 'https://kuma/api/push/auth';
    fetchChangedIssuesMock.mockRejectedValue(new MockGitHubApiError(401, 'Bad credentials'));

    await reconcileRepo(makeTarget('o', 'r'));
    await reconcileRepo(makeTarget('o', 'r'));
    await reconcileRepo(makeTarget('o', 'r'));

    expect(pushKumaMock).toHaveBeenCalledTimes(1);
    const [url, status, msg, tag] = pushKumaMock.mock.calls[0];
    expect(url).toBe('https://kuma/api/push/auth');
    expect(status).toBe('down');
    expect(msg).toBe('auth_failed:o/r');
    expect(tag).toContain('github auth failure');
    expect(_getAuthFailureCountForTests('o/r')).toBe(3);
  });

  it('continues to push on every subsequent 401 once over the threshold', async () => {
    process.env.KUMA_GITHUB_AUTH_FAILURE_PUSH_URL = 'https://kuma/api/push/auth';
    fetchChangedIssuesMock.mockRejectedValue(new MockGitHubApiError(401, 'Bad credentials'));

    // 4 consecutive 401s: ticks 3 and 4 each push.
    for (let i = 0; i < 4; i++) {
      await reconcileRepo(makeTarget('o', 'r'));
    }

    // Pushes fired on ticks 3 and 4.
    expect(pushKumaMock).toHaveBeenCalledTimes(2);
    expect(pushKumaMock.mock.calls[0][2]).toBe('auth_failed:o/r');
    expect(pushKumaMock.mock.calls[1][2]).toBe('auth_failed:o/r');
    expect(_getAuthFailureCountForTests('o/r')).toBe(4);
  });

  it('resets the counter to 0 on the next successful fetch', async () => {
    process.env.KUMA_GITHUB_AUTH_FAILURE_PUSH_URL = 'https://kuma/api/push/auth';
    fetchChangedIssuesMock
      .mockRejectedValueOnce(new MockGitHubApiError(401, 'Bad credentials'))
      .mockRejectedValueOnce(new MockGitHubApiError(401, 'Bad credentials'))
      .mockResolvedValueOnce({ issues: [], truncated: false }) // success — counter resets
      .mockRejectedValueOnce(new MockGitHubApiError(401, 'Bad credentials'));

    await reconcileRepo(makeTarget('o', 'r')); // 1 failure
    await reconcileRepo(makeTarget('o', 'r')); // 2 failures
    expect(_getAuthFailureCountForTests('o/r')).toBe(2);
    await reconcileRepo(makeTarget('o', 'r')); // success → reset
    expect(_getAuthFailureCountForTests('o/r')).toBe(0);
    await reconcileRepo(makeTarget('o', 'r')); // 1 failure again
    expect(_getAuthFailureCountForTests('o/r')).toBe(1);

    // Counter never crossed threshold across this run — no push.
    expect(pushKumaMock).not.toHaveBeenCalled();
  });

  it('tracks counters PER repo — repo A escalating must not affect repo B', async () => {
    process.env.KUMA_GITHUB_AUTH_FAILURE_PUSH_URL = 'https://kuma/api/push/auth';
    fetchChangedIssuesMock.mockImplementation(async (owner) => {
      throw new MockGitHubApiError(401, `Bad credentials for ${owner}`);
    });

    // Repo A: 3 failures → push.
    await reconcileRepo(makeTarget('a', 'a'));
    await reconcileRepo(makeTarget('a', 'a'));
    await reconcileRepo(makeTarget('a', 'a'));
    // Repo B: 1 failure → no push.
    await reconcileRepo(makeTarget('b', 'b'));

    // Exactly one push — and it's for repo A.
    expect(pushKumaMock).toHaveBeenCalledTimes(1);
    expect(pushKumaMock.mock.calls[0][2]).toBe('auth_failed:a/a');
    expect(_getAuthFailureCountForTests('a/a')).toBe(3);
    expect(_getAuthFailureCountForTests('b/b')).toBe(1);
  });

  it('honours CATCHUP_AUTH_FAILURE_THRESHOLD=1 — first 401 immediately pushes', async () => {
    process.env.KUMA_GITHUB_AUTH_FAILURE_PUSH_URL = 'https://kuma/api/push/auth';
    process.env.CATCHUP_AUTH_FAILURE_THRESHOLD = '1';
    fetchChangedIssuesMock.mockRejectedValue(new MockGitHubApiError(401, 'Bad credentials'));

    await reconcileRepo(makeTarget('o', 'r'));

    expect(pushKumaMock).toHaveBeenCalledTimes(1);
    expect(pushKumaMock.mock.calls[0][2]).toBe('auth_failed:o/r');
  });

  it('does NOT push when KUMA_GITHUB_AUTH_FAILURE_PUSH_URL is unset (no-op like catchup heartbeat)', async () => {
    delete process.env.KUMA_GITHUB_AUTH_FAILURE_PUSH_URL;
    fetchChangedIssuesMock.mockRejectedValue(new MockGitHubApiError(401, 'Bad credentials'));

    // 5 consecutive 401s — would push twice if the URL were set.
    for (let i = 0; i < 5; i++) {
      await reconcileRepo(makeTarget('o', 'r'));
    }

    expect(pushKumaMock).not.toHaveBeenCalled();
    // Counter still ticks up — the env-var gate is at the push side
    // only, so a later turn-on of the alarm sees the right state.
    expect(_getAuthFailureCountForTests('o/r')).toBe(5);
  });

  it('does NOT escalate on a non-401 fetch error (5xx, network)', async () => {
    process.env.KUMA_GITHUB_AUTH_FAILURE_PUSH_URL = 'https://kuma/api/push/auth';
    fetchChangedIssuesMock.mockRejectedValue(new MockGitHubApiError(503, 'Service Unavailable'));

    const result = await reconcileRepo(makeTarget('o', 'r'));
    await reconcileRepo(makeTarget('o', 'r'));
    await reconcileRepo(makeTarget('o', 'r'));
    await reconcileRepo(makeTarget('o', 'r'));

    // A 5xx is a real (possibly transient) failure, not an auth
    // failure — it must NOT get the tick-health carve-out.
    expect(result.authFailure).toBeUndefined();
    expect(pushKumaMock).not.toHaveBeenCalled();
    expect(_getAuthFailureCountForTests('o/r')).toBe(0);
  });
});

// ── 401-escalation tests for token-resolution path (#86) ─────────
//
// Scenario: `resolveToken` (i.e. `mintInstallationToken`) throws a
// `GitHubApiError(401)` because the GitHub App install was suspended
// or uninstalled. Without #86's parallel branch, that error fell into
// the generic token-resolution catch and returned `error: token: ...`
// without ticking the consecutive-failure counter — so a permanently
// suspended install never escalated to the dedicated Kuma alarm.
//
// These three cases assert the new branch mirrors the fetch-401 path:
// 3 consecutive 401s push, one 401 then success resets, plain Error
// stays on the legacy "no counter" path (backcompat).

function makeMintFailingTarget(
  owner: string,
  repo: string,
  err: Error,
): { owner: string; repo: string; resolveForge: () => Promise<ForgeClient> } {
  return {
    owner,
    repo,
    resolveForge: async (): Promise<ForgeClient> => {
      throw err;
    },
  };
}

describe('reconcileRepo → 401 auth-failure escalation, token-resolution path (#86)', () => {
  beforeEach(() => {
    _resetAuthFailureCountersForTests();
    pushKumaMock.mockReset();
    pushKumaMock.mockResolvedValue(undefined);
    fetchChangedIssuesMock.mockReset();
    // Successful fetch by default — these tests are exercising the
    // mint-side failure path, fetch never runs.
    fetchChangedIssuesMock.mockResolvedValue({ issues: [], truncated: false });
    delete process.env.KUMA_GITHUB_AUTH_FAILURE_PUSH_URL;
    delete process.env.CATCHUP_AUTH_FAILURE_THRESHOLD;
  });

  afterEach(() => {
    _resetAuthFailureCountersForTests();
    delete process.env.KUMA_GITHUB_AUTH_FAILURE_PUSH_URL;
    delete process.env.CATCHUP_AUTH_FAILURE_THRESHOLD;
  });

  it('pushes status=down on the third consecutive mint 401 (App suspended)', async () => {
    process.env.KUMA_GITHUB_AUTH_FAILURE_PUSH_URL = 'https://kuma/api/push/auth';
    const mintErr = new MockGitHubApiError(401, 'Bad credentials');

    const result1 = await reconcileRepo(makeMintFailingTarget('o', 'r', mintErr));
    const result2 = await reconcileRepo(makeMintFailingTarget('o', 'r', mintErr));
    const result3 = await reconcileRepo(makeMintFailingTarget('o', 'r', mintErr));

    // Each return carries the token-resolution failure shape, not fetch-error shape.
    expect(result1.error).toMatch(/^token: /);
    expect(result2.error).toMatch(/^token: /);
    expect(result3.error).toMatch(/^token: /);
    // Mint-401 is an auth failure too — same tick-health carve-out
    // as the fetch-401 path.
    expect(result1.authFailure).toBe(true);

    // Counter ticks on every 401, pushes on the threshold-crossing tick.
    expect(_getAuthFailureCountForTests('o/r')).toBe(3);
    expect(pushKumaMock).toHaveBeenCalledTimes(1);
    const [, status, msg] = pushKumaMock.mock.calls[0];
    expect(status).toBe('down');
    expect(msg).toBe('auth_failed:o/r');
  });

  it('resets the counter to 0 on a successful mint after one failure', async () => {
    process.env.KUMA_GITHUB_AUTH_FAILURE_PUSH_URL = 'https://kuma/api/push/auth';
    const mintErr = new MockGitHubApiError(401, 'Bad credentials');

    // Tick 1: mint throws 401 → counter = 1.
    await reconcileRepo(makeMintFailingTarget('o', 'r', mintErr));
    expect(_getAuthFailureCountForTests('o/r')).toBe(1);

    // Tick 2: mint succeeds → fetch runs (resolves []) → counter resets
    // via the post-fetch `consecutiveAuthFailures.delete` call.
    const okTarget = {
      owner: 'o',
      repo: 'r',
      resolveForge: async (): Promise<ForgeClient> => fakeForge,
    };
    await reconcileRepo(okTarget);
    expect(_getAuthFailureCountForTests('o/r')).toBe(0);

    // No push fired at any point (never crossed the 3-default threshold).
    expect(pushKumaMock).not.toHaveBeenCalled();
  });

  it('does NOT escalate when mint throws a plain (non-typed) Error', async () => {
    // Backcompat: a generic `new Error('PAT lookup failed')` from the
    // resolveToken closure must NOT tick the auth-failure counter —
    // those are typically transient (DB blip, network) and shouldn't
    // pin escalation. Only typed GitHubApiError(401) counts.
    process.env.KUMA_GITHUB_AUTH_FAILURE_PUSH_URL = 'https://kuma/api/push/auth';
    const plainErr = new Error('PAT lookup failed');

    for (let i = 0; i < 5; i++) {
      await reconcileRepo(makeMintFailingTarget('o', 'r', plainErr));
    }

    expect(pushKumaMock).not.toHaveBeenCalled();
    expect(_getAuthFailureCountForTests('o/r')).toBe(0);
  });
});

// ── Link `state` mirror ───────────────────────────────────────────
//
// The requirements view dims closed issues off `externalLinks[].state`.
// Before this was fixed, only the webhook close/reopen handler ever
// wrote that field, so ~91% of prod links carried no `state` at all and
// rendered as if open. Two halves: transitions carry the mirror, and the
// catchup repairs links whose node needs no transition.

describe('computeStateUpdates → link state mirror', () => {
  const link = (over: Partial<ExternalLink> = {}): ExternalLink => ({
    provider: 'github',
    externalId: 'o/r#14',
    url: 'https://github.com/o/r/issues/14',
    syncEnabled: true,
    lastSyncedAt: null,
    ...over,
  });

  it('stamps state=closed on the link when applying a close transition', () => {
    const updates = computeStateUpdates(
      { percentComplete: 40, status: 'in_progress', externalLinks: [link()] },
      { state: 'closed' },
      'o/r#14',
    );
    expect(updates?.externalLinks?.[0].state).toBe('closed');
  });

  it('stamps state=open on the link when applying a reopen transition', () => {
    const updates = computeStateUpdates(
      {
        percentComplete: 100,
        status: 'done',
        externalLinks: [link({ state: 'closed', previousPercentComplete: 40, previousStatus: 'in_progress' })],
      },
      { state: 'open' },
      'o/r#14',
    );
    expect(updates?.externalLinks?.[0].state).toBe('open');
  });

  it('still returns null for a mirror-only drift, so no revision bump happens', () => {
    // Node already done, issue already closed — but the link never got a
    // `state`. Repairing that must not go through updateNode, which would
    // bump revision and stale every requirement acceptance on the node.
    expect(
      computeStateUpdates(
        { percentComplete: 100, status: 'done', externalLinks: [link()] },
        { state: 'closed' },
        'o/r#14',
      ),
    ).toBeNull();
  });

  // "Issue open + node done" is the normal state while a PR is running:
  // the agent sets the node to done when it opens the PR, and
  // updateGitHubIssue deliberately keeps the issue open until the merge.
  // Without the gate the reopen branch reads that as "reopened on GitHub"
  // and sets percentComplete to null — the snapshot is empty because the
  // close path never ran, so the progress is lost for good.
  const pr = (state: 'open' | 'closed' | 'merged') =>
    ({ number: 7, repo: 'o/r', url: 'https://github.com/o/r/pull/7', head: 'f', base: 'main',
       author: 'max', draft: false, state, mergeable: true, changedFiles: [], reviews: [],
       checks: { state: null, failures: [] }, lastSyncedAt: null }) as unknown as LinkedPrState;

  it('leaves a done node alone while its PR is still open', () => {
    expect(
      computeStateUpdates(
        { percentComplete: 100, status: 'done', externalLinks: [link()], linkedPr: pr('open') },
        { state: 'open' },
        'o/r#14',
      ),
    ).toBeNull();
  });

  it('resets a done node once its PR died unmerged — abandoned work is NOT done', () => {
    // prBlocksNodeReopen gates on state==='open' only: an abandoned PR
    // (state 'closed', kept as history) means the work never landed, so
    // pinning the node on done/100 forever would report never-landed
    // work as finished — the mirror image of the premature-close bug.
    const updates = computeStateUpdates(
      { percentComplete: 100, status: 'done', externalLinks: [link()], linkedPr: pr('closed') },
      { state: 'open' },
      'o/r#14',
    );
    expect(updates?.status).toBe('in_progress');
  });

  it('protects shipped release work — merged off the default branch', () => {
    // release/v1 hotfix: mirror kept as merged + landedOnDefault:false.
    // The issue stays open (awaiting the forward-port), but the node's
    // done-state reflects genuinely merged work — no reset.
    expect(
      computeStateUpdates(
        {
          percentComplete: 100,
          status: 'done',
          externalLinks: [link()],
          linkedPr: { ...pr('merged'), landedOnDefault: false },
        },
        { state: 'open' },
        'o/r#14',
      ),
    ).toBeNull();
  });

  it('honors a done-claim made AFTER the PR died (no reset flip-flop)', () => {
    expect(
      computeStateUpdates(
        {
          percentComplete: 100,
          status: 'done',
          externalLinks: [link()],
          linkedPr: { ...pr('closed'), lastSyncedAt: '2026-08-01T00:00:00.000Z' },
          completedAt: '2026-08-23T10:00:00.000Z',
        },
        { state: 'open' },
        'o/r#14',
      ),
    ).toBeNull();
  });

  it('restores from a snapshot even while the PR is still open', () => {
    // A snapshot means the close path really ran — the reset is a
    // lossless restore of true pre-close state, not a wipe. The gate
    // only protects against the empty-snapshot null reset.
    const updates = computeStateUpdates(
      {
        percentComplete: 100,
        status: 'done',
        externalLinks: [link({ state: 'closed', previousPercentComplete: 40, previousStatus: 'in_progress' })],
        linkedPr: pr('open'),
      },
      { state: 'open' },
      'o/r#14',
    );
    expect(updates?.percentComplete).toBe(40);
    expect(updates?.status).toBe('in_progress');
  });

  it('leaves a done node alone when the mirror is empty and nothing was captured', () => {
    // Behaviour CHANGED with the issue-close gate, deliberately.
    //
    // "Issue open + node done + no mirror" used to mean "the PR merged
    // and a human reopened the issue", because a done node closed its
    // issue immediately — the pairing could not arise any other way. It
    // can now: the sync holds the issue OPEN until the work is proven
    // landed, and while the `pull_request.opened` webhook is missing the
    // node carries no mirror either. That is precisely the state this PR
    // exists to protect, and the branch below would answer it by writing
    // `percentComplete: null, status: 'in_progress'`.
    //
    // With no snapshot there is nothing to restore TO, so the "reset" is
    // not a restore — it is progress destroyed within one 5-minute
    // catchup tick. `issues.reopened` is the event that means a human
    // reopened the issue, and its webhook path still handles it.
    const updates = computeStateUpdates(
      { percentComplete: 100, status: 'done', externalLinks: [link({ state: 'closed' })], linkedPr: null },
      { state: 'open' },
      'o/r#14',
    );
    expect(updates).toBeNull();
  });

  it('still restores a done node with an empty mirror when a snapshot exists', () => {
    // The guard above is scoped to the case where the reset would lose
    // data. A captured snapshot makes it a lossless restore, so the
    // catchup must still perform it — otherwise a genuinely reopened
    // issue could never pull its node back.
    const updates = computeStateUpdates(
      {
        percentComplete: 100,
        status: 'done',
        externalLinks: [
          link({ state: 'closed', previousPercentComplete: 40, previousStatus: 'in_progress' }),
        ],
        linkedPr: null,
      },
      { state: 'open' },
      'o/r#14',
    );
    expect(updates?.percentComplete).toBe(40);
    expect(updates?.status).toBe('in_progress');
  });

  it('the empty-mirror guard is scoped to done nodes only', () => {
    // A node that does NOT read as done reaches the reopen branch only
    // via its snapshot, and restoring from a snapshot is exactly what
    // the branch is for. The guard must not touch that path.
    const updates = computeStateUpdates(
      {
        percentComplete: 40,
        status: 'in_progress',
        externalLinks: [
          link({ state: 'closed', previousPercentComplete: 25, previousStatus: 'in_progress' }),
        ],
        linkedPr: null,
      },
      { state: 'open' },
      'o/r#14',
    );
    expect(updates?.percentComplete).toBe(25);
  });

  it('still closes a not-done node whose issue was closed, PR or not', () => {
    // The close direction is untouched by the gate: if GitHub says closed,
    // the node follows. Only the reopen direction was destroying progress.
    const updates = computeStateUpdates(
      { percentComplete: 40, status: 'in_progress', externalLinks: [link()], linkedPr: pr('open') },
      { state: 'closed' },
      'o/r#14',
    );
    expect(updates?.status).toBe('done');
  });
});

describe('reconcileRepo → repairs absent/stale link state', () => {
  beforeEach(() => {
    _resetAuthFailureCountersForTests();
    fetchChangedIssuesMock.mockReset();
    vi.mocked(nodeDb.getNode).mockReset();
    vi.mocked(nodeDb.updateNode).mockReset();
    vi.mocked(nodeDb.setExternalLinkState).mockReset();
    vi.mocked(nodeDb.setExternalLinkState).mockResolvedValue(true);
  });

  afterEach(() => {
    dbRows.current = [];
  });

  function issue(number: number, state: 'open' | 'closed') {
    return { number, state, title: `#${number}`, html_url: `https://github.com/o/r/issues/${number}` };
  }

  function nodeWithLink(externalId: string, over: Partial<ExternalLink> = {}) {
    return {
      id: 'n1',
      mapId: 'm1',
      percentComplete: 100,
      status: 'done',
      externalLinks: [
        {
          provider: 'github',
          externalId,
          url: 'https://github.com/o/r/issues/14',
          syncEnabled: true,
          lastSyncedAt: null,
          ...over,
        },
      ],
    };
  }

  it('backfills state on a done node whose closed issue link has none', async () => {
    fetchChangedIssuesMock.mockResolvedValue({ issues: [issue(14, 'closed')], truncated: false } as never);
    dbRows.current = [nodeWithLink('o/r#14')];
    vi.mocked(nodeDb.getNode).mockResolvedValue(nodeWithLink('o/r#14') as never);

    const res = await reconcileRepo(makeTarget('o', 'r'));

    expect(nodeDb.setExternalLinkState).toHaveBeenCalledWith('n1', 'o/r#14', 'closed');
    expect(nodeDb.updateNode).not.toHaveBeenCalled(); // no revision bump
    expect(res.mirrorRepaired).toBe(1);
  });

  it('leaves an already-correct mirror alone', async () => {
    fetchChangedIssuesMock.mockResolvedValue({ issues: [issue(14, 'closed')], truncated: false } as never);
    dbRows.current = [nodeWithLink('o/r#14', { state: 'closed' })];
    vi.mocked(nodeDb.getNode).mockResolvedValue(
      nodeWithLink('o/r#14', { state: 'closed' }) as never,
    );

    const res = await reconcileRepo(makeTarget('o', 'r'));

    expect(nodeDb.setExternalLinkState).not.toHaveBeenCalled();
    expect(res.mirrorRepaired).toBe(0);
  });
});

// ── PR-numbered links (the blind spot in the issue list) ──────────
//
// GitHub shares one number space between issues and PRs. A node linked
// to `owner/repo#856` where 856 is a PR is never returned by
// `fetchChangedIssues` (it filters PRs out), so the main loop cannot
// reach it however many times it runs. The direct-resolve pass exists
// solely for those, and for links older than the sync cursor.

describe('resolveUnlistedLinks', () => {
  const getIssueMock = vi.mocked(getGitHubIssue);

  beforeEach(() => {
    getIssueMock.mockReset();
    vi.mocked(nodeDb.findLinksMissingState).mockReset();
    vi.mocked(nodeDb.setExternalLinkState).mockReset();
    vi.mocked(nodeDb.setExternalLinkState).mockResolvedValue(true);
  });

  it('resolves a PR-numbered link and flags it as a pull request', async () => {
    vi.mocked(nodeDb.findLinksMissingState).mockResolvedValue([
      { nodeId: 'n1', externalId: 'o/r#856' },
    ]);
    getIssueMock.mockResolvedValue({
      number: 856,
      state: 'closed',
      pull_request: { merged_at: '2026-05-10T01:24:14Z' },
    } as never);

    const res = await resolveUnlistedLinks(makeTarget('o', 'r'), fakeForge);

    expect(getIssueMock).toHaveBeenCalledWith('o', 'r', 856, fakeForge);
    expect(nodeDb.setExternalLinkState).toHaveBeenCalledWith('n1', 'o/r#856', 'closed', true);
    expect(res).toEqual({ resolved: 1, unresolvable: 0 });
  });

  it('flags a plain issue as not-a-PR', async () => {
    vi.mocked(nodeDb.findLinksMissingState).mockResolvedValue([
      { nodeId: 'n1', externalId: 'o/r#14' },
    ]);
    getIssueMock.mockResolvedValue({ number: 14, state: 'closed' } as never);

    await resolveUnlistedLinks(makeTarget('o', 'r'), fakeForge);

    expect(nodeDb.setExternalLinkState).toHaveBeenCalledWith('n1', 'o/r#14', 'closed', false);
  });

  it('counts a 404 as unresolvable and leaves the link untouched', async () => {
    vi.mocked(nodeDb.findLinksMissingState).mockResolvedValue([
      { nodeId: 'n1', externalId: 'o/r#9999' },
    ]);
    getIssueMock.mockRejectedValue(new MockGitHubApiError(404, 'Not Found'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await resolveUnlistedLinks(makeTarget('o', 'r'), fakeForge);
    warnSpy.mockRestore();

    expect(nodeDb.setExternalLinkState).not.toHaveBeenCalled();
    expect(res).toEqual({ resolved: 0, unresolvable: 1 });
  });

  it('one dead link does not stop the rest of the batch', async () => {
    vi.mocked(nodeDb.findLinksMissingState).mockResolvedValue([
      { nodeId: 'n1', externalId: 'o/r#1' },
      { nodeId: 'n2', externalId: 'o/r#2' },
    ]);
    getIssueMock
      .mockRejectedValueOnce(new MockGitHubApiError(404, 'Not Found'))
      .mockResolvedValueOnce({ number: 2, state: 'open' } as never);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await resolveUnlistedLinks(makeTarget('o', 'r'), fakeForge);
    warnSpy.mockRestore();

    expect(res).toEqual({ resolved: 1, unresolvable: 1 });
    expect(nodeDb.setExternalLinkState).toHaveBeenCalledWith('n2', 'o/r#2', 'open', false);
  });

  it('passes the per-tick budget through to the candidate query', async () => {
    vi.mocked(nodeDb.findLinksMissingState).mockResolvedValue([]);
    await resolveUnlistedLinks(makeTarget('o', 'r'), fakeForge, 7);
    expect(nodeDb.findLinksMissingState).toHaveBeenCalledWith('o/r', 7);
  });

  it('makes no API call when there is nothing to resolve', async () => {
    vi.mocked(nodeDb.findLinksMissingState).mockResolvedValue([]);
    const res = await resolveUnlistedLinks(makeTarget('o', 'r'), fakeForge);
    expect(getIssueMock).not.toHaveBeenCalled();
    expect(res).toEqual({ resolved: 0, unresolvable: 0 });
  });
});

describe('computeCursorAdvance — truncated-fetch cursor safety', () => {
  const startedAt = new Date('2026-08-23T12:00:00.000Z');

  it('advances to startedAt on a complete fetch', () => {
    expect(
      computeCursorAdvance(startedAt, false, [{ updated_at: '2026-08-20T00:00:00.000Z' }]),
    ).toBe(startedAt);
  });

  it('advances only to the last processed issue when truncated', () => {
    const got = computeCursorAdvance(startedAt, true, [
      { updated_at: '2026-08-18T00:00:00.000Z' },
      { updated_at: '2026-08-19T09:30:00.000Z' },
    ]);
    expect(got.toISOString()).toBe('2026-08-19T09:30:00.000Z');
  });

  it('falls back to startedAt when truncated with nothing processed', () => {
    expect(computeCursorAdvance(startedAt, true, [])).toBe(startedAt);
  });

  it('falls back to startedAt on an unparseable timestamp', () => {
    expect(
      computeCursorAdvance(startedAt, true, [{ updated_at: 'not-a-date' }]),
    ).toBe(startedAt);
  });
});

describe('resolveHeldCloses (#423) — a PR close the webhook never delivered', () => {
  const T_DEATH = '2026-10-05T00:00:00Z';
  const mirror = (state: LinkedPrState['state'], lastSyncedAt: string): LinkedPrState => ({
    number: 9, repo: 'o/r', url: 'u', head: 'h', base: 'main', author: null, draft: false,
    state, mergeable: null, changedFiles: [], reviews: [], checks: { state: null, failures: [] },
    lastSyncedAt,
  });
  const link: ExternalLink = { provider: 'gitea', externalId: 'o/r#5', url: 'u', syncEnabled: true, lastSyncedAt: null, state: 'open' } as ExternalLink;
  const doneNode = (pr: LinkedPrState | null, completedAt = '2026-10-01T00:00:00Z') => ({
    id: 'n1', mapId: 'm1', status: 'done', percentComplete: 100, completedAt,
    externalLinks: [link], linkedPr: pr,
  });
  type Pr = { number: number; title: string; body: string; state: string; merged: boolean; merged_at: string | null; closed_at: string | null; merge_commit_sha: string | null; base: { ref: string } };
  let forgePr: Pr;
  const pr = (over: Partial<Pr>): Pr => ({
    number: 9, title: 't', body: 'Closes #5', state: 'closed', merged: false, merged_at: null,
    closed_at: T_DEATH, merge_commit_sha: null, base: { ref: 'main' }, ...over,
  });
  const forge = { ...fakeForge, getPullRequest: vi.fn(async () => forgePr) } as unknown as ForgeClient;
  const probe = vi.mocked(probeIssueLanded);

  beforeEach(() => {
    _resetHeldCloseChecksForTests();
    vi.mocked(nodeDb.findHeldCloseCandidates).mockReset();
    vi.mocked(nodeDb.findHeldCloseCandidates).mockResolvedValue([
      { nodeId: 'n1', externalId: 'o/r#5', prNumber: 9, mirrorSyncedAt: '2026-10-01T00:00:00Z', done: true, mirrorOnly: false },
    ]);
    vi.mocked(nodeDb.getNode).mockReset();
    vi.mocked(nodeDb.updateNode).mockReset();
    vi.mocked(nodeDb.updateNode).mockImplementation(async (id: string, u: object) => ({ id, mapId: 'm1', ...u }) as never);
    vi.mocked(nodeDb.setExternalLinkState).mockReset();
    vi.mocked(handlePrClosed).mockClear();
    vi.mocked(releaseUnreferencedMirrors).mockClear();
    vi.mocked(updateGitHubIssue).mockReset();
    vi.mocked(updateGitHubIssue).mockResolvedValue({ stateAction: 'held', holdReason: 'pr_not_landed' } as never);
    probe.mockReset();
    probe.mockResolvedValue({ closingPrs: [], defaultBranch: 'main', landed: null, inFlight: false } as never);
    (forge.getPullRequest as ReturnType<typeof vi.fn>).mockClear();
  });

  it('a PR still in review: nothing replayed, asked again only after 30 min', async () => {
    forgePr = pr({ state: 'open', closed_at: null });
    const t0 = Date.parse('2026-10-10T00:00:00Z');
    expect(await resolveHeldCloses(makeTarget('o', 'r'), forge, 10, t0)).toEqual({ checked: 1, closed: 0, rolledBack: 0, mirrorsCleared: 0 });
    await resolveHeldCloses(makeTarget('o', 'r'), forge, 10, t0 + 5 * 60_000);
    expect(forge.getPullRequest).toHaveBeenCalledTimes(1);
    await resolveHeldCloses(makeTarget('o', 'r'), forge, 10, t0 + 31 * 60_000);
    expect(forge.getPullRequest).toHaveBeenCalledTimes(2);
    expect(handlePrClosed).not.toHaveBeenCalled();
  });

  it('#821: merged after its text stopped closing the issue — only the mirror is released, the issue and node untouched', async () => {
    forgePr = pr({ merged: true, merged_at: T_DEATH, body: 'Parts 1–4 of #5 (#5 stays open).' });
    expect(await resolveHeldCloses(makeTarget('o', 'r'), forge)).toEqual({ checked: 1, closed: 0, rolledBack: 0, mirrorsCleared: 1 });
    expect(releaseUnreferencedMirrors).toHaveBeenCalledWith('o/r', expect.objectContaining({ number: 9 }), { onlyNodeId: 'n1', closedAt: T_DEATH });
    expect(handlePrClosed).not.toHaveBeenCalled();
    expect(updateGitHubIssue).not.toHaveBeenCalled();
    expect(nodeDb.updateNode).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });

  it('closed unmerged: replayed with the PR\'s own close time, node back off done, issue untouched', async () => {
    forgePr = pr({});
    vi.mocked(nodeDb.getNode).mockResolvedValue(doneNode(mirror('closed', T_DEATH)) as never);
    expect(await resolveHeldCloses(makeTarget('o', 'r'), forge)).toEqual({ checked: 1, closed: 0, rolledBack: 1, mirrorsCleared: 0 });
    expect(handlePrClosed).toHaveBeenCalledWith('o/r', expect.objectContaining({ number: 9, merged: false }), 'main', T_DEATH, 'n1');
    expect(nodeDb.updateNode).toHaveBeenCalledWith('n1', expect.objectContaining({ status: 'in_progress' }));
    expect(updateGitHubIssue).not.toHaveBeenCalled();
  });

  it('closed unmerged, but the node was claimed done AFTER the PR died: that claim wins, the issue closes', async () => {
    forgePr = pr({});
    vi.mocked(nodeDb.getNode).mockResolvedValue(doneNode(mirror('closed', T_DEATH), '2026-10-07T00:00:00Z') as never);
    vi.mocked(updateGitHubIssue).mockResolvedValue({ stateAction: 'closed_completed', holdReason: null } as never);
    expect(await resolveHeldCloses(makeTarget('o', 'r'), forge)).toEqual({ checked: 1, closed: 1, rolledBack: 0, mirrorsCleared: 0 });
    expect(nodeDb.updateNode).not.toHaveBeenCalled();
    expect(nodeDb.setExternalLinkState).toHaveBeenCalledWith('n1', 'o/r#5', 'closed');
  });

  it('closed unmerged while a replacement PR is in flight: nothing undone, nothing replayed', async () => {
    forgePr = pr({});
    probe.mockResolvedValue({ closingPrs: [], defaultBranch: 'main', landed: null, inFlight: true } as never);
    expect(await resolveHeldCloses(makeTarget('o', 'r'), forge)).toEqual({ checked: 1, closed: 0, rolledBack: 0, mirrorsCleared: 0 });
    expect(handlePrClosed).not.toHaveBeenCalled();
    expect(nodeDb.updateNode).not.toHaveBeenCalled();
  });

  it('merged to the default branch: merge commit stamped, issue closed, THEN the mirror cleared', async () => {
    forgePr = pr({ merged: true, merged_at: T_DEATH, merge_commit_sha: 'abc123' });
    vi.mocked(nodeDb.getNode).mockResolvedValue(doneNode(mirror('open', '2026-10-01T00:00:00Z')) as never);
    vi.mocked(updateGitHubIssue).mockResolvedValue({ stateAction: 'closed_completed', holdReason: null } as never);
    expect(await resolveHeldCloses(makeTarget('o', 'r'), forge)).toEqual({ checked: 1, closed: 1, rolledBack: 0, mirrorsCleared: 0 });
    expect(nodeDb.updateNode).toHaveBeenCalledWith('n1', {
      externalLinks: [expect.objectContaining({ mergeCommitSha: 'abc123', mergedPrNumber: 9 })],
    });
    expect(vi.mocked(updateGitHubIssue).mock.calls[0][1]).toMatchObject({ mergeCommitSha: 'abc123' });
    expect(handlePrClosed).toHaveBeenCalledWith('o/r', expect.objectContaining({ merged: true }), 'main', T_DEATH, 'n1');
    expect(vi.mocked(updateGitHubIssue).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(handlePrClosed).mock.invocationCallOrder[0]);
  });

  it('merged, but the close fails: the mirror stays armed so the node is retried — never stranded', async () => {
    forgePr = pr({ merged: true, merged_at: T_DEATH, merge_commit_sha: 'abc123' });
    vi.mocked(nodeDb.getNode).mockResolvedValue(doneNode(mirror('open', '2026-10-01T00:00:00Z')) as never);
    vi.mocked(updateGitHubIssue).mockRejectedValue(new Error('502'));
    expect(await resolveHeldCloses(makeTarget('o', 'r'), forge)).toEqual({ checked: 1, closed: 0, rolledBack: 0, mirrorsCleared: 0 });
    expect(handlePrClosed).not.toHaveBeenCalled();
    expect(nodeDb.setExternalLinkState).not.toHaveBeenCalled();
  });

  it('closed unmerged, but a replacement PR already landed the work: the issue closes on its merge commit', async () => {
    forgePr = pr({});
    probe.mockResolvedValue({
      closingPrs: [], defaultBranch: 'main', inFlight: false,
      landed: { number: 12, state: 'closed', merged: true, mergedAt: T_DEATH, mergeCommitSha: 'def456', baseRef: 'main', url: 'u' },
    } as never);
    vi.mocked(nodeDb.getNode).mockResolvedValue(doneNode(mirror('open', '2026-10-01T00:00:00Z')) as never);
    vi.mocked(updateGitHubIssue).mockResolvedValue({ stateAction: 'closed_completed', holdReason: null } as never);
    expect(await resolveHeldCloses(makeTarget('o', 'r'), forge)).toEqual({ checked: 1, closed: 1, rolledBack: 0, mirrorsCleared: 0 });
    expect(vi.mocked(updateGitHubIssue).mock.calls[0][1]).toMatchObject({ mergeCommitSha: 'def456', mergedPrNumber: 12 });
    expect(handlePrClosed).toHaveBeenCalledWith('o/r', expect.objectContaining({ number: 9, merged: false }), 'main', T_DEATH, 'n1');
  });

  it('merged without a sha on the PR: the landing probe\'s sha is the evidence', async () => {
    forgePr = pr({ merged: true, merged_at: T_DEATH, merge_commit_sha: null });
    probe.mockResolvedValue({
      closingPrs: [], defaultBranch: 'main', inFlight: false,
      landed: { number: 9, state: 'closed', merged: true, mergedAt: T_DEATH, mergeCommitSha: 'abc999', baseRef: 'main', url: 'u' },
    } as never);
    vi.mocked(nodeDb.getNode).mockResolvedValue(doneNode(mirror('open', '2026-10-01T00:00:00Z')) as never);
    vi.mocked(updateGitHubIssue).mockResolvedValue({ stateAction: 'closed_completed', holdReason: null } as never);
    await resolveHeldCloses(makeTarget('o', 'r'), forge);
    expect(vi.mocked(updateGitHubIssue).mock.calls[0][1]).toMatchObject({ mergeCommitSha: 'abc999' });
  });

  it('merged to a release branch: the mirror records it, nothing rolled back, nothing closed', async () => {
    forgePr = pr({ merged: true, merged_at: T_DEATH, base: { ref: 'release/v1' } });
    expect(await resolveHeldCloses(makeTarget('o', 'r'), forge)).toEqual({ checked: 1, closed: 0, rolledBack: 0, mirrorsCleared: 0 });
    expect(handlePrClosed).toHaveBeenCalledWith('o/r', expect.objectContaining({ merged: true }), 'main', T_DEATH, 'n1');
    expect(nodeDb.updateNode).not.toHaveBeenCalled();
    expect(updateGitHubIssue).not.toHaveBeenCalled();
  });

  it('a closed PR that no longer references the issue: issue and node left alone, only its mirror released (#821)', async () => {
    forgePr = pr({ body: 'unrelated' });
    await resolveHeldCloses(makeTarget('o', 'r'), forge);
    expect(probe).not.toHaveBeenCalled();
    expect(updateGitHubIssue).not.toHaveBeenCalled();
    expect(nodeDb.updateNode).not.toHaveBeenCalled();
    expect(releaseUnreferencedMirrors).toHaveBeenCalledWith('o/r', expect.objectContaining({ number: 9 }), { onlyNodeId: 'n1', closedAt: T_DEATH });
    expect(handlePrClosed).not.toHaveBeenCalled();
  });

  it('an open PR that no longer references the issue: nothing (the next webhook edit releases it)', async () => {
    forgePr = pr({ body: 'unrelated', state: 'open', closed_at: null });
    await resolveHeldCloses(makeTarget('o', 'r'), forge);
    expect(handlePrClosed).not.toHaveBeenCalled();
    expect(releaseUnreferencedMirrors).not.toHaveBeenCalled();
  });

  it('a NOT-done node whose PR died: only the mirror learns it — no rollback, no close (#308)', async () => {
    vi.mocked(nodeDb.findHeldCloseCandidates).mockResolvedValue([
      { nodeId: 'n1', externalId: 'o/r#5', prNumber: 9, mirrorSyncedAt: '2026-10-01T00:00:00Z', done: false, mirrorOnly: false },
    ]);
    forgePr = pr({});
    expect(await resolveHeldCloses(makeTarget('o', 'r'), forge)).toEqual({ checked: 1, closed: 0, rolledBack: 0, mirrorsCleared: 1 });
    expect(handlePrClosed).toHaveBeenCalledWith('o/r', expect.objectContaining({ number: 9, merged: false }), 'main', T_DEATH, 'n1');
    expect(nodeDb.updateNode).not.toHaveBeenCalled();
    expect(updateGitHubIssue).not.toHaveBeenCalled();
  });

  it('a done node whose issue is already closed, PR closed unmerged: only the mirror learns it (#752)', async () => {
    vi.mocked(nodeDb.findHeldCloseCandidates).mockResolvedValue([
      { nodeId: 'n1', externalId: 'o/r#5', prNumber: 9, mirrorSyncedAt: '2026-10-01T00:00:00Z', done: true, mirrorOnly: true },
    ]);
    forgePr = pr({});
    expect(await resolveHeldCloses(makeTarget('o', 'r'), forge)).toEqual({ checked: 1, closed: 0, rolledBack: 0, mirrorsCleared: 1 });
    expect(handlePrClosed).toHaveBeenCalledWith('o/r', expect.objectContaining({ number: 9, merged: false }), 'main', T_DEATH, 'n1');
    expect(nodeDb.updateNode).not.toHaveBeenCalled();
    expect(updateGitHubIssue).not.toHaveBeenCalled();
  });

  it('a NOT-done node whose PR merged: mirror replayed as merged, the issue path does the rest (#308)', async () => {
    vi.mocked(nodeDb.findHeldCloseCandidates).mockResolvedValue([
      { nodeId: 'n1', externalId: 'o/r#5', prNumber: 9, mirrorSyncedAt: '2026-10-01T00:00:00Z', done: false, mirrorOnly: false },
    ]);
    forgePr = pr({ merged: true, merged_at: T_DEATH, merge_commit_sha: 'abc123' });
    expect(await resolveHeldCloses(makeTarget('o', 'r'), forge)).toEqual({ checked: 1, closed: 0, rolledBack: 0, mirrorsCleared: 1 });
    expect(handlePrClosed).toHaveBeenCalledWith('o/r', expect.objectContaining({ merged: true }), 'main', T_DEATH, 'n1');
    expect(updateGitHubIssue).not.toHaveBeenCalled();
  });

  it('a held close is asked before a mirror-only candidate (#752)', async () => {
    forgePr = pr({ state: 'open', closed_at: null });
    vi.mocked(nodeDb.findHeldCloseCandidates).mockResolvedValue([
      { nodeId: 'mirror', externalId: 'o/r#1', prNumber: 1, mirrorSyncedAt: '2026-01-01T00:00:00Z', done: true, mirrorOnly: true },
      { nodeId: 'held', externalId: 'o/r#5', prNumber: 9, mirrorSyncedAt: '2026-09-01T00:00:00Z', done: true, mirrorOnly: false },
    ]);
    const asked = vi.mocked(forge.getPullRequest);
    asked.mockClear();
    await resolveHeldCloses(makeTarget('o', 'r'), forge, 1);
    expect(asked.mock.calls.map((c) => c[2])).toEqual([9]);
  });

  it('done nodes are asked first, and recently-asked nodes do not eat the budget (#308)', async () => {
    forgePr = pr({ state: 'open', closed_at: null });
    vi.mocked(nodeDb.findHeldCloseCandidates).mockResolvedValue([
      { nodeId: 'idle1', externalId: 'o/r#1', prNumber: 1, mirrorSyncedAt: '2026-01-01T00:00:00Z', done: false, mirrorOnly: false },
      { nodeId: 'idle2', externalId: 'o/r#2', prNumber: 2, mirrorSyncedAt: '2026-01-02T00:00:00Z', done: false, mirrorOnly: false },
      { nodeId: 'stuck', externalId: 'o/r#5', prNumber: 9, mirrorSyncedAt: '2026-09-01T00:00:00Z', done: true, mirrorOnly: false },
    ]);
    const t0 = Date.parse('2026-10-10T00:00:00Z');
    await resolveHeldCloses(makeTarget('o', 'r'), forge, 1, t0);
    expect(vi.mocked(forge.getPullRequest).mock.calls.map((c) => c[2])).toEqual([9]);
    await resolveHeldCloses(makeTarget('o', 'r'), forge, 1, t0 + 5 * 60_000);
    await resolveHeldCloses(makeTarget('o', 'r'), forge, 1, t0 + 10 * 60_000);
    expect(vi.mocked(forge.getPullRequest).mock.calls.map((c) => c[2])).toEqual([9, 1, 2]);
  });

  it('a forge error on one node is logged and the pass goes on', async () => {
    (forge.getPullRequest as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('boom'));
    expect(await resolveHeldCloses(makeTarget('o', 'r'), forge)).toEqual({ checked: 1, closed: 0, rolledBack: 0, mirrorsCleared: 0 });
  });
});

describe('healPrematureCloses (#295/#309) — an issue closed while its PR is still open', () => {
  const link: ExternalLink = { provider: 'github', externalId: 'o/r#5', url: 'u', syncEnabled: true, lastSyncedAt: null, state: 'closed' } as ExternalLink;
  const other: ExternalLink = { provider: 'github', externalId: 'o/r#6', url: 'u', syncEnabled: true, lastSyncedAt: null, state: 'open' } as ExternalLink;
  let forgePr: { number: number; title: string; body: string; state: string };
  let closeEvent: { actor: string | null; commitId: string | null; createdAt: string | null; stateReason: 'completed' | 'not_planned' | null } | null;
  const forge = {
    ...fakeForge,
    getPullRequest: vi.fn(async () => forgePr),
    getLatestCloseEvent: vi.fn(async () => closeEvent),
  } as unknown as ForgeClient;

  beforeEach(() => {
    _resetHeldCloseChecksForTests();
    vi.mocked(nodeDb.findPrematureCloseCandidates).mockReset();
    vi.mocked(nodeDb.findPrematureCloseCandidates).mockResolvedValue([{ nodeId: 'n1', externalId: 'o/r#5', prNumber: 9 }]);
    vi.mocked(nodeDb.getNode).mockReset();
    vi.mocked(nodeDb.getNode).mockResolvedValue({ id: 'n1', mapId: 'm1', status: 'done', percentComplete: 100, externalLinks: [link, other] } as never);
    vi.mocked(nodeDb.updateNode).mockReset();
    vi.mocked(nodeDb.setExternalLinkState).mockReset();
    vi.mocked(nodeDb.patchExternalLink).mockReset();
    vi.mocked(reopenGitHubIssue).mockClear();
    (forge.getPullRequest as ReturnType<typeof vi.fn>).mockClear();
    (forge.getLatestCloseEvent as ReturnType<typeof vi.fn>).mockClear();
    vi.mocked(getGitHubIssue).mockReset();
    vi.mocked(getGitHubIssue).mockResolvedValue({ number: 5, state: 'closed', state_reason: 'completed' } as never);
    forgePr = { number: 9, title: 't', body: 'Closes #5', state: 'open' };
    closeEvent = { actor: 'bot', commitId: null, createdAt: '2026-10-10T00:00:00Z', stateReason: 'completed' };
  });

  it('PR open, issue closed by an API call: reopened, the link records the PR, the node is left alone', async () => {
    expect(await healPrematureCloses(makeTarget('o', 'r'), forge)).toEqual({ checked: 1, reopened: 1 });
    expect(reopenGitHubIssue).toHaveBeenCalledWith({ externalId: 'o/r#5' }, forge);
    expect(nodeDb.patchExternalLink).toHaveBeenCalledWith('n1', 'o/r#5', { state: 'open', closeCheckedForPr: 9 });
    expect(nodeDb.updateNode).not.toHaveBeenCalled(); // no revision bump
  });

  it('a commit closed it (the work landed): left closed, verdict settled for this PR', async () => {
    closeEvent = { ...closeEvent!, commitId: 'abc123' };
    expect(await healPrematureCloses(makeTarget('o', 'r'), forge)).toEqual({ checked: 1, reopened: 0 });
    expect(reopenGitHubIssue).not.toHaveBeenCalled();
    expect(nodeDb.patchExternalLink).toHaveBeenCalledWith('n1', 'o/r#5', { closeCheckedForPr: 9 });
  });

  it('another PR already landed the work (no close reason to tell, e.g. Gitea): left closed', async () => {
    vi.mocked(probeIssueLanded).mockResolvedValueOnce({ closingPrs: [], defaultBranch: 'main', inFlight: true, landed: { number: 7 } } as never);
    expect(await healPrematureCloses(makeTarget('o', 'r'), forge)).toEqual({ checked: 1, reopened: 0 });
    expect(reopenGitHubIssue).not.toHaveBeenCalled();
    expect(nodeDb.patchExternalLink).toHaveBeenCalledWith('n1', 'o/r#5', { closeCheckedForPr: 9 });
  });

  it('closed as not planned: left closed, no timeline read', async () => {
    vi.mocked(getGitHubIssue).mockResolvedValue({ number: 5, state: 'closed', state_reason: 'not_planned' } as never);
    await healPrematureCloses(makeTarget('o', 'r'), forge);
    expect(reopenGitHubIssue).not.toHaveBeenCalled();
    expect(forge.getLatestCloseEvent).not.toHaveBeenCalled();
  });

  it('the PR is no longer open, or no longer references the issue: left alone', async () => {
    forgePr = { ...forgePr, state: 'closed' };
    await healPrematureCloses(makeTarget('o', 'r'), forge);
    _resetHeldCloseChecksForTests();
    forgePr = { number: 9, title: 't', body: 'unrelated', state: 'open' };
    await healPrematureCloses(makeTarget('o', 'r'), forge);
    expect(getGitHubIssue).not.toHaveBeenCalled();
    expect(reopenGitHubIssue).not.toHaveBeenCalled();
  });

  it('the issue is already open again: only the mirror is corrected', async () => {
    vi.mocked(getGitHubIssue).mockResolvedValue({ number: 5, state: 'open' } as never);
    expect(await healPrematureCloses(makeTarget('o', 'r'), forge)).toEqual({ checked: 1, reopened: 0 });
    expect(nodeDb.setExternalLinkState).toHaveBeenCalledWith('n1', 'o/r#5', 'open');
    expect(reopenGitHubIssue).not.toHaveBeenCalled();
  });

  it('a node is asked about once per recheck window; a forge error does not stop the pass', async () => {
    const t0 = Date.parse('2026-10-10T00:00:00Z');
    (forge.getPullRequest as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('boom'));
    expect(await healPrematureCloses(makeTarget('o', 'r'), forge, 10, t0)).toEqual({ checked: 1, reopened: 0 });
    expect(await healPrematureCloses(makeTarget('o', 'r'), forge, 10, t0 + 5 * 60_000)).toEqual({ checked: 0, reopened: 0 });
    expect(await healPrematureCloses(makeTarget('o', 'r'), forge, 10, t0 + 31 * 60_000)).toEqual({ checked: 1, reopened: 1 });
  });
});
