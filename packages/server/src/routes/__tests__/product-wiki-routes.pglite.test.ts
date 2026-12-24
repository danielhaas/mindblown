/**
 * The product wiki on the HTTP surface and in the MCP tools: the real
 * routes over PGlite, the real access rules and reader gate, one in-memory
 * forge per map; only the model behind the AI policy is stubbed.
 *
 * Alpha and Beta are maps of one product, each with its own repo, and both
 * have a page at docs/same.md. `reader` may view Alpha only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
const state = vi.hoisted(() => ({ repos: new Map<string, unknown>(), broadcast: vi.fn(), complete: vi.fn(), local: vi.fn() }));
vi.mock('../../ws.js', () => ({ broadcast: state.broadcast }));
vi.mock('../../lib/githubContext.js', () => {
  const ctx = async (mapId: string) => state.repos.get(mapId) ?? null;
  return { getForgeContextForMap: ctx, getGitHubContextForMap: ctx };
});
vi.mock('@mindblown/integrations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@mindblown/integrations')>()),
  getRepoDefaultBranch: async () => 'main',
}));
vi.mock('../../ai/client.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../ai/client.js')>()), aiEnabled: true }));
vi.mock('../../ai/providers/ollama.js', () => ({ ollamaProvider: { name: 'ollama', model: 'stub', complete: state.local } }));
vi.mock('../../ai/providers/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../ai/providers/index.js')>()),
  resolveProvider: async () => ({ name: 'anthropic', model: 'stub', complete: state.complete }),
}));

import { asc, eq, sql } from 'drizzle-orm';
import { ForgeApiError } from '@mindblown/integrations';
import type { ProductWiki, ProductWikiSearch, WikiTopic, WikiTopicSuggestion } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { updateMap } from '../../db/maps.js';
import { runDdl } from '../../db/migrate.js';
import { mapPermissions, maps, products, users, wikiPageTopics, wikiTopics, workspaces } from '../../db/schema.js';
import { addWikiBookmark } from '../../db/wikiBookmarks.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { productWikiRoutes } from '../productWiki.js';
import { repoDocsRoutes } from '../repoDocs.js';
import { wikiTopicRoutes } from '../wikiTopics.js';
import { _resetRepoDocsCacheForTests } from '../../services/repoDocs.js';
import { _resetProductWikiForTests } from '../../services/productWiki.js';
import { runWikiTopicSort, sortNewWikiPages } from '../../services/wikiTopicSort.js';
import { deleteProductForUser } from '../../services/products.js';
import { allTools } from '@mindblown/tool-kit';
import { createChatBackend } from '../../ai/backend.js';

/** An MCP tool on the server's own backend, access guard included; a refusal comes back as text, as an agent gets it. */
async function executeTool(name: string, args: Record<string, unknown>, ctx: { userId: string; mapId: string }): Promise<string> {
  const tool = allTools.find((t) => t.name === name)!;
  try {
    return await tool.handler(createChatBackend(ctx.userId), { mapId: ctx.mapId, ...args } as never);
  } catch (err) {
    return `Error: ${(err as Error).message}`;
  }
}

const sha = (s: string) => `b${[...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(16)}`;

interface Repo {
  files: Record<string, string>;
  down?: boolean;
  /** Paths committed, newest last. */
  commits: string[];
}

function connect(mapId: string, name: string, files: Record<string, string>): Repo {
  const repo: Repo = { files, commits: [] };
  const forge = {
    endpoint: { kind: 'github', apiBaseUrl: 'https://api.example', webBaseUrl: 'https://web.example' },
    token: 't',
    getRepoTree: async () => {
      if (repo.down) throw new ForgeApiError(500, 'forge is down', 'github');
      return { sha: sha(JSON.stringify(repo.files)), truncated: false, files: Object.entries(repo.files).map(([path, text]) => ({ path, sha: sha(text), size: text.length })) };
    },
    getBlob: async (_o: string, _r: string, blobSha: string) => {
      const text = Object.values(repo.files).find((t) => sha(t) === blobSha);
      if (text === undefined) throw new ForgeApiError(404, 'no blob', 'github');
      return new TextEncoder().encode(text);
    },
    createBranch: async () => {},
    deleteBranch: async () => {},
    putFile: async (_o: string, _r: string, { path }: { path: string }) => {
      repo.commits.push(path);
      return { commitSha: 'c0ffee1' };
    },
    createPullRequest: async () => ({ number: 7, url: `https://web.example/o/${name}/pull/7` }),
  };
  state.repos.set(mapId, { forge, owner: 'o', repo: name });
  return repo;
}

let app: FastifyInstance;
let productId: string;
let alpha: string;
let beta: string;
let alphaRepo: Repo;
let betaRepo: Repo;
let workspaceId: string;
const ids = { owner: '', editor: '', reader: '', stranger: '' };

const send = (user: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: user ? { 'x-user': user } : {}, ...(payload !== undefined ? { payload: payload as object } : {}) });
const product = (user: string, method: Parameters<typeof send>[1], path = '', payload?: unknown) => send(user, method, `/api/products/${productId}/wiki${path}`, payload);
const map = (user: string, mapId: string, method: Parameters<typeof send>[1], path: string, payload?: unknown) => send(user, method, `/api/maps/${mapId}${path}`, payload);
const wikiOf = async (user: string) => (await product(user, 'GET')).json() as ProductWiki;
const share = (on = true) => product(ids.owner, 'PUT', '/shared-topics', { on });

/** `<map>:<path>` → topic name, as the product wiki lists them. */
const sorted = async (user: string) => {
  const w = await wikiOf(user);
  const mapName = (id: string) => w.maps.find((m) => m.id === id)!.name;
  return Object.fromEntries(w.pages.map((p) => [`${mapName(p.mapId)}:${p.path}`, w.topics.find((t) => t.id === p.topicId)?.name ?? null]));
};
/** The same for one map's own Wiki tab. */
const mapTab = async (user: string, mapId: string) => {
  const { topics, docs } = (await map(user, mapId, 'GET', '/docs')).json() as { topics: WikiTopic[]; docs: Array<{ path: string; topicId?: string }> };
  return { topics: topics.map((t) => t.name), pages: Object.fromEntries(docs.filter((d) => d.topicId).map((d) => [d.path, topics.find((t) => t.id === d.topicId)?.name])) };
};
/** Topics on the map's own list, each with the pages it gets. */
async function ownTopics(mapId: string, topics: Record<string, string[]>) {
  const all = (await map(ids.owner, mapId, 'POST', '/wiki/topics', { names: Object.keys(topics) })).json().topics as WikiTopic[];
  for (const [name, paths] of Object.entries(topics)) {
    for (const path of paths) expect((await map(ids.owner, mapId, 'PUT', '/wiki/page-topic', { path, topicId: all.find((t) => t.name === name)!.id })).statusCode).toBe(200);
  }
}
const ownRows = async () => [await db.select().from(wikiTopics).where(eq(wikiTopics.mapId, alpha)).orderBy(asc(wikiTopics.position)), await db.select().from(wikiPageTopics).orderBy(asc(wikiPageTopics.docPath))];

beforeEach(async () => {
  await truncateAll(db);
  state.repos.clear();
  _resetRepoDocsCacheForTests();
  _resetProductWikiForTests();
  state.broadcast.mockReset();
  state.complete.mockReset();
  state.local.mockReset();
  const mk = async (name: string) => (await db.insert(users).values({ email: `${name}@test.invalid`, name }).returning())[0].id;
  Object.assign(ids, { owner: await mk('owner'), editor: await mk('editor'), reader: await mk('reader'), stranger: await mk('stranger') });
  workspaceId = (await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: ids.owner }).returning())[0].id;
  productId = (await db.insert(products).values({ name: 'Sonar', ownerId: ids.owner, workspaceId }).returning())[0].id;
  alpha = await newMap('Alpha');
  beta = await newMap('Beta');
  await db.insert(mapPermissions).values([
    { mapId: alpha, userId: ids.editor, permission: 'edit' },
    { mapId: beta, userId: ids.editor, permission: 'view' },
    { mapId: alpha, userId: ids.reader, permission: 'view' },
  ]);
  alphaRepo = connect(alpha, 'alpha', {
    'docs/same.md': '# Set up Alpha\n\nInstall the antenna.',
    'docs/checks.md': '# Checks\n\nHow Alpha is tested.',
    'docs/hosting.md': '# Hosting\n\nThe API runs on api.alpha.internal behind the proxy.',
    'packages/x/README.md': '# X',
  });
  betaRepo = connect(beta, 'beta', {
    'docs/same.md': '# Set up Beta\n\nInstall the zeppelin.',
    'docs/zeppelin.md': '# Zeppelin manual\n\nHow the antenna talks to it.',
  });
  app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    req.userId = req.headers['x-user'] as string | undefined;
    if (req.headers['x-agent']) req.actor = 'agent';
  });
  await app.register(repoDocsRoutes);
  await app.register(wikiTopicRoutes);
  await app.register(productWikiRoutes);
});

