/**
 * Guided idea-giver setup, step 4 — GET /api/maps/:id/my-page/preview/:userId.
 * The real routes (myPage + myIdeas) and the real preview service; the DB
 * and the ask/proposal sources below them stubbed. What the route owns:
 * admins only (403 for edit/view, 401 signed out), 404 for someone who is
 * not a person on the map, and the preview's ideas are exactly what the
 * person's own GET /my-ideas returns.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const MAP = 'mmmm-mmmm';
const ADMIN = 'u-admin';
const GIVER = 'u-giver';
const state = vi.hoisted(() => ({ perm: {} as Record<string, string | null> }));
const src = vi.hoisted(() => ({
  asksForMe: vi.fn(),
  deciderRefusal: vi.fn(),
  listProposals: vi.fn(),
  previewIdeaGiverMail: vi.fn(),
}));

vi.mock('../../db/permissions.js', () => ({
  getPermission: async (_mapId: string, userId: string) => state.perm[userId] ?? null,
  getMyAccess: async () => ({ permission: null, roleLabel: null, invitedByName: null, welcome: false, ideaGiver: false }),
  hasPermission: (actual: string | null, required: string) => {
    const rank: Record<string, number> = { view: 1, edit: 2, admin: 3 };
    return actual != null && rank[actual] >= rank[required];
  },
}));
vi.mock('../../services/myPageIdea.js', () => ({ MyPageIdeaError: class extends Error {}, addIdea: vi.fn(), askTiming: vi.fn() }));
vi.mock('../../db/people.js', () => ({
  listPeople: async () => [
    { userId: ADMIN, name: 'Owner', permission: 'admin', roleLabel: null, owner: true, ideaGiver: false },
    { userId: GIVER, name: 'Gina', permission: 'view', roleLabel: null, owner: false, ideaGiver: false, externalDocsSource: true },
  ],
}));

const node = (id: string, extra: Record<string, unknown>) => ({
  id, mapId: MAP, parentId: 'root', childrenIds: [], text: id, description: null, status: 'todo', percentComplete: null,
  versionId: null, reportedBy: null, externalLinks: [], attachments: [], deletedAt: null, ...extra,
});
vi.mock('../../db/maps.js', () => ({
  getMapIncludingTrash: async (id: string) =>
    id !== MAP
      ? null
      : {
          map: {
            id: MAP,
            name: 'Test map',
            statusWorkflow: [
              { id: 'todo', name: 'Todo', category: 'todo', color: '#999', position: 0 },
              { id: 'in_progress', name: 'Doing', category: 'in_progress', color: '#00f', position: 1 },
              { id: 'done', name: 'Done', category: 'done', color: '#0f0', position: 2 },
            ],
          },
          nodes: [
            node('root', { parentId: null, childrenIds: ['a', 'b', 'c'] }),
            node('a', { text: 'Dark mode', status: 'done', reportedBy: { kind: 'user', userId: GIVER } }),
            node('b', { text: 'CSV export', status: 'in_progress', reportedBy: { kind: 'user', userId: GIVER } }),
            node('c', { text: 'Not hers', reportedBy: { kind: 'user', userId: ADMIN } }),
          ],
        },
}));
vi.mock('../../db/versions.js', () => ({ listVersions: async () => [] }));
vi.mock('../../services/askRouting.js', () => ({ asksForMe: (...a: unknown[]) => src.asksForMe(...a) }));
vi.mock('../../services/proposals.js', () => ({
  deciderRefusal: (...a: unknown[]) => src.deciderRefusal(...a),
  listProposals: (...a: unknown[]) => src.listProposals(...a),
}));
vi.mock('../../services/ideaGiverMail.js', () => ({ previewIdeaGiverMail: (...a: unknown[]) => src.previewIdeaGiverMail(...a) }));

import { myPageRoutes } from '../myPage.js';
import { myIdeasRoutes } from '../myIdeas.js';

let userId: string | undefined = ADMIN;

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    Object.assign(req, { userId });
  });
  await app.register(myPageRoutes);
  await app.register(myIdeasRoutes);
  return app;
}

const url = (who = GIVER) => `/api/maps/${MAP}/my-page/preview/${who}`;

beforeEach(() => {
  userId = ADMIN;
  state.perm = { [ADMIN]: 'admin', [GIVER]: 'view' };
  src.asksForMe.mockReset().mockResolvedValue([
    { askId: 'k1', mapId: MAP, question: 'Which colour?', title: 'Theme', forMe: true, since: '2026-12-01T00:00:00Z' },
    { askId: 'k2', mapId: MAP, question: 'Someone else may answer', title: null, forMe: false, since: '2026-12-01T00:00:00Z' },
  ]);
  src.deciderRefusal.mockReset().mockResolvedValue(null);
  src.listProposals.mockReset().mockResolvedValue([
    { nodeId: 'p1', title: 'Add SSO', stage: 'proposed' },
    { nodeId: 'p2', title: 'Old one', stage: 'declined' },
  ]);
  src.previewIdeaGiverMail.mockReset().mockResolvedValue({ optedOut: false, wouldSend: true, news: { waiting: 2, newWaiting: 2, finished: [] }, subject: 'S', text: 'T', html: '<p>T</p>' });
});

describe('GET /api/maps/:id/my-page/preview/:userId', () => {
  it("gives an admin the person's ideas — the same rows as the person's own /my-ideas", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: url() });
    expect(res.statusCode).toBe(200);
    const body = res.json();

    userId = GIVER;
    const own = await app.inject({ method: 'GET', url: `/api/maps/${MAP}/my-ideas` });
    expect(own.statusCode).toBe(200);
    expect(body.ideas).toEqual(own.json().ideas);
    expect(body.ideas.map((i: { text: string }) => i.text).sort()).toEqual(['CSV export', 'Dark mode']);
    expect(body.person).toEqual({ userId: GIVER, name: 'Gina', ideaGiver: false, externalDocsSource: true });
  });

  it('waiting: the asks routed to them and the proposals they may decide; the mail without its html', async () => {
    const app = await buildApp();
    const body = (await app.inject({ method: 'GET', url: url() })).json();
    expect(body.waiting.asks.map((a: { askId: string }) => a.askId)).toEqual(['k1']);
    expect(body.waiting.proposals.map((p: { nodeId: string }) => p.nodeId)).toEqual(['p1']);
    expect(src.asksForMe).toHaveBeenCalledWith(GIVER, MAP);
    expect(src.listProposals).toHaveBeenCalledWith(MAP, GIVER);
    expect(body.mail).toEqual({ optedOut: false, wouldSend: true, news: { waiting: 2, newWaiting: 2, finished: [] }, subject: 'S', text: 'T' });

    src.deciderRefusal.mockResolvedValue({ code: 'FORBIDDEN' });
    const noDecide = (await app.inject({ method: 'GET', url: url() })).json();
    expect(noDecide.waiting.proposals).toEqual([]);
  });

  it('non-admins get 403 (the person themselves too), signed out 401', async () => {
    const app = await buildApp();
    for (const p of ['edit', 'view']) {
      state.perm[ADMIN] = p;
      expect((await app.inject({ method: 'GET', url: url() })).statusCode).toBe(403);
    }
    userId = GIVER;
    expect((await app.inject({ method: 'GET', url: url() })).statusCode).toBe(403);
    userId = undefined;
    expect((await app.inject({ method: 'GET', url: url() })).statusCode).toBe(401);
    expect(src.asksForMe).not.toHaveBeenCalled();
  });

  it('someone who is not a person on the map → 404', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: url('u-fleet') });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('PERSON_NOT_FOUND');
  });
});
