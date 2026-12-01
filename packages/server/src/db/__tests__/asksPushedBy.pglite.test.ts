/**
 * A fleet with workers on two hosts has a collector on each, and each pushes
 * only its own questions to the fleet route. A push must not delete the other
 * host's open questions — that flipped every question between "gone" and
 * "new" each minute (a fresh Slack DM every time).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());

import { eq } from 'drizzle-orm';
import type { Ask } from '@mindblown/core';
import { db } from '../connection.js';
import { users, workspaces, maps, fleets, asks } from '../schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { ASK_ORPHAN_MS, pusherOf, replaceAsks } from '../asks.js';

function ask(id: string): Ask {
  return {
    id, ticket: null, requirement: null, title: `Ask ${id}`, url: null, sources: ['fleet-worker'], question: 'Which?', question_author: 'worker',
    options: ['A', 'B'], answerer: 'Dan', hint: 'decision', priority: null, milestone: null, needs_version: false, idle_hours: null, moot: false,
    unblocks: { node_id: null, node_title: null, node_status: null, claimed_by: null, worker: null, pr: null, pr_state: null },
  };
}

async function seed() {
  const [owner] = await db.insert(users).values({ email: 'dan@example.com', name: 'Dan' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: 'W', slug: `w-${Math.random()}`, ownerId: owner.id }).returning();
  const [fleet] = await db.insert(fleets).values({ name: 'F', ownerId: owner.id }).returning();
  const [map] = await db.insert(maps).values({ workspaceId: ws.id, name: 'M', createdBy: owner.id, fleetId: fleet.id }).returning();
  return { fleet, map };
}

const openIds = async (fleetId: string) =>
  (await db.select().from(asks).where(eq(asks.fleetId, fleetId))).filter((r) => r.status === 'open').map((r) => r.askId).sort();

const hostA = { sources_read: ['fleet-worker@host-a'] };
const hostB = { sources_read: ['fleet-worker@host-b'] };

beforeEach(async () => {
  await truncateAll(db);
});

describe('replaceAsks with several collectors per fleet', () => {
  it("a host's push keeps the other host's open questions; it still drops its own that it stopped sending", async () => {
    const { fleet, map } = await seed();
    const item = (id: string) => ({ ask: { ...ask(id), map_id: map.id } as Ask, mapId: map.id });

    await replaceAsks(fleet.id, null, [item('fleet-a1'), item('fleet-a2')], hostA);
    const b = await replaceAsks(fleet.id, null, [item('fleet-b1')], hostB);
    expect(b.removed).toBe(0);
    expect(await openIds(fleet.id)).toEqual(['fleet-a1', 'fleet-a2', 'fleet-b1']);

    // Host A's next push: a2 is resolved there — gone; b1 stays.
    const again = await replaceAsks(fleet.id, null, [item('fleet-a1')], hostA);
    expect(again.opened).toEqual([]); // a1 is not "new" again
    expect(await openIds(fleet.id)).toEqual(['fleet-a1', 'fleet-b1']);
  });

  it('a question that moves to the other host belongs to it; rows of a host that stopped pushing go after ASK_ORPHAN_MS; unnamed pushes replace all', async () => {
    const { fleet, map } = await seed();
    const item = (id: string) => ({ ask: { ...ask(id), map_id: map.id } as Ask, mapId: map.id });

    await replaceAsks(fleet.id, null, [item('fleet-x')], hostA);
    await replaceAsks(fleet.id, null, [item('fleet-x')], hostB); // now host B's
    await replaceAsks(fleet.id, null, [], hostB);
    expect(await openIds(fleet.id)).toEqual([]);

    await replaceAsks(fleet.id, null, [item('fleet-old')], hostA);
    await db.update(asks).set({ pushedAt: new Date(Date.now() - ASK_ORPHAN_MS - 60_000) }).where(eq(asks.askId, 'fleet-old'));
    await replaceAsks(fleet.id, null, [item('fleet-b2')], hostB);
    expect(await openIds(fleet.id)).toEqual(['fleet-b2']);

    // A push that names no source (older collectors) keeps today's meaning: it covers everything.
    await replaceAsks(fleet.id, null, [item('fleet-c')], {});
    expect(await openIds(fleet.id)).toEqual(['fleet-c']);
  });

  it('pusherOf: sorted, de-duplicated sources; none = null', () => {
    expect(pusherOf({ sources_read: ['b', 'a', 'b'] })).toBe('a,b');
    expect(pusherOf({})).toBeNull();
    expect(pusherOf({ sources_read: [] })).toBeNull();
  });
});