async function newMap(name: string, inProduct = true) {
  return (await db.insert(maps).values({ name, createdBy: ids.owner, workspaceId, githubRepoOwner: 'o', githubRepoName: name.toLowerCase(), productId: inProduct ? productId : null }).returning())[0].id;
}

describe('one wiki over the maps of a product', () => {
  it('two pages at the same path are two pages, each with its map; each opens and saves to its own repo', async () => {
    const w = await wikiOf(ids.owner);
    expect(w.maps.map((m) => [m.name, m.canEdit])).toEqual([['Alpha', true], ['Beta', true]]);
    expect(w.pages.filter((p) => p.path === 'docs/same.md').map((p) => [p.mapId, p.title])).toEqual([[alpha, 'Set up Alpha'], [beta, 'Set up Beta']]);
    // Markdown outside docs/ is no page of the wiki.
    expect(w.pages.map((p) => p.path)).not.toContain('packages/x/README.md');

    const open = async (mapId: string) => (await map(ids.owner, mapId, 'GET', '/docs/file?path=docs/same.md')).json() as { text: string; sha: string };
    expect((await open(alpha)).text).toContain('antenna');
    const page = await open(beta);
    expect(page.text).toContain('zeppelin');
    expect((await map(ids.owner, beta, 'POST', '/docs/propose', { path: 'docs/same.md', text: '# Set up Beta\n\nNew.', baseSha: page.sha })).statusCode).toBe(201);
    expect(betaRepo.commits).toEqual(['docs/same.md']);
    expect(alphaRepo.commits).toEqual([]);

    // Sorting one leaves the other alone.
    await share();
    const [topic] = (await product(ids.owner, 'POST', '/topics', { names: ['Install'] })).json().topics as WikiTopic[];
    await map(ids.owner, beta, 'PUT', '/wiki/page-topic', { path: 'docs/same.md', topicId: topic.id });
    expect(await sorted(ids.owner)).toMatchObject({ 'Alpha:docs/same.md': null, 'Beta:docs/same.md': 'Install' });
  });

  it('search covers all maps, best match first, each hit with its map', async () => {
    const find = async (q: string) => (await product(ids.owner, 'GET', `/search?q=${encodeURIComponent(q)}`)).json() as ProductWikiSearch;
    // In the title of one, only in the text of the other.
    expect((await find('zeppelin')).hits.map((h) => [h.mapName, h.path])).toEqual([['Beta', 'docs/zeppelin.md'], ['Beta', 'docs/same.md']]);
    expect((await find('antenna')).hits.map((h) => h.mapName).sort()).toEqual(['Alpha', 'Beta']);
    expect((await find('nothing like it')).hits.filter((h) => !h.close)).toEqual([]);
    expect((await product(ids.owner, 'GET', '/search')).statusCode).toBe(400);
    // A changed page is found by its new text.
    alphaRepo.files = { ...alphaRepo.files, 'docs/checks.md': '# Checks\n\nWith a periscope.' };
    _resetRepoDocsCacheForTests();
    expect((await find('periscope')).hits.map((h) => h.path)).toEqual(['docs/checks.md']);
  });

  it('"Start here" collects the team bookmarks, not anyone’s own', async () => {
    await addWikiBookmark(alpha, ids.owner, { docPath: 'docs/same.md', headingId: null, label: 'Alpha first' }, 'team');
    await addWikiBookmark(beta, ids.owner, { docPath: 'docs/same.md', headingId: 'x', label: 'Beta first' }, 'team');
    await addWikiBookmark(beta, ids.owner, { docPath: 'docs/zeppelin.md', headingId: null, label: 'Mine' }, 'mine');
    await addWikiBookmark(beta, ids.owner, { docPath: 'docs/gone.md', headingId: null, label: 'Gone' }, 'team');
    expect((await wikiOf(ids.owner)).startHere.map((b) => [b.mapId, b.path, b.headingId, b.label])).toEqual([
      [alpha, 'docs/same.md', null, 'Alpha first'],
      [beta, 'docs/same.md', 'x', 'Beta first'],
    ]);
  });

  it('a map whose repo cannot be read is named, the rest shows; one without a repo says so', async () => {
    await share();
    const bare = await newMap('Bare');
    betaRepo.down = true;
    _resetRepoDocsCacheForTests();
    const w = await wikiOf(ids.owner);
    expect(w.maps.map((m) => m.name)).toEqual(['Alpha']);
    expect(w.pages).not.toEqual([]);
    expect(w.missing.map((m) => [m.id, m.name, m.noRepo])).toEqual([[bare, 'Bare', true], [beta, 'Beta', false]]);
    const found = (await product(ids.owner, 'GET', '/search?q=antenna')).json() as ProductWikiSearch;
    expect(found.hits.map((h) => h.mapName)).toEqual(['Alpha']);
    expect(found.missing.map((m) => m.name)).toEqual(['Bare', 'Beta']);
  });
});

