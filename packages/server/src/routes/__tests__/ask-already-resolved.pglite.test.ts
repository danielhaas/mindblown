/**
 * Answering a blocker ask whose PR closed meanwhile (blocker-4a383f14,
 * 19.12.2026): a plain "already resolved", not a 404 — through the real
 * routes and the in-app chat backend, on PGlite. A truly unknown id stays 404.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
const broadcast = vi.hoisted(() => vi.fn());
vi.mock('../../ws.js', () => ({ broadcast }));

import { db } from '../../db/connection.js';
import { asks, fleets, maps, nodes, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { createChatBackend } from '../../ai/backend.js';
import { asksRoutes } from '../asks.js';

let app: FastifyInstance;
let userId: string;
let fleetId: string;
let mapId: string;
let nodeId: string;

beforeEach(async () => {
  await truncateAll(db);
  broadcast.mockClear();
  const [user] = await db.insert(users).values({ email: 'dan@example.com', name: 'Dan Haas' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: user.id }).returning();
  const [fleet] = await db.insert(fleets).values({ name: 'F', ownerId: user.id }).returning();
  const [map] = await db.insert(maps).values({ workspaceId: ws.id, name: 'Loke-Support', createdBy: user.id, fleetId: fleet.id }).returning();
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: 'root', createdBy: user.id }).returning();
  await db.update(maps).set({ rootNodeId: root.id }).where(eq(maps.id, map.id));
  const [n] = await db
    .insert(nodes)
    .values({
      mapId: map.id,
      parentId: root.id,
      text: 'Fix the login',
      createdBy: user.id,
      status: 'done',
      blockedReason: 'Fleet worker: CI failed on PR #791.',
      externalLinks: [{ provider: 'github', externalId: 'o/r#791', url: 'https://github.com/o/r/pull/791', syncEnabled: false, lastSyncedAt: null, isPullRequest: true, state: 'closed' }],
    })
    .returning();
  [userId, fleetId, mapId, nodeId] = [user.id, fleet.id, map.id, n.id];
  app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    Object.assign(req, { userId });
  });
  await app.register(asksRoutes);
});
afterEach(() => app.close());

const post = (base: string, askId: string) =>
  app.inject({ method: 'POST', url: `${base}/asks/${askId}/answer`, payload: { action: 'answered', decision: 'close it, duplicate', by: 'Dan' } });
const resolved = {
  alreadyResolved: expect.stringMatching(/^PR #791 is closed and the ticket is "Done"/),
  ok: true,
  ask: null,
  plan: null,
  node: null,
};

describe('answering a blocker ask whose PR is closed', () => {
  it('map route, fleet route and chat backend: already resolved, nothing written', async () => {
    const [before] = await db.select().from(nodes).where(eq(nodes.id, nodeId));
    for (const base of [`/api/maps/${mapId}`, `/api/fleets/${fleetId}`]) {
      const res = await post(base, `blocker-${nodeId}`);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual(resolved);
    }
    expect(await createChatBackend(userId).answerAsk(mapId, `blocker-${nodeId}`, { action: 'obsolete' })).toEqual(resolved);

    expect(await db.select().from(nodes).where(eq(nodes.id, nodeId))).toEqual([before]);
    expect(await db.select().from(asks)).toEqual([]);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('an unknown id stays 404 — no such node, or no such ask', async () => {
    for (const askId of ['blocker-00000000-0000-4000-8000-000000000000', 'q-unknown']) {
      for (const base of [`/api/maps/${mapId}`, `/api/fleets/${fleetId}`]) {
        const res = await post(base, askId);
        expect(res.statusCode).toBe(404);
        expect(res.json().error.code).toBe('ASK_NOT_FOUND');
      }
    }
  });

  it('while the ticket is open and blocked the answer is written as ever', async () => {
    await db.update(nodes).set({ status: 'todo' }).where(eq(nodes.id, nodeId));
    const res = await post(`/api/maps/${mapId}`, `blocker-${nodeId}`);
    expect(res.statusCode).toBe(200);
    expect(res.json().ask).toMatchObject({ status: 'answered', answeredBy: 'Dan' });
    expect(res.json().alreadyResolved).toBeUndefined();
  });
});
