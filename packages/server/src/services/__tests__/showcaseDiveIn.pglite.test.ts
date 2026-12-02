/**
 * "Dive in more" (Showcase 7/12) on a real Postgres: a chapter's suggested
 * topics, opening a topic (published → it, the reader's own → theirs again,
 * another reader's → a private copy, nothing → build), the open count the
 * owner sees, and keeping a built dive (a keep-dive suggestion).
 */
import { beforeEach, describe, it, expect, vi } from 'vitest';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());

import { db } from '../../db/connection.js';
import { mapPermissions, maps, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import * as showcaseDb from '../../db/showcase.js';
import * as showcase from '../showcase.js';

let owner: string;
let reader: string;
let other: string;
let mapId: string;
let otherMap: string;
let chapterId: string;

beforeEach(async () => {
  await truncateAll(db);
  const [o] = await db.insert(users).values({ email: 'o@test.invalid', name: 'Owner' }).returning();
  const [r] = await db.insert(users).values({ email: 'r@test.invalid', name: 'Reader' }).returning();
  const [x] = await db.insert(users).values({ email: 'x@test.invalid', name: 'Other' }).returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: o.id }).returning();
  const [m] = await db.insert(maps).values({ name: 'Shop', createdBy: o.id, workspaceId: w.id }).returning();
  const [m2] = await db.insert(maps).values({ name: 'Else', createdBy: o.id, workspaceId: w.id }).returning();
  await db.insert(mapPermissions).values([
    { mapId: m.id, userId: r.id, permission: 'edit' },
    { mapId: m.id, userId: x.id, permission: 'edit' },
  ]);
  owner = o.id;
  reader = r.id;
  other = x.id;
  mapId = m.id;
  otherMap = m2.id;
  const chapter = await showcase.createChapter(mapId, { title: 'How pushes work', body: 'Through a queue.', diveTopics: ['The retry queue'] });
  chapterId = chapter.id;
  await showcase.saveShowcase(mapId, owner, { status: 'published' });
});

const build = (userId: string, title: string, body = '### Retries\n- Three tries, then the dead-letter list.') =>
  showcase.createDive(mapId, chapterId, userId, { title, body, sources: [{ path: 'lib/queue.ts' }] });

