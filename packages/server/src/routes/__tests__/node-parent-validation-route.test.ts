/**
 * The node routes map a refused parent (db/nodes assertParentInMap) to its
 * status and code: create, move and reorder answer 404 PARENT_NOT_FOUND or
 * 400 PARENT_IN_OTHER_MAP with a message naming the id, and nothing is
 * broadcast. Another map is named only to a caller who can view it; to
 * anyone else it is 404 PARENT_NOT_FOUND, no map named. The rule itself is pinned in db/__tests__/parentValidation.
 *
 * Mock pattern mirrors node-lead-time-route.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// The caller sees every map but HIDDEN_MAP.
vi.mock('../../db/permissions.js', () => ({
  getPermission: async (mapId: string) => (mapId === 'hhhh-hidden' ? null : 'admin'),
  hasPermission: (p: string | null) => p !== null,
}));

const createNodeMock = vi.fn();
const moveNodeMock = vi.fn();
const reorderMock = vi.fn();
const broadcastMock = vi.fn();

vi.mock('../../db/nodes.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db/nodes.js')>();
  return {
    ...actual,
    createNode: (...args: unknown[]) => createNodeMock(...args),
    moveNode: (...args: unknown[]) => moveNodeMock(...args),
    reorderChildren: (...args: unknown[]) => reorderMock(...args),
    getNode: async () => null,
    getNodeMapId: async () => null,
  };
});

vi.mock('../../db/maps.js', () => ({ updateMap: vi.fn() }));
vi.mock('../../db/events.js', () => ({
  recordEvent: vi.fn(async () => {}),
  recordFieldChanges: vi.fn(async () => {}),
}));
vi.mock('../../ws.js', () => ({ broadcast: (...a: unknown[]) => broadcastMock(...a) }));
vi.mock('../../ai/embeddings.js', () => ({ scheduleEmbedNode: vi.fn() }));
vi.mock('@mindblown/integrations', () => ({ updateGitHubIssue: vi.fn(), getGitHubIssue: vi.fn() }));
vi.mock('../integrations.js', () => ({ getGitHubContextForMap: vi.fn(async () => null) }));

import { nodeRoutes } from '../nodes.js';
import { ParentValidationError } from '../../lib/parentError.js';

const MAP_ID = 'mmmm-mmmm-mmmm-mmmm';
const NODE_ID = 'nnnn-nnnn-nnnn-nnnn';
const PARENT = 'pppp-pppp';

const notFound = () => new ParentValidationError('PARENT_NOT_FOUND', `Parent ${PARENT} not found — no node has that id`);
const VISIBLE_MAP = 'vvvv-visible';
const HIDDEN_MAP = 'hhhh-hidden';
const inMap = (mapId: string) => () =>
  new ParentValidationError('PARENT_IN_OTHER_MAP', `Parent ${PARENT} is in another map (${mapId})`, { parentId: PARENT, mapId });
const otherMap = inMap(VISIBLE_MAP);
const hiddenMap = inMap(HIDDEN_MAP);

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    req.userId = 'uuuu-user';
  });
  await app.register(nodeRoutes);
  return app;
}

beforeEach(() => {
  for (const m of [createNodeMock, moveNodeMock, reorderMock, broadcastMock]) m.mockReset();
});

describe('POST /api/maps/:id/nodes — parent check', () => {
  const create = (app: FastifyInstance) =>
    app.inject({ method: 'POST', url: `/api/maps/${MAP_ID}/nodes`, payload: { parentId: PARENT, text: 'x', skipAutoLink: true } });

  it.each([
    ['missing or deleted', notFound, 404, 'PARENT_NOT_FOUND'],
    ['in another map', otherMap, 400, 'PARENT_IN_OTHER_MAP'],
    ["in a map the caller can't view", hiddenMap, 404, 'PARENT_NOT_FOUND'],
  ])('a parent %s is refused', async (_l, err, status, code) => {
    createNodeMock.mockRejectedValueOnce(err());
    const res = await create(await buildApp());
    expect(res.statusCode).toBe(status);
    expect(res.json().error.code).toBe(code);
    expect(res.json().error.message).toContain(PARENT);
    expect(res.json().error.message.includes(VISIBLE_MAP)).toBe(err === otherMap);
    expect(res.json().error.message).not.toContain(HIDDEN_MAP);
    expect(broadcastMock).not.toHaveBeenCalled();
  });

  it('a valid parent creates as before, scoped to the URL map', async () => {
    createNodeMock.mockImplementationOnce(async (input: Record<string, unknown>) => ({ id: NODE_ID, childrenIds: [], externalLinks: [], ...input }));
    const res = await create(await buildApp());
    expect(res.statusCode).toBe(201);
    expect(createNodeMock.mock.calls[0][0]).toMatchObject({ mapId: MAP_ID, parentId: PARENT });
  });
});

describe('PUT /api/maps/:id/nodes/:nodeId/move — parent check', () => {
  const move = (app: FastifyInstance) =>
    app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/nodes/${NODE_ID}/move`, payload: { newParentId: PARENT } });

  it.each([
    ['missing or deleted', notFound, 404, 'PARENT_NOT_FOUND'],
    ['in another map', otherMap, 400, 'PARENT_IN_OTHER_MAP'],
    ["in a map the caller can't view", hiddenMap, 404, 'PARENT_NOT_FOUND'],
  ])('a new parent %s is refused', async (_l, err, status, code) => {
    moveNodeMock.mockRejectedValueOnce(err());
    const res = await move(await buildApp());
    expect(res.statusCode).toBe(status);
    expect(res.json().error.code).toBe(code);
    expect(broadcastMock).not.toHaveBeenCalled();
  });

  it('a valid parent moves as before', async () => {
    moveNodeMock.mockResolvedValueOnce({ id: NODE_ID, mapId: MAP_ID, parentId: PARENT });
    const res = await move(await buildApp());
    expect(res.statusCode).toBe(200);
    expect(moveNodeMock).toHaveBeenCalledWith(NODE_ID, PARENT, undefined);
  });
});

describe('PUT /api/maps/:id/nodes/reorder — parent check', () => {
  const reorder = (app: FastifyInstance) =>
    app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/nodes/reorder`, payload: { parentId: PARENT, childrenIds: [NODE_ID] } });

  it('passes the URL map so a parent of another map is refused', async () => {
    reorderMock.mockRejectedValueOnce(otherMap());
    const res = await reorder(await buildApp());
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('PARENT_IN_OTHER_MAP');
    expect(reorderMock).toHaveBeenCalledWith(MAP_ID, PARENT, [NODE_ID]);
    expect(broadcastMock).not.toHaveBeenCalled();
  });

  it("a parent in a map the caller can't view: 404, no map named", async () => {
    reorderMock.mockRejectedValueOnce(hiddenMap());
    const res = await reorder(await buildApp());
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toEqual({ code: 'PARENT_NOT_FOUND', message: `Parent ${PARENT} not found in this map` });
  });

  it('a parent in the map reorders as before', async () => {
    reorderMock.mockResolvedValueOnce(true);
    const res = await reorder(await buildApp());
    expect(res.statusCode).toBe(200);
  });
});
