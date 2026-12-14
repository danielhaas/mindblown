/**
 * Products 6/7 — a predecessor in another map of the product is a fixed date
 * on this map's schedule: the real node and map routes over PGlite.
 *
 *   - Backend's leaf ends on day 10 → App's FS dependent starts on day 10
 *     (+ lag); moving Backend's estimate moves App's dates
 *   - get_schedule lists the predecessor (map, text, dates) for the Gantt's
 *     stub — without map and text to a caller who cannot view that map
 *   - it is "behind" once it is projected past its own due date
 *   - the browser forecast's planned finish moves with it
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));

import { eq } from 'drizzle-orm';
import { db } from '../../db/connection.js';
import { mapPermissions, maps, nodes, products, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { createNode } from '../../db/nodes.js';
import { nodeRoutes } from '../nodes.js';
import { mapRoutes } from '../maps.js';

// A Monday well in the future: day 0 of both maps, every day counts.
const START = '2030-01-07';

const ids = { owner: '', viewer: '' };
let A = { id: '', leaf: '' };
let B = { id: '', leaf: '' };

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    req.userId = (req.headers['x-user'] as string) || undefined;
  });
  await app.register(nodeRoutes);
  await app.register(mapRoutes);
  return app;
}

async function seedMap(name: string, workspaceId: string, productId: string, leafText: string, estimate: number) {
  const [map] = await db
    .insert(maps)
    .values({ workspaceId, name, createdBy: ids.owner, productId, projectStartDate: START })
    .returning();
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: name, createdBy: ids.owner }).returning();
  await db.update(maps).set({ rootNodeId: root.id }).where(eq(maps.id, map.id));
  const leaf = await createNode({ mapId: map.id, parentId: root.id, text: leafText, createdBy: ids.owner, effortEstimate: estimate });
  return { id: map.id, leaf: leaf.id };
}

beforeEach(async () => {
  await truncateAll(db);
  const [o] = await db.insert(users).values({ email: 'o@test.invalid', name: 'Owner' }).returning();
  const [v] = await db.insert(users).values({ email: 'v@test.invalid', name: 'Vic' }).returning();
  ids.owner = o.id;
  ids.viewer = v.id;
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: o.id }).returning();
  const [p] = await db.insert(products).values({ workspaceId: w.id, name: 'Shop', ownerId: o.id }).returning();
  A = await seedMap('App', w.id, p.id, 'Ship the API client', 3);
  B = await seedMap('Backend', w.id, p.id, 'Publish the v2 endpoint', 10);
  // Vic may view App, not Backend.
  await db.insert(mapPermissions).values({ mapId: A.id, userId: v.id, permission: 'view' });
});

const put = (app: FastifyInstance, mapId: string, nodeId: string, payload: Record<string, unknown>) =>
  app.inject({ method: 'PUT', url: `/api/maps/${mapId}/nodes/${nodeId}`, headers: { 'x-user': ids.owner }, payload });

const scheduleOf = async (app: FastifyInstance, mapId: string, user = ids.owner) => {
  const res = await app.inject({ method: 'GET', url: `/api/maps/${mapId}/schedule`, headers: { 'x-user': user } });
  expect(res.statusCode).toBe(200);
  return res.json();
};
const barOf = (sched: { schedule: Array<{ nodeId: string; computedStart: number; computedEnd: number }> }, id: string) =>
  sched.schedule.find((s) => s.nodeId === id)!;

describe('the scheduler and a predecessor in another map (Products 6/7)', () => {
  it("starts the FS dependent no earlier than the other map's projected finish (+lag), and moves with it", async () => {
    const app = await buildApp();
    expect(barOf(await scheduleOf(app, A.id), A.leaf).computedStart).toBe(0);

    expect((await put(app, A.id, A.leaf, { dependencies: [{ targetNodeId: B.leaf, type: 'FS', lag: 2 }] })).statusCode).toBe(200);
    let sched = await scheduleOf(app, A.id);
    expect(barOf(sched, A.leaf)).toMatchObject({ computedStart: 12, computedEnd: 15 });
    expect(sched.foreignPredecessors).toEqual([
      {
        nodeId: B.leaf,
        mapId: B.id,
        mapName: 'Backend',
        text: 'Publish the v2 endpoint',
        done: false,
        start: '2030-01-07',
        end: '2030-01-16',
        behind: false,
        dependents: [{ nodeId: A.leaf, type: 'FS', lag: 2 }],
      },
    ]);

    // Backend slips by five days → App moves by five days.
    expect((await put(app, B.id, B.leaf, { effortEstimate: 15 })).statusCode).toBe(200);
    sched = await scheduleOf(app, A.id);
    expect(barOf(sched, A.leaf)).toMatchObject({ computedStart: 17, computedEnd: 20 });
    expect(sched.foreignPredecessors[0].end).toBe('2030-01-21');

    // The browser forecast's planned finish follows: day 17..19 → 2030-01-26.
    const fc = await app.inject({ method: 'GET', url: `/api/maps/${A.id}/forecast`, headers: { 'x-user': ids.owner } });
    expect(fc.statusCode).toBe(200);
    expect(fc.json().plannedFinishDate).toBe('2030-01-26');
  });

  it('is behind once projected past its own due date', async () => {
    const app = await buildApp();
    await put(app, A.id, A.leaf, { dependencies: [{ targetNodeId: B.leaf, type: 'FS', lag: 0 }] });
    await put(app, B.id, B.leaf, { dueDate: '2030-01-10' });
    const sched = await scheduleOf(app, A.id);
    expect(sched.foreignPredecessors[0].behind).toBe(true);
  });

  it('names the other map only to a caller who can view it; the dates still count', async () => {
    const app = await buildApp();
    await put(app, A.id, A.leaf, { dependencies: [{ targetNodeId: B.leaf, type: 'FS', lag: 0 }] });
    const sched = await scheduleOf(app, A.id, ids.viewer);
    expect(barOf(sched, A.leaf).computedStart).toBe(10);
    expect(sched.foreignPredecessors[0]).toMatchObject({ nodeId: B.leaf, mapId: null, mapName: null, text: null, end: '2030-01-16' });
  });
});
