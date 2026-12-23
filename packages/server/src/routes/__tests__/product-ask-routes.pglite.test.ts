/**
 * Ask in the product wiki: the real routes and services over PGlite, with
 * the real access rules, reader gate and AI policy. Stubbed: the models, the
 * forge (one in-memory repo per map) and the writer behind "Add this to the
 * docs", which has tests of its own.
 *
 * Alpha and Beta are maps of one product; `owner` owns both. `editor` edits
 * Alpha and views Beta. `reader` views Alpha only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
const state = vi.hoisted(() => ({ repos: new Map<string, unknown>(), remote: vi.fn(), local: vi.fn(), add: vi.fn() }));
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
vi.mock('../../lib/githubContext.js', () => {
  const ctx = async (mapId: string) => state.repos.get(mapId) ?? null;
  return { getForgeContextForMap: ctx, getGitHubContextForMap: ctx };
});
vi.mock('@mindblown/integrations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@mindblown/integrations')>()),
  getRepoDefaultBranch: async () => 'main',
}));
vi.mock('../../ai/client.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../ai/client.js')>()), aiEnabled: true }));
vi.mock('../../ai/providers/ollama.js', () => ({ ollamaProvider: { name: 'ollama', model: 'stub-local', runTurn: state.local } }));
vi.mock('../../ai/providers/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../ai/providers/index.js')>()),
  resolveProvider: async () => ({ name: 'anthropic', model: 'stub', runTurn: state.remote }),
}));

// Before anything that uses it: its mock loads modules that import it, too, and would wait for itself.
import { db } from '../../db/connection.js';
import { eq } from 'drizzle-orm';
import { ASK_DOCS_PER_DAY, type ProductAskAnswer, type ProductAskInfo, type ReaderAsk } from '@mindblown/core';
import { allTools } from '@mindblown/tool-kit';
import { createChatBackend } from '../../ai/backend.js';
import type { ProviderEvent, RunTurnOptions } from '../../ai/providers/types.js';
import * as docChangesDb from '../../db/docChanges.js';
import { runDdl } from '../../db/migrate.js';
import { mapPermissions, maps, nodes, products, readerAsks, users, wikiMainPages, wikiOverlapGroups, workspaces } from '../../db/schema.js';
import * as askDocs from '../../services/askDocs.js';
import { _resetProductWikiForTests } from '../../services/productWiki.js';
import { listReaderAsks } from '../../services/readerAsks.js';
import { _resetRepoCodeCacheForTests } from '../../services/repoCode.js';
import { _resetRepoDocsCacheForTests } from '../../services/repoDocs.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { productWikiRoutes } from '../productWiki.js';

const sha = (s: string) => `b${[...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(16)}`;

function connect(mapId: string, name: string, files: Record<string, string>): void {
  state.repos.set(mapId, {
    owner: 'o',
    repo: name,
    forge: {
      endpoint: { kind: 'github', apiBaseUrl: 'https://api.example', webBaseUrl: 'https://web.example' },
      token: 't',
      getRepoTree: async () => ({ sha: sha(JSON.stringify(files)), truncated: false, files: Object.entries(files).map(([path, text]) => ({ path, sha: sha(text), size: text.length })) }),
      getBlob: async (_o: string, _r: string, blobSha: string) => new TextEncoder().encode(Object.values(files).find((t) => sha(t) === blobSha)!),
      searchCode: async () => null,
    },
  });
}

let app: FastifyInstance;
let productId: string;
let alpha: string;
let beta: string;
let workspaceId: string;
const ids = { owner: '', editor: '', reader: '', second: '' };

const say = (text: string): ProviderEvent[] => [{ type: 'text_delta', text }, { type: 'turn_end', reason: 'stop' }];
const call = (name: string, args: Record<string, unknown>): ProviderEvent[] => [{ type: 'tool_call', toolCall: { id: `t-${name}`, name, args } }, { type: 'turn_end', reason: 'tool_use' }];
/** What the models say, turn by turn; the last one is repeated. */
function script(...turns: ProviderEvent[][]): void {
  let n = 0;
  const next = () =>
    (async function* () {
      yield* turns[Math.min(n++, turns.length - 1)];
    })();
  state.remote.mockImplementation(next);
  state.local.mockImplementation(next);
}
/** All that reached a model: prompts and messages of every turn. */
const given = () => JSON.stringify([...state.remote.mock.calls, ...state.local.mock.calls].map(([o]) => [(o as RunTurnOptions).systemPrompt, (o as RunTurnOptions).messages]));
const promptOf = (n = 0) => ((state.remote.mock.calls[n] ?? state.local.mock.calls[n])[0] as RunTurnOptions).systemPrompt;

