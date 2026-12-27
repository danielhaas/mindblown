/**
 * The PR merge routes — the real plugin, the service stubbed. What the
 * route owns: 401, the map guard (view to read, edit to merge, a node of
 * another map 404s), body parsing, the service call per route, a refusal
 * as 409 with both the result and the error envelope.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const MAP = 'mmmm-mmmm';
const OTHER = 'oooo-oooo';

const summaryMock = vi.fn();
const mergeMock = vi.fn();
const waitingMock = vi.fn();
const state = vi.hoisted(() => ({ perm: {} as Record<string, string | null> }));

vi.mock('../../services/prMerge.js', () => ({
  prSummary: (...a: unknown[]) => summaryMock(...a),
  mergePr: (...a: unknown[]) => mergeMock(...a),
  prsWaiting: (...a: unknown[]) => waitingMock(...a),
}));
vi.mock('../../db/permissions.js', () => ({
  getPermission: async (mapId: string) => state.perm[mapId] ?? null,
  hasPermission: (actual: string | null, required: string) => {
    const rank: Record<string, number> = { view: 1, edit: 2, admin: 3 };
    return actual != null && rank[actual] >= rank[required];
  },
}));
const recordMock = vi.fn();
const getReviewMock = vi.fn();
vi.mock('../../services/mergeRisk.js', async (importOriginal) => ({
  // checkReviewInput is the route's body parsing — real; the DB work stubbed.
  checkReviewInput: (await importOriginal<typeof import('../../services/mergeRisk.js')>()).checkReviewInput,
  recordReview: (...a: unknown[]) => recordMock(...a),
  getReview: (...a: unknown[]) => getReviewMock(...a),
}));
const prepareMock = vi.fn();
const streamMock = vi.fn();
vi.mock('../../services/prDiscuss.js', () => ({
  preparePrDiscussion: (...a: unknown[]) => prepareMock(...a),
  streamPrDiscussion: (...a: unknown[]) => streamMock(...a),
}));
vi.mock('../../db/connection.js', () => ({ db: {} }));
vi.mock('../../db/nodes.js', () => ({ getNodeMapId: async (id: string) => (id === 'foreign' ? OTHER : MAP) }));

import { prMergeRoutes } from '../prMerge.js';

let userId: string | undefined = 'u1';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    Object.assign(req, { userId, authSource: 'api-key' });
  });
  await app.register(prMergeRoutes);
  return app;
}

beforeEach(() => {
  userId = 'u1';
  state.perm = { [MAP]: 'edit' };
  summaryMock.mockReset().mockResolvedValue({ number: 12, headSha: 'abc' });
  mergeMock.mockReset().mockResolvedValue({ merged: true, repo: 'o/r', number: 12 });
  waitingMock.mockReset().mockResolvedValue({ items: [], now: 'x' });
});

describe('PR merge routes', () => {
  it('401s without a user', async () => {
    userId = undefined;
    const app = await buildApp();
    expect((await app.inject({ method: 'GET', url: '/api/prs/waiting' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/nodes/n1/pr/merge`, payload: { expectedHeadSha: 'abc' } })).statusCode).toBe(401);
  });

  it('pr_summary needs view; a node of another map 404s', async () => {
    state.perm = { [MAP]: 'view' };
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP}/nodes/n1/pr` });
    expect(res.statusCode).toBe(200);
    expect(summaryMock).toHaveBeenCalledWith(MAP, 'n1');
    expect((await app.inject({ method: 'GET', url: `/api/maps/${MAP}/nodes/foreign/pr` })).statusCode).toBe(404);
  });

  it('a service error keeps its status', async () => {
    summaryMock.mockResolvedValue({ status: 404, code: 'NO_PR', message: 'No open PR on record' });
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP}/nodes/n1/pr` });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'NO_PR', message: 'No open PR on record' } });
  });

  it('merge needs edit, and passes the user, the pinned sha (trimmed) and the method', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/nodes/n1/pr/merge`, payload: { expectedHeadSha: ' abc1234 ', method: 'rebase' } });
    expect(res.statusCode).toBe(200);
    expect(mergeMock).toHaveBeenCalledWith('u1', MAP, 'n1', { expectedHeadSha: 'abc1234', method: 'rebase' });

    state.perm = { [MAP]: 'view' };
    mergeMock.mockClear();
    expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/nodes/n1/pr/merge`, payload: { expectedHeadSha: 'abc' } })).statusCode).toBe(403);
    expect(mergeMock).not.toHaveBeenCalled();
  });

  it('a refusal is a 409 with the result and the error envelope', async () => {
    mergeMock.mockResolvedValue({ merged: false, code: 'CI_RUNNING', message: 'CI is still running' });
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/nodes/n1/pr/merge`, payload: { expectedHeadSha: 'abc1234' } });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ merged: false, code: 'CI_RUNNING', message: 'CI is still running', error: { code: 'CI_RUNNING', message: 'CI is still running' } });
  });

  it('whenCiPasses: true goes to the service; an approval is a 200 { approved: true, headSha }, not a CI_RUNNING refusal', async () => {
    const approved = { merged: false, approved: true, repo: 'o/r', number: 12, url: 'u', headSha: 'abc1234def', approvedAt: 'a', expiresAt: 'b' };
    mergeMock.mockResolvedValue(approved);
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/nodes/n1/pr/merge`, payload: { expectedHeadSha: 'abc1234def', whenCiPasses: true } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ approved: true, headSha: 'abc1234def' });
    expect(mergeMock).toHaveBeenCalledWith('u1', MAP, 'n1', { expectedHeadSha: 'abc1234def', method: undefined, whenCiPasses: true });

    // false or absent: a plain merge; anything else is a 400 before the service.
    mergeMock.mockClear();
    await app.inject({ method: 'POST', url: `/api/maps/${MAP}/nodes/n1/pr/merge`, payload: { expectedHeadSha: 'abc1234def', whenCiPasses: false } });
    expect(mergeMock).toHaveBeenCalledWith('u1', MAP, 'n1', { expectedHeadSha: 'abc1234def', method: undefined });
    mergeMock.mockClear();
    const bad = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/nodes/n1/pr/merge`, payload: { expectedHeadSha: 'abc1234def', whenCiPasses: 'yes' } });
    expect(bad.statusCode).toBe(400);
    expect(mergeMock).not.toHaveBeenCalled();
  });

  it('prs_waiting: all maps, one map, one fleet', async () => {
    const app = await buildApp();
    await app.inject({ method: 'GET', url: '/api/prs/waiting' });
    await app.inject({ method: 'GET', url: `/api/maps/${MAP}/prs/waiting` });
    await app.inject({ method: 'GET', url: '/api/fleets/f1/prs/waiting' });
    expect(waitingMock.mock.calls).toEqual([['u1', {}], ['u1', { mapId: MAP }], ['u1', { fleetId: 'f1' }]]);
  });
});

describe('merge-review routes (#740)', () => {
  const SHA = '0cd8f910799de3b216d420a490c541cf575b18f6';
  beforeEach(() => {
    recordMock.mockReset().mockResolvedValue({ tier: 'low', decision: 'merge-notify' });
    getReviewMock.mockReset().mockResolvedValue({ tier: 'low' });
  });

  it('POST needs edit, parses the body and passes the user, map and node', async () => {
    const app = await buildApp();
    state.perm = { [MAP]: 'view' };
    expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/nodes/n1/merge-review`, payload: { headSha: SHA, tier: 'low' } })).statusCode).toBe(403);
    state.perm = { [MAP]: 'edit' };
    const res = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/nodes/n1/merge-review`, payload: { headSha: ` ${SHA.toUpperCase()} `, tier: 'safe', reasons: [' small ', ''], summary: 'ok' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ tier: 'low', decision: 'merge-notify' });
    expect(recordMock).toHaveBeenCalledWith('u1', MAP, 'n1', { headSha: SHA, tier: 'safe', reasons: ['small'], summary: 'ok' });
  });

  it('a bad body is a 400 before the service', async () => {
    const app = await buildApp();
    for (const payload of [{ tier: 'low' }, { headSha: 'xyz', tier: 'low' }, { headSha: SHA, tier: 'none' }, { headSha: SHA, tier: 'low', reasons: 'x' }]) {
      expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/nodes/n1/merge-review`, payload })).statusCode).toBe(400);
    }
    expect(recordMock).not.toHaveBeenCalled();
  });

  it('a service refusal keeps its status (409 head moved); a node of another map 404s', async () => {
    recordMock.mockResolvedValueOnce({ status: 409, code: 'HEAD_MOVED', message: 'review the new head' });
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/nodes/n1/merge-review`, payload: { headSha: SHA, tier: 'low' } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('HEAD_MOVED');
    expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/nodes/foreign/merge-review`, payload: { headSha: SHA, tier: 'low' } })).statusCode).toBe(404);
  });

  it('GET reads the newest review with view', async () => {
    state.perm = { [MAP]: 'view' };
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP}/nodes/n1/merge-review` });
    expect(res.statusCode).toBe(200);
    expect(getReviewMock).toHaveBeenCalledWith(MAP, 'n1');
  });
});


describe('Discuss on a PR (Questions 10)', () => {
  const url = `/api/maps/${MAP}/nodes/n1/pr/discuss`;
  const prepared = { mapId: MAP, pr: { number: 12 }, review: null, mapName: 'Support', canMerge: true };
  beforeEach(() => {
    prepareMock.mockReset().mockResolvedValue(prepared);
    streamMock.mockReset().mockImplementation(async (reply: { send: (b: unknown) => unknown }) => reply.send({ streamed: true }));
  });

  it('needs edit, like a merge; a node of another map 404s', async () => {
    state.perm = { [MAP]: 'view' };
    const app = await buildApp();
    expect((await app.inject({ method: 'POST', url, payload: {} })).statusCode).toBe(403);
    state.perm = { [MAP]: 'edit' };
    expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/nodes/foreign/pr/discuss`, payload: {} })).statusCode).toBe(404);
    expect(prepareMock).not.toHaveBeenCalled();
    userId = undefined;
    expect((await app.inject({ method: 'POST', url, payload: {} })).statusCode).toBe(401);
  });

  it('prepares for the user, map and node, then streams the checked turns', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url, payload: { messages: [{ role: 'user', content: 'What could break?' }] } });
    expect(res.statusCode).toBe(200);
    expect(prepareMock).toHaveBeenCalledWith('u1', MAP, 'n1');
    expect(streamMock).toHaveBeenCalledWith(expect.anything(), 'u1', prepared, [{ role: 'user', content: 'What could break?' }]);
    // No turns yet: the AI opens.
    await app.inject({ method: 'POST', url, payload: {} });
    expect(streamMock.mock.calls[1][3]).toEqual([]);
  });

  it('bad turns are a 400 before anything is read', async () => {
    const app = await buildApp();
    for (const messages of ['hi', [{ role: 'system', content: 'x' }], [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }]]) {
      const res = await app.inject({ method: 'POST', url, payload: { messages } });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
    expect(prepareMock).not.toHaveBeenCalled();
  });

  it('a refusal before the stream keeps its status (no PR, AI off)', async () => {
    const app = await buildApp();
    for (const err of [{ status: 404, code: 'NO_PR', message: 'No open PR on record' }, { status: 503, code: 'AI_POLICY', message: 'AI is disabled for this map by its AI policy.' }]) {
      prepareMock.mockResolvedValueOnce(err);
      const res = await app.inject({ method: 'POST', url, payload: {} });
      expect(res.statusCode).toBe(err.status);
      expect(res.json()).toEqual({ error: { code: err.code, message: err.message } });
    }
    expect(streamMock).not.toHaveBeenCalled();
  });
});
