/**
 * The Wiki setup card, end to end: the real wiki-setup routes over PGlite.
 * The repo is a Gitea one (Sonarpipe-like: dan/sonarpipe, aiPolicy local)
 * read through a real GiteaForge on a fake transport — the docs read, the
 * gap check and the hidden-path scan go through ForgeClient, not GitHub
 * code. Only the forge binding lookup and the AI provider are stubbed.
 *
 *   - status per step for a repo-less map, a map without a fleet, a map
 *     whose setup checklist is closed, and a Gitea map with a fleet;
 *   - the scan finds `deploy/ship.sh` cited in a doc and in a tour
 *     chapter's "Where this lives"; "File a fix" files one ticket;
 *   - the scan is reused until a file, the visibility setting or the tour
 *     changes, and then runs again on the next call;
 *   - admin only: view and edit users get 403.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
const forgeState = vi.hoisted(() => ({ ctx: null as unknown, kind: null as 'github' | 'gitea' | null }));
vi.mock('../../lib/githubContext.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/githubContext.js')>()),
  getForgeContextForMap: async () => forgeState.ctx,
  getGitHubContextForMap: async () => forgeState.ctx,
  getMapForgeKind: async () => forgeState.kind,
  getForgeBindingForMap: async () => (forgeState.ctx ? { repo: { forge: forgeState.kind }, bindingKey: 'test-binding' } : null),
}));
vi.mock('@mindblown/integrations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@mindblown/integrations')>()),
  getRepoDefaultBranch: async () => 'main',
}));
vi.mock('../../ai/policy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../ai/policy.js')>()),
  resolveProviderForPolicy: async (policy: string) => {
    if (policy === 'none') throw new Error('AI is off');
    return { name: policy === 'local' ? 'ollama' : 'anthropic', model: policy === 'local' ? 'qwen3-coder' : 'claude' };
  },
}));

import { eq } from 'drizzle-orm';
import { createForgeClient, type ForgeClient, type ForgeFetch } from '@mindblown/integrations';
import { SHOWCASE_DRAFT_TAG, WIKI_READER_FIX_TAG, type WikiSetupStatus, type WikiSetupStep } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { fleets, mapPermissions, maps, nodes, showcaseDives, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import * as showcaseDb from '../../db/showcase.js';
import { wikiSetupRoutes } from '../wikiSetup.js';
import { _resetRepoDocsCacheForTests, forgetRepoTree } from '../../services/repoDocs.js';
import { saveReaderVisibility } from '../../services/readerVisibility.js';
import { scanReaderCitations } from '../../services/wikiSetup.js';

const FILES: Record<string, string> = {
  'README.md': '# Sonarpipe\n\nA sonar signal pipeline.\n\n## Usage\n\nRun `sonarpipe ingest`.',
  'docs/operations.md': '# Operations\n\nReleases go out with [`deploy/ship.sh`](../deploy/ship.sh), which copies the build to the box.',
  'docs/guide.md': '# Guide\n\nHow to use the pipeline: see `src/pipeline.ts`.',
  'deploy/ship.sh': '#!/bin/sh\nrsync -a dist/ box:/srv/sonarpipe\n',
  'deploy/README.md': '# Deploy\n\nHosting details.',
  '.env': 'SONAR_TOKEN=abc\n',
  'src/pipeline.ts': 'export function pipeline() {}\n',
};

const sha = (s: string) => `${[...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(16).padStart(8, '0')}`;

/** A Gitea instance's API for one repo: the recursive tree and the blobs, as Gitea answers them. */
function giteaTransport(owner: string, repo: string, files: Record<string, string>): { fetch: ForgeFetch; calls: string[] } {
  const calls: string[] = [];
  const json = (status: number, body: unknown) => ({ status, ok: status < 300, headers: null, json: async () => body, text: async () => JSON.stringify(body) });
  const fetch: ForgeFetch = async (url) => {
    calls.push(url);
    const u = new URL(url);
    const base = `/api/v1/repos/${owner}/${repo}`;
    if (u.pathname === `${base}/git/trees/main`) {
      return json(200, { sha: 'tree-main', truncated: false, tree: Object.entries(files).map(([path, text]) => ({ path, type: 'blob', sha: sha(text), size: text.length })) });
    }
    const blob = u.pathname.startsWith(`${base}/git/blobs/`) ? u.pathname.slice(`${base}/git/blobs/`.length) : null;
    const text = blob ? Object.values(files).find((t) => sha(t) === blob) : undefined;
    if (text !== undefined) return json(200, { content: Buffer.from(text).toString('base64'), encoding: 'base64' });
    return json(404, { message: 'not found' });
  };
  return { fetch, calls };
}

