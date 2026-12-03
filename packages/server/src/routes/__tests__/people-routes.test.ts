/**
 * The People page routes (Onboarding 6/6) — the real plugin, the service
 * stubbed. What the routes own: view on the map, the viewer handed to the
 * service, the body passed through, a refusal mapped to its status.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const MAP = 'mmmm-mmmm';
const state = vi.hoisted(() => ({ perm: {} as Record<string, string | null> }));
const svc = vi.hoisted(() => ({ page: vi.fn(), set: vi.fn() }));

vi.mock('../../services/people.js', () => ({
  peoplePage: (...a: unknown[]) => svc.page(...a),
  setMyProfile: (...a: unknown[]) => svc.set(...a),
}));
vi.mock('../../db/permissions.js', () => ({
  getPermission: async (mapId: string) => state.perm[mapId] ?? null,
  hasPermission: (actual: string | null, required: string) => {
    const rank: Record<string, number> = { view: 1, edit: 2, admin: 3 };
    return actual != null && rank[actual] >= rank[required];
  },
}));

import { peopleRoutes } from '../people.js';

let userId: string | undefined = 'u1';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    Object.assign(req, { userId });
  });
  await app.register(peopleRoutes);
  return app;
}

beforeEach(() => {
  userId = 'u1';
  state.perm = { [MAP]: 'view' };
  svc.page.mockReset().mockResolvedValue({ people: [{ userId: 'u1', name: 'Rita' }], agents: [] });
  svc.set.mockReset().mockResolvedValue({ userId: 'u1', knowsAbout: 'billing', hideContributions: true });
});

describe('GET /api/maps/:id/people', () => {
  it('a viewer reads the page; the service gets the map and the viewer', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP}/people` });
    expect(res.statusCode).toBe(200);
    expect(res.json().people[0].name).toBe('Rita');
    expect(svc.page).toHaveBeenCalledWith(MAP, 'u1');
  });

  it('no access 403, no user 401', async () => {
    const app = await buildApp();
    state.perm = {};
    expect((await app.inject({ method: 'GET', url: `/api/maps/${MAP}/people` })).statusCode).toBe(403);
    state.perm = { [MAP]: 'view' };
    userId = undefined;
    expect((await app.inject({ method: 'GET', url: `/api/maps/${MAP}/people` })).statusCode).toBe(401);
    expect(svc.page).not.toHaveBeenCalled();
  });
});

describe('PUT /api/maps/:id/people/me', () => {
  it('a viewer sets their own entry', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'PUT', url: `/api/maps/${MAP}/people/me`, payload: { knowsAbout: 'billing', hideContributions: true } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ userId: 'u1', knowsAbout: 'billing', hideContributions: true });
    expect(svc.set).toHaveBeenCalledWith(MAP, 'u1', { knowsAbout: 'billing', hideContributions: true });
  });

  it('a refusal keeps its status and code', async () => {
    svc.set.mockResolvedValue({ status: 400, code: 'VALIDATION_ERROR', message: 'hideContributions must be a boolean' });
    const app = await buildApp();
    const res = await app.inject({ method: 'PUT', url: `/api/maps/${MAP}/people/me`, payload: { hideContributions: 'yes' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('no access 403', async () => {
    state.perm = {};
    const app = await buildApp();
    expect((await app.inject({ method: 'PUT', url: `/api/maps/${MAP}/people/me`, payload: { knowsAbout: 'x' } })).statusCode).toBe(403);
    expect(svc.set).not.toHaveBeenCalled();
  });
});
