/**
 * Is a merge live? One answer for every "Mark deployed" (#731): the setup
 * suggestion, the Slack button, POST /api/maps/:id/deployed (the Fleet tab
 * and MCP mark_deployed). Mark deployed posts on public issues — it must
 * never ask a reporter to check work that is not running.
 *
 *   own repo   the map is bound to the repo this server runs from: is the
 *              merge an ancestor of the running commit (local git)
 *   probe      the map's deploy probe read a deployed commit: is the merge
 *              an ancestor of it (forge compare). A merge newer than the
 *              probe's tick is not live when the forge cannot answer. At
 *              click time the probe is read fresh (a deploy minutes ago
 *              counts); when that read fails, the last tick's commit.
 *   unknown    the probe failed or has not been read yet, or the running
 *              checkout of this map's repo cannot be read: nothing counts
 *              as deployed. No checkout at all ("not a git repository", no
 *              git binary) is no signal: the probe, else none, decides.
 *   none       no deploy signal at all: the person clicking vouches
 */
import { eq } from 'drizzle-orm';
import { isProbeUrl } from '@mindblown/core';
import type { DeployedResult } from '@mindblown/core';
import { db } from '../db/connection.js';
import { maps } from '../db/schema.js';
import { getGitHubContextForMap, type ForgeMapContext } from '../lib/githubContext.js';
import { latestProbeResult, readProbe, type ProbeResult } from './deployProbe.js';
import type { DeployDrift } from './deployDrift.js';
import { markDeployed, type ContainsOpts, type DeployedOptions } from './reporterCheck.js';
import { parseGitHubRemote, runningGit, type Git } from './selfDeploy.js';

export type LandedCheck =
  | { kind: 'deployed-commit'; source: 'running' | 'probe'; sha: string; contains: (sha: string, opts?: ContainsOpts) => Promise<boolean> }
  | { kind: 'unknown'; error: string }
  | { kind: 'none' };

/** What a map says about its deploy. */
export interface MapDeploy {
  githubRepoOwner: string | null;
  githubRepoName: string | null;
  deployProbe: string | null;
}

export interface LandedDeps {
  map: (mapId: string) => Promise<MapDeploy | null>;
  running: () => Git | null;
  probe: (mapId: string) => ProbeResult | undefined;
  context: (mapId: string) => Promise<ForgeMapContext | null>;
  /** One fresh read of the probe URL (click time): the deployed commit; throws when it cannot be read. */
  readProbe: (url: string) => Promise<string>;
}

/** A click waits at most this long for the fresh probe read, then uses the last tick. */
export const FRESH_PROBE_TIMEOUT_MS = 3_000;

const realDeps: LandedDeps = {
  map: async (mapId) => {
    const [row] = await db
      .select({ githubRepoOwner: maps.githubRepoOwner, githubRepoName: maps.githubRepoName, deployProbe: maps.deployProbe })
      .from(maps)
      .where(eq(maps.id, mapId));
    return row ?? null;
  },
  running: () => runningGit(),
  probe: (mapId) => latestProbeResult(mapId),
  context: (mapId) => getGitHubContextForMap(mapId),
  readProbe: (url) => readProbe(url, fetch, FRESH_PROBE_TIMEOUT_MS),
};

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A git error that means "no checkout here": not a git repository, or no git binary (ENOENT). */
export function isNoCheckout(e: unknown): boolean {
  if ((e as { code?: unknown } | null)?.code === 'ENOENT') return true;
  const stderr = (e as { stderr?: unknown } | null)?.stderr;
  return /not a git repository/i.test(`${errText(e)}\n${typeof stderr === 'string' ? stderr : ''}`);
}

/** GitHub lists at most this many commits in a compare: a longer drift list may be cut. */
export const COMPARE_COMMIT_CAP = 250;

interface CompareAnswer {
  total_commits?: number | null;
  commits?: unknown[] | null;
}

/**
 * Is `sha` inside the probe's deployed commit? The forge's compare
 * deployed...sha: no commit in `sha` that the deployed one lacks = landed.
 * When the forge cannot answer: the probe's own list, only for a merge it
 * already saw (committed before its tick) and only when the list is whole —
 * and only when that tick read the same deployed commit (`deployed`, a
 * fresh read at click time, may be newer): otherwise not landed.
 * `offBranch`: a commit that may never have been on the branch (a PR head):
 * the list says nothing about it, so only the compare can answer.
 */
export async function probeContains(ctx: ForgeMapContext, drift: DeployDrift | null, sha: string, deployed: string = drift?.sha ?? '', opts: ContainsOpts = {}): Promise<boolean> {
  const base = `/repos/${ctx.owner}/${ctx.repo}`;
  try {
    const res = await ctx.forge.requestJson<CompareAnswer>(`${base}/compare/${encodeURIComponent(deployed)}...${encodeURIComponent(sha)}`);
    const ahead = typeof res.total_commits === 'number' ? res.total_commits : Array.isArray(res.commits) ? res.commits.length : null;
    if (ahead !== null) return ahead === 0;
  } catch {
    // fall through to the probe's list
  }
  if (opts.offBranch) return false;
  if (!drift || drift.sha.toLowerCase() !== deployed.toLowerCase()) return false;
  if (drift.undeployed.length >= COMPARE_COMMIT_CAP) return false;
  if (drift.undeployed.some((c) => c.sha.toLowerCase() === sha.toLowerCase())) return false;
  try {
    const c = await ctx.forge.requestJson<{ commit?: { committer?: { date?: string } | null } | null }>(`${base}/commits/${encodeURIComponent(sha)}`);
    const at = Date.parse(c.commit?.committer?.date ?? '');
    return Number.isFinite(at) && at <= Date.parse(drift.checkedAt);
  } catch {
    return false;
  }
}

