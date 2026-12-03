/**
 * Proposal routes (Contributions 1/5) — the real plugin, the service
 * stubbed. What the route owns: 401 without a user, the map guard (view
 * to propose, comment and +1; edit to decide; another map is a 403, a
 * node of another map a 404), which service call each route makes with
 * which body, error → status, and that accepting needs a web session
 * (#606) while merge and decline do not.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const MAP = 'mmmm-mmmm';
const OTHER = 'oooo-oooo';

const svc = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  propose: vi.fn(),
  comment: vi.fn(),
  support: vi.fn(),
  decide: vi.fn(),
  open: vi.fn(),
  targets: vi.fn(),
  plusOne: vi.fn(),
  draft: vi.fn(),
  batch: vi.fn(),
}));
const state = vi.hoisted(() => ({ perm: {} as Record<string, string | null> }));

vi.mock('../../services/proposals.js', () => ({
  listProposals: (...a: unknown[]) => svc.list(...a),
  getProposal: (...a: unknown[]) => svc.get(...a),
  propose: (...a: unknown[]) => svc.propose(...a),
  commentOnProposal: (...a: unknown[]) => svc.comment(...a),
  supportProposal: (...a: unknown[]) => svc.support(...a),
  decideProposal: (...a: unknown[]) => svc.decide(...a),
  listOpenProposals: (...a: unknown[]) => svc.open(...a),
  mergeTargets: (...a: unknown[]) => svc.targets(...a),
  plusOne: (...a: unknown[]) => svc.plusOne(...a),
  decideProposals: (...a: unknown[]) => svc.batch(...a),
}));
vi.mock('../../services/proposalIntake.js', () => ({ draftProposal: (...a: unknown[]) => svc.draft(...a) }));
vi.mock('../../db/permissions.js', () => ({
  getPermission: async (mapId: string) => state.perm[mapId] ?? null,
  hasPermission: (actual: string | null, required: string) => {
    const rank: Record<string, number> = { view: 1, edit: 2, admin: 3 };
    return actual != null && rank[actual] >= rank[required];
  },
}));
vi.mock('../../db/nodes.js', () => ({ getNodeMapId: async (id: string) => (id === 'foreign' ? OTHER : MAP) }));

import { proposalRoutes } from '../proposals.js';

let userId: string | undefined = 'u1';
let auth: { authSource: 'jwt' | 'api-key'; actor?: 'person' | 'agent' } = { authSource: 'jwt' };

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    Object.assign(req, { userId, ...auth });
  });
  await app.register(proposalRoutes);
  return app;
}

const proposal = { nodeId: 'p1', mapId: MAP, stage: 'proposed' };

beforeEach(() => {
  userId = 'u1';
  auth = { authSource: 'jwt' };
  state.perm = { [MAP]: 'view' };
  svc.list.mockReset().mockResolvedValue([proposal]);
  svc.get.mockReset().mockResolvedValue({ ...proposal, comments: [] });
  svc.propose.mockReset().mockResolvedValue(proposal);
  svc.comment.mockReset().mockResolvedValue({ id: 'c1', text: 'hi' });
  svc.support.mockReset().mockResolvedValue(proposal);
  svc.decide.mockReset().mockResolvedValue({ proposal: { ...proposal, stage: 'accepted' }, node: { id: 'p1' } });
  svc.open.mockReset().mockResolvedValue([{ ...proposal, mapName: 'Navy', canDecide: false }]);
  svc.plusOne.mockReset().mockResolvedValue({ nodeId: 'n9', title: 'Goals', isProposal: false, supporters: 1, commented: false });
  svc.draft.mockReset().mockResolvedValue({ ai: false, note: null, title: 'T', description: '', questions: [], tickets: [], pages: [] });
  svc.batch.mockReset().mockResolvedValue({ decided: [{ ...proposal, stage: 'declined' }], failed: [] });
  svc.targets.mockReset().mockResolvedValue([{ nodeId: 'n9', title: 'Goals', isProposal: false, status: 'todo' }]);
});

describe('proposal routes', () => {
  it('401s without a user', async () => {
    userId = undefined;
    const app = await buildApp();
    expect((await app.inject({ method: 'GET', url: `/api/maps/${MAP}/proposals` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals`, payload: {} })).statusCode).toBe(401);
  });

  it('view is enough to read, propose, comment and +1', async () => {
    const app = await buildApp();
    const list = await app.inject({ method: 'GET', url: `/api/maps/${MAP}/proposals` });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual({ items: [proposal] });
    // The reader goes along: spam is shown to editors (and its proposer) only.
    expect(svc.list).toHaveBeenCalledWith(MAP, 'u1');

    expect((await app.inject({ method: 'GET', url: `/api/maps/${MAP}/proposals/p1` })).statusCode).toBe(200);
    expect(svc.get).toHaveBeenCalledWith(MAP, 'p1', 'u1');

    const body = { kind: 'change', title: 'Call it a goal', anchor: { docPath: 'docs/a.md', quote: 'q' } };
    const created = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals`, payload: body });
    expect(created.statusCode).toBe(201);
    expect(svc.propose).toHaveBeenCalledWith(MAP, 'u1', body);

    const c = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals/p1/comments`, payload: { text: 'hi' } });
    expect(c.statusCode).toBe(201);
    expect(svc.comment).toHaveBeenCalledWith(MAP, 'p1', 'u1', 'hi');

    expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals/p1/support` })).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: `/api/maps/${MAP}/proposals/p1/support` })).statusCode).toBe(200);
    expect(svc.support.mock.calls).toEqual([[MAP, 'p1', 'u1', true], [MAP, 'p1', 'u1', false]]);
  });

  it('a view-only user gets 403 on decide; nothing is called', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals/p1/decide`, payload: { decision: 'accept' } });
    expect(res.statusCode).toBe(403);
    expect(svc.decide).not.toHaveBeenCalled();
  });

  it('another map: 403 without access, 404 for a node of another map', async () => {
    const app = await buildApp();
    expect((await app.inject({ method: 'POST', url: `/api/maps/${OTHER}/proposals`, payload: { kind: 'addition', title: 'x' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/maps/${OTHER}/proposals/p1/support` })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `/api/maps/${OTHER}/proposals` })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals/foreign/comments`, payload: { text: 'hi' } })).statusCode).toBe(404);
    expect(svc.propose).not.toHaveBeenCalled();
    expect(svc.support).not.toHaveBeenCalled();
    expect(svc.comment).not.toHaveBeenCalled();
  });

  it('edit decides: accept, merge, decline — the body forwarded, the proposal returned', async () => {
    state.perm = { [MAP]: 'edit' };
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals/p1/decide`, payload: { decision: 'accept' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ...proposal, stage: 'accepted' });
    await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals/p1/decide`, payload: { decision: 'merge', mergedInto: 'n9', note: 'XML stays out' } });
    await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals/p1/decide`, payload: { decision: 'decline', reason: 'Out of scope' } });
    expect(svc.decide.mock.calls).toEqual([
      [MAP, 'p1', 'u1', { decision: 'accept', reason: undefined, mergedInto: undefined }],
      [MAP, 'p1', 'u1', { decision: 'merge', reason: undefined, mergedInto: 'n9', note: 'XML stays out' }],
      [MAP, 'p1', 'u1', { decision: 'decline', reason: 'Out of scope', mergedInto: undefined }],
    ]);
  });

  it('accepting needs a web session (#606); merge and decline do not', async () => {
    state.perm = { [MAP]: 'edit' };
    auth = { authSource: 'api-key' };
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals/p1/decide`, payload: { decision: 'accept' } });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('APPROVAL_NEEDS_SESSION');
    expect(svc.decide).not.toHaveBeenCalled();
    auth = { authSource: 'jwt', actor: 'agent' };
    expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals/p1/decide`, payload: { decision: 'accept' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals/p1/decide`, payload: { decision: 'decline', reason: 'dup' } })).statusCode).toBe(200);
    expect(svc.decide).toHaveBeenCalledTimes(1);
  });

  it('maps service refusals to their status', async () => {
    state.perm = { [MAP]: 'edit' };
    const app = await buildApp();
    svc.propose.mockResolvedValueOnce({ status: 400, code: 'VALIDATION_ERROR', message: 'a change needs an anchor' });
    const bad = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals`, payload: { kind: 'change', title: 'x' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({ error: { code: 'VALIDATION_ERROR', message: 'a change needs an anchor' } });
    svc.decide.mockResolvedValueOnce({ status: 409, code: 'ALREADY_DECIDED', message: 'decided' });
    expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals/p1/decide`, payload: { decision: 'accept' } })).statusCode).toBe(409);
    svc.get.mockResolvedValueOnce({ status: 404, code: 'NOT_FOUND', message: 'gone' });
    expect((await app.inject({ method: 'GET', url: `/api/maps/${MAP}/proposals/p1` })).statusCode).toBe(404);
  });

  it('the decider\'s inbox: GET /api/proposals lists across maps for the signed-in reader (Contributions 4/5)', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/api/proposals' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ items: [{ ...proposal, mapName: 'Navy', canDecide: false }] });
    expect(svc.open).toHaveBeenCalledWith('u1');
    userId = undefined;
    expect((await app.inject({ method: 'GET', url: '/api/proposals' })).statusCode).toBe(401);
  });

  it('the "Merge into…" picker needs edit; a node of another map is a 404', async () => {
    const app = await buildApp();
    expect((await app.inject({ method: 'GET', url: `/api/maps/${MAP}/proposals/p1/merge-targets` })).statusCode).toBe(403);
    expect(svc.targets).not.toHaveBeenCalled();
    state.perm = { [MAP]: 'edit' };
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP}/proposals/p1/merge-targets` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ items: [{ nodeId: 'n9', title: 'Goals', isProposal: false, status: 'todo' }] });
    expect(svc.targets).toHaveBeenCalledWith(MAP, 'p1');
    expect((await app.inject({ method: 'GET', url: `/api/maps/${MAP}/proposals/foreign/merge-targets` })).statusCode).toBe(404);
    svc.targets.mockResolvedValueOnce({ status: 404, code: 'NOT_FOUND', message: 'gone' });
    expect((await app.inject({ method: 'GET', url: `/api/maps/${MAP}/proposals/p1/merge-targets` })).statusCode).toBe(404);
  });

  it('batch decide (abuse controls): edit only, the body forwarded, the result returned', async () => {
    const app = await buildApp();
    const body = { nodeIds: ['p1', 'p2'], decision: 'spam' };
    expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals/decide-batch`, payload: body })).statusCode).toBe(403);
    expect(svc.batch).not.toHaveBeenCalled();
    state.perm = { [MAP]: 'edit' };
    const res = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals/decide-batch`, payload: body });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ decided: [{ ...proposal, stage: 'declined' }], failed: [] });
    expect(svc.batch).toHaveBeenCalledWith(MAP, 'u1', body);
    svc.batch.mockResolvedValueOnce({ status: 400, code: 'VALIDATION_ERROR', message: 'accepting goes one by one' });
    expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals/decide-batch`, payload: { nodeIds: ['p1'], decision: 'accept' } })).statusCode).toBe(400);
  });

  it('maps the abuse refusals: 429 over the limit, 409 self +1', async () => {
    const app = await buildApp();
    svc.propose.mockResolvedValueOnce({ status: 429, code: 'RATE_LIMITED', message: 'Too many proposals' });
    const limited = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals`, payload: { kind: 'addition', title: 'x' } });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('RATE_LIMITED');
    svc.support.mockResolvedValueOnce({ status: 409, code: 'SELF_SUPPORT', message: 'You proposed this' });
    expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals/p1/support` })).statusCode).toBe(409);
  });

  it('decline without a reason is refused by the service as a 400', async () => {
    state.perm = { [MAP]: 'edit' };
    svc.decide.mockResolvedValueOnce({ status: 400, code: 'VALIDATION_ERROR', message: 'a decline needs a reason' });
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals/p1/decide`, payload: { decision: 'decline' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toBe('a decline needs a reason');
  });

  it('Suggest a change / an idea (Contributions 2/5): the draft and the +1 take view, pass the body, map refusals', async () => {
    const app = await buildApp();
    const body = { kind: 'change', text: 'Answer in CSV too', anchor: { docPath: 'docs/api.md', quote: 'JSON only.' } };
    const draft = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals/draft`, payload: body });
    expect(draft.statusCode).toBe(200);
    expect(svc.draft).toHaveBeenCalledWith(MAP, 'u1', body);
    const plus = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals/plus-one`, payload: { nodeId: 'n9' } });
    expect(plus.statusCode).toBe(200);
    expect(plus.json()).toMatchObject({ supporters: 1 });
    expect(svc.plusOne).toHaveBeenCalledWith(MAP, 'u1', { nodeId: 'n9' });

    svc.plusOne.mockResolvedValueOnce({ status: 403, code: 'COMMENT_NEEDS_EDIT', message: 'no' });
    const refused = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals/plus-one`, payload: { nodeId: 'n9', comment: 'x' } });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.code).toBe('COMMENT_NEEDS_EDIT');
    svc.draft.mockResolvedValueOnce({ status: 400, code: 'VALIDATION_ERROR', message: 'text is required' });
    expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals/draft`, payload: {} })).statusCode).toBe(400);

    state.perm = {};
    expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals/draft`, payload: body })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/maps/${MAP}/proposals/plus-one`, payload: { nodeId: 'n9' } })).statusCode).toBe(403);
  });
});
