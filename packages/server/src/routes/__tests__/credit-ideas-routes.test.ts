/**
 * My page 3/7 routes, the real plugins with the layer below stubbed:
 *   PUT  …/permissions/:userId/external-docs-source  (admins; a fleet refused; 404 off the map)
 *   POST …/people/:userId/credit-ideas/propose       (admins; AI policy → 503)
 *   POST …/people/:userId/credit-ideas               (admins; the service's refusal → its status)
 * The credit rules themselves are pinned on the service (ideaCredit.pglite.test.ts).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const getPermissionMock = vi.fn();
const setExternalDocsSourceMock = vi.fn();
const isFleetUserMock = vi.fn();
const proposeMock = vi.fn();
const creditMock = vi.fn();

vi.mock('../../db/permissions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db/permissions.js')>();
  return {
    ...actual,
    getPermission: (...a: unknown[]) => getPermissionMock(...a),
    setExternalDocsSource: (...a: unknown[]) => setExternalDocsSourceMock(...a),
  };
});
vi.mock('../../db/fleets.js', () => ({ isFleetUser: (...a: unknown[]) => isFleetUserMock(...a) }));
vi.mock('../../lib/email.js', () => ({ sendMapInvitationEmail: vi.fn() }));
vi.mock('../../services/ideaCredit.js', () => ({
  proposeIdeaCredits: (...a: unknown[]) => proposeMock(...a),
  creditIdeas: (...a: unknown[]) => creditMock(...a),
}));

import { permissionRoutes } from '../permissions.js';
import { peopleRoutes } from '../people.js';
import { AiPolicyError } from '../../ai/policy.js';

const MAP_ID = 'mmmm-mmmm-mmmm-mmmm';
const CALLER = 'u-owner';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    req.userId = CALLER;
  });
  await app.register(permissionRoutes);
  await app.register(peopleRoutes);
  return app;
}

async function call(method: 'PUT' | 'POST', url: string, payload: unknown) {
  const app = await buildApp();
  const res = await app.inject({ method, url, payload: payload as Record<string, unknown> });
  await app.close();
  return res;
}

beforeEach(() => {
  getPermissionMock.mockReset().mockResolvedValue('admin');
  isFleetUserMock.mockReset().mockResolvedValue(false);
  setExternalDocsSourceMock.mockReset().mockImplementation(async (mapId: string, userId: string, v: boolean) => ({ mapId, userId, externalDocsSource: v }));
  proposeMock.mockReset();
  creditMock.mockReset();
});

describe('PUT …/permissions/:userId/external-docs-source', () => {
  const url = (u = 'u-rita') => `/api/maps/${MAP_ID}/permissions/${u}/external-docs-source`;

  it('an admin names a member; the flag reaches the DB layer', async () => {
    const res = await call('PUT', url(), { externalDocsSource: true });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ mapId: MAP_ID, userId: 'u-rita', externalDocsSource: true });
    expect(setExternalDocsSourceMock).toHaveBeenCalledWith(MAP_ID, 'u-rita', true);
  });

  it('an editor 403, a non-boolean 400, a fleet 400, a non-member 404', async () => {
    getPermissionMock.mockResolvedValue('edit');
    expect((await call('PUT', url(), { externalDocsSource: true })).statusCode).toBe(403);
    getPermissionMock.mockResolvedValue('admin');
    expect((await call('PUT', url(), { externalDocsSource: 'yes' })).statusCode).toBe(400);
    isFleetUserMock.mockResolvedValueOnce(true);
    expect((await call('PUT', url('u-fleet'), { externalDocsSource: true })).json().error.code).toBe('FLEET_USER');
    expect(setExternalDocsSourceMock).not.toHaveBeenCalled();
    setExternalDocsSourceMock.mockResolvedValueOnce(null);
    expect((await call('PUT', url('u-stranger'), { externalDocsSource: true })).statusCode).toBe(404);
  });
});

describe('POST …/people/:userId/credit-ideas(/propose)', () => {
  it('propose: the service gets map, caller and person; its list comes back', async () => {
    const out = { userId: 'u-rita', name: 'Rita', proposals: [{ nodeId: 'n1', text: 'Dark mode', reason: 'her comment', currentReporter: 'Dan' }], scanned: 5, truncated: false };
    proposeMock.mockResolvedValue(out);
    const res = await call('POST', `/api/maps/${MAP_ID}/people/u-rita/credit-ideas/propose`, {});
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(out);
    expect(proposeMock).toHaveBeenCalledWith(MAP_ID, CALLER, 'u-rita');
  });

  it('propose: the map guard asks admin — an editor never reaches the pass', async () => {
    getPermissionMock.mockResolvedValue('edit');
    const res = await call('POST', `/api/maps/${MAP_ID}/people/u-rita/credit-ideas/propose`, {});
    expect(res.statusCode).toBe(403);
    expect(proposeMock).not.toHaveBeenCalled();
  });

  it("propose: the map's AI policy says no → 503 AI_POLICY", async () => {
    proposeMock.mockRejectedValue(new AiPolicyError('none', 'AI is disabled for this map by its AI policy.'));
    const res = await call('POST', `/api/maps/${MAP_ID}/people/u-rita/credit-ideas/propose`, {});
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toMatchObject({ code: 'AI_POLICY', policy: 'none' });
  });

  it('credit: the confirmed ids are forwarded; a refusal keeps its status', async () => {
    creditMock.mockResolvedValueOnce({ userId: 'u-rita', name: 'Rita', credited: ['n1', 'n2'], notFound: [] });
    const ok = await call('POST', `/api/maps/${MAP_ID}/people/u-rita/credit-ideas`, { nodeIds: ['n1', 'n2'] });
    expect(ok.statusCode).toBe(200);
    expect(creditMock).toHaveBeenCalledWith(MAP_ID, CALLER, 'u-rita', ['n1', 'n2']);
    creditMock.mockResolvedValueOnce({ status: 400, code: 'NOT_ON_MAP', message: 'no access' });
    const bad = await call('POST', `/api/maps/${MAP_ID}/people/u-x/credit-ideas`, { nodeIds: ['n1'] });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('NOT_ON_MAP');
  });
});
