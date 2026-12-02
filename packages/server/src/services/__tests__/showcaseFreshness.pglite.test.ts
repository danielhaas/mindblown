/**
 * Keep the showcase true (Showcase 10/12) on PGlite, with a stubbed forge
 * and a stubbed model: merge → flag only the sections whose sources the
 * merge touched → one re-check → still true (flag cleared, commit moved
 * forward) or a rewrite suggestion for the owner (approving or rejecting it
 * clears the flag). A replay changes nothing; a cited test gone from its
 * file is never cleared silently; No AI leaves the flag to the owner; a
 * draft written from the merge itself is not flagged; the merge flow
 * (applyMergedPr) starts it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));

const repo = vi.hoisted(() => ({ files: {} as Record<string, string> }));
vi.mock('../repoDocs.js', () => ({
  forgetRepoTree: vi.fn(),
  snapshot: vi.fn(async () => ({
    owner: 'o',
    repo: 'shop',
    branch: 'main',
    files: new Map(Object.keys(repo.files).map((p) => [p, { path: p, sha: `sha-${p}`, size: 10 }])),
  })),
  blob: vi.fn(async (_snap: unknown, file: { path: string }) => new TextEncoder().encode(repo.files[file.path])),
  listRepoDocs: vi.fn(),
  readRepoDoc: vi.fn(),
  webUrl: vi.fn(),
}));
vi.mock('../repoCode.js', () => ({ readRepoFile: vi.fn(), searchRepo: vi.fn() }));

const resolveProviderForMap = vi.hoisted(() => vi.fn());
vi.mock('../../ai/policy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../ai/policy.js')>()),
  resolveProviderForMap,
}));

import type { ShowcaseStaleFlag } from '@mindblown/core';
import type { ForgePullRequestFile } from '@mindblown/integrations';
import { db } from '../../db/connection.js';
import { maps, showcaseChapters, showcaseDives, showcaseSuggestions, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import * as showcaseDb from '../../db/showcase.js';
import * as showcase from '../showcase.js';
import { checkShowcaseFreshnessForMerge, parseRecheckReply } from '../showcaseFreshness.js';
import { applyMergedPr } from '../../sync/prMerged.js';
import type { ChatProvider, ProviderEvent, RunTurnOptions } from '../../ai/providers/types.js';
import type { ForgeMapContext } from '../../lib/githubContext.js';

const NOW = new Date('2026-12-02T12:00:00Z');
const MERGE = 'aaaabbbbccccdddd0000111122223333aaaabbbb';
const BASE = '1111222233334444555566667777888899990000';

const PR_FILES: ForgePullRequestFile[] = [
  { path: 'packages/core/src/compute.ts', additions: 3, deletions: 1, patch: '@@ -1,3 +1,4 @@\n-export const WEIGHT = "count";\n+export const WEIGHT = "effort";' },
  { path: 'docs/guide.md', additions: 1, deletions: 0 },
  { path: 'packages/core/src/compute.test.ts', additions: 2, deletions: 2 },
];

function forgeCtx(files: ForgePullRequestFile[] = PR_FILES) {
  const listPullRequestFileStats = vi.fn(async () => files);
  const ctx = { owner: 'o', repo: 'shop', token: 't', forge: { listPullRequestFileStats } } as unknown as ForgeMapContext;
  return { ctx, listPullRequestFileStats, resolveForge: async () => ctx };
}

/** Answers per section title: `verdicts[title]` = 'current' or a rewrite text. */
function stubModel(verdicts: Record<string, string>) {
  const turns: RunTurnOptions[] = [];
  const provider: ChatProvider = {
    name: 'anthropic',
    model: 'stub',
    complete: vi.fn(),
    async *runTurn(opts: RunTurnOptions): AsyncIterable<ProviderEvent> {
      turns.push(opts);
      const msg = opts.messages[0].content;
      const sections = [...msg.matchAll(/^## (S\d+) — (?:chapter|dive) "([^"]+)"/gm)].map((m) => {
        const v = verdicts[m[2]] ?? 'current';
        return v === 'current'
          ? { id: m[1], verdict: 'current', reason: '', rewrite: '' }
          : { id: m[1], verdict: 'outdated', reason: `${m[2]} names the old weighting`, rewrite: v };
      });
      yield { type: 'text_delta', text: '```json\n' + JSON.stringify({ sections }) + '\n```' };
      yield { type: 'turn_end', reason: 'stop' };
    },
  };
  return { provider, turns };
}

