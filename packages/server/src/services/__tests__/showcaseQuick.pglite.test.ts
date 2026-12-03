/**
 * The quick version of a showcase (Showcase 13) end to end on PGlite: a map
 * with no showcase gets chapters at once — assembled with AI policy none,
 * written by the map's AI otherwise (the assembled one when it fails) —
 * stored as a quick draft only admins see; it never replaces a showcase;
 * the fleet's draft import replaces it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
const repo = vi.hoisted(() => ({
  files: {} as Record<string, string>,
  broken: false,
}));
vi.mock('../repoDocs.js', () => ({
  forgetRepoTree: () => {},
  // What readers may see (Team onboarding 2/6) is tested in reader-visibility-routes.pglite.test.ts.
  readerGateForMap: async () => ({ reader: false, hiddenReason: async () => null }),
  listRepoDocs: async () => {
    if (repo.broken) throw new Error('forge down');
    return {
      repo: { owner: 'danielhaas', name: 'navy-app', branch: 'main', webUrl: 'https://forge/danielhaas/navy-app', fileWebUrlBase: 'https://forge/danielhaas/navy-app/blob/main/' },
      treeSha: 't1',
      docs: Object.keys(repo.files).map((path) => ({ path, sha: 's', size: repo.files[path].length })),
      truncated: false,
    };
  },
  readRepoDoc: async (_mapId: string, path: string) => {
    const text = repo.files[path];
    if (text === undefined) throw new Error(`No document '${path}' on main`);
    return { path, sha: 's', size: text.length, text, utf8: true, webUrl: null };
  },
}));

import type { ChatProvider, CompletionOptions } from '../../ai/providers/types.js';
import { db } from '../../db/connection.js';
import { maps, nodes, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { buildQuickShowcase } from '../showcaseQuick.js';
import { importShowcaseDraftText } from '../showcaseDraft.js';
import * as showcase from '../showcase.js';

const README = '# Navy\n\nNavy plans a sailing club\'s season.\n\n## Install\n\npnpm i\n';

async function seed(opts: { repo?: boolean; aiPolicy?: 'any' | 'local' | 'none' } = {}) {
  const [owner] = await db.insert(users).values({ email: 'o@test.invalid', name: 'Owner' }).returning();
  const [reader] = await db.insert(users).values({ email: 'r@test.invalid', name: 'Reader' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: owner.id }).returning();
  const [map] = await db
    .insert(maps)
    .values({
      workspaceId: ws.id,
      name: 'Navy',
      description: 'The club app.',
      createdBy: owner.id,
      aiPolicy: opts.aiPolicy ?? 'none',
      ...(opts.repo === false ? {} : { githubRepoOwner: 'danielhaas', githubRepoName: 'navy-app' }),
    })
    .returning();
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: 'Navy', createdBy: owner.id }).returning();
  await db.update(maps).set({ rootNodeId: root.id }).where(eq(maps.id, map.id));
  const [crews] = await db.insert(nodes).values({ mapId: map.id, parentId: root.id, text: 'Crews', description: 'Who sails what.', createdBy: owner.id }).returning();
  await db.insert(nodes).values({ mapId: map.id, parentId: crews.id, text: 'Crew list', createdBy: owner.id });
  const [later] = await db.insert(nodes).values({ mapId: map.id, parentId: root.id, text: 'Later', parked: true, createdBy: owner.id }).returning();
  await db.insert(nodes).values({ mapId: map.id, parentId: later.id, text: 'Someday', createdBy: owner.id });
  return { owner, reader, map };
}

function fakeAi(answer: string | Error): ChatProvider & { calls: CompletionOptions[] } {
  const calls: CompletionOptions[] = [];
  return {
    name: 'ollama',
    model: 'test',
    calls,
    async *runTurn() {},
    async complete(opts) {
      calls.push(opts);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

describe('quick version of a showcase (PGlite)', () => {
  beforeEach(async () => {
    await truncateAll(db);
    repo.files = { 'README.md': README, 'docs/arch.md': '# Architecture\n\nThree parts.\n' };
    repo.broken = false;
  });

  it('AI policy none: assembled at once from the README, the branches and the docs; a quick draft only admins see', async () => {
    const { owner, reader, map } = await seed({ aiPolicy: 'none' });
    const ai = fakeAi('never asked');
    const r = await buildQuickShowcase(map.id, { provider: ai });
    expect(ai.calls).toHaveLength(0);
    expect(r).toMatchObject({ via: 'assembled', fallback: null, chapters: 3, showcase: { quick: true, status: 'draft' } });

    const view = await showcase.getShowcaseView(map.id, owner.id);
    expect(view.showcase).toMatchObject({ quick: true, status: 'draft' });
    expect(view.chapters.map((c) => c.title)).toEqual(['What it is', 'Crews', 'Read more']);
    expect(view.chapters[0].body).toContain("Navy plans a sailing club's season.");
    expect(view.chapters[1].body).toContain(':::live open-by-area');
    expect(view.chapters[2].body).toContain('[Architecture](https://forge/danielhaas/navy-app/blob/main/docs/arch.md)');
    expect(await showcase.getShowcaseView(map.id, reader.id)).toEqual({ showcase: null, chapters: [] });

    // Never replaces a showcase — a second open is a 409.
    await expect(buildQuickShowcase(map.id)).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
  });

  it('no repo, or one that cannot be read: the map only', async () => {
    const { owner, map } = await seed({ repo: false });
    await buildQuickShowcase(map.id);
    const view = await showcase.getShowcaseView(map.id, owner.id);
    expect(view.chapters.map((c) => c.title)).toEqual(['What it is', 'Crews']);
    expect(view.chapters[0].body).toContain('The club app.');

    await truncateAll(db);
    repo.broken = true;
    const again = await seed();
    expect((await buildQuickShowcase(again.map.id)).chapters).toBe(2);
  });

  it("AI policy any: ONE call to the map's AI with the README, docs and branches; its chapters are stored", async () => {
    const { owner, map } = await seed({ aiPolicy: 'any' });
    const ai = fakeAi('# Navy: a quick introduction\n\n## 1. What Navy is\nA club app.\n\n:::live status\n\n## 2. Crews\nWho sails.\n\n## 3. Read more\nSee `docs/arch.md`.\n');
    const r = await buildQuickShowcase(map.id, { provider: ai });
    expect(r).toMatchObject({ via: 'ai', chapters: 3 });
    expect(ai.calls).toHaveLength(1);
    expect(ai.calls[0]).toMatchObject({ format: 'text', maxTokens: expect.any(Number) });
    expect(ai.calls[0].interactive).toBeUndefined();
    const prompt = ai.calls[0].parts.map((p) => p.text).join('\n');
    expect(prompt).toContain("Navy plans a sailing club's season.");
    expect(prompt).toContain('`docs/arch.md` — Architecture');
    expect(prompt).toContain('- Crews — Who sails what.\n  Crew list');
    expect(prompt).not.toContain('Someday');
    const view = await showcase.getShowcaseView(map.id, owner.id);
    expect(view.chapters.map((c) => c.title)).toEqual(['What Navy is', 'Crews', 'Read more']);
  });

  it('the AI fails or answers without a chapter: the assembled version, with the reason', async () => {
    const { map } = await seed({ aiPolicy: 'local' });
    const r = await buildQuickShowcase(map.id, { provider: fakeAi(new Error('vLLM down')) });
    expect(r).toMatchObject({ via: 'assembled', fallback: 'vLLM down', chapters: 3 });

    await truncateAll(db);
    const again = await seed({ aiPolicy: 'any' });
    const r2 = await buildQuickShowcase(again.map.id, { provider: fakeAi('Sorry, I cannot.') });
    expect(r2.via).toBe('assembled');
    expect(r2.fallback).toMatch(/no chapter/);
  });

  it('the AI too slow: the assembled version within the time budget', async () => {
    const { map } = await seed({ aiPolicy: 'any' });
    const slow: ChatProvider = {
      ...fakeAi(''),
      complete: (opts) =>
        new Promise((_, reject) => opts.signal?.addEventListener('abort', () => reject(new Error('aborted')))),
    };
    const r = await buildQuickShowcase(map.id, { provider: slow, timeoutMs: 20 });
    expect(r.via).toBe('assembled');
    expect(r.fallback).toMatch(/did not answer within/);
  });

  it("the fleet's draft replaces the quick version, edits included; a published quick version stays", async () => {
    const { owner, map } = await seed();
    await buildQuickShowcase(map.id);
    const quick = await showcase.getShowcaseView(map.id, owner.id);
    await showcase.updateChapter(map.id, quick.chapters[1].id, { body: 'Edited by the owner.' });

    const imported = await importShowcaseDraftText(map.id, '# Navy\n\n## 1. Full chapter\n\nFrom the code.\n', 'abcdef1');
    expect(imported).toMatchObject({ imported: true, chapters: 1 });
    const full = await showcase.getShowcaseView(map.id, owner.id);
    expect(full.showcase).toMatchObject({ quick: false, sourceCommit: 'abcdef1' });
    expect(full.chapters.map((c) => c.title)).toEqual(['Full chapter']);

    await truncateAll(db);
    const again = await seed();
    await buildQuickShowcase(again.map.id);
    await showcase.saveShowcase(again.map.id, again.owner.id, { status: 'published' });
    expect(await importShowcaseDraftText(again.map.id, '## 1. Full\n\nx\n', 'abcdef1')).toMatchObject({ imported: false });
    expect((await showcase.getShowcaseView(again.map.id, again.reader.id)).showcase).toMatchObject({ quick: true, status: 'published' });
  });
});