const send = (user: string, method: 'GET' | 'POST', path: string, payload?: object) =>
  app.inject({ method, url: `/api/products/${productId}/wiki${path}`, headers: { 'x-user': user }, ...(payload ? { payload } : {}) });
interface Asked {
  status: number;
  body: string;
  answer: ProductAskAnswer;
  error?: string;
}
async function ask(user: string, question: string, after: string[] = []): Promise<Asked> {
  const res = await send(user, 'POST', '/ask', { question, after });
  const data = (event: string) => {
    const m = new RegExp(`^event: ${event}\\ndata: (.*)$`, 'm').exec(res.body);
    return m ? JSON.parse(m[1]) : undefined;
  };
  return { status: res.statusCode, body: res.body, answer: data('answer'), error: data('error')?.message };
}
const asksOf = async (user: string) => ((await send(user, 'GET', '/asks')).json() as { asks: ReaderAsk[] }).asks;
const policy = (mapId: string, aiPolicy: string) => db.update(maps).set({ aiPolicy }).where(eq(maps.id, mapId));
const pageUrl = (mapId: string, path: string) => `/?${new URLSearchParams({ product: productId, map: mapId, view: 'wiki', page: path })}`;
const settled = async (askId: string) => {
  await vi.waitFor(async () => expect((await db.select().from(readerAsks).where(eq(readerAsks.id, askId)))[0].docs).not.toBe('adding'));
  return (await db.select().from(readerAsks).where(eq(readerAsks.id, askId)))[0];
};
async function newMap(name: string) {
  return (await db.insert(maps).values({ name, createdBy: ids.owner, workspaceId, productId }).returning())[0].id;
}

const BOTH = 'The dump is made at night by `map1/docs/backup.md` and loaded by map2.\n\nSources: map1/docs/backup.md; map2/docs/recovery.md § Loading';

beforeEach(async () => {
  await truncateAll(db);
  state.repos.clear();
  _resetRepoDocsCacheForTests();
  _resetRepoCodeCacheForTests();
  _resetProductWikiForTests();
  for (const m of [state.remote, state.local, state.add]) m.mockReset();
  vi.spyOn(askDocs, 'addAnswerToDocs').mockImplementation(state.add as never);
  state.add.mockImplementation(async (mapId: string, userId: string, { question }: { question: string }) =>
    docChangesDb.insertDocChange({ mapId, askedBy: userId, topic: question, path: 'docs/new.md', heading: 'New', created: true, section: '# New', sources: ['src/a.ts'], status: 'waiting', check: null, reasons: ['a person has to look'] }),
  );
  const mk = async (name: string) => (await db.insert(users).values({ email: `${name}@test.invalid`, name }).returning())[0].id;
  Object.assign(ids, { owner: await mk('owner'), editor: await mk('editor'), reader: await mk('reader'), second: await mk('second') });
  workspaceId = (await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: ids.owner }).returning())[0].id;
  productId = (await db.insert(products).values({ name: 'Harbour', ownerId: ids.owner, workspaceId }).returning())[0].id;
  alpha = await newMap('Alpha');
  beta = await newMap('Beta');
  await db.insert(mapPermissions).values([
    { mapId: alpha, userId: ids.editor, permission: 'edit' },
    { mapId: beta, userId: ids.editor, permission: 'view' },
    { mapId: alpha, userId: ids.reader, permission: 'view' },
  ]);
  connect(alpha, 'alpha', {
    'docs/backup.md': '# Backups\n\nEvery night the database is dumped to the storage box.\n',
    'docs/paint.md': '# Paint\n\nTwo coats of varnish.\n',
    'ops/vault.md': '# Vault\n\nThe database dump key is SESAME-KEY.\n',
    'docs/ops/vault.md': '# Vault\n\nThe database dump key is SESAME-KEY.\n',
    'src/dump.ts': 'export const nightlyDump = 1;\n',
    'ops/dump.ts': 'const nightlyDump = "SESAME-CODE";\n',
  });
  connect(beta, 'beta', { 'docs/recovery.md': '# Restoring\n\n## Loading\n\nThe restore script loads a database dump in BETA-HOUR.\n', 'src/load.ts': 'export const nightlyDump = 2;\n' });
  app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    req.userId = req.headers['x-user'] as string | undefined;
    req.authSource = 'jwt';
    req.actor = 'person';
  });
  await app.register(productWikiRoutes);
});

