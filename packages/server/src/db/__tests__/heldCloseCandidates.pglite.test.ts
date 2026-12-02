/**
 * findHeldCloseCandidates on PGlite (#752): a done node whose issue is
 * already closed, with a mirror still saying `open`, is a candidate too —
 * mirror-only, as nothing is held. The open-issue cases keep their shape.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));

import { db } from '../connection.js';
import { users, workspaces, maps, nodes } from '../schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { findHeldCloseCandidates } from '../nodes.js';

const mirror = (number: number) => ({
  number, repo: 'o/r', url: `https://github.com/o/r/pull/${number}`, state: 'open', draft: false, mergeable: true, headSha: 'h',
  headBranch: 'b', baseBranch: 'main', changedFiles: [], reviews: [], checks: { state: null, failures: [] }, lastSyncedAt: '2026-12-01T02:15:27Z',
});
const link = (issue: number, state: 'open' | 'closed') => ({
  provider: 'github', externalId: `o/r#${issue}`, url: 'u', syncEnabled: true, lastSyncedAt: null, state,
});

describe('findHeldCloseCandidates (#752)', () => {
  beforeEach(async () => {
    await truncateAll(db);
  });

  it('lists a done node with a closed issue as mirror-only; open issues keep the held-close shape', async () => {
    const [owner] = await db.insert(users).values({ email: 'dan@example.com', name: 'Dan' }).returning();
    const [ws] = await db.insert(workspaces).values({ name: 'W', slug: `w-${Math.random()}`, ownerId: owner.id }).returning();
    const [map] = await db.insert(maps).values({ workspaceId: ws.id, name: 'M', createdBy: owner.id }).returning();
    const add = async (text: string, status: string, pct: number, l: ReturnType<typeof link>, pr: number) =>
      (await db.insert(nodes).values({ mapId: map.id, text, createdBy: owner.id, status, percentComplete: pct, externalLinks: [l], linkedPr: mirror(pr) }).returning())[0];

    const landedElsewhere = await add('done, issue closed', 'done', 100, link(340, 'closed'), 348);
    const held = await add('done, issue open', 'done', 100, link(5, 'open'), 9);
    const inReview = await add('in review', 'in_progress', 50, link(6, 'open'), 10);
    // A done node's legacy link without a known state: left out, as before — not taken for a closed issue.
    const legacy = (await db.insert(nodes).values({ mapId: map.id, text: 'legacy', createdBy: owner.id, status: 'done', percentComplete: 100,
      externalLinks: [{ provider: 'github', externalId: 'o/r#7', url: 'u', syncEnabled: true, lastSyncedAt: null }], linkedPr: mirror(11) }).returning())[0];

    const got = await findHeldCloseCandidates('o/r');
    const by = new Map(got.map((c) => [c.nodeId, c]));
    expect(by.get(landedElsewhere.id)).toMatchObject({ externalId: 'o/r#340', prNumber: 348, done: true, mirrorOnly: true });
    expect(by.get(held.id)).toMatchObject({ prNumber: 9, done: true, mirrorOnly: false });
    expect(by.get(inReview.id)).toMatchObject({ prNumber: 10, done: false, mirrorOnly: false });
    expect(by.has(legacy.id)).toBe(false);
  });
});
