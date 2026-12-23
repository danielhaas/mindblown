/**
 * Merge risk levels (#740), end to end on PGlite: real maps, nodes, users
 * and merge_reviews rows; the forge is a double behind the real GitHub
 * client. The fleet posts its review of a head, MindBlown reads the files
 * itself, sets the floor, takes the higher level, applies the ticket's
 * merge rule and the map's policy, and stores the decision; pr_summary and
 * prs_waiting show it. The map setting is a person's and an admin's.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () =>
  (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
vi.mock('../../lib/githubContext.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/githubContext.js')>()),
  getGitHubContextForMap: vi.fn(),
}));

import { createForgeClient, type ForgeFetch } from '@mindblown/integrations';
import type { LinkedPrState } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { users, workspaces, maps, nodes, mapPermissions, mergeReviews } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { getGitHubContextForMap } from '../../lib/githubContext.js';
import { getReview, recordReview } from '../mergeRisk.js';
import { authorizeMergeRiskChange } from '../mergeRiskPolicy.js';
import { prSummary, prsWaiting } from '../prMerge.js';

const SHA = '0cd8f910799de3b216d420a490c541cf575b18f6';
const WEB = { webSession: true };
const KEY = { webSession: false };

/** GitHub with PR #12 on o/r touching `files`; `changedFiles` = what the PR says it has. */
function github(
  files: Array<[string, number, number, string?]>,
  over: { headSha?: string; changedFiles?: number | null; state?: string; secondHeadSha?: string } = {},
) {
  const head = over.headSha ?? SHA;
  let detailReads = 0;
  const routes: Record<string, () => { status: number; body: unknown }> = {
    'GET /repos/o/r/pulls/12': () => ({
      status: 200,
      body: {
        number: 12, title: 'Dark mode', body: '', state: over.state ?? 'open', merged: false, draft: false,
        html_url: 'https://github.com/o/r/pull/12', user: { login: 'fleet-bot' },
        base: { ref: 'main' }, head: { ref: 'fleet/dark', sha: detailReads++ > 0 && over.secondHeadSha ? over.secondHeadSha : head }, mergeable: true,
        additions: 10, deletions: 1, changed_files: over.changedFiles === null ? undefined : (over.changedFiles ?? files.length), merge_commit_sha: null, merged_at: null, created_at: 'x', updated_at: 'x',
      },
    }),
    'GET /repos/o/r/pulls/12/files': () => ({ status: 200, body: files.map(([filename, additions, deletions, patch]) => ({ filename, additions, deletions, ...(patch ? { patch } : {}) })) }),
    [`GET /repos/o/r/commits/${head}/check-runs`]: () => ({ status: 200, body: { check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }] } }),
    [`GET /repos/o/r/commits/${head}/status`]: () => ({ status: 200, body: { statuses: [] } }),
  };
  const fetchImpl: ForgeFetch = async (url, init) => {
    const path = url.slice('https://api.github.com'.length).split('?')[0];
    const h = routes[`${init.method} ${path}`];
    const res = h ? h() : { status: 404, body: { message: 'not found' } };
    const text = JSON.stringify(res.body);
    return { status: res.status, ok: res.status < 300, headers: { get: () => null }, json: async () => JSON.parse(text), text: async () => text };
  };
  const forge = createForgeClient({ kind: 'github', token: 't' }, fetchImpl);
  vi.mocked(getGitHubContextForMap).mockResolvedValue({ owner: 'o', repo: 'r', token: 't', forge });
}

const snapshot = (): LinkedPrState => ({
  number: 12, repo: 'o/r', url: 'https://github.com/o/r/pull/12', head: 'fleet/dark', base: 'main', author: 'fleet-bot',
  draft: false, state: 'open', mergeable: true, changedFiles: ['a.ts'], reviews: [],
  checks: { state: 'success', failures: [] }, lastSyncedAt: new Date().toISOString(),
});

async function seed() {
  const [owner] = await db.insert(users).values({ email: 'dan@example.com', name: 'Dan' }).returning();
  const [editor] = await db.insert(users).values({ email: 'e@example.com', name: 'Editor' }).returning();
  const [fleetUser] = await db.insert(users).values({ email: 'fleet-x@fleets.invalid', name: 'Fleet: x', kind: 'fleet' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: 'W', slug: `w-${Math.random()}`, ownerId: owner.id }).returning();
  const [map] = await db.insert(maps).values({ workspaceId: ws.id, name: 'Navy App', createdBy: owner.id }).returning();
  await db.insert(mapPermissions).values([
    { mapId: map.id, userId: editor.id, permission: 'edit' },
    { mapId: map.id, userId: fleetUser.id, permission: 'admin' },
  ]);
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: 'root', createdBy: owner.id }).returning();
  const [leaf] = await db
    .insert(nodes)
    .values({ mapId: map.id, parentId: root.id, text: 'Dark mode', createdBy: owner.id, status: 'in_progress', linkedPr: snapshot() })
    .returning();
  return { owner, editor, fleetUser, map, leaf };
}

