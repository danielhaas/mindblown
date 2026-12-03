/**
 * The Gitea merge catch-up on PGlite: a showcase-draft ticket's PR merged
 * on a Gitea fixture repo with no webhook delivery → the catch-up runs the
 * real applyMergedPr: the ticket done with the merge facts, the draft
 * imported as the map's draft showcase, the freshness sweep started.
 * Unmerged, release-branch and too-old PRs are left alone; a second tick,
 * a PR the webhook already handled and a GitHub repo run nothing.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { and, eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
const files = vi.hoisted(() => ({ text: '' }));
vi.mock('../../services/repoDocs.js', () => ({
  readerOnlyBriefRule: async () => [],
  forgetRepoTree: () => {},
  readRepoDoc: async (_mapId: string, path: string) => ({ path, sha: 'b1', size: files.text.length, text: files.text, utf8: true, webUrl: null }),
}));
const freshness = vi.hoisted(() => ({ check: vi.fn(async () => {}) }));
vi.mock('../../services/showcaseFreshness.js', () => ({ checkShowcaseFreshnessForMerge: freshness.check }));

import type { ForgeClient } from '@mindblown/integrations';
import { SHOWCASE_DRAFT_TAG } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { changeEvents, forgeMergedPrs, maps, nodes, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import * as showcaseDb from '../../db/showcase.js';
import { catchUpMergedPrs, MERGE_LOOKBACK_MS, recordMergedPr } from '../mergedPrCatchup.js';

const NAVY = readFileSync(new URL('../../../../core/src/__tests__/fixtures/navy-showcase-draft.md', import.meta.url), 'utf8');
const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const NOW = new Date('2026-12-03T09:00:00Z');

async function seed() {
  const [owner] = await db.insert(users).values({ email: 'o@test.invalid', name: 'Owner' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: 'W', slug: `w-${Math.random()}`, ownerId: owner.id }).returning();
  const [map] = await db
    .insert(maps)
    .values({ workspaceId: ws.id, name: 'Fixture', createdBy: owner.id, githubRepoOwner: 'acme', githubRepoName: 'tour-fixture' })
    .returning();
  const [ticket] = await db
    .insert(nodes)
    .values({ mapId: map.id, text: 'Showcase draft', createdBy: owner.id, tags: [SHOWCASE_DRAFT_TAG], status: 'in_progress', percentComplete: 80 })
    .returning();
  return { map, ticket };
}

type Pr = { number: number; title: string; body: string; merged: boolean; merged_at: string | null; merge_commit_sha: string | null; html_url: string; base: { ref: string } };
const pr = (number: number, body: string, over: Partial<Pr> = {}): Pr => ({
  number,
  title: `PR ${number}`,
  body,
  merged: true,
  merged_at: '2026-12-03T08:25:00Z',
  merge_commit_sha: SHA,
  html_url: `https://git.example.invalid/acme/tour-fixture/pulls/${number}`,
  base: { ref: 'main' },
  ...over,
});

function fakeForge(prs: Pr[], kind: 'gitea' | 'github' = 'gitea') {
  const paths: string[] = [];
  const forge = {
    endpoint: { kind },
    token: 't',
    getRepoMergeSettings: async () => ({ defaultBranch: 'main', defaultMethod: 'merge' }),
    pullRequestsListPath: (owner: string, repo: string, q: { state: string }) => `/repos/${owner}/${repo}/pulls?state=${q.state}`,
    requestJson: async (path: string) => {
      paths.push(path);
      return prs;
    },
  } as unknown as ForgeClient;
  return { forge, paths };
}

describe('Gitea merge catch-up (PGlite)', () => {
  beforeEach(async () => {
    await truncateAll(db);
    files.text = NAVY;
    freshness.check.mockClear();
  });

  it('a draft PR merged on Gitea without a delivery: ticket done with the merge, draft imported', async () => {
    const { map, ticket } = await seed();
    const old = new Date(NOW.getTime() - MERGE_LOOKBACK_MS - 60_000).toISOString();
    const { forge, paths } = fakeForge([
      pr(12, `Draft the tour.\n\nMindBlown node: ${ticket.id}`),
      pr(13, `MindBlown node: ${ticket.id}`, { merged: false, merged_at: null, merge_commit_sha: null }),
      pr(14, `MindBlown node: ${ticket.id}`, { base: { ref: 'release/v1' } }),
      pr(15, `MindBlown node: ${ticket.id}`, { merged_at: old }),
    ]);

    const r = await catchUpMergedPrs('acme', 'tour-fixture', forge, NOW);
    expect(r).toEqual({ applied: 1, prNumbers: [12] });
    expect(paths).toEqual(['/repos/acme/tour-fixture/pulls?state=closed']);

    const after = (await db.select().from(nodes).where(eq(nodes.id, ticket.id)))[0];
    expect(after).toMatchObject({ status: 'done', percentComplete: 100 });
    const merged = await db.select().from(changeEvents).where(and(eq(changeEvents.nodeId, ticket.id), eq(changeEvents.eventType, 'node.pr_merged')));
    expect(merged).toHaveLength(1);
    expect(merged[0].newValue).toMatchObject({ prNumber: 12, repo: 'acme/tour-fixture', mergeCommitSha: SHA });

    await vi.waitFor(async () => {
      expect((await showcaseDb.getShowcase(map.id))?.sourceCommit).toBe(SHA);
    });
    expect((await showcaseDb.getShowcase(map.id))?.status).toBe('draft');
    await vi.waitFor(() => expect(freshness.check).toHaveBeenCalledTimes(1));

    expect(await db.select().from(forgeMergedPrs)).toEqual([expect.objectContaining({ repo: 'acme/tour-fixture', prNumber: 12, source: 'catchup' })]);

    // The next tick runs nothing again.
    expect(await catchUpMergedPrs('acme', 'tour-fixture', forge, NOW)).toEqual({ applied: 0, prNumbers: [] });
  });

  it('a PR the webhook already handled is left to it', async () => {
    const { ticket } = await seed();
    expect(await recordMergedPr('Acme/Tour-Fixture', 12, 'webhook')).toBe(true);
    const { forge } = fakeForge([pr(12, `MindBlown node: ${ticket.id}`)]);
    expect(await catchUpMergedPrs('acme', 'tour-fixture', forge, NOW)).toEqual({ applied: 0, prNumbers: [] });
    expect((await db.select().from(nodes).where(eq(nodes.id, ticket.id)))[0].status).toBe('in_progress');
  });

  it('a GitHub repo is not polled', async () => {
    const { ticket } = await seed();
    const { forge, paths } = fakeForge([pr(12, `MindBlown node: ${ticket.id}`)], 'github');
    expect(await catchUpMergedPrs('acme', 'tour-fixture', forge, NOW)).toEqual({ applied: 0, prNumbers: [] });
    expect(paths).toEqual([]);
  });
});
