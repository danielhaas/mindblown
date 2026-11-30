/**
 * GET /api/maps/:id/setup and GET /api/me/setup on the real routes and the
 * real gathering service (services/setupCatalogue.ts); the services and db
 * modules it reads from are mocked below it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const s = vi.hoisted(() => ({
  perm: 'admin' as string | null,
  map: null as Record<string, unknown> | null,
  fleetUser: false,
  slack: { configured: true, link: null } as Record<string, unknown>,
}));

vi.mock('../../db/permissions.js', () => ({
  getPermission: async () => s.perm,
  hasPermission: (perm: string | null, level: string) =>
    perm === 'admin' || (perm === 'edit' && level !== 'admin') || (perm === 'view' && level === 'view'),
}));
vi.mock('../../db/maps.js', () => ({
  getMap: async (id: string) => (s.map && id === 'm1'
    ? { map: s.map, nodes: [{ id: 'root', parentId: null, status: null, effortEstimate: null }] }
    : null),
  listMapsForUser: async () => [{ id: 'm1', name: 'Shop' }],
}));
vi.mock('../../db/fleets.js', () => ({
  getFleet: async () => ({ id: 'f1', name: 'claudia', autoCheckBlockers: true }),
  isFleetUser: async () => s.fleetUser,
}));
vi.mock('../../db/versions.js', () => ({
  listVersions: async () => [{ id: 'v1', name: 'V1', status: 'active' }],
}));
vi.mock('../../db/digestMails.js', () => ({ getDigestMailEnabled: async () => true }));
vi.mock('../../db/answerer.js', () => ({ getAnswerer: async () => ({ answererName: null, effective: 'Daniel' }) }));
vi.mock('../../lib/githubContext.js', () => ({ getMapForgeKind: async () => 'github' }));
vi.mock('../../lib/forgeProblem.js', () => ({ forgeProblemForMap: async () => null }));
vi.mock('../../services/trustPolicy.js', () => ({
  getTrustPolicy: async () => ({ policy: { trustedUserIds: ['u1'] }, isDefault: true }),
}));
vi.mock('../../services/webhooks.js', () => ({
  listWebhooks: async () => [
    { slackChannel: 'C0123ABCD', events: ['ticket.proposed'], active: true },
    { slackChannel: null, events: [], active: true },
  ],
}));
vi.mock('../../services/slack.js', () => ({ getSlackSettings: async () => s.slack }));

import { setupCatalogueRoutes } from '../setupCatalogue.js';

async function buildApp(userId: string | null): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    if (userId) req.userId = userId;
  });
  await app.register(setupCatalogueRoutes);
  return app;
}

const byId = (entries: Array<{ id: string; on: boolean }>) => Object.fromEntries(entries.map((e) => [e.id, e]));

beforeEach(() => {
  s.perm = 'admin';
  s.fleetUser = false;
  s.slack = { configured: true, link: null };
  s.map = {
    id: 'm1',
    name: 'Shop',
    description: '<p>A shop</p>',
    rootNodeId: 'root',
    fleetId: 'f1',
    maxActiveClaims: 2,
    githubRepoOwner: 'o',
    githubRepoName: 'r',
    dispatchGate: ['version:v1'],
    deployProbe: null,
    statusWorkflow: [],
  };
});

describe('GET /api/maps/:id/setup', () => {
  it('reads every map entry from the services', async () => {
    const res = await (await buildApp('u1')).inject({ method: 'GET', url: '/api/maps/m1/setup' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ mapId: 'm1', mapName: 'Shop' });
    const e = byId(body.entries);
    expect(e.description).toMatchObject({ on: true, scope: 'map' });
    expect(e.repository).toMatchObject({ on: true, detail: 'Connected to o/r.', settingsAnchor: 'repository' });
    expect(e.fleet).toMatchObject({ on: true, detail: 'Fleet "claudia" takes up to 2 tickets at a time.' });
    expect(e['trusted-people'].on).toBe(true);
    expect(e.versions.on).toBe(true);
    expect(e['fleet-auto-check'].on).toBe(true);
    expect(e['deploy-probe']).toMatchObject({ on: false, settingsAnchor: 'deploy-probe' });
    expect(e['slack-channel']).toMatchObject({ on: true, detail: 'Posts to C0123ABCD.' });
    expect(e['slack-approvals'].on).toBe(true);
  });

  it('403 for a member who is not a map admin', async () => {
    s.perm = 'edit';
    const res = await (await buildApp('u2')).inject({ method: 'GET', url: '/api/maps/m1/setup' });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  });

  it('401 signed out, 404 for a missing map', async () => {
    expect((await (await buildApp(null)).inject({ method: 'GET', url: '/api/maps/m1/setup' })).statusCode).toBe(401);
    expect((await (await buildApp('u1')).inject({ method: 'GET', url: '/api/maps/nope/setup' })).statusCode).toBe(404);
  });
});

describe('GET /api/me/setup', () => {
  it("reads the person's own settings", async () => {
    s.slack = { configured: true, link: { slackUserId: 'U012AB3CD', verifiedAt: '2026-11-01T00:00:00Z', mutedMapIds: ['m1'], digest: true } };
    const res = await (await buildApp('u1')).inject({ method: 'GET', url: '/api/me/setup' });
    expect(res.statusCode).toBe(200);
    const e = byId(res.json().entries);
    expect(e['slack-link']).toMatchObject({ on: true, scope: 'person', settingsAnchor: 'slack' });
    expect(e['slack-digest'].on).toBe(true);
    expect(e['daily-mail']).toMatchObject({ on: true, settingsAnchor: 'daily-mail' });
    expect(e['answerer-name']).toMatchObject({ on: false, detail: expect.stringContaining('"Daniel"') });
    expect(e['muted-maps']).toMatchObject({ on: true, detail: 'Muted: Shop.' });
  });

  it('401 signed out, 403 for a fleet service user', async () => {
    expect((await (await buildApp(null)).inject({ method: 'GET', url: '/api/me/setup' })).statusCode).toBe(401);
    s.fleetUser = true;
    expect((await (await buildApp('fleet')).inject({ method: 'GET', url: '/api/me/setup' })).statusCode).toBe(403);
  });
});
