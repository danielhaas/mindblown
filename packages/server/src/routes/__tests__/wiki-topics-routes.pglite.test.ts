/**
 * Wiki topics on the HTTP surface: the real topic and docs routes over
 * PGlite, the real map guard and reader gate, an in-memory forge; only the
 * model behind the AI policy is stubbed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
const state = vi.hoisted(() => ({ ctx: null as unknown, broadcast: vi.fn(), complete: vi.fn() }));
vi.mock('../../ws.js', () => ({ broadcast: state.broadcast }));
vi.mock('../../lib/githubContext.js', () => ({ getForgeContextForMap: async () => state.ctx, getGitHubContextForMap: async () => state.ctx }));
vi.mock('@mindblown/integrations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@mindblown/integrations')>()),
  getRepoDefaultBranch: async () => 'main',
}));
// Policy `any` answers with the stub; `none` and `local` go the real way.
vi.mock('../../ai/providers/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../ai/providers/index.js')>()),
  resolveProvider: async () => ({ name: 'anthropic', model: 'stub', complete: state.complete }),
}));

import { eq, sql } from 'drizzle-orm';
import { ForgeApiError } from '@mindblown/integrations';
import type { WikiTopic } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { runDdl } from '../../db/migrate.js';
import { mapPermissions, maps, users, wikiPageTopics, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { repoDocsRoutes } from '../repoDocs.js';
import { wikiTopicRoutes } from '../wikiTopics.js';
import { _resetRepoDocsCacheForTests } from '../../services/repoDocs.js';
import { executeTool } from '../../ai/tools.js';

const sha = (s: string) => `b${[...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(16)}`;

let files: Record<string, string>;
const forge = {
  endpoint: { kind: 'github', apiBaseUrl: 'https://api.example', webBaseUrl: 'https://web.example' },
  token: 't',
  getRepoTree: async () => ({ sha: sha(Object.keys(files).join()), truncated: false, files: Object.entries(files).map(([path, text]) => ({ path, sha: sha(text), size: text.length })) }),
  getBlob: async (_o: string, _r: string, blobSha: string) => {
    const text = Object.values(files).find((t) => sha(t) === blobSha);
    if (text === undefined) throw new ForgeApiError(404, 'no blob', 'github');
    return new TextEncoder().encode(text);
  },
  createBranch: async () => {},
  deleteBranch: async () => {},
  putFile: async () => ({ commitSha: 'c0ffee1' }),
  createPullRequest: async () => ({ number: 7, url: 'https://web.example/pull/7' }),
};

let app: FastifyInstance;
let mapId: string;
let otherMapId: string;
const ids = { owner: '', editor: '', viewer: '', stranger: '' };

const call = (user: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, payload?: unknown, map = mapId) =>
  app.inject({ method, url: `/api/maps/${map}${path}`, headers: { 'x-user': user }, ...(payload !== undefined ? { payload: payload as object } : {}) });
const add = async (...names: string[]): Promise<WikiTopic[]> => (await call(ids.editor, 'POST', '/wiki/topics', { names })).json().topics;
/** What this person's sidebar is built from: the topics, and page → topic name. */
const docsOf = async (user: string) => {
  const { topics, docs } = (await call(user, 'GET', '/docs')).json() as { topics: WikiTopic[]; docs: Array<{ path: string; topicId?: string }> };
  return { topics: topics.map((t) => t.name), pages: Object.fromEntries(docs.map((d) => [d.path, topics.find((t) => t.id === d.topicId)?.name ?? null])) };
};
/** The file changes on the branch; the cached tree goes, as after a push. */
const setFiles = (next: Record<string, string>) => {
  files = next;
  _resetRepoDocsCacheForTests();
};

