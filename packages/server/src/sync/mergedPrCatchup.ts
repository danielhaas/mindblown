/**
 * The Gitea merge catch-up: a PR merged on a Gitea repo runs the post-merge
 * flow (sync/prMerged.ts applyMergedPr — done transition with the merge
 * facts, the showcase draft import, the showcase freshness sweep) even when
 * no webhook delivery reached MindBlown.
 *
 * The forge binding sets up a repo hook to `/api/webhooks/github`
 * (lib/forgeWebhook.ts), but a Gitea that may not call this host (its
 * ALLOWED_HOST_LIST, a private address), a hook never set up or a missed
 * delivery leave a merge on the forge unheard: the fleet merges there, and
 * only a merge through MindBlown or the webhook ran applyMergedPr. GitHub
 * maps get their merges from the App's webhook and are not polled here.
 *
 * Each catch-up tick lists the repo's recently updated closed PRs, keeps
 * those merged into the default branch within MERGE_LOOKBACK_MS, and runs
 * applyMergedPr for each one not yet in `forge_merged_prs`. The webhook and
 * a merge through MindBlown record their PRs there too (`recordMergedPr`),
 * so a PR is not run twice by the poll. A run that throws is released
 * and retried next tick.
 */
import { and, eq } from 'drizzle-orm';
import type { ForgeClient } from '@mindblown/integrations';
import { db } from '../db/connection.js';
import { forgeMergedPrs } from '../db/schema.js';
import { applyMergedPr } from './prMerged.js';

/** How far back a merge is caught up: a server down longer than this misses it. */
export const MERGE_LOOKBACK_MS = 3 * 24 * 60 * 60 * 1000;
/** Closed PRs read per tick (newest updated first). */
const PAGE = 50;

const repoKey = (repoFullName: string) => repoFullName.toLowerCase();

/**
 * Note that the post-merge flow ran for this PR. True when this call
 * recorded it, false when it was already recorded.
 */
export async function recordMergedPr(repoFullName: string, prNumber: number, source: 'webhook' | 'merge_pr' | 'catchup'): Promise<boolean> {
  const rows = await db
    .insert(forgeMergedPrs)
    .values({ repo: repoKey(repoFullName), prNumber, source })
    .onConflictDoNothing()
    .returning({ prNumber: forgeMergedPrs.prNumber });
  return rows.length > 0;
}

async function forgetMergedPr(repoFullName: string, prNumber: number): Promise<void> {
  await db.delete(forgeMergedPrs).where(and(eq(forgeMergedPrs.repo, repoKey(repoFullName)), eq(forgeMergedPrs.prNumber, prNumber)));
}

interface RawClosedPr {
  number: number;
  title: string | null;
  body: string | null;
  merged?: boolean;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
  html_url?: string | null;
  base?: { ref?: string } | null;
}

export interface MergedPrCatchupResult {
  /** PRs applyMergedPr ran for this tick. */
  applied: number;
  /** Their numbers, oldest merge first. */
  prNumbers: number[];
}

/**
 * Run the post-merge flow for every merge on this Gitea repo nothing has
 * handled yet. A GitHub client does nothing. Throws when the forge cannot
 * be read; a failing PR is logged, released and retried next tick.
 */
export async function catchUpMergedPrs(
  owner: string,
  repo: string,
  forge: ForgeClient,
  now: Date = new Date(),
): Promise<MergedPrCatchupResult> {
  const result: MergedPrCatchupResult = { applied: 0, prNumbers: [] };
  if (forge.endpoint.kind !== 'gitea') return result;
  const repoFullName = `${owner}/${repo}`;
  const { defaultBranch } = await forge.getRepoMergeSettings(owner, repo);
  const list =
    (await forge.requestJson<RawClosedPr[] | null>(
      forge.pullRequestsListPath(owner, repo, { state: 'closed', perPage: PAGE, sort: 'updated', direction: 'desc' }),
    )) ?? [];
  const cutoff = now.getTime() - MERGE_LOOKBACK_MS;
  const merged = list
    .filter((pr) => pr.merged === true && pr.merged_at && Date.parse(pr.merged_at) >= cutoff)
    // A release-branch merge is merged, not shipped — the webhook's gate.
    .filter((pr) => pr.base?.ref === defaultBranch)
    .sort((a, b) => Date.parse(a.merged_at!) - Date.parse(b.merged_at!));

  for (const pr of merged) {
    if (!(await recordMergedPr(repoFullName, pr.number, 'catchup'))) continue;
    try {
      await applyMergedPr(
        repoFullName,
        { number: pr.number, title: pr.title ?? '', body: pr.body, merge_commit_sha: pr.merge_commit_sha ?? null, html_url: pr.html_url ?? null },
        { actorUserId: null, resolveForge: async () => ({ owner, repo, token: forge.token, forge }) },
      );
      result.applied++;
      result.prNumbers.push(pr.number);
      console.log(`[merge-catchup] ${repoFullName} PR #${pr.number}: merged on the forge without a delivery — post-merge flow run`);
    } catch (err) {
      await forgetMergedPr(repoFullName, pr.number).catch(() => {});
      console.warn(`[merge-catchup] ${repoFullName} PR #${pr.number}: post-merge flow failed, retried next tick:`, err instanceof Error ? err.message : err);
    }
  }
  return result;
}

