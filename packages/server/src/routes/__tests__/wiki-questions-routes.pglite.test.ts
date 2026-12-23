/**
 * Open questions on wiki pages, from the push to the answer: the real
 * webhook, map and question routes behind the real auth middleware, and the
 * real digest, over PGlite and an in-memory forge. The wait before a run is
 * skipped (`runWaiting`), and mail is caught. What an answer does to its page
 * is wiki-answers-routes.pglite.test.ts; here the map uses no AI.
 */
import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
const state = vi.hoisted(() => ({ ctx: null as unknown, broadcast: vi.fn(), sendEmail: vi.fn() }));
vi.mock('../../ws.js', () => ({ broadcast: state.broadcast }));
vi.mock('../../lib/email.js', () => ({ emailConfigured: () => true, sendEmail: state.sendEmail, escapeHtml: (s: string) => s }));
vi.mock('../../lib/githubContext.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/githubContext.js')>()),
  getForgeContextForMap: async () => state.ctx,
  getGitHubContextForMap: async () => null,
  getMapForgeKind: async () => null,
}));
vi.mock('@mindblown/integrations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@mindblown/integrations')>()),
  getRepoDefaultBranch: async () => 'main',
}));

import { eq } from 'drizzle-orm';
import { ForgeApiError } from '@mindblown/integrations';
import type { WikiQuestion, WikiQuestionForMe, WikiQuestionList } from '@mindblown/core';
// The connection first: another first import waits forever on the mocks above.
import { db } from '../../db/connection.js';
import { signToken } from '../../auth.js';
import { asks, integrations, mapMemberProfiles, mapPermissions, maps, users, wikiQuestions, workspaces } from '../../db/schema.js';
import { updateMap } from '../../db/maps.js';
import { registerAuthMiddleware } from '../../middleware/auth.js';
import { openItemsForUser, runDigestMails } from '../../services/digestMail.js';
import { _resetRepoDocsCacheForTests } from '../../services/repoDocs.js';
import { runWikiQuestions } from '../../services/wikiQuestions.js';
import { _runWaitingForTests as runWaiting } from '../../services/wikiTopicQueue.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { integrationRoutes } from '../integrations.js';
import { mapRoutes } from '../maps.js';
import { wikiQuestionRoutes } from '../wikiQuestions.js';

const SECRET = 'hook-secret';
const shaOf = (s: string) => `b${[...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(16)}`;
const page = (...items: string[]) => `# Page\n\n## To confirm\n\n${items.map((q) => `- ${q}`).join('\n')}\n`;

let files: Record<string, string>;
let unreadable: string | null;
let app: FastifyInstance;
let mapId: string;
let workspaceId: string;
const ids = { owner: '', editor: '', viewer: '', stranger: '', fleet: '' };
type User = keyof typeof ids;

const forge = {
  endpoint: { kind: 'github', apiBaseUrl: 'https://api.example', webBaseUrl: 'https://web.example' },
  token: 't',
  getRepoTree: async () => ({ sha: shaOf(JSON.stringify(files)), truncated: false, files: Object.entries(files).map(([path, text]) => ({ path, sha: shaOf(text), size: text.length })) }),
  getBlob: async (_o: string, _r: string, sha: string) => {
    const hit = Object.entries(files).find(([, t]) => shaOf(t) === sha);
    if (!hit || hit[0] === unreadable) throw new ForgeApiError(404, 'no blob', 'github');
    return new TextEncoder().encode(hit[1]);
  },
};

const call = (user: User, method: 'GET' | 'POST' | 'PUT', path: string, payload?: object, map = mapId) =>
  app.inject({ method, url: `/api/maps/${map}${path}`, headers: { authorization: `Bearer ${signToken({ userId: ids[user], email: `${user}@test.invalid` })}` }, ...(payload ? { payload } : {}) });
const list = async (user: User = 'owner') => (await call(user, 'GET', '/wiki/questions')).json() as WikiQuestionList;
const forMe = async (user: User, map = mapId) => ((await call(user, 'GET', '/wiki/questions/for-me', undefined, map)).json().items as WikiQuestionForMe[]);
const texts = (items: Array<{ question: string }>) => items.map((q) => q.question);
const idOf = async (question: string) => (await list()).items.find((q) => q.question === question)!.id;
const assign = async (question: string, to: User | null, by: User = 'owner') => call(by, 'PUT', `/wiki/questions/${await idOf(question)}/person`, to ? { to: ids[to] } : { anyone: true });
const answer = async (user: User, question: string, body: object) => call(user, 'POST', `/wiki/questions/${await idOf(question)}/answer`, body);
const digest = async (user: User) => (await openItemsForUser(ids[user])).map((i) => i.question);

