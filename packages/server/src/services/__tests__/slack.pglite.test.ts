/**
 * Slack DMs (#690) on a real Postgres (PGlite, production DDL):
 *   - the ledger SQL: a claim is taken once, re-taken only after the item
 *     resolved; a release frees only an unposted claim; seeding;
 *   - the link-start throttle counts, which outlive an unlink;
 *   - one Slack account verified for one person (partial unique index);
 *   - openSlackItemsForUser: the owner gets the live map's ask and
 *     approval, not the archived map's, not steps or check findings
 *     (#752); an outsider gets nothing.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../db/connection.js', async () =>
  (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
vi.mock('../../lib/githubContext.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/githubContext.js')>()),
  getGitHubContextForMap: vi.fn(async () => null),
}));

import { eq } from 'drizzle-orm';
import type { Ask } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { users, workspaces, maps, nodes, fleets, slackMessages } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { replaceAsks } from '../../db/asks.js';
import * as slackDb from '../../db/slack.js';
import { openSlackItemsForUser } from '../slack.js';

function ask(id: string, answerer = 'Dan'): Ask {
  return {
    id, ticket: null, requirement: null, title: `Ask ${id}`, url: null, sources: ['fleet-worker'], question: 'Which?', question_author: 'worker',
    options: ['A', 'B'], answerer, hint: 'decision', priority: null, milestone: null, needs_version: false, idle_hours: null, moot: false,
    unblocks: { node_id: null, node_title: null, node_status: null, claimed_by: null, worker: null, pr: null, pr_state: null },
  };
}

async function seed() {
  const [owner] = await db.insert(users).values({ email: 'dan@example.com', name: 'Dan' }).returning();
  const [outsider] = await db.insert(users).values({ email: 'eve@example.com', name: 'Eve' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: 'W', slug: `w-${Math.random()}`, ownerId: owner.id }).returning();
  const [fleet] = await db.insert(fleets).values({ name: 'F', ownerId: owner.id }).returning();
  const mapWith = async (name: string, archivedAt: Date | null, askIds: Ask[]) => {
    const [map] = await db.insert(maps).values({ workspaceId: ws.id, name, createdBy: owner.id, fleetId: fleet.id, archivedAt }).returning();
    const [root] = await db.insert(nodes).values({ mapId: map.id, text: 'root', createdBy: owner.id }).returning();
    const [proposed] = await db
      .insert(nodes)
      .values({ mapId: map.id, parentId: root.id, text: `${name} proposed`, createdBy: owner.id, status: 'todo', approval: { state: 'proposed', merge: 'manual', by: null, at: null } })
      .returning();
    await replaceAsks(fleet.id, map.id, askIds.map((a) => ({ ask: a, mapId: map.id })), {} as never);
    return { map, proposed };
  };
  // A step (ops task) and a daily-check finding wait in the digest, not as DMs (#752).
  const live = await mapWith('Navy App', null, [ask('#1'), ask('#2', 'Rita'), { ...ask('step-x'), hint: 'ops-task' }, ask('lint-done-parent-open-child-x')]);
  const archived = await mapWith('Old Roadmap', new Date('2026-09-26T00:00:00Z'), [ask('#3')]);
  return { owner, outsider, live, archived };
}

describe('Slack DMs on PGlite', () => {
  let s: Awaited<ReturnType<typeof seed>>;
  beforeEach(async () => {
    await truncateAll(db);
    s = await seed();
  });

  it("openSlackItemsForUser: the owner's live-map ask and approval; not Rita's ask, not the archived map; nothing for an outsider", async () => {
    // Hold markers (#713: drift not read yet since start) are not DMs.
    const items = (await openSlackItemsForUser(s.owner.id)).filter((i) => !i.holdPrefix);
    expect(items.map((i) => i.key).sort()).toEqual([`approval:${s.live.proposed.id}`, `ask:${s.live.map.id}:#1`].sort());
    expect(items.find((i) => i.kind === 'ask')).toMatchObject({ groupName: 'Navy App', options: ['A', 'B'] });
    // A step / finding is a hold (#752): no new DM, and one sent before stays as it is.
    const holds = (await openSlackItemsForUser(s.owner.id)).flatMap((i) => (i.holdPrefix?.startsWith('ask:') ? [i.holdPrefix] : []));
    expect(holds.sort()).toEqual([`ask:${s.live.map.id}:lint-done-parent-open-child-x`, `ask:${s.live.map.id}:step-x`].sort());
    expect((await openSlackItemsForUser(s.outsider.id)).filter((i) => !i.holdPrefix)).toEqual([]);
  });

  it('ledger: claim once; re-claim only after resolve; release frees only an unposted claim; seed', async () => {
    const u = s.owner.id;
    await slackDb.startLink(u, 'U012AB3CD', 'h', new Date(Date.now() + 60_000));
    expect(await slackDb.claimItem(u, 'k1', 'Navy: one')).toBe(true);
    expect(await slackDb.claimItem(u, 'k1', 'Navy: one')).toBe(false);
    await slackDb.setPosted(u, 'k1', 'D1', '1.1');
    await slackDb.releaseItem(u, 'k1'); // posted: stays
    expect((await slackDb.listSent(u)).map((r) => [r.key, r.channel, r.ts])).toEqual([['k1', 'D1', '1.1']]);

    expect(await slackDb.markResolved(u, 'k1')).toBe(true);
    expect(await slackDb.markResolved(u, 'k1')).toBe(false); // compare-and-set: once
    expect((await slackDb.listSent(u))[0].resolvedAt).not.toBeNull();
    // Closed moments ago (a click mid-write): not re-taken yet.
    expect(await slackDb.claimItem(u, 'k1', 'Navy: one again')).toBe(false);
    await db
      .update(slackMessages)
      .set({ resolvedAt: new Date(Date.now() - slackDb.REOPEN_AFTER_MS - 1000) })
      .where(eq(slackMessages.itemKey, 'k1'));
    expect(await slackDb.claimItem(u, 'k1', 'Navy: one again')).toBe(true);
    expect(await slackDb.listSent(u)).toEqual([{ key: 'k1', channel: null, ts: null, summary: 'Navy: one again', resolvedAt: null }]);
    await slackDb.releaseItem(u, 'k1'); // unposted: freed
    expect(await slackDb.listSent(u)).toEqual([]);

    await slackDb.seed(u, [{ key: 'old', summary: 'Navy: old' }]);
    expect(await slackDb.claimItem(u, 'old', 'x')).toBe(false); // seeded = live, never posted
    expect((await slackDb.getLink(u))!.seededAt).not.toBeNull();
  });

  it('a new link start clears the old ledger, keeps the mute list', async () => {
    const u = s.owner.id;
    await slackDb.startLink(u, 'U012AB3CD', 'h', new Date());
    await slackDb.setMuted(u, [s.live.map.id]);
    await slackDb.claimItem(u, 'k1', 'x');
    await slackDb.startLink(u, 'U099ZZ9ZZ', 'h2', new Date());
    expect(await slackDb.listSent(u)).toEqual([]);
    expect((await slackDb.getLink(u))!.mutedMapIds).toEqual([s.live.map.id]);
  });

  it('start throttle counts by person and by Slack account, and outlives an unlink', async () => {
    const since = new Date(Date.now() - 60_000);
    await slackDb.recordStart(s.owner.id, 'U012AB3CD');
    await slackDb.recordStart(s.owner.id, 'U099ZZ9ZZ');
    await slackDb.recordStart(s.outsider.id, 'U012AB3CD');
    await slackDb.deleteLink(s.owner.id);
    expect(await slackDb.recentStarts(s.owner.id, 'U012AB3CD', since)).toEqual({ byUser: 2, bySlackUser: 2 });
    expect(await slackDb.recentStarts(s.outsider.id, 'U099ZZ9ZZ', since)).toEqual({ byUser: 1, bySlackUser: 1 });
    expect(await slackDb.recentStarts(s.owner.id, 'U012AB3CD', new Date(Date.now() + 60_000))).toEqual({ byUser: 0, bySlackUser: 0 });
  });

  it('one Slack account is verified for one person; recipients are verified people only', async () => {
    await slackDb.startLink(s.owner.id, 'U012AB3CD', 'h', new Date());
    await slackDb.startLink(s.outsider.id, 'U012AB3CD', 'h', new Date()); // pending twice is fine
    expect(await slackDb.listRecipients()).toEqual([]);
    await slackDb.markVerified(s.owner.id);
    expect(await slackDb.verifiedOwner('U012AB3CD')).toBe(s.owner.id);
    await expect(slackDb.markVerified(s.outsider.id)).rejects.toMatchObject({ code: '23505' });
    expect((await slackDb.listRecipients()).map((r) => r.userId)).toEqual([s.owner.id]);
  });

  it('a click acts as the verified person only: pending links and fleet users act as nobody (#691)', async () => {
    await slackDb.startLink(s.owner.id, 'U012AB3CD', 'h', new Date());
    expect(await slackDb.linkedPerson('U012AB3CD')).toBeNull(); // code not entered yet
    await slackDb.markVerified(s.owner.id);
    expect(await slackDb.linkedPerson('U012AB3CD')).toBe(s.owner.id);
    expect(await slackDb.linkedPerson('U0NOBODY1')).toBeNull();

    await slackDb.claimItem(s.owner.id, 'k1', 'Navy: one');
    expect(await slackDb.sentSummary(s.owner.id, 'k1')).toBe('Navy: one');
    expect(await slackDb.sentSummary(s.outsider.id, 'k1')).toBeNull();

    await db.update(users).set({ kind: 'fleet' }).where(eq(users.id, s.owner.id));
    expect(await slackDb.linkedPerson('U012AB3CD')).toBeNull();
  });

  it('daily digest in Slack (#712): off by default; verified + on = recipient; the day is taken once; a failure gives it back below the cap', async () => {
    const u = s.owner.id;
    await slackDb.startLink(u, 'U012AB3CD', 'h', new Date());
    expect((await slackDb.getLink(u))!.digest).toBe(false);
    await slackDb.setDigest(u, true);
    expect(await slackDb.listDigestRecipients()).toEqual([]); // not verified yet
    expect(await slackDb.claimDigestDay(u, '2026-11-30')).toBe(false);
    await slackDb.markVerified(u);
    expect(await slackDb.listDigestRecipients()).toEqual([{ userId: u, slackUserId: 'U012AB3CD', mutedMapIds: [], lastSentOn: null }]);

    expect(await slackDb.claimDigestDay(u, '2026-11-30')).toBe(true);
    expect(await slackDb.claimDigestDay(u, '2026-11-30')).toBe(false); // second tick / restart
    expect((await slackDb.listDigestRecipients())[0].lastSentOn).toBe('2026-11-30');

    expect(await slackDb.releaseDigestDay(u, '2026-11-30', null, 2)).toEqual({ attempts: 1, released: true });
    expect(await slackDb.claimDigestDay(u, '2026-11-30')).toBe(true);
    expect(await slackDb.releaseDigestDay(u, '2026-11-30', null, 2)).toEqual({ attempts: 2, released: false });
    expect(await slackDb.claimDigestDay(u, '2026-11-30')).toBe(false);
    expect(await slackDb.claimDigestDay(u, '2026-12-01')).toBe(true);

    await slackDb.setDigest(u, false);
    expect(await slackDb.listDigestRecipients()).toEqual([]);
    expect(await slackDb.claimDigestDay(u, '2026-12-02')).toBe(false);
  });
});