const ids = { owner: '', editor: '', viewer: '', workspace: '', fleet: '' };

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    req.userId = (req.headers['x-user'] as string) || undefined;
  });
  await app.register(wikiSetupRoutes);
  return app;
}

async function makeMap(fields: Partial<typeof maps.$inferInsert> = {}): Promise<string> {
  const [m] = await db.insert(maps).values({ name: 'Sonarpipe', createdBy: ids.owner, workspaceId: ids.workspace, ...fields }).returning();
  const [root] = await db.insert(nodes).values({ mapId: m.id, text: 'Sonarpipe', createdBy: ids.owner }).returning();
  await db.update(maps).set({ rootNodeId: root.id }).where(eq(maps.id, m.id));
  await db.insert(mapPermissions).values([
    { mapId: m.id, userId: ids.editor, permission: 'edit' },
    { mapId: m.id, userId: ids.viewer, permission: 'view' },
  ]);
  return m.id;
}

let transport: ReturnType<typeof giteaTransport>;

function connectGitea(files: Record<string, string> = FILES) {
  transport = giteaTransport('dan', 'sonarpipe', files);
  const forge = createForgeClient({ kind: 'gitea', apiBaseUrl: 'https://excelsior.example', token: 't' }, transport.fetch);
  forgeState.ctx = { forge, owner: 'dan', repo: 'sonarpipe' };
  forgeState.kind = 'gitea';
}

beforeEach(async () => {
  await truncateAll(db);
  _resetRepoDocsCacheForTests();
  forgeState.ctx = null;
  forgeState.kind = null;
  const [o] = await db.insert(users).values({ email: 'o@test.invalid', name: 'Owner' }).returning();
  const [e] = await db.insert(users).values({ email: 'e@test.invalid', name: 'Edda' }).returning();
  const [v] = await db.insert(users).values({ email: 'v@test.invalid', name: 'Vic' }).returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: o.id }).returning();
  const [f] = await db.insert(fleets).values({ name: 'big-blower', ownerId: o.id }).returning();
  Object.assign(ids, { owner: o.id, editor: e.id, viewer: v.id, workspace: w.id, fleet: f.id });
});

async function status(app: FastifyInstance, mapId: string): Promise<WikiSetupStatus> {
  const res = await app.inject({ method: 'GET', url: `/api/maps/${mapId}/wiki-setup`, headers: { 'x-user': ids.owner } });
  expect(res.statusCode).toBe(200);
  return res.json();
}
const step = (s: WikiSetupStatus, id: WikiSetupStep['id']) => s.steps.find((x) => x.id === id)!;