describe('merge risk on PGlite (#740)', () => {
  beforeEach(async () => {
    await truncateAll(db);
    vi.mocked(getGitHubContextForMap).mockReset();
  });

  it('ordinary code: the reviewer says safe, the floor says low — low wins, merges and is listed', async () => {
    const s = await seed();
    github([['src/a.ts', 5, 1], ['docs/a.md', 3, 0]]);
    const out = await recordReview(s.fleetUser.id, s.map.id, s.leaf.id, { headSha: SHA.slice(0, 7), tier: 'safe' });
    expect(out).toMatchObject({ floor: 'low', reviewer: 'safe', tier: 'low', decision: 'merge-notify', headSha: SHA, number: 12, repo: 'o/r', reviewedBy: s.fleetUser.id });
    expect(await db.select().from(mergeReviews)).toHaveLength(1);
  });

  it('a migration is high whatever the reviewer says; its reasons come first, the review after', async () => {
    const s = await seed();
    github([['packages/server/src/db/migrate.ts', 5, 1]]);
    const out = await recordReview(s.fleetUser.id, s.map.id, s.leaf.id, { headSha: SHA, tier: 'safe', reasons: ['adds an index'] });
    expect(out).toMatchObject({ tier: 'high', decision: 'wait-approval' });
    expect((out as { reasons: string[] }).reasons).toEqual(['database migration: packages/server/src/db/migrate.ts', 'review: adds an index']);
  });

  it('the reviewer raises: docs only, reviewer high → waits', async () => {
    const s = await seed();
    github([['docs/a.md', 3, 0]]);
    expect(await recordReview(s.fleetUser.id, s.map.id, s.leaf.id, { headSha: SHA, tier: 'high' })).toMatchObject({ floor: 'safe', tier: 'high', decision: 'wait-approval' });
  });

  it('docs only and a safe review merge — unless the ticket is pr-only', async () => {
    const s = await seed();
    github([['docs/a.md', 3, 0]]);
    expect(await recordReview(s.fleetUser.id, s.map.id, s.leaf.id, { headSha: SHA, tier: 'safe' })).toMatchObject({ tier: 'safe', decision: 'merge' });
    await db.update(nodes).set({ approval: { state: 'approved', merge: 'pr-only', by: s.owner.id, at: new Date().toISOString() } }).where(eq(nodes.id, s.leaf.id));
    expect(await recordReview(s.fleetUser.id, s.map.id, s.leaf.id, { headSha: SHA, tier: 'safe' })).toMatchObject({ tier: 'safe', decision: 'wait-approval' });
  });

  it('a head that moved is refused and nothing is stored; a closed PR too', async () => {
    const s = await seed();
    github([['src/a.ts', 1, 1]], { headSha: 'ffffffffffffffffffffffffffffffffffffffff' });
    expect(await recordReview(s.fleetUser.id, s.map.id, s.leaf.id, { headSha: SHA, tier: 'safe' })).toMatchObject({ status: 409, code: 'HEAD_MOVED' });
    github([['src/a.ts', 1, 1]], { state: 'closed' });
    expect(await recordReview(s.fleetUser.id, s.map.id, s.leaf.id, { headSha: SHA, tier: 'safe' })).toMatchObject({ status: 409, code: 'NOT_OPEN' });
    expect(await db.select().from(mergeReviews)).toHaveLength(0);
  });

  it('a push between reading the head and its files is refused, nothing stored', async () => {
    const s = await seed();
    github([['docs/a.md', 1, 0]], { secondHeadSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' });
    expect(await recordReview(s.fleetUser.id, s.map.id, s.leaf.id, { headSha: SHA, tier: 'safe' })).toMatchObject({ status: 409, code: 'HEAD_MOVED' });
    expect(await db.select().from(mergeReviews)).toHaveLength(0);
  });

  it('a forge that does not say how many files the PR has: high', async () => {
    const s = await seed();
    github([['docs/a.md', 1, 0]], { changedFiles: null });
    expect(await recordReview(s.fleetUser.id, s.map.id, s.leaf.id, { headSha: SHA, tier: 'safe' })).toMatchObject({ tier: 'high', reasons: ['file list incomplete'] });
  });

  it('a ticket whose approval is only proposed waits even when safe', async () => {
    const s = await seed();
    await db.update(nodes).set({ approval: { state: 'proposed', merge: 'auto' } }).where(eq(nodes.id, s.leaf.id));
    github([['docs/a.md', 3, 0]]);
    expect(await recordReview(s.fleetUser.id, s.map.id, s.leaf.id, { headSha: SHA, tier: 'safe' })).toMatchObject({ tier: 'safe', decision: 'wait-approval' });
  });

  it('a file list shorter than the PR is high', async () => {
    const s = await seed();
    github([['docs/a.md', 1, 0]], { changedFiles: 400 });
    expect(await recordReview(s.fleetUser.id, s.map.id, s.leaf.id, { headSha: SHA, tier: 'safe' })).toMatchObject({ tier: 'high', reasons: ['file list incomplete'] });
  });

  it("the map's policy: its own high paths, and approvalAt low makes low wait", async () => {
    const s = await seed();
    await db.update(maps).set({ mergeRisk: { approvalAt: 'low', highPaths: ['worker/merge*'], safePaths: [] } }).where(eq(maps.id, s.map.id));
    github([['worker/merge.sh', 1, 1]]);
    expect(await recordReview(s.fleetUser.id, s.map.id, s.leaf.id, { headSha: SHA, tier: 'safe' })).toMatchObject({ tier: 'high', reasons: ['sensitive path (worker/merge*): worker/merge.sh'] });
    github([['src/a.ts', 1, 1]]);
    expect(await recordReview(s.fleetUser.id, s.map.id, s.leaf.id, { headSha: SHA, tier: 'safe' })).toMatchObject({ tier: 'low', decision: 'wait-approval' });
  });

  it('pr_summary shows the review of this head only; prs_waiting the newest; getReview the newest', async () => {
    const s = await seed();
    github([['src/a.ts', 1, 1]]);
    expect(await getReview(s.map.id, s.leaf.id)).toMatchObject({ status: 404, code: 'NOT_REVIEWED' });
    await recordReview(s.fleetUser.id, s.map.id, s.leaf.id, { headSha: SHA, tier: 'low', summary: 'Fine.' });
    expect(await prSummary(s.map.id, s.leaf.id)).toMatchObject({ risk: { tier: 'low', decision: 'merge-notify', summary: 'Fine.', headSha: SHA } });
    expect(await getReview(s.map.id, s.leaf.id)).toMatchObject({ tier: 'low', headSha: SHA });
    const waiting = await prsWaiting(s.owner.id, { mapId: s.map.id });
    expect(waiting).toMatchObject({ items: [{ number: 12, risk: { tier: 'low', headSha: SHA } }] });

    // A new push: the old review no longer speaks for the head.
    github([['src/a.ts', 1, 1]], { headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
    expect(await prSummary(s.map.id, s.leaf.id)).toMatchObject({ risk: null });
  });

  describe('the map setting', () => {
    it('a fleet key is refused even as admin; an editor is refused; the owner sets it, normalized', async () => {
      const s = await seed();
      expect(await authorizeMergeRiskChange(s.fleetUser.id, s.map.id, { mergeRisk: { approvalAt: 'safe' } }, WEB)).toMatchObject({ status: 403 });
      expect(await authorizeMergeRiskChange(s.editor.id, s.map.id, { mergeRisk: { approvalAt: 'safe' } }, WEB)).toMatchObject({ status: 403 });
      const fields: { mergeRisk?: unknown } = { mergeRisk: { highPaths: ['a/**'] } };
      expect(await authorizeMergeRiskChange(s.owner.id, s.map.id, fields, WEB)).toBeNull();
      expect(fields.mergeRisk).toEqual({ approvalAt: 'high', highPaths: ['a/**'], safePaths: [], additiveDbMayMerge: false });
      expect(await authorizeMergeRiskChange(s.owner.id, s.map.id, { mergeRisk: { approvalAt: 'never' } }, WEB)).toMatchObject({ status: 400 });
      expect(await authorizeMergeRiskChange(s.fleetUser.id, s.map.id, {}, WEB)).toBeNull();
    });

    it('additive DB merges: switched on only in a web session; kept on or switched off with a key', async () => {
      const s = await seed();
      const on = () => ({ mergeRisk: { additiveDbMayMerge: true } as unknown });
      expect(await authorizeMergeRiskChange(s.owner.id, s.map.id, on(), KEY)).toMatchObject({ status: 403, code: 'FORBIDDEN' });
      expect(await authorizeMergeRiskChange(s.fleetUser.id, s.map.id, on(), WEB)).toMatchObject({ status: 403 });
      const fields = on();
      expect(await authorizeMergeRiskChange(s.owner.id, s.map.id, fields, WEB)).toBeNull();
      expect(fields.mergeRisk).toMatchObject({ additiveDbMayMerge: true });
      await db.update(maps).set({ mergeRisk: fields.mergeRisk }).where(eq(maps.id, s.map.id));
      // Already on: a key may send the policy with it kept on, or switch it off.
      expect(await authorizeMergeRiskChange(s.owner.id, s.map.id, { mergeRisk: { additiveDbMayMerge: true, highPaths: ['x/**'] } }, KEY)).toBeNull();
      expect(await authorizeMergeRiskChange(s.owner.id, s.map.id, { mergeRisk: { additiveDbMayMerge: false } }, KEY)).toBeNull();
    });
  });

  describe('additive database changes (switch on)', () => {
    const MIGRATE = 'packages/server/src/db/migrate.ts';
    const ADD = [
      '@@ -10,2 +10,4 @@',
      '   await x();',
      '+  // a new column',
      "+  await db.execute(sql`ALTER TABLE maps ADD COLUMN IF NOT EXISTS ai_sort_wiki_pages BOOLEAN NOT NULL DEFAULT TRUE`);",
      ' ',
    ].join('\n');
    const DROP = ['@@ -10,2 +10,3 @@', '   await x();', '+  await db.execute(sql`ALTER TABLE maps DROP COLUMN legacy`);', ' '].join('\n');

    it('off (default): an additive migration still waits for a person, no note to the reviewer', async () => {
      const s = await seed();
      github([[MIGRATE, 2, 0, ADD]]);
      const out = await recordReview(s.fleetUser.id, s.map.id, s.leaf.id, { headSha: SHA, tier: 'low' });
      expect(out).toMatchObject({ floor: 'high', tier: 'high', decision: 'wait-approval', reasons: [`database migration: ${MIGRATE}`] });
      expect(out).not.toHaveProperty('reviewerNote');
    });

    it('on: an additive migration is low, merges and is listed with what it adds; the answer tells the reviewer', async () => {
      const s = await seed();
      await db.update(maps).set({ mergeRisk: { approvalAt: 'high', highPaths: [], safePaths: [], additiveDbMayMerge: true } }).where(eq(maps.id, s.map.id));
      github([[MIGRATE, 2, 0, ADD]]);
      const out = await recordReview(s.fleetUser.id, s.map.id, s.leaf.id, { headSha: SHA, tier: 'safe' });
      expect(out).toMatchObject({ floor: 'low', tier: 'low', decision: 'merge-notify', reasons: ['additive database change: maps.ai_sort_wiki_pages'] });
      expect((out as { reviewerNote?: string }).reviewerNote).toMatch(/additive migration alone .* is no reason for "high"/);
      expect(await getReview(s.map.id, s.leaf.id)).toHaveProperty('reviewerNote');
      // The reviewer still wins when it raises.
      expect(await recordReview(s.fleetUser.id, s.map.id, s.leaf.id, { headSha: SHA, tier: 'high', reasons: ['backfills data'] })).toMatchObject({ tier: 'high', decision: 'wait-approval' });
    });

    it('on: a DROP, or a forge that sends no diff, still waits', async () => {
      const s = await seed();
      await db.update(maps).set({ mergeRisk: { approvalAt: 'high', highPaths: [], safePaths: [], additiveDbMayMerge: true } }).where(eq(maps.id, s.map.id));
      github([[MIGRATE, 1, 0, DROP]]);
      expect(await recordReview(s.fleetUser.id, s.map.id, s.leaf.id, { headSha: SHA, tier: 'safe' })).toMatchObject({ tier: 'high', reasons: [`database migration: ${MIGRATE}`] });
      github([[MIGRATE, 2, 0]]);
      expect(await recordReview(s.fleetUser.id, s.map.id, s.leaf.id, { headSha: SHA, tier: 'safe' })).toMatchObject({ tier: 'high' });
    });
  });
});