async function push(next: Record<string, string>) {
  files = { ...files, ...next };
  const body = JSON.stringify({ ref: 'refs/heads/main', repository: { full_name: 'o/navy', default_branch: 'main' }, commits: [] });
  await app.inject({
    method: 'POST',
    url: '/api/webhooks/github',
    headers: { 'content-type': 'application/json', 'x-github-event': 'push', 'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}` },
    payload: body,
  });
  await runWaiting();
}
const switchOn = async () => {
  expect((await call('owner', 'PUT', '', { askWikiQuestions: true })).statusCode).toBe(200);
  await runWaiting();
};
const send = (user: User = 'owner') => call(user, 'POST', '/wiki/questions/send');
const knows = (user: User, knowsAbout: string) => db.insert(mapMemberProfiles).values({ mapId, userId: ids[user], knowsAbout });

beforeEach(async () => {
  await runWaiting();
  await truncateAll(db);
  _resetRepoDocsCacheForTests();
  unreadable = null;
  files = { 'docs/office.md': page('Which address is right?', 'Who has the key?', 'When does the lease end?') };
  state.broadcast.mockReset();
  state.sendEmail.mockReset();
  state.sendEmail.mockResolvedValue({ ok: true });
  const mk = async (name: string, kind = 'person') => (await db.insert(users).values({ email: `${name}@test.invalid`, name, kind }).returning())[0].id;
  Object.assign(ids, { owner: await mk('owner'), editor: await mk('editor'), viewer: await mk('viewer'), stranger: await mk('stranger'), fleet: await mk('fleet', 'fleet') });
  workspaceId = (await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: ids.owner }).returning())[0].id;
  mapId = (await db.insert(maps).values({ name: 'Navy', createdBy: ids.owner, workspaceId, githubRepoOwner: 'o', githubRepoName: 'navy', aiPolicy: 'none' }).returning())[0].id;
  await db.insert(mapPermissions).values([
    { mapId, userId: ids.editor, permission: 'edit' },
    { mapId, userId: ids.viewer, permission: 'view' },
    { mapId, userId: ids.fleet, permission: 'admin' },
  ]);
  await db.insert(integrations).values({ workspaceId, provider: 'github', config: { owner: 'o', repo: 'navy', webhookSecret: SECRET } });
  state.ctx = { forge, owner: 'o', repo: 'navy', token: 't' };
  app = Fastify({ logger: false });
  await registerAuthMiddleware(app);
  for (const routes of [mapRoutes, integrationRoutes, wikiQuestionRoutes]) await app.register(routes);
});

describe('switched off', () => {
  it('nothing is collected or sent, by a push or the daily run', async () => {
    await push({ 'docs/b.md': page('Who pays?') });
    expect(await runWikiQuestions()).toEqual({ maps: 0, errors: [] });
    expect(await db.select().from(wikiQuestions)).toEqual([]);
    expect(await list()).toEqual({ on: false, sentAt: null, items: [], people: [] });
    expect((await send()).statusCode).toBe(409);
  });

  it('only a map admin switches it on, never a fleet', async () => {
    for (const user of ['editor', 'viewer', 'fleet'] as const) expect((await call(user, 'PUT', '', { askWikiQuestions: true })).statusCode).toBe(403);
    expect((await call('viewer', 'GET', '')).json().map.askWikiQuestions).toBe(false);
  });

  it('switched off later: gone from every list, and on again an admin looks first', async () => {
    await knows('viewer', 'the office');
    await switchOn();
    await send();
    expect(await forMe('viewer')).toHaveLength(3);
    const key = await idOf('Who has the key?');
    await call('owner', 'PUT', '', { askWikiQuestions: false });
    expect(await forMe('viewer')).toEqual([]);
    expect(await digest('viewer')).toEqual([]);
    expect((await call('viewer', 'POST', `/wiki/questions/${key}/answer`, { action: 'answered', text: 'x' })).statusCode).toBe(404);
    await switchOn();
    expect((await list()).sentAt).toBeNull();
    expect(await forMe('viewer')).toEqual([]);
    await send();
    expect(await forMe('viewer')).toHaveLength(3);
  });
});

