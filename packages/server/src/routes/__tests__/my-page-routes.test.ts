/**
 * My page 6/7 — the real routes plugin, the service stubbed. What the route
 * owns: an idea-giver (view + the flag) or an editor adds an idea, a plain
 * viewer gets 403; view is enough to read the timing; the caller is the one
 * credited; no access → 403; error → status (429 after the day's ideas).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const MAP = 'mmmm-mmmm';
const state = vi.hoisted(() => ({ perm: {} as Record<string, string | null>, ideaGiver: false }));
const svc = vi.hoisted(() => ({ addIdea: vi.fn(), askTiming: vi.fn() }));

vi.mock('../../services/myPageIdea.js', () => {
  class MyPageIdeaError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    MyPageIdeaError,
    addIdea: (...a: unknown[]) => svc.addIdea(...a),
    askTiming: (...a: unknown[]) => svc.askTiming(...a),
  };
});
vi.mock('../../db/permissions.js', () => ({
  getPermission: async (mapId: string) => state.perm[mapId] ?? null,
  getMyAccess: async (mapId: string) => ({
    permission: state.perm[mapId] ?? null,
    roleLabel: null,
    invitedByName: null,
    welcome: false,
    ideaGiver: state.ideaGiver,
  }),
  hasPermission: (actual: string | null, required: string) => {
    const rank: Record<string, number> = { view: 1, edit: 2, admin: 3 };
    return actual != null && rank[actual] >= rank[required];
  },
}));

import { myPageRoutes } from '../myPage.js';
import { MyPageIdeaError } from '../../services/myPageIdea.js';

let userId: string | undefined = 'u1';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    Object.assign(req, { userId });
  });
  await app.register(myPageRoutes);
  return app;
}

beforeEach(() => {
  userId = 'u1';
  state.perm = { [MAP]: 'view' };
  state.ideaGiver = true;
  svc.addIdea.mockReset();
  svc.askTiming.mockReset();
});

describe('POST /api/maps/:id/my-page/ideas', () => {
  it('an idea-giver with view adds one; the caller is credited', async () => {
    svc.addIdea.mockResolvedValue({ node: { id: 'n1', text: 'Dark mode', parentId: 'p' } });
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/my-page/ideas`, payload: { text: 'Dark mode' } });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ node: { id: 'n1', text: 'Dark mode', parentId: 'p' } });
    expect(svc.addIdea).toHaveBeenCalledWith(MAP, 'u1', { text: 'Dark mode' });
  });

  it('no access → 403; not signed in → 401; a service error keeps its status', async () => {
    const app = await buildApp();
    state.perm = {};
    expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/my-page/ideas`, payload: { text: 'x' } })).statusCode).toBe(403);
    expect(svc.addIdea).not.toHaveBeenCalled();

    state.perm = { [MAP]: 'view' };
    svc.addIdea.mockRejectedValue(new MyPageIdeaError(400, 'VALIDATION_ERROR', 'text is required'));
    const bad = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/my-page/ideas`, payload: {} });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('VALIDATION_ERROR');

    userId = undefined;
    const anon = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/my-page/ideas`, payload: { text: 'x' } });
    expect([401, 403]).toContain(anon.statusCode);
  });
});

describe('POST /api/maps/:id/my-page/ideas — who may write', () => {
  it('a plain viewer (not an idea-giver) gets 403 and nothing is written', async () => {
    state.ideaGiver = false;
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/my-page/ideas`, payload: { text: 'Dark mode' } });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.message).toMatch(/idea-giver/);
    expect(svc.addIdea).not.toHaveBeenCalled();
  });

  it('edit (or admin) is enough without the flag', async () => {
    state.ideaGiver = false;
    svc.addIdea.mockResolvedValue({ node: { id: 'n1', text: 'Dark mode', parentId: 'r' } });
    const app = await buildApp();
    for (const perm of ['edit', 'admin']) {
      state.perm = { [MAP]: perm };
      const res = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/my-page/ideas`, payload: { text: 'Dark mode' } });
      expect(res.statusCode).toBe(201);
    }
    expect(svc.addIdea).toHaveBeenCalledTimes(2);
  });

  it("past the day's limit: 429 with the service's plain message", async () => {
    svc.addIdea.mockRejectedValue(new MyPageIdeaError(429, 'TOO_MANY_IDEAS', 'You have added 20 ideas to this map today.'));
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/my-page/ideas`, payload: { text: 'One more' } });
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toEqual({ code: 'TOO_MANY_IDEAS', message: 'You have added 20 ideas to this map today.' });
  });
});

describe('GET /api/maps/:id/my-page/ask-timing', () => {
  it('a plain viewer reads it', async () => {
    state.ideaGiver = false;
    svc.askTiming.mockResolvedValue({ policy: 'any', typicalMs: null, samples: 0 });
    const app = await buildApp();
    expect((await app.inject({ method: 'GET', url: `/api/maps/${MAP}/my-page/ask-timing` })).statusCode).toBe(200);
  });

  it('returns the measured time', async () => {
    svc.askTiming.mockResolvedValue({ policy: 'local', typicalMs: 42_000, samples: 5 });
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP}/my-page/ask-timing` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ policy: 'local', typicalMs: 42_000, samples: 5 });
    expect(svc.askTiming).toHaveBeenCalledWith(MAP);
  });
});
