/**
 * Spam proposals in the node reads, through the real map, node and board
 * routes on PGlite (only db/connection, ws and the decision fan-out are
 * stubbed): a proposal an editor marked spam (node_proposals.spam_at) is
 * gone for a view user — map, single node, board, export, schedule — and
 * there for an editor; a plain node tagged `spam` (a mirrored GitHub
 * label) stays visible to everyone.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn(), broadcastPerViewer: vi.fn(), connectedUserIds: () => [] }));
vi.mock('../../services/slackChannel.js', () => ({ slackChannelDecided: vi.fn(async () => {}) }));
vi.mock('../../services/proposalLoop.js', () => ({ notifyDecision: vi.fn(async () => true) }));

import { db } from '../../db/connection.js';
import { mapPermissions, maps, nodes, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { decideProposal, propose } from '../../services/proposals.js';
import { mapRoutes } from '../maps.js';
import { nodeRoutes } from '../nodes.js';
import { boardRoutes } from '../board.js';

let app: FastifyInstance;
let as: string | undefined;
let owner: string;
let reader: string;
let other: string;
let mapId: string;
let spamId: string;
let labelledId: string;

beforeAll(async () => {
  app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    Object.assign(req, { userId: as, authSource: 'jwt' });
  });
  await app.register(mapRoutes);
  await app.register(nodeRoutes);
  await app.register(boardRoutes);
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  await truncateAll(db);
  const [o] = await db.insert(users).values({ email: 'o@test.invalid', name: 'Owner' }).returning();
  const [r] = await db.insert(users).values({ email: 'r@test.invalid', name: 'Noisy' }).returning();
  const [x] = await db.insert(users).values({ email: 'x@test.invalid', name: 'Ida' }).returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: o.id }).returning();
  const [m] = await db.insert(maps).values({ name: 'Navy', createdBy: o.id, workspaceId: w.id }).returning();
  await db.insert(mapPermissions).values([
    { mapId: m.id, userId: o.id, permission: 'admin' },
    { mapId: m.id, userId: r.id, permission: 'view' },
    { mapId: m.id, userId: x.id, permission: 'view' },
  ]);
  const [root] = await db.insert(nodes).values({ mapId: m.id, text: 'Navy', createdBy: o.id }).returning();
  await db.update(maps).set({ rootNodeId: root.id }).where(eq(maps.id, m.id));
  owner = o.id;
  reader = r.id;
  other = x.id;
  mapId = m.id;

  const p = await propose(mapId, reader, { kind: 'addition', title: 'Buy cheap watches online' });
  if ('code' in p && 'status' in p) throw new Error(p.message);
  const decided = await decideProposal(mapId, p.nodeId, owner, { decision: 'spam' });
  if ('code' in decided) throw new Error(decided.message);
  spamId = p.nodeId;
  const [labelled] = await db
    .insert(nodes)
    .values({ mapId, parentId: root.id, text: 'Login form posts twice', tags: ['spam'], createdBy: owner })
    .returning();
  labelledId = labelled.id;
});

async function get(user: string, url: string) {
  as = user;
  return app.inject({ method: 'GET', url });
}

describe('spam proposals in the node reads', () => {
  it('GET /api/maps/:id: gone for a view user and its proposer, there for an editor; a `spam`-labelled ticket stays', async () => {
    for (const viewer of [other, reader]) {
      const res = await get(viewer, `/api/maps/${mapId}`);
      expect(res.statusCode).toBe(200);
      const ids = (res.json() as { nodes: Array<{ id: string }> }).nodes.map((n) => n.id);
      expect(ids).not.toContain(spamId);
      expect(ids).toContain(labelledId);
    }
    const ids = ((await get(owner, `/api/maps/${mapId}`)).json() as { nodes: Array<{ id: string }> }).nodes.map((n) => n.id);
    expect(ids).toEqual(expect.arrayContaining([spamId, labelledId]));
  });

  it('GET /api/maps/:id/nodes/:nodeId: 404 for a view user, 200 for an editor; the labelled ticket 200', async () => {
    expect((await get(other, `/api/maps/${mapId}/nodes/${spamId}`)).statusCode).toBe(404);
    expect((await get(other, `/api/maps/${mapId}/nodes/${labelledId}`)).statusCode).toBe(200);
    expect((await get(owner, `/api/maps/${mapId}/nodes/${spamId}`)).statusCode).toBe(200);
  });

  it('export, schedule and board summary leave it out for a view user', async () => {
    const md = await get(other, `/api/maps/${mapId}/export.md?detail=full`);
    expect(md.statusCode).toBe(200);
    expect(md.body).not.toContain(spamId);
    expect(md.body).not.toContain('cheap watches');
    const schedule = await get(other, `/api/maps/${mapId}/schedule`);
    expect(schedule.statusCode).toBe(200);
    expect(schedule.body).not.toContain(spamId);
    expect(schedule.body).toContain(labelledId);
    const board = await get(other, `/api/maps/${mapId}/board-summary`);
    expect(board.statusCode).toBe(200);
    expect(board.body).not.toContain(spamId);
    // An editor's schedule still has it.
    expect((await get(owner, `/api/maps/${mapId}/schedule`)).body).toContain(spamId);
  });
});
