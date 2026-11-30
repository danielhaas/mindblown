/**
 * The one landed check every Mark deployed goes through (#731): own repo →
 * ancestry against the running commit; probe → ancestry against the probe's
 * deployed sha, a merge after the probe's tick not live when the forge
 * cannot answer; probe error → unknown (no action); no probe → none.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../db/connection.js', () => ({ db: {} }));
vi.mock('../../lib/githubContext.js', () => ({ getGitHubContextForMap: vi.fn() }));
vi.mock('../reporterCheck.js', () => ({ markDeployed: vi.fn() }));

import { COMPARE_COMMIT_CAP, landedCheckFor, markDeployedLanded, probeContains, type LandedDeps } from '../landedCheck.js';
import type { ForgeMapContext } from '../../lib/githubContext.js';
import type { DeployDrift } from '../deployDrift.js';
import type { Git } from '../selfDeploy.js';

const PROBE_TICK = '2026-11-30T10:00:00Z';
const shop = { githubRepoOwner: 'org', githubRepoName: 'shop', deployProbe: 'https://shop.example/version' };
const drift = (over: Partial<DeployDrift> = {}): DeployDrift => ({ sha: 'deployed', repo: 'org/shop', undeployed: [], checkedAt: PROBE_TICK, ...over });

/** A forge whose compare and commit reads answer from tables; a missing entry throws. */
function forge(compare: Record<string, unknown>, commits: Record<string, string> = {}): ForgeMapContext {
  const requestJson = vi.fn(async (path: string) => {
    const cmp = /\/compare\/([^.]+)\.\.\.(.+)$/.exec(path);
    if (cmp) {
      const a = compare[cmp[2]];
      if (a === undefined) throw new Error('404');
      return a;
    }
    const c = /\/commits\/(.+)$/.exec(path);
    if (c && commits[c[1]]) return { commit: { committer: { date: commits[c[1]] } } };
    throw new Error('404');
  });
  return { owner: 'org', repo: 'shop', token: 't', forge: { requestJson } as unknown as ForgeMapContext['forge'] };
}

function deps(over: Partial<LandedDeps> = {}): LandedDeps {
  return {
    map: async () => shop,
    running: () => null,
    probe: () => undefined,
    context: async () => forge({}),
    readProbe: async () => {
      throw new Error('not read in this test');
    },
    ...over,
  };
}

const git = (origin: string, ancestors: string[]): Git => ({
  head: async () => 'running',
  origin: async () => origin,
  contains: async (sha, head) => head === 'running' && ancestors.includes(sha),
});