const Q = 'How is the database dump made and restored?';

describe('one answer from several maps', () => {
  it('uses the pages of both maps in one step, and links each source with its map', async () => {
    script(say(BOTH));
    const { status, answer } = await ask(ids.editor, Q);
    expect(status).toBe(200);
    expect(state.remote).toHaveBeenCalledTimes(1);
    expect(promptOf()).toContain('dumped to the storage box');
    expect(promptOf()).toContain('BETA-HOUR');
    expect(promptOf()).not.toContain('varnish');
    expect(answer.sources).toEqual([
      { kind: 'page', mapId: alpha, mapName: 'Alpha', path: 'docs/backup.md', section: null, url: pageUrl(alpha, 'docs/backup.md') },
      { kind: 'page', mapId: beta, mapName: 'Beta', path: 'docs/recovery.md', section: 'Loading', url: `${pageUrl(beta, 'docs/recovery.md')}&at=loading` },
    ]);
    expect(answer.body).toBe(`The dump is made at night by [docs/backup.md (Alpha)](${pageUrl(alpha, 'docs/backup.md')}) and loaded by Beta.`);
  });

  it('is kept once, whatever the number of maps', async () => {
    script(say(BOTH));
    await ask(ids.editor, Q);
    const rows = await db.select().from(readerAsks);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ mapId: null, productId, userId: ids.editor, usedMapIds: [alpha, beta], outcome: 'answered', steps: 1, provider: 'anthropic' });
    expect(rows[0].answer).toContain('Sources: docs/backup.md (Alpha); docs/recovery.md § Loading (Beta)');
  });

  it('a lookup goes over all maps, and a code file links to its repo', async () => {
    script(call('search_repo', { query: 'nightlyDump' }), call('read_doc', { path: 'map2/docs/recovery.md' }), say('Both.\n\nSources: map2/src/load.ts'));
    const { answer, body } = await ask(ids.editor, 'What is the constant?');
    expect(given()).toContain('map1/src/dump.ts:1');
    expect(given()).toContain('map2/src/load.ts:1');
    expect(answer.sources.map((s) => [s.kind, s.mapName, s.path, s.url])).toEqual([
      ['file', 'Beta', 'src/load.ts', 'https://web.example/o/beta/blob/main/src/load.ts'],
      ['page', 'Beta', 'docs/recovery.md', pageUrl(beta, 'docs/recovery.md')],
    ]);
    expect(body).toContain('Reading docs/recovery.md (Beta)…');
  });

  it('the main page on the subject comes first, also when only the page it covers matches', async () => {
    const [group] = await db.insert(wikiOverlapGroups).values({ productId, pages: [], decision: 'main', settled: true }).returning();
    await db.insert(wikiMainPages).values({ mapId: alpha, docPath: 'docs/paint.md', mainMapId: beta, mainPath: 'docs/recovery.md', groupId: group.id });
    script(say('Two coats.\n\nSources: map1/docs/paint.md'));
    await ask(ids.editor, 'How many coats of varnish?');
    expect(promptOf().match(/<page address.*>/g)).toEqual(['<page address="map2/docs/recovery.md" title="Restoring" main="yes">', '<page address="map1/docs/paint.md" title="Paint">']);
  });

  it('a follow-up gets the earlier question from what was kept, not from the browser', async () => {
    script(say(BOTH));
    const first = await ask(ids.editor, Q);
    state.remote.mockClear();
    script(say('More.\n\nSources: map1/docs/backup.md\nTopic: How does the dump of map1 work?'));
    const second = await ask(ids.editor, 'Explain more', [first.answer.askId!]);
    const { messages } = state.remote.mock.calls[0][0] as RunTurnOptions;
    expect(messages.slice(0, 3).map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(messages[1].content).toContain('made at night by map1/docs/backup.md');
    expect((await db.select().from(readerAsks).where(eq(readerAsks.id, second.answer.askId!)))[0]).toMatchObject({ usedMapIds: [alpha, beta] });
    // Somebody else's question is not read.
    state.remote.mockClear();
    await ask(ids.reader, 'Explain more', [first.answer.askId!]);
    expect((state.remote.mock.calls[0][0] as RunTurnOptions).messages[0].content).toBe('Explain more');
  });

  it('a status question gets the tickets of all maps', async () => {
    for (const [mapId, name, status] of [[alpha, 'Alpha', 'done'], [beta, 'Beta', 'in_progress']] as const) {
      const [root] = await db.insert(nodes).values({ mapId, text: name, createdBy: ids.owner }).returning();
      await db.insert(nodes).values({ mapId, parentId: root.id, text: `Quay lighting in ${name}`, status, createdBy: ids.owner });
    }
    const tickets = await db.select().from(nodes);
    const link = (mapId: string) => `/?map=${mapId}&node=${tickets.find((n) => n.mapId === mapId && n.parentId)!.id}`;
    script(say(`**Partly done.** [Quay lighting in Beta](${link(beta)}) is open.\n\nSources: the map`));
    const { answer } = await ask(ids.editor, 'Is the quay lighting done?');
    expect(promptOf()).toContain(link(alpha));
    expect(promptOf()).toContain(link(beta));
    expect(answer.sources).toEqual([{ kind: 'tickets', mapId: beta, mapName: 'Beta', path: null, section: null, url: `/?map=${beta}` }]);
    // Where work stands never goes into the docs.
    expect(answer.docs).toBeNull();
  });
});