beforeEach(async () => {
  await truncateAll(db);
  setFiles({
    'README.md': '# Navy\n\nA fleet tracker.',
    'docs/guide.md': '# Guide\n\nHow to use navy.',
    'docs/tests.md': '# Tests\n\nHow we test.',
    'docs/hosting.md': '# Hosting\n\nThe API runs on api.navy.internal behind the proxy.',
    'packages/x/README.md': '# X',
  });
  const mk = async (name: string) => (await db.insert(users).values({ email: `${name}@test.invalid`, name }).returning())[0].id;
  Object.assign(ids, { owner: await mk('owner'), editor: await mk('editor'), viewer: await mk('viewer'), stranger: await mk('stranger') });
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: ids.owner }).returning();
  const map = async (name: string) => (await db.insert(maps).values({ name, createdBy: ids.owner, workspaceId: w.id, githubRepoOwner: 'o', githubRepoName: 'navy' }).returning())[0].id;
  mapId = await map('Navy');
  otherMapId = await map('Other');
  await db.insert(mapPermissions).values([
    { mapId, userId: ids.editor, permission: 'edit' },
    { mapId, userId: ids.viewer, permission: 'view' },
    { mapId: otherMapId, userId: ids.editor, permission: 'edit' },
  ]);
  state.ctx = { forge, owner: 'o', repo: 'navy' };
  state.broadcast.mockReset();
  state.complete.mockReset();
  app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    req.userId = req.headers['x-user'] as string | undefined;
  });
  await app.register(repoDocsRoutes);
  await app.register(wikiTopicRoutes);
});

