/**
 * Prior-art routes — the real plugin over a mocked service. Pins what the
 * route owns: the map guard (edit to start, view to read), the hint check,
 * which call it makes, refusal → status mapping.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const mocks = vi.hoisted(() => ({
  permission: 'view' as string | null,
  startPriorArtRun: vi.fn(),
  priorArtStatus: vi.fn(),
}));

const RANK: Record<string, number> = { view: 1, edit: 2, admin: 3 };
vi.mock('../../db/permissions.js', () => ({
  getPermission: async () => mocks.permission,
  hasPermission: (perm: string | null, level: string) => perm !== null && RANK[perm] >= RANK[level],
}));
vi.mock('../../ai/priorArt.js', () => ({ startPriorArtRun: mocks.startPriorArtRun, priorArtStatus: mocks.priorArtStatus }));

import { priorArtRoutes } from '../priorArt.js';

const URL = '/api/maps/m1/nodes/n1/prior-art';
const RUN = { runId: 'r1', nodeId: 'n1', mapId: 'm1', state: 'running', startedAt: '2026-12-16T10:00:00.000Z' };

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    req.userId = 'user-1';
  });
  await app.register(priorArtRoutes);
  return app;
}

describe('prior-art routes', () => {
  beforeEach(() => {
    mocks.permission = 'view';
    mocks.startPriorArtRun.mockReset();
    mocks.priorArtStatus.mockReset();
  });

  it('POST needs edit and starts a run (202) with the hint', async () => {
    const app = await buildApp();
    expect((await app.inject({ method: 'POST', url: URL, payload: {} })).statusCode).toBe(403);
    expect(mocks.startPriorArtRun).not.toHaveBeenCalled();

    mocks.permission = 'edit';
    mocks.startPriorArtRun.mockResolvedValue(RUN);
    const ok = await app.inject({ method: 'POST', url: URL, payload: { hint: 'open source' } });
    expect(ok.statusCode).toBe(202);
    expect(ok.json()).toEqual({ run: RUN });
    expect(mocks.startPriorArtRun).toHaveBeenCalledWith({ mapId: 'm1', nodeId: 'n1', hint: 'open source', userId: 'user-1' });
  });

  it('POST rejects a hint that is not a string', async () => {
    mocks.permission = 'edit';
    const app = await buildApp();
    expect((await app.inject({ method: 'POST', url: URL, payload: { hint: 5 } })).statusCode).toBe(400);
    expect(mocks.startPriorArtRun).not.toHaveBeenCalled();
  });

  it.each([
    [503, 'AI_UNAVAILABLE', 'Prior-art search needs Claude, which is unavailable right now (x)'],
    [403, 'AI_POLICY', "This map allows only local AI; prior-art search needs Claude's web search"],
  ])('POST maps a refusal to %s %s', async (status, code, message) => {
    mocks.permission = 'edit';
    mocks.startPriorArtRun.mockResolvedValue({ status, code, message });
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: URL, payload: {} });
    expect(res.statusCode).toBe(status);
    expect(res.json()).toEqual({ error: { code, message } });
  });

  it('POST while a run is going → 409 with the running run', async () => {
    mocks.permission = 'edit';
    mocks.startPriorArtRun.mockResolvedValue({ status: 409, code: 'ALREADY_RUNNING', message: 'busy', run: RUN });
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: URL, payload: {} });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'ALREADY_RUNNING', message: 'busy' }, run: RUN });
  });

  it('GET needs view and answers the latest run, or null (also for a run on another map)', async () => {
    const app = await buildApp();
    mocks.priorArtStatus.mockReturnValue({ ...RUN, state: 'done', attachmentId: 'a1' });
    const res = await app.inject({ method: 'GET', url: URL });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ run: { ...RUN, state: 'done', attachmentId: 'a1' } });
    expect(mocks.priorArtStatus).toHaveBeenCalledWith('n1');

    mocks.priorArtStatus.mockReturnValue({ ...RUN, mapId: 'other' });
    expect((await app.inject({ method: 'GET', url: URL })).json()).toEqual({ run: null });
    mocks.priorArtStatus.mockReturnValue(null);
    expect((await app.inject({ method: 'GET', url: URL })).json()).toEqual({ run: null });

    mocks.permission = null;
    expect((await app.inject({ method: 'GET', url: URL })).statusCode).toBe(403);
  });
});
