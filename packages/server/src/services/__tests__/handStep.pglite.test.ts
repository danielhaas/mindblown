/**
 * Handing a person's step to a map member (Delegate 1/3), on a real Postgres
 * (PGlite), through the real routes: routed, assigned, in the ledger — and
 * still open, because the row is derived on every read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { and, eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
const ws = vi.hoisted(() => ({ broadcast: vi.fn() }));
vi.mock('../../ws.js', () => ws);

import { db } from '../../db/connection.js';
import { asks, fleets, mapPermissions, maps, nodes, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { createChatBackend } from '../../ai/backend.js';
import { asksRoutes } from '../../routes/asks.js';
import { asksForMe, pendingRoutedAsks, routeAsk, unrouteAsk } from '../askRouting.js';
import { inbox } from '../asksInbox.js';

let s: { owner: string; reader: string; third: string; fleetId: string; mapId: string; steps: string[] };
let app: FastifyInstance;
let as: string;

const stepId = (i: number) => `step-${s.steps[i]}`;
const open = async () => (await inbox({ fleetId: s.fleetId, mapId: s.mapId }, { status: 'open' }, true)).items.filter((r) => r.ask.id.startsWith('step-'));
const routedTo = async (i: number) => (await open()).find((r) => r.ask.id === stepId(i))?.route?.userId;
const node = async (i: number) => (await db.select().from(nodes).where(eq(nodes.id, s.steps[i])))[0];
const ledger = async (i: number) => (await db.select().from(asks).where(and(eq(asks.mapId, s.mapId), eq(asks.askId, stepId(i)))))[0];

beforeEach(async () => {
  await truncateAll(db);
  vi.clearAllMocks();
  const [owner, reader, third] = await db
    .insert(users)
    .values([
      { email: 'owner@example.com', name: 'Olga Owner' },
      { email: 'vera@example.com', name: 'Vera Viewer' },
      { email: 'otto@example.com', name: 'Otto Other' },
    ])
    .returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: owner.id }).returning();
  const [fleet] = await db.insert(fleets).values({ name: 'F', ownerId: owner.id }).returning();
  const [map] = await db.insert(maps).values({ workspaceId: w.id, name: 'Harbour', createdBy: owner.id, fleetId: fleet.id }).returning();
  await db.insert(mapPermissions).values([
    { mapId: map.id, userId: owner.id, permission: 'admin' },
    { mapId: map.id, userId: reader.id, permission: 'view' },
    { mapId: map.id, userId: third.id, permission: 'edit' },
  ]);
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: 'root', createdBy: owner.id }).returning();
  await db.update(maps).set({ rootNodeId: root.id }).where(eq(maps.id, map.id));
  const steps = await db
    .insert(nodes)
    .values(['Bench test', 'Sign the form', 'Order parts'].map((text) => ({ mapId: map.id, parentId: root.id, text, createdBy: owner.id, status: 'todo', tags: ['needs-human'] })))
    .returning();
  s = { owner: owner.id, reader: reader.id, third: third.id, fleetId: fleet.id, mapId: map.id, steps: steps.map((n) => n.id) };
  as = s.owner;
  app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    Object.assign(req, { userId: as });
  });
  await app.register(asksRoutes);
});
afterEach(() => app.close());

describe('routing a step ask', () => {
  it('routes, assigns and records delegate; the step stays open on every read and waits in their digest', async () => {
    expect(await routeAsk(s.owner, s.mapId, stepId(0), { userId: s.reader })).toMatchObject({ userId: s.reader, userName: 'Vera Viewer' });
    expect((await node(0)).assigneeIds).toEqual([s.reader]);
    expect(await ledger(0)).toMatchObject({ status: 'delegated', answeredBy: 'Olga', answer: { action: 'delegate', delegateTo: 'Vera Viewer' } });
    for (let i = 0; i < 2; i++) expect(await routedTo(0)).toBe(s.reader);
    expect(await open()).toHaveLength(3);
    expect((await asksForMe(s.reader, s.mapId)).map((a) => [a.askId, a.forMe])).toEqual([[stepId(0), true]]);
    expect((await pendingRoutedAsks(s.reader)).map((p) => p.route.askId)).toEqual([stepId(0)]);
    expect(ws.broadcast).toHaveBeenCalledWith(s.mapId, expect.objectContaining({ type: 'node:updated', nodeId: s.steps[0], fields: ['assigneeIds'] }));
  });

  it('a new person takes the place of the last one; other assignees stay; taking back undoes route, assignment and ledger', async () => {
    await db.update(nodes).set({ assigneeIds: [s.owner] }).where(eq(nodes.id, s.steps[0]));
    await routeAsk(s.owner, s.mapId, stepId(0), { userId: s.reader });
    await routeAsk(s.owner, s.mapId, stepId(0), { userId: s.third });
    expect((await node(0)).assigneeIds).toEqual([s.third, s.owner]);
    expect(await unrouteAsk(s.owner, s.mapId, stepId(0))).toBe(true);
    expect((await node(0)).assigneeIds).toEqual([s.owner]);
    expect(await ledger(0)).toBeUndefined();
    expect(await routedTo(0)).toBeUndefined();
    expect(await open()).toHaveLength(3);
  });

  it('opened to anyone after a hand-off: nobody is assigned, still open', async () => {
    await routeAsk(s.owner, s.mapId, stepId(0), { userId: s.reader });
    await routeAsk(s.owner, s.mapId, stepId(0), { anyone: true });
    expect((await node(0)).assigneeIds).toEqual([]);
    expect(await ledger(0)).toBeUndefined();
    expect(await open()).toHaveLength(3);
  });

  it('a step whose predecessor is open is "not yet" (Delegate 2/3): outside the counts, handed without a notice, in their digest once the predecessor is done', async () => {
    const [lab] = await db.insert(nodes).values({ mapId: s.mapId, text: 'Lab check stage A', createdBy: s.owner, status: 'todo' }).returning();
    await db.update(nodes).set({ dependencies: [{ targetNodeId: lab.id, type: 'FS', lag: 0 }] }).where(eq(nodes.id, s.steps[0]));

    expect((await open()).map((r) => r.ask.id)).not.toContain(stepId(0));
    const listed = (await app.inject({ method: 'GET', url: `/api/maps/${s.mapId}/asks?notYet=1` })).json();
    expect(listed.counts).toMatchObject({ total: 2, notYet: 1 });
    expect(listed.items.find((r: { ask: { id: string } }) => r.ask.id === stepId(0)).ask.waitingFor).toEqual([{ nodeId: lab.id, title: 'Lab check stage A', mapId: null }]);

    // Handed while not due: routed and assigned, but nothing to hear about yet.
    expect(await routeAsk(s.owner, s.mapId, stepId(0), { userId: s.reader })).toMatchObject({ userId: s.reader });
    expect((await node(0)).assigneeIds).toEqual([s.reader]);
    expect(await pendingRoutedAsks(s.reader)).toEqual([]);

    await db.update(nodes).set({ status: 'done', percentComplete: 100 }).where(eq(nodes.id, lab.id));
    expect((await open()).map((r) => r.ask.id)).toContain(stepId(0));
    expect((await pendingRoutedAsks(s.reader)).map((p) => p.route.askId)).toEqual([stepId(0)]);
  });

  it('delegated to a name without a route: hidden as before', async () => {
    await app.inject({ method: 'POST', url: `/api/maps/${s.mapId}/asks/${stepId(0)}/answer`, payload: { action: 'delegate', delegateTo: 'A supplier' } });
    expect(await open()).toHaveLength(2);
  });

  it('one step, then two more, over the API and the chat backend; the view-only member closes them with Done', async () => {
    const one = await app.inject({ method: 'PUT', url: `/api/maps/${s.mapId}/asks/${stepId(0)}/route`, payload: { userId: s.reader } });
    expect(one.statusCode).toBe(200);
    const agent = createChatBackend(s.owner);
    for (const i of [1, 2]) expect(await agent.routeAsk(s.mapId, stepId(i), { to: 'Vera Viewer' })).toMatchObject({ userId: s.reader });

    as = s.reader;
    const seen = await app.inject({ method: 'GET', url: `/api/maps/${s.mapId}/asks` });
    expect(seen.json().items.filter((r: { route?: { userId: string } }) => r.route?.userId === s.reader)).toHaveLength(3);
    const done = await app.inject({ method: 'POST', url: `/api/maps/${s.mapId}/asks/${stepId(0)}/answer`, payload: { action: 'answered', decision: 'Done', by: 'x' } });
    expect(done.statusCode).toBe(200);
    expect(done.json()).toMatchObject({ ok: true, ask: { status: 'answered', answeredBy: 'Vera Viewer' } });
    expect(await node(0)).toMatchObject({ status: 'done', percentComplete: 100 });
    // Taking back is the editors' call.
    expect((await app.inject({ method: 'DELETE', url: `/api/maps/${s.mapId}/asks/${stepId(1)}/route` })).statusCode).toBe(403);

    expect((await open()).map((r) => r.ask.id).sort()).toEqual([stepId(1), stepId(2)].sort());
    expect(await agent.unrouteAsk(s.mapId, stepId(1))).toEqual({ removed: true });
    expect(await routedTo(1)).toBeUndefined();
    expect(await routedTo(2)).toBe(s.reader);
  });
});