describe('the first collection', () => {
  it('three questions are three items, for the admin only until they send them', async () => {
    await knows('viewer', 'office keys, leases');
    await switchOn();
    const { items, sentAt } = await list();
    expect(sentAt).toBeNull();
    expect(items.map((q) => [q.question, q.state, q.section, q.person?.name])).toEqual([
      ['Which address is right?', 'held', 'To confirm', 'viewer'],
      ['Who has the key?', 'held', 'To confirm', 'viewer'],
      ['When does the lease end?', 'held', 'To confirm', 'viewer'],
    ]);
    for (const user of ['editor', 'viewer'] as const) expect((await list(user)).items).toEqual([]);
    expect(await forMe('viewer')).toEqual([]);
    expect(await digest('viewer')).toEqual([]);
    expect((await answer('viewer', 'Who has the key?', { action: 'answered', text: 'Me' })).statusCode).toBe(404);
    for (const user of ['editor', 'viewer', 'fleet'] as const) expect((await send(user)).statusCode).toBe(403);

    expect((await send()).json()).toEqual({ sent: 3 });
    expect((await send()).json()).toEqual({ sent: 0 });
    expect(texts(await forMe('viewer'))).toEqual(['Which address is right?', 'Who has the key?', 'When does the lease end?']);
    // Later ones need no click.
    await answer('viewer', 'Who has the key?', { action: 'answered', text: 'Me' });
    await push({ 'docs/office-two.md': page('Is the second office open?') });
    expect(texts(await forMe('viewer'))).toContain('Is the second office open?');
  });

  it('nobody in particular knows: anyone who can edit, not who can only view', async () => {
    await switchOn();
    await send();
    expect((await list()).items.every((q) => q.person === null && q.state === 'asked')).toBe(true);
    expect((await forMe('editor')).map((q) => q.forMe)).toEqual([false, false, false]);
    expect(await forMe('viewer')).toEqual([]);
    expect(await digest('editor')).toEqual([]);
    expect((await answer('viewer', 'Who has the key?', { action: 'answered', text: 'Me' })).statusCode).toBe(404);
  });

  it('two who seem to know equally well: nobody is picked', async () => {
    await knows('viewer', 'office');
    await knows('editor', 'office');
    await switchOn();
    expect((await list()).items.every((q) => q.person === null)).toBe(true);
  });
});

