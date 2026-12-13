/**
 * Onboarding 1/6 on the real permission routes: POST /share takes a role
 * label (display only) and a personal line, stores the label with the
 * inviter on the membership or the pending invite, and hands both to the
 * mail; GET /access tells the caller their level and welcome; POST
 * /access/welcome-seen dismisses it — with view access, not edit.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const getPermissionMock = vi.fn();
const setPermissionMock = vi.fn();
const createPendingInviteMock = vi.fn();
const getMyAccessMock = vi.fn();
const markWelcomeSeenMock = vi.fn();
const sendMailMock = vi.fn();
const suggestionsMock = vi.fn();
let usersFound: Array<{ id: string; kind: string; name?: string; email?: string }> = [];

vi.mock('../../db/permissions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db/permissions.js')>();
  return {
    ...actual,
    getPermission: (...a: unknown[]) => getPermissionMock(...a),
    setPermission: (...a: unknown[]) => setPermissionMock(...a),
    createPendingInvite: (...a: unknown[]) => createPendingInviteMock(...a),
    getMyAccess: (...a: unknown[]) => getMyAccessMock(...a),
    markWelcomeSeen: (...a: unknown[]) => markWelcomeSeenMock(...a),
    shareSuggestions: (...a: unknown[]) => suggestionsMock(...a),
  };
});
vi.mock('../../db/connection.js', () => {
  const chain = { from: () => chain, where: () => chain, limit: async () => usersFound };
  return { db: { select: () => chain } };
});
vi.mock('../../db/fleets.js', () => ({ isFleetUser: async () => false }));
vi.mock('../../lib/email.js', () => ({ sendMapInvitationEmail: (...a: unknown[]) => sendMailMock(...a) }));

import { permissionRoutes } from '../permissions.js';

const MAP_ID = '11111111-1111-1111-1111-111111111111';
const CALLER = 'u-dan';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    req.userId = CALLER;
  });
  await app.register(permissionRoutes);
  return app;
}

beforeEach(() => {
  for (const m of [getPermissionMock, setPermissionMock, createPendingInviteMock, getMyAccessMock, markWelcomeSeenMock, sendMailMock, suggestionsMock]) m.mockReset();
  sendMailMock.mockResolvedValue(undefined);
  usersFound = [];
});

describe('POST /api/maps/:mapId/share — role label and personal line', () => {
  it('an existing user: the label and inviter go on the membership, both go to the mail', async () => {
    getPermissionMock.mockResolvedValue('admin');
    usersFound = [{ id: 'u-anna', kind: 'person', name: 'Anna Berg', email: 'anna@example.com' }];
    setPermissionMock.mockResolvedValue({ mapId: MAP_ID, userId: 'u-anna', permission: 'view', roleLabel: 'Contributor' });
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/api/maps/${MAP_ID}/share`,
      payload: { email: 'anna@example.com', permission: 'view', roleLabel: '  Contributor ', note: 'Welcome aboard' },
    });
    await app.close();

    expect(res.statusCode).toBe(201);
    // The row as the list shows it: the dialog names the person at once, not "User".
    expect(res.json()).toMatchObject({ userId: 'u-anna', userName: 'Anna Berg', userEmail: 'anna@example.com', userKind: 'person' });
    expect(setPermissionMock).toHaveBeenCalledWith(MAP_ID, 'u-anna', 'view', { roleLabel: 'Contributor', invitedBy: CALLER });
    expect(sendMailMock).toHaveBeenCalledWith(expect.objectContaining({
      mapId: MAP_ID, inviterId: CALLER, recipientEmail: 'anna@example.com', isNewUser: false, roleLabel: 'Contributor', note: 'Welcome aboard',
    }));
  });

  it('a new user: the label goes on the pending invite', async () => {
    getPermissionMock.mockResolvedValue('admin');
    createPendingInviteMock.mockResolvedValue({ id: 'i1', email: 'neo@example.com', permission: 'edit', roleLabel: 'Reviewer' });
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/api/maps/${MAP_ID}/share`,
      payload: { email: 'neo@example.com', permission: 'edit', roleLabel: 'Reviewer' },
    });
    await app.close();

    expect(res.statusCode).toBe(201);
    expect(createPendingInviteMock).toHaveBeenCalledWith(MAP_ID, 'neo@example.com', 'edit', CALLER, 'Reviewer');
    expect(sendMailMock).toHaveBeenCalledWith(expect.objectContaining({ isNewUser: true, roleLabel: 'Reviewer', note: null }));
  });

  it('the label never changes the access level', async () => {
    getPermissionMock.mockResolvedValue('admin');
    usersFound = [{ id: 'u-anna', kind: 'person' }];
    setPermissionMock.mockResolvedValue({});
    const app = await buildApp();
    await app.inject({ method: 'POST', url: `/api/maps/${MAP_ID}/share`, payload: { email: 'anna@example.com', permission: 'view', roleLabel: 'admin' } });
    await app.close();
    expect(setPermissionMock.mock.calls[0][2]).toBe('view');
  });

  it('a non-text role label is a 400', async () => {
    getPermissionMock.mockResolvedValue('admin');
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: `/api/maps/${MAP_ID}/share`, payload: { email: 'a@b.c', permission: 'view', roleLabel: 7 } });
    await app.close();
    expect(res.statusCode).toBe(400);
    expect(sendMailMock).not.toHaveBeenCalled();
  });
});

describe('GET /api/maps/:mapId/access', () => {
  it("answers the caller's own level, role and welcome", async () => {
    getPermissionMock.mockResolvedValue('view');
    getMyAccessMock.mockResolvedValue({ permission: 'view', roleLabel: 'Contributor', invitedByName: 'Dan', welcome: true });
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP_ID}/access` });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ permission: 'view', roleLabel: 'Contributor', invitedByName: 'Dan', welcome: true });
    expect(getMyAccessMock).toHaveBeenCalledWith(MAP_ID, CALLER);
  });

  it('a non-member is refused', async () => {
    getPermissionMock.mockResolvedValue(null);
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP_ID}/access` });
    await app.close();
    expect(res.statusCode).toBe(403);
  });
});

describe('POST /api/maps/:mapId/access/welcome-seen', () => {
  it('a view-only member dismisses their welcome', async () => {
    getPermissionMock.mockResolvedValue('view');
    markWelcomeSeenMock.mockResolvedValue(undefined);
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: `/api/maps/${MAP_ID}/access/welcome-seen` });
    await app.close();
    expect(res.statusCode).toBe(204);
    expect(markWelcomeSeenMock).toHaveBeenCalledWith(MAP_ID, CALLER);
  });
});

describe('GET /api/maps/:mapId/share-suggestions (#847)', () => {
  it('an admin gets the people from their other maps', async () => {
    getPermissionMock.mockResolvedValue('admin');
    suggestionsMock.mockResolvedValue([{ userId: 'u-maren', name: 'Maren', email: 'maren@example.com', fromMap: 'Sonarpipe' }]);
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP_ID}/share-suggestions` });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(res.json().people[0].name).toBe('Maren');
    expect(suggestionsMock).toHaveBeenCalledWith(MAP_ID, CALLER);
  });

  it('an editor is refused and nothing is looked up', async () => {
    getPermissionMock.mockResolvedValue('edit');
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP_ID}/share-suggestions` });
    await app.close();
    expect(res.statusCode).toBe(403);
    expect(suggestionsMock).not.toHaveBeenCalled();
  });
});
