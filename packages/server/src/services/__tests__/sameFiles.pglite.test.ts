/**
 * Same files (23.12.2026), end to end on a real Postgres: the pull and
 * ready_nodes hold a ticket whose scopes overlap with work in flight.
 *
 * The replay: three tickets on the wiki code were built at once (#899,
 * #900, #901); when #899 merged, the other two went into conflict. Here
 * #899's ticket is in flight, the tickets behind #900 and #901 overlap it
 * and are held, an unrelated ready ticket is handed out instead, and the
 * held ones become ready when #899 merges.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () =>
  (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));

import { db } from '../../db/connection.js';
import { users, workspaces, maps, nodes } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { getNextTicket, readyNodes } from '../orchestration.js';

const APPROVED = { state: 'approved' };
const doc = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

async function seed(opts: { holdSameFiles?: boolean } = {}) {
  const [user] = await db.insert(users).values({ email: 'a@example.com', name: 'A' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: user.id }).returning();
  const [map] = await db
    .insert(maps)
    .values({ workspaceId: ws.id, name: 'MindBlown', createdBy: user.id, maxActiveClaims: 4, dispatchPolicy: ['age'], ...(opts.holdSameFiles === false ? { holdSameFiles: false } : {}) })
    .returning();
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: 'root', createdBy: user.id }).returning();
  const leaf = async (text: string, scopes: string[], createdAt: string, over: Partial<typeof nodes.$inferInsert> = {}) => {
    const [n] = await db
      .insert(nodes)
      .values({ mapId: map.id, parentId: root.id, text, createdBy: user.id, status: 'todo', approval: APPROVED, description: doc(`do ${text}`), scopes, createdAt: new Date(createdAt), ...over })
      .returning();
    return n;
  };
  // #899's ticket: claimed by a worker, being built.
  const t899 = await leaf('New wiki pages sort themselves', ['packages/server/src/services/wikiTopicSort.ts', 'packages/mindmap/src/DocsView.tsx'], '2026-12-20T00:00:00Z', {
    status: 'in_progress',
    claimedBySession: 'worker-1',
    claimedAt: new Date('2026-12-23T09:00:00Z'),
  });
  const t900 = await leaf('Wiki setup proposes the structure', ['packages/mindmap/src/DocsView.tsx', 'packages/server/src/services/wikiSetup.ts'], '2026-12-20T01:00:00Z');
  const t901 = await leaf('Sorted pages show who sorted them', ['packages/server/src/services/wikiTopicSort.ts'], '2026-12-20T02:00:00Z');
  // Shares only db/schema.ts with #899's PR: a common file, no hold.
  const unrelated = await leaf('View as another person', ['packages/server/src/services/viewAs.ts', 'packages/server/src/db/schema.ts'], '2026-12-20T03:00:00Z');
  return { map, t899, t900, t901, unrelated };
}

const openPr = (files: string[]) => ({
  number: 899, repo: 'danielhaas/mindblown', url: 'https://example.test/pull/899', head: 'fleet/899', base: 'master', author: null, draft: false,
  state: 'open', mergeable: true, changedFiles: files, reviews: [], checks: { state: 'success', failures: [] }, lastSyncedAt: '2026-12-23T10:00:00Z',
});

describe('same files on Postgres (PGlite) — replay of 23.12.2026', () => {
  beforeEach(async () => {
    await truncateAll(db);
  });

  it('holds #900 and #901 behind #899, hands out the unrelated ticket, and releases them when #899 merges', async () => {
    const { map, t899, t900, t901, unrelated } = await seed();
    // #899's PR is open: its real files count.
    await db.update(nodes).set({ linkedPr: openPr(['packages/server/src/services/wikiTopicSort.ts', 'packages/mindmap/src/DocsView.tsx', 'packages/server/src/db/schema.ts']) }).where(eq(nodes.id, t899.id));

    const ready = await readyNodes(map.id, { sprint: 'all' });
    expect(ready.ready.map((r) => r.id)).toEqual([unrelated.id]);
    expect(ready.sameFiles).toEqual([
      { id: t900.id, text: t900.text, reason: 'waits for "New wiki pages sort themselves": same files (packages/mindmap/src/DocsView.tsx)', waitsFor: { id: t899.id, text: t899.text }, areas: ['packages/mindmap/src/DocsView.tsx'] },
      { id: t901.id, text: t901.text, reason: 'waits for "New wiki pages sort themselves": same files (packages/server/src/services/wikiTopicSort.ts)', waitsFor: { id: t899.id, text: t899.text }, areas: ['packages/server/src/services/wikiTopicSort.ts'] },
    ]);

    // The oldest ready ticket is #900's, but the pull passes it over.
    const first = await getNextTicket(map.id, 'worker-2');
    expect(first.granted).toBe(true);
    expect(first.ticket?.id).toBe(unrelated.id);
    expect(first.skipped.filter((s) => s.reason === 'same-files')).toEqual([
      { id: t900.id, text: t900.text, reason: 'same-files', waitingFor: t899.text, waitsFor: { id: t899.id, text: t899.text }, areas: ['packages/mindmap/src/DocsView.tsx'] },
      { id: t901.id, text: t901.text, reason: 'same-files', waitingFor: t899.text, waitsFor: { id: t899.id, text: t899.text }, areas: ['packages/server/src/services/wikiTopicSort.ts'] },
    ]);

    // Only overlapping tickets left: they stay held, nothing is granted.
    const second = await getNextTicket(map.id, 'worker-3');
    expect(second).toMatchObject({ granted: false, reason: 'empty' });
    expect(second.skipped.filter((s) => s.reason === 'same-files').map((s) => s.id)).toEqual([t900.id, t901.id]);

    // #899 merges: done, claim gone, PR merged.
    await db
      .update(nodes)
      .set({ status: 'done', claimedBySession: null, claimedAt: null, linkedPr: { ...openPr([]), state: 'merged' } })
      .where(eq(nodes.id, t899.id));
    const third = await getNextTicket(map.id, 'worker-3');
    expect(third.ticket?.id).toBe(t900.id);
    // #900 is in flight now, on DocsView and wikiSetup; #901 is on wikiTopicSort — no overlap.
    const fourth = await getNextTicket(map.id, 'worker-4');
    expect(fourth.ticket?.id).toBe(t901.id);
  });

  it('the 2-hour release: an in-flight ticket waiting on a person for 2 hours lets go', async () => {
    const { map, t899, t900 } = await seed();
    await db.update(nodes).set({ blockedReason: 'Fleet worker worker-1: PR #899 waits for a person to merge', blockedAt: new Date(Date.now() - 30 * 60_000) }).where(eq(nodes.id, t899.id));
    expect((await readyNodes(map.id, { sprint: 'all' })).sameFiles?.map((s) => s.id)).toContain(t900.id);
    await db.update(nodes).set({ blockedAt: new Date(Date.now() - 2 * 60 * 60_000 - 60_000) }).where(eq(nodes.id, t899.id));
    expect((await readyNodes(map.id, { sprint: 'all' })).sameFiles).toEqual([]);
    expect((await getNextTicket(map.id, 'worker-2')).ticket?.id).toBe(t900.id);
  });

  it('a P0 is never held', async () => {
    const { map, t901 } = await seed();
    await db.update(nodes).set({ priority: 'P0' }).where(eq(nodes.id, t901.id));
    const r = await getNextTicket(map.id, 'worker-2');
    expect(r.ticket?.id).toBe(t901.id);
  });

  it('the map setting off: scopes are not looked at', async () => {
    const { map, t900 } = await seed({ holdSameFiles: false });
    expect((await readyNodes(map.id, { sprint: 'all' })).sameFiles).toEqual([]);
    expect((await getNextTicket(map.id, 'worker-2')).ticket?.id).toBe(t900.id);
  });
});
