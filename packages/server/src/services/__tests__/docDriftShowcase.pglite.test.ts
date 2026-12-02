/**
 * The weekly doc-drift run checks the published showcase too (Showcase 14),
 * on PGlite with a stubbed repo and model: a drifted chapter gets the stale
 * flag and a rewrite in the owner's review, a still-true one is confirmed
 * at the branch head, a chapter naming no files gets a note; the run's
 * record lists them next to the docs. The docs and the showcase share the
 * run's token budget; the section cap leaves the rest to a later run; AI
 * policy none = no run.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));

const HEAD = 'feedfacefeedfacefeedfacefeedfacefeedface';
const repo = vi.hoisted(() => ({
  docs: {} as Record<string, string>,
  code: ['packages/core/src/compute.ts', 'packages/server/src/sync.ts', 'packages/core/src/compute.test.ts'],
  files: {} as Record<string, string>,
}));
vi.mock('../repoDocs.js', () => ({
  listRepoDocs: vi.fn(async () => ({
    repo: { owner: 'o', name: 'shop', branch: 'main', webUrl: 'https://github.com/o/shop' },
    treeSha: 't1',
    docs: Object.keys(repo.docs).map((path) => ({ path, sha: `sha-${path}`, size: repo.docs[path].length })),
    truncated: false,
  })),
  readRepoDoc: vi.fn(async (_mapId: string, path: string) => ({ path, sha: `sha-${path}`, size: 1, text: repo.docs[path], utf8: true, webUrl: null })),
  snapshot: vi.fn(async () => ({
    owner: 'o',
    repo: 'shop',
    branch: 'main',
    forge: { requestJson: vi.fn(async () => ({ commit: { sha: 'feedfacefeedfacefeedfacefeedfacefeedface' } })) },
    files: new Map([...Object.keys(repo.docs), ...repo.code].map((p) => [p, { path: p, sha: `sha-${p}`, size: 10 }])),
  })),
  blob: vi.fn(async (_snap: unknown, file: { path: string }) => new TextEncoder().encode(repo.files[file.path] ?? '')),
  forgetRepoTree: vi.fn(),
  webUrl: vi.fn(() => null),
}));
vi.mock('../repoCode.js', () => ({ readRepoFile: vi.fn(), searchRepo: vi.fn() }));

const resolveProviderForMap = vi.hoisted(() => vi.fn());
vi.mock('../../ai/policy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../ai/policy.js')>()),
  resolveProviderForMap,
}));

import { db } from '../../db/connection.js';
import { maps, nodes, showcaseChapters, showcaseDives, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import * as showcaseDb from '../../db/showcase.js';
import * as showcaseService from '../showcase.js';
import { runDocDriftForMap, RUN_TOKEN_BUDGET } from '../docDrift.js';
import { SWEEP_MAX_SECTIONS } from '../showcaseFreshness.js';
import type { ChatProvider, ProviderEvent, RunTurnOptions } from '../../ai/providers/types.js';

const NOW = new Date('2026-12-02T10:00:00Z');
const DAY = 86_400_000;
const BASE = '1111222233334444555566667777888899990000';
const CLEAN_DOC = '{"summary": "", "contradictions": []}';

/**
 * A model. Docs: clean (README's answer padded by `docPadding` chars, to use
 * up tokens). Showcase sections, by title: `verdicts[title]` = 'current',
 * 'outdated' (no rewrite) or the rewrite text.
 */
