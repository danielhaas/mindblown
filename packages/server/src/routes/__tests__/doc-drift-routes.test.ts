/**
 * Doc-drift routes — the real plugin over a mocked service and run store.
 * Pins what the route owns: the map guard (view to list, edit to run), the
 * `limit` parameter, which call it makes, error → status mapping.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const mocks = vi.hoisted(() => ({
  permission: 'view' as string | null,
  listRuns: vi.fn(),
  startDocDriftRun: vi.fn(),
  docDriftRunning: vi.fn(() => false),
}));

const RANK: Record<string, number> = { view: 1, edit: 2, admin: 3 };
vi.mock('../../db/permissions.js', () => ({
  getPermission: async () => mocks.permission,
  hasPermission: (perm: string | null, level: string) => perm !== null && RANK[perm] >= RANK[level],
}));
vi.mock('../../db/docDriftRuns.js', () => ({ listRuns: mocks.listRuns }));
vi.mock('../../services/docDrift.js', () => ({ startDocDriftRun: mocks.startDocDriftRun, docDriftRunning: mocks.docDriftRunning }));

import { docDriftRoutes } from '../docDrift.js';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    req.userId = 'user-1';
  });
  await app.register(docDriftRoutes);
  return app;
}

describe('doc-drift routes', () => {
  beforeEach(() => {
    mocks.permission = 'view';
    mocks.listRuns.mockReset();
    mocks.startDocDriftRun.mockReset();
  });

  it('GET lists the runs with view; limit is checked', async () => {
    mocks.listRuns.mockResolvedValue([{ id: 'r1' }]);
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/api/maps/m1/doc-drift/runs?limit=3' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ runs: [{ id: 'r1' }], running: false });
    expect(mocks.listRuns).toHaveBeenCalledWith('m1', 3);

    expect((await app.inject({ method: 'GET', url: '/api/maps/m1/doc-drift/runs?limit=0' })).statusCode).toBe(400);
    mocks.permission = null;
    expect((await app.inject({ method: 'GET', url: '/api/maps/m1/doc-drift/runs' })).statusCode).toBe(403);
  });

  it('POST needs edit, starts a run (202) and maps a refusal to its status', async () => {
    const app = await buildApp();
    const viewOnly = await app.inject({ method: 'POST', url: '/api/maps/m1/doc-drift/runs', payload: {} });
    expect(viewOnly.statusCode).toBe(403);
    expect(mocks.startDocDriftRun).not.toHaveBeenCalled();

    mocks.permission = 'edit';
    mocks.startDocDriftRun.mockResolvedValue({ started: true });
    const ok = await app.inject({ method: 'POST', url: '/api/maps/m1/doc-drift/runs', payload: {} });
    expect(ok.statusCode).toBe(202);
    expect(mocks.startDocDriftRun).toHaveBeenCalledWith('m1');

    mocks.startDocDriftRun.mockResolvedValue({ status: 409, code: 'DOC_DRIFT_OFF', message: 'off' });
    const off = await app.inject({ method: 'POST', url: '/api/maps/m1/doc-drift/runs', payload: {} });
    expect(off.statusCode).toBe(409);
    expect(off.json().error.code).toBe('DOC_DRIFT_OFF');
  });
});