describe('asked and answered', () => {
  beforeEach(async () => {
    await knows('viewer', 'office');
    await switchOn();
    await send();
  });

  it('in the digest once, with page and section; answered from "Can you help?"; editors see the answer', async () => {
    const now = new Date('2026-12-23T12:00:00Z');
    await runDigestMails(now, { hour: 0, timeZone: 'UTC' });
    const mails = state.sendEmail.mock.calls.map(([m]) => m).filter((m) => m.to === 'viewer@test.invalid');
    expect(mails).toHaveLength(1);
    expect(mails[0].text).toContain('Can you help? Who has the key?');
    expect(mails[0].text).toContain('docs/office.md, To confirm');
    expect(mails[0].text).toContain(`map=${mapId}&view=wiki&page=docs%2Foffice.md`);
    expect(await digest('viewer')).toEqual([]);

    expect((await answer('viewer', 'Who has the key?', { action: 'answered', text: '  ' })).statusCode).toBe(400);
    expect((await answer('viewer', 'Who has the key?', { action: 'answered', text: 'Vera, at the desk' })).json()).toEqual({ state: 'answered' });
    expect((await answer('editor', 'Who has the key?', { action: 'answered', text: 'No, me' })).statusCode).toBe(409);
    expect(texts(await forMe('viewer'))).toEqual(['Which address is right?', 'When does the lease end?']);
    const find = async (user: User) => (await list(user)).items.find((q) => q.question === 'Who has the key?')!;
    expect(await find('editor')).toMatchObject({ state: 'answered', answer: { text: 'Vera, at the desk', by: 'viewer' }, answeredAt: expect.any(String) });
    expect(await find('viewer')).not.toHaveProperty('answer');
    expect(state.broadcast).toHaveBeenCalledWith(mapId, { type: 'wiki-questions:updated' });
  });

  it('a fourth question waits until one is answered', async () => {
    await push({ 'docs/office-parking.md': page('Where can visitors park?') });
    const parking = async () => (await list()).items.find((q) => q.docPath === 'docs/office-parking.md')!;
    expect(await parking()).toMatchObject({ state: 'waiting', askedAt: null, person: { name: 'viewer' } });
    expect(await forMe('viewer')).toHaveLength(3);
    expect(await digest('viewer')).toHaveLength(3);
    expect((await answer('viewer', 'Where can visitors park?', { action: 'answered', text: 'x' })).statusCode).toBe(404);
    await answer('viewer', 'Who has the key?', { action: 'answered', text: 'Me' });
    expect((await parking()).state).toBe('asked');
    expect(await forMe('viewer')).toHaveLength(3);
  });

  it('at most three over all maps', async () => {
    const [other] = await db.insert(maps).values({ name: 'Other', createdBy: ids.owner, workspaceId, githubRepoOwner: 'o', githubRepoName: 'navy', askWikiQuestions: true, wikiQuestionsSentAt: new Date() }).returning();
    await db.insert(mapPermissions).values({ mapId: other.id, userId: ids.viewer, permission: 'view' });
    await db.insert(mapMemberProfiles).values({ mapId: other.id, userId: ids.viewer, knowsAbout: 'office' });
    expect(await runWikiQuestions()).toEqual({ maps: 2, errors: [] });
    expect(await forMe('viewer', other.id)).toEqual([]);
    await answer('viewer', 'Who has the key?', { action: 'answered', text: 'Me' });
    expect(await forMe('viewer', other.id)).toHaveLength(1);
  });

  it("\"I don't know\": an editor is told, and the person is not asked again", async () => {
    expect((await answer('viewer', 'Who has the key?', { action: 'dont_know' })).json()).toEqual({ state: 'returned' });
    expect((await answer('viewer', 'Which address is right?', { action: 'ask_else', text: 'Ask Rita' })).json()).toEqual({ state: 'returned' });
    expect(texts(await forMe('viewer'))).toEqual(['When does the lease end?']);
    expect((await list('editor')).items.find((q) => q.question === 'Which address is right?')).toMatchObject({ needsPerson: true, person: null, declines: [{ name: 'viewer', kind: 'ask_else', note: 'Ask Rita' }] });
    expect(await digest('editor')).toEqual(['2 questions on wiki pages came back: the person asked could not answer. Who knows?']);
    expect((await digest('viewer')).join()).not.toContain('came back');
    // Not by hand, not by the next collection.
    expect((await assign('Who has the key?', 'viewer', 'editor')).json().error.message).toContain('could not answer');
    await push({ 'docs/office.md': page('Which address is right?', 'Who has the key now?', 'When does the lease end?') });
    expect(texts(await forMe('viewer'))).toEqual(['When does the lease end?']);
    expect((await assign('Who has the key now?', 'editor', 'editor')).json().question).toMatchObject({ state: 'asked', person: { name: 'editor' }, needsPerson: false });
    expect(await digest('editor')).toEqual(expect.arrayContaining(['Can you help? Who has the key now?', 'A question on a wiki page came back: the person asked could not answer. Who knows?']));
  });

  it('who may do what', async () => {
    expect((await assign('Who has the key?', 'editor', 'viewer')).statusCode).toBe(403);
    expect((await assign('Who has the key?', 'stranger', 'editor')).statusCode).toBe(400);
    expect((await call('editor', 'PUT', `/wiki/questions/${await idOf('Who has the key?')}/person`, {})).statusCode).toBe(400);
    expect((await call('stranger', 'GET', '/wiki/questions')).statusCode).toBe(403);
    expect((await call('stranger', 'GET', '/wiki/questions/for-me')).statusCode).toBe(403);
    expect((await answer('fleet', 'Who has the key?', { action: 'answered', text: 'x' })).statusCode).toBe(403);
    expect((await answer('editor', 'Who has the key?', { action: 'dont_know' })).statusCode).toBe(400);
    expect((await answer('editor', 'Who has the key?', { action: 'later' })).statusCode).toBe(400);
    expect((await call('editor', 'POST', '/wiki/questions/nope/answer', { action: 'answered', text: 'x' })).statusCode).toBe(404);
    expect(await forMe('fleet')).toEqual([]);
    expect(await db.select().from(asks)).toEqual([]);
  });
});

