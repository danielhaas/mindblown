/**
 * GET /api/maps over PGlite: the root's progress and health equal what the
 * full map computes (`getMap` + `computeTree`), nothing cached outlives a
 * change, and the list reads neither descriptions nor unchanged maps.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));

import { eq, sql } from 'drizzle-orm';
import { computeTree } from '@mindblown/core';
import { db, pool } from '../../db/connection.js';
import { mapPermissions, maps, nodes, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { createNode, deleteNode, moveNode, restoreNode, updateNode } from '../../db/nodes.js';
import { getMap, listMapsForUser, updateMap } from '../../db/maps.js';
import { mapRoutes } from '../maps.js';

const NOW = new Date('2030-06-15T12:00:00Z');
const PAST = '2030-06-01';
const FUTURE = '2030-06-25';

let app: FastifyInstance;
let owner = '';
let viewer = '';
let workspaceId = '';

type ListedMap = { id: string; computedProgress: number; healthSignal: string } & Record<string, unknown>;

async function list(user = owner): Promise<ListedMap[]> {
  const res = await app.inject({ method: 'GET', url: '/api/maps', headers: { 'x-user': user } });
  expect(res.statusCode).toBe(200);
  return res.json();
}

/** The list's answer the way the route computed it before: every full node of the map. */
async function oldWay(user = owner): Promise<ListedMap[]> {
  const result = [];
  for (const m of await listMapsForUser(user)) {
    const data = await getMap(m.id);
    const root = data && computeTree(data.nodes, m.healthThreshold).get(m.rootNodeId);
    result.push({
      ...m,
      computedProgress: root?.computedProgress ?? 0,
      healthSignal: root?.healthSignal ?? 'on_track',
    });
  }
  return JSON.parse(JSON.stringify(result));
}

/** The one listed map, checked against the old way. */
async function only(): Promise<ListedMap> {
  const listed = await list();
  expect(listed).toEqual(await oldWay());
  expect(listed).toHaveLength(1);
  return listed[0];
}

async function seedMap(name: string) {
  const [map] = await db.insert(maps).values({ workspaceId, name, createdBy: owner }).returning();
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: name, createdBy: owner }).returning();
  await db.update(maps).set({ rootNodeId: root.id }).where(eq(maps.id, map.id));
  const add = async (parentId: string, over: Record<string, unknown> = {}) =>
    (await createNode({ mapId: map.id, parentId, text: 'n', createdBy: owner, ...over })).id;
  return { id: map.id, root: root.id, add };
}

/** The SQL a call sends that touches the nodes table. */
async function nodeQueries(run: () => Promise<unknown>): Promise<string[]> {
  const spy = vi.spyOn(pool as unknown as { query: (q: string) => Promise<unknown> }, 'query');
  try {
    await run();
    return spy.mock.calls.map(([q]) => q).filter((q) => q.includes('from "nodes"'));
  } finally {
    spy.mockRestore();
  }
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  await truncateAll(db);
  const [o] = await db.insert(users).values({ email: 'o@test.invalid', name: 'Owner' }).returning();
  const [v] = await db.insert(users).values({ email: 'v@test.invalid', name: 'Vic' }).returning();
  owner = o.id;
  viewer = v.id;
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: o.id }).returning();
  workspaceId = w.id;
  app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    req.userId = (req.headers['x-user'] as string) || undefined;
  });
  await app.register(mapRoutes);
});

afterEach(async () => {
  vi.useRealTimers();
  await app.close();
});

