/**
 * What readers may see (Onboarding 2/6), end to end: the real repo-docs
 * routes mounted over PGlite and an in-memory forge — nothing of the rule
 * is mocked. A Navy-like repo: `deploy/README.md` (hosting details), a
 * doc naming an internal host, a `.env`, and ordinary docs and code.
 *
 *   - view user: the hidden files are not listed, 404 by URL, 404 through
 *     read_repo_file, gone from search_repo results, and Ask's tools
 *     answer that the file is not there;
 *   - edit user: everything, hidden docs marked with the reason;
 *   - admin: sees the default rule set and what it hides, unhides a file;
 *   - a tour chapter citing a hidden file leaves it out for a reader.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
const forgeState = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock('../../lib/githubContext.js', () => ({
  getForgeContextForMap: async () => forgeState.ctx,
  getGitHubContextForMap: async () => forgeState.ctx,
}));
vi.mock('@mindblown/integrations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@mindblown/integrations')>()),
  getRepoDefaultBranch: async () => 'main',
}));

import { eq } from 'drizzle-orm';
import { ForgeApiError } from '@mindblown/integrations';
import { READER_VISIBILITY_DEFAULT, READER_VISIBILITY_DEFAULT_HIDDEN } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { mapPermissions, maps, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { repoDocsRoutes } from '../repoDocs.js';
import { _resetRepoDocsCacheForTests } from '../../services/repoDocs.js';
import { _resetRepoCodeCacheForTests } from '../../services/repoCode.js';
import { _resetReaderScansForTests } from '../../services/readerVisibility.js';
import { executeTool } from '../../ai/tools.js';
import * as showcase from '../../services/showcase.js';

const FILES: Record<string, string> = {
  'README.md': '# Navy\n\nA fleet tracker.',
  'docs/guide.md': '# Guide\n\nHow to use navy.',
  'docs/hosting.md': '# Hosting\n\nThe API runs on api.navy.internal behind the proxy.',
  'deploy/README.md': '# Deploy\n\nSSH to the box and run navy-deploy.sh. 30 KB of hosting details.',
  '.env': 'NAVY_DB=postgres://navy@db/navy\n',
  'src/app.ts': "// navy-deploy.sh is called by the pipeline\nexport const app = 'navy';\n",
};

const sha = (s: string) => `b${[...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(16)}`;

function memoryForge(files: Record<string, string>) {
  return {
    endpoint: { kind: 'github', apiBaseUrl: 'https://api.example', webBaseUrl: 'https://web.example' },
    token: 't',
    async getRepoTree() {
      return { sha: 'tree-1', truncated: false, files: Object.entries(files).map(([path, text]) => ({ path, sha: sha(text), size: text.length })) };
    },
    async getBlob(_o: string, _r: string, blobSha: string) {
      for (const text of Object.values(files)) if (sha(text) === blobSha) return new TextEncoder().encode(text);
      throw new ForgeApiError(404, 'no blob', 'github');
    },
    async searchCode() {
      return [];
    },
  };
}

let mapId = '';
const ids = { owner: '', editor: '', viewer: '' };

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    req.userId = (req.headers['x-user'] as string) || undefined;
  });
  await app.register(repoDocsRoutes);
  return app;
}

beforeEach(async () => {
  await truncateAll(db);
  _resetRepoDocsCacheForTests();
  _resetRepoCodeCacheForTests();
  _resetReaderScansForTests();
  const [o] = await db.insert(users).values({ email: 'o@test.invalid', name: 'Owner' }).returning();
  const [e] = await db.insert(users).values({ email: 'e@test.invalid', name: 'Edda' }).returning();
  const [v] = await db.insert(users).values({ email: 'v@test.invalid', name: 'Vic' }).returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: o.id }).returning();
  const [m] = await db.insert(maps).values({ name: 'Navy', createdBy: o.id, workspaceId: w.id, githubRepoOwner: 'o', githubRepoName: 'navy' }).returning();
  await db.insert(mapPermissions).values([
    { mapId: m.id, userId: e.id, permission: 'edit' },
    { mapId: m.id, userId: v.id, permission: 'view' },
  ]);
  Object.assign(ids, { owner: o.id, editor: e.id, viewer: v.id });
  mapId = m.id;
  forgeState.ctx = { forge: memoryForge(FILES), owner: 'o', repo: 'navy' };
});

async function get(app: FastifyInstance, user: string, url: string) {
  return app.inject({ method: 'GET', url, headers: { 'x-user': user } });
}

describe('the doc list and read routes', () => {
  it('a view user does not see deploy/, the .env or a doc naming an internal host — not listed, 404 by URL', async () => {
    const app = await buildApp();
    const list = await get(app, ids.viewer, `/api/maps/${mapId}/docs`);
    expect(list.statusCode).toBe(200);
    expect(list.json().docs.map((d: { path: string }) => d.path)).toEqual(['docs/guide.md', 'README.md']);

    const byUrl = await get(app, ids.viewer, `/api/maps/${mapId}/docs/file?path=${encodeURIComponent('deploy/README.md')}`);
    expect(byUrl.statusCode).toBe(404);
    // The same answer as a path that does not exist: nothing tells it apart.
    const missing = await get(app, ids.viewer, `/api/maps/${mapId}/docs/file?path=${encodeURIComponent('deploy/NOPE.md')}`);
    expect(byUrl.json().error.message.replace('README', 'NOPE')).toBe(missing.json().error.message);
    expect((await get(app, ids.viewer, `/api/maps/${mapId}/docs/file?path=${encodeURIComponent('docs/hosting.md')}`)).statusCode).toBe(404);
    expect((await get(app, ids.viewer, `/api/maps/${mapId}/docs/file?path=README.md`)).statusCode).toBe(200);
  });

  it('the list carries the titles, read once per blob; nothing of a hidden page reaches a view user', async () => {
    const forge = memoryForge(FILES);
    const getBlob = vi.spyOn(forge, 'getBlob');
    forgeState.ctx = { forge, owner: 'o', repo: 'navy' };
    const app = await buildApp();
    const titles = (body: string) => Object.fromEntries((JSON.parse(body).docs as Array<{ path: string; title?: string }>).map((d) => [d.path, d.title]));
    const mine = await get(app, ids.viewer, `/api/maps/${mapId}/docs`);
    expect(titles(mine.body)).toEqual({ 'README.md': 'Navy', 'docs/guide.md': 'Guide' });
    expect(mine.body).not.toMatch(/hosting|deploy/i);
    // Files outside the wiki have none.
    expect(titles((await get(app, ids.editor, `/api/maps/${mapId}/docs`)).body)).toEqual({ 'README.md': 'Navy', 'docs/guide.md': 'Guide', 'docs/hosting.md': 'Hosting', 'deploy/README.md': undefined });
    const reads = getBlob.mock.calls.length;
    await get(app, ids.editor, `/api/maps/${mapId}/docs`);
    expect(getBlob).toHaveBeenCalledTimes(reads);
  });

  it('an edit user sees everything, the hidden docs marked with the reason', async () => {
    const app = await buildApp();
    const list = await get(app, ids.editor, `/api/maps/${mapId}/docs`);
    const docs = list.json().docs as Array<{ path: string; readerHidden?: string }>;
    expect(docs.map((d) => d.path)).toEqual(['deploy/README.md', 'docs/guide.md', 'docs/hosting.md', 'README.md']);
    expect(docs.find((d) => d.path === 'deploy/README.md')?.readerHidden).toBe('it sits in deploy/, which is hidden from readers');
    expect(docs.find((d) => d.path === 'docs/hosting.md')?.readerHidden).toMatch(/internal host \(api\.navy\.internal\)/);
    expect(docs.find((d) => d.path === 'README.md')?.readerHidden).toBeUndefined();

    const doc = await get(app, ids.editor, `/api/maps/${mapId}/docs/file?path=${encodeURIComponent('deploy/README.md')}`);
    expect(doc.statusCode).toBe(200);
    expect(doc.json().text).toContain('hosting details');
    expect(doc.json().readerHidden).toMatch(/deploy\//);
  });
});

describe('the AI repo tools (read_repo_file / search_repo over MCP)', () => {
  it('read: a hidden file does not exist for a view user; an edit user reads it', async () => {
    const app = await buildApp();
    for (const path of ['deploy/README.md', '.env']) {
      const res = await get(app, ids.viewer, `/api/maps/${mapId}/repo/file?path=${encodeURIComponent(path)}`);
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('NOT_FOUND');
    }
    expect((await get(app, ids.viewer, `/api/maps/${mapId}/repo/file?path=src/app.ts`)).statusCode).toBe(200);
    const edit = await get(app, ids.editor, `/api/maps/${mapId}/repo/file?path=${encodeURIComponent('deploy/README.md')}`);
    expect(edit.statusCode).toBe(200);
    expect(edit.json().text).toContain('navy-deploy.sh');
  });

  it('search: a view user gets no line of a hidden file; an edit user gets them all', async () => {
    const app = await buildApp();
    const paths = async (user: string) =>
      ((await get(app, user, `/api/maps/${mapId}/repo/search?q=navy`)).json().matches as Array<{ path: string }>).map((m) => m.path);
    const reader = new Set(await paths(ids.viewer));
    expect([...reader].sort()).toEqual(['docs/guide.md', 'README.md', 'src/app.ts'].sort());
    const editor = new Set(await paths(ids.editor));
    expect(editor.has('deploy/README.md')).toBe(true);
    expect(editor.has('.env')).toBe(true);
    expect(editor.has('docs/hosting.md')).toBe(true);
  });

  it("Ask's tools (in-app chat, as the reader): read_doc and read_repo_file say the file is not there", async () => {
    const ctx = { userId: ids.viewer, mapId, surface: 'showcase' as const };
    const list = await executeTool('list_docs', {}, ctx);
    expect(list).not.toContain('deploy/README.md');
    expect(await executeTool('read_doc', { path: 'deploy/README.md' }, ctx)).toMatch(/^Error: No document 'deploy\/README\.md'/);
    expect(await executeTool('read_repo_file', { path: 'deploy/README.md' }, ctx)).toMatch(/^Error: No file 'deploy\/README\.md'/);
    const hits = await executeTool('search_repo', { query: 'navy-deploy' }, ctx);
    expect(hits).not.toContain('deploy/README.md');
    expect(hits).toContain('src/app.ts');
    // An editor's Ask sees it, marked.
    const editorList = await executeTool('list_docs', {}, { userId: ids.editor, mapId, surface: 'showcase' });
    expect(editorList).toContain('deploy/README.md');
    expect(editorList).toContain('hidden from readers: it sits in deploy/');
  });
});

describe('the setting (admin, from the Wiki tab)', () => {
  it('shows the default rule set and what it hides; the owner unhides one file; edit may not change it', async () => {
    const app = await buildApp();
    const view = await get(app, ids.owner, `/api/maps/${mapId}/docs/visibility`);
    expect(view.statusCode).toBe(200);
    expect(view.json().isDefault).toBe(true);
    expect(view.json().setting).toEqual(READER_VISIBILITY_DEFAULT);
    expect(view.json().setting.hidden).toEqual(READER_VISIBILITY_DEFAULT_HIDDEN);
    expect(view.json().hiddenDocs.map((d: { path: string }) => d.path)).toEqual(['deploy/README.md', 'docs/hosting.md']);

    expect((await get(app, ids.editor, `/api/maps/${mapId}/docs/visibility`)).statusCode).toBe(403);
    const refused = await app.inject({
      method: 'PUT',
      url: `/api/maps/${mapId}/docs/visibility`,
      headers: { 'x-user': ids.editor },
      payload: { hidden: [], shown: [], hideFlagged: false },
    });
    expect(refused.statusCode).toBe(403);

    const saved = await app.inject({
      method: 'PUT',
      url: `/api/maps/${mapId}/docs/visibility`,
      headers: { 'x-user': ids.owner },
      payload: { ...READER_VISIBILITY_DEFAULT, shown: ['deploy/README.md'] },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().isDefault).toBe(false);
    expect(saved.json().hiddenDocs.map((d: { path: string }) => d.path)).toEqual(['docs/hosting.md']);
    const list = await get(app, ids.viewer, `/api/maps/${mapId}/docs`);
    expect(list.json().docs.map((d: { path: string }) => d.path)).toContain('deploy/README.md');

    const bad = await app.inject({ method: 'PUT', url: `/api/maps/${mapId}/docs/visibility`, headers: { 'x-user': ids.owner }, payload: { hidden: 'deploy' } });
    expect(bad.statusCode).toBe(400);
  });

  async function put(app: FastifyInstance, payload: unknown) {
    const res = await app.inject({ method: 'PUT', url: `/api/maps/${mapId}/docs/visibility`, headers: { 'x-user': ids.owner }, payload: payload as object });
    expect(res.statusCode).toBe(200);
    return res;
  }
  const readerPaths = async (app: FastifyInstance, user: string) =>
    ((await get(app, user, `/api/maps/${mapId}/docs`)).json().docs as Array<{ path: string; readerHidden?: string }>);
  const searchPaths = async (app: FastifyInstance, user: string, q: string) =>
    new Set(((await get(app, user, `/api/maps/${mapId}/repo/search?q=${q}`)).json().matches as Array<{ path: string }>).map((m) => m.path));

  it('a path the owner hides is gone for a view user — list, read, AI read and search; an edit user sees it marked', async () => {
    const app = await buildApp();
    await put(app, { ...READER_VISIBILITY_DEFAULT, hidden: [...READER_VISIBILITY_DEFAULT.hidden, 'docs/guide.md', 'src/**'] });

    expect((await readerPaths(app, ids.viewer)).map((d) => d.path)).toEqual(['README.md']);
    expect((await get(app, ids.viewer, `/api/maps/${mapId}/docs/file?path=${encodeURIComponent('docs/guide.md')}`)).statusCode).toBe(404);
    expect((await get(app, ids.viewer, `/api/maps/${mapId}/repo/file?path=${encodeURIComponent('src/app.ts')}`)).statusCode).toBe(404);
    expect([...(await searchPaths(app, ids.viewer, 'navy'))]).toEqual(['README.md']);

    const marked = await readerPaths(app, ids.editor);
    expect(marked.find((d) => d.path === 'docs/guide.md')?.readerHidden).toBe('it matches docs/guide.md');
    expect((await get(app, ids.editor, `/api/maps/${mapId}/docs/file?path=${encodeURIComponent('docs/guide.md')}`)).statusCode).toBe(200);
    expect((await get(app, ids.editor, `/api/maps/${mapId}/repo/file?path=${encodeURIComponent('src/app.ts')}`)).statusCode).toBe(200);
    expect((await searchPaths(app, ids.editor, 'navy')).has('src/app.ts')).toBe(true);
  });

  it('a default the owner unhides becomes visible to a view user — list, read, AI read and search', async () => {
    const app = await buildApp();
    // Drop the folder rule for deploy/ … and unhide the doc the text scan flags.
    await put(app, {
      ...READER_VISIBILITY_DEFAULT,
      hidden: READER_VISIBILITY_DEFAULT.hidden.filter((g) => !g.includes('deploy')),
      shown: [...READER_VISIBILITY_DEFAULT.shown, 'docs/hosting.md'],
    });
    expect((await readerPaths(app, ids.viewer)).map((d) => d.path)).toEqual(['deploy/README.md', 'docs/guide.md', 'docs/hosting.md', 'README.md']);
    expect((await get(app, ids.viewer, `/api/maps/${mapId}/docs/file?path=${encodeURIComponent('deploy/README.md')}`)).statusCode).toBe(200);
    expect((await get(app, ids.viewer, `/api/maps/${mapId}/repo/file?path=${encodeURIComponent('deploy/README.md')}`)).json().text).toContain('navy-deploy.sh');
    const hits = await searchPaths(app, ids.viewer, 'navy');
    expect(hits.has('deploy/README.md')).toBe(true);
    expect(hits.has('docs/hosting.md')).toBe(true);
    // The .env stays hidden: its rule was not touched.
    expect(hits.has('.env')).toBe(false);
    expect((await get(app, ids.viewer, `/api/maps/${mapId}/repo/file?path=.env`)).statusCode).toBe(404);
    // Nothing is marked for the editor any more but the .env (not a doc).
    expect((await readerPaths(app, ids.editor)).every((d) => !d.readerHidden)).toBe(true);

    // Back to the defaults: hidden again.
    await put(app, null);
    expect((await readerPaths(app, ids.viewer)).map((d) => d.path)).toEqual(['docs/guide.md', 'README.md']);
  });
});

describe('tours', () => {
  it('a chapter whose "Where this lives" lists deploy/ship.sh shows it to an admin, not to a view-only reader — no blank entry left', async () => {
    await showcase.saveShowcase(mapId, ids.owner, { status: 'published' });
    const chapter = await showcase.createChapter(mapId, {
      title: 'How it ships',
      body: 'It ships.',
      status: 'published',
      sources: [{ path: 'deploy/ship.sh' }, { path: 'deploy/README.md', section: 'Deploy' }, { path: 'src/app.ts' }],
    });
    await showcase.createDive(mapId, chapter.id, ids.owner, { title: 'Rollback', body: '- It rolls back.', sources: [{ path: 'src/app.ts' }, { path: '.github/workflows/ci.yml' }], state: 'published' });
    const reader = await showcase.getShowcaseView(mapId, ids.viewer);
    expect(reader.chapters[0].sources).toEqual([{ path: 'src/app.ts' }]);
    expect(reader.chapters[0].dives.map((d) => d.sources)).toEqual([[{ path: 'src/app.ts' }]]);
    const admin = await showcase.getShowcaseView(mapId, ids.owner);
    expect(admin.chapters[0].sources.map((x) => x.path)).toEqual(['deploy/ship.sh', 'deploy/README.md', 'src/app.ts']);
    const editor = await showcase.getShowcaseView(mapId, ids.editor);
    expect(editor.chapters[0].sources[0]).toMatchObject({ path: 'deploy/ship.sh' });
  });

  it('a map whose owner shows deploy/ cites it to readers as before', async () => {
    await db.update(maps).set({ readerVisibility: { ...READER_VISIBILITY_DEFAULT, shown: [...READER_VISIBILITY_DEFAULT.shown, 'deploy/**'] } }).where(eq(maps.id, mapId));
    await showcase.saveShowcase(mapId, ids.owner, { status: 'published' });
    await showcase.createChapter(mapId, { title: 'How it ships', body: 'It ships.', status: 'published', sources: [{ path: 'deploy/ship.sh' }, { path: 'src/app.ts' }] });
    const reader = await showcase.getShowcaseView(mapId, ids.viewer);
    expect(reader.chapters[0].sources.map((x) => x.path)).toEqual(['deploy/ship.sh', 'src/app.ts']);
  });
});