describe('who sees what', () => {
  const BETA = /Beta|beta|[Zz]eppelin|Secret airship/;

  beforeEach(async () => {
    await ownTopics(alpha, { Install: ['docs/same.md'], 'Hidden servers': ['docs/hosting.md'] });
    await ownTopics(beta, { 'Secret airship': ['docs/zeppelin.md'], install: ['docs/same.md'] });
    await addWikiBookmark(beta, ids.owner, { docPath: 'docs/zeppelin.md', headingId: null, label: 'Zeppelin first' }, 'team');
    await addWikiBookmark(alpha, ids.owner, { docPath: 'docs/hosting.md', headingId: null, label: 'Hosting first' }, 'team');
    await share();
  });

  it('a reader of one map gets nothing of the other: sidebar, start page, search, missing maps', async () => {
    const hidden = new RegExp(`${BETA.source}|${beta}|[Hh]osting|Hidden servers`);
    const res = await product(ids.reader, 'GET');
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toMatch(hidden);
    const w = res.json() as ProductWiki;
    expect(w.product).toEqual({ id: productId, name: 'Sonar', isOwner: false });
    expect(w.maps).toEqual([{ id: alpha, name: 'Alpha', canEdit: false }]);
    expect(await sorted(ids.reader)).toEqual({ 'Alpha:docs/same.md': 'Install', 'Alpha:docs/checks.md': null });
    expect([w.startHere, w.missing]).toEqual([[], []]);

    // The owner searched first: what is cached for them is not the reader's.
    expect((await product(ids.owner, 'GET', '/search?q=zeppelin')).json().hits).toHaveLength(2);
    for (const q of ['zeppelin', 'antenna', 'setup', 'proxy']) expect((await product(ids.reader, 'GET', `/search?q=${q}`)).body).not.toMatch(hidden);
    expect((await product(ids.reader, 'GET', '/search?q=antenna')).json().hits.map((h: { path: string }) => h.path)).toEqual(['docs/same.md']);

    betaRepo.down = true;
    _resetRepoDocsCacheForTests();
    expect((await product(ids.reader, 'GET')).body).not.toMatch(hidden);
    // The map's own Wiki tab, on the shared list now, names no topic of the other map either.
    expect((await map(ids.reader, alpha, 'GET', '/docs')).body).not.toMatch(hidden);
  });

  it('nor over MCP', async () => {
    const as = (user: string, tool: string, args: Record<string, unknown>) => executeTool(tool, args, { userId: user, mapId: alpha });
    const listed = await as(ids.reader, 'list_wiki_topics', { productId });
    expect(listed).toContain('Set up Alpha');
    const found = await as(ids.reader, 'search_product_wiki', { productId, query: 'antenna' });
    expect(found).toContain('docs/same.md');
    for (const text of [listed, found, await as(ids.reader, 'list_wiki_topics', {}), await as(ids.reader, 'search_product_wiki', { productId, query: 'install' })]) expect(text).not.toMatch(BETA);
    expect(await as(ids.stranger, 'list_wiki_topics', { productId })).toMatch(/not found/);
    expect(await as(ids.stranger, 'search_product_wiki', { productId, query: 'antenna' })).toMatch(/not found/);
  });

  it('a stranger gets a 404, nobody signed in a 401', async () => {
    for (const path of ['', '/search?q=antenna', '/topic-suggestion']) {
      expect([path, (await product(ids.stranger, 'GET', path)).statusCode]).toEqual([path, 404]);
      expect([path, (await product('', 'GET', path)).statusCode]).toEqual([path, 401]);
    }
  });

  it('only the owner changes the list, on the product and through a map; an editor of a page’s map sorts it', async () => {
    const [install] = (await wikiOf(ids.owner)).topics;
    const x = '00000000-0000-4000-8000-000000000000';
    for (const user of [ids.reader, ids.editor]) {
      for (const [method, path, body] of [
        ['PUT', '/shared-topics', { on: false }],
        ['POST', '/topics', { names: ['X'] }],
        ['PATCH', `/topics/${install.id}`, { name: 'X' }],
        ['DELETE', `/topics/${install.id}`, undefined],
        ['POST', '/topic-suggestion', {}],
        ['GET', '/topic-suggestion', undefined],
        ['POST', `/topic-suggestion/${x}/approve`, { topics: [], pages: [] }],
        ['DELETE', `/topic-suggestion/${x}`, undefined],
      ] as const) {
        expect([method, path, (await product(user, method, path, body)).statusCode]).toEqual([method, path, 403]);
      }
    }
    const refused = await map(ids.editor, alpha, 'POST', '/wiki/topics', { names: ['X'] });
    expect([refused.statusCode, refused.json().error.code]).toEqual([403, 'FORBIDDEN']);
    expect((await map(ids.editor, alpha, 'PATCH', `/wiki/topics/${install.id}`, { name: 'X' })).statusCode).toBe(403);
    expect((await map(ids.editor, alpha, 'DELETE', `/wiki/topics/${install.id}`)).statusCode).toBe(403);

    const sort = (mapId: string) => map(ids.editor, mapId, 'PUT', '/wiki/page-topic', { path: 'docs/same.md', topicId: null });
    expect((await sort(alpha)).statusCode).toBe(200);
    // Edit on Alpha is none on Beta.
    expect((await sort(beta)).statusCode).toBe(403);
    expect(await sorted(ids.owner)).toMatchObject({ 'Alpha:docs/same.md': null, 'Beta:docs/same.md': 'Install' });
  });
});

describe('one topic list, on and off', () => {
  beforeEach(async () => {
    await ownTopics(alpha, { Install: ['docs/same.md'], Quality: ['docs/checks.md'] });
    await ownTopics(beta, { Airships: ['docs/zeppelin.md'], INSTALL: ['docs/same.md'] });
  });

  it('on: same names merge, pages keep their topic, the rest is not sorted, and both maps use the list', async () => {
    expect(await sorted(ids.owner)).toMatchObject({ 'Alpha:docs/same.md': null });
    expect((await share()).json().topics.map((t: WikiTopic) => t.name)).toEqual(['Install', 'Quality', 'Airships']);
    expect(await sorted(ids.owner)).toEqual({
      'Alpha:docs/same.md': 'Install',
      'Alpha:docs/checks.md': 'Quality',
      'Alpha:docs/hosting.md': null,
      'Beta:docs/same.md': 'Install',
      'Beta:docs/zeppelin.md': 'Airships',
    });
    expect(await mapTab(ids.owner, beta)).toEqual({ topics: ['Install', 'Quality', 'Airships'], pages: { 'docs/same.md': 'Install', 'docs/zeppelin.md': 'Airships' } });
    expect(state.broadcast.mock.calls.map(([id]) => id)).toEqual(expect.arrayContaining([alpha, beta]));
    // Twice is once.
    await share();
    expect((await wikiOf(ids.owner)).topics).toHaveLength(3);
    // The migration can run again and keeps it.
    await runDdl(db);
    expect((await wikiOf(ids.owner)).topics).toHaveLength(3);
  });

  it('a map’s tab and tools write the product’s list; off brings each map’s own back as it was', async () => {
    const before = await ownRows();
    const tabs = [await mapTab(ids.owner, alpha), await mapTab(ids.owner, beta)];
    await share();
    const [install, quality] = (await wikiOf(ids.owner)).topics;
    // The owner through a map's own routes and tools: the product's list changes.
    await map(ids.owner, alpha, 'PATCH', `/wiki/topics/${quality.id}`, { name: 'Tests', position: 1 });
    await map(ids.owner, beta, 'DELETE', `/wiki/topics/${install.id}`);
    expect(await executeTool('edit_wiki_topics', { action: 'add', name: 'New' }, { userId: ids.owner, mapId: beta })).toContain('New');
    await executeTool('set_page_topic', { path: 'docs/hosting.md', topicId: quality.id }, { userId: ids.editor, mapId: alpha });
    expect((await wikiOf(ids.owner)).topics.map((t) => t.name)).toEqual(['Tests', 'Airships', 'New']);
    expect(await sorted(ids.owner)).toMatchObject({ 'Alpha:docs/hosting.md': 'Tests', 'Alpha:docs/checks.md': 'Tests', 'Beta:docs/same.md': null });
    // A new page made on a map gets a topic of the product.
    expect((await map(ids.owner, beta, 'POST', '/docs/propose', { path: 'docs/new.md', text: '# New', baseSha: null, topicId: quality.id })).statusCode).toBe(201);
    betaRepo.files = { ...betaRepo.files, 'docs/new.md': '# New' };
    _resetRepoDocsCacheForTests();
    expect(await sorted(ids.owner)).toMatchObject({ 'Beta:docs/new.md': 'Tests' });

    expect(await ownRows()).toEqual(before);
    expect((await share(false)).json()).toEqual({ topics: [] });
    expect([await mapTab(ids.owner, alpha), await mapTab(ids.owner, beta)]).toEqual(tabs);
    expect((await wikiOf(ids.owner)).sharedTopics).toBe(false);
    expect((await product(ids.owner, 'POST', '/topics', { names: ['X'] })).json().error.code).toBe('NOT_SHARED');
    // On again starts from the maps' lists, not from what was dropped.
    await share();
    expect((await wikiOf(ids.owner)).topics.map((t) => t.name)).toEqual(['Install', 'Quality', 'Airships']);
  });

  it('a map that leaves has its own list back; one that joins later is merged the same way', async () => {
    const own = await mapTab(ids.owner, beta);
    await share();
    await updateMap(beta, { productId: null }, ids.owner);
    expect(await mapTab(ids.owner, beta)).toEqual(own);
    expect(Object.keys(await sorted(ids.owner)).some((k) => k.startsWith('Beta'))).toBe(false);

    const late = await newMap('Late', false);
    connect(late, 'late', { 'docs/a.md': '# A', 'docs/b.md': '# B' });
    await ownTopics(late, { quality: ['docs/a.md'], Extra: ['docs/b.md'] });
    await updateMap(late, { productId }, ids.owner);
    expect((await wikiOf(ids.owner)).topics.map((t) => t.name)).toEqual(['Install', 'Quality', 'Airships', 'Extra']);
    expect(await sorted(ids.owner)).toMatchObject({ 'Late:docs/a.md': 'Quality', 'Late:docs/b.md': 'Extra' });
    // Another field of the map changes nothing here.
    await updateMap(late, { name: 'Later' }, ids.owner);
    expect(await sorted(ids.owner)).toMatchObject({ 'Later:docs/b.md': 'Extra' });
  });

  it('a deleted product leaves every map with its own list', async () => {
    const own = await mapTab(ids.owner, alpha);
    await share();
    await deleteProductForUser(ids.owner, productId);
    expect(await mapTab(ids.owner, alpha)).toEqual(own);
  });

  it('MCP switches it, lists it with maps and ids, and edits it by product', async () => {
    const run = (tool: string, args: Record<string, unknown>) => executeTool(tool, args, { userId: ids.owner, mapId: alpha });
    expect(await run('list_wiki_topics', { productId })).toContain('Each map has its own topics');
    expect(await run('share_wiki_topics', { productId, on: true })).toContain('1. Install [id: ');
    const [install] = (await wikiOf(ids.owner)).topics;
    expect(await run('edit_wiki_topics', { productId, action: 'rename', topicId: install.id, name: 'Setup' })).toContain('1. Setup');
    const listed = await run('list_wiki_topics', { productId });
    // The owner is told who gets each name, and why.
    expect(listed).toContain(`1. Setup [id: ${install.id}] (Came from Alpha, Beta. Others see it only when they may see a page in it. An AI may get the name.)\n   - Set up Alpha — docs/same.md · map Alpha (mapId: ${alpha})\n   - Set up Beta — docs/same.md · map Beta (mapId: ${beta})`);
    expect(listed).toContain('Not sorted yet\n   - Hosting');
    expect(await run('list_wiki_topics', {})).toContain('share these topics');
    expect(await run('share_wiki_topics', { productId, on: false })).toContain('its own topic list again');
  });
});

