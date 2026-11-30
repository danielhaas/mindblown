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
 *              probe's tick is not live when the forge cannot answer.
 *   unknown    the probe failed or has not been read yet, or the running
 *              checkout cannot be read: nothing counts as deployed
 *   none       no deploy signal at all: the person clicking vouches
 */
import { eq } from 'drizzle-orm';
import { isProbeUrl } from '@mindblown/core';
import type { DeployedResult } from '@mindblown/core';
import { db } from '../db/connection.js';
import { maps } from '../db/schema.js';
import { getGitHubContextForMap, type ForgeMapContext } from '../lib/githubContext.js';
import { latestProbeResult, type ProbeResult } from './deployProbe.js';
import type { DeployDrift } from './deployDrift.js';
import { markDeployed, type DeployedOptions } from './reporterCheck.js';
import { parseGitHubRemote, runningGit, type Git } from './selfDeploy.js';

export type LandedCheck =
  | { kind: 'deployed-commit'; source: 'running' | 'probe'; sha: string; contains: (sha: string) => Promise<boolean> }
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
}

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
};

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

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
 * already saw (committed before its tick) and only when the list is whole.
 */
export async function probeContains(ctx: ForgeMapContext, drift: DeployDrift, sha: string): Promise<boolean> {
  const base = `/repos/${ctx.owner}/${ctx.repo}`;
  try {
    const res = await ctx.forge.requestJson<CompareAnswer>(`${base}/compare/${encodeURIComponent(drift.sha)}...${encodeURIComponent(sha)}`);
    const ahead = typeof res.total_commits === 'number' ? res.total_commits : Array.isArray(res.commits) ? res.commits.length : null;
    if (ahead !== null) return ahead === 0;
  } catch {
    // fall through to the probe's list
  }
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

/** The landed check for a map's Mark deployed. `map` skips the read when the caller has it. */
export async function landedCheckFor(mapId: string, map?: MapDeploy | null, deps: LandedDeps = realDeps): Promise<LandedCheck> {
  const m = map === undefined ? await deps.map(mapId) : map;
  if (!m) return { kind: 'none' };
  const repo = m.githubRepoOwner && m.githubRepoName ? `${m.githubRepoOwner}/${m.githubRepoName}`.toLowerCase() : null;

  const git = deps.running();
  if (git && repo) {
    let head: string;
    let origin: string;
    try {
      [head, origin] = await Promise.all([git.head(), git.origin()]);
    } catch (e) {
      return { kind: 'unknown', error: `the running checkout cannot be read: ${errText(e)}` };
    }
    const own = parseGitHubRemote(origin);
    if (own && `${own.owner}/${own.repo}`.toLowerCase() === repo) {
      return { kind: 'deployed-commit', source: 'running', sha: head, contains: (sha) => git.contains(sha, head) };
    }
  }

  const probe = deps.probe(mapId);
  if (probe?.error) return { kind: 'unknown', error: `the deploy probe failed: ${probe.error}` };
  if (probe?.drift) {
    const drift = probe.drift;
    const ctx = await deps.context(mapId);
    if (!ctx) return { kind: 'unknown', error: "the map's repo is not reachable — no forge binding" };
    return { kind: 'deployed-commit', source: 'probe', sha: drift.sha, contains: (sha) => probeContains(ctx, drift, sha) };
  }
  if (isProbeUrl(m.deployProbe)) return { kind: 'unknown', error: 'the deploy probe has not been read yet' };
  return { kind: 'none' };
}

/** The options markDeployed takes for a check; unknown has none (it must not run). */
export function deployedOptions(check: Exclude<LandedCheck, { kind: 'unknown' }>): DeployedOptions {
  return check.kind === 'deployed-commit' ? { contains: check.contains } : {};
}

export type LandedDeploy = { result: DeployedResult; check: Exclude<LandedCheck, { kind: 'unknown' }> } | { unknown: string };

/**
 * Mark deployed, as every entry point does it: ask only about merges the
 * landed check finds live; refuse while what is live is unknown.
 */
export async function markDeployedLanded(
  mapId: string,
  now: Date = new Date(),
  check: (mapId: string) => Promise<LandedCheck> = (id) => landedCheckFor(id),
  mark: typeof markDeployed = markDeployed,
): Promise<LandedDeploy> {
  const c = await check(mapId);
  if (c.kind === 'unknown') return { unknown: `Not marked deployed: what is live on this map is not known (${c.error}).` };
  return { result: await mark(mapId, now, deployedOptions(c)), check: c };
}