describe('the page changes', () => {
  beforeEach(async () => {
    await knows('viewer', 'office');
    await switchOn();
    await send();
    await runDigestMails(new Date('2026-12-23T12:00:00Z'), { hour: 0, timeZone: 'UTC' });
    await answer('viewer', 'Who has the key?', { action: 'answered', text: 'Me' });
  });
  const stateOf = async () => Object.fromEntries((await list()).items.map((q: WikiQuestion) => [q.question, q.state]));

  it('moved and slightly reworded: the same question, not asked or told twice', async () => {
    const before = await idOf('Which address is right?');
    await push({ 'docs/office.md': '# Page\n\nIntro.\n\n## Open questions\n\n1. When does the lease end?\n2. Who has the **Key**\n3. Which address is right now?\n' });
    expect(await stateOf()).toEqual({ 'When does the lease end?': 'asked', 'Who has the Key': 'answered', 'Which address is right now?': 'asked' });
    expect(await idOf('Which address is right now?')).toBe(before);
    expect(await digest('viewer')).toEqual([]);
  });

  it('gone or done: closed; put back: the same question with its answer', async () => {
    await push({ 'docs/office.md': page('[x] Which address is right?', 'When does the lease end?') });
    expect(await stateOf()).toEqual({ 'When does the lease end?': 'asked' });
    expect(texts(await forMe('viewer'))).toEqual(['When does the lease end?']);
    await push({ 'docs/office.md': page('Which address is right?', 'Who has the key?') });
    expect(await stateOf()).toEqual({ 'Which address is right?': 'asked', 'Who has the key?': 'answered' });
    expect(await digest('viewer')).toEqual([]);
  });

  it('a page the forge does not hand out keeps its questions', async () => {
    unreadable = 'docs/office.md';
    await push({ 'docs/office.md': page('Another one?') });
    expect(Object.keys(await stateOf())).toHaveLength(3);
  });

  it('renamed: its questions go along; deleted: they are closed', async () => {
    const text = files['docs/office.md'];
    delete files['docs/office.md'];
    await push({ 'docs/building.md': text });
    expect(await stateOf()).toEqual({ 'Which address is right?': 'asked', 'Who has the key?': 'answered', 'When does the lease end?': 'asked' });
    delete files['docs/building.md'];
    await push({ 'docs/other.md': '# Other' });
    expect(await stateOf()).toEqual({});
  });

  it('another repo: an admin looks at its questions first', async () => {
    await updateMap(mapId, { githubRepoName: 'army' }, ids.owner);
    expect((await list()).sentAt).toBeNull();
    expect(await forMe('viewer')).toEqual([]);
  });
});

describe('a page hidden from readers', () => {
  const hide = (paths: string[]) => db.update(maps).set({ readerVisibility: { hidden: paths, shown: [], hideFlagged: false } }).where(eq(maps.id, mapId));

  it('a view-only person is never suggested, chosen or shown its questions', async () => {
    await hide(['docs/office.md']);
    await knows('viewer', 'office');
    await switchOn();
    await send();
    expect((await list()).items.map((q) => [q.person, q.hiddenFromReaders])).toEqual([[null, true], [null, true], [null, true]]);
    expect((await assign('Who has the key?', 'viewer')).json().error.message).toContain("can't open this page");
    expect((await list('viewer')).items).toEqual([]);
    expect((await call('viewer', 'GET', '/wiki/questions')).body).not.toContain('key');
  });

  it('hidden after they were asked: gone at once everywhere, and somebody else is asked from the next run on', async () => {
    await knows('viewer', 'office');
    await switchOn();
    await send();
    expect(await digest('viewer')).toHaveLength(3);
    await hide(['docs/office.md']);
    expect(await forMe('viewer')).toEqual([]);
    expect(await digest('viewer')).toEqual([]);
    expect((await answer('viewer', 'Who has the key?', { action: 'answered', text: 'Me' })).statusCode).toBe(404);
    await runWikiQuestions();
    expect((await list()).items.every((q) => q.person === null)).toBe(true);
  });

  it('while the repo can not be read, a view-only person gets nothing', async () => {
    await knows('viewer', 'office');
    await switchOn();
    await send();
    _resetRepoDocsCacheForTests();
    state.ctx = null;
    expect(await forMe('viewer')).toEqual([]);
    expect(await digest('viewer')).toEqual([]);
  });
});