describe('the topic list and a page’s topic', () => {
  it('the migration can run again and keeps what is there', async () => {
    await add('Overview');
    await runDdl(db);
    expect((await docsOf(ids.editor)).topics).toEqual(['Overview']);
  });

  it('add, rename, reorder, delete; a deleted topic only unsorts its pages', async () => {
    const [a, b, c] = await add('Overview', 'Testing', 'Decisions');
    expect((await call(ids.editor, 'PATCH', `/wiki/topics/${c.id}`, { position: 1 })).json().topics.map((t: WikiTopic) => t.name)).toEqual(['Decisions', 'Overview', 'Testing']);
    expect((await call(ids.editor, 'PATCH', `/wiki/topics/${a.id}`, { position: 99, name: 'Start' })).json().topics.map((t: WikiTopic) => t.name)).toEqual(['Decisions', 'Testing', 'Start']);

    const set = await call(ids.editor, 'PUT', '/wiki/page-topic', { path: 'docs/tests.md', topicId: b.id });
    expect(set.json()).toEqual({ path: 'docs/tests.md', topic: { id: b.id, name: 'Testing' } });
    expect((await docsOf(ids.editor)).pages['docs/tests.md']).toBe('Testing');
    // One topic per page: another one replaces it.
    await call(ids.editor, 'PUT', '/wiki/page-topic', { path: 'docs/tests.md', topicId: c.id });
    expect((await docsOf(ids.editor)).pages['docs/tests.md']).toBe('Decisions');
    expect(state.broadcast).toHaveBeenLastCalledWith(mapId, { type: 'docs:updated' });

    expect((await call(ids.editor, 'DELETE', `/wiki/topics/${c.id}`)).statusCode).toBe(200);
    const after = await docsOf(ids.editor);
    expect(after.topics).toEqual(['Testing', 'Start']);
    expect(after.pages).toHaveProperty(['docs/tests.md'], null);
    // Topics belong to one map.
    expect((await call(ids.editor, 'GET', '/docs', undefined, otherMapId)).json().topics).toEqual([]);
    expect((await call(ids.editor, 'DELETE', `/wiki/topics/${a.id}`, undefined, otherMapId)).statusCode).toBe(404);
    expect((await call(ids.editor, 'PUT', '/wiki/page-topic', { path: 'docs/tests.md', topicId: a.id }, otherMapId)).statusCode).toBe(404);
  });

  it('refuses bad input', async () => {
    const [a] = await add('Overview', 'Testing');
    const code = async (...args: Parameters<typeof call>) => (await call(...args)).statusCode;
    expect(await code(ids.editor, 'POST', '/wiki/topics', { names: ['overview'] })).toBe(409);
    expect(await code(ids.editor, 'POST', '/wiki/topics', { names: ['New', 'new'] })).toBe(409);
    expect(await code(ids.editor, 'POST', '/wiki/topics', { names: [' '] })).toBe(400);
    expect(await code(ids.editor, 'POST', '/wiki/topics', { names: 'New' })).toBe(400);
    expect(await code(ids.editor, 'PATCH', `/wiki/topics/${a.id}`, { name: 'TESTING' })).toBe(409);
    expect(await code(ids.editor, 'PATCH', `/wiki/topics/${a.id}`, { name: 'OVERVIEW' })).toBe(200);
    expect(await code(ids.editor, 'PATCH', `/wiki/topics/${a.id}`, {})).toBe(400);
    expect(await code(ids.editor, 'PATCH', `/wiki/topics/${a.id}`, { position: 0 })).toBe(400);
    expect(await code(ids.editor, 'PATCH', '/wiki/topics/nope', { position: 1 })).toBe(404);
    expect(await code(ids.editor, 'PUT', '/wiki/page-topic', { path: 'docs/none.md', topicId: a.id })).toBe(404);
    expect(await code(ids.editor, 'PUT', '/wiki/page-topic', { path: 'packages/x/README.md', topicId: a.id })).toBe(400);
    expect(await code(ids.editor, 'PUT', '/wiki/page-topic', { path: 'docs/guide.md' })).toBe(400);
  });

  it('a viewer and a stranger change nothing and see no suggestion', async () => {
    const [a] = await add('Overview');
    const x = '00000000-0000-4000-8000-000000000000';
    for (const user of [ids.viewer, ids.stranger]) {
      for (const [method, path, body] of [
        ['POST', '/wiki/topics', { names: ['X'] }],
        ['PATCH', `/wiki/topics/${a.id}`, { name: 'X' }],
        ['DELETE', `/wiki/topics/${a.id}`, undefined],
        ['PUT', '/wiki/page-topic', { path: 'docs/guide.md', topicId: a.id }],
        ['POST', '/wiki/topic-suggestion', undefined],
        ['GET', '/wiki/topic-suggestion', undefined],
        ['POST', `/wiki/topic-suggestion/${x}/approve`, { topics: [], pages: [] }],
        ['DELETE', `/wiki/topic-suggestion/${x}`, undefined],
      ] as const) {
        expect([method, path, (await call(user, method, path, body)).statusCode]).toEqual([method, path, 403]);
      }
    }
    expect(state.complete).not.toHaveBeenCalled();
    expect((await docsOf(ids.editor)).topics).toEqual(['Overview']);
  });

  it('a renamed file is unsorted under its new path, without a ghost of the old one', async () => {
    const [a] = await add('Overview');
    await call(ids.editor, 'PUT', '/wiki/page-topic', { path: 'docs/guide.md', topicId: a.id });
    const { 'docs/guide.md': text, ...rest } = files;
    setFiles({ ...rest, 'docs/manual.md': text });
    const { pages } = await docsOf(ids.editor);
    expect(pages).not.toHaveProperty(['docs/guide.md']);
    expect(pages['docs/manual.md']).toBeNull();
  });

  it('a reader gets neither a hidden page nor a topic only hidden pages have', async () => {
    const [secret, open] = await add('Secret servers', 'Guides', 'Empty');
    await call(ids.editor, 'PUT', '/wiki/page-topic', { path: 'docs/hosting.md', topicId: secret.id });
    await call(ids.editor, 'PUT', '/wiki/page-topic', { path: 'docs/guide.md', topicId: open.id });
    expect((await docsOf(ids.editor)).topics).toEqual(['Secret servers', 'Guides', 'Empty']);
    const raw = (await call(ids.viewer, 'GET', '/docs')).body;
    expect(raw).not.toMatch(/Secret|hosting/);
    expect(await docsOf(ids.viewer)).toEqual({ topics: ['Guides'], pages: { 'README.md': null, 'docs/guide.md': 'Guides', 'docs/tests.md': null, 'packages/x/README.md': null } });
    // The chat's list_docs, as the reader: the same.
    const listed = await executeTool('list_docs', {}, { userId: ids.viewer, mapId, surface: 'showcase' });
    expect(listed).toContain('topic: Guides');
    expect(listed).not.toMatch(/Secret|hosting/);
  });
});

