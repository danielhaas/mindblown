/**
 * The Decisions page route (Onboarding 4/6) — the real plugin, the service
 * stubbed. What the route owns: view on the map, the viewer handed to the
 * service (it filters for readers), the `docPath` and `q` filters.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { DecisionEntry } from '@mindblown/core';

const MAP = 'mmmm-mmmm';
const state = vi.hoisted(() => ({ perm: {} as Record<string, string | null> }));
const svc = vi.hoisted(() => ({ list: vi.fn() }));

vi.mock('../../services/decisions.js', () => ({ listDecisions: (...a: unknown[]) => svc.list(...a) }));
vi.mock('../../db/permissions.js', () => ({
  getPermission: async (mapId: string) => state.perm[mapId] ?? null,
  hasPermission: (actual: string | null, required: string) => {
    const rank: Record<string, number> = { view: 1, edit: 2, admin: 3 };
    return actual != null && rank[actual] >= rank[required];
  },
}));

import { decisionRoutes } from '../decisions.js';

let userId: string | undefined = 'u1';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    Object.assign(req, { userId });
  });
  await app.register(decisionRoutes);
  return app;
}

const entry = (over: Partial<DecisionEntry>): DecisionEntry => ({
  id: 'x', source: 'proposal', outcome: 'declined', title: 't', decision: 'Declined', reason: null, by: null, at: '2026-01-01T00:00:00Z',
  nodeId: 'n', ticket: null, askId: null, docPath: null, quote: null, link: null, ...over,
});
const items = [entry({ id: 'a', title: 'Goals', reason: 'customers say tasks', docPath: 'docs/glossary.md' }), entry({ id: 'b', title: 'Dark mode' })];

beforeEach(() => {
  userId = 'u1';
  state.perm = { [MAP]: 'view' };
  svc.list.mockReset();
  svc.list.mockResolvedValue(items);
});

describe('GET /api/maps/:id/decisions', () => {
  it('a viewer reads them; the service gets the map and the viewer', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP}/decisions` });
    expect(res.statusCode).toBe(200);
    expect(res.json().items.map((e: DecisionEntry) => e.id)).toEqual(['a', 'b']);
    expect(svc.list).toHaveBeenCalledWith(MAP, 'u1');
  });

  it('docPath keeps one page, q searches', async () => {
    const app = await buildApp();
    expect((await app.inject({ method: 'GET', url: `/api/maps/${MAP}/decisions?docPath=docs/glossary.md` })).json().items.map((e: DecisionEntry) => e.id)).toEqual(['a']);
    expect((await app.inject({ method: 'GET', url: `/api/maps/${MAP}/decisions?q=dark` })).json().items.map((e: DecisionEntry) => e.id)).toEqual(['b']);
  });

  it('no access 403, no user 401', async () => {
    const app = await buildApp();
    state.perm = {};
    expect((await app.inject({ method: 'GET', url: `/api/maps/${MAP}/decisions` })).statusCode).toBe(403);
    state.perm = { [MAP]: 'view' };
    userId = undefined;
    expect((await app.inject({ method: 'GET', url: `/api/maps/${MAP}/decisions` })).statusCode).toBe(401);
    expect(svc.list).not.toHaveBeenCalled();
  });
});