const io = { executeTool: vi.fn(async () => 'nothing') };

let owner: string;
let mapId: string;

async function seedShowcase(sourceCommit: string | null = BASE) {
  const sc = await showcaseDb.upsertShowcase(mapId, { status: 'published', sourceCommit });
  const add = (position: number, title: string, sources: Array<{ path: string; test?: string }>) =>
    showcaseDb.insertChapter(sc.id, { position, title, body: `${title} body.`, sources, status: 'published' });
  const rollups = await add(0, 'Rollups', [{ path: 'packages/core/src/compute.ts' }]);
  const guide = await add(1, 'Guide', [{ path: 'docs/' }]);
  const untouched = await add(2, 'Sync', [{ path: 'packages/server/src/sync.ts' }]);
  const dive = await showcaseDb.insertDive(rollups.id, { title: 'Weights', body: 'Weighted by count.', sources: [{ path: 'packages/core/src/compute.ts' }], state: 'published', createdBy: null });
  const priv = await showcaseDb.insertDive(rollups.id, { title: 'Mine', body: 'Mine.', sources: [{ path: 'packages/core/src/compute.ts' }], state: 'private', createdBy: owner });
  return { sc, rollups, guide, untouched, dive, priv };
}

const chapter = async (id: string) => (await db.select().from(showcaseChapters).where(eq(showcaseChapters.id, id)))[0];
const diveRow = async (id: string) => (await db.select().from(showcaseDives).where(eq(showcaseDives.id, id)))[0];

beforeEach(async () => {
  await truncateAll(db);
  vi.clearAllMocks();
  repo.files = {};
  const [o] = await db.insert(users).values({ email: 'o@test.invalid', name: 'Owner' }).returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: o.id }).returning();
  const [m] = await db.insert(maps).values({ name: 'Shop', createdBy: o.id, workspaceId: w.id, githubRepoOwner: 'o', githubRepoName: 'shop' }).returning();
  owner = o.id;
  mapId = m.id;
});