describe('which AI answers', () => {
  it('one map on "local" keeps the whole question on the local model', async () => {
    await policy(beta, 'local');
    script(call('search_wiki', { query: 'database' }), say(BOTH));
    const { answer } = await ask(ids.editor, Q);
    expect(answer.sources).toHaveLength(2);
    expect(state.local).toHaveBeenCalledTimes(2);
    expect(state.remote).not.toHaveBeenCalled();
    expect(((await send(ids.editor, 'GET', '/ask')).json() as ProductAskInfo).localOnly).toBe(true);
  });

  it('a local model that fails is never replaced by a remote one', async () => {
    await policy(alpha, 'local');
    state.local.mockImplementation(() => {
      throw new Error('connection refused');
    });
    const { error } = await ask(ids.editor, Q);
    expect(error).toContain('connection refused');
    expect(state.remote).not.toHaveBeenCalled();
    expect((await db.select().from(readerAsks))[0]).toMatchObject({ outcome: 'error', answer: '' });
  });

  it('a policy tightened while it runs stops the remote model', async () => {
    state.remote.mockImplementation(async function* () {
      await policy(beta, 'local');
      yield* call('search_wiki', { query: 'database' });
    });
    const { error } = await ask(ids.editor, Q);
    expect(error).toContain('AI policy of a map changed');
    expect(state.remote).toHaveBeenCalledTimes(1);
  });

  it('a map on "none" is left out, and named to those who can open it', async () => {
    await policy(beta, 'none');
    script(say('At night.\n\nSources: map1/docs/backup.md'));
    const { answer } = await ask(ids.editor, Q);
    expect(given()).not.toContain('BETA-HOUR');
    expect(given()).not.toContain('Beta');
    expect(answer.notCovered).toEqual([{ id: beta, name: 'Beta', reason: 'no-ai' }]);
    // The reader can't open Beta: nothing is said about it.
    expect((await ask(ids.reader, Q)).answer.notCovered).toEqual([]);
  });

  it('with no AI on any map the question is refused before it starts', async () => {
    await policy(alpha, 'none');
    await policy(beta, 'none');
    expect((await ask(ids.editor, Q)).status).toBe(503);
    expect((await send(ids.editor, 'GET', '/ask')).json()).toMatchObject({ available: false });
  });
});

