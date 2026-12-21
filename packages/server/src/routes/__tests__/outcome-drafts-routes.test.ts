/**
 * My page 4/7 routes, the real plugin with the service stubbed:
 *   GET  /api/maps/:id/outcome-drafts      (admins)
 *   POST /api/maps/:id/outcome-drafts/run  (admins; userId validated; AI policy → 503; busy → 409)
 * The drafting rules are pinned on the service (ideaOutcome.pglite.test.ts).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const getPermissionMock = vi.fn();
const listMock = vi.fn();
const runMock = vi.fn();

vi.mock('../../db/permissions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db/permissions.js')>();
  return { ...actual, getPermission: (...a: unknown[]) => getPermissionMock(...a) };
});
vi.mock('../../db/fleets.js', () => ({ isFleetUser: async () => false }));
vi.mock('../../services/ideaOutcome.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/ideaOutcome.js')>();
  return {
    OutcomeDraftError: actual.OutcomeDraftError,
    listOutcomeDrafts: (...a: unknown[]) => listMock(...a),
    runOutcomeDrafts: (...a: unknown[]) => runMock(...a),
  };
});

import { ideaOutcomeRoutes } from '../ideaOutcome.js';
import { OutcomeDraftError } from '../../services/ideaOutcome.js';
import { AiPolicyError } from '../../ai/policy.js';

const MAP_ID = 'mmmm-mmmm-mmmm-mmmm';

async function call(method: 'GET' | 'POST', url: string, payload?: unknown) {
  const app: FastifyInstance = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    req.userId = 'u-owner';
  });
  await app.register(ideaOutcomeRoutes);
  const res = await app.inject({ method, url, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
  await app.close();
  return res;
}

const draft = { nodeId: 'n1', text: 'Live news feed', note: 'Built as a weekly email.', userId: 'u-rita', name: 'Rita' };

beforeEach(() => {
  getPermissionMock.mockReset().mockResolvedValue('admin');
  listMock.mockReset().mockResolvedValue([draft]);
  runMock.mockReset().mockResolvedValue({ drafted: [draft], sameAsAsked: 2, failed: 0, remaining: 0 });
});

describe('GET /api/maps/:id/outcome-drafts', () => {
  it('an admin gets the drafts', async () => {
    const res = await call('GET', `/api/maps/${MAP_ID}/outcome-drafts`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ drafts: [draft] });
    expect(listMock).toHaveBeenCalledWith(MAP_ID);
  });

  it('an editor or the idea-giver is refused', async () => {
    for (const p of ['edit', 'view']) {
      getPermissionMock.mockResolvedValue(p);
      const res = await call('GET', `/api/maps/${MAP_ID}/outcome-drafts`);
      expect(res.statusCode).toBe(403);
    }
    expect(listMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/maps/:id/outcome-drafts/run', () => {
  const url = `/api/maps/${MAP_ID}/outcome-drafts/run`;

  it('runs for every idea-giver, or for one person', async () => {
    let res = await call('POST', url, {});
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ drafted: [draft], sameAsAsked: 2 });
    expect(runMock).toHaveBeenLastCalledWith(MAP_ID, {});
    res = await call('POST', url, { userId: 'u-rita' });
    expect(runMock).toHaveBeenLastCalledWith(MAP_ID, { userId: 'u-rita' });
  });

  it('a bad userId is 400; the service refusal keeps its status', async () => {
    expect((await call('POST', url, { userId: 7 })).statusCode).toBe(400);
    runMock.mockRejectedValueOnce(new OutcomeDraftError(400, 'NOT_ON_MAP', 'no'));
    expect((await call('POST', url, { userId: 'x' })).json().error.code).toBe('NOT_ON_MAP');
    runMock.mockRejectedValueOnce(new OutcomeDraftError(409, 'RUNNING', 'busy'));
    expect((await call('POST', url, {})).statusCode).toBe(409);
  });

  it('the map AI policy refusing is 503 AI_POLICY; a model failure 502', async () => {
    runMock.mockRejectedValueOnce(new AiPolicyError('none', 'AI is disabled for this map by its AI policy.'));
    const res = await call('POST', url, {});
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toMatchObject({ code: 'AI_POLICY', policy: 'none' });
    runMock.mockRejectedValueOnce(new Error('model down'));
    expect((await call('POST', url, {})).statusCode).toBe(502);
  });

  it('an editor cannot run it', async () => {
    getPermissionMock.mockResolvedValue('edit');
    expect((await call('POST', url, {})).statusCode).toBe(403);
    expect(runMock).not.toHaveBeenCalled();
  });
});