/** The stand-in model: a page goes to the topic its title names; `topics` are the new ones it proposes. */
const answers = (model: typeof state.complete, topics: string[], byTitle: Record<string, string>) =>
  model.mockImplementation(async (opts: { parts: Array<{ text: string }> }) => {
    const pages: Record<string, string> = {};
    for (const [, ref, title] of opts.parts[0].text.matchAll(/^(P\d+) \| [^|]+ \| (.+)$/gm)) if (byTitle[title]) pages[ref] = byTitle[title];
    return JSON.stringify({ topics, pages });
  });
/** Everything a model was sent. */
const sent = (model: typeof state.complete) => JSON.stringify(model.mock.calls);
const topicOf = async (name: string) => (await wikiOf(ids.owner)).topics.find((t) => t.name === name)!;
const mark = (id: string, forProduct = true) => product(ids.owner, 'PATCH', `/topics/${id}`, { forProduct });

describe('the name of a shared topic: people', () => {
  const X = '00000000-0000-4000-8000-000000000000';
  /** Edit on Alpha, nothing on Beta. */
  let solo: string;

  beforeEach(async () => {
    solo = (await db.insert(users).values({ email: 'solo@test.invalid', name: 'solo' }).returning())[0].id;
    await db.insert(mapPermissions).values({ mapId: alpha, userId: solo, permission: 'edit' });
    await ownTopics(alpha, { Install: ['docs/same.md'] });
    await ownTopics(beta, { 'Secret airship': ['docs/zeppelin.md'], install: ['docs/same.md'] });
    await share();
  });

  it('an editor of one map gets no name from the other map in any answer, errors and events included', async () => {
    const secret = await topicOf('Secret airship');
    answers(state.complete, ['Secret airship'], { Checks: 'Secret airship', Hosting: 'Install' });
    const bodies: string[] = [];
    const as = async (...args: [Parameters<typeof send>[1], string, unknown?]) => {
      const res = await send(solo, ...args);
      bodies.push(res.body);
      return res;
    };
    const m = `/api/maps/${alpha}`;
    const p = `/api/products/${productId}/wiki`;
    expect((await as('GET', `${m}/docs`)).json().topics.map((t: WikiTopic) => t.name)).toEqual(['Install']);
    const wiki = (await as('GET', p)).json() as ProductWiki;
    expect([wiki.topics.map((t) => Object.keys(t)), wiki.maps[0].canEdit]).toEqual([[['id', 'name']], true]);
    for (const q of ['airship', 'secret', 'install']) await as('GET', `${p}/search?q=${q}`);

    // By id: the same 404 as for one that is not there.
    for (const [method, path, body] of [
      ['PUT', `${m}/wiki/page-topic`, { path: 'docs/checks.md' }],
      ['POST', `${m}/docs/propose`, { path: 'docs/new.md', text: '# New', baseSha: null }],
    ] as const) {
      const [real, none] = [await as(method, path, { ...body, topicId: secret.id }), await as(method, path, { ...body, topicId: X })];
      expect([path, real.statusCode, real.body.replace(secret.id, X)]).toEqual([path, 404, none.body]);
    }
    expect(alphaRepo.commits).toEqual([]);
    // Every change of the list, whatever the name.
    for (const [method, path, body] of [
      ['PATCH', `${m}/wiki/topics/${secret.id}`, { forProduct: true }],
      ['DELETE', `${m}/wiki/topics/${secret.id}`, undefined],
      ['PATCH', `${p}/topics/${secret.id}`, { forProduct: true }],
      ['GET', `${p}/topic-suggestion`, undefined],
    ] as const) {
      expect([path, (await as(method, path, body)).statusCode]).toEqual([path, 403]);
    }

    // The AI thought of the same name by itself: it is dropped like any new one.
    const s = (await as('POST', `${m}/wiki/topic-suggestion`)).json().suggestion as WikiTopicSuggestion;
    expect([s.topics, s.pages.find((x) => x.path === 'docs/checks.md')!.topic]).toEqual([['Install'], null]);
    await as('GET', `${m}/wiki/topic-suggestion`);
    for (const tool of ['list_wiki_topics', 'list_docs']) bodies.push(await executeTool(tool, {}, { userId: solo, mapId: alpha }));
    bodies.push(await executeTool('list_wiki_topics', { productId }, { userId: solo, mapId: alpha }));
    bodies.push(await executeTool('set_page_topic', { path: 'docs/checks.md', topicId: secret.id }, { userId: solo, mapId: alpha }));
    bodies.push(await executeTool('propose_wiki_structure', {}, { userId: solo, mapId: alpha }));

    for (const body of [...bodies, JSON.stringify(state.broadcast.mock.calls)]) expect(body).not.toMatch(/airship/i);
  });

  it('typing a hidden name gets the same refusal as a new one, so it confirms nothing', async () => {
    answers(state.complete, [], { Checks: 'Install' });
    const s = (await map(solo, alpha, 'POST', '/wiki/topic-suggestion')).json().suggestion as WikiTopicSuggestion;
    const tries = [
      (name: string) => map(solo, alpha, 'POST', '/wiki/topics', { names: [name] }),
      (name: string) => map(solo, alpha, 'POST', `/wiki/topic-suggestion/${s.id}/approve`, { topics: ['Install', name], pages: [{ path: 'docs/checks.md', topic: name }] }),
      (name: string) => map(solo, alpha, 'POST', `/wiki/topic-suggestion/${s.id}/approve`, { topics: ['Install', name], pages: [] }),
    ];
    for (const typed of tries) {
      const [hidden, fresh] = [await typed('secret AIRSHIP'), await typed('Nothing like it')];
      expect([hidden.statusCode, hidden.body]).toEqual([403, fresh.body]);
    }
    expect(await sorted(ids.owner)).toMatchObject({ 'Alpha:docs/checks.md': null });
    // What they do get can be approved as before.
    const ok = await map(solo, alpha, 'POST', `/wiki/topic-suggestion/${s.id}/approve`, { topics: s.topics, pages: [{ path: 'docs/checks.md', topic: 'Install' }] });
    expect([ok.statusCode, ok.json().topics.map((t: WikiTopic) => t.name)]).toEqual([200, ['Install']]);
  });

  it("a suggestion of the owner's that names a hidden topic is not shown to the map's editors", async () => {
    answers(state.complete, [], { Checks: 'Secret airship', Hosting: 'Install' });
    const mine = (await map(ids.owner, alpha, 'POST', '/wiki/topic-suggestion')).json().suggestion as WikiTopicSuggestion;
    expect(mine.pages.map((p) => p.topic)).toContain('Secret airship');
    expect((await map(solo, alpha, 'GET', '/wiki/topic-suggestion')).json()).toEqual({ suggestion: null });
    expect((await map(solo, alpha, 'GET', '/docs')).body).not.toMatch(/topicSuggestionWaits|airship/i);
    // Used by no page of it, the name is only left out.
    answers(state.complete, [], { Hosting: 'Install' });
    await map(ids.owner, alpha, 'POST', '/wiki/topic-suggestion');
    expect((await map(solo, alpha, 'GET', '/wiki/topic-suggestion')).json().suggestion.topics).toEqual(['Install']);
  });

  it('with view on the other map they get a topic as long as they may see a page in it', async () => {
    const secret = await topicOf('Secret airship');
    expect((await mapTab(ids.editor, alpha)).topics).toEqual(['Install', 'Secret airship']);
    expect((await wikiOf(ids.editor)).topics.map((t) => t.name)).toEqual(['Install', 'Secret airship']);
    expect((await map(ids.editor, alpha, 'PUT', '/wiki/page-topic', { path: 'docs/checks.md', topicId: secret.id })).statusCode).toBe(200);
    // Now it has a page on Alpha: whoever sees that page sees its topic.
    expect((await mapTab(solo, alpha)).pages).toMatchObject({ 'docs/checks.md': 'Secret airship' });
    await map(ids.editor, alpha, 'PUT', '/wiki/page-topic', { path: 'docs/checks.md', topicId: null });

    // Its only page is one Beta hides from readers.
    betaRepo.files = { ...betaRepo.files, 'docs/zeppelin.md': '# Zeppelin manual\n\nRuns on api.beta.internal.' };
    _resetRepoDocsCacheForTests();
    expect((await mapTab(ids.editor, alpha)).topics).toEqual(['Install']);
    expect((await wikiOf(ids.editor)).topics.map((t) => t.name)).toEqual(['Install']);
  });

  it('the owner sees what is unmarked and why; marked, every editor of a map can sort into it; readers get it with a page', async () => {
    const secret = await topicOf('Secret airship');
    expect(secret.sharing).toEqual({ forProduct: false, from: ['Beta'], fromOthers: 0, ai: 'any' });
    expect((await topicOf('Install')).sharing).toMatchObject({ forProduct: false, from: ['Alpha', 'Beta'] });
    const added = (await product(ids.owner, 'POST', '/topics', { names: ['Releases'] })).json().topics as WikiTopic[];
    expect(added.at(-1)!.sharing).toEqual({ forProduct: true, from: [], fromOthers: 0, ai: 'any' });
    expect((await mapTab(solo, alpha)).topics).toEqual(['Install', 'Releases']);

    expect((await mark(secret.id)).json().topics.find((t: WikiTopic) => t.id === secret.id).sharing.forProduct).toBe(true);
    expect((await mapTab(solo, alpha)).topics).toEqual(['Install', 'Secret airship', 'Releases']);
    expect((await wikiOf(solo)).topics.map((t) => t.name)).toEqual(['Install', 'Secret airship', 'Releases']);
    expect((await wikiOf(ids.reader)).topics.map((t) => t.name)).toEqual(['Install']);
    expect((await map(solo, alpha, 'PUT', '/wiki/page-topic', { path: 'docs/checks.md', topicId: secret.id })).json().topic).toEqual({ id: secret.id, name: 'Secret airship' });
    await map(solo, alpha, 'PUT', '/wiki/page-topic', { path: 'docs/checks.md', topicId: null });
    expect(await executeTool('edit_wiki_topics', { productId, action: 'mark', topicId: secret.id, forProduct: false }, { userId: ids.owner, mapId: alpha })).toContain('Came from Beta.');
    expect((await mapTab(solo, alpha)).topics).toEqual(['Install', 'Releases']);

    expect((await product(ids.owner, 'PATCH', `/topics/${secret.id}`, { forProduct: 'yes' })).statusCode).toBe(400);
    await share(false);
    const [own] = (await map(ids.owner, alpha, 'GET', '/docs')).json().topics as WikiTopic[];
    expect(own).toEqual({ id: own.id, name: 'Install' });
    expect((await map(ids.owner, alpha, 'PATCH', `/wiki/topics/${own.id}`, { forProduct: true })).statusCode).toBe(400);
  });

  it('a list from before the update: nothing is marked, and where the names came from is found again', async () => {
    await product(ids.owner, 'POST', '/topics', { names: ['Old plan'] });
    await db.execute(sql`ALTER TABLE wiki_topics DROP COLUMN for_product, DROP COLUMN from_maps`);
    await runDdl(db);
    expect((await mapTab(solo, alpha)).topics).toEqual(['Install']);
    const sharing = async () => (await wikiOf(ids.owner)).topics.map((t) => [t.name, t.sharing!.forProduct, [...t.sharing!.from].sort(), t.sharing!.ai]);
    const before = [['Install', false, ['Alpha', 'Beta'], 'any'], ['Secret airship', false, ['Beta'], 'any'], ['Old plan', false, [], 'none']];
    expect(await sharing()).toEqual(before);
    await mark((await topicOf('Old plan')).id);
    await runDdl(db);
    expect(await sharing()).toEqual([...before.slice(0, 2), ['Old plan', true, [], 'any']]);
  });
});