describe('a new page with a topic', () => {
  const page = { path: 'docs/new.md', text: '# New', baseSha: null };

  it('is stored with the proposal and applies once the page is merged', async () => {
    const [a] = await add('Overview');
    expect((await call(ids.editor, 'POST', '/docs/propose', { ...page, topicId: a.id })).statusCode).toBe(201);
    expect((await docsOf(ids.editor)).pages).not.toHaveProperty(['docs/new.md']);
    setFiles({ ...files, 'docs/new.md': '# New' });
    expect((await docsOf(ids.viewer)).pages['docs/new.md']).toBe('Overview');
  });

  it('without a topic it does not take over the one of a page deleted at that path', async () => {
    const [a] = await add('Overview');
    await db.insert(wikiPageTopics).values({ mapId, docPath: 'docs/new.md', topicId: a.id });
    expect((await call(ids.editor, 'POST', '/docs/propose', page)).statusCode).toBe(201);
    expect(await db.select().from(wikiPageTopics)).toEqual([]);
  });

  it('a wrong topic, or one on an edit, opens no pull request', async () => {
    const [a] = await add('Overview');
    const pr = vi.spyOn(forge, 'createPullRequest');
    expect((await call(ids.editor, 'POST', '/docs/propose', { ...page, topicId: ids.owner })).statusCode).toBe(404);
    expect((await call(ids.editor, 'POST', '/docs/propose', { ...page, topicId: 7 })).statusCode).toBe(400);
    expect((await call(ids.editor, 'POST', '/docs/propose', { ...page, path: 'src/a.md', topicId: a.id })).statusCode).toBe(400);
    expect((await call(ids.editor, 'POST', '/docs/propose', { path: 'docs/guide.md', text: '# G', baseSha: 'x', topicId: a.id })).statusCode).toBe(400);
    expect(pr).not.toHaveBeenCalled();
    pr.mockRestore();
  });
});

