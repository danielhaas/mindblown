/**
 * Ask writes the docs (Showcase 15) — the real routes plugin, the service
 * stubbed. What the route owns: view to ask for a doc change, admin for
 * the review list and the revert, which service call with which
 * arguments, and error → status.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const MAP = 'mmmm-mmmm';
const state = vi.hoisted(() => ({ perm: {} as Record<string, string | null> }));
const svc = vi.hoisted(() => ({ add: vi.fn(), list: vi.fn(), revert: vi.fn(), listAsks: vi.fn(), getAsk: vi.fn(), getChange: vi.fn(), rate: vi.fn() }));

vi.mock('../../services/readerAsks.js', () => {
  class AskRatingError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    AskRatingError,
    listReaderAsks: (...a: unknown[]) => svc.listAsks(...a),
    getReaderAsk: (...a: unknown[]) => svc.getAsk(...a),
    rateReaderAsk: (...a: unknown[]) => svc.rate(...a),
  };
});
vi.mock('../../db/docChanges.js', () => ({ getDocChange: (...a: unknown[]) => svc.getChange(...a) }));

vi.mock('../../services/askDocs.js', () => {
  class AskDocsError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    AskDocsError,
    addAnswerToDocs: (...a: unknown[]) => svc.add(...a),
    listDocChanges: (...a: unknown[]) => svc.list(...a),
    revertDocChange: (...a: unknown[]) => svc.revert(...a),
  };
});
vi.mock('../../db/permissions.js', () => ({
  getPermission: async (mapId: string) => state.perm[mapId] ?? null,
  hasPermission: (actual: string | null, required: string) => {
    const rank: Record<string, number> = { view: 1, edit: 2, admin: 3 };
    return actual != null && rank[actual] >= rank[required];
  },
}));

import { askDocsRoutes } from '../askDocs.js';
import { AskDocsError } from '../../services/askDocs.js';

let userId: string | undefined = 'u1';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    Object.assign(req, { userId });
  });
  await app.register(askDocsRoutes);
  return app;
}

const base = `/api/maps/${MAP}/showcase`;

beforeEach(() => {
  userId = 'u1';
  state.perm = { [MAP]: 'view' };
  for (const m of Object.values(svc)) m.mockReset();
});

describe('POST /showcase/ask/docs — "Add this to the docs"', () => {
  it('a viewer may ask: the service gets the map, the reader and the body; 201 with the change', async () => {
    const app = await buildApp();
    const change = { id: 'c1', status: 'merged', path: 'docs/api.md' };
    svc.add.mockResolvedValueOnce(change);
    const res = await app.inject({ method: 'POST', url: `${base}/ask/docs`, payload: { question: 'Describe the API' } });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual(change);
    expect(svc.add).toHaveBeenCalledWith(MAP, 'u1', { question: 'Describe the API' });
  });

  it('no access 403, no user 401, a service refusal keeps its status and code', async () => {
    const app = await buildApp();
    state.perm = {};
    expect((await app.inject({ method: 'POST', url: `${base}/ask/docs`, payload: { question: 'x' } })).statusCode).toBe(403);
    state.perm = { [MAP]: 'view' };
    userId = undefined;
    expect((await app.inject({ method: 'POST', url: `${base}/ask/docs`, payload: { question: 'x' } })).statusCode).toBe(401);
    userId = 'u1';
    svc.add.mockRejectedValueOnce(new AskDocsError(429, 'RATE_LIMITED', 'too many'));
    const limited = await app.inject({ method: 'POST', url: `${base}/ask/docs`, payload: { question: 'x' } });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('RATE_LIMITED');
    svc.add.mockRejectedValueOnce(new AskDocsError(409, 'NO_AI', 'no AI'));
    expect((await app.inject({ method: 'POST', url: `${base}/ask/docs`, payload: {} })).statusCode).toBe(409);
    expect(svc.add).toHaveBeenCalledTimes(2);
  });
});

describe('the review list and the revert need admin', () => {
  it('a viewer gets 403 and the service is not called', async () => {
    const app = await buildApp();
    state.perm = { [MAP]: 'edit' };
    expect((await app.inject({ method: 'GET', url: `${base}/doc-changes` })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `${base}/doc-changes/c1/revert` })).statusCode).toBe(403);
    expect(svc.list).not.toHaveBeenCalled();
    expect(svc.revert).not.toHaveBeenCalled();
  });

  it('an admin lists and reverts; a refusal keeps its status', async () => {
    state.perm = { [MAP]: 'admin' };
    const app = await buildApp();
    svc.list.mockResolvedValueOnce([{ id: 'c1' }]);
    const list = await app.inject({ method: 'GET', url: `${base}/doc-changes` });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual({ changes: [{ id: 'c1' }] });
    expect(svc.list).toHaveBeenCalledWith(MAP);

    svc.revert.mockResolvedValueOnce({ id: 'c1', revertPr: { number: 9, url: 'u' } });
    const rev = await app.inject({ method: 'POST', url: `${base}/doc-changes/c1/revert`, payload: { reason: 'wrong page' } });
    expect(rev.statusCode).toBe(200);
    expect(svc.revert).toHaveBeenCalledWith(MAP, 'u1', 'c1', 'wrong page');
    svc.revert.mockRejectedValueOnce(new AskDocsError(409, 'EDITED', 'edited since'));
    const edited = await app.inject({ method: 'POST', url: `${base}/doc-changes/c1/revert` });
    expect(edited.statusCode).toBe(409);
    expect(edited.json().error.code).toBe('EDITED');
  });
});

describe('GET /reader-asks — readers\' questions (#811)', () => {
  it('view is enough; the service scopes the list to the viewer', async () => {
    const app = await buildApp();
    svc.listAsks.mockResolvedValueOnce([{ id: 'a1' }]);
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP}/reader-asks` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ asks: [{ id: 'a1' }] });
    expect(svc.listAsks).toHaveBeenCalledWith(MAP, 'u1');
  });

  it('no access to the map: 403/404 before the service', async () => {
    state.perm = {};
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP}/reader-asks` });
    expect(res.statusCode).toBeGreaterThanOrEqual(403);
    expect(svc.listAsks).not.toHaveBeenCalled();
  });

  it('one Ask comes with its doc change (#814); someone else\'s is a 404', async () => {
    const app = await buildApp();
    svc.getAsk.mockResolvedValueOnce({ id: 'a1', docs: 'added', docChangeId: 'c1' });
    svc.getChange.mockResolvedValueOnce({ id: 'c1', status: 'merged' });
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP}/reader-asks/a1` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: 'a1', docs: 'added', docChangeId: 'c1', docChange: { id: 'c1', status: 'merged' } });
    expect(svc.getAsk).toHaveBeenCalledWith(MAP, 'a1', 'u1');
    expect(svc.getChange).toHaveBeenCalledWith(MAP, 'c1');

    svc.getAsk.mockResolvedValueOnce(null);
    const missing = await app.inject({ method: 'GET', url: `/api/maps/${MAP}/reader-asks/a2` });
    expect(missing.statusCode).toBe(404);
  });
});

describe('POST /reader-asks/:askId/rating — thumbs on an answer (#819)', () => {
  const url = `/api/maps/${MAP}/reader-asks/a1/rating`;

  it('view is enough: the service gets the map, the Ask, the reader, the rating and the note', async () => {
    const app = await buildApp();
    svc.rate.mockResolvedValueOnce({ id: 'a1', rating: 'down', ratingNodeId: 'n1' });
    const res = await app.inject({ method: 'POST', url, payload: { rating: 'down', note: 'Wrong file' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: 'a1', rating: 'down', ratingNodeId: 'n1' });
    expect(svc.rate).toHaveBeenCalledWith(MAP, 'a1', 'u1', { rating: 'down', note: 'Wrong file' });

    svc.rate.mockResolvedValueOnce({ id: 'a1', rating: 'up' });
    await app.inject({ method: 'POST', url, payload: { rating: 'up' } });
    expect(svc.rate).toHaveBeenLastCalledWith(MAP, 'a1', 'u1', { rating: 'up', note: null });
  });

  it('a bad rating is a 400 before the service; someone else\'s Ask keeps the service\'s 404', async () => {
    const app = await buildApp();
    const bad = await app.inject({ method: 'POST', url, payload: { rating: 'meh' } });
    expect(bad.statusCode).toBe(400);
    expect(svc.rate).not.toHaveBeenCalled();

    const { AskRatingError } = await import('../../services/readerAsks.js');
    svc.rate.mockRejectedValueOnce(new AskRatingError(404, 'NOT_FOUND', 'No such question'));
    const missing = await app.inject({ method: 'POST', url, payload: { rating: 'up' } });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('NOT_FOUND');
  });

  it('no access to the map: 403/404 before the service', async () => {
    state.perm = {};
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url, payload: { rating: 'up' } });
    expect(res.statusCode).toBeGreaterThanOrEqual(403);
    expect(svc.rate).not.toHaveBeenCalled();
  });
});