describe('showcase freshness (PGlite)', () => {
  it('merge → flags only the touched sections → one re-check → still true cleared, out of date a rewrite for the owner', async () => {
    const s = await seedShowcase();
    const { provider, turns } = stubModel({ Guide: 'Guide body, new.', Weights: 'Weighted by effort.' });
    const forge = forgeCtx();

    const [result] = await checkShowcaseFreshnessForMerge('o/shop', { number: 42, mergeCommitSha: MERGE }, { resolveForge: forge.resolveForge, now: NOW, provider, io });

    expect(result).toEqual({ mapId, flagged: 3, cleared: 1, rewrites: 2, owner: 0 });
    // One job for the merge: one model turn reading all three sections and the diff.
    expect(turns).toHaveLength(1);
    const msg = turns[0].messages[0].content;
    expect(msg).toContain('## S1 — chapter "Rollups"');
    expect(msg).toContain('## S2 — chapter "Guide"');
    expect(msg).toContain('## S3 — dive "Weights" (in the chapter "Rollups")');
    expect(msg).toContain('+export const WEIGHT = "effort";');
    expect(msg).toContain('### docs/guide.md\n(no diff from the forge');
    expect(msg).not.toContain('Sync');

    // Still true: cleared silently, its commit moved to the merge.
    expect(await chapter(s.rollups.id)).toMatchObject({ stale: null, sourceCommit: MERGE });
    // Untouched sections and a reader's private dive: never flagged.
    expect(await chapter(s.untouched.id)).toMatchObject({ stale: null, sourceCommit: null });
    expect(await diveRow(s.priv.id)).toMatchObject({ stale: null });

    // Out of date: a rewrite suggestion each, waiting for the owner.
    const guide = await chapter(s.guide.id);
    expect(guide.stale).toMatchObject({ state: 'rewrite', prNumber: 42, mergeCommit: MERGE, files: ['docs/guide.md'], note: 'Guide names the old weighting' });
    const weights = await diveRow(s.dive.id);
    expect(weights.stale).toMatchObject({ state: 'rewrite', files: ['packages/core/src/compute.ts'] });
    const review = await showcase.getReview(mapId);
    expect(review.pending).toHaveLength(2);
    const guideFix = review.pending.find((p) => p.suggestion.chapterId === s.guide.id && !p.suggestion.diveId)!;
    expect(guideFix).toMatchObject({ suggestion: { kind: 'text-fix', paragraph: null, text: 'Guide body, new.', suggestedBy: null }, current: 'Guide body.', stale: { prNumber: 42 } });
    const diveFix = review.pending.find((p) => p.suggestion.diveId === s.dive.id)!;
    expect(diveFix).toMatchObject({ suggestion: { text: 'Weighted by effort.' }, current: 'Weighted by count.', dive: { id: s.dive.id } });

    const view = await showcase.getShowcaseView(mapId, owner);
    expect(view.showcase!.freshnessCheckedAt).toBe(NOW.toISOString());

    // The owner approves the chapter rewrite: new body, flag gone, confirmed at the merge.
    await showcase.decideSuggestion(mapId, owner, guideFix.suggestion.id, 'approve');
    expect(await chapter(s.guide.id)).toMatchObject({ body: 'Guide body, new.', stale: null, sourceCommit: MERGE });
    // … and rejects the dive rewrite: the dive stays as it is, the flag goes too.
    await showcase.decideSuggestion(mapId, owner, diveFix.suggestion.id, 'reject');
    expect(await diveRow(s.dive.id)).toMatchObject({ body: 'Weighted by count.', stale: null, sourceCommit: MERGE });

    // A replay of the same merge: nothing read, nothing flagged.
    const again = await checkShowcaseFreshnessForMerge('o/shop', { number: 42, mergeCommitSha: MERGE }, { resolveForge: forge.resolveForge, now: NOW, provider, io });
    expect(again).toEqual([]);
    expect(turns).toHaveLength(1);
    expect(await db.select().from(showcaseSuggestions)).toHaveLength(2);
  });

  it('approving the rewrite of a dive replaces its body', async () => {
    const s = await seedShowcase();
    const { provider } = stubModel({ Weights: 'Weighted by effort.' });
    await checkShowcaseFreshnessForMerge('o/shop', { number: 7, mergeCommitSha: MERGE }, { resolveForge: forgeCtx().resolveForge, now: NOW, provider, io });
    const fix = (await showcase.getReview(mapId)).pending.find((p) => p.suggestion.diveId === s.dive.id)!;
    await showcase.decideSuggestion(mapId, owner, fix.suggestion.id, 'approve', { text: 'Weighted by effort (edited).' });
    expect(await diveRow(s.dive.id)).toMatchObject({ body: 'Weighted by effort (edited).', stale: null, sourceCommit: MERGE });
  });

  it('a section whose cited test is gone from its file is never cleared silently', async () => {
    const sc = await showcaseDb.upsertShowcase(mapId, { status: 'published', sourceCommit: BASE });
    const c = await showcaseDb.insertChapter(sc.id, {
      position: 0,
      title: 'Rollups',
      body: 'Rolls up.',
      sources: [{ path: 'packages/core/src/compute.test.ts', test: 'rolls up by effort' }],
      status: 'published',
    });
    repo.files['packages/core/src/compute.test.ts'] = "it('rolls up by count', () => {})";
    const { provider, turns } = stubModel({});
    const [result] = await checkShowcaseFreshnessForMerge('o/shop', { number: 9, mergeCommitSha: MERGE }, { resolveForge: forgeCtx().resolveForge, now: NOW, provider, io });

    expect(result).toMatchObject({ flagged: 1, cleared: 0, owner: 1 });
    expect(turns[0].messages[0].content).toContain('the test it cites, "rolls up by effort" in packages/core/src/compute.test.ts, is no longer in its file');
    const row = await chapter(c.id);
    expect(row.stale).toMatchObject({ state: 'owner' });
    expect((row.stale as ShowcaseStaleFlag).note).toContain('rolls up by effort');
    expect(row.sourceCommit).toBeNull();

    // Still named: the same "current" answer clears it.
    repo.files['packages/core/src/compute.test.ts'] = "it('rolls up by effort', () => {})";
    await checkShowcaseFreshnessForMerge('o/shop', { number: 10, mergeCommitSha: 'ffff0000' }, { resolveForge: forgeCtx().resolveForge, now: NOW, provider, io });
    expect(await chapter(c.id)).toMatchObject({ stale: null, sourceCommit: 'ffff0000' });
  });

  it('No AI on the map: flagged for the owner, no model; the owner marks it up to date', async () => {
    await db.update(maps).set({ aiPolicy: 'none' }).where(eq(maps.id, mapId));
    const s = await seedShowcase();
    const { provider, turns } = stubModel({});
    const [result] = await checkShowcaseFreshnessForMerge('o/shop', { number: 5, mergeCommitSha: MERGE }, { resolveForge: forgeCtx().resolveForge, now: NOW, provider, io });

    expect(turns).toHaveLength(0);
    expect(result).toMatchObject({ flagged: 3, cleared: 0, rewrites: 0, owner: 3 });
    const row = await chapter(s.rollups.id);
    expect(row.stale).toMatchObject({ state: 'owner', prNumber: 5 });
    expect((row.stale as ShowcaseStaleFlag).note).toContain('No AI');

    await showcase.markSectionFresh(mapId, 'chapter', s.rollups.id);
    expect(await chapter(s.rollups.id)).toMatchObject({ stale: null, sourceCommit: MERGE });
    await expect(showcase.markSectionFresh(mapId, 'node', s.rollups.id)).rejects.toBeInstanceOf(showcase.ShowcaseValidationError);
  });

  it('a model that answers nonsense leaves the flags to the owner', async () => {
    const s = await seedShowcase();
    const provider: ChatProvider = {
      name: 'anthropic',
      model: 'stub',
      complete: vi.fn(),
      async *runTurn(): AsyncIterable<ProviderEvent> {
        yield { type: 'text_delta', text: 'I think it is fine.' };
        yield { type: 'turn_end', reason: 'stop' };
      },
    };
    await checkShowcaseFreshnessForMerge('o/shop', { number: 6, mergeCommitSha: MERGE }, { resolveForge: forgeCtx().resolveForge, now: NOW, provider, io });
    expect((await chapter(s.guide.id)).stale).toMatchObject({ state: 'owner', note: expect.stringContaining('did not answer') });
  });

  it('a draft written from this very merge is not flagged by it; no showcase → the forge is not even read', async () => {
    const forge = forgeCtx();
    expect(await checkShowcaseFreshnessForMerge('o/shop', { number: 1, mergeCommitSha: MERGE }, { resolveForge: forge.resolveForge, now: NOW })).toEqual([]);
    expect(forge.listPullRequestFileStats).not.toHaveBeenCalled();

    const s = await seedShowcase(MERGE);
    const { provider, turns } = stubModel({});
    expect(await checkShowcaseFreshnessForMerge('o/shop', { number: 1, mergeCommitSha: MERGE }, { resolveForge: forge.resolveForge, now: NOW, provider, io })).toEqual([]);
    expect(turns).toHaveLength(0);
    expect((await chapter(s.rollups.id)).stale).toBeNull();
  });

  it('the merge flow starts it: applyMergedPr → flag → re-check', async () => {
    const s = await seedShowcase();
    const { provider } = stubModel({ Guide: 'Guide body, new.' });
    resolveProviderForMap.mockResolvedValue(provider);
    const forge = forgeCtx();
    await applyMergedPr('o/shop', { number: 77, title: 'Weights by effort', body: null, merge_commit_sha: MERGE }, { actorUserId: null, resolveForge: forge.resolveForge });

    await vi.waitFor(async () => {
      expect((await chapter(s.guide.id)).stale).toMatchObject({ state: 'rewrite', prNumber: 77 });
    });
    expect(await chapter(s.rollups.id)).toMatchObject({ stale: null, sourceCommit: MERGE });
    expect(forge.listPullRequestFileStats).toHaveBeenCalledWith('o', 'shop', 77);
  });
});

describe('parseRecheckReply', () => {
  it('reads the JSON (fenced or not) and keeps fences inside a rewrite', () => {
    const rewrite = 'Text\n\n```mermaid\ngraph TD; A-->B\n```';
    expect(parseRecheckReply('```json\n' + JSON.stringify({ sections: [{ id: 'S1', verdict: 'outdated', reason: 'r', rewrite }] }) + '\n```')).toEqual([
      { id: 'S1', verdict: 'outdated', reason: 'r', rewrite },
    ]);
    expect(parseRecheckReply('{"sections": [{"id": "S1", "verdict": "maybe"}, {"verdict": "current"}]}')).toEqual([]);
    expect(parseRecheckReply('no')).toBeNull();
  });
});
