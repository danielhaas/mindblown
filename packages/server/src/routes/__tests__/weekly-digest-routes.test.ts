/**
 * The weekly message routes (Onboarding 5/6) — the real plugin, the service
 * and db stubbed. What the routes own: who may switch what (the person's
 * own opt-out per map, the owner's switch and weekday), validation, and
 * who may preview whose message.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const MAP = 'mmmm-mmmm';
const state = vi.hoisted(() => ({ perm: {} as Record<string, string | null>, fleet: false, ideaGiver: false }));
const idea = vi.hoisted(() => ({ setPerson: vi.fn(), preview: vi.fn() }));
const svc = vi.hoisted(() => ({ preview: vi.fn(), member: vi.fn(), members: vi.fn(), mine: vi.fn() }));
const db = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), setPerson: vi.fn() }));

vi.mock('../../services/weeklyDigest.js', () => ({
  previewWeekly: (...a: unknown[]) => svc.preview(...a),
  isWeeklyMember: (...a: unknown[]) => svc.member(...a),
  weeklyMembers: (...a: unknown[]) => svc.members(...a),
  myWeekly: (...a: unknown[]) => svc.mine(...a),
}));
vi.mock('../../db/weeklyDigests.js', () => ({
  getMapWeekly: (...a: unknown[]) => db.get(...a),
  setMapWeekly: (...a: unknown[]) => db.set(...a),
  setPersonEnabled: (...a: unknown[]) => db.setPerson(...a),
}));
vi.mock('../../db/ideaGiverMails.js', () => ({ setPersonEnabled: (...a: unknown[]) => idea.setPerson(...a) }));
vi.mock('../../services/ideaGiverMail.js', () => ({ previewIdeaGiverMail: (...a: unknown[]) => idea.preview(...a) }));
vi.mock('../../db/fleets.js', () => ({ isFleetUser: async () => state.fleet }));
vi.mock('../../db/permissions.js', () => ({
  getPermission: async (mapId: string) => state.perm[mapId] ?? null,
  getMyAccess: async () => ({ ideaGiver: state.ideaGiver }),
  hasPermission: (actual: string | null, required: string) => {
    const rank: Record<string, number> = { view: 1, edit: 2, admin: 3 };
    return actual != null && rank[actual] >= rank[required];
  },
}));

import { weeklyDigestRoutes } from '../weeklyDigest.js';

let userId: string | undefined = 'u1';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    Object.assign(req, { userId });
  });
  await app.register(weeklyDigestRoutes);
  return app;
}

beforeEach(() => {
  userId = 'u1';
  state.perm = { [MAP]: 'view' };
  state.fleet = false;
  state.ideaGiver = false;
  for (const f of [...Object.values(svc), ...Object.values(db), ...Object.values(idea)]) f.mockReset();
  idea.preview.mockResolvedValue({ wouldSend: true, subject: 'Navy: 1 decision waiting' });
  db.get.mockResolvedValue({ enabled: true, weekday: 5 });
  db.set.mockImplementation(async (_m: string, patch: object) => ({ enabled: true, weekday: 5, ...patch }));
  svc.preview.mockResolvedValue({ userId: 'x', wouldSend: true });
  svc.member.mockResolvedValue(true);
  svc.members.mockResolvedValue([{ userId: 'u2', name: 'Maren', permission: 'view', optedOut: false }]);
  svc.mine.mockResolvedValue([]);
});

describe('the person\'s opt-out', () => {
  it('switches it off for one map they can view', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'PUT', url: `/api/me/weekly-digest/${MAP}`, payload: { enabled: false } });
    expect(res.statusCode).toBe(200);
    expect(db.setPerson).toHaveBeenCalledWith('u1', MAP, false);
  });

  it('refuses a map they are not on, a non-boolean, a fleet user', async () => {
    const app = await buildApp();
    expect((await app.inject({ method: 'PUT', url: '/api/me/weekly-digest/other', payload: { enabled: false } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: `/api/me/weekly-digest/${MAP}`, payload: { enabled: 'no' } })).statusCode).toBe(400);
    state.fleet = true;
    expect((await app.inject({ method: 'GET', url: '/api/me/weekly-digest' })).statusCode).toBe(403);
    expect(db.setPerson).not.toHaveBeenCalled();
  });
});

describe('the map\'s switch and weekday', () => {
  it('a viewer reads it without the member list; an admin gets the members', async () => {
    const app = await buildApp();
    const v = (await app.inject({ method: 'GET', url: `/api/maps/${MAP}/weekly-digest` })).json();
    expect(v).toEqual({ enabled: true, weekday: 5, canManage: false });
    state.perm[MAP] = 'admin';
    expect((await app.inject({ method: 'GET', url: `/api/maps/${MAP}/weekly-digest` })).json().members).toHaveLength(1);
  });

  it('only an admin changes it, with a valid weekday', async () => {
    const app = await buildApp();
    expect((await app.inject({ method: 'PUT', url: `/api/maps/${MAP}/weekly-digest`, payload: { enabled: false } })).statusCode).toBe(403);
    state.perm[MAP] = 'admin';
    expect((await app.inject({ method: 'PUT', url: `/api/maps/${MAP}/weekly-digest`, payload: { weekday: 7 } })).statusCode).toBe(400);
    const res = await app.inject({ method: 'PUT', url: `/api/maps/${MAP}/weekly-digest`, payload: { enabled: false, weekday: 1 } });
    expect(res.json()).toEqual({ enabled: false, weekday: 1 });
    expect(db.set).toHaveBeenCalledWith(MAP, { enabled: false, weekday: 1 });
  });
});

describe('preview', () => {
  it('a viewer previews their own', async () => {
    const app = await buildApp();
    expect((await app.inject({ method: 'GET', url: `/api/maps/${MAP}/weekly-digest/preview` })).statusCode).toBe(200);
    expect(svc.preview).toHaveBeenCalledWith(MAP, 'u1');
  });

  it("another member's: admins only, and only a member", async () => {
    const app = await buildApp();
    expect((await app.inject({ method: 'GET', url: `/api/maps/${MAP}/weekly-digest/preview?userId=u2` })).statusCode).toBe(403);
    state.perm[MAP] = 'admin';
    expect((await app.inject({ method: 'GET', url: `/api/maps/${MAP}/weekly-digest/preview?userId=u2` })).statusCode).toBe(200);
    expect(svc.preview).toHaveBeenCalledWith(MAP, 'u2');
    svc.member.mockResolvedValue(false);
    expect((await app.inject({ method: 'GET', url: `/api/maps/${MAP}/weekly-digest/preview?userId=stranger` })).statusCode).toBe(404);
  });

  it('no access to the map: 403 from the guard', async () => {
    state.perm = {};
    const app = await buildApp();
    expect((await app.inject({ method: 'GET', url: `/api/maps/${MAP}/weekly-digest/preview` })).statusCode).toBe(403);
  });
});

describe("the idea-giver's short mail (My page 7/7)", () => {
  it('the person switches it off for one map, alone or with the weekly one', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'PUT', url: `/api/me/weekly-digest/${MAP}`, payload: { ideaMail: false } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ mapId: MAP, ideaMail: false });
    expect(idea.setPerson).toHaveBeenCalledWith('u1', MAP, false);
    expect(db.setPerson).not.toHaveBeenCalled();
    expect((await app.inject({ method: 'PUT', url: `/api/me/weekly-digest/${MAP}`, payload: { ideaMail: 'off' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: `/api/me/weekly-digest/${MAP}`, payload: {} })).statusCode).toBe(400);
  });

  it('previews their own, only as the map\'s idea-giver', async () => {
    const app = await buildApp();
    expect((await app.inject({ method: 'GET', url: `/api/maps/${MAP}/idea-mail/preview` })).statusCode).toBe(404);
    state.ideaGiver = true;
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP}/idea-mail/preview` });
    expect(res.statusCode).toBe(200);
    expect(res.json().subject).toBe('Navy: 1 decision waiting');
    expect(idea.preview).toHaveBeenCalledWith(MAP, 'u1');
  });
});