describe('GET /api/maps/:id/wiki-setup', () => {
  it('a repo-less map: connect a repo first — the repo steps are not possible, with why', async () => {
    const mapId = await makeMap({ fleetId: ids.fleet });
    const s = await status(await buildApp(), mapId);
    expect(step(s, 'repo')).toMatchObject({ state: 'open', action: 'connect-repo' });
    expect(step(s, 'repo').detail).toMatch(/without a repo there is no wiki/);
    for (const id of ['docs', 'tourDraft', 'docCheck', 'readers'] as const) {
      expect(step(s, id)).toMatchObject({ state: 'unavailable', reason: 'no repository', action: null });
    }
    expect(step(s, 'tourPublished')).toMatchObject({ state: 'unavailable', reason: 'no tour yet — draft it first' });
    expect(s.ready).toBe(false);
    expect(s.next).toBe('repo');
  });

  it('a Gitea map without a fleet: docs and tour are "not possible: no fleet"; the gap check still reads the docs through Gitea', async () => {
    connectGitea();
    const mapId = await makeMap({ githubRepoOwner: 'dan', githubRepoName: 'sonarpipe', aiPolicy: 'local' });
    const s = await status(await buildApp(), mapId);
    expect(step(s, 'repo')).toMatchObject({ state: 'done', detail: 'dan/sonarpipe on Gitea.' });
    expect(step(s, 'docs').state).toBe('unavailable');
    expect(step(s, 'docs').reason).toMatch(/no fleet/);
    expect(step(s, 'tourDraft').reason).toMatch(/no fleet/);
    expect(s.gap?.toWrite.length).toBeGreaterThan(0);
    expect(transport.calls.some((u) => u.includes('/api/v1/repos/dan/sonarpipe/git/trees/main'))).toBe(true);
    // Hits are listed, but without a fleet there is no "File a fix" — by hand.
    expect(step(s, 'readers')).toMatchObject({ state: 'open', action: null });
    expect(step(s, 'readers').detail).toMatch(/by hand/);
  });

  it('a Gitea map with a fleet and aiPolicy local: every step read, the local model named as slower', async () => {
    connectGitea();
    const mapId = await makeMap({ githubRepoOwner: 'dan', githubRepoName: 'sonarpipe', fleetId: ids.fleet, aiPolicy: 'local', docDriftSweep: false, weeklyDigest: false });
    const s = await status(await buildApp(), mapId);
    expect(step(s, 'ai')).toMatchObject({ state: 'done' });
    expect(step(s, 'ai').detail).toMatch(/local model qwen3-coder — slower answers/);
    expect(s.aiModel).toBe('qwen3-coder');
    expect(step(s, 'docs')).toMatchObject({ state: 'open', action: 'fill-docs' });
    expect(step(s, 'tourDraft')).toMatchObject({ state: 'open', action: 'draft-tour' });
    expect(step(s, 'docCheck')).toMatchObject({ state: 'open', action: 'doc-check' });
    expect(step(s, 'weeklyMail')).toMatchObject({ state: 'open', action: 'weekly-mail' });
    expect(step(s, 'readers')).toMatchObject({ state: 'open', action: 'file-fix' });
  });

  it('draft ticket done, nothing imported: "Tour drafted" stays open with "Import now"; an imported draft closes it', async () => {
    connectGitea();
    const mapId = await makeMap({ githubRepoOwner: 'dan', githubRepoName: 'sonarpipe', fleetId: ids.fleet });
    const [ticket] = await db
      .insert(nodes)
      .values({ mapId, text: 'Showcase draft: write a short guided introduction', createdBy: ids.owner, tags: [SHOWCASE_DRAFT_TAG], status: 'done', percentComplete: 100 })
      .returning();
    const app = await buildApp();
    const s = await status(app, mapId);
    expect(step(s, 'tourDraft')).toMatchObject({ state: 'open', action: 'import-tour', underWay: null });
    expect(step(s, 'tourDraft').detail).toContain('PR merged but the draft was not imported');
    expect(step(s, 'tourDraft').detail).toContain(ticket.text);

    await showcaseDb.upsertShowcase(mapId, { status: 'draft' });
    expect(step(await status(app, mapId), 'tourDraft')).toMatchObject({ state: 'done', action: null });
  });

  it('a map whose setup checklist is closed still gets the card', async () => {
    connectGitea();
    const mapId = await makeMap({ githubRepoOwner: 'dan', githubRepoName: 'sonarpipe', fleetId: ids.fleet, setupCompletedAt: new Date('2026-01-01') });
    const s = await status(await buildApp(), mapId);
    expect(s.steps).toHaveLength(9);
    expect(s.ready).toBe(false);
    expect(step(s, 'repo').state).toBe('done');
  });

  it('the AI step: none → open with the AI policy button; the docs check is then not possible', async () => {
    connectGitea();
    const mapId = await makeMap({ githubRepoOwner: 'dan', githubRepoName: 'sonarpipe', fleetId: ids.fleet, aiPolicy: 'none' });
    const s = await status(await buildApp(), mapId);
    expect(step(s, 'ai')).toMatchObject({ state: 'open', action: 'ai-policy' });
    expect(step(s, 'docCheck')).toMatchObject({ state: 'unavailable', reason: 'AI is off for this map' });
  });
});

