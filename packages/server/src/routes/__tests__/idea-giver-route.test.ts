/**
 * PUT /api/maps/:mapId/permissions/:userId/idea-giver — My page 1/7.
 * The real plugin, the DB layer stubbed. What the route owns: admin only,
 * a boolean body, a fleet refused, no membership → 404, the flag forwarded.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const getPermissionMock = vi.fn();
const setIdeaGiverMock = vi.fn();
const isFleetUserMock = vi.fn();

vi.mock('../../db/permissions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db/permissions.js')>();
  return {
    ...actual,
    getPermission: (...args: unknown[]) => getPermissionMock(...args),
    setIdeaGiver: (...args: unknown[]) => setIdeaGiverMock(...args),
  };
});
vi.mock('../../db/fleets.js', () => ({ isFleetUser: (...a: unknown[]) => isFleetUserMock(...a) }));
vi.mock('../../lib/email.js', () => ({ sendMapInvitationEmail: vi.fn() }));

import { permissionRoutes } from '../permissions.js';

const MAP_ID = 'mmmm-mmmm-mmmm-mmmm';
const CALLER = 'uuuu-uuuu-uuuu-uuuu';
const url = (u = 'u-rita') => `/api/maps/${MAP_ID}/permissions/${u}/idea-giver`;

async function buildApp(authed = true): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    if (authed) req.userId = CALLER;
  });
  await app.register(permissionRoutes);
  return app;
}

beforeEach(() => {
  getPermissionMock.mockReset().mockResolvedValue('admin');
  isFleetUserMock.mockReset().mockResolvedValue(false);
  setIdeaGiverMock.mockReset().mockImplementation(async (mapId: string, userId: string, ideaGiver: boolean) => ({ mapId, userId, ideaGiver }));
});

describe('PUT …/permissions/:userId/idea-giver', () => {
  it('an admin marks and unmarks a member; the flag reaches the DB layer', async () => {
    const app = await buildApp();
    const on = await app.inject({ method: 'PUT', url: url(), payload: { ideaGiver: true } });
    const off = await app.inject({ method: 'PUT', url: url(), payload: { ideaGiver: false } });
    await app.close();
    expect(on.statusCode).toBe(200);
    expect(on.json()).toEqual({ mapId: MAP_ID, userId: 'u-rita', ideaGiver: true });
    expect(off.json().ideaGiver).toBe(false);
    expect(setIdeaGiverMock.mock.calls).toEqual([
      [MAP_ID, 'u-rita', true],
      [MAP_ID, 'u-rita', false],
    ]);
  });

  it('an editor is refused 403', async () => {
    getPermissionMock.mockResolvedValue('edit');
    const app = await buildApp();
    const res = await app.inject({ method: 'PUT', url: url(), payload: { ideaGiver: true } });
    await app.close();
    expect(res.statusCode).toBe(403);
    expect(setIdeaGiverMock).not.toHaveBeenCalled();
  });

  it('no user 401', async () => {
    const app = await buildApp(false);
    const res = await app.inject({ method: 'PUT', url: url(), payload: { ideaGiver: true } });
    await app.close();
    expect(res.statusCode).toBe(401);
  });

  it('a non-boolean body is 400', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'PUT', url: url(), payload: { ideaGiver: 'yes' } });
    await app.close();
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
    expect(setIdeaGiverMock).not.toHaveBeenCalled();
  });

  it('a fleet is refused 400', async () => {
    isFleetUserMock.mockResolvedValue(true);
    const app = await buildApp();
    const res = await app.inject({ method: 'PUT', url: url('u-fleet'), payload: { ideaGiver: true } });
    await app.close();
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('FLEET_USER');
    expect(setIdeaGiverMock).not.toHaveBeenCalled();
  });

  it('someone not on the map is 404', async () => {
    setIdeaGiverMock.mockResolvedValue(null);
    const app = await buildApp();
    const res = await app.inject({ method: 'PUT', url: url('u-stranger'), payload: { ideaGiver: true } });
    await app.close();
    expect(res.statusCode).toBe(404);
  });
});
