/**
 * Saving a wiki page, from the request to what the next reader gets: the
 * real routes behind the real auth middleware, PGlite, and the real GitHub
 * and Gitea clients against a small in-memory forge (`fakeForge`).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
const state = vi.hoisted(() => ({ ctx: null as unknown, broadcast: vi.fn() }));
vi.mock('../../ws.js', () => ({ broadcast: state.broadcast }));
vi.mock('../../lib/githubContext.js', () => ({
  getForgeContextForMap: async () => state.ctx,
  getGitHubContextForMap: async () => state.ctx,
  getMapForgeKind: async () => null,
}));

import { eq } from 'drizzle-orm';
import { createForgeClient } from '@mindblown/integrations';
import type { WaitingDocChange, WikiTopic } from '@mindblown/core';
// First: the PGlite mock must be ready before a module that uses it loads, or the import never ends.
import { db } from '../../db/connection.js';
import { signLongLivedToken, signToken } from '../../auth.js';
import { countByReaderSince, listDocChanges, mergedSince } from '../../db/docChanges.js';
import { docChanges, mapPermissions, maps, users, workspaces } from '../../db/schema.js';
import { createApiKey } from '../../lib/apiKeys.js';
import { registerAuthMiddleware } from '../../middleware/auth.js';
import { _resetRepoDocsCacheForTests } from '../../services/repoDocs.js';
import { retryDocChangeMerges } from '../../services/askDocs.js';
import { forgetPrStates, settleLandedEdits } from '../../services/docPrInbox.js';
import { createChatBackend } from '../../ai/backend.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { docPrRoutes } from '../docPrs.js';
import { mapRoutes } from '../maps.js';
import { repoDocsRoutes } from '../repoDocs.js';
import { wikiTopicRoutes } from '../wikiTopics.js';

type Files = Record<string, string>;
const START: Files = { 'README.md': '# Navy', 'CLAUDE.md': 'Be nice.', 'docs/guide.md': '# Guide\n\nOld text.', 'docs/CLAUDE.md': 'Docs rules.' };
const shaOf = (s: string) => `b${[...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(16)}`;

/** One repo, `o/navy`, behind the REST paths both forges use for it. `refuse`: what a merge answers instead of merging. */
function fakeForge(kind: 'github' | 'gitea') {
  const branches = new Map<string, Files>([['main', { ...START }]]);
  /** Commit sha → branch and files. */
  const commits = new Map<string, { branch: string; files: Files }>();
  const prs: Array<{ number: number; head: string; title: string; state: 'open' | 'closed'; merged: boolean }> = [];
  const merges: Array<{ number: number; headSha: string }> = [];
  const self = {
    refuse: [] as Array<{ status: number; message: string } | undefined>,
    /** The merge is done, but its answer is this instead. */
    garble: null as { status: number; text: string } | null,
    branches,
    prs,
    merges,
    main: () => branches.get('main')!,
    mergeByHand(number: number) {
      const pr = prs[number - 1];
      branches.set('main', { ...branches.get(pr.head)! });
      pr.merged = true;
      pr.state = 'closed';
    },
  };
  const headOf = (branch: string) => [...commits].filter(([, c]) => c.branch === branch).at(-1)?.[0];

  const answer = (method: string, path: string, body: Record<string, any>): [number, unknown] => {
    if (path === '') return [200, { default_branch: 'main', allow_squash_merge: true, default_merge_style: 'squash' }];
    let m: RegExpExecArray | null;
    if ((m = /^\/git\/trees\/(.+)$/.exec(path))) {
      const ref = decodeURIComponent(m[1]);
      const files = branches.get(ref) ?? commits.get(ref)?.files;
      if (!files) return [404, { message: 'Not Found' }];
      return [200, { sha: shaOf(JSON.stringify(files)), truncated: false, tree: Object.entries(files).map(([p, t]) => ({ path: p, type: 'blob', sha: shaOf(t), size: t.length })) }];
    }
    if ((m = /^\/git\/blobs\/(.+)$/.exec(path))) {
      const text = [...branches.values(), ...[...commits.values()].map((c) => c.files)].flatMap((f) => Object.values(f)).find((t) => shaOf(t) === m![1]);
      return text === undefined ? [404, { message: 'Not Found' }] : [200, { encoding: 'base64', content: Buffer.from(text).toString('base64') }];
    }
    if (path === '/git/ref/heads/main') return [200, { object: { sha: 'main-sha' } }];
    if (path === '/git/refs' && method === 'POST') {
      branches.set(body.ref.replace('refs/heads/', ''), { ...self.main() });
      return [201, {}];
    }
    if (path === '/branches' && method === 'POST') {
      branches.set(body.new_branch_name, { ...branches.get(body.old_branch_name)! });
      return [201, {}];
    }
    if ((m = /^\/contents\/(.+)$/.exec(path))) {
      const files = branches.get(body.branch)!;
      const name = decodeURIComponent(m[1]);
      files[name] = Buffer.from(body.content, 'base64').toString();
      const commit = `c0ffee${commits.size + 1}`;
      commits.set(commit, { branch: body.branch, files: { ...files } });
      return [200, { content: { sha: shaOf(files[name]) }, commit: { sha: commit } }];
    }
    if (path === '/pulls' && method === 'POST') {
      prs.push({ number: prs.length + 1, head: body.head, title: body.title, state: 'open', merged: false });
      return [201, { number: prs.length, html_url: `https://web.example/o/navy/pulls/${prs.length}` }];
    }
    if ((m = /^\/pulls\/(\d+)(\/merge)?$/.exec(path))) {
      const pr = prs[Number(m[1]) - 1];
      if (!m[2] && method === 'PATCH') pr.state = body.state;
      if (!m[2]) return [200, { number: pr.number, state: pr.state, merged: pr.merged, merged_at: pr.merged ? '2026-12-23T10:00:00Z' : null, merge_commit_sha: pr.merged ? `merge-${pr.number}` : null, head: { ref: pr.head, sha: headOf(pr.head) } }];
      expect(method).toBe(kind === 'github' ? 'PUT' : 'POST');
      const headSha = body.sha ?? body.head_commit_id;
      merges.push({ number: pr.number, headSha });
      const no = self.refuse.length > 1 ? self.refuse.shift() : self.refuse[0];
      if (no) return [no.status, { message: no.message }];
      if (headOf(pr.head) !== headSha) return [409, { message: 'Head branch was modified.' }];
      self.mergeByHand(pr.number);
      // Gitea answers a merge with 200 and no body at all.
      return [200, kind === 'gitea' ? undefined : { merged: true, sha: `merge-${pr.number}` }];
    }
    throw new Error(`the fake forge has no ${method} ${path}`);
  };
  const fetchImpl = async (url: string, init: { method?: string; body?: unknown } = {}) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^(\/api\/v[13])?\/repos\/o\/navy/, '');
    const [status, data] = answer(init.method ?? 'GET', path, init.body ? JSON.parse(String(init.body)) : {});
    if (self.garble && path.endsWith('/merge')) return new Response(self.garble.text, { status: self.garble.status });
    return new Response(data === undefined ? '' : JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  };
  const client = createForgeClient({ kind, token: 't', apiBaseUrl: kind === 'github' ? 'https://api.example' : 'https://git.example/api/v1', webBaseUrl: 'https://web.example' } as never, fetchImpl as never);
  return Object.assign(self, { ctx: { forge: client, owner: 'o', repo: 'navy', token: 't' } });
}

