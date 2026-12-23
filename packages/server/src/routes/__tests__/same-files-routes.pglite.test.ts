/**
 * Same files (23.12.2026) through the real REST routes on PGlite: the map
 * switch `holdSameFiles` (on by default, a boolean or 400), a node's
 * `scopesSource` round trip (an AI draft, cleared by a person's scopes),
 * and ready_nodes' "waits for" list.
 */
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));

import { db } from '../../db/connection.js';
import { maps, nodes, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { mapRoutes } from '../maps.js';
import { nodeRoutes } from '../nodes.js';
import { orchestrationRoutes } from '../orchestration.js';

let app: FastifyInstance;
let owner: string;
let mapId: string;
let rootId: string;

beforeAll(async () => {
  app = Fastify({ logger: false });
  app.addHook('onRequest', async (req) => {
    Object.assign(req, { userId: req.headers['x-user'] });
  });
  await app.register(mapRoutes);
  await app.register(nodeRoutes);
  await app.register(orchestrationRoutes);
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  await truncateAll(db);
  const [o] = await db.insert(users).values({ email: 'o@test.invalid', name: 'Owner' }).returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: o.id }).returning();
  const [m] = await db.insert(maps).values({ name: 'MindBlown', createdBy: o.id, workspaceId: w.id, maxActiveClaims: 3 }).returning();
  const [r] = await db.insert(nodes).values({ mapId: m.id, text: 'MindBlown', createdBy: o.id }).returning();
  owner = o.id;
  mapId = m.id;
  rootId = r.id;
});

const call = (method: 'GET' | 'PUT' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api/maps/${mapId}${url}`, headers: { 'x-user': owner }, ...(payload !== undefined ? { payload: payload as object } : {}) });

describe('same files over REST', () => {
  it('holdSameFiles: on by default, a boolean, and switched off it stays off', async () => {
    expect((await call('GET', '')).json().map.holdSameFiles).toBe(true);
    expect((await call('PUT', '', { holdSameFiles: 'no' })).statusCode).toBe(400);
    const off = await call('PUT', '', { holdSameFiles: false });
    expect(off.statusCode).toBe(200);
    expect((await call('GET', '')).json().map.holdSameFiles).toBe(false);
  });

  it("scopesSource round trip: an AI draft on create, cleared when a person writes the scopes", async () => {
    const created = await call('POST', '/nodes', { parentId: rootId, text: 'Wiki pages sort themselves', scopes: ['packages/server/src/services/wikiTopicSort.ts'], scopesSource: 'ai' });
    expect(created.statusCode).toBe(201);
    const node = created.json().node ?? created.json();
    expect(node).toMatchObject({ scopes: ['packages/server/src/services/wikiTopicSort.ts'], scopesSource: 'ai' });
    const edited = await call('PUT', `/nodes/${node.id}`, { scopes: ['packages/mindmap/src/DocsView.tsx'] });
    expect(edited.statusCode).toBe(200);
    const after = (await call('GET', '')).json().nodes.find((n: { id: string }) => n.id === node.id);
    expect(after).toMatchObject({ scopes: ['packages/mindmap/src/DocsView.tsx'], scopesSource: null });
  });

  it('ready_nodes lists a leaf on the same files as work in flight, with what it waits for', async () => {
    const approval = { state: 'approved' };
    const old = new Date('2026-12-20T00:00:00Z');
    const [a] = await db.insert(nodes).values({ mapId, parentId: rootId, text: 'Wiki sorting', createdBy: owner, status: 'in_progress', approval, claimedBySession: 'w1', claimedAt: new Date(), scopes: ['packages/mindmap/src/DocsView.tsx'], createdAt: old }).returning();
    const [b] = await db.insert(nodes).values({ mapId, parentId: rootId, text: 'Wiki setup', createdBy: owner, status: 'todo', approval, description: 'Propose the structure.', scopes: ['packages/mindmap/src/DocsView.tsx'], createdAt: old }).returning();
    const res = await call('GET', '/nodes/ready?sprint=all');
    expect(res.statusCode).toBe(200);
    expect(res.json().ready).toEqual([]);
    expect(res.json().sameFiles).toEqual([
      { id: b.id, text: 'Wiki setup', reason: 'waits for "Wiki sorting": same files (packages/mindmap/src/DocsView.tsx)', waitsFor: { id: a.id, text: 'Wiki sorting' }, areas: ['packages/mindmap/src/DocsView.tsx'] },
    ]);
  });
});
