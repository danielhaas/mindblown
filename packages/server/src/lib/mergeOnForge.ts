import { ForgeApiError, type ForgeClient, type MergePullRequestInput } from '@mindblown/integrations';

/**
 * Merge a PR, pinned to `input.headSha`. A 4xx is the forge's refusal and is
 * thrown as it is. Anything else (a timeout, an answer nobody can read, a 5xx)
 * does not say whether the merge happened: the PR is read once, and one merged
 * at that head counts as merged.
 */
export async function mergeOnForge(forge: ForgeClient, owner: string, repo: string, prNumber: number, input: MergePullRequestInput): Promise<void> {
  try {
    await forge.mergePullRequest(owner, repo, prNumber, input);
  } catch (err) {
    if (err instanceof ForgeApiError && err.status < 500) throw err;
    const pr = await forge.getPullRequest(owner, repo, prNumber).catch(() => null);
    const merged = !!pr && (pr.merged || !!pr.merged_at) && pr.head?.sha.toLowerCase() === input.headSha.toLowerCase();
    if (!merged) throw err;
    console.warn(`[merge] ${owner}/${repo}#${prNumber} is merged, though the merge call failed:`, err instanceof Error ? err.message : err);
  }
}