function stubModel(verdicts: Record<string, string>, docPadding = 0) {
  const turns: RunTurnOptions[] = [];
  const provider: ChatProvider = {
    name: 'anthropic',
    model: 'stub',
    complete: vi.fn(),
    async *runTurn(opts: RunTurnOptions): AsyncIterable<ProviderEvent> {
      turns.push(opts);
      const msg = opts.messages[0].content;
      const doc = /^Document: (\S+)/.exec(msg)?.[1];
      let text: string;
      if (doc) text = (doc === 'README.md' ? ' '.repeat(docPadding) : '') + CLEAN_DOC;
      else {
        const m = /^## (S1) — (?:chapter|dive) "([^"]+)"/m.exec(msg)!;
        const v = verdicts[m[2]] ?? 'current';
        const section =
          v === 'current'
            ? { id: m[1], verdict: 'current', reason: '', rewrite: '' }
            : { id: m[1], verdict: 'outdated', reason: `${m[2]} names count weighting; packages/core/src/compute.ts weights by effort`, rewrite: v === 'outdated' ? '' : v };
        text = JSON.stringify({ sections: [section] });
      }
      yield { type: 'text_delta', text };
      yield { type: 'turn_end', reason: 'stop' };
    },
  };
  const sectionTurns = () => turns.filter((t) => t.messages[0].content.startsWith('## S1'));
  const titlesChecked = () => sectionTurns().map((t) => /"([^"]+)"/.exec(t.messages[0].content)![1]);
  return { provider, turns, sectionTurns, titlesChecked };
}

let mapId: string;
let ownerId: string;

async function newMap(fields: Partial<typeof maps.$inferInsert> = {}) {
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: `w-${Math.random()}`, ownerId }).returning();
  const [m] = await db
    .insert(maps)
    .values({ name: 'Shop', createdBy: ownerId, workspaceId: w.id, githubRepoOwner: 'o', githubRepoName: 'shop', docDriftSweep: true, ...fields })
    .returning();
  const [root] = await db.insert(nodes).values({ mapId: m.id, text: 'Shop', createdBy: ownerId }).returning();
  await db.update(maps).set({ rootNodeId: root.id }).where(eq(maps.id, m.id));
  return m.id;
}

async function seedShowcase(map: string, status: 'published' | 'draft' = 'published') {
  const sc = await showcaseDb.upsertShowcase(map, { status, sourceCommit: BASE });
  const add = (position: number, title: string, sources: Array<{ path: string; test?: string }>, chapterStatus: 'published' | 'draft' = 'published') =>
    showcaseDb.insertChapter(sc.id, { position, title, body: `${title} body.`, sources, status: chapterStatus });
  const rollups = await add(0, 'Rollups', [{ path: 'packages/core/src/compute.ts' }]);
  const sync = await add(1, 'Sync', [{ path: 'packages/server/src/sync.ts' }]);
  const vision = await add(2, 'Vision', []);
  const wip = await add(3, 'Work in progress', [{ path: 'packages/server/src/sync.ts' }], 'draft');
  const dive = await showcaseDb.insertDive(rollups.id, { title: 'Weights', body: 'Weighted by count.', sources: [{ path: 'packages/core/src/compute.ts' }], state: 'published', createdBy: null });
  const priv = await showcaseDb.insertDive(rollups.id, { title: 'Mine', body: 'Mine.', sources: [], state: 'private', createdBy: ownerId });
  return { sc, rollups, sync, vision, wip, dive, priv };
}

const chapter = async (id: string) => (await db.select().from(showcaseChapters).where(eq(showcaseChapters.id, id)))[0];
const diveRow = async (id: string) => (await db.select().from(showcaseDives).where(eq(showcaseDives.id, id)))[0];

beforeEach(async () => {
  await truncateAll(db);
  vi.clearAllMocks();
  repo.docs = { 'README.md': '# Shop\n\nRun `pnpm dev`.', 'docs/setup.md': '# Setup' };
  repo.files = {};
  const [o] = await db.insert(users).values({ email: 'o@test.invalid', name: 'Owner' }).returning();
  ownerId = o.id;
  mapId = await newMap();
});