describe('the name of a shared topic: AI', () => {
  beforeEach(async () => {
    await ownTopics(alpha, { 'Quiet antenna': ['docs/same.md'] });
    await ownTopics(beta, { Install: ['docs/same.md'] });
    await db.update(maps).set({ aiPolicy: 'local' }).where(eq(maps.id, alpha));
    await share();
    answers(state.local, ['Hush'], { Checks: 'Hush', Hosting: 'Hush' });
    answers(state.complete, [], { 'Zeppelin manual': 'Install' });
  });

  it("suggesting for a cloud map sends no unmarked name that comes from a local one; the owner still has it to choose from", async () => {
    const s = (await map(ids.owner, beta, 'POST', '/wiki/topic-suggestion')).json().suggestion as WikiTopicSuggestion;
    expect(sent(state.complete)).toContain('Install');
    expect(sent(state.complete)).not.toMatch(/Quiet antenna/i);
    expect(s.topics).toEqual(['Quiet antenna', 'Install']);

    await mark((await topicOf('Quiet antenna')).id);
    state.complete.mockClear();
    await map(ids.owner, beta, 'POST', '/wiki/topic-suggestion');
    expect(sent(state.complete)).toContain('Quiet antenna');
  });

  it('the product suggestion: neither that name nor one just proposed for the local map; approved, the new one is not marked either', async () => {
    const s = (await product(ids.owner, 'POST', '/topic-suggestion')).json().suggestion as WikiTopicSuggestion;
    expect(sent(state.local)).toContain('Quiet antenna');
    expect(state.complete).toHaveBeenCalledTimes(1);
    expect(sent(state.complete)).not.toMatch(/Quiet antenna|Hush/i);
    expect(s.topics).toEqual(['Quiet antenna', 'Install', 'Hush']);

    const pages = s.pages.map((p) => (p.topic === 'Hush' ? { ...p, topic: 'Silence' } : p));
    expect((await product(ids.owner, 'POST', `/topic-suggestion/${s.id}/approve`, { topics: ['Quiet antenna', 'Install', 'Silence'], pages })).statusCode).toBe(200);
    expect((await topicOf('Silence')).sharing).toMatchObject({ forProduct: false, ai: 'local' });
    expect((await topicOf('Silence')).sharing!.from).toContain('Alpha');
  });

  it('automatic sorting: the same, also after the local map left or is gone', async () => {
    const late = async (n: number) => {
      betaRepo.files = { ...betaRepo.files, [`docs/late${n}.md`]: `# Late ${n}` };
      _resetRepoDocsCacheForTests();
      state.complete.mockClear();
      // The sort, and once two pages fit nowhere the structure check: `sent` holds both questions.
      await sortNewWikiPages(beta);
      expect(state.complete).toHaveBeenCalled();
    };
    await late(1);
    expect(sent(state.complete)).toContain('Install');
    expect(sent(state.complete)).not.toMatch(/Quiet antenna/i);
    // The local map's own AI gets it.
    await sortNewWikiPages(alpha);
    expect(sent(state.local)).toContain('Quiet antenna');

    // A page of the cloud map in that topic does not give its name to the cloud either.
    const quiet = await topicOf('Quiet antenna');
    await map(ids.owner, beta, 'PUT', '/wiki/page-topic', { path: 'docs/late1.md', topicId: quiet.id });
    await late(2);
    expect(sent(state.complete)).not.toMatch(/Quiet antenna/i);
    await updateMap(alpha, { productId: null }, ids.owner);
    await late(3);
    expect(sent(state.complete)).not.toMatch(/Quiet antenna/i);
    await db.delete(maps).where(eq(maps.id, alpha));
    await late(4);
    expect(sent(state.complete)).not.toMatch(/Quiet antenna/i);
    expect((await topicOf('Quiet antenna')).sharing).toEqual({ forProduct: false, from: [], fromOthers: 1, ai: 'none' });
    await mark(quiet.id);
    await late(5);
    expect(sent(state.complete)).toContain('Quiet antenna');
  });

  it('automatic sorting puts no page under a name from another map that nobody marked, whatever the policies', async () => {
    await db.update(maps).set({ aiPolicy: 'any' }).where(eq(maps.id, alpha));
    answers(state.complete, [], { 'Zeppelin manual': 'Quiet antenna' });
    await sortNewWikiPages(beta);
    expect(sent(state.complete)).not.toMatch(/Quiet antenna/i);
    expect(await sorted(ids.owner)).toMatchObject({ 'Beta:docs/zeppelin.md': null });
    await mark((await topicOf('Quiet antenna')).id);
    await sortNewWikiPages(beta);
    expect(await sorted(ids.owner)).toMatchObject({ 'Beta:docs/zeppelin.md': 'Quiet antenna' });
  });

  it("an AI that asks for the owner, over MCP, the API or the chat, gets it only when it may; the owner in the browser always", async () => {
    const quiet = await topicOf('Quiet antenna');
    expect(quiet.sharing!.ai).toBe('local');
    const agent = (url: string) => app.inject({ method: 'GET', url, headers: { 'x-user': ids.owner, 'x-agent': '1' } });
    const answersToAi = [(await agent(`/api/products/${productId}/wiki`)).body, (await agent(`/api/maps/${alpha}/docs`)).body];
    const run = (tool: string, args: Record<string, unknown> = {}) => executeTool(tool, args, { userId: ids.owner, mapId: alpha });
    const listed = [await run('list_wiki_topics', { productId }), await run('list_wiki_topics')];
    // Sorted, not "Not sorted yet": the agent is not to sort it again.
    for (const text of listed) expect(text).toMatch(/Sorted, but the AI policy[^\n]*\n[^\n]*docs\/same\.md/);
    answersToAi.push(...listed, await run('list_docs'), await run('edit_wiki_topics', { productId, action: 'add', name: 'More' }), await run('set_page_topic', { path: 'docs/checks.md', topicId: quiet.id }));
    for (const text of answersToAi) expect(text).not.toMatch(/Quiet antenna/i);

    const local = createChatBackend(ids.owner, { aiConsumer: 'local' });
    expect((await local.getProductWiki(productId)).topics.map((t) => t.name)).toContain('Quiet antenna');
    expect((await mapTab(ids.owner, alpha)).topics).toContain('Quiet antenna');
  });
});

