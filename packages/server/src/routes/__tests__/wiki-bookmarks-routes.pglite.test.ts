/**
 * Wiki bookmarks 2/3 on the HTTP surface: the real routes over PGlite and
 * the real map guard; only the doc read (services/repoDocs) is stubbed.
 *
 *   - a view-only reader stars a page and a section; both list after a
 *     fresh request, `scope: 'mine'`; another reader sees none of them;
 *   - the label defaults to the heading text / page title;
 *   - starring the same thing twice answers the existing one (200);
 *   - remove: own → 204; someone else's → 404;
 *   - team bookmarks (3/3): an editor pins two sections, reorders and
 *     renames them; a view-only reader sees both in that order and gets 403
 *     on pin, rename, move and unpin; the editor unpins;
 *   - a doc that does not exist → 404; no docPath → 400; a non-member → 403.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());

const DOCS: Record<string, string> = {
  'docs/guide.md': '# User guide\n\nIntro.\n\n## Getting started\n\nSteps.\n\n```md\n# not a heading\n```\n\n## Getting started\n\nAgain.\n',
};

vi.mock('../../services/repoDocs.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/repoDocs.js')>();
  return {
    ...actual,
    readRepoDoc: async (_mapId: string, path: string) => {
      const text = DOCS[path];
      if (text === undefined) throw new actual.RepoDocsError(404, 'NOT_FOUND', `No document '${path}' on main`);
      return { path, sha: 's', size: text.length, text, utf8: true, webUrl: `https://web/${path}` };
    },
  };
});

import { db } from '../../db/connection.js';
import { mapPermissions, maps, users, wikiBookmarks, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { wikiBookmarkRoutes } from '../wikiBookmarks.js';

let app: FastifyInstance;
let mapId: string;
let owner: string;
let rita: string;
let eddie: string;
let bob: string;
let stranger: string;

async function as(userId: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) {
  return app.inject({ method, url, headers: { 'x-test-user': userId }, ...(payload !== undefined ? { payload: payload as object } : {}) });
}

beforeEach(async () => {
  await truncateAll(db);
  const mk = async (email: string) => (await db.insert(users).values({ email, name: email.split('@')[0] }).returning())[0].id;
  owner = await mk('owner@example.com');
  rita = await mk('rita@example.com');
  eddie = await mk('eddie@example.com');
  bob = await mk('bob@example.com');
  stranger = await mk('stranger@example.com');
  const [ws] = await db.insert(workspaces).values({ name: 'W', slug: `w-${Math.random()}`, ownerId: owner }).returning();
  const [map] = await db.insert(maps).values({ workspaceId: ws.id, name: 'Docs map', createdBy: owner }).returning();
  mapId = map.id;
  await db.insert(mapPermissions).values([
    { mapId, userId: rita, permission: 'view' },
    { mapId, userId: bob, permission: 'view' },
    { mapId, userId: eddie, permission: 'edit' },
  ]);
  app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    req.userId = req.headers['x-test-user'] as string | undefined;
  });
  await app.register(wikiBookmarkRoutes);
});

const base = () => `/api/maps/${mapId}/wiki/bookmarks`;

describe('wiki bookmarks routes', () => {
  it('a view-only reader stars a page and a section; only they see them', async () => {
    const page = await as(rita, 'POST', base(), { docPath: 'docs/guide.md' });
    expect(page.statusCode).toBe(201);
    expect(page.json().bookmark).toMatchObject({ docPath: 'docs/guide.md', headingId: null, label: 'User guide', scope: 'mine' });

    const section = await as(rita, 'POST', base(), { docPath: 'docs/guide.md', headingId: 'getting-started-1' });
    expect(section.statusCode).toBe(201);
    expect(section.json().bookmark).toMatchObject({ headingId: 'getting-started-1', label: 'Getting started' });

    const named = await as(rita, 'POST', base(), { docPath: 'docs/guide.md', headingId: 'getting-started', label: 'Setup' });
    expect(named.json().bookmark.label).toBe('Setup');

    const list = await as(rita, 'GET', base());
    expect(list.statusCode).toBe(200);
    expect(list.json().bookmarks.map((b: { label: string }) => b.label)).toEqual(['User guide', 'Getting started', 'Setup']);
    expect(list.json().bookmarks.every((b: { scope: string }) => b.scope === 'mine')).toBe(true);

    expect((await as(bob, 'GET', base())).json().bookmarks).toEqual([]);
  });

  it('starring the same page twice answers the one already there', async () => {
    const first = await as(rita, 'POST', base(), { docPath: 'docs/guide.md' });
    const again = await as(rita, 'POST', base(), { docPath: 'docs/guide.md' });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ created: false, bookmark: { id: first.json().bookmark.id } });
    // Another reader may star the same page: one row each.
    expect((await as(bob, 'POST', base(), { docPath: 'docs/guide.md' })).statusCode).toBe(201);
  });

  it('removes only your own', async () => {
    const id = (await as(rita, 'POST', base(), { docPath: 'docs/guide.md' })).json().bookmark.id;
    expect((await as(bob, 'DELETE', `${base()}/${id}`)).statusCode).toBe(404);
    expect((await as(rita, 'DELETE', `${base()}/${id}`)).statusCode).toBe(204);
    expect((await as(rita, 'GET', base())).json().bookmarks).toEqual([]);
    expect((await as(rita, 'DELETE', `${base()}/${id}`)).statusCode).toBe(404);
    expect((await as(rita, 'DELETE', `${base()}/not-a-uuid`)).statusCode).toBe(404);
  });

  it('an editor pins two sections and reorders them; a view-only reader sees them in that order and cannot change them', async () => {
    const first = await as(eddie, 'POST', base(), { docPath: 'docs/guide.md', headingId: 'getting-started', scope: 'team' });
    expect(first.statusCode).toBe(201);
    expect(first.json().bookmark).toMatchObject({ scope: 'team', label: 'Getting started', createdBy: eddie });
    const second = await as(eddie, 'POST', base(), { docPath: 'docs/guide.md', headingId: 'getting-started-1', scope: 'team', label: 'Again' });
    expect(second.statusCode).toBe(201);
    // Pinning the same section again answers the pin already there.
    expect((await as(eddie, 'POST', base(), { docPath: 'docs/guide.md', headingId: 'getting-started', scope: 'team' })).statusCode).toBe(200);
    const a = first.json().bookmark;
    const b = second.json().bookmark;

    // Reorder: the second goes before the first.
    const moved = await as(eddie, 'PATCH', `${base()}/${b.id}`, { position: a.position - 1 });
    expect(moved.statusCode).toBe(200);
    const renamed = await as(eddie, 'PATCH', `${base()}/${a.id}`, { label: 'Start with setup' });
    expect(renamed.json().bookmark).toMatchObject({ id: a.id, label: 'Start with setup', scope: 'team' });

    // Rita's own bookmark comes after the team list.
    await as(rita, 'POST', base(), { docPath: 'docs/guide.md' });
    const seen = (await as(rita, 'GET', base())).json().bookmarks;
    expect(seen.map((x: { label: string; scope: string }) => [x.scope, x.label])).toEqual([
      ['team', 'Again'],
      ['team', 'Start with setup'],
      ['mine', 'User guide'],
    ]);

    // A view-only reader: no pin, rename, move or unpin.
    const pin = await as(rita, 'POST', base(), { docPath: 'docs/guide.md', scope: 'team' });
    expect(pin.statusCode).toBe(403);
    expect(pin.json().error.code).toBe('FORBIDDEN');
    expect((await as(rita, 'PATCH', `${base()}/${a.id}`, { label: 'Mine now' })).statusCode).toBe(403);
    expect((await as(rita, 'PATCH', `${base()}/${a.id}`, { position: 99 })).statusCode).toBe(403);
    expect((await as(rita, 'DELETE', `${base()}/${a.id}`)).statusCode).toBe(403);
    expect((await as(eddie, 'GET', base())).json().bookmarks.filter((x: { scope: string }) => x.scope === 'team')).toHaveLength(2);

    // The editor unpins.
    expect((await as(eddie, 'DELETE', `${base()}/${a.id}`)).statusCode).toBe(204);
    expect((await as(rita, 'GET', base())).json().bookmarks.map((x: { label: string }) => x.label)).toEqual(['Again', 'User guide']);
  });

  it('validates a change and a scope', async () => {
    const id = (await as(eddie, 'POST', base(), { docPath: 'docs/guide.md', scope: 'team' })).json().bookmark.id;
    expect((await as(eddie, 'PATCH', `${base()}/${id}`, {})).statusCode).toBe(400);
    expect((await as(eddie, 'PATCH', `${base()}/${id}`, { label: '  ' })).statusCode).toBe(400);
    expect((await as(eddie, 'PATCH', `${base()}/${id}`, { position: 'first' })).statusCode).toBe(400);
    expect((await as(eddie, 'POST', base(), { docPath: 'docs/guide.md', scope: 'everyone' })).statusCode).toBe(400);
    // Someone else's own bookmark does not exist for you, editor or not.
    const ritas = (await as(rita, 'POST', base(), { docPath: 'docs/guide.md' })).json().bookmark.id;
    expect((await as(eddie, 'PATCH', `${base()}/${ritas}`, { label: 'x' })).statusCode).toBe(404);
    // Your own may be renamed.
    expect((await as(rita, 'PATCH', `${base()}/${ritas}`, { label: 'Guide' })).json().bookmark.label).toBe('Guide');
  });

  it('refuses a missing doc, a missing docPath and a non-member', async () => {
    const missing = await as(rita, 'POST', base(), { docPath: 'docs/gone.md' });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('DOC_NOT_FOUND');
    expect((await as(rita, 'POST', base(), {})).statusCode).toBe(400);
    expect((await as(stranger, 'GET', base())).statusCode).toBe(403);
    expect((await as(stranger, 'POST', base(), { docPath: 'docs/guide.md' })).statusCode).toBe(403);
  });
});
