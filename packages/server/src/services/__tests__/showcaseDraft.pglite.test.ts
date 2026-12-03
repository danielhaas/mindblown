/**
 * "Draft a showcase" end to end on PGlite: the button's readiness (no repo,
 * no fleet, published), the draft ticket with its brief, then the ticket's
 * PR merged (applyMergedPr, as the forge webhook runs it) → the Navy draft
 * file read from the default branch and stored as the map's draft showcase,
 * visible to the admin only; its open questions on the Questions card; a
 * newer draft replaces it, a published showcase is never replaced.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
const files = vi.hoisted(() => ({ text: '' as string | null, reads: 0, forgotten: 0 }));
vi.mock('../repoDocs.js', () => ({
  readerOnlyBriefRule: async () => ['- **Only from files readers may see.** (stub)'],
  forgetRepoTree: () => {
    files.forgotten++;
  },
  readRepoDoc: async (_mapId: string, path: string) => {
    files.reads++;
    if (files.text === null) throw new Error(`No document '${path}' on main`);
    return { path, sha: 'b1', size: files.text.length, text: files.text, utf8: true, webUrl: null };
  },
}));

import { SHOWCASE_DRAFT_PATH, SHOWCASE_DRAFT_TAG, showcaseQuestionAskMapId } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { fleets, maps, nodes, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { applyMergedPr } from '../../sync/prMerged.js';
import * as draft from '../showcaseDraft.js';
import * as showcase from '../showcase.js';
import * as showcaseDb from '../../db/showcase.js';
import { answerDerivedAsk, derivedAskRows, openDerivedAsks } from '../derivedAsks.js';

const NAVY = readFileSync(new URL('../../../../core/src/__tests__/fixtures/navy-showcase-draft.md', import.meta.url), 'utf8');
const SHA = '97121d64599a3d74742ce82cf0536d2edad847dd';

let fleetId = '';

async function seed(opts: { repo?: boolean; fleet?: boolean } = {}) {
  const [owner] = await db.insert(users).values({ email: 'o@test.invalid', name: 'Owner' }).returning();
  const [reader] = await db.insert(users).values({ email: 'r@test.invalid', name: 'Reader' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: owner.id }).returning();
  const [fleet] = await db.insert(fleets).values({ name: 'claudia', ownerId: owner.id }).returning();
  fleetId = fleet.id;
  const [map] = await db
    .insert(maps)
    .values({
      workspaceId: ws.id,
      name: 'Navy',
      createdBy: owner.id,
      ...(opts.repo === false ? {} : { githubRepoOwner: 'danielhaas', githubRepoName: 'navy-app' }),
      ...(opts.fleet === false ? {} : { fleetId: fleet.id }),
    })
    .returning();
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: 'Navy', createdBy: owner.id }).returning();
  await db.update(maps).set({ rootNodeId: root.id }).where(eq(maps.id, map.id));
  return { owner, reader, map, root };
}

const merge = (nodeId: string, sha = SHA) =>
  applyMergedPr('danielhaas/navy-app', { number: 165, title: 'Showcase draft', body: `MindBlown node: ${nodeId}`, merge_commit_sha: sha }, {
    actorUserId: null,
    resolveForge: async () => null,
  });

async function waitForImport(mapId: string, sha: string) {
  await vi.waitFor(async () => {
    const s = await showcaseDb.getShowcase(mapId);
    expect(s?.sourceCommit).toBe(sha);
  });
}

describe('Draft a showcase (PGlite)', () => {
  beforeEach(async () => {
    await truncateAll(db);
    files.text = NAVY;
    files.reads = 0;
    files.forgotten = 0;
  });

  it('a map without a repo or a fleet cannot draft, and says why', async () => {
    const noRepo = await seed({ repo: false });
    expect(await draft.showcaseDraftReadiness(noRepo.map.id)).toMatchObject({ canDraft: false, reason: 'no-repo' });
    await expect(draft.startShowcaseDraft(noRepo.map.id, noRepo.owner.id, {})).rejects.toMatchObject({ status: 409, code: 'NO_REPO' });
    await truncateAll(db);
    const noFleet = await seed({ fleet: false });
    const r = await draft.showcaseDraftReadiness(noFleet.map.id);
    expect(r).toMatchObject({ canDraft: false, reason: 'no-fleet', defaultAudience: 'a new teammate or product manager', openTicket: null });
    expect(r!.message).toMatch(/start an empty showcase/);
  });

  it('draft → ticket → merge → the Navy draft as the draft showcase, admin only; questions to the owner', async () => {
    const { owner, reader, map, root } = await seed();
    expect(await draft.showcaseDraftReadiness(map.id)).toMatchObject({ canDraft: true, reason: null });

    const { node, created } = await draft.startShowcaseDraft(map.id, owner.id, { audience: '  a new   teammate ' });
    expect(created).toBe(true);
    expect(node).toMatchObject({ mapId: map.id, parentId: root.id, tags: [SHOWCASE_DRAFT_TAG] });
    const brief = String(node.description);
    expect(brief).toContain('for **a new teammate**');
    expect(brief).toContain(SHOWCASE_DRAFT_PATH);
    expect(brief).toMatch(/5–7 chapters/);
    expect(brief).toContain('Where this lives:');
    // The tour links the wiki rather than repeating it (Wiki 3/5).
    expect(brief).toContain('Link the wiki, do not repeat it.');
    expect(brief).toContain('```mermaid');
    expect(brief).toContain(':::live status');
    expect(brief).toContain(':::live open-by-area');
    expect(brief).not.toContain('<!-- live:');
    expect(brief).toContain('### Dive: <title>');
    expect(brief).toContain('## Open questions');
    expect(brief).not.toMatch(/paddler|dragon boat|TeamSnap/i); // the template is the same for every map
    // One at a time: the open ticket comes back.
    const again = await draft.startShowcaseDraft(map.id, owner.id, {});
    expect(again).toMatchObject({ created: false, node: { id: node.id } });
    expect(await draft.showcaseDraftReadiness(map.id)).toMatchObject({ openTicket: { id: node.id } });

    await merge(node.id);
    await waitForImport(map.id, SHA);
    expect(files.forgotten).toBeGreaterThan(0);

    const view = await showcase.getShowcaseView(map.id, owner.id);
    expect(view.showcase).toMatchObject({ status: 'draft', sourceCommit: SHA, audiences: [{ label: 'a new teammate or product manager' }] });
    expect(view.showcase!.openQuestions).toHaveLength(5);
    expect(view.chapters.map((c) => c.title)).toHaveLength(6);
    expect(view.chapters[0]).toMatchObject({ position: 0, title: 'What Navy is', status: 'draft' });
    expect(view.chapters[4].body).toContain('```mermaid');
    expect(view.chapters[1].sources).toEqual(expect.arrayContaining([{ path: 'apps/web/src/lib/recruits.ts' }]));
    // A draft is the owner's: a reader sees none.
    expect(await showcase.getShowcaseView(map.id, reader.id)).toEqual({ showcase: null, chapters: [] });

    // The open questions: one row each, to the map owner.
    const rows = (await derivedAskRows([map.id])).filter((r) => showcaseQuestionAskMapId(r.ask.id));
    expect(rows).toHaveLength(5);
    expect(rows[0].ask).toMatchObject({ title: 'Showcase draft: Score formula', map_id: map.id });
    const scope = { fleetId, mapId: map.id };
    const answered = await answerDerivedAsk({ fleetId, mapId: map.id, askId: rows[0].ask.id }, { action: 'answered', decision: 'Dropped.' }, owner.id);
    expect(answered.row.status).toBe('answered');
    const open = (await openDerivedAsks(scope, [map.id])).filter((r) => showcaseQuestionAskMapId(r.ask.id));
    expect(open.map((r) => r.ask.id)).not.toContain(rows[0].ask.id);
    expect(open).toHaveLength(4);

    // A replay of the merge imports nothing.
    const reads = files.reads;
    await merge(node.id);
    await new Promise((r) => setTimeout(r, 50));
    expect(files.reads).toBe(reads);
  });

  it('a newer draft replaces the draft; a published showcase is never replaced', async () => {
    const { owner, map } = await seed();
    const first = await draft.startShowcaseDraft(map.id, owner.id, {});
    await merge(first.node.id);
    await waitForImport(map.id, SHA);

    files.text = '# Navy\n\n*Draft for a coach.*\n\n## 1. Only chapter\n\nText.\n';
    const second = await draft.startShowcaseDraft(map.id, owner.id, {});
    expect(second.created).toBe(true);
    await merge(second.node.id, 'aaaaaaa1');
    await waitForImport(map.id, 'aaaaaaa1');
    const view = await showcase.getShowcaseView(map.id, owner.id);
    expect(view.chapters.map((c) => c.title)).toEqual(['Only chapter']);
    expect(view.showcase).toMatchObject({ openQuestions: [], audiences: [{ label: 'a coach' }] });

    await showcase.saveShowcase(map.id, owner.id, { status: 'published' });
    expect(await draft.showcaseDraftReadiness(map.id)).toMatchObject({ canDraft: false, reason: 'published' });
    files.text = NAVY;
    const result = await draft.importShowcaseDraft(map.id, 'bbbbbbb2');
    expect(result).toMatchObject({ imported: false });
    const kept = await showcase.getShowcaseView(map.id, owner.id);
    expect(kept.showcase).toMatchObject({ status: 'published', sourceCommit: 'aaaaaaa1' });
    expect(kept.chapters).toHaveLength(1);
  });

  it('a file that is missing or has no chapter imports nothing', async () => {
    const { map } = await seed();
    files.text = null;
    expect(await draft.importShowcaseDraft(map.id, SHA)).toMatchObject({ imported: false, reason: expect.stringContaining(SHOWCASE_DRAFT_PATH) });
    files.text = 'Just text.';
    expect(await draft.importShowcaseDraft(map.id, SHA)).toMatchObject({ imported: false, reason: expect.stringMatching(/no chapter/) });
    expect((await showcase.getShowcaseView(map.id, null)).showcase).toBeNull();
  });
});
