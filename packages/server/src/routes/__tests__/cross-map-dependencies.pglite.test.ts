/**
 * Products 5/7 — dependencies across the maps of one product, end to end:
 * the real node and map routes over PGlite, the real pull and ready_nodes.
 *
 *   - a target in a map outside the product is refused (400), naming that
 *     map only to a caller who can view it; one in the same product is
 *     accepted; the cycle check runs across both maps
 *   - the dependent is not pulled (get_next_ticket, ready_nodes) until the
 *     foreign predecessor is done in its own map; a deleted one does not block
 *   - GET /api/maps/:id names the predecessor ("<map>: <ticket>") to a
 *     caller who can view its map; to anyone else it has no map, no text
 *   - a map that left its product: the dependency stays, plan_lint lists it
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));

import { eq } from 'drizzle-orm';
import { JUST_FILED_GRACE_MS } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { mapPermissions, maps, nodes, products, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { createNode, getNode } from '../../db/nodes.js';
import * as mapDb from '../../db/maps.js';
import { buildLintReport } from '../../lint/report.js';
import { getNextTicket, readyNodes } from '../../services/orchestration.js';
import { nodeRoutes } from '../nodes.js';
import { mapRoutes } from '../maps.js';

const brief = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Build it.' }] }] };

const ids = { owner: '', viewer: '' };
let A = { id: '', a1: '' };
let B = { id: '', b1: '' };
let C = { id: '', c1: '' };

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    req.userId = (req.headers['x-user'] as string) || undefined;
  });
  await app.register(nodeRoutes);
  await app.register(mapRoutes);
  return app;
}

async function seedMap(name: string, workspaceId: string, productId: string | null, leafText: string) {
  const [map] = await db
    .insert(maps)
    .values({ workspaceId, name, createdBy: ids.owner, maxActiveClaims: 3, productId })
    .returning();
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: name, createdBy: ids.owner }).returning();
  await db.update(maps).set({ rootNodeId: root.id }).where(eq(maps.id, map.id));
  const leaf = await createNode({
    mapId: map.id,
    parentId: root.id,
    text: leafText,
    createdBy: ids.owner,
    description: brief,
    reportedBy: { kind: 'user', userId: ids.owner },
  });
  // Past the just-filed grace, so the pull may hand it out.
  await db.update(nodes).set({ createdAt: new Date(Date.now() - JUST_FILED_GRACE_MS - 1000) }).where(eq(nodes.id, leaf.id));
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
  const a = await seedMap('App', w.id, p.id, 'Ship the API client');
  const b = await seedMap('Backend', w.id, p.id, 'Publish the v2 endpoint');
  const c = await seedMap('Other', w.id, null, 'Unrelated work');
  A = { id: a.id, a1: a.leaf };
  B = { id: b.id, b1: b.leaf };
  C = { id: c.id, c1: c.leaf };
  // Vic may edit App (and view it), nothing else.
  await db.insert(mapPermissions).values({ mapId: A.id, userId: v.id, permission: 'edit' });
});

const addDep = (app: FastifyInstance, mapId: string, nodeId: string, targetNodeId: string, user = ids.owner) =>
  app.inject({
    method: 'POST',
    url: `/api/maps/${mapId}/nodes/${nodeId}/dependencies`,
    headers: { 'x-user': user },
    payload: { targetNodeId, type: 'FS' },
  });

describe('cross-map dependencies (Products 5/7)', () => {
  it('refuses a target in a map outside the product, naming the map only to a caller who can view it', async () => {
    const app = await buildApp();
    const res = await addDep(app, A.id, A.a1, C.c1);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('DEPENDENCY_VALIDATION_ERROR');
    expect(res.json().error.message).toContain(`"Other" is not in this map's product`);

    const hidden = await addDep(app, A.id, A.a1, C.c1, ids.viewer);
    expect(hidden.statusCode).toBe(400);
    expect(hidden.json().error.message).toContain(`Node ${C.c1} is not in this map's product`);
    expect(hidden.json().error.message).not.toContain('Other');

    expect((await getNode(A.a1))!.dependencies).toEqual([]);
  });

  it('refuses it through PUT (the MCP add_dependency path) too, and an unknown id', async () => {
    const app = await buildApp();
    const put = (targetNodeId: string) =>
      app.inject({
        method: 'PUT',
        url: `/api/maps/${A.id}/nodes/${A.a1}`,
        headers: { 'x-user': ids.owner },
        payload: { dependencies: [{ targetNodeId, type: 'FS', lag: 0 }] },
      });
    const outside = await put(C.c1);
    expect(outside.statusCode).toBe(400);
    expect(outside.json().error.code).toBe('DEPENDENCY_VALIDATION_ERROR');
    const unknown = await put('00000000-0000-4000-8000-000000000000');
    expect(unknown.statusCode).toBe(400);
    const inside = await put(B.b1);
    expect(inside.statusCode).toBe(200);
    expect((await getNode(A.a1))!.dependencies).toEqual([{ targetNodeId: B.b1, type: 'FS', lag: 0 }]);
  });

  it('accepts a target in the same product, and the cycle check spans both maps', async () => {
    const app = await buildApp();
    const res = await addDep(app, A.id, A.a1, B.b1);
    expect(res.statusCode).toBe(201);
    expect(res.json().dependencies).toEqual([{ targetNodeId: B.b1, type: 'FS', lag: 0 }]);

    const back = await addDep(app, B.id, B.b1, A.a1);
    expect(back.statusCode).toBe(400);
    expect(back.json().error.message).toContain('circular');
  });

  it('the dependent is not pulled until the foreign predecessor is done, then is', async () => {
    const app = await buildApp();
    expect((await addDep(app, A.id, A.a1, B.b1)).statusCode).toBe(201);

    expect((await readyNodes(A.id, { sprint: 'all' })).ready).toEqual([]);
    const refused = await getNextTicket(A.id, 'host:worker-1:default');
    expect(refused.granted).toBe(false);

    await db.update(nodes).set({ status: 'done', percentComplete: 100 }).where(eq(nodes.id, B.b1));

    expect((await readyNodes(A.id, { sprint: 'all' })).ready.map((n) => n.id)).toEqual([A.a1]);
    const granted = await getNextTicket(A.id, 'host:worker-1:default');
    expect(granted.granted).toBe(true);
    expect(granted.ticket?.id).toBe(A.a1);
  });

  it('a deleted foreign predecessor does not block', async () => {
    const app = await buildApp();
    expect((await addDep(app, A.id, A.a1, B.b1)).statusCode).toBe(201);
    await db.update(nodes).set({ deletedAt: new Date() }).where(eq(nodes.id, B.b1));

    expect((await readyNodes(A.id, { sprint: 'all' })).ready.map((n) => n.id)).toEqual([A.a1]);
  });

  it('GET /api/maps/:id names the predecessor to a caller who can view its map, to no one else', async () => {
    const app = await buildApp();
    expect((await addDep(app, A.id, A.a1, B.b1)).statusCode).toBe(201);

    const owner = await app.inject({ method: 'GET', url: `/api/maps/${A.id}`, headers: { 'x-user': ids.owner } });
    expect(owner.statusCode).toBe(200);
    expect(owner.json().foreignPredecessors).toEqual([
      { id: B.b1, mapId: B.id, mapName: 'Backend', text: 'Publish the v2 endpoint', done: false },
    ]);
    // Waiting on it: blocked, the predecessor named in blockedBy.
    const a1 = owner.json().nodes.find((n: { id: string }) => n.id === A.a1);
    expect(a1.isBlocked).toBe(true);
    expect(a1.blockedBy.predecessorIds).toEqual([B.b1]);

    const viewer = await app.inject({ method: 'GET', url: `/api/maps/${A.id}`, headers: { 'x-user': ids.viewer } });
    expect(viewer.statusCode).toBe(200);
    expect(viewer.json().foreignPredecessors).toEqual([{ id: B.b1, mapId: null, mapName: null, text: null, done: false }]);
    expect(JSON.stringify(viewer.json())).not.toContain('Publish the v2 endpoint');
  });

  it('a map that leaves the product keeps the dependency; plan_lint lists it', async () => {
    const app = await buildApp();
    expect((await addDep(app, A.id, A.a1, B.b1)).statusCode).toBe(201);
    await db.update(maps).set({ productId: null }).where(eq(maps.id, B.id));

    expect((await getNode(A.a1))!.dependencies).toHaveLength(1);
    const data = await mapDb.getMap(A.id);
    const out = await buildLintReport(data!, { scope: 'all' }, ids.owner);
    if ('error' in out) throw new Error(out.error);
    const rule = out.report.rules.find((r) => r.ruleId === 'dependency-outside-product')!;
    expect(rule.findings).toHaveLength(1);
    expect(rule.findings[0]).toMatchObject({
      nodeId: A.a1,
      detail: 'depends on a map outside its product: Backend: Publish the v2 endpoint',
    });

    // Saving the node with its stored dependency still works.
    const save = await app.inject({
      method: 'PUT',
      url: `/api/maps/${A.id}/nodes/${A.a1}`,
      headers: { 'x-user': ids.owner },
      payload: { dependencies: [{ targetNodeId: B.b1, type: 'FS', lag: 0 }], text: 'Ship the API client (v2)' },
    });
    expect(save.statusCode).toBe(200);
  });
});
