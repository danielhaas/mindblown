/**
 * Proposal abuse controls through the real proposal routes and the real
 * service on PGlite (only db/connection, ws and the Slack fan-out are
 * stubbed): the status codes a client sees — 429 over the rate limit,
 * 409 on a self +1, 409 on a +1 to a decided proposal, 404 for spam to a
 * reader — and the batch decide.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn(), broadcastPerViewer: vi.fn(), connectedUserIds: () => [] }));
vi.mock('../../services/slackChannel.js', () => ({ slackChannelDecided: vi.fn(async () => {}) }));
vi.mock('../../services/proposalLoop.js', () => ({ notifyDecision: vi.fn(async () => true) }));

import { db } from '../../db/connection.js';
import { mapPermissions, maps, nodes, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { proposalRoutes } from '../proposals.js';

let app: FastifyInstance;
let as: string | undefined;
let owner: string;
let reader: string;
let other: string;
let mapId: string;

beforeAll(async () => {
  app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    Object.assign(req, { userId: as, authSource: 'jwt' });
  });
  await app.register(proposalRoutes);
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
  await db.insert(nodes).values({ mapId: m.id, text: 'Navy', createdBy: o.id });
  owner = o.id;
  reader = r.id;
  other = x.id;
  mapId = m.id;
});

async function post(user: string, url: string, payload?: object) {
  as = user;
  return app.inject({ method: 'POST', url, ...(payload ? { payload } : {}) });
}
const file = (user: string, title: string) => post(user, `/api/maps/${mapId}/proposals`, { kind: 'addition', title });

describe('proposal routes — abuse controls (real routes, PGlite)', () => {
  it('429 once a reader filed 10 proposals in the hour, with a clear message', async () => {
    for (const w of ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet']) {
      expect((await file(reader, `Feature ${w}`)).statusCode).toBe(201);
    }
    const res = await file(reader, 'Feature kilo');
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toMatchObject({ code: 'RATE_LIMITED' });
    expect(res.json().error.message).toContain('10 proposals an hour and 30 a day');
  });

  it('409 on a self +1, on "+1 instead" too; another reader may +1', async () => {
    const id = (await file(reader, 'Calendar export')).json().nodeId as string;
    const self = await post(reader, `/api/maps/${mapId}/proposals/${id}/support`);
    expect(self.statusCode).toBe(409);
    expect(self.json().error.code).toBe('SELF_SUPPORT');
    expect((await post(reader, `/api/maps/${mapId}/proposals/plus-one`, { nodeId: id })).statusCode).toBe(409);
    expect((await post(other, `/api/maps/${mapId}/proposals/${id}/support`)).statusCode).toBe(200);
  });

  it('a decided proposal takes no +1: 409; comments only on an accepted one', async () => {
    const declined = (await file(reader, 'Calendar export')).json().nodeId as string;
    const accepted = (await file(reader, 'Spreadsheet import')).json().nodeId as string;
    expect((await post(owner, `/api/maps/${mapId}/proposals/${declined}/decide`, { decision: 'decline', reason: 'Out of scope' })).statusCode).toBe(200);
    expect((await post(owner, `/api/maps/${mapId}/proposals/${accepted}/decide`, { decision: 'accept' })).statusCode).toBe(200);
    const plus = await post(other, `/api/maps/${mapId}/proposals/${declined}/support`);
    expect(plus.statusCode).toBe(409);
    expect(plus.json().error.code).toBe('DECIDED');
    expect((await post(other, `/api/maps/${mapId}/proposals/${accepted}/support`)).statusCode).toBe(409);
    expect((await post(other, `/api/maps/${mapId}/proposals/${declined}/comments`, { text: 'Why?' })).statusCode).toBe(409);
    expect((await post(other, `/api/maps/${mapId}/proposals/${accepted}/comments`, { text: 'Great' })).statusCode).toBe(201);
  });

  it('a near-identical title from the same person: 409; junk: 400', async () => {
    expect((await file(reader, 'Dark mode v1')).statusCode).toBe(201);
    const dup = await file(reader, 'Dark mode v2');
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe('DUPLICATE_PROPOSAL');
    const junk = await file(reader, 'asdf asdf test test 123');
    expect(junk.statusCode).toBe(400);
    expect(junk.json().error.code).toBe('UNCLEAR_REQUEST');
  });

  it('batch spam: hidden from readers (404, not listed), listed for the owner', async () => {
    const ids = [(await file(reader, 'Feature alpha')).json().nodeId, (await file(reader, 'Feature bravo')).json().nodeId] as string[];
    const res = await post(owner, `/api/maps/${mapId}/proposals/decide-batch`, { nodeIds: ids, decision: 'spam' });
    expect(res.statusCode).toBe(200);
    expect(res.json().decided).toHaveLength(2);
    as = other;
    expect((await app.inject({ method: 'GET', url: `/api/maps/${mapId}/proposals/${ids[0]}` })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/maps/${mapId}/proposals` })).json().items).toEqual([]);
    as = owner;
    expect((await app.inject({ method: 'GET', url: `/api/maps/${mapId}/proposals` })).json().items).toHaveLength(2);
    expect((await post(reader, `/api/maps/${mapId}/proposals/decide-batch`, { nodeIds: ids, decision: 'spam' })).statusCode).toBe(403);
  });
});
