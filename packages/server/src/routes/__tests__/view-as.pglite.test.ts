/**
 * "View as": an admin sees the app as another person, read-only. Runs the
 * real auth routes, middleware and system routes against PGlite, so what is
 * pinned here is what a view-as token can and cannot reach.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());

import { db } from '../../db/connection.js';
import { users, viewAsSessions } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { authRoutes, markPasswordChanged, signLongLivedToken, signToken, signViewAsToken, verifyToken, _resetRevocationCacheForTests } from '../../auth.js';
import { registerAuthMiddleware } from '../../middleware/auth.js';
import { viewAsRefusal } from '../../lib/viewAs.js';
import { systemRoutes } from '../system.js';

let app: FastifyInstance;
let ada: { id: string; email: string };
let mia: { id: string; email: string };
let otherAdmin: { id: string };
let fleet: { id: string };

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const session = (u: { id: string; email: string }) => bearer(signToken({ userId: u.id, email: u.email }));
const start = (headers: Record<string, string>, userId: unknown) =>
  app.inject({ method: 'POST', url: '/api/system/view-as', headers, payload: { userId } });

beforeEach(async () => {
  await truncateAll(db);
  _resetRevocationCacheForTests();
  const add = async (name: string, extra: object = {}) =>
    (await db.insert(users).values({ name, email: `${name}@example.com`, ...extra }).returning())[0];
  ada = await add('ada', { isAdmin: true });
  mia = await add('mia');
  otherAdmin = await add('other', { isAdmin: true });
  fleet = await add('fleet', { kind: 'fleet' });

  app = Fastify({ logger: false });
  await app.register(authRoutes);
  await registerAuthMiddleware(app);
  await app.register(systemRoutes);
  // Stand-ins for a write and for the private reads, behind the real middleware.
  app.post('/api/maps', async () => ({ wrote: true }));
  app.get('/api/api-keys', async () => ({ keys: ['secret'] }));
  app.get('/api/auth/github/status', async () => ({ connected: true }));
  await app.ready();
});

afterEach(() => app.close());

describe('starting', () => {
  it('lists only people who may be viewed', async () => {
    const res = await app.inject({ url: '/api/system/view-as', headers: session(ada) });
    expect(res.json().people).toEqual([{ id: mia.id, name: 'mia', email: mia.email }]);
  });

  it('gives an admin a token for the person and logs it', async () => {
    const res = await start(session(ada), mia.id);
    expect(res.statusCode).toBe(200);
    expect(res.json().name).toBe('mia');
    expect(await db.select().from(viewAsSessions)).toMatchObject([
      { adminId: ada.id, adminEmail: ada.email, targetId: mia.id, targetEmail: mia.email },
    ]);
  });

  it('refuses non-admins, robots on an admin credential, and signed-out callers', async () => {
    const robot = bearer(signLongLivedToken({ userId: ada.id, email: ada.email, kind: 'headless' }));
    for (const headers of [session(mia), robot, {}]) {
      expect((await start(headers, mia.id)).statusCode).toBe(403);
      expect((await app.inject({ url: '/api/system/view-as', headers })).statusCode).toBe(403);
    }
    expect(await db.select().from(viewAsSessions)).toHaveLength(0);
  });

  it('refuses another admin, a fleet user, and ids that are no user', async () => {
    expect((await start(session(ada), otherAdmin.id)).statusCode).toBe(403);
    expect((await start(session(ada), fleet.id)).statusCode).toBe(403);
    expect((await start(session(ada), '00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
    expect((await start(session(ada), 'mia')).statusCode).toBe(400);
    expect(await db.select().from(viewAsSessions)).toHaveLength(0);
  });
});

describe('a view-as session', () => {
  let viewAs: Record<string, string>;
  beforeEach(async () => {
    viewAs = bearer((await start(session(ada), mia.id)).json().token);
  });
  const me = () => app.inject({ url: '/api/auth/me', headers: viewAs });

  it('reads as the person', async () => {
    expect((await me()).json()).toMatchObject({ id: mia.id, isAdmin: false });
  });

  it('writes nothing, the credential routes included', async () => {
    for (const url of ['/api/maps', '/api/auth/long-lived-token', '/api/auth/change-password', '/api/system/view-as']) {
      const res = await app.inject({ method: 'POST', url, headers: viewAs, payload: {} });
      expect(res.statusCode, url).toBe(403);
      expect(res.json().error.code, url).toBe('VIEW_AS_READ_ONLY');
    }
  });

  it('does not reach credentials or connected accounts, however the path is written', async () => {
    for (const url of ['/api/api-keys', '/api/auth/github/status', '/api/%61pi-keys']) {
      const res = await app.inject({ url, headers: viewAs });
      expect(res.statusCode, url).toBe(403);
      expect(res.json().error.code, url).toBe('VIEW_AS_PRIVATE');
    }
  });

  it('is no bearer token to code that does not ask for one', () => {
    expect(() => verifyToken(viewAs.authorization.slice(7))).toThrow();
  });

  it('expires after 30 minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31 * 60_000 });
    try {
      expect((await me()).statusCode).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends when the admin stops being one, or the person becomes one', async () => {
    await db.update(users).set({ isAdmin: false }).where(eq(users.id, ada.id));
    expect((await me()).statusCode).toBe(401);
    await db.update(users).set({ isAdmin: true });
    expect((await me()).statusCode).toBe(401);
  });

  it('ends when the admin changes their password', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 5_000 });
    try {
      await markPasswordChanged(ada.id);
      expect((await me()).statusCode).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a token naming a non-admin as the viewer is refused', async () => {
    viewAs = bearer(signViewAsToken({ userId: mia.id, impersonatedBy: mia.id }));
    expect((await me()).statusCode).toBe(401);
  });
});

describe('viewAsRefusal', () => {
  const get = (routePattern: string, query: unknown = {}) => viewAsRefusal({ method: 'GET', routePattern, query })?.code ?? null;

  it('closes the reads that hand out credentials, and the one that stores', () => {
    for (const p of [
      '/api/auth/gitea/authorize',
      '/api/integrations/github/repositories',
      '/api/fleets/:id/credentials',
      '/api/me/slack',
      '/api/maps/:id/webhooks',
      '/api/maps/:id/calendar-url',
    ]) {
      expect(get(p), p).toBe('VIEW_AS_PRIVATE');
    }
    expect(get('/api/maps/:id/release-forecast', { refresh: '1' })).toBe('VIEW_AS_READ_ONLY');
  });

  it('leaves the ordinary reads open', () => {
    for (const p of ['/api/auth/me', '/api/maps', '/api/maps/:id', '/api/maps/:id/release-forecast', '/api/approvals', '/api/maps/:id/wiki']) {
      expect(get(p), p).toBeNull();
    }
  });
});
