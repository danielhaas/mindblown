/**
 * Docs PRs waiting for a person — the real routes plugin, the service
 * stubbed. What the route owns: 401 without a user, the map guard (view
 * for the wiki marker, edit to merge or close), the PR number passed as a
 * number, that merging needs a web session while closing does not, and
 * error → status.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const MAP = 'mmmm-mmmm';
const state = vi.hoisted(() => ({ perm: {} as Record<string, string | null> }));
const svc = vi.hoisted(() => ({ list: vi.fn(), waiting: vi.fn(), merge: vi.fn(), close: vi.fn() }));

vi.mock('../../services/docPrInbox.js', () => ({
  listWaitingDocPrs: (...a: unknown[]) => svc.list(...a),
  listWaitingDocChanges: (...a: unknown[]) => svc.waiting(...a),
  mergeDocPr: (...a: unknown[]) => svc.merge(...a),
  closeDocPr: (...a: unknown[]) => svc.close(...a),
}));
vi.mock('../../db/permissions.js', () => ({
  getPermission: async (mapId: string) => state.perm[mapId] ?? null,
  hasPermission: (actual: string | null, required: string) => {
    const rank: Record<string, number> = { view: 1, edit: 2, admin: 3 };
    return actual != null && rank[actual] >= rank[required];
  },
}));

import { docPrRoutes } from '../docPrs.js';

let userId: string | undefined = 'u1';
let auth: { authSource: 'jwt' | 'api-key'; actor?: 'person' | 'agent' } = { authSource: 'jwt' };

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    Object.assign(req, { userId, ...auth });
  });
  await app.register(docPrRoutes);
  return app;
}

const pr = { number: 3, url: 'https://github.com/o/r/pull/3' };

beforeEach(() => {
  userId = 'u1';
  auth = { authSource: 'jwt' };
  state.perm = { [MAP]: 'edit' };
  svc.list.mockReset().mockResolvedValue([{ mapId: MAP, mapName: 'Navy', pr, changes: [], reasons: ['x'], createdAt: 'x', canDecide: true }]);
  svc.waiting.mockReset().mockResolvedValue([{ id: 'c1', path: 'docs/a.md', source: 'wrong', quote: 'q', pr }]);
  svc.merge.mockReset().mockResolvedValue({ status: 'merged', pr });
  svc.close.mockReset().mockResolvedValue({ status: 'closed', pr });
});

describe('GET /api/doc-prs', () => {
  it('lists for the reader across maps; 401 without a user', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/api/doc-prs' });
    expect(res.statusCode).toBe(200);
    expect(res.json().items[0].pr).toEqual(pr);
    expect(svc.list).toHaveBeenCalledWith('u1');
    userId = undefined;
    expect((await app.inject({ method: 'GET', url: '/api/doc-prs' })).statusCode).toBe(401);
  });
});

describe('GET /api/maps/:id/docs/waiting-changes', () => {
  it('view is enough; no access is a 403', async () => {
    const app = await buildApp();
    state.perm = { [MAP]: 'view' };
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP}/docs/waiting-changes` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ items: [{ id: 'c1', path: 'docs/a.md', source: 'wrong', quote: 'q', pr }] });
    expect(svc.waiting).toHaveBeenCalledWith(MAP, 'u1');
    state.perm = {};
    expect((await app.inject({ method: 'GET', url: `/api/maps/${MAP}/docs/waiting-changes` })).statusCode).toBe(403);
  });
});

describe('POST /api/maps/:id/doc-prs/:prNumber/{merge,close}', () => {
  it('an editor merges and closes; the PR number reaches the service as a number', async () => {
    const app = await buildApp();
    const merged = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/doc-prs/3/merge` });
    expect(merged.statusCode).toBe(200);
    expect(merged.json()).toEqual({ status: 'merged', pr });
    expect(svc.merge).toHaveBeenCalledWith(MAP, 'u1', 3);
    const closed = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/doc-prs/3/close` });
    expect(closed.statusCode).toBe(200);
    expect(svc.close).toHaveBeenCalledWith(MAP, 'u1', 3);
  });

  it('a viewer gets 403 and the service is not called', async () => {
    const app = await buildApp();
    state.perm = { [MAP]: 'view' };
    expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/doc-prs/3/merge` })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/doc-prs/3/close` })).statusCode).toBe(403);
    expect(svc.merge).not.toHaveBeenCalled();
    expect(svc.close).not.toHaveBeenCalled();
  });

  it('merging needs a web session (an API key or agent token gets 403); closing does not', async () => {
    const app = await buildApp();
    auth = { authSource: 'api-key' };
    const res = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/doc-prs/3/merge` });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('APPROVAL_NEEDS_SESSION');
    auth = { authSource: 'jwt', actor: 'agent' };
    expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/doc-prs/3/merge` })).statusCode).toBe(403);
    expect(svc.merge).not.toHaveBeenCalled();
    expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/doc-prs/3/close` })).statusCode).toBe(200);
  });

  it('a service refusal keeps its status and code; no user is a 401', async () => {
    const app = await buildApp();
    svc.merge.mockResolvedValueOnce({ status: 409, code: 'MERGE_REFUSED', message: 'Not merged: head moved' });
    const res = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/doc-prs/3/merge` });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual({ code: 'MERGE_REFUSED', message: 'Not merged: head moved' });
    svc.close.mockResolvedValueOnce({ status: 404, code: 'NOT_FOUND', message: 'No docs PR #9 on this map' });
    expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/doc-prs/9/close` })).statusCode).toBe(404);
    userId = undefined;
    expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/doc-prs/3/close` })).statusCode).toBe(401);
  });
});