describe('Suggest topics', () => {
  /** Sorts by title, as the prompt numbered the pages. */
  const answer = (topics: string[], byTitle: Record<string, string>) =>
    state.complete.mockImplementation(async (opts: { parts: Array<{ text: string }> }) => {
      const pages: Record<string, string> = {};
      for (const [, ref, title] of opts.parts[0].text.matchAll(/^(P\d+) \| [^|]+ \| (.+)$/gm)) if (byTitle[title]) pages[ref] = byTitle[title];
      return JSON.stringify({ topics, pages });
    });
  const suggest = async () => (await call(ids.editor, 'POST', '/wiki/topic-suggestion')).json().suggestion as { id: string; topics: string[]; pages: Array<{ path: string; topic: string | null }> };

  it('changes nothing until approved; then exactly what the person reviewed', async () => {
    answer(['Overview', 'Testing'], { Overview: 'Overview', Guide: 'Overview', Tests: 'Testing' });
    const s = await suggest();
    expect(s.topics).toEqual(['Overview', 'Testing']);
    expect(Object.fromEntries(s.pages.map((p) => [p.path, p.topic]))).toEqual({ 'README.md': 'Overview', 'docs/guide.md': 'Overview', 'docs/tests.md': 'Testing', 'docs/hosting.md': null });
    const before = await docsOf(ids.editor);
    expect(before.topics).toEqual([]);
    expect(Object.values(before.pages).every((t) => t === null)).toBe(true);
    // It waits for whoever can edit.
    expect((await call(ids.owner, 'GET', '/wiki/topic-suggestion')).json().suggestion.id).toBe(s.id);

    // Renamed one topic, moved one page, dropped another; one path is not in the repo.
    const ok = await call(ids.owner, 'POST', `/wiki/topic-suggestion/${s.id}/approve`, {
      topics: ['Overview', 'Quality'],
      pages: [
        { path: 'README.md', topic: 'Overview' },
        { path: 'docs/guide.md', topic: null },
        { path: 'docs/tests.md', topic: 'Quality' },
        { path: 'docs/hosting.md', topic: 'Overview' },
        { path: 'docs/gone.md', topic: 'Overview' },
      ],
    });
    expect(ok.statusCode).toBe(200);
    expect(await docsOf(ids.editor)).toEqual({
      topics: ['Overview', 'Quality'],
      pages: { 'README.md': 'Overview', 'docs/guide.md': null, 'docs/tests.md': 'Quality', 'docs/hosting.md': 'Overview', 'packages/x/README.md': null },
    });
    expect((await db.select().from(wikiPageTopics)).map((r) => r.docPath)).not.toContain('docs/gone.md');
    // Decided once.
    expect((await call(ids.editor, 'GET', '/wiki/topic-suggestion')).json().suggestion).toBeNull();
    expect((await call(ids.editor, 'POST', `/wiki/topic-suggestion/${s.id}/approve`, { topics: [], pages: [] })).statusCode).toBe(404);
  });

  it('asks only about pages without a topic, adds to the own list, and never doubles a topic', async () => {
    const [testing] = await add('Testing');
    await call(ids.editor, 'PUT', '/wiki/page-topic', { path: 'docs/tests.md', topicId: testing.id });
    answer(['testing', 'Guides'], { Guide: 'Guides', Hosting: 'TESTING' });
    const s = await suggest();
    expect(state.complete.mock.calls[0][0].parts[0].text).not.toContain('docs/tests.md');
    expect(s.topics).toEqual(['Testing', 'Guides']);
    // Sorted by hand meanwhile: no longer up for review.
    await call(ids.editor, 'PUT', '/wiki/page-topic', { path: 'docs/hosting.md', topicId: testing.id });
    expect((await call(ids.editor, 'GET', '/wiki/topic-suggestion')).json().suggestion.pages.map((p: { path: string }) => p.path)).not.toContain('docs/hosting.md');
    await call(ids.editor, 'POST', `/wiki/topic-suggestion/${s.id}/approve`, { topics: s.topics, pages: s.pages });
    expect((await docsOf(ids.editor)).topics).toEqual(['Testing', 'Guides']);
  });

  it('dropping it changes nothing', async () => {
    answer(['Overview'], { Guide: 'Overview' });
    const s = await suggest();
    expect((await call(ids.editor, 'DELETE', `/wiki/topic-suggestion/${s.id}`)).statusCode).toBe(204);
    expect((await call(ids.editor, 'GET', '/wiki/topic-suggestion')).json().suggestion).toBeNull();
    expect((await docsOf(ids.editor)).topics).toEqual([]);
  });

  it('a refused approval applies nothing and leaves the suggestion waiting', async () => {
    answer(['Overview'], { Guide: 'Overview' });
    const s = await suggest();
    const approve = (body: unknown) => call(ids.editor, 'POST', `/wiki/topic-suggestion/${s.id}/approve`, body);
    expect((await approve({ topics: ['A'], pages: [{ path: 'docs/guide.md', topic: 'B' }] })).statusCode).toBe(400);
    expect((await approve({ topics: ['A', 'a'], pages: [] })).statusCode).toBe(409);
    expect((await approve({ topics: ['A'] })).statusCode).toBe(400);
    expect((await docsOf(ids.editor)).topics).toEqual([]);
    expect((await call(ids.editor, 'GET', '/wiki/topic-suggestion')).json().suggestion.id).toBe(s.id);
  });

  it('follows the AI policy: none and an unconfigured local never reach a model; by hand still works', async () => {
    for (const aiPolicy of ['none', 'local'] as const) {
      await db.update(maps).set({ aiPolicy }).where(eq(maps.id, mapId));
      const res = await call(ids.editor, 'POST', '/wiki/topic-suggestion');
      expect(res.statusCode).toBe(503);
      expect(res.json().error).toMatchObject({ code: 'AI_POLICY', policy: aiPolicy });
    }
    expect(state.complete).not.toHaveBeenCalled();
    const [a] = await add('Overview');
    expect((await call(ids.editor, 'PUT', '/wiki/page-topic', { path: 'docs/guide.md', topicId: a.id })).statusCode).toBe(200);
  });

  it('an answer it cannot use, or none, stores nothing', async () => {
    state.complete.mockResolvedValueOnce('I cannot do that').mockRejectedValueOnce(new Error('down'));
    for (let i = 0; i < 2; i++) {
      const res = await call(ids.editor, 'POST', '/wiki/topic-suggestion');
      expect([res.statusCode, res.json().error.code]).toEqual([502, 'AI_FAILED']);
    }
    expect((await db.execute(sql`SELECT 1 FROM wiki_topic_suggestions`)).rows).toEqual([]);
  });
});