let app: FastifyInstance;
let mapId: string;
let forge: ReturnType<typeof fakeForge>;
const ids = { owner: '', editor: '', viewer: '', fleet: '' };
/** A person's browser session. */
const session = (user: keyof typeof ids) => signToken({ userId: ids[user], email: `${user}@test.invalid` });

const call = (token: string, method: 'GET' | 'POST' | 'PUT', path: string, payload?: object) =>
  app.inject({ method, url: `/api/maps/${mapId}${path}`, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
const save = (token: string, input: object) => call(token, 'POST', '/docs/propose', input);
const edit = (text: string, path = 'docs/guide.md') => ({ path, text, baseSha: shaOf(forge.main()[path]) });
const newPage = (over: object = {}) => ({ path: 'docs/servers.md', text: '# Our servers\n\nweb-1', baseSha: null, ...over });
/** A reload: what the server answers now, whatever this process still had in memory about the PRs. */
const waiting = async (user: keyof typeof ids): Promise<WaitingDocChange[]> => {
  forgetPrStates();
  return (await call(session(user), 'GET', '/docs/waiting-changes')).json().items;
};
const paths = async (user: keyof typeof ids) => ((await call(session(user), 'GET', '/docs')).json().docs as Array<{ path: string }>).map((d) => d.path);
const textOf = async (user: keyof typeof ids, path: string) => (await call(session(user), 'GET', `/docs/file?path=${encodeURIComponent(path)}`)).json().text;
const needApproval = () => db.update(maps).set({ wikiEditsNeedApproval: true }).where(eq(maps.id, mapId));

describe.each(['github', 'gitea'] as const)('saving a wiki page on %s', (kind) => {
  beforeEach(async () => {
    await truncateAll(db);
    _resetRepoDocsCacheForTests();
    forgetPrStates();
    state.broadcast.mockReset();
    forge = fakeForge(kind);
    state.ctx = forge.ctx;
    const mk = async (name: string, k = 'person') => (await db.insert(users).values({ email: `${name}@test.invalid`, name, kind: k }).returning())[0].id;
    Object.assign(ids, { owner: await mk('owner'), editor: await mk('editor'), viewer: await mk('viewer'), fleet: await mk('fleet', 'fleet') });
    const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: ids.owner }).returning();
    mapId = (await db.insert(maps).values({ name: 'Navy', createdBy: ids.owner, workspaceId: w.id, githubRepoOwner: 'o', githubRepoName: 'navy' }).returning())[0].id;
    await db.insert(mapPermissions).values([
      { mapId, userId: ids.editor, permission: 'edit' },
      { mapId, userId: ids.viewer, permission: 'view' },
      { mapId, userId: ids.fleet, permission: 'admin' },
    ]);
    app = Fastify({ logger: false });
    await registerAuthMiddleware(app);
    for (const routes of [repoDocsRoutes, wikiTopicRoutes, docPrRoutes, mapRoutes]) await app.register(routes);
  });

  it('an edit is live at once: merged from its own PR, pinned to its commit, and nothing waits', async () => {
    expect(await textOf('viewer', 'docs/guide.md')).toBe('# Guide\n\nOld text.');
    const res = await save(session('editor'), edit('# Guide\n\nNew text.'));
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ live: true, pullRequest: { number: 1 } });
    expect(forge.merges).toEqual([{ number: 1, headSha: res.json().commitSha }]);
    expect(await textOf('viewer', 'docs/guide.md')).toBe('# Guide\n\nNew text.');
    expect(await waiting('editor')).toEqual([]);
    expect(state.broadcast).toHaveBeenCalledWith(mapId, { type: 'docs:updated' });
  });

  it('a new page is listed at once and keeps its topic', async () => {
    const [topic] = (await call(session('editor'), 'POST', '/wiki/topics', { names: ['Operations'] })).json().topics as WikiTopic[];
    expect((await save(session('editor'), newPage({ topicId: topic.id }))).json().live).toBe(true);
    expect(await textOf('viewer', 'docs/servers.md')).toBe('# Our servers\n\nweb-1');
    const { docs } = (await call(session('viewer'), 'GET', '/docs')).json();
    expect(docs).toContainEqual(expect.objectContaining({ path: 'docs/servers.md', topicId: topic.id }));
  });

  it('a page full of private addresses goes live for editors and stays hidden from readers', async () => {
    const text = '# Our servers\n\n- web-1: 10.0.3.12\n- db-1: 192.168.1.20\n- db.navy.internal\n';
    expect((await save(session('editor'), newPage({ text }))).json().live).toBe(true);
    expect(await textOf('editor', 'docs/servers.md')).toBe(text);
    expect(await paths('viewer')).not.toContain('docs/servers.md');
  });

  it('checks still running: not live, with the reason after a reload and the waiting text; the retry brings it live', async () => {
    forge.refuse = [{ status: 405, message: 'Required status check "test" is expected.' }];
    const res = await save(session('editor'), newPage());
    const reason = 'the repository does not allow the merge yet (Required status check "test" is expected.); MindBlown keeps trying';
    expect(res.json()).toMatchObject({ live: false, reason });
    expect(await paths('editor')).not.toContain('docs/servers.md');

    // The author and other editors see it; a reader learns nothing of it.
    for (const user of ['editor', 'owner'] as const) {
      expect(await waiting(user)).toEqual([
        { id: expect.any(String), path: 'docs/servers.md', source: 'edit', quote: null, pr: res.json().pullRequest, edit: { title: 'Our servers', created: true, reason, by: 'editor' } },
      ]);
    }
    expect(await waiting('viewer')).toEqual([]);
    const [{ id }] = await waiting('editor');
    expect((await call(session('owner'), 'GET', `/docs/waiting-changes/${id}`)).json()).toEqual({ id, path: 'docs/servers.md', text: '# Our servers\n\nweb-1' });
    expect((await call(session('viewer'), 'GET', `/docs/waiting-changes/${id}`)).statusCode).toBe(403);

    expect(await retryDocChangeMerges()).toEqual({ merged: 0, waiting: 0 });
    forge.refuse = [];
    expect(await retryDocChangeMerges()).toEqual({ merged: 1, waiting: 0 });
    expect(await paths('editor')).toContain('docs/servers.md');
    expect(await waiting('editor')).toEqual([]);
    expect((await call(session('owner'), 'GET', `/docs/waiting-changes/${id}`)).statusCode).toBe(404);
  });

  it('after an hour of trying a person has to merge it, on the Approvals page', async () => {
    forge.refuse = [{ status: 405, message: 'Not enough approvals' }];
    await save(session('editor'), edit('# Guide\n\nNew text.'));
    const list = async (user: keyof typeof ids) => (await app.inject({ method: 'GET', url: '/api/doc-prs', headers: { authorization: `Bearer ${session(user)}` } })).json().items;
    expect(await list('owner')).toEqual([]);
    expect(await retryDocChangeMerges(new Date(Date.now() + 2 * 3_600_000))).toEqual({ merged: 0, waiting: 1 });
    expect((await waiting('editor'))[0].edit!.reason).toBe('an hour of trying was not enough, so a person has to merge it: the repository does not allow the merge yet (Not enough approvals)');
    expect(await list('owner')).toHaveLength(1);
    expect(await list('viewer')).toEqual([]);
  });

  it('a new PR the forge is still checking is merged a moment later, in the same save', async () => {
    forge.refuse = [{ status: 405, message: 'Please try again later' }, undefined];
    expect((await save(session('editor'), edit('# Guide\n\nNew text.'))).json().live).toBe(true);
    expect(forge.merges).toHaveLength(2);
  });

  it('no permission to merge: not live, said plainly, and not tried again', async () => {
    forge.refuse = [{ status: 403, message: 'Resource not accessible' }];
    expect((await save(session('editor'), edit('# Guide\n\nNew text.'))).json()).toMatchObject({ live: false, reason: 'MindBlown may not merge in this repository, so a person has to (Resource not accessible)' });
    await retryDocChangeMerges();
    expect(forge.merges).toHaveLength(1);
    expect(await waiting('editor')).toHaveLength(1);
  });

  it('a 409 from the forge: not live, with its reason', async () => {
    forge.refuse = [{ status: 409, message: 'Merge conflict' }];
    expect((await save(session('editor'), edit('# Guide\n\nNew text.'))).json()).toMatchObject({ live: false, reason: 'it clashes with another change, so a person has to merge it (Merge conflict)' });
    expect(await waiting('editor')).toHaveLength(1);
  });

  it('the merge is done but its answer is lost: the PR is read, and the page is live', async () => {
    forge.garble = { status: 502, text: '<html>Bad gateway</html>' };
    expect((await save(session('editor'), edit('# Guide\n\nNew text.'))).json().live).toBe(true);
    expect(await textOf('viewer', 'docs/guide.md')).toBe('# Guide\n\nNew text.');
    expect(await waiting('editor')).toEqual([]);
  });

  it('the merge fails with a server error and the PR is still open: not live', async () => {
    forge.refuse = [{ status: 500, message: 'boom' }];
    expect((await save(session('editor'), edit('# Guide\n\nNew text.'))).json()).toMatchObject({ live: false, reason: 'the merge failed, so a person has to do it (boom)' });
  });

  it('merged on the forge while nobody looks: the timer settles the waiting row, an open one stays', async () => {
    await needApproval();
    await save(session('editor'), newPage());
    await save(session('editor'), edit('# Guide\n\nNew text.'));
    expect(await settleLandedEdits()).toBe(0);
    forge.mergeByHand(1);
    forgetPrStates();
    expect(await settleLandedEdits()).toBe(1);
    const rows = await db.select().from(docChanges);
    expect(rows.map((r) => [r.prNumber, r.status, r.mergeCommit]).sort()).toEqual([[1, 'merged', 'merge-1'], [2, 'waiting', null]]);
    expect(await paths('viewer')).toContain('docs/servers.md');
  });

  it('a waiting change merged or closed on the forge by hand stops waiting', async () => {
    await needApproval();
    await save(session('editor'), newPage());
    await save(session('editor'), edit('# Guide\n\nNew text.'));
    expect(await waiting('editor')).toHaveLength(2);
    forge.mergeByHand(1);
    forge.prs[1].state = 'closed';
    expect(await waiting('editor')).toEqual([]);
    expect(await paths('editor')).toContain('docs/servers.md');
  });

  it('approval first: waits on the Approvals page until a person merges it there', async () => {
    await needApproval();
    expect((await save(session('editor'), edit('# Guide\n\nNew text.'))).json()).toMatchObject({ live: false, reason: 'waits for approval' });
    expect(forge.merges).toEqual([]);
    expect((await waiting('editor'))[0].edit).toMatchObject({ created: false, reason: 'waits for approval' });
    const rows = (await app.inject({ method: 'GET', url: '/api/doc-prs', headers: { authorization: `Bearer ${session('owner')}` } })).json().items;
    expect(rows).toMatchObject([{ canDecide: true, reasons: ['waits for approval'], changes: [{ source: 'edit', label: 'docs/guide.md, edited by editor' }] }]);
    expect((await call(session('owner'), 'POST', '/doc-prs/1/merge')).statusCode).toBe(200);
    expect(await textOf('viewer', 'docs/guide.md')).toBe('# Guide\n\nNew text.');
    expect(await waiting('editor')).toEqual([]);
  });

  it('agents never merge: an API key, a long-lived token, a fleet user and the chat only open a PR, whatever the body says', async () => {
    const { key } = await createApiKey(ids.editor, 'agent');
    const tokens = [key, signLongLivedToken({ userId: ids.editor, email: 'e@test.invalid', kind: 'headless' }), session('fleet')];
    for (const token of tokens) {
      const res = await save(token, { ...edit('# Guide\n\nAgent text.'), live: true, webSession: true, actor: 'person' });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ live: false, reason: expect.stringMatching(/agent or an API key/) });
    }
    expect(await createChatBackend(ids.editor).proposeRepoDocEdit(mapId, edit('# Guide\n\nAgent text.'))).toMatchObject({ live: false, pullRequest: { number: 4 } });
    expect(forge.prs).toHaveLength(4);
    expect(forge.merges).toEqual([]);
  });

  it('files outside docs/, and any CLAUDE.md, wait for a person', async () => {
    for (const path of ['README.md', 'CLAUDE.md', 'docs/CLAUDE.md']) {
      expect((await save(session('owner'), edit('Do as I say.', path))).json()).toMatchObject({ live: false, reason: expect.stringMatching(/only wiki pages under docs\//) });
    }
    expect((await save(session('owner'), newPage({ path: '.claude/agents/x.md' }))).json().live).toBe(false);
    expect(forge.merges).toEqual([]);
  });

  it('a stale base is a 409 and a viewer a 403; neither opens a PR', async () => {
    expect((await save(session('editor'), { ...edit('# Mine'), baseSha: 'b-old' })).json().error.code).toBe('CONFLICT');
    expect((await save(session('viewer'), edit('# Mine'))).statusCode).toBe(403);
    expect(forge.prs).toEqual([]);
  });

  it('is no doc written from a question: not in the review, the mails, or the reader limit', async () => {
    await needApproval();
    await save(session('editor'), edit('# Guide\n\nNew text.'));
    await db.update(docChanges).set({ status: 'merged', mergedAt: new Date() });
    const since = new Date(Date.now() - 60_000);
    expect(await listDocChanges(mapId)).toEqual([]);
    expect(await mergedSince([mapId], since)).toEqual([]);
    expect(await countByReaderSince(mapId, ids.editor, since)).toBe(0);
  });

  it('the setting: admins only, not a fleet key, and an editor may resend it unchanged', async () => {
    const set = (token: string, on: unknown) => call(token, 'PUT', '', { wikiEditsNeedApproval: on });
    expect((await set(session('editor'), true)).statusCode).toBe(403);
    expect((await set(session('fleet'), true)).statusCode).toBe(403);
    expect((await set(session('owner'), 'yes')).statusCode).toBe(400);
    expect((await set(session('editor'), false)).statusCode).toBe(200);
    expect((await set(session('owner'), true)).json().wikiEditsNeedApproval).toBe(true);
    expect((await call(session('viewer'), 'GET', '')).json().map.wikiEditsNeedApproval).toBe(true);
    expect((await save(session('owner'), edit('# Guide\n\nNew.'))).json().reason).toBe('waits for approval');
  });
});