describe('doc-drift run checks the published showcase (Showcase 14)', () => {
  it('flags a drifted chapter with a rewrite in the owner review, confirms a still-true one at the branch head, notes a chapter naming no files', async () => {
    const s = await seedShowcase(mapId);
    const { provider, titlesChecked } = stubModel({ Rollups: 'Rollups weigh by effort.', Weights: 'outdated' });

    const run = await runDocDriftForMap(mapId, { now: NOW, trigger: 'manual', provider });

    expect(run!.error).toBeNull();
    // The docs are checked as before, the showcase next to them.
    expect(run!.docs.map((d) => [d.path, d.outcome])).toEqual([['README.md', 'clean'], ['docs/setup.md', 'clean']]);
    // Published chapters and published dives, in reading order; never the draft chapter or a private dive.
    expect(titlesChecked()).toEqual(['Rollups', 'Weights', 'Sync', 'Vision']);
    const byTitle = Object.fromEntries(run!.showcase.map((r) => [r.title, r]));
    expect(Object.keys(byTitle)).toEqual(['Rollups', 'Weights', 'Sync', 'Vision']);
    expect(byTitle.Rollups).toMatchObject({ kind: 'chapter', id: s.rollups.id, outcome: 'rewrite', chapterTitle: null });
    expect(byTitle.Rollups.suggestionId).toBeTruthy();
    expect(byTitle.Weights).toMatchObject({ kind: 'dive', id: s.dive.id, outcome: 'owner', chapterTitle: 'Rollups' });
    expect(byTitle.Sync).toMatchObject({ outcome: 'current', note: null });
    expect(byTitle.Vision).toMatchObject({ outcome: 'current', note: 'This chapter names no files — it cannot be checked on merge. Add its sources so a merge flags it.' });

    // Drifted → the stale flag, from the weekly check (no PR), against the branch head.
    const rollups = await chapter(s.rollups.id);
    expect(rollups.stale).toMatchObject({ state: 'rewrite', prNumber: null, mergeCommit: HEAD, files: ['packages/core/src/compute.ts'], suggestionId: byTitle.Rollups.suggestionId });
    expect(rollups.sourceCommit).toBeNull();
    expect((await diveRow(s.dive.id)).stale).toMatchObject({ state: 'owner', prNumber: null });
    // Still true → confirmed at the default branch head.
    expect(await chapter(s.sync.id)).toMatchObject({ stale: null, sourceCommit: HEAD });
    expect(await chapter(s.vision.id)).toMatchObject({ stale: null, sourceCommit: HEAD });
    // Untouched: the draft chapter.
    expect(await chapter(s.wip.id)).toMatchObject({ stale: null, sourceCommit: null });
    expect((await showcaseDb.getShowcase(mapId))!.freshnessCheckedAt).toBe(NOW.toISOString());

    // The owner sees the rewrite in the review.
    const review = await showcaseService.getReview(mapId);
    expect(review.pending).toHaveLength(1);
    expect(review.pending[0]).toMatchObject({
      suggestion: { id: byTitle.Rollups.suggestionId, kind: 'text-fix', chapterId: s.rollups.id, text: 'Rollups weigh by effort.', suggestedBy: null },
      current: 'Rollups body.',
      stale: { prNumber: null },
    });

    // The stored record carries the sections (what GET …/doc-drift/runs and the doc_drift_runs tool show).
    const { listRuns } = await import('../../db/docDriftRuns.js');
    const [stored] = await listRuns(mapId);
    expect(stored.showcase.map((r) => r.outcome)).toEqual(['rewrite', 'owner', 'current', 'current']);

    // A week on: the flagged sections wait for the owner and are not sent to the model again.
    const next = stubModel({});
    const second = await runDocDriftForMap(mapId, { now: new Date(NOW.getTime() + 7 * DAY), trigger: 'schedule', provider: next.provider });
    expect(next.titlesChecked()).toEqual(['Sync', 'Vision']);
    expect(Object.fromEntries(second!.showcase.map((r) => [r.title, r.outcome]))).toEqual({ Rollups: 'flagged', Weights: 'flagged', Sync: 'current', Vision: 'current' });
  });

  it('a cited test gone from its file is never confirmed', async () => {
    const sc = await showcaseDb.upsertShowcase(mapId, { status: 'published', sourceCommit: BASE });
    const c = await showcaseDb.insertChapter(sc.id, { position: 0, title: 'Tests', body: 'Tests body.', sources: [{ path: 'packages/core/src/compute.test.ts', test: 'weights by count' }], status: 'published' });
    repo.files['packages/core/src/compute.test.ts'] = "it('weights by effort', () => {});";
    const { provider, sectionTurns } = stubModel({});
    const run = await runDocDriftForMap(mapId, { now: NOW, trigger: 'manual', provider });
    expect(sectionTurns()[0].messages[0].content).toContain('is no longer in its file');
    expect(run!.showcase[0]).toMatchObject({ outcome: 'owner' });
    expect((await chapter(c.id)).stale).toMatchObject({ state: 'owner', prNumber: null });
  });

  it('splits the token budget: with a showcase the docs get half and the showcase the rest; without one the docs get it all', async () => {
    // README's check alone uses more than half the run's budget.
    const padding = Math.ceil(RUN_TOKEN_BUDGET * 0.55) * 4;

    const s = await seedShowcase(mapId);
    const withShowcase = stubModel({}, padding);
    const run = await runDocDriftForMap(mapId, { now: NOW, trigger: 'manual', provider: withShowcase.provider });
    expect(run!.docs.map((d) => [d.path, d.outcome])).toEqual([['README.md', 'clean'], ['docs/setup.md', 'skipped']]);
    expect(run!.docs[1].note).toMatch(/token budget/);
    // The showcase still got its share.
    expect(withShowcase.titlesChecked()).toEqual(['Rollups', 'Weights', 'Sync', 'Vision']);
    expect(run!.showcase.every((r) => r.outcome === 'current')).toBe(true);
    expect(await chapter(s.sync.id)).toMatchObject({ sourceCommit: HEAD });

    // A map whose showcase is not published: the docs get the whole budget, no section is checked.
    const other = await newMap();
    await seedShowcase(other, 'draft');
    const noShowcase = stubModel({}, padding);
    const docsOnly = await runDocDriftForMap(other, { now: NOW, trigger: 'manual', provider: noShowcase.provider });
    expect(docsOnly!.docs.map((d) => [d.path, d.outcome])).toEqual([['README.md', 'clean'], ['docs/setup.md', 'clean']]);
    expect(docsOnly!.showcase).toEqual([]);
    expect(noShowcase.sectionTurns()).toHaveLength(0);
  });

  it('checks at most SWEEP_MAX_SECTIONS sections a run; the rest come first in the next run', async () => {
    const sc = await showcaseDb.upsertShowcase(mapId, { status: 'published', sourceCommit: BASE });
    const titles = Array.from({ length: SWEEP_MAX_SECTIONS + 2 }, (_, i) => `Chapter ${i + 1}`);
    for (const [i, title] of titles.entries()) {
      await showcaseDb.insertChapter(sc.id, { position: i, title, body: `${title} body.`, sources: [{ path: 'packages/server/src/sync.ts' }], status: 'published' });
    }
    const first = stubModel({});
    const run = await runDocDriftForMap(mapId, { now: NOW, trigger: 'manual', provider: first.provider });
    expect(first.titlesChecked()).toEqual(titles.slice(0, SWEEP_MAX_SECTIONS));
    expect(run!.showcase.filter((r) => r.outcome === 'skipped').map((r) => r.title)).toEqual(titles.slice(SWEEP_MAX_SECTIONS));
    expect(run!.showcase.find((r) => r.outcome === 'skipped')!.note).toMatch(/later run/);

    const second = stubModel({});
    await runDocDriftForMap(mapId, { now: new Date(NOW.getTime() + 7 * DAY), trigger: 'schedule', provider: second.provider });
    expect(second.titlesChecked().slice(0, 2)).toEqual(titles.slice(SWEEP_MAX_SECTIONS));
  });

  it('AI policy none: no run — no model, the showcase untouched', async () => {
    const none = await newMap({ aiPolicy: 'none' });
    const s = await seedShowcase(none);
    const { provider, turns } = stubModel({ Rollups: 'New text.' });
    resolveProviderForMap.mockResolvedValue(provider);
    const run = await runDocDriftForMap(none, { now: NOW, trigger: 'manual' });
    expect(run!.error).toMatch(/AI policy/);
    expect(run!.showcase).toEqual([]);
    expect(turns).toHaveLength(0);
    expect(await chapter(s.rollups.id)).toMatchObject({ stale: null, sourceCommit: null });
    expect((await showcaseService.getReview(none)).pending).toEqual([]);
  });
});
