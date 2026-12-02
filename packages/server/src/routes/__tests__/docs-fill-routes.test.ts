/**
 * Fill the docs (Showcase 16) — the real routes plugin, the service
 * stubbed. What the route owns: admin for both, which service call with
 * which arguments, 201 when a ticket was created / 200 otherwise, 404 for
 * no map, error → status.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const MAP = 'mmmm-mmmm';
const state = vi.hoisted(() => ({ perm: {} as Record<string, string | null> }));
const svc = vi.hoisted(() => ({ ready: vi.fn(), start: vi.fn() }));

vi.mock('../../services/docsFill.js', () => {
  class DocsFillError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    DocsFillError,
    docsFillReadiness: (...a: unknown[]) => svc.ready(...a),
    startDocsFill: (...a: unknown[]) => svc.start(...a),
  };
});
vi.mock('../../db/permissions.js', () => ({
  getPermission: async (mapId: string) => state.perm[mapId] ?? null,
  hasPermission: (actual: string | null, required: string) => {
    const rank: Record<string, number> = { view: 1, edit: 2, admin: 3 };
    return actual != null && rank[actual] >= rank[required];
  },
}));

import { docsFillRoutes } from '../docsFill.js';
import { DocsFillError } from '../../services/docsFill.js';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    Object.assign(req, { userId: 'u1' });
  });
  await app.register(docsFillRoutes);
  return app;
}

const url = `/api/maps/${MAP}/showcase/docs-fill`;

beforeEach(() => {
  state.perm = { [MAP]: 'admin' };
  for (const m of Object.values(svc)) m.mockReset();
});

describe('/showcase/docs-fill', () => {
  it('below admin: 403 and the service is not called', async () => {
    state.perm = { [MAP]: 'edit' };
    const app = await buildApp();
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url })).statusCode).toBe(403);
    expect(svc.ready).not.toHaveBeenCalled();
    expect(svc.start).not.toHaveBeenCalled();
  });

  it('GET answers the readiness of the map; no map 404', async () => {
    const app = await buildApp();
    const ready = { enabled: true, canFill: true, reason: null, message: null, openTicket: null, started: false, offer: true };
    svc.ready.mockResolvedValueOnce(ready);
    const res = await app.inject({ method: 'GET', url });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(ready);
    expect(svc.ready).toHaveBeenCalledWith(MAP);
    svc.ready.mockResolvedValueOnce(null);
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(404);
  });

  it('POST starts the fill as the caller: 201 with a new ticket, 200 when under way or nothing to fill; a refusal keeps its status', async () => {
    const app = await buildApp();
    svc.start.mockResolvedValueOnce({ node: { id: 'n1' }, created: true, gap: { pages: [], toWrite: [] }, message: 'Ticket created' });
    const created = await app.inject({ method: 'POST', url });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ created: true, node: { id: 'n1' } });
    expect(svc.start).toHaveBeenCalledWith(MAP, 'u1');

    svc.start.mockResolvedValueOnce({ node: null, created: false, gap: { pages: [], toWrite: [] }, message: 'nothing to fill' });
    expect((await app.inject({ method: 'POST', url })).statusCode).toBe(200);

    svc.start.mockRejectedValueOnce(new DocsFillError(409, 'NO_FLEET', 'No fleet works this map'));
    const refused = await app.inject({ method: 'POST', url });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toEqual({ code: 'NO_FLEET', message: 'No fleet works this map' });
  });
});
