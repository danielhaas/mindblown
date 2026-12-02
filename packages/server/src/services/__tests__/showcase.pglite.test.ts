/**
 * services/showcase.ts + db/showcase.ts on a real Postgres: one showcase
 * per map, chapters in order, a private dive seen only by its creator, the
 * keep-dive / text-fix suggestion lifecycle, and the map-scoping of ids.
 */
import { beforeEach, describe, it, expect, vi } from 'vitest';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());

import { db } from '../../db/connection.js';
import { mapPermissions, maps, showcases, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import * as showcase from '../showcase.js';

let owner: string;
let reader: string;
let other: string;
let mapId: string;
let otherMap: string;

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
});

describe('showcase (PGlite)', () => {
  it('no showcase yet reads as null; one row per map; publishing records who and when', async () => {
    expect(await showcase.getShowcaseView(mapId, reader)).toEqual({ showcase: null, chapters: [] });
    const audiences = [{ id: 'pm', label: 'Product manager', suggestedPath: [0] }];
    const draft = await showcase.saveShowcase(mapId, owner, { audiences, sourceCommit: 'abc1234' });
    expect(draft).toMatchObject({ mapId, status: 'draft', audiences, sourceCommit: 'abc1234', publishedBy: null });
    const published = await showcase.saveShowcase(mapId, owner, { status: 'published' });
    expect(published).toMatchObject({ id: draft.id, status: 'published', publishedBy: owner, audiences });
    expect(published.publishedAt).toBeTruthy();
    expect(await db.select().from(showcases)).toHaveLength(1);
    const back = await showcase.saveShowcase(mapId, owner, { status: 'draft' });
    expect(back).toMatchObject({ status: 'draft', publishedBy: null, publishedAt: null });
    await expect(showcase.saveShowcase(mapId, owner, { sourceCommit: 'main' })).rejects.toBeInstanceOf(showcase.ShowcaseValidationError);
  });

  it('chapters: created in order (draft showcase on the fly), updated, deleted; another map is a 404', async () => {
    const c1 = await showcase.createChapter(mapId, {
      title: 'What it is',
      body: 'One.\n\nTwo.',
      readingMinutes: 3,
      sources: [{ path: 'docs/product-vision.md', section: 'Core' }],
    });
    const c0 = await showcase.createChapter(mapId, { title: 'Before', body: 'Zero.', position: 0 });
    expect(c1.position).toBe(0);
    await showcase.updateChapter(mapId, c1.id, { position: 1, example: 'e.g. a shop', status: 'published' });
    const view = await showcase.getShowcaseView(mapId, owner);
    expect(view.showcase?.status).toBe('draft');
    expect(view.chapters.map((c) => [c.title, c.position])).toEqual([
      ['Before', 0],
      ['What it is', 1],
    ]);
    expect(view.chapters[1]).toMatchObject({ readingMinutes: 3, example: 'e.g. a shop', status: 'published', sources: [{ path: 'docs/product-vision.md', section: 'Core' }] });

    await expect(showcase.updateChapter(otherMap, c1.id, { title: 'x' })).rejects.toBeInstanceOf(showcase.ShowcaseNotFoundError);
    await showcase.deleteChapter(mapId, c0.id);
    expect((await showcase.getShowcaseView(mapId, owner)).chapters).toHaveLength(1);
  });

  it('a draft is seen only by map admins; readers see it once it is published', async () => {
    await showcase.createChapter(mapId, { title: 'Work in progress', body: 'Not ready.' });
    expect(await showcase.getShowcaseView(mapId, reader)).toEqual({ showcase: null, chapters: [] });
    expect((await showcase.getShowcaseView(mapId, owner)).chapters.map((c) => c.title)).toEqual(['Work in progress']);
    await showcase.saveShowcase(mapId, owner, { status: 'published' });
    expect((await showcase.getShowcaseView(mapId, reader)).chapters.map((c) => c.title)).toEqual(['Work in progress']);
    await showcase.saveShowcase(mapId, owner, { status: 'draft' });
    expect(await showcase.getShowcaseView(mapId, reader)).toEqual({ showcase: null, chapters: [] });
  });

  it('a private dive is seen only by its creator; a suggested one also by the admin', async () => {
    const ch = await showcase.createChapter(mapId, { title: 'Ch', body: 'Body' });
    await showcase.saveShowcase(mapId, owner, { status: 'published' });
    const pub = await showcase.createDive(mapId, ch.id, owner, { title: 'Official', body: 'x', state: 'published' });
    const mine = await showcase.createDive(mapId, ch.id, reader, { title: 'Mine', body: 'y', sources: [{ path: 'a.ts', test: 'it works' }] });
    expect(mine).toMatchObject({ state: 'private', createdBy: reader });
    await expect(showcase.createDive(mapId, ch.id, reader, { title: 'Sneak', body: 'z', state: 'published' })).rejects.toBeInstanceOf(
      showcase.ShowcaseForbiddenError,
    );

    const titles = async (u: string) => (await showcase.getShowcaseView(mapId, u)).chapters[0].dives.map((d) => d.title);
    expect(await titles(reader)).toEqual(['Official', 'Mine']);
    expect(await titles(other)).toEqual(['Official']);
    expect(await titles(owner)).toEqual(['Official']);

    // Only the creator asks to keep it.
    await expect(showcase.createSuggestion(mapId, other, { kind: 'keep-dive', diveId: mine.id })).rejects.toBeInstanceOf(
      showcase.ShowcaseNotFoundError,
    );
    const s = await showcase.createSuggestion(mapId, reader, { kind: 'keep-dive', diveId: mine.id });
    expect(s).toMatchObject({ kind: 'keep-dive', diveId: mine.id, chapterId: ch.id, status: 'pending', suggestedBy: reader });
    expect(await titles(owner)).toEqual(['Official', 'Mine']);
    expect(await titles(other)).toEqual(['Official']);
    await expect(showcase.createSuggestion(mapId, reader, { kind: 'keep-dive', diveId: mine.id })).rejects.toBeInstanceOf(
      showcase.ShowcaseConflictError,
    );
    await expect(showcase.createSuggestion(mapId, reader, { kind: 'keep-dive', diveId: pub.id })).rejects.toBeInstanceOf(
      showcase.ShowcaseForbiddenError,
    );

    const approved = await showcase.decideSuggestion(mapId, owner, s.id, 'approve');
    expect(approved).toMatchObject({ status: 'approved', decidedBy: owner });
    expect(approved.decidedAt).toBeTruthy();
    expect(await titles(other)).toEqual(['Official', 'Mine']);
    await expect(showcase.decideSuggestion(mapId, owner, s.id, 'reject')).rejects.toBeInstanceOf(showcase.ShowcaseConflictError);
  });

  it('a rejected keep-dive goes back to its creator only', async () => {
    const ch = await showcase.createChapter(mapId, { title: 'Ch', body: 'Body' });
    await showcase.saveShowcase(mapId, owner, { status: 'published' });
    const mine = await showcase.createDive(mapId, ch.id, reader, { title: 'Mine', body: 'y' });
    const s = await showcase.createSuggestion(mapId, reader, { kind: 'keep-dive', diveId: mine.id });
    await showcase.decideSuggestion(mapId, owner, s.id, 'reject');
    const dives = (await showcase.getShowcaseView(mapId, reader)).chapters[0].dives;
    expect(dives.map((d) => [d.title, d.state])).toEqual([['Mine', 'rejected']]);
    expect((await showcase.getShowcaseView(mapId, owner)).chapters[0].dives).toEqual([]);
  });

  it('text fixes: one paragraph or the whole body; the list is the admin\'s all, a reader\'s own', async () => {
    const ch = await showcase.createChapter(mapId, { title: 'Ch', body: 'First.\n\nSecnd.\n\nThird.' });
    await showcase.saveShowcase(mapId, owner, { status: 'published' });
    await expect(showcase.createSuggestion(mapId, reader, { kind: 'text-fix', chapterId: ch.id, paragraph: 3, text: 'x' })).rejects.toBeInstanceOf(
      showcase.ShowcaseValidationError,
    );
    const fix = await showcase.createSuggestion(mapId, reader, { kind: 'text-fix', chapterId: ch.id, paragraph: 1, text: 'Second.' });
    const whole = await showcase.createSuggestion(mapId, other, { kind: 'text-fix', chapterId: ch.id, text: 'All new.' });

    expect((await showcase.listSuggestions(mapId, owner)).map((s) => s.id)).toEqual([fix.id, whole.id]);
    expect((await showcase.listSuggestions(mapId, reader)).map((s) => s.id)).toEqual([fix.id]);
    expect(await showcase.listSuggestions(mapId, owner, { status: 'approved' })).toEqual([]);
    await expect(showcase.listSuggestions(mapId, owner, { status: 'open' })).rejects.toBeInstanceOf(showcase.ShowcaseValidationError);

    await showcase.decideSuggestion(mapId, owner, fix.id, 'approve');
    expect((await showcase.getShowcaseView(mapId, reader)).chapters[0].body).toBe('First.\n\nSecond.\n\nThird.');
    expect((await showcase.listSuggestions(mapId, owner, { status: 'pending' })).map((s) => s.id)).toEqual([whole.id]);
    await showcase.decideSuggestion(mapId, owner, whole.id, 'reject');
    expect((await showcase.getShowcaseView(mapId, reader)).chapters[0].body).toBe('First.\n\nSecond.\n\nThird.');

    await expect(showcase.decideSuggestion(mapId, owner, fix.id, 'maybe')).rejects.toBeInstanceOf(showcase.ShowcaseValidationError);
    await expect(showcase.decideSuggestion(otherMap, owner, fix.id, 'approve')).rejects.toBeInstanceOf(showcase.ShowcaseNotFoundError);
  });

  it('approve with edits: the owner\'s text goes in, not the reader\'s; a kept dive takes the owner\'s title and body', async () => {
    const ch = await showcase.createChapter(mapId, { title: 'Ch', body: 'First.\n\nSecnd.' });
    await showcase.saveShowcase(mapId, owner, { status: 'published' });
    const fix = await showcase.createSuggestion(mapId, reader, { kind: 'text-fix', chapterId: ch.id, paragraph: 1, text: 'Second!!' });
    await expect(showcase.decideSuggestion(mapId, owner, fix.id, 'reject', { text: 'x' })).rejects.toBeInstanceOf(showcase.ShowcaseValidationError);
    await expect(showcase.decideSuggestion(mapId, owner, fix.id, 'approve', { title: 'x' })).rejects.toBeInstanceOf(showcase.ShowcaseValidationError);
    await expect(showcase.decideSuggestion(mapId, owner, fix.id, 'approve', { text: '  ' })).rejects.toBeInstanceOf(showcase.ShowcaseValidationError);
    expect((await showcase.listSuggestions(mapId, reader))[0].status).toBe('pending');
    await showcase.decideSuggestion(mapId, owner, fix.id, 'approve', { text: 'Second.' });
    expect((await showcase.getShowcaseView(mapId, other)).chapters[0].body).toBe('First.\n\nSecond.');
    // The reader sees the outcome on their own suggestion.
    expect((await showcase.listSuggestions(mapId, reader)).map((s) => [s.id, s.status])).toEqual([[fix.id, 'approved']]);

    const mine = await showcase.createDive(mapId, ch.id, reader, { title: 'Mine', body: 'rough' });
    const keep = await showcase.createSuggestion(mapId, reader, { kind: 'keep-dive', diveId: mine.id });
    await expect(showcase.decideSuggestion(mapId, owner, keep.id, 'approve', { text: 'x' })).rejects.toBeInstanceOf(showcase.ShowcaseValidationError);
    await showcase.decideSuggestion(mapId, owner, keep.id, 'approve', { title: ' Why it rolls up ', body: 'Polished.' });
    expect((await showcase.getShowcaseView(mapId, other)).chapters[0].dives.map((d) => [d.title, d.body, d.state])).toEqual([
      ['Why it rolls up', 'Polished.', 'published'],
    ]);
  });

  it('the review: pending suggestions with what they change; asked-for dives by opens; private ones never shown or promoted', async () => {
    const ch = await showcase.createChapter(mapId, { title: 'Ch', body: 'First.\n\nSecond.' });
    await showcase.saveShowcase(mapId, owner, { status: 'published' });
    const quiet = await showcase.createDive(mapId, ch.id, reader, { title: 'Quiet', body: 'q' });
    const once = await showcase.createDive(mapId, ch.id, other, { title: 'Once', body: 'o' });
    const kept = await showcase.createDive(mapId, ch.id, reader, { title: 'Kept', body: 'k' });
    await showcase.markDiveOpened(mapId, once.id, other);
    await showcase.markDiveOpened(mapId, once.id, other);
    // A reader cannot count a dive they do not see.
    await expect(showcase.markDiveOpened(mapId, once.id, reader)).rejects.toBeInstanceOf(showcase.ShowcaseNotFoundError);
    const rejected = await showcase.createSuggestion(mapId, other, { kind: 'keep-dive', diveId: once.id });
    await showcase.decideSuggestion(mapId, owner, rejected.id, 'reject');
    const fix = await showcase.createSuggestion(mapId, reader, { kind: 'text-fix', chapterId: ch.id, paragraph: 0, text: 'Erst.' });
    const keep = await showcase.createSuggestion(mapId, reader, { kind: 'keep-dive', diveId: kept.id });

    const review = await showcase.getReview(mapId);
    expect(review.pending.map((p) => [p.suggestion.id, p.chapterTitle, p.current, p.dive?.title ?? null])).toEqual([
      [fix.id, 'Ch', 'First.', null],
      [keep.id, 'Ch', null, 'Kept'],
    ]);
    // The private "Quiet" is not listed.
    expect(review.dives.map((d) => [d.title, d.opens, d.state, d.chapterTitle])).toEqual([
      ['Once', 2, 'rejected', 'Ch'],
      ['Kept', 0, 'suggested', 'Ch'],
    ]);

    await expect(showcase.publishDive(mapId, quiet.id)).rejects.toBeInstanceOf(showcase.ShowcaseForbiddenError);
    await expect(showcase.publishDive(mapId, kept.id)).rejects.toBeInstanceOf(showcase.ShowcaseConflictError);
    await showcase.publishDive(mapId, once.id);
    expect((await showcase.getShowcaseView(mapId, reader)).chapters[0].dives.map((d) => d.title)).toEqual(['Quiet', 'Once', 'Kept']);
    expect((await showcase.getReview(mapId)).dives.map((d) => d.title)).toEqual(['Kept']);
    expect(await showcase.getReview(otherMap)).toEqual({ pending: [], dives: [] });
  });
});