describe('what may not be read', () => {
  it('a map the reader can\'t open is never read or mentioned', async () => {
    script(
      call('read_doc', { path: 'map2/docs/recovery.md' }),
      call('search_repo', { query: 'nightlyDump', map: 'map2' }),
      call('search_repo', { query: 'nightlyDump' }),
      call('search_wiki', { query: 'restore dump' }),
      say('Yes.\n\nSources: map1/docs/backup.md; map2/docs/recovery.md; docs/recovery.md'),
    );
    const { answer, body } = await ask(ids.reader, Q);
    expect(state.remote).toHaveBeenCalledTimes(5);
    expect(given()).not.toMatch(/Beta|BETA-HOUR|load\.ts/);
    expect(body).not.toContain('Beta');
    expect(body).not.toContain(beta);
    expect(answer.sources.map((s) => s.mapId)).toEqual([alpha]);
    expect((await db.select().from(readerAsks))[0].usedMapIds).toEqual([alpha]);
  });

  it('a file hidden from readers is not there, also for somebody who may edit the map', async () => {
    script(
      call('read_doc', { path: 'map1/docs/ops/vault.md' }),
      call('read_repo_file', { path: 'map1/ops/dump.ts' }),
      call('search_repo', { query: 'nightlyDump' }),
      call('search_wiki', { query: 'vault dump key' }),
      say('A key.\n\nSources: map1/docs/ops/vault.md; map1/ops/dump.ts; map1/docs/backup.md'),
    );
    const { answer } = await ask(ids.owner, 'What is the database dump key in the vault?');
    expect(state.remote).toHaveBeenCalledTimes(5);
    expect(given()).not.toContain('SESAME');
    expect(given()).toContain('map1/src/dump.ts');
    expect(answer.sources.map((s) => s.path)).toEqual(['docs/backup.md']);
    expect((await db.select().from(readerAsks))[0].answer).not.toContain('Sources: docs/ops');
  });

  it('a product somebody has no map of is a 404', async () => {
    expect((await ask(ids.second, Q)).status).toBe(404);
    expect((await send(ids.second, 'GET', '/asks')).statusCode).toBe(404);
    expect((await send(ids.second, 'GET', '/ask')).statusCode).toBe(404);
  });
});