describe('Dive in more (PGlite)', () => {
  it('a chapter keeps its suggested topics; the owner edits them; a bad list is refused', async () => {
    let [c] = (await showcase.getShowcaseView(mapId, reader)).chapters;
    expect(c.diveTopics).toEqual(['The retry queue']);
    await showcase.updateChapter(mapId, chapterId, { diveTopics: ['The retry queue', 'Who gets a push'] });
    [c] = (await showcase.getShowcaseView(mapId, reader)).chapters;
    expect(c.diveTopics).toEqual(['The retry queue', 'Who gets a push']);
    await expect(showcase.updateChapter(mapId, chapterId, { diveTopics: [''] })).rejects.toBeInstanceOf(showcase.ShowcaseValidationError);
  });

  it('a draft import keeps dive headings without points as suggested topics', async () => {
    await showcase.saveShowcase(mapId, owner, { status: 'draft' });
    await showcaseDb.replaceWithDraft(mapId, { audiences: [], sourceCommit: null, openQuestions: [] }, [
      {
        title: 'Intro',
        body: 'Hi.',
        example: null,
        sources: [],
        readingMinutes: 1,
        dives: [{ title: 'Written', body: '- a point', sources: [] }],
        diveTopics: ['Not written yet'],
      },
    ]);
    const [c] = (await showcase.getShowcaseView(mapId, owner)).chapters;
    expect(c.diveTopics).toEqual(['Not written yet']);
    expect(c.dives.map((d) => [d.title, d.state])).toEqual([['Written', 'published']]);
  });

  it('suggested topic, nobody built it: open says build; the built dive is the reader\'s private one; opening again gives it back', async () => {
    expect(await showcase.openDiveTopic(mapId, chapterId, reader, 'The retry queue')).toEqual({ dive: null, via: null });
    const dive = await build(reader, 'The retry queue');
    expect(dive).toMatchObject({ state: 'private', createdBy: reader, reusedFrom: null });

    // Case, punctuation and "Dive into" do not count.
    const again = await showcase.openDiveTopic(mapId, chapterId, reader, 'Dive into: the RETRY queue?');
    expect(again).toMatchObject({ via: 'own', dive: { id: dive.id } });
    // Nobody else sees it.
    const seen = (await showcase.getShowcaseView(mapId, other)).chapters[0].dives;
    expect(seen.map((d) => d.id)).not.toContain(dive.id);
  });

  it('free text: a topic the chapter never suggested is built the same way', async () => {
    expect(await showcase.openDiveTopic(mapId, chapterId, reader, 'What if the queue is down')).toEqual({ dive: null, via: null });
    const dive = await build(reader, 'What if the queue is down', '### Queue down\n- Pushes wait in memory.');
    const [c] = (await showcase.getShowcaseView(mapId, reader)).chapters;
    expect(c.dives.map((d) => d.id)).toContain(dive.id);
  });

  it('reuse: a topic another reader kept private is built again, never handed over', async () => {
    await build(reader, 'The retry queue');
    expect(await showcase.openDiveTopic(mapId, chapterId, other, 'the retry queue')).toEqual({ dive: null, via: null });
  });

  it('reuse: a topic another reader offered to the owner is a private copy of theirs, not built again; opens count on the original', async () => {
    const first = await build(reader, 'The retry queue');
    await showcase.createSuggestion(mapId, reader, { kind: 'keep-dive', diveId: first.id });
    const res = await showcase.openDiveTopic(mapId, chapterId, other, 'the retry queue');
    expect(res.via).toBe('reused');
    expect(res.dive).toMatchObject({ state: 'private', createdBy: other, reusedFrom: first.id, body: first.body, sources: first.sources });
    // Theirs from now on: no new copy.
    const again = await showcase.openDiveTopic(mapId, chapterId, other, 'The retry queue');
    expect(again).toMatchObject({ via: 'own', dive: { id: res.dive!.id } });
    await showcase.markDiveOpened(mapId, res.dive!.id, other);

    const dives = await showcaseDb.listDives([chapterId]);
    expect(dives).toHaveLength(2);
    // Three opens by the second reader, all counted on the original too.
    expect(dives.find((d) => d.id === first.id)?.opens).toBe(3);
    // The first reader does not see the copy; the second does not see the original.
    const mine = (await showcase.getShowcaseView(mapId, reader)).chapters[0].dives.map((d) => d.id);
    expect(mine).toEqual([first.id]);
  });

  it('a published dive on the topic opens for everyone and counts', async () => {
    const pub = await showcase.createDive(mapId, chapterId, owner, { title: 'The retry queue', body: '- In the showcase.', state: 'published' });
    const res = await showcase.openDiveTopic(mapId, chapterId, reader, 'The Retry Queue');
    expect(res).toMatchObject({ via: 'published', dive: { id: pub.id, opens: 1 } });
  });

  it('keep: the reader asks to keep a built dive → a keep-dive for the owner, with its open count in the review', async () => {
    const dive = await build(reader, 'The retry queue');
    const suggestion = await showcase.createSuggestion(mapId, reader, { kind: 'keep-dive', diveId: dive.id });
    expect(suggestion).toMatchObject({ kind: 'keep-dive', diveId: dive.id, status: 'pending' });
    await showcase.openDiveTopic(mapId, chapterId, other, 'The retry queue');
    const review = await showcase.getReview(mapId);
    expect(review.pending.map((p) => p.dive?.id)).toEqual([dive.id]);
    expect(review.dives).toEqual([expect.objectContaining({ id: dive.id, state: 'suggested', opens: 1 })]);
    // A reused copy is not its reader's to keep under the original's name — but their copy is theirs.
    const copy = (await showcaseDb.listDives([chapterId])).find((d) => d.createdBy === other)!;
    await expect(showcase.createSuggestion(mapId, other, { kind: 'keep-dive', diveId: dive.id })).rejects.toBeInstanceOf(showcase.ShowcaseNotFoundError);
    expect((await showcase.createSuggestion(mapId, other, { kind: 'keep-dive', diveId: copy.id })).status).toBe('pending');
  });

  it('refuses an empty topic and a chapter of another map', async () => {
    await expect(showcase.openDiveTopic(mapId, chapterId, reader, '  ')).rejects.toBeInstanceOf(showcase.ShowcaseValidationError);
    await expect(showcase.openDiveTopic(mapId, chapterId, reader, '?!')).rejects.toBeInstanceOf(showcase.ShowcaseValidationError);
    await expect(showcase.openDiveTopic(otherMap, chapterId, reader, 'x')).rejects.toBeInstanceOf(showcase.ShowcaseNotFoundError);
  });
});