describe('Suggest topics for the product', () => {
  /** Every page goes to the topic its title names. */
  const answer = (topics: string[], byTitle: Record<string, string>) =>
    state.complete.mockImplementation(async (opts: { parts: Array<{ text: string }> }) => {
      const pages: Record<string, string> = {};
      for (const [, ref, title] of opts.parts[0].text.matchAll(/^(P\d+) \| [^|]+ \| (.+)$/gm)) if (byTitle[title]) pages[ref] = byTitle[title];
      return JSON.stringify({ topics, pages });
    });
  const asked = () => state.complete.mock.calls.map(([o]) => o.parts[0].text as string);

  it('proposes for the pages of all maps, changes nothing before approval, then applies what was reviewed', async () => {
    await share();
    answer(['Install', 'Airships'], { 'Set up Alpha': 'Install', 'Set up Beta': 'Install', 'Zeppelin manual': 'Airships' });
    const s = (await product(ids.owner, 'POST', '/topic-suggestion')).json().suggestion as WikiTopicSuggestion;
    expect(s.topics).toEqual(['Install', 'Airships']);
    expect(Object.fromEntries(s.pages.map((p) => [p.path, p.topic]))).toMatchObject({ [`${alpha}/docs/same.md`]: 'Install', [`${beta}/docs/same.md`]: 'Install', [`${beta}/docs/zeppelin.md`]: 'Airships' });
    expect((await wikiOf(ids.owner)).topics).toEqual([]);

    const pages = s.pages.map((p) => (p.path === `${alpha}/docs/same.md` ? { ...p, topic: null } : p));
    expect((await product(ids.owner, 'POST', `/topic-suggestion/${s.id}/approve`, { topics: ['Install', 'Airships'], pages })).statusCode).toBe(200);
    expect(await sorted(ids.owner)).toMatchObject({ 'Alpha:docs/same.md': null, 'Beta:docs/same.md': 'Install', 'Beta:docs/zeppelin.md': 'Airships' });
    expect((await product(ids.owner, 'POST', `/topic-suggestion/${s.id}/approve`, { topics: [], pages: [] })).statusCode).toBe(404);
  });

  it('no page of a map reaches a model that map’s AI policy forbids', async () => {
    await share();
    await db.update(maps).set({ aiPolicy: 'none' }).where(eq(maps.id, beta));
    answer(['Install'], { 'Set up Alpha': 'Install' });
    const s = (await product(ids.owner, 'POST', '/topic-suggestion')).json().suggestion as WikiTopicSuggestion;
    expect(asked()).toHaveLength(1);
    expect(asked()[0]).not.toMatch(/[Zz]eppelin/);
    expect(s.pages.every((p) => p.path.startsWith(alpha))).toBe(true);
    expect((await product(ids.owner, 'DELETE', `/topic-suggestion/${s.id}`)).statusCode).toBe(204);
    await db.update(maps).set({ aiPolicy: 'none' }).where(eq(maps.id, alpha));
    expect((await product(ids.owner, 'POST', '/topic-suggestion')).json().error.code).toBe('AI_POLICY');
  });

  it('an editor of one map, not the owner, gets and approves only topics that are there', async () => {
    await share();
    await product(ids.owner, 'POST', '/topics', { names: ['Install'] });
    answer(['Install', 'Fresh'], { 'Set up Alpha': 'Install', Checks: 'Fresh' });
    const s = (await map(ids.editor, alpha, 'POST', '/wiki/topic-suggestion')).json().suggestion as WikiTopicSuggestion;
    expect(s.topics).toEqual(['Install']);
    expect(s.pages.find((p) => p.path === 'docs/checks.md')!.topic).toBeNull();
    const approve = (topics: string[]) => map(ids.editor, alpha, 'POST', `/wiki/topic-suggestion/${s.id}/approve`, { topics, pages: [{ path: 'docs/same.md', topic: 'Install' }] });
    expect((await approve(['Install', 'Fresh'])).statusCode).toBe(403);
    expect((await approve(['Install'])).statusCode).toBe(200);
    expect(await sorted(ids.owner)).toMatchObject({ 'Alpha:docs/same.md': 'Install', 'Beta:docs/same.md': null });
  });

  describe('new pages that sort themselves', () => {
    const docs = async (user: string, mapId: string) => (await map(user, mapId, 'GET', '/docs')).json() as { topicSuggestionWaits?: true; docs: Array<{ path: string; topicByAi?: true }> };
    const byAi = async (mapId: string) => (await docs(ids.owner, mapId)).docs.filter((d) => d.topicByAi).map((d) => d.path);

    it('go into the shared list, each map by its own setting; the maps’ own rows stay, and what a person decided', async () => {
      await share();
      const [install] = (await product(ids.owner, 'POST', '/topics', { names: ['Install'] })).json().topics as WikiTopic[];
      await map(ids.editor, alpha, 'PUT', '/wiki/page-topic', { path: 'docs/checks.md', topicId: null });
      answer([], { 'Set up Alpha': 'Install', Checks: 'Install', 'Set up Beta': 'Install' });
      // Neither map has a topic of its own: the product's list is what counts.
      expect(await runWikiTopicSort()).toEqual({ sorted: 2, errors: [] });
      expect(await sorted(ids.owner)).toMatchObject({ 'Alpha:docs/same.md': 'Install', 'Alpha:docs/checks.md': null, 'Beta:docs/same.md': 'Install' });
      expect([await byAi(alpha), await byAi(beta)]).toEqual([['docs/same.md'], ['docs/same.md']]);
      expect(asked().join()).not.toContain('docs/checks.md');
      expect(await db.select().from(wikiPageTopics)).toEqual([]);
      // Confirmed by an editor of the map.
      await map(ids.editor, alpha, 'PUT', '/wiki/page-topic', { path: 'docs/same.md', topicId: install.id });
      expect(await byAi(alpha)).toEqual([]);

      await db.update(maps).set({ aiSortWikiPages: false }).where(eq(maps.id, beta));
      betaRepo.files = { ...betaRepo.files, 'docs/late.md': '# Late' };
      _resetRepoDocsCacheForTests();
      state.complete.mockClear();
      await runWikiTopicSort();
      expect(asked()).toEqual([]);
    });

    it('switching the shared list on keeps who sorted a page, and "no topic" set by a person', async () => {
      await ownTopics(alpha, { Install: [] });
      await map(ids.editor, alpha, 'PUT', '/wiki/page-topic', { path: 'docs/checks.md', topicId: null });
      answer([], { 'Set up Alpha': 'Install', Checks: 'Install' });
      expect((await runWikiTopicSort()).sorted).toBe(1);
      state.complete.mockClear();
      await share();
      expect(await byAi(alpha)).toEqual(['docs/same.md']);
      await product(ids.owner, 'POST', '/topics', { names: ['More'] });
      await runWikiTopicSort();
      expect(asked().join()).not.toContain('docs/checks.md');
      expect(await sorted(ids.owner)).toMatchObject({ 'Alpha:docs/same.md': 'Install', 'Alpha:docs/checks.md': null });
    });

    it('a list switched on while the AI was thinking: nothing is stored, the next run asks again', async () => {
      await ownTopics(alpha, { Install: [] });
      state.complete.mockImplementationOnce(async () => {
        await share();
        return JSON.stringify({ topics: [], pages: { P1: 'Install' } });
      });
      expect(await sortNewWikiPages(alpha)).toBe(0);
      expect(await db.select().from(wikiPageTopics)).toEqual([]);
      answer([], { 'Set up Alpha': 'Install' });
      expect(await sortNewWikiPages(alpha)).toBe(1);
    });

    it('a new topic they need waits for the product’s owner, not for the map’s other editors', async () => {
      await share();
      await product(ids.owner, 'POST', '/topics', { names: ['Install'] });
      answer(['Quality'], { Checks: 'Quality', Hosting: 'Quality' });
      await sortNewWikiPages(alpha);
      expect([(await docs(ids.owner, alpha)).topicSuggestionWaits, (await docs(ids.editor, alpha)).topicSuggestionWaits]).toEqual([true, undefined]);
      expect((await map(ids.editor, alpha, 'GET', '/wiki/topic-suggestion')).json().suggestion).toBeNull();
      const s = (await map(ids.owner, alpha, 'GET', '/wiki/topic-suggestion')).json().suggestion as WikiTopicSuggestion;
      expect(s.topics).toEqual(['Install', 'Quality']);
      expect((await map(ids.owner, alpha, 'POST', `/wiki/topic-suggestion/${s.id}/approve`, { topics: s.topics, pages: s.pages })).statusCode).toBe(200);
      expect(await sorted(ids.owner)).toMatchObject({ 'Alpha:docs/checks.md': 'Quality', 'Alpha:docs/hosting.md': 'Quality' });
    });

    it('a split of a topic waits for the owner too, and the check gets only names this map’s AI may know', async () => {
      await share();
      const [install] = (await product(ids.owner, 'POST', '/topics', { names: ['Install'] })).json().topics as WikiTopic[];
      const [, secret] = (await product(ids.owner, 'POST', '/topics', { names: ['Secret'] })).json().topics as WikiTopic[];
      // Not marked and from no known map: no AI gets this name, nor is a page in it asked about.
      await product(ids.owner, 'PATCH', `/topics/${secret.id}`, { forProduct: false });
      const many = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`docs/m${i}.md`, `# M${i}`]));
      alphaRepo.files = { ...alphaRepo.files, ...many };
      _resetRepoDocsCacheForTests();
      for (const path of [...Object.keys(many), 'docs/same.md']) await map(ids.editor, alpha, 'PUT', '/wiki/page-topic', { path, topicId: install.id });
      for (const path of ['docs/checks.md', 'docs/hosting.md']) await map(ids.owner, alpha, 'PUT', '/wiki/page-topic', { path, topicId: secret.id });
      state.complete.mockResolvedValue(JSON.stringify({ topics: ['Manuals'], pages: { P1: 'Manuals', P2: 'Manuals' }, reason: 'Manuals are read by others.' }));
      await sortNewWikiPages(alpha);
      expect(state.complete).toHaveBeenCalledTimes(1);
      const [[question]] = state.complete.mock.calls;
      expect(JSON.stringify(question)).not.toMatch(/Secret|docs\/checks/);
      expect((await map(ids.editor, alpha, 'GET', '/wiki/topic-suggestion')).json().suggestion).toBeNull();
      const s = (await map(ids.owner, alpha, 'GET', '/wiki/topic-suggestion')).json().suggestion as WikiTopicSuggestion;
      expect(s.reason).toBe('Manuals are read by others.');
      expect(s.pages.map((p) => [p.topic, p.from])).toEqual([1, 2].map(() => ['Manuals', { topicId: install.id, name: 'Install', byPerson: true }]));
      expect((await map(ids.editor, alpha, 'POST', `/wiki/topic-suggestion/${s.id}/approve`, { topics: s.topics, pages: s.pages })).statusCode).toBe(403);
      expect((await map(ids.owner, alpha, 'POST', `/wiki/topic-suggestion/${s.id}/approve`, { topics: s.topics, pages: s.pages })).statusCode).toBe(200);
      expect(Object.values(await sorted(ids.owner)).filter((t) => t === 'Manuals')).toHaveLength(2);
    });

    it('what the owner drops for the product does not come back on one of its maps', async () => {
      await share();
      await product(ids.owner, 'POST', '/topics', { names: ['Install'] });
      answer(['Quality'], { Checks: 'Quality', Hosting: 'Quality' });
      const s = (await product(ids.owner, 'POST', '/topic-suggestion')).json().suggestion as WikiTopicSuggestion;
      expect((await product(ids.owner, 'DELETE', `/topic-suggestion/${s.id}`)).statusCode).toBe(204);
      await sortNewWikiPages(alpha);
      expect((await map(ids.owner, alpha, 'GET', '/wiki/topic-suggestion')).json().suggestion).toBeNull();
    });

    it('a page the owner took out of a product suggestion is not sorted by the AI later', async () => {
      await share();
      answer(['Install'], { 'Set up Alpha': 'Install', 'Set up Beta': 'Install' });
      const s = (await product(ids.owner, 'POST', '/topic-suggestion')).json().suggestion as WikiTopicSuggestion;
      const pages = s.pages.map((p) => (p.path === `${alpha}/docs/same.md` ? { ...p, topic: null } : p));
      await product(ids.owner, 'POST', `/topic-suggestion/${s.id}/approve`, { topics: s.topics, pages });
      await runWikiTopicSort();
      expect(await sorted(ids.owner)).toMatchObject({ 'Alpha:docs/same.md': null, 'Beta:docs/same.md': 'Install' });
    });
  });
});