describe('what readers see: the hidden-path scan', () => {
  it('finds deploy/ship.sh cited in a doc and in a tour chapter\'s "Where this lives", and sums up what is hidden by reason', async () => {
    connectGitea();
    const mapId = await makeMap({ githubRepoOwner: 'dan', githubRepoName: 'sonarpipe', fleetId: ids.fleet });
    const sc = await showcaseDb.upsertShowcase(mapId, { status: 'draft' });
    const leaky = await showcaseDb.insertChapter(sc.id, {
      title: 'How it ships',
      body: 'A release is one script away.',
      position: 0,
      sources: [{ path: 'deploy/ship.sh', section: null, test: null }],
    });
    await showcaseDb.insertChapter(sc.id, { title: 'The pipeline', body: 'It starts in `src/pipeline.ts`.', position: 1, sources: [{ path: 'src/pipeline.ts' }] });

    const s = await status(await buildApp(), mapId);
    const r = s.readers!;
    expect(r.hits).toEqual([
      { kind: 'doc', id: 'docs/operations.md', title: 'docs/operations.md', paths: ['deploy/ship.sh'] },
      { kind: 'chapter', id: leaky.id, title: 'How it ships', paths: ['deploy/ship.sh'] },
    ]);
    // deploy/ship.sh, deploy/README.md and .env.
    expect(r.hiddenFiles).toBe(3);
    expect(r.byReason).toEqual([
      { reason: 'deploy/', count: 2 },
      { reason: expect.stringMatching(/^matches .*\.env/), count: 1 },
    ]);
    expect(r.scanned).toEqual({ docs: 3, chapters: 2, dives: 0 });
    expect(step(s, 'readers')).toMatchObject({ state: 'open', action: 'file-fix' });
    expect(step(s, 'tourDraft')).toMatchObject({ state: 'done', detail: 'Draft waiting for you.' });
    expect(step(s, 'tourPublished')).toMatchObject({ state: 'open', action: 'open-tour' });
  });

  it('a map that shows deploy/ to readers has nothing to fix', async () => {
    connectGitea();
    const mapId = await makeMap({ githubRepoOwner: 'dan', githubRepoName: 'sonarpipe', fleetId: ids.fleet, readerVisibility: { hidden: ['**/.env'], shown: [], hideFlagged: true } });
    const s = await status(await buildApp(), mapId);
    expect(s.readers!.hits).toEqual([]);
    expect(step(s, 'readers').state).toBe('done');
  });
});