describe('who sees a kept question', () => {
  it('the asker, and an admin only when they can open every map the answer used', async () => {
    await db.insert(mapPermissions).values({ mapId: alpha, userId: ids.second, permission: 'admin' });
    script(say(BOTH));
    const { askId } = (await ask(ids.editor, Q)).answer;
    script(say('Two coats.\n\nSources: map1/docs/paint.md'));
    const one = (await ask(ids.reader, 'How many coats of varnish?')).answer;

    const list = async (user: string) => (await asksOf(user)).map((a) => a.id);
    expect(await list(ids.editor)).toEqual([askId]);
    expect(await list(ids.owner)).toEqual([one.askId, askId]);
    // Admin of Alpha without Beta: not the answer that used both.
    expect(await list(ids.second)).toEqual([one.askId]);
    expect((await send(ids.second, 'GET', `/asks/${askId}`)).statusCode).toBe(404);
    expect((await send(ids.owner, 'GET', `/asks/${askId}`)).statusCode).toBe(200);
    // Nor in the list of their own map.
    expect(await listReaderAsks(alpha, ids.second)).toEqual([]);
    // May view Beta, too: now they can.
    await db.insert(mapPermissions).values({ mapId: beta, userId: ids.second, permission: 'view' });
    expect(await list(ids.second)).toEqual([one.askId, askId]);
    // Opening all of them without being an admin is not enough.
    expect(await list(ids.editor)).toEqual([askId]);
  });

  it('a map the answer only names counts as used', async () => {
    await db.insert(mapPermissions).values({ mapId: alpha, userId: ids.second, permission: 'admin' });
    script(say('Two coats, unlike in map2.\n\nSources: map1/docs/paint.md'));
    const { askId } = (await ask(ids.editor, 'How many coats of varnish?')).answer;
    expect((await send(ids.second, 'GET', `/asks/${askId}`)).statusCode).toBe(404);
  });

  it('MCP: list_reader_asks shows a product\'s questions under the same rule', async () => {
    await db.insert(mapPermissions).values({ mapId: alpha, userId: ids.second, permission: 'admin' });
    script(say(BOTH));
    await ask(ids.editor, Q);
    const tool = allTools.find((t) => t.name === 'list_reader_asks')!;
    const run = (user: string) => tool.handler(createChatBackend(user), { productId } as never);
    expect(await run(ids.owner)).toContain(`"${Q}" → answered`);
    expect(await run(ids.editor)).toContain('Sources: docs/backup.md (Alpha)');
    expect(await run(ids.second)).toBe('No reader questions you may see on this product.');
  });

  it('only the asker rates it', async () => {
    script(say(BOTH));
    const { askId } = (await ask(ids.editor, Q)).answer;
    expect((await send(ids.editor, 'POST', `/asks/${askId}/rating`, { rating: 'up' })).json()).toMatchObject({ rating: 'up' });
    expect((await send(ids.owner, 'POST', `/asks/${askId}/rating`, { rating: 'down' })).statusCode).toBe(404);
  });
});