describe('the first pages of a shared topic', () => {
  let install: WikiTopic;
  const A = (path = 'docs/same.md') => ({ mapId: alpha, path });
  const Z = (path = 'docs/same.md') => ({ mapId: beta, path });
  const pick = (user: string, pages: unknown) => product(user, 'PUT', `/topics/${install.id}/first-pages`, { pages });
  const pickOnMap = (user: string, mapId: string, pages: string[]) => map(user, mapId, 'PUT', `/wiki/topics/${install.id}/first-pages`, { pages });
  /** The picks in their order, as the product's wiki shows them to this person. */
  const firsts = async (user: string) => {
    const w = await wikiOf(user);
    return w.pages.filter((p) => p.topicFirst).sort((a, b) => a.topicFirst! - b.topicFirst!).map((p) => [p.topicFirst, w.maps.find((m) => m.id === p.mapId)!.name, p.path]);
  };
  const onMap = async (user: string, mapId: string) => {
    const { docs } = (await map(user, mapId, 'GET', '/docs')).json() as { docs: Array<{ path: string; topicFirst?: number }> };
    return Object.fromEntries(docs.filter((d) => d.topicFirst).map((d) => [d.path, d.topicFirst]));
  };
  beforeEach(async () => {
    await share();
    [install] = (await product(ids.owner, 'POST', '/topics', { names: ['Install'] })).json().topics;
    for (const path of ['docs/same.md', 'docs/checks.md', 'docs/hosting.md']) await map(ids.owner, alpha, 'PUT', '/wiki/page-topic', { path, topicId: install.id });
    for (const path of ['docs/same.md', 'docs/zeppelin.md']) await map(ids.owner, beta, 'PUT', '/wiki/page-topic', { path, topicId: install.id });
  });

  it('are map and path, in one order over the maps; each map shows its own, counted anew', async () => {
    expect((await pick(ids.owner, [Z(), A('docs/checks.md'), A()])).json().pages).toEqual([Z(), A('docs/checks.md'), A()]);
    expect(await firsts(ids.owner)).toEqual([[1, 'Beta', 'docs/same.md'], [2, 'Alpha', 'docs/checks.md'], [3, 'Alpha', 'docs/same.md']]);
    expect(await onMap(ids.owner, alpha)).toEqual({ 'docs/checks.md': 1, 'docs/same.md': 2 });
    expect(await onMap(ids.owner, beta)).toEqual({ 'docs/same.md': 1 });
    // Only Alpha is open to this reader, and nothing tells of the other.
    expect(await firsts(ids.reader)).toEqual([[1, 'Alpha', 'docs/checks.md'], [2, 'Alpha', 'docs/same.md']]);
  });

  it('through a map only its own picks change; a page that leaves the topic drops out', async () => {
    await pick(ids.owner, [Z(), A()]);
    expect((await pickOnMap(ids.editor, alpha, ['docs/checks.md', 'docs/same.md'])).statusCode).toBe(200);
    expect(await firsts(ids.owner)).toEqual([[1, 'Beta', 'docs/same.md'], [2, 'Alpha', 'docs/checks.md'], [3, 'Alpha', 'docs/same.md']]);
    await map(ids.owner, beta, 'PUT', '/wiki/page-topic', { path: 'docs/same.md', topicId: null });
    expect(await firsts(ids.owner)).toEqual([[1, 'Alpha', 'docs/checks.md'], [2, 'Alpha', 'docs/same.md']]);
  });

  it('an editor of one map moves its pages, not those of a map they only view', async () => {
    await pick(ids.owner, [Z(), Z('docs/zeppelin.md')]);
    for (const pages of [[A()], [Z('docs/zeppelin.md'), Z(), A()], []]) expect((await pick(ids.editor, pages)).statusCode).toBe(403);
    expect((await pick(ids.editor, [A(), Z(), Z('docs/zeppelin.md')])).statusCode).toBe(200);
    expect((await firsts(ids.owner)).map(([, name]) => name)).toEqual(['Alpha', 'Beta', 'Beta']);
    expect((await pickOnMap(ids.editor, beta, [])).statusCode).toBe(403);
    expect((await pick(ids.reader, [A()])).statusCode).toBe(403);
    expect((await pick(ids.stranger, [A()])).statusCode).toBe(404);
    expect((await pick(ids.owner, [{ path: 'docs/same.md' }])).statusCode).toBe(400);
  });

  it('picks of a map someone can’t open, or that can’t be read now, stay and are not mentioned', async () => {
    await db.delete(mapPermissions).where(sql`${mapPermissions.mapId} = ${beta} AND ${mapPermissions.userId} = ${ids.editor}`);
    await pick(ids.owner, [Z(), Z('docs/zeppelin.md'), A()]);
    expect(await firsts(ids.editor)).toEqual([[1, 'Alpha', 'docs/same.md']]);
    const res = await pick(ids.editor, [A('docs/checks.md'), A(), A('docs/hosting.md')]);
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toMatch(/zeppelin/);
    expect(res.body).not.toContain(beta);
    expect((await firsts(ids.owner)).map(([, , path]) => path)).toEqual(['docs/same.md', 'docs/zeppelin.md', 'docs/checks.md']);
    const named = await pick(ids.editor, [Z()]);
    expect([named.statusCode, named.json().error.message]).toEqual([404, "'docs/same.md' is no page of this topic"]);

    betaRepo.down = true;
    _resetRepoDocsCacheForTests();
    expect((await pick(ids.owner, [A()])).statusCode).toBe(200);
    betaRepo.down = false;
    _resetRepoDocsCacheForTests();
    expect(await firsts(ids.owner)).toEqual([[1, 'Beta', 'docs/same.md'], [2, 'Beta', 'docs/zeppelin.md'], [3, 'Alpha', 'docs/same.md']]);
  });

  it('switching the shared list on takes the first map’s picks of a topic along; off, each map has its own back', async () => {
    await share(false);
    expect((await pick(ids.owner, [A()])).json().error.code).toBe('NOT_SHARED');
    await ownTopics(alpha, { Setup: ['docs/same.md', 'docs/checks.md'] });
    await ownTopics(beta, { setup: ['docs/same.md'] });
    for (const mapId of [alpha, beta]) {
      const [own] = (await map(ids.owner, mapId, 'GET', '/docs')).json().topics as WikiTopic[];
      await map(ids.owner, mapId, 'PUT', `/wiki/topics/${own.id}/first-pages`, { pages: ['docs/same.md'] });
    }
    expect(await firsts(ids.owner)).toEqual([]);
    await share();
    expect(await firsts(ids.owner)).toEqual([[1, 'Alpha', 'docs/same.md']]);
    await share(false);
    expect([await onMap(ids.owner, alpha), await onMap(ids.owner, beta)]).toEqual([{ 'docs/same.md': 1 }, { 'docs/same.md': 1 }]);
  });

  it('MCP round trip, on the product and on a map', async () => {
    const run = (tool: string, args: Record<string, unknown>, userId = ids.owner) => executeTool(tool, args, { userId, mapId: alpha });
    expect(await run('set_topic_first_pages', { productId, topicId: install.id, pages: [Z('docs/zeppelin.md'), A()] })).toBe(
      `"Install" now starts with:\n1. docs/zeppelin.md (mapId: ${beta})\n2. docs/same.md (mapId: ${alpha})`,
    );
    const listed = await run('list_wiki_topics', { productId });
    expect(listed).toMatch(/docs\/zeppelin\.md · map Beta \(mapId: \S+\) \(first page 1\)\n.*docs\/same\.md · map Alpha \(mapId: \S+\) \(first page 2\)\n.*Checks/);
    expect(await run('set_topic_first_pages', { topicId: install.id, pages: [{ path: 'docs/hosting.md' }, { path: 'docs/checks.md' }] }, ids.editor)).toContain('1. docs/hosting.md\n2. docs/checks.md');
    expect(await run('list_wiki_topics', {})).toContain('   - docs/hosting.md (first page 1)\n   - docs/checks.md (first page 2)\n   - docs/same.md');
    expect(await run('set_topic_first_pages', { topicId: install.id, pages: [] }, ids.reader)).toMatch(/^Error: /);
  });
});