describe('the scan is reused while its inputs are the same', () => {
  const repo = { githubRepoOwner: 'dan', githubRepoName: 'sonarpipe' };
  let files: Record<string, string>;
  let mapId: string;
  let app: FastifyInstance;
  beforeEach(async () => {
    files = { ...FILES };
    connectGitea(files);
    mapId = await makeMap({ ...repo, fleetId: ids.fleet });
    app = await buildApp();
  });
  /** A merge landed: the webhook drops the cached tree. */
  const push = (path: string, text: string) => {
    files[path] = text;
    forgetRepoTree(mapId);
  };
  const cited = async () => (await status(app, mapId)).readers!.hits.map((h) => `${h.title}: ${h.paths.join(', ')}`);
  const OPS = 'docs/operations.md: deploy/ship.sh';

  it('nothing changed: the same scan, also after the tree was read again', async () => {
    const first = await scanReaderCitations(mapId);
    expect(await scanReaderCitations(mapId)).toBe(first);
    forgetRepoTree(mapId);
    expect(await scanReaderCitations(mapId)).toBe(first);
  });

  it('a changed page: scanned again', async () => {
    expect(await cited()).toEqual([OPS]);
    push('docs/guide.md', '# Guide\n\nNow see `deploy/README.md`.');
    expect(await cited()).toEqual(['docs/guide.md: deploy/README.md', OPS]);
    push('docs/operations.md', '# Operations\n\nReleases go out weekly.');
    expect(await cited()).toEqual(['docs/guide.md: deploy/README.md']);
  });

  it('a file a page names now holds an internal host: scanned again', async () => {
    expect(await cited()).toEqual([OPS]);
    push('src/pipeline.ts', '// The API runs on 10.0.20.167.\n');
    expect(await cited()).toEqual(['docs/guide.md: src/pipeline.ts', OPS]);
  });

  it('a changed visibility setting: scanned again, each time it changes', async () => {
    expect(await cited()).toEqual([OPS]);
    await saveReaderVisibility(mapId, { hidden: ['src/**'], shown: [], hideFlagged: true });
    expect(await cited()).toEqual(['docs/guide.md: src/pipeline.ts']);
    await saveReaderVisibility(mapId, null);
    expect(await cited()).toEqual([OPS]);
  });

  it('a changed tour text, and a dive when it is published: scanned again', async () => {
    const sc = await showcaseDb.upsertShowcase(mapId, { status: 'draft' });
    const chapter = await showcaseDb.insertChapter(sc.id, { title: 'How it ships', body: 'One script away.', position: 0 });
    expect(await cited()).toEqual([OPS]);
    await showcaseDb.updateChapter(chapter.id, { body: 'Run `deploy/ship.sh`.' });
    expect(await cited()).toEqual([OPS, 'How it ships: deploy/ship.sh']);
    await showcaseDb.updateChapter(chapter.id, { body: 'One script away.' });
    const [dive] = await db.insert(showcaseDives).values({ chapterId: chapter.id, title: 'The box', body: 'See `deploy/README.md`.', state: 'draft' }).returning();
    expect(await cited()).toEqual([OPS]);
    await db.update(showcaseDives).set({ state: 'published' }).where(eq(showcaseDives.id, dive.id));
    expect(await cited()).toEqual([OPS, 'The box: deploy/README.md']);
  });

  it('a page that could not be read counts as hidden for that answer only', async () => {
    const forge = (forgeState.ctx as { forge: ForgeClient }).forge;
    const read = forge.getBlob.bind(forge);
    const broken = vi.spyOn(forge, 'getBlob').mockImplementation(async (o, r, s) => {
      if (s === sha(FILES['docs/operations.md'])) throw new Error('forge is down');
      return read(o, r, s);
    });
    expect(await cited()).toEqual([]);
    broken.mockRestore();
    expect(await cited()).toEqual([OPS]);
  });

  it('two maps on one repo, each with its own setting: neither gets the other\'s scan', async () => {
    const other = await makeMap({ ...repo, readerVisibility: { hidden: ['src/**'], shown: [], hideFlagged: true } });
    for (let i = 0; i < 2; i++) {
      expect((await scanReaderCitations(mapId)).hits.map((h) => h.id)).toEqual(['docs/operations.md']);
      expect((await scanReaderCitations(other)).hits.map((h) => h.id)).toEqual(['docs/guide.md']);
    }
  });

  it('the fix ticket is read on every call: open is under way, cancelled or in the trash is not', async () => {
    const underWay = async () => step(await status(app, mapId), 'readers').underWay;
    expect(await underWay()).toBeNull();
    const [t] = await db.insert(nodes).values({ mapId, text: 'Fix', createdBy: ids.owner, tags: ['x', WIKI_READER_FIX_TAG], status: 'todo' }).returning();
    expect(await underWay()).toEqual({ id: t.id, text: 'Fix', status: 'todo' });
    await db.update(nodes).set({ status: 'cancelled' }).where(eq(nodes.id, t.id));
    expect(await underWay()).toBeNull();
    await db.update(nodes).set({ status: 'todo', deletedAt: new Date() }).where(eq(nodes.id, t.id));
    expect(await underWay()).toBeNull();
  });
});

