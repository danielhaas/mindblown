/**
 * PUT /api/maps/:id/nodes/:nodeId with `reportedBy` — My page 3/7.
 *
 * The real node routes and the real credit gate (services/ideaCredit), the
 * DB layer stubbed. What this pins: the map's admins credit a node to a
 * person on the map, recorded as "credited to X"; an editor, an agent
 * (fleet user) and a target off the map are refused before anything is
 * written; the generic update never sees the field.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const MAP_ID = 'mmmm-mmmm-mmmm-mmmm';
const NODE_ID = 'nnnn-nnnn-nnnn-nnnn';
const CALLER = 'u-owner';

const perms = new Map<string, string | null>();
const fleets = new Set<string>();
const updateNodeMock = vi.fn();
const setReportedByMock = vi.fn();
const recordEventMock = vi.fn(async () => {});

vi.mock('../../db/connection.js', () => ({
  db: { select: () => ({ from: () => ({ where: async () => [{ id: 'u-rita', name: 'Rita', kind: 'person' }] }) }) },
}));
vi.mock('../../db/permissions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db/permissions.js')>();
  return { ...actual, getPermission: async (_m: string, u: string) => perms.get(u) ?? null };
});
vi.mock('../../db/fleets.js', () => ({ isFleetUser: async (u: string) => fleets.has(u) }));

function stubNode(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: NODE_ID, mapId: MAP_ID, parentId: 'p', childrenIds: [], text: 'Dark mode', externalLinks: [], attachments: [], assigneeIds: [], reportedBy: { kind: 'user', userId: CALLER }, ...overrides };
}

vi.mock('../../db/nodes.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db/nodes.js')>();
  return {
    ...actual,
    getNode: async () => stubNode(),
    getNodeMapId: async () => MAP_ID,
    updateNode: (...a: unknown[]) => updateNodeMock(...a),
    setReportedBy: (...a: unknown[]) => setReportedByMock(...a),
  };
});
vi.mock('../../db/maps.js', () => ({ updateMap: vi.fn() }));
vi.mock('../../db/events.js', () => ({
  recordEvent: (...a: unknown[]) => recordEventMock(...(a as [])),
  recordFieldChanges: vi.fn(async () => {}),
  recordClaimTransition: vi.fn(async () => {}),
}));
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
vi.mock('../../ai/embeddings.js', () => ({ scheduleEmbedNode: vi.fn() }));
vi.mock('@mindblown/integrations', () => ({ updateGitHubIssue: vi.fn(), getGitHubIssue: vi.fn() }));
vi.mock('../integrations.js', () => ({ getGitHubContextForMap: vi.fn(async () => null) }));

import { nodeRoutes } from '../nodes.js';

async function buildApp(caller = CALLER): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    req.userId = caller;
  });
  await app.register(nodeRoutes);
  return app;
}

const put = async (payload: Record<string, unknown>, caller?: string) => {
  const app = await buildApp(caller);
  const res = await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/nodes/${NODE_ID}`, payload });
  await app.close();
  return res;
};

beforeEach(() => {
  perms.clear();
  fleets.clear();
  perms.set(CALLER, 'admin');
  perms.set('u-editor', 'edit');
  perms.set('u-fleet', 'admin');
  perms.set('u-rita', 'view');
  fleets.add('u-fleet');
  updateNodeMock.mockReset().mockImplementation(async (_id: string, fields: Record<string, unknown>) => stubNode(fields));
  setReportedByMock.mockReset().mockImplementation(async (_id: string, reporter: unknown) => stubNode({ reportedBy: reporter }));
  recordEventMock.mockClear();
});

describe('PUT …/nodes/:nodeId — reportedBy (My page 3/7)', () => {
  it('the owner credits a node to a person on the map: written, logged as "credited to Rita"', async () => {
    const res = await put({ reportedBy: 'u-rita' });
    expect(res.statusCode).toBe(200);
    expect(res.json().reportedBy).toEqual({ kind: 'user', userId: 'u-rita' });
    expect(setReportedByMock).toHaveBeenCalledWith(NODE_ID, { kind: 'user', userId: 'u-rita' });
    // Only the credit: the generic update is not called.
    expect(updateNodeMock).not.toHaveBeenCalled();
    expect(recordEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'node.field_changed',
        fieldName: 'reportedBy',
        userId: CALLER,
        oldValue: { kind: 'user', userId: CALLER },
        newValue: expect.objectContaining({ userId: 'u-rita', note: 'credited to Rita' }),
      }),
    );
  });

  it('with other fields: the update gets them without reportedBy, then the credit', async () => {
    const res = await put({ text: 'Dark mode v2', reportedBy: 'u-rita' });
    expect(res.statusCode).toBe(200);
    expect(updateNodeMock.mock.calls[0][1]).toEqual({ text: 'Dark mode v2' });
    expect(setReportedByMock).toHaveBeenCalledTimes(1);
  });

  it('an editor without admin is refused 403 — nothing written', async () => {
    const res = await put({ text: 'x', reportedBy: 'u-rita' }, 'u-editor');
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
    expect(updateNodeMock).not.toHaveBeenCalled();
    expect(setReportedByMock).not.toHaveBeenCalled();
  });

  it('an agent (fleet user) is refused 403 even with admin on the map', async () => {
    const res = await put({ reportedBy: 'u-rita' }, 'u-fleet');
    expect(res.statusCode).toBe(403);
    expect(setReportedByMock).not.toHaveBeenCalled();
  });

  it('a person without access to the map is 400 NOT_ON_MAP', async () => {
    const res = await put({ reportedBy: 'u-stranger' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('NOT_ON_MAP');
    expect(setReportedByMock).not.toHaveBeenCalled();
  });

  it('a fleet as the person credited is 400; a non-string is 400', async () => {
    expect((await put({ reportedBy: 'u-fleet' })).json().error.code).toBe('FLEET_USER');
    expect((await put({ reportedBy: { kind: 'user', userId: 'u-rita' } })).json().error.code).toBe('VALIDATION_ERROR');
    expect(setReportedByMock).not.toHaveBeenCalled();
  });

  it('an editor writing other fields without reportedBy is unaffected', async () => {
    const res = await put({ text: 'x' }, 'u-editor');
    expect(res.statusCode).toBe(200);
    expect(updateNodeMock).toHaveBeenCalledTimes(1);
  });
});