describe('landedCheckFor', () => {
  it('own repo: ancestry against the running commit, whatever the probe says', async () => {
    const c = await landedCheckFor('m1', undefined, deps({
      running: () => git('git@github.com:Org/Shop.git', ['merged-live']),
      probe: () => ({ error: 'probe answered HTTP 502', checkedAt: PROBE_TICK }),
    }));
    expect(c).toMatchObject({ kind: 'deployed-commit', source: 'running', sha: 'running' });
    if (c.kind !== 'deployed-commit') throw new Error('unreachable');
    expect(await c.contains('merged-live')).toBe(true);
    expect(await c.contains('merged-later')).toBe(false);
  });

  it('a running checkout of another repo is not this map: the probe decides', async () => {
    const c = await landedCheckFor('m1', undefined, deps({ running: () => git('git@github.com:org/mindblown.git', []), probe: () => ({ drift: drift() }) }));
    expect(c).toMatchObject({ kind: 'deployed-commit', source: 'probe', sha: 'deployed' });
  });

  it('probe: a PR merged after the probe tick is not landed — the snapshot does not list it, the compare says it is ahead', async () => {
    const ctx = forge({ 'merged-before': { total_commits: 0 }, 'merged-after': { total_commits: 1 } });
    const c = await landedCheckFor('m1', undefined, deps({ probe: () => ({ drift: drift() }), context: async () => ctx }));
    if (c.kind !== 'deployed-commit') throw new Error(`expected a check, got ${c.kind}`);
    expect(await c.contains('merged-before')).toBe(true);
    expect(await c.contains('merged-after')).toBe(false);
    expect(ctx.forge.requestJson).toHaveBeenCalledWith('/repos/org/shop/compare/deployed...merged-after');
  });

  it('probe error: unknown — Mark deployed is not offered', async () => {
    expect(await landedCheckFor('m1', undefined, deps({ probe: () => ({ error: 'probe timed out after 10 s', checkedAt: PROBE_TICK }) }))).toEqual({
      kind: 'unknown',
      error: 'the deploy probe failed: probe timed out after 10 s',
    });
  });

  it('a probe set but not read yet, or no forge binding: unknown', async () => {
    expect((await landedCheckFor('m1', undefined, deps())).kind).toBe('unknown');
    expect((await landedCheckFor('m1', undefined, deps({ probe: () => ({ drift: drift() }), context: async () => null }))).kind).toBe('unknown');
  });

  it('no checkout here (not a git repository, no git binary) is no signal: the probe decides, else none', async () => {
    const notRepo = Object.assign(new Error('Command failed: git remote get-url origin'), { code: 128, stderr: 'fatal: not a git repository (or any of the parent directories): .git' });
    const noGit = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
    for (const err of [notRepo, noGit, new Error('fatal: not a git repository')]) {
      const broken: Git = { head: async () => 'running', origin: async () => { throw err; }, contains: async () => false };
      expect(await landedCheckFor('m1', undefined, deps({ running: () => broken, probe: () => ({ drift: drift() }) }))).toMatchObject({
        kind: 'deployed-commit',
        source: 'probe',
        sha: 'deployed',
      });
      expect(await landedCheckFor('m1', { ...shop, deployProbe: null }, deps({ running: () => broken }))).toEqual({ kind: 'none' });
    }
  });

  it('any other git error is unknown — with no probe it refuses rather than ask every reporter', async () => {
    const flaky = Object.assign(new Error('Command failed: git remote get-url origin'), { code: 128, stderr: "fatal: unable to read config file '.git/config': Resource temporarily unavailable" });
    const broken: Git = { head: async () => 'running', origin: async () => { throw flaky; }, contains: async () => false };
    const c = await landedCheckFor('m1', { ...shop, deployProbe: null }, deps({ running: () => broken }));
    expect(c).toMatchObject({ kind: 'unknown', error: expect.stringContaining('the running checkout cannot be read') });
    expect((await landedCheckFor('m1', undefined, deps({ running: () => broken, probe: () => ({ drift: drift() }) }))).kind).toBe('unknown');
    const mark = vi.fn();
    expect(await markDeployedLanded('m1', new Date(), async () => c, mark)).toHaveProperty('unknown');
    expect(mark).not.toHaveBeenCalled();
  });

  it('fresh (a click): the probe URL is read now and its commit used — a deploy after the last tick counts', async () => {
    const ctx = forge({ 'merged-after-tick': { total_commits: 0 } });
    const readProbe = vi.fn(async () => 'deployed-now');
    const c = await landedCheckFor('m1', undefined, deps({ probe: () => ({ drift: drift() }), context: async () => ctx, readProbe }), { fresh: true });
    expect(readProbe).toHaveBeenCalledWith('https://shop.example/version');
    expect(c).toMatchObject({ kind: 'deployed-commit', source: 'probe', sha: 'deployed-now' });
    if (c.kind !== 'deployed-commit') throw new Error('unreachable');
    expect(await c.contains('merged-after-tick')).toBe(true);
    expect(ctx.forge.requestJson).toHaveBeenCalledWith('/repos/org/shop/compare/deployed-now...merged-after-tick');
  });

  it('fresh: a read that fails uses the last tick; no fresh read without fresh', async () => {
    const readProbe = vi.fn(async (): Promise<string> => {
      throw new Error('probe timed out after 3 s');
    });
    expect(await landedCheckFor('m1', undefined, deps({ probe: () => ({ drift: drift() }), readProbe }), { fresh: true })).toMatchObject({ sha: 'deployed' });
    expect(readProbe).toHaveBeenCalledTimes(1);
    expect((await landedCheckFor('m1', undefined, deps({ probe: () => ({ error: 'HTTP 502', checkedAt: PROBE_TICK }), readProbe }), { fresh: true })).kind).toBe('unknown');
    readProbe.mockClear();
    await landedCheckFor('m1', undefined, deps({ probe: () => ({ drift: drift() }), readProbe }));
    expect(readProbe).not.toHaveBeenCalled();
  });

  it("fresh: a newer commit than the tick gets no fallback from the tick's list when the forge cannot compare", async () => {
    const ctx = forge({}, { early: '2026-11-30T09:00:00Z' });
    const c = await landedCheckFor('m1', undefined, deps({ probe: () => ({ drift: drift() }), context: async () => ctx, readProbe: async () => 'deployed-now' }), { fresh: true });
    if (c.kind !== 'deployed-commit') throw new Error('unreachable');
    expect(await c.contains('early')).toBe(false);
    expect(await probeContains(ctx, drift(), 'early')).toBe(true); // the tick's own commit: the list still answers
  });

  it('no probe: none — the person clicking vouches (markDeployed gets no contains)', async () => {
    expect(await landedCheckFor('m1', { ...shop, deployProbe: null }, deps())).toEqual({ kind: 'none' });
    expect(await landedCheckFor('m1', { ...shop, deployProbe: 'none' }, deps())).toEqual({ kind: 'none' });
    expect(await landedCheckFor('gone', undefined, deps({ map: async () => null }))).toEqual({ kind: 'none' });
  });
});

