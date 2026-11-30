/**
 * Setup suggestion routes (#723) mounted for real; the service below them
 * is mocked. Pins what the routes own: the map guard (view is enough),
 * parsing the choice, which service call each makes, errors → status.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const s = vi.hoisted(() => ({
  perm: 'view' as string | null,
  listSuggestions: vi.fn(async (_u: string, _scope?: { mapId?: string }) => ({ items: [] as unknown[] })),
  dismissSuggestion: vi.fn(async (_u: string, _m: string, _k: string, choice: string): Promise<unknown> => ({ ok: true, choice, until: null })),
  actOnSuggestion: vi.fn(async (_u: string, _m: string, _k: string): Promise<unknown> => ({ changed: 'done', open: null })),
  noteForecastRead: vi.fn(),
  broadcast: vi.fn(),
}));

vi.mock('../../db/permissions.js', () => ({
  getPermission: async () => s.perm,
  hasPermission: (perm: string | null, level: string) => {
    const rank: Record<string, number> = { view: 1, edit: 2, admin: 3 };
    return !!perm && rank[perm] >= rank[level];
  },
}));
vi.mock('../../services/setupSuggestions.js', () => ({
  listSuggestions: s.listSuggestions,
  dismissSuggestion: s.dismissSuggestion,
  actOnSuggestion: s.actOnSuggestion,
  noteForecastRead: s.noteForecastRead,
}));
vi.mock('../../ws.js', () => ({ broadcast: s.broadcast }));

import { setupSuggestionRoutes } from '../setupSuggestions.js';

async function buildApp(userId: string | null = 'u1'): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('onRequest', async (req) => {
    if (userId) req.userId = userId;
  });
  await app.register(setupSuggestionRoutes);
  return app;
}

beforeEach(() => {
  s.perm = 'view';
  for (const f of [s.listSuggestions, s.dismissSuggestion, s.actOnSuggestion, s.noteForecastRead, s.broadcast]) f.mockClear();
});

describe('GET suggestions', () => {
  it("lists the caller's own, on one map or every map", async () => {
    const app = await buildApp();
    expect((await app.inject({ method: 'GET', url: '/api/maps/m1/suggestions' })).statusCode).toBe(200);
    expect(s.listSuggestions).toHaveBeenLastCalledWith('u1', { mapId: 'm1' });
    expect((await app.inject({ method: 'GET', url: '/api/me/suggestions' })).statusCode).toBe(200);
    expect(s.listSuggestions).toHaveBeenLastCalledWith('u1');
  });

  it('401 without a session; 403 without access to the map', async () => {
    expect((await (await buildApp(null)).inject({ method: 'GET', url: '/api/me/suggestions' })).statusCode).toBe(401);
    s.perm = null;
    expect((await (await buildApp()).inject({ method: 'GET', url: '/api/maps/m1/suggestions' })).statusCode).toBe(403);
    expect(s.listSuggestions).not.toHaveBeenCalled();
  });
});

describe('POST dismiss', () => {
  it('a viewer may dismiss their own; the key is decoded', async () => {
    const app = await buildApp();
    const r = await app.inject({ method: 'POST', url: `/api/maps/m1/suggestions/${encodeURIComponent('parked-question:n1')}/dismiss`, payload: { choice: 'never' } });
    expect(r.statusCode).toBe(200);
    expect(s.dismissSuggestion).toHaveBeenCalledWith('u1', 'm1', 'parked-question:n1', 'never');
  });

  it('400 for any other choice', async () => {
    const r = await (await buildApp()).inject({ method: 'POST', url: '/api/maps/m1/suggestions/slack-link/dismiss', payload: { choice: 'later' } });
    expect(r.statusCode).toBe(400);
    expect(s.dismissSuggestion).not.toHaveBeenCalled();
  });

  it("maps the service's error to its status", async () => {
    s.dismissSuggestion.mockResolvedValueOnce({ status: 404, code: 'SUGGESTION_NOT_FOUND', message: 'no' });
    const r = await (await buildApp()).inject({ method: 'POST', url: '/api/maps/m1/suggestions/x/dismiss', payload: { choice: 'not-now' } });
    expect(r.statusCode).toBe(404);
    expect(r.json().error.code).toBe('SUGGESTION_NOT_FOUND');
  });
});

describe('POST act', () => {
  it('runs Set it up and answers what changed; Mark deployed tells the open tabs', async () => {
    const app = await buildApp();
    const r = await app.inject({ method: 'POST', url: '/api/maps/m1/suggestions/mark-deployed/act' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ changed: 'done', open: null });
    expect(s.actOnSuggestion).toHaveBeenCalledWith('u1', 'm1', 'mark-deployed');
    expect(s.broadcast).toHaveBeenCalledWith('m1', { type: 'asks:updated', kind: 'reporter-check' });
  });

  it("maps the service's refusal to its status", async () => {
    s.actOnSuggestion.mockResolvedValueOnce({ status: 403, code: 'FORBIDDEN', message: 'edit' });
    const r = await (await buildApp()).inject({ method: 'POST', url: '/api/maps/m1/suggestions/estimate-drafts/act' });
    expect(r.statusCode).toBe(403);
    expect(s.broadcast).not.toHaveBeenCalled();
  });
});

describe('POST forecast-read', () => {
  it('notes the read for the map', async () => {
    const r = await (await buildApp()).inject({ method: 'POST', url: '/api/maps/m1/forecast-read', payload: {} });
    expect(r.statusCode).toBe(200);
    expect(s.noteForecastRead).toHaveBeenCalledWith('m1');
  });
});