describe('the answer into the docs', () => {
  /** Everybody on Alpha is on Beta, too, and the other way round. */
  const sameReaders = () => db.insert(mapPermissions).values({ mapId: beta, userId: ids.reader, permission: 'view' });
  const FROM_CODE = 'It loads.\n\nSources: map2/src/load.ts';

  it('goes to the map most sources came from, with a model every map allows', async () => {
    await sameReaders();
    await policy(alpha, 'local');
    script(call('search_repo', { query: 'nightlyDump' }), say(FROM_CODE));
    const { answer } = await ask(ids.editor, 'Where is the nightlyDump constant?');
    expect(answer.docs).toEqual({ state: 'adding', note: null, mapId: beta, options: [{ id: beta, name: 'Beta' }] });
    expect(await settled(answer.askId!)).toMatchObject({ docs: 'added', docsMapId: beta });
    expect(state.add).toHaveBeenCalledTimes(1);
    const [mapId, userId, input, opts] = state.add.mock.calls[0];
    expect([mapId, userId, input]).toEqual([beta, ids.editor, { question: 'Where is the nightlyDump constant?' }]);
    // Beta itself would allow the remote one.
    expect(opts.provider.name).toBe('ollama');
    expect((await send(ids.editor, 'GET', `/asks/${answer.askId}`)).json()).toMatchObject({ docChange: { mapId: beta, path: 'docs/new.md' } });
  });

  it('goes to the map with the main page before the one with most sources', async () => {
    await sameReaders();
    const [group] = await db.insert(wikiOverlapGroups).values({ productId, pages: [], decision: 'main', settled: true }).returning();
    await db.insert(wikiMainPages).values({ mapId: alpha, docPath: 'docs/backup.md', mainMapId: beta, mainPath: 'docs/recovery.md', groupId: group.id });
    script(call('read_doc', { path: 'map1/docs/paint.md' }), say('At night.\n\nSources: map1/docs/backup.md'));
    expect((await ask(ids.editor, Q)).answer.docs).toMatchObject({ state: 'adding', mapId: beta });
  });

  it('the reader chooses when the sources do not decide it', async () => {
    await sameReaders();
    script(say(BOTH));
    const { answer } = await ask(ids.editor, Q);
    expect(answer.docs).toMatchObject({ state: 'skipped', mapId: null, options: [{ id: alpha, name: 'Alpha' }, { id: beta, name: 'Beta' }] });
    expect(state.add).not.toHaveBeenCalled();
    const add = (user: string, body: object) => send(user, 'POST', `/asks/${answer.askId}/docs`, body);
    expect((await add(ids.editor, {})).statusCode).toBe(409);
    expect((await add(ids.editor, { mapId: productId })).statusCode).toBe(400);
    expect((await add(ids.owner, { mapId: alpha })).statusCode).toBe(404);
    expect((await add(ids.editor, { mapId: alpha })).statusCode).toBe(201);
    expect(state.add.mock.calls[0][0]).toBe(alpha);
    expect((await add(ids.editor, { mapId: alpha })).statusCode).toBe(409);
  });

  it('never goes to a map with a reader who can\'t open every map it used', async () => {
    // `reader` is on Alpha, not on Beta.
    script(call('search_repo', { query: 'nightlyDump' }), say('It dumps.\n\nSources: map1/src/dump.ts'));
    const { answer } = await ask(ids.editor, 'Where is the nightlyDump constant?');
    expect(answer.docs).toMatchObject({ state: 'skipped', mapId: null, options: [] });
    expect((await send(ids.editor, 'POST', `/asks/${answer.askId}/docs`, { mapId: alpha })).statusCode).toBe(409);
    // The other way round is fine: everybody on Beta is on Alpha.
    script(call('search_repo', { query: 'nightlyDump' }), say(FROM_CODE));
    expect((await ask(ids.editor, 'Where is the nightlyDump constant?')).answer.docs).toMatchObject({ state: 'adding', mapId: beta });
    // Unless anybody with a link can read Beta.
    await db.update(maps).set({ publicToken: 'x' }).where(eq(maps.id, beta));
    script(call('search_repo', { query: 'nightlyDump' }), say(FROM_CODE));
    expect((await ask(ids.editor, 'What is nightlyDump for?')).answer.docs).toMatchObject({ state: 'skipped', options: [] });
  });

  it('keeps to the target map\'s own limit, with the reason', async () => {
    await sameReaders();
    for (let i = 0; i < ASK_DOCS_PER_DAY; i++) await state.add(beta, ids.editor, { question: `q${i}` });
    state.add.mockClear();
    script(call('search_repo', { query: 'nightlyDump' }), say(FROM_CODE));
    const { docs } = (await ask(ids.editor, 'Where is the nightlyDump constant?')).answer;
    expect(docs).toMatchObject({ state: 'skipped', mapId: beta });
    expect(docs!.note).toContain('doc changes on this map');
    expect(state.add).not.toHaveBeenCalled();
  });

  it('is refused once a map it used allows no AI any more', async () => {
    await sameReaders();
    script(say(BOTH));
    const { askId } = (await ask(ids.editor, Q)).answer;
    await policy(beta, 'none');
    expect((await send(ids.editor, 'POST', `/asks/${askId}/docs`, { mapId: alpha })).statusCode).toBe(409);
    expect(state.add).not.toHaveBeenCalled();
  });
});

it('the migration runs again over a database that has it', async () => {
  await runDdl(db as never);
  script(say(BOTH));
  expect((await ask(ids.editor, Q)).answer.askId).toBeTruthy();
});