describe('GET /api/maps', () => {
  it('returns the same maps and numbers as computing each full map', async () => {
    const plain = await seedMap('Estimates, none, and a wait');
    const branch = await plain.add(plain.root);
    await plain.add(branch, { effortEstimate: 5, percentComplete: 40 });
    await plain.add(branch, { percentComplete: 100 }); // unestimated
    await plain.add(branch);
    await plain.add(plain.root, { leadTime: 10, percentComplete: 50 });

    const parked = await seedMap('Parked');
    const shelf = await parked.add(parked.root);
    await parked.add(shelf, { effortEstimate: 50, dueDate: PAST });
    await updateNode(shelf, { parked: true });
    await parked.add(parked.root, { effortEstimate: 2, percentComplete: 30 });

    const parkedRoot = await seedMap('Parked root');
    const inner = await parkedRoot.add(parkedRoot.root, { dueDate: PAST, percentComplete: 10 });
    await updateNode(inner, { parked: true });
    await db.update(nodes).set({ parked: true }).where(eq(nodes.id, parkedRoot.root));

    const trashed = await seedMap('Trash');
    const gone = await trashed.add(trashed.root, { effortEstimate: 9, dueDate: PAST });
    await trashed.add(trashed.root, { effortEstimate: 1, percentComplete: 60 });
    await deleteNode(gone);

    // A trashed row whose parent still lists it, as older data may have.
    const listedTrash = await seedMap('Trash still listed');
    const ghost = await listedTrash.add(listedTrash.root, { percentComplete: 100 });
    await db.update(nodes).set({ deletedAt: NOW }).where(eq(nodes.id, ghost));

    const risky = await seedMap('At risk');
    await risky.add(risky.root, { startDate: PAST, dueDate: FUTURE, percentComplete: 10 });

    const late = await seedMap('Behind');
    await late.add(late.root, { startDate: '2030-05-01', dueDate: PAST, percentComplete: 90 });

    await seedMap('Root only');
    await db.insert(maps).values({ workspaceId, name: 'No nodes at all', createdBy: owner });

    const expected = await oldWay();
    const byName = Object.fromEntries(expected.map((m) => [m.name, [Math.round(m.computedProgress), m.healthSignal]]));
    expect(byName).toEqual({
      'Estimates, none, and a wait': [43, 'on_track'],
      Parked: [30, 'on_track'],
      'Parked root': [10, 'behind'],
      Trash: [60, 'on_track'],
      'Trash still listed': [0, 'on_track'],
      'At risk': [10, 'at_risk'],
      Behind: [90, 'behind'],
      'Root only': [0, 'on_track'],
      'No nodes at all': [0, 'on_track'],
    });
    expect(await list()).toEqual(expected); // computed
    expect(await list()).toEqual(expected); // from the cache
  });

  it('shows every kind of node change in the next response', async () => {
    const m = await seedMap('M');
    const a = await m.add(m.root, { effortEstimate: 1 });
    const b = await m.add(m.root, { effortEstimate: 1, percentComplete: 100 });
    expect((await only()).computedProgress).toBe(50);

    await updateNode(a, { percentComplete: 50 });
    expect((await only()).computedProgress).toBe(75);

    // A write that leaves updated_at and revision alone, like the repair jobs do.
    await db.update(nodes).set({ percentComplete: 20 }).where(eq(nodes.id, a));
    expect((await only()).computedProgress).toBe(60);

    await deleteNode(b);
    expect((await only()).computedProgress).toBe(20);
    await restoreNode(b);
    expect((await only()).computedProgress).toBe(60);

    const c = await m.add(m.root, { effortEstimate: 2 });
    expect((await only()).computedProgress).toBe(30);

    // Under b, c's 0 % replaces b's own 100 %.
    await moveNode(c, b);
    expect((await only()).computedProgress).toBeCloseTo(20 / 3);

    await db.execute(sql`DELETE FROM nodes WHERE map_id = ${m.id}`);
    expect((await only()).computedProgress).toBe(0);
  });

  it('shows a changed healthThreshold in the next response', async () => {
    const m = await seedMap('M');
    await m.add(m.root, { startDate: PAST, dueDate: FUTURE, percentComplete: 10 });
    expect((await only()).healthSignal).toBe('at_risk');
    await updateMap(m.id, { healthThreshold: 0.9 });
    expect((await only()).healthSignal).toBe('on_track');
  });

  it('lets health move with the clock while nothing is written', async () => {
    const m = await seedMap('M');
    await m.add(m.root, { startDate: PAST, dueDate: FUTURE, percentComplete: 50 });
    expect((await only()).healthSignal).toBe('on_track');
    vi.setSystemTime(new Date('2030-06-22T12:00:00Z'));
    expect((await only()).healthSignal).toBe('at_risk');
    vi.setSystemTime(new Date('2030-06-26T12:00:00Z'));
    expect((await only()).healthSignal).toBe('behind');
  });

  it('decides on every request which maps the caller sees', async () => {
    const m = await seedMap('M');
    await m.add(m.root, { percentComplete: 70 });
    expect(await list()).toHaveLength(1);
    expect(await list(viewer)).toEqual([]);
    await db.insert(mapPermissions).values({ mapId: m.id, userId: viewer, permission: 'view' });
    expect(await list(viewer)).toMatchObject([{ id: m.id, computedProgress: 70 }]);
    await db.delete(mapPermissions);
    expect(await list(viewer)).toEqual([]);
  });

  it('reads no descriptions, and loads the nodes of changed maps only', async () => {
    const a = await seedMap('A');
    const leaf = await a.add(a.root);
    await seedMap('B');

    const cold = await nodeQueries(() => list());
    expect(cold).toHaveLength(3); // fingerprints, A, B
    for (const q of cold) expect(q).not.toMatch(/description|"text"|embedding/);

    expect(await nodeQueries(() => list())).toHaveLength(1);
    await updateNode(leaf, { percentComplete: 10 });
    expect(await nodeQueries(() => list())).toHaveLength(2);
  });
});
