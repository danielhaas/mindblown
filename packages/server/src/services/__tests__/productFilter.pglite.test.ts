/**
 * Products 3/7 — the cross-map reads take a product: approvals, the fleet's
 * asks and waiting_on_humans keep that product's maps only. On PGlite: one
 * fleet with three maps — two products and a map in none — each with a
 * proposed ticket and an open ask, plus a fleet-level ask.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../db/connection.js', async () =>
  (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
vi.mock('../../lib/githubContext.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/githubContext.js')>()),
  getGitHubContextForMap: vi.fn(async () => null),
}));

import type { Ask } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { users, workspaces, maps, nodes, fleets, products } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { replaceAsks } from '../../db/asks.js';
import { listPendingApprovals } from '../approvals.js';
import { fleetInbox } from '../asksInbox.js';
import { waitingOnHumansForUser } from '../waitingOnHumans.js';

function ask(id: string): Ask {
  return {
    id, ticket: null, requirement: null, title: `Ask ${id}`, url: null, sources: ['fleet-worker'], question: 'Which?', question_author: 'worker',
    options: [], answerer: 'Dan', hint: 'decision', priority: null, milestone: null, needs_version: false, idle_hours: null, moot: false,
    unblocks: { node_id: null, node_title: null, node_status: null, claimed_by: null, worker: null, pr: null, pr_state: null },
  };
}

async function seed() {
  const [owner] = await db.insert(users).values({ email: 'dan@example.com', name: 'Dan' }).returning();
  const [stranger] = await db.insert(users).values({ email: 'x@example.com', name: 'X' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: 'W', slug: `w-${Math.random()}`, ownerId: owner.id }).returning();
  const [fleet] = await db.insert(fleets).values({ name: 'F', ownerId: owner.id }).returning();
  const [shop] = await db.insert(products).values({ workspaceId: ws.id, name: 'Shop', ownerId: owner.id }).returning();
  const [billing] = await db.insert(products).values({ workspaceId: ws.id, name: 'Billing', ownerId: owner.id }).returning();
  const mapWith = async (name: string, productId: string | null) => {
    const [map] = await db.insert(maps).values({ workspaceId: ws.id, name, createdBy: owner.id, fleetId: fleet.id, productId }).returning();
    const [root] = await db.insert(nodes).values({ mapId: map.id, text: 'root', createdBy: owner.id }).returning();
    await db.insert(nodes).values({ mapId: map.id, parentId: root.id, text: `${name} proposed`, createdBy: owner.id, status: 'todo', approval: { state: 'proposed', merge: 'manual', by: null, at: null } });
    return map;
  };
  const web = await mapWith('Shop Web', shop.id);
  const api = await mapWith('Billing API', billing.id);
  const loose = await mapWith('Loose', null);
  // One fleet-wide push: an ask per map, and a fleet-level one (no map) that is no product's.
  await replaceAsks(fleet.id, null, [
    { ask: ask('#1'), mapId: web.id },
    { ask: ask('#2'), mapId: api.id },
    { ask: ask('#3'), mapId: loose.id },
    { ask: ask('#F'), mapId: null },
  ], {} as never);
  return { owner, stranger, fleet, shop, billing, web, api, loose };
}

const mapIdsOf = (out: unknown) => [...new Set((out as { items: Array<{ mapId?: string | null }> }).items.map((i) => i.mapId ?? 'fleet-level'))].sort();

describe('the product filter on cross-map reads (Products 3/7)', () => {
  let s: Awaited<ReturnType<typeof seed>>;
  beforeEach(async () => {
    await truncateAll(db);
    s = await seed();
  });

  it('approvals: each product hides the other product\'s tickets — on every map and within the fleet', async () => {
    expect(mapIdsOf(await listPendingApprovals(s.owner.id, {}))).toEqual([s.web.id, s.api.id, s.loose.id].sort());
    expect(mapIdsOf(await listPendingApprovals(s.owner.id, { productId: s.shop.id }))).toEqual([s.web.id]);
    expect(mapIdsOf(await listPendingApprovals(s.owner.id, { productId: s.billing.id }))).toEqual([s.api.id]);
    expect(mapIdsOf(await listPendingApprovals(s.owner.id, { fleetId: s.fleet.id, productId: s.billing.id }))).toEqual([s.api.id]);
    const row = (await listPendingApprovals(s.owner.id, { productId: s.shop.id })) as { items: Array<{ mapName: string }> };
    expect(row.items[0].mapName).toBe('Shop Web');
  });

  it('approvals: a product the reader cannot see is a 404', async () => {
    expect(await listPendingApprovals(s.stranger.id, { productId: s.shop.id })).toMatchObject({ status: 404, code: 'PRODUCT_NOT_FOUND' });
  });

  it('fleet asks: only the product\'s maps, no fleet-level ask; maps lists those', async () => {
    const all = await fleetInbox(s.owner.id, s.fleet.id, { status: 'open' });
    expect(mapIdsOf(all)).toEqual(['fleet-level', s.web.id, s.api.id, s.loose.id].sort());
    const shop = await fleetInbox(s.owner.id, s.fleet.id, { status: 'open' }, s.shop.id);
    expect(mapIdsOf(shop)).toEqual([s.web.id]);
    expect((shop as { maps: Array<{ name: string }> }).maps.map((m) => m.name)).toEqual(['Shop Web']);
    expect(mapIdsOf(await fleetInbox(s.owner.id, s.fleet.id, { status: 'open' }, s.billing.id))).toEqual([s.api.id]);
  });

  it('waiting_on_humans: counts only the product\'s maps', async () => {
    const shop = JSON.stringify(await waitingOnHumansForUser(s.owner.id, undefined, s.shop.id));
    expect(shop).toContain('"ref":"#1"');
    expect(shop).toContain('Shop Web proposed');
    for (const other of ['"ref":"#2"', '"ref":"#3"', '"ref":"#F"', 'Billing API proposed', 'Loose proposed']) expect(shop).not.toContain(other);
    const billing = JSON.stringify(await waitingOnHumansForUser(s.owner.id, s.fleet.id, s.billing.id));
    expect(billing).toContain('"ref":"#2"');
    expect(billing).not.toContain('"ref":"#1"');
    expect(billing).not.toContain('Shop Web proposed');
    expect(await waitingOnHumansForUser(s.stranger.id, undefined, s.shop.id)).toMatchObject({ status: 404 });
  });
});