describe('POST /api/maps/:id/wiki-setup/reader-fix ("File a fix")', () => {
  it('files one docs-fix ticket for the fleet naming each hit; an open one comes back as it is', async () => {
    connectGitea();
    const mapId = await makeMap({ githubRepoOwner: 'dan', githubRepoName: 'sonarpipe', fleetId: ids.fleet });
    const app = await buildApp();
    const first = await app.inject({ method: 'POST', url: `/api/maps/${mapId}/wiki-setup/reader-fix`, headers: { 'x-user': ids.owner } });
    expect(first.statusCode).toBe(201);
    const node = first.json().node;
    expect(node.tags).toEqual([WIKI_READER_FIX_TAG]);
    expect(node.description).toContain('Doc `docs/operations.md` names `deploy/ship.sh`');
    expect(node.description).toMatch(/Only from files readers may see/);
    // The fleet stops at the PR: the docs check runs before a rewrite merges.
    expect(node.approval?.merge ?? 'pr-only').toBe('pr-only');

    const again = await app.inject({ method: 'POST', url: `/api/maps/${mapId}/wiki-setup/reader-fix`, headers: { 'x-user': ids.owner } });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ created: false, node: { id: node.id } });
    const s = await status(app, mapId);
    expect(step(s, 'readers')).toMatchObject({ state: 'open', action: null, underWay: { id: node.id } });
  });

  it('without a fleet: 409 NO_FLEET', async () => {
    connectGitea();
    const mapId = await makeMap({ githubRepoOwner: 'dan', githubRepoName: 'sonarpipe' });
    const res = await (await buildApp()).inject({ method: 'POST', url: `/api/maps/${mapId}/wiki-setup/reader-fix`, headers: { 'x-user': ids.owner } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('NO_FLEET');
  });
});

describe('dismissed steps', () => {
  it('a dismissed step does not count against "Wiki ready"; unknown steps are refused', async () => {
    const mapId = await makeMap({ fleetId: ids.fleet });
    const app = await buildApp();
    const bad = await app.inject({ method: 'PUT', url: `/api/maps/${mapId}/wiki-setup/dismissed`, headers: { 'x-user': ids.owner }, payload: { dismissed: ['nope'] } });
    expect(bad.statusCode).toBe(400);
    const all = ['repo', 'ai', 'docs', 'structure', 'tourDraft', 'tourPublished', 'docCheck', 'readers'];
    const ok = await app.inject({ method: 'PUT', url: `/api/maps/${mapId}/wiki-setup/dismissed`, headers: { 'x-user': ids.owner }, payload: { dismissed: all } });
    expect(ok.json()).toEqual({ dismissed: all });
    const s = await status(app, mapId);
    // The weekly mail is on by default for a new map: the only wanted step, done.
    expect(s).toMatchObject({ ready: true, done: 1, wanted: 1, next: null });
    expect(step(s, 'docs').dismissed).toBe(true);
  });
});

describe('admin only', () => {
  it('view and edit users get 403 on every wiki-setup route', async () => {
    const mapId = await makeMap();
    const app = await buildApp();
    for (const user of [ids.viewer, ids.editor]) {
      expect((await app.inject({ method: 'GET', url: `/api/maps/${mapId}/wiki-setup`, headers: { 'x-user': user } })).statusCode).toBe(403);
      expect((await app.inject({ method: 'POST', url: `/api/maps/${mapId}/wiki-setup/reader-fix`, headers: { 'x-user': user } })).statusCode).toBe(403);
      expect((await app.inject({ method: 'PUT', url: `/api/maps/${mapId}/wiki-setup/dismissed`, headers: { 'x-user': user }, payload: { dismissed: [] } })).statusCode).toBe(403);
    }
  });
});