describe('probeContains when the forge cannot answer the compare', () => {
  it('a PR head (offBranch) gets no list fallback: not in the undeployed list does not mean deployed', async () => {
    const ctx = forge({}, { early: '2026-11-30T09:00:00Z' });
    expect(await probeContains(ctx, drift(), 'early')).toBe(true);
    expect(await probeContains(ctx, drift(), 'early', drift().sha, { offBranch: true })).toBe(false);
  });

  it('a merge newer than the probe tick is not landed', async () => {
    const ctx = forge({}, { late: '2026-11-30T10:05:00Z' });
    expect(await probeContains(ctx, drift(), 'late')).toBe(false);
  });

  it('a merge the probe saw (older than its tick, not in its list) is landed; one in the list is not', async () => {
    const ctx = forge({}, { early: '2026-11-30T09:00:00Z', missing: '2026-11-30T09:00:00Z' });
    expect(await probeContains(ctx, drift({ undeployed: [{ sha: 'missing', at: '', subject: '' }] }), 'early')).toBe(true);
    expect(await probeContains(ctx, drift({ undeployed: [{ sha: 'MISSING', at: '', subject: '' }] }), 'missing')).toBe(false);
  });

  it(`a drift of ${COMPARE_COMMIT_CAP}+ commits (the forge's compare cap) is unknown: not landed`, async () => {
    const ctx = forge({}, { early: '2026-11-30T09:00:00Z' });
    const big = Array.from({ length: COMPARE_COMMIT_CAP }, (_, i) => ({ sha: `c${i}`, at: '', subject: '' }));
    expect(await probeContains(ctx, drift({ undeployed: big }), 'early')).toBe(false);
  });

  it('nothing readable at all: not landed', async () => {
    expect(await probeContains(forge({}), drift(), 'whatever')).toBe(false);
  });

  it('a compare without a count falls back to its commit list', async () => {
    expect(await probeContains(forge({ a: { commits: [] }, b: { commits: [{}] } }), drift(), 'a')).toBe(true);
    expect(await probeContains(forge({ a: { commits: [] }, b: { commits: [{}] } }), drift(), 'b')).toBe(false);
  });
});

describe('markDeployedLanded', () => {
  const NOW = new Date('2026-11-30T12:00:00Z');
  const result = { asked: [], notLanded: [], failed: [] };

  it('passes the deployed-commit check to markDeployed', async () => {
    const contains = async () => true;
    const mark = vi.fn(async () => result);
    const out = await markDeployedLanded('m1', NOW, async () => ({ kind: 'deployed-commit', source: 'probe', sha: 'd', contains }), mark);
    expect(out).toMatchObject({ result, check: { kind: 'deployed-commit' } });
    expect(mark).toHaveBeenCalledWith('m1', NOW, { contains });
  });

  it('no deploy signal: markDeployed without a check', async () => {
    const mark = vi.fn(async () => result);
    await markDeployedLanded('m1', NOW, async () => ({ kind: 'none' }), mark);
    expect(mark).toHaveBeenCalledWith('m1', NOW, {});
  });

  it('unknown: refuses, markDeployed never runs', async () => {
    const mark = vi.fn(async () => result);
    expect(await markDeployedLanded('m1', NOW, async () => ({ kind: 'unknown', error: 'the deploy probe failed: HTTP 502' }), mark)).toEqual({
      unknown: 'Not marked deployed: what is live on this map is not known (the deploy probe failed: HTTP 502).',
    });
    expect(mark).not.toHaveBeenCalled();
  });

  it('a check that throws: a refusal, not an error', async () => {
    const mark = vi.fn(async () => result);
    const out = await markDeployedLanded('m1', NOW, async () => { throw new Error('connection reset'); }, mark);
    expect(out).toEqual({ unknown: 'Not marked deployed: what is live on this map is not known (connection reset).' });
    expect(mark).not.toHaveBeenCalled();
  });

  it('markDeployed that throws (the database): failed, not a throw', async () => {
    const mark = vi.fn(async () => { throw new Error('connection terminated'); });
    const out = await markDeployedLanded('m1', NOW, async () => ({ kind: 'none' }), mark);
    expect(out).toEqual({ failed: expect.stringContaining('connection terminated') });
  });
});
