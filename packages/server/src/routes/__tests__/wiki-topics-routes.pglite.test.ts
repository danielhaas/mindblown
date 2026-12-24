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
vi.mock('../../lib/githubContext.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/githubContext.js')>()),
  getForgeContextForMap: async () => state.ctx,
  getGitHubContextForMap: async () => state.ctx,
  getForgeBindingForMap: async () => ({ repo: { forge: 'github' }, bindingKey: 'test-binding' }),
  getMapForgeKind: async () => 'github',
}));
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
import type { WikiSetupStatus, WikiTopic, WikiTopicSuggestion } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { runDdl } from '../../db/migrate.js';
import { mapPermissions, maps, users, wikiPageTopics, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { repoDocsRoutes } from '../repoDocs.js';
import { wikiBookmarkRoutes } from '../wikiBookmarks.js';
import { wikiSetupRoutes } from '../wikiSetup.js';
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
  await app.register(wikiBookmarkRoutes);
  await app.register(wikiSetupRoutes);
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
    answer(['Overview', 'Testing'], { Navy: 'Overview', Guide: 'Overview', Tests: 'Testing' });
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

describe('Propose a structure (the setup card)', () => {
  /** The stub's answer; pages and "Start here" by title, as the prompt numbered them. */
  const answer = (topics: string[], byTitle: Record<string, string>, startHere: Record<string, string>) =>
    state.complete.mockImplementation(async (opts: { parts: Array<{ text: string }> }) => {
      const ref = new Map([...opts.parts[0].text.matchAll(/^(P\d+) \| [^|]+ \| (.+)$/gm)].map(([, r, title]) => [title, r]));
      return JSON.stringify({
        topics,
        pages: Object.fromEntries(Object.entries(byTitle).map(([title, t]) => [ref.get(title), t])),
        startHere: Object.entries(startHere).map(([title, reason]) => ({ page: ref.get(title), reason })),
      });
    });
  const propose = () => call(ids.editor, 'POST', '/wiki/topic-suggestion', { structure: true });
  const proposed = async () => (await propose()).json().suggestion as WikiTopicSuggestion;
  const waiting = async () => (await call(ids.editor, 'GET', '/wiki/topic-suggestion')).json().suggestion as WikiTopicSuggestion | null;
  const approve = (id: string, body: object) => call(ids.editor, 'POST', `/wiki/topic-suggestion/${id}/approve`, body);
  const pins = async (user = ids.viewer) =>
    ((await call(user, 'GET', '/wiki/bookmarks')).json().bookmarks as Array<{ scope: string; docPath: string; label: string }>).filter((b) => b.scope === 'team').map((b) => [b.docPath, b.label]);
  const step = async () => ((await call(ids.owner, 'GET', '/wiki-setup')).json() as WikiSetupStatus).steps.find((s) => s.id === 'structure');
  const everything = () => answer(['For users', 'Quality'], { Navy: 'For users', Guide: 'For users', Tests: 'Quality' }, { Guide: 'How to use it.', Hosting: 'Where it runs.', Tests: 'How it is checked.' });

  it('proposes, writes nothing, then applies in one approval what the person made of it', async () => {
    everything();
    expect(await step()).toMatchObject({ state: 'open', action: 'propose-structure' });
    const s = await proposed();
    expect(s.topics).toEqual(['For users', 'Quality']);
    expect(s.startHere).toEqual([
      { path: 'docs/guide.md', reason: 'How to use it.' },
      // It names an internal host: a view-only reader cannot open it.
      { path: 'docs/hosting.md', reason: 'Where it runs.', readerHidden: expect.any(String) },
      { path: 'docs/tests.md', reason: 'How it is checked.' },
    ]);
    expect((await docsOf(ids.editor)).topics).toEqual([]);
    expect(await pins()).toEqual([]);
    expect(await step()).toMatchObject({ state: 'open', action: 'review-structure' });

    const res = await approve(s.id, {
      topics: ['Handbook', 'Quality'],
      pages: s.pages.map((p) => ({ path: p.path, topic: p.topic === 'For users' ? 'Handbook' : p.topic })),
      startHere: ['docs/guide.md', 'docs/tests.md', 'docs/gone.md'],
    });
    expect(res.statusCode).toBe(200);
    expect(await docsOf(ids.editor)).toEqual({
      topics: ['Handbook', 'Quality'],
      pages: { 'README.md': 'Handbook', 'docs/guide.md': 'Handbook', 'docs/tests.md': 'Quality', 'docs/hosting.md': null, 'packages/x/README.md': null },
    });
    expect(await pins()).toEqual([
      ['docs/guide.md', 'Guide'],
      ['docs/tests.md', 'Tests'],
    ]);
    expect(await waiting()).toBeNull();
    expect(await step()).toMatchObject({ state: 'done', action: null, detail: '2 topics and 2 "Start here" pages.' });
    // Nothing is missing any more.
    expect((await propose()).statusCode).toBe(409);
    expect(state.complete).toHaveBeenCalledTimes(1);
  });

  it('with topics but no pins only "Start here" is asked for and proposed; the topics stay', async () => {
    const [own] = await add('Own');
    await call(ids.editor, 'PUT', '/wiki/page-topic', { path: 'docs/guide.md', topicId: own.id });
    everything();
    const s = await proposed();
    expect(state.complete.mock.calls[0][0].systemPrompt).not.toContain('"topics"');
    expect(s).toMatchObject({ topics: [], pages: [] });
    expect(s.startHere.map((p) => p.path)).toEqual(['docs/guide.md', 'docs/hosting.md', 'docs/tests.md']);
    await approve(s.id, { topics: [], pages: [], startHere: ['docs/guide.md'] });
    expect(await docsOf(ids.editor)).toMatchObject({ topics: ['Own'], pages: { 'docs/guide.md': 'Own', 'docs/tests.md': null } });
    expect(await pins()).toEqual([['docs/guide.md', 'Guide']]);
  });

  it('with pins but no topics only topics are proposed; the pins stay', async () => {
    await call(ids.editor, 'POST', '/wiki/bookmarks', { docPath: 'README.md', label: 'Mine', scope: 'team' });
    everything();
    const s = await proposed();
    expect(s.startHere).toEqual([]);
    await approve(s.id, { topics: s.topics, pages: s.pages });
    expect((await docsOf(ids.editor)).topics).toEqual(['For users', 'Quality']);
    expect(await pins()).toEqual([['README.md', 'Mine']]);
  });

  it('a page pinned by a person while the proposal waits: their list stays as it is', async () => {
    everything();
    const s = await proposed();
    await call(ids.editor, 'POST', '/wiki/bookmarks', { docPath: 'README.md', label: 'Mine', scope: 'team' });
    expect((await waiting())!.startHere).toEqual([]);
    expect((await approve(s.id, { topics: s.topics, pages: s.pages, startHere: ['docs/guide.md'] })).statusCode).toBe(200);
    expect(await pins()).toEqual([['README.md', 'Mine']]);
  });

  it('one that waits comes back as it is, and neither kind of suggestion loses the other', async () => {
    everything();
    const s = await proposed();
    expect((await proposed()).id).toBe(s.id);
    expect(state.complete).toHaveBeenCalledTimes(1);
    // "Suggest topics" replaces the topics only.
    const again = (await call(ids.editor, 'POST', '/wiki/topic-suggestion')).json().suggestion as WikiTopicSuggestion;
    expect(again.id).not.toBe(s.id);
    expect(again.startHere).toEqual(s.startHere);

    // New topics that wait on a map with topics are still there after "Start here" was proposed.
    await call(ids.editor, 'DELETE', `/wiki/topic-suggestion/${again.id}`);
    await add('Own');
    const topicsOnly = (await call(ids.editor, 'POST', '/wiki/topic-suggestion')).json().suggestion as WikiTopicSuggestion;
    expect(topicsOnly.startHere).toEqual([]);
    expect(await step()).toMatchObject({ action: 'propose-structure' });
    const merged = await proposed();
    expect(merged.pages).toEqual(topicsOnly.pages);
    expect(merged.startHere).toHaveLength(3);
  });

  it('a page deleted while it waits is neither shown nor pinned; a wrong list applies nothing', async () => {
    everything();
    const s = await proposed();
    const { 'docs/guide.md': _gone, ...rest } = files;
    setFiles(rest);
    expect((await waiting())!.startHere.map((p) => p.path)).toEqual(['docs/hosting.md', 'docs/tests.md']);
    for (const startHere of ['docs/tests.md', [7], ['a', 'b', 'c', 'd', 'e', 'f']]) expect((await approve(s.id, { topics: [], pages: [], startHere })).statusCode).toBe(400);
    expect(await pins()).toEqual([]);
    expect((await waiting())!.id).toBe(s.id);
  });

  it('AI off, an archived map, no pages, a viewer: nothing is asked', async () => {
    expect((await call(ids.viewer, 'POST', '/wiki/topic-suggestion', { structure: true })).statusCode).toBe(403);
    await db.update(maps).set({ aiPolicy: 'none' }).where(eq(maps.id, mapId));
    expect((await propose()).json().error).toMatchObject({ code: 'AI_POLICY', policy: 'none' });
    expect(await step()).toMatchObject({ state: 'open', action: null });
    await db.update(maps).set({ aiPolicy: 'any', archivedAt: new Date() }).where(eq(maps.id, mapId));
    expect((await propose()).json().error.code).toBe('ARCHIVED');
    expect(await step()).toBeUndefined();
    await db.update(maps).set({ archivedAt: null }).where(eq(maps.id, mapId));
    setFiles({ 'src/a.ts': 'x' });
    expect((await propose()).statusCode).toBe(409);
    expect(await step()).toMatchObject({ state: 'unavailable', reason: 'the wiki has no pages yet' });
    expect(state.complete).not.toHaveBeenCalled();
  });

  it('an unusable answer stores nothing', async () => {
    state.complete.mockResolvedValueOnce('{"topics":[],"pages":{},"startHere":[]}');
    expect((await propose()).json().error.code).toBe('AI_FAILED');
    expect(await waiting()).toBeNull();
  });
});

describe('the first pages of a topic', () => {
  const PAGES = ['docs/guide.md', 'docs/tests.md', 'docs/hosting.md', 'README.md'];
  let ops: WikiTopic;
  let other: WikiTopic;
  const sort = async (path: string, topicId: string | null) => expect((await call(ids.editor, 'PUT', '/wiki/page-topic', { path, topicId })).statusCode).toBe(200);
  const pick = (pages: unknown, user = ids.editor, topicId = ops.id) => call(user, 'PUT', `/wiki/topics/${topicId}/first-pages`, { pages });
  /** Path → place, as this person's docs list says it. */
  const firsts = async (user: string) => {
    const { docs } = (await call(user, 'GET', '/docs')).json() as { docs: Array<{ path: string; topicFirst?: number }> };
    return Object.fromEntries(docs.filter((d) => 'topicFirst' in d).map((d) => [d.path, d.topicFirst]));
  };
  beforeEach(async () => {
    [ops, other] = await add('Operations', 'Other');
    for (const path of PAGES) await sort(path, ops.id);
  });

  it('are stored in order, replaced as a whole, and taken away; without picks the list says nothing', async () => {
    expect(await firsts(ids.editor)).toEqual({});
    expect((await pick(['docs/tests.md', 'README.md'])).json()).toEqual({ topic: { id: ops.id, name: 'Operations' }, pages: ['docs/tests.md', 'README.md'] });
    expect(state.broadcast).toHaveBeenLastCalledWith(mapId, { type: 'docs:updated' });
    expect(await firsts(ids.viewer)).toEqual({ 'docs/tests.md': 1, 'README.md': 2 });
    await pick(['README.md', 'docs/guide.md', 'docs/tests.md']);
    await runDdl(db);
    expect(await firsts(ids.editor)).toEqual({ 'README.md': 1, 'docs/guide.md': 2, 'docs/tests.md': 3 });
    await pick([]);
    expect(await firsts(ids.editor)).toEqual({});
  });

  it('a page that is moved, deleted or renamed drops out and the next moves up; confirming its topic keeps it', async () => {
    await pick(['docs/guide.md', 'docs/tests.md', 'README.md']);
    await sort('docs/guide.md', ops.id);
    expect(await firsts(ids.editor)).toEqual({ 'docs/guide.md': 1, 'docs/tests.md': 2, 'README.md': 3 });
    await sort('docs/guide.md', other.id);
    expect(await firsts(ids.editor)).toEqual({ 'docs/tests.md': 1, 'README.md': 2 });
    // Back again it is a page like the others.
    await sort('docs/guide.md', ops.id);
    expect(await firsts(ids.editor)).toEqual({ 'docs/tests.md': 1, 'README.md': 2 });
    const { 'docs/tests.md': text, ...rest } = files;
    setFiles({ ...rest, 'docs/renamed.md': text });
    expect(await firsts(ids.editor)).toEqual({ 'README.md': 1 });
    // A new page at the old path is not picked, whatever was there.
    await call(ids.editor, 'POST', '/docs/propose', { path: 'docs/tests.md', text: '# New', baseSha: null, topicId: ops.id });
    setFiles({ ...files, 'docs/tests.md': '# New' });
    expect(await firsts(ids.editor)).toEqual({ 'README.md': 1 });
    expect((await docsOf(ids.editor)).pages['docs/tests.md']).toBe('Operations');
  });

  it('a page hidden from a reader is left out for them, without a gap; an editor sees it', async () => {
    await pick(['docs/hosting.md', 'docs/tests.md', 'docs/guide.md']);
    expect(await firsts(ids.editor)).toEqual({ 'docs/hosting.md': 1, 'docs/tests.md': 2, 'docs/guide.md': 3 });
    expect(await firsts(ids.viewer)).toEqual({ 'docs/tests.md': 1, 'docs/guide.md': 2 });
    expect((await call(ids.viewer, 'GET', '/docs')).body).not.toContain('hosting');
    const listed = await executeTool('list_wiki_topics', {}, { userId: ids.viewer, mapId, surface: 'showcase' });
    expect(listed).not.toMatch(/hosting|first page 3/);
  });

  it('refuses what is no page of the topic, too many, a page twice, and whoever cannot edit', async () => {
    const code = async (...a: Parameters<typeof pick>) => (await pick(...a)).statusCode;
    expect(await code(PAGES)).toBe(400);
    expect(await code(['README.md', 'README.md'])).toBe(400);
    expect(await code('README.md')).toBe(400);
    expect(await code([7])).toBe(400);
    expect(await code(['docs/none.md'])).toBe(404);
    expect(await code(['README.md'], ids.editor, other.id)).toBe(404);
    expect(await code([], ids.editor, 'nope')).toBe(404);
    expect(await code(['README.md'], ids.viewer)).toBe(403);
    expect(await code(['README.md'], ids.stranger)).toBe(403);
    expect(await firsts(ids.editor)).toEqual({});
  });
});