/**
 * The landed check for a map's Mark deployed. `map` skips the read when the
 * caller has it. `fresh`: a click — read the probe URL now rather than
 * trust the last tick (the sweeps leave it off: no HTTP call per tick).
 */
export async function landedCheckFor(
  mapId: string,
  map?: MapDeploy | null,
  deps: LandedDeps = realDeps,
  opts: { fresh?: boolean } = {},
): Promise<LandedCheck> {
  const m = map === undefined ? await deps.map(mapId) : map;
  if (!m) return { kind: 'none' };
  const repo = m.githubRepoOwner && m.githubRepoName ? `${m.githubRepoOwner}/${m.githubRepoName}`.toLowerCase() : null;

  const git = deps.running();
  if (git && repo) {
    // No checkout here (a git-less install) is no signal: the probe or none decides.
    // Any other read error is unknown — a transient git failure must not ask every reporter.
    let read: [string, string] | null = null;
    try {
      read = await Promise.all([git.head(), git.origin()]);
    } catch (e) {
      if (!isNoCheckout(e)) return { kind: 'unknown', error: `the running checkout cannot be read: ${errText(e)}` };
      console.warn(`[landed-check] no git checkout to read: ${errText(e)}`);
    }
    if (read) {
      const [head, origin] = read;
      const own = parseGitHubRemote(origin);
      if (own && `${own.owner}/${own.repo}`.toLowerCase() === repo) {
        return { kind: 'deployed-commit', source: 'running', sha: head, contains: (sha) => git.contains(sha, head) };
      }
    }
  }

  const probe = deps.probe(mapId);
  if (opts.fresh && isProbeUrl(m.deployProbe)) {
    // A click right after a deploy: what runs now, not what ran at the last tick.
    const now = await deps.readProbe(m.deployProbe).catch((e) => {
      console.warn(`[landed-check] fresh probe read for ${mapId} failed, using the last tick: ${errText(e)}`);
      return null;
    });
    if (now) {
      const ctx = await deps.context(mapId);
      if (!ctx) return { kind: 'unknown', error: "the map's repo is not reachable — no forge binding" };
      const snapshot = probe?.drift ?? null;
      return { kind: 'deployed-commit', source: 'probe', sha: now, contains: (sha, o) => probeContains(ctx, snapshot, sha, now, o) };
    }
  }
  if (probe?.error) return { kind: 'unknown', error: `the deploy probe failed: ${probe.error}` };
  if (probe?.drift) {
    const drift = probe.drift;
    const ctx = await deps.context(mapId);
    if (!ctx) return { kind: 'unknown', error: "the map's repo is not reachable — no forge binding" };
    return { kind: 'deployed-commit', source: 'probe', sha: drift.sha, contains: (sha, o) => probeContains(ctx, drift, sha, drift.sha, o) };
  }
  if (isProbeUrl(m.deployProbe)) return { kind: 'unknown', error: 'the deploy probe has not been read yet' };
  return { kind: 'none' };
}

/** The options markDeployed takes for a check; unknown has none (it must not run). */
export function deployedOptions(check: Exclude<LandedCheck, { kind: 'unknown' }>): DeployedOptions {
  return check.kind === 'deployed-commit' ? { contains: check.contains } : {};
}

export type LandedDeploy =
  | { result: DeployedResult; check: Exclude<LandedCheck, { kind: 'unknown' }> }
  | { unknown: string }
  | { failed: string };

/**
 * Mark deployed, as every entry point does it: ask only about merges the
 * landed check finds live; refuse while what is live is unknown. Never
 * throws: a failed write (the database) is `failed`, not a 500.
 */
export async function markDeployedLanded(
  mapId: string,
  now: Date = new Date(),
  check: (mapId: string) => Promise<LandedCheck> = (id) => landedCheckFor(id, undefined, realDeps, { fresh: true }),
  mark: typeof markDeployed = markDeployed,
): Promise<LandedDeploy> {
  // A check that throws (the map or the forge binding unreadable) is "not known" — a refusal, not a 500.
  const c = await check(mapId).catch((e): LandedCheck => ({ kind: 'unknown', error: errText(e) }));
  if (c.kind === 'unknown') return { unknown: `Not marked deployed: what is live on this map is not known (${c.error}).` };
  try {
    return { result: await mark(mapId, now, deployedOptions(c)), check: c };
  } catch (e) {
    console.warn(`[landed-check] mark deployed on ${mapId} failed: ${errText(e)}`);
    return { failed: `Mark deployed failed: ${errText(e)} — try again (no reporter is asked twice).` };
  }
}
