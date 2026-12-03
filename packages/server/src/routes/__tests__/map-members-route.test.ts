/**
 * Route tests for GET /api/maps/:mapId/members — the candidate list the
 * assignee picker reads.
 *
 * The interesting property is the permission gate. /permissions is
 * admin-only because it exposes the sharing surface; members answers a
 * different question ("who works on this map?") and must be readable by
 * anyone with view access, or an editor could never populate the picker
 * they are allowed to write to. Emails go only to the map's admins and
 * to each caller on their own row: view access goes to outsiders.
 *
 * Mock pattern mirrors phase-node-routes.test.ts — stub the DB layer,
 * exercise route wiring without Postgres.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Persistent per test (not `Once`): since #403 the plugin's map guard asks
// getPermission before the handler asks it again.
const getPermissionMock = vi.fn();
const listPermissionsMock = vi.fn();

vi.mock('../../db/permissions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db/permissions.js')>();
  return {
    ...actual,
    getPermission: (...args: unknown[]) => getPermissionMock(...args),
    listPermissions: (...args: unknown[]) => listPermissionsMock(...args),
  };
});
vi.mock('../../lib/email.js', () => ({ sendMapInvitationEmail: vi.fn() }));

import { permissionRoutes } from '../permissions.js';

const MAP_ID = 'mmmm-mmmm-mmmm-mmmm';
const CALLER = 'uuuu-uuuu-uuuu-uuuu';

async function buildApp(authed = true): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    if (authed) req.userId = CALLER;
  });
  await app.register(permissionRoutes);
  return app;
}

beforeEach(() => {
  getPermissionMock.mockReset();
  listPermissionsMock.mockReset();
  listPermissionsMock.mockResolvedValue([
    { mapId: MAP_ID, userId: 'u-dan', permission: 'admin', userName: 'Daniel Haas', userEmail: 'dan@example.com' },
    { mapId: MAP_ID, userId: 'u-tom', permission: 'edit', userName: 'Thomas', userEmail: 'tom@example.com', userKind: 'person', roleLabel: 'Contributor' },
    { mapId: MAP_ID, userId: 'u-fleet', permission: 'edit', userName: 'Fleet: claudia', userEmail: 'fleet-1@fleets.invalid', userKind: 'fleet' },
  ]);
});

describe('GET /api/maps/:mapId/members', () => {
  it('returns the assignable people with emails to a map admin', async () => {
    getPermissionMock.mockResolvedValue('admin');
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP_ID}/members` });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(res.json().members).toEqual([
      { userId: 'u-dan', name: 'Daniel Haas', email: 'dan@example.com', permission: 'admin', roleLabel: null, kind: 'person' },
      { userId: 'u-tom', name: 'Thomas', email: 'tom@example.com', permission: 'edit', roleLabel: 'Contributor', kind: 'person' },
      { userId: 'u-fleet', name: 'Fleet: claudia', email: 'fleet-1@fleets.invalid', permission: 'edit', roleLabel: null, kind: 'fleet' },
    ]);
  });

  it('is readable with view access, but without anyone else\'s email', async () => {
    getPermissionMock.mockResolvedValue('view');
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP_ID}/members` });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(res.json().members).toEqual([
      { userId: 'u-dan', name: 'Daniel Haas', permission: 'admin', roleLabel: null, kind: 'person' },
      { userId: 'u-tom', name: 'Thomas', permission: 'edit', roleLabel: 'Contributor', kind: 'person' },
      { userId: 'u-fleet', name: 'Fleet: claudia', permission: 'edit', roleLabel: null, kind: 'fleet' },
    ]);
    expect(res.body).not.toContain('@');
  });

  it('gives an editor no emails either', async () => {
    getPermissionMock.mockResolvedValue('edit');
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP_ID}/members` });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(res.json().members.every((m: { email?: string }) => m.email === undefined)).toBe(true);
  });

  it('shows a non-admin caller their own email', async () => {
    getPermissionMock.mockResolvedValue('view');
    listPermissionsMock.mockResolvedValue([
      { mapId: MAP_ID, userId: 'u-dan', permission: 'admin', userName: 'Daniel Haas', userEmail: 'dan@example.com' },
      { mapId: MAP_ID, userId: CALLER, permission: 'view', userName: 'Viewer', userEmail: 'me@example.com', userKind: 'person' },
    ]);
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP_ID}/members` });
    await app.close();

    const members = res.json().members as Array<{ userId: string; email?: string }>;
    expect(members.find((m) => m.userId === CALLER)?.email).toBe('me@example.com');
    expect(members.find((m) => m.userId === 'u-dan')?.email).toBeUndefined();
  });

  it('403s for a caller with no permission on the map', async () => {
    getPermissionMock.mockResolvedValue(null);
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP_ID}/members` });
    await app.close();

    expect(res.statusCode).toBe(403);
    expect(listPermissionsMock).not.toHaveBeenCalled();
  });

  it('401s when unauthenticated', async () => {
    const app = await buildApp(false);
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP_ID}/members` });
    await app.close();

    expect(res.statusCode).toBe(401);
  });
});
