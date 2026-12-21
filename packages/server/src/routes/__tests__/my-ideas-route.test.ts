/**
 * My page 2/7 — the idea outcome note on the node write surface (PUT and
 * POST forward ideaOutcomeNote / ideaOutcomeNoteSource to the DB layer)
 * and GET /api/maps/:id/my-ideas (the caller's credited nodes, trash
 * included, each with its state). The real routes, the DB stubbed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// The map guard (#403) asks permissions first; this user may do anything.
vi.mock('../../db/permissions.js', () => ({ getPermission: async () => 'admin', hasPermission: () => true }));

// ── Mocks ─────────────────────────────────────────────────────────

const createNodeMock = vi.fn();
const updateNodeMock = vi.fn();
const getNodeMock = vi.fn(async () => null);

vi.mock('../../db/nodes.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db/nodes.js')>();
  return {
    ...actual,
    createNode: (...args: unknown[]) => createNodeMock(...args),
    updateNode: (...args: unknown[]) => updateNodeMock(...args),
    getNode: (...args: unknown[]) => getNodeMock(),
    getNodeMapId: async () => null, // the map guard (#403) passes an unknown node to the handler
  };
});

const getMapIncludingTrashMock = vi.fn();
vi.mock('../../db/maps.js', () => ({
  updateMap: vi.fn(),
  getMapIncludingTrash: (...args: unknown[]) => getMapIncludingTrashMock(...args),
}));
vi.mock('../../db/versions.js', () => ({ listVersions: async () => [{ id: 'v1', status: 'active' }] }));
vi.mock('../../db/events.js', () => ({
  recordEvent: vi.fn(async () => {}),
  recordFieldChanges: vi.fn(async () => {}),
}));
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
vi.mock('../../ai/embeddings.js', () => ({ scheduleEmbedNode: vi.fn() }));
vi.mock('@mindblown/integrations', () => ({
  updateGitHubIssue: vi.fn(),
  getGitHubIssue: vi.fn(),
}));
vi.mock('../integrations.js', () => ({
  getGitHubContextForMap: vi.fn(async () => null),
}));

import { nodeRoutes } from '../nodes.js';
import { myIdeasRoutes } from '../myIdeas.js';

// ── Test harness ──────────────────────────────────────────────────

const MAP_ID = 'mmmm-mmmm-mmmm-mmmm';
const NODE_ID = 'nnnn-nnnn-nnnn-nnnn';
const CALLER = 'uuuu-uuuu-uuuu-uuuu';

function stubNode(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: NODE_ID, mapId: MAP_ID, parentId: 'root', childrenIds: [], text: 'stub node', description: null,
    status: 'todo', percentComplete: null, versionId: null, reportedBy: { kind: 'user', userId: CALLER },
    verificationText: null, verificationUrl: null, externalLinks: [], attachments: [], deletedAt: null,
    ...overrides,
  };
}

async function buildApp(authed = true): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    if (authed) req.userId = CALLER;
  });
  await app.register(nodeRoutes);
  await app.register(myIdeasRoutes);
  return app;
}

beforeEach(() => {
  createNodeMock.mockReset();
  updateNodeMock.mockReset();
  getNodeMock.mockReset();
  getNodeMock.mockResolvedValue(null as never);
  getMapIncludingTrashMock.mockReset();
});

describe('ideaOutcomeNote on the node routes', () => {
  it('PUT forwards a person\'s note and its source', async () => {
    updateNodeMock.mockResolvedValueOnce(stubNode({ ideaOutcomeNote: 'CSV, not PDF.', ideaOutcomeNoteSource: null }));
    const app = await buildApp();
    const res = await app.inject({
      method: 'PUT',
      url: `/api/maps/${MAP_ID}/nodes/${NODE_ID}`,
      payload: { ideaOutcomeNote: 'CSV, not PDF.', ideaOutcomeNoteSource: null },
    });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(updateNodeMock.mock.calls[0][1]).toEqual({ ideaOutcomeNote: 'CSV, not PDF.', ideaOutcomeNoteSource: null });
    expect(res.json().ideaOutcomeNote).toBe('CSV, not PDF.');
  });

  it('POST forwards an AI draft with its marker', async () => {
    createNodeMock.mockResolvedValueOnce(stubNode({ ideaOutcomeNote: 'Draft.', ideaOutcomeNoteSource: 'ai' }));
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/api/maps/${MAP_ID}/nodes`,
      payload: { parentId: 'root', text: 'stub node', ideaOutcomeNote: 'Draft.', ideaOutcomeNoteSource: 'ai' },
    });
    await app.close();
    expect(res.statusCode).toBe(201);
    expect(createNodeMock.mock.calls[0][0]).toMatchObject({ ideaOutcomeNote: 'Draft.', ideaOutcomeNoteSource: 'ai' });
  });
});

describe('GET /api/maps/:id/my-ideas', () => {
  const workflow = [
    { id: 'todo', name: 'Todo', category: 'todo', color: '#999', position: 0 },
    { id: 'done', name: 'Done', category: 'done', color: '#0f0', position: 1 },
  ];

  it("lists the caller's credited nodes, the trash as dropped, nobody else's", async () => {
    getMapIncludingTrashMock.mockResolvedValue({
      map: { id: MAP_ID, statusWorkflow: workflow },
      nodes: [
        stubNode({ id: 'root', parentId: null, childrenIds: ['a', 'b', 'c', 'd'], reportedBy: null, versionId: 'v1' }),
        stubNode({ id: 'a', status: 'done', ideaOutcomeNote: 'Smaller.' }),
        stubNode({ id: 'b', deletedAt: '2026-12-01T00:00:00.000Z' }),
        stubNode({ id: 'c', reportedBy: { kind: 'user', userId: 'someone-else' } }),
        stubNode({ id: 'd', status: 'done' }),
      ],
    });
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP_ID}/my-ideas` });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(getMapIncludingTrashMock).toHaveBeenCalledWith(MAP_ID);
    expect(res.json().ideas.map((r: { id: string; state: string }) => [r.id, r.state])).toEqual([
      ['a', 'built_differently'],
      ['b', 'dropped'],
      ['d', 'built'],
    ]);
  });

  it('404 for an unknown map', async () => {
    getMapIncludingTrashMock.mockResolvedValue(null);
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP_ID}/my-ideas` });
    await app.close();
    expect(res.statusCode).toBe(404);
  });

  it('401 without a user', async () => {
    const app = await buildApp(false);
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP_ID}/my-ideas` });
    await app.close();
    expect(res.statusCode).toBe(401);
    expect(getMapIncludingTrashMock).not.toHaveBeenCalled();
  });
});
