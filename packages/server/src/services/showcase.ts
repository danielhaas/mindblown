/**
 * Showcase rules (core showcase.ts) over db/showcase.ts.
 *
 * The routes check the level each action needs on the map (view to read,
 * edit for a private dive or a suggestion, admin to publish, edit chapters
 * and decide). What they cannot see from the URL lives here: which dives a
 * reader sees (canSeeDive), that only a dive's creator may ask to keep it,
 * and what deciding a suggestion does to the dive or the chapter.
 *
 * Deciding is for a person in the UI: there is no MCP tool for it.
 */
import {
  canSeeDive,
  normaliseDiveTitle,
  replaceShowcaseParagraph,
  validateDiveTopic,
  showcaseParagraphs,
  validateShowcaseChapterInput,
  validateShowcaseDecisionInput,
  validateShowcaseDiveInput,
  validateShowcaseSettingsInput,
  validateShowcaseSuggestionInput,
  type Showcase,
  type ShowcaseChapter,
  type ShowcaseChapterInput,
  type ShowcaseDive,
  type ShowcaseDiveInput,
  type ShowcaseDiveOpenResult,
  type ShowcaseReview,
  type ShowcaseSettingsInput,
  type ShowcaseSource,
  type ShowcaseSuggestion,
  type ShowcaseSuggestionInput,
  type ShowcaseSuggestionStatus,
  type ShowcaseView,
  SHOWCASE_SUGGESTION_STATUSES,
} from '@mindblown/core';
import * as showcaseDb from '../db/showcase.js';
import * as permDb from '../db/permissions.js';
import { settleChangeRequests } from './showcaseWrong.js';
import { readerGateForMap } from './repoDocs.js';

export class ShowcaseValidationError extends Error {}
export class ShowcaseNotFoundError extends Error {}
export class ShowcaseForbiddenError extends Error {}
export class ShowcaseConflictError extends Error {}

async function isAdmin(mapId: string, userId: string | null): Promise<boolean> {
  if (!userId) return false;
  return permDb.hasPermission(await permDb.getPermission(mapId, userId), 'admin');
}

function check(error: string | null): void {
  if (error) throw new ShowcaseValidationError(error);
}

async function requireShowcase(mapId: string): Promise<Showcase> {
  const showcase = await showcaseDb.getShowcase(mapId);
  if (!showcase) throw new ShowcaseNotFoundError(`Map ${mapId} has no showcase`);
  return showcase;
}

async function requireChapter(mapId: string, chapterId: string): Promise<ShowcaseChapter> {
  const chapter = await showcaseDb.getChapterOnMap(mapId, chapterId);
  if (!chapter) throw new ShowcaseNotFoundError(`Chapter ${chapterId} not found`);
  return chapter;
}

/**
 * For a viewer below edit: the sources ("Where this lives", a dive's
 * "Sources") without the ones hidden from readers — left out, not blanked:
 * a reader is neither pointed at a hidden path nor shown an empty entry.
 * Null for edit and admin, who see them all.
 */
async function readerRedactor(mapId: string, userId: string | null): Promise<((sources: ShowcaseSource[]) => Promise<ShowcaseSource[]>) | null> {
  const gate = await readerGateForMap(mapId, userId);
  if (!gate.reader) return null;
  return async (sources) => {
    const hidden = await Promise.all(sources.map((s) => gate.hiddenReason(s.path.trim().replace(/^\.?\/+/, ''))));
    return sources.filter((s, i) => s.path.trim() && !hidden[i]);
  };
}

/** The showcase as this reader sees it: every chapter, the dives canSeeDive lets through. A draft only for admins. */
export async function getShowcaseView(mapId: string, userId: string | null): Promise<ShowcaseView> {
  const showcase = await showcaseDb.getShowcase(mapId);
  if (!showcase) return { showcase: null, chapters: [] };
  const admin = await isAdmin(mapId, userId);
  // A draft is the owner's work in progress: only map admins see it.
  if (showcase.status !== 'published' && !admin) return { showcase: null, chapters: [] };
  // "This is wrong" tickets (Showcase 8/12): open ones badge their paragraph; a done one flags its section first.
  const { open: changeRequests } = await settleChangeRequests(mapId, showcase.id);
  const chapters = await showcaseDb.listChapters(showcase.id);
  const dives = await showcaseDb.listDives(chapters.map((c) => c.id));
  const visible = dives.filter((d) => canSeeDive(d, userId, admin));
  // What readers may see (Onboarding 2/6): a source hidden from readers is left out.
  const redact = admin ? null : await readerRedactor(mapId, userId);
  const view = (sources: ShowcaseSource[]) => (redact ? redact(sources) : Promise.resolve(sources));
  return {
    showcase,
    chapters: await Promise.all(
      chapters.map(async (c) => ({
        ...c,
        sources: await view(c.sources),
        dives: await Promise.all(visible.filter((d) => d.chapterId === c.id).map(async (d) => ({ ...d, sources: await view(d.sources) }))),
      })),
    ),
    // A badge on a dive the reader cannot see would name what they cannot read.
    changeRequests: changeRequests.filter((r) => !r.diveId || visible.some((d) => d.id === r.diveId)),
  };
}

/** Create or update the map's showcase (admin). Publishing records who and when; back to draft clears it. */
export async function saveShowcase(mapId: string, userId: string | null, input: ShowcaseSettingsInput): Promise<Showcase> {
  check(validateShowcaseSettingsInput(input));
  const fields: showcaseDb.ShowcaseFields = {};
  if (input.audiences !== undefined) fields.audiences = input.audiences;
  if (input.sourceCommit !== undefined) fields.sourceCommit = input.sourceCommit;
  if (input.status !== undefined) {
    const current = await showcaseDb.getShowcase(mapId);
    fields.status = input.status;
    if (input.status === 'published' && current?.status !== 'published') {
      fields.publishedBy = userId;
      fields.publishedAt = new Date();
    } else if (input.status === 'draft') {
      fields.publishedBy = null;
      fields.publishedAt = null;
    }
  }
  return showcaseDb.upsertShowcase(mapId, fields);
}

function chapterFields(input: ShowcaseChapterInput): ShowcaseChapterInput {
  const out: ShowcaseChapterInput = {};
  for (const key of ['title', 'position', 'readingMinutes', 'body', 'example', 'sources', 'status', 'diveTopics'] as const) {
    if (input[key] !== undefined) (out as Record<string, unknown>)[key] = input[key];
  }
  return out;
}

/** Add a chapter (admin); the map gets a draft showcase if it has none. No position = after the last. */
export async function createChapter(mapId: string, input: ShowcaseChapterInput): Promise<ShowcaseChapter> {
  check(validateShowcaseChapterInput(input, true));
  const showcase = (await showcaseDb.getShowcase(mapId)) ?? (await showcaseDb.upsertShowcase(mapId, {}));
  const fields = chapterFields(input);
  const position = fields.position ?? (await showcaseDb.listChapters(showcase.id)).length;
  return showcaseDb.insertChapter(showcase.id, { ...fields, title: fields.title!.trim(), body: fields.body!, position });
}

export async function updateChapter(mapId: string, chapterId: string, input: ShowcaseChapterInput): Promise<ShowcaseChapter> {
  check(validateShowcaseChapterInput(input, false));
  await requireChapter(mapId, chapterId);
  const fields = chapterFields(input);
  if (fields.title !== undefined) fields.title = fields.title.trim();
  const updated = await showcaseDb.updateChapter(chapterId, fields);
  if (!updated) throw new ShowcaseNotFoundError(`Chapter ${chapterId} not found`);
  return updated;
}

export async function deleteChapter(mapId: string, chapterId: string): Promise<void> {
  await requireChapter(mapId, chapterId);
  await showcaseDb.deleteChapter(chapterId);
}

/**
 * A dive on a chapter (edit). A reader's dive is private — only they see
 * it. A map admin may add one straight into the showcase (`published`).
 */
export async function createDive(
  mapId: string,
  chapterId: string,
  userId: string | null,
  input: ShowcaseDiveInput & { state?: 'private' | 'published' },
): Promise<ShowcaseDive> {
  check(validateShowcaseDiveInput(input));
  if (input.state !== undefined && input.state !== 'private' && input.state !== 'published') {
    throw new ShowcaseValidationError('a new dive is private or published');
  }
  await requireChapter(mapId, chapterId);
  if (input.state === 'published' && !(await isAdmin(mapId, userId))) {
    throw new ShowcaseForbiddenError('Only a map admin adds a dive to the showcase; ask to keep yours instead');
  }
  return showcaseDb.insertDive(chapterId, {
    title: input.title.trim(),
    body: input.body,
    sources: input.sources ?? [],
    state: input.state ?? 'private',
    createdBy: userId,
  });
}

/**
 * "Dive in more" (Showcase 7/12): a reader opens a topic on a chapter — a
 * suggested one or one they typed. Matched on the chapter and the
 * normalised title (normaliseDiveTitle), the first that fits wins:
 *   1. the topic is in the showcase (published) → that dive;
 *   2. the reader built it before (any state) → theirs again;
 *   3. another reader built it AND offered it to the owner (keep-dive →
 *      state 'suggested') → a private copy for this reader, pointing at the
 *      original (reusedFrom) — not built again, and the original's open
 *      count grows with every reader who opens it. A dive its reader kept
 *      private (or the owner rejected) is never handed to anyone else;
 *   4. nobody did → `dive: null`: the reader's AI builds it, then saves it
 *      as their private dive (POST …/dives).
 * Every hit counts as one open.
 */
export async function openDiveTopic(mapId: string, chapterId: string, userId: string | null, title: unknown): Promise<ShowcaseDiveOpenResult> {
  check(validateDiveTopic(title));
  await requireChapter(mapId, chapterId);
  const key = normaliseDiveTitle(title as string);
  const same = (await showcaseDb.listDives([chapterId])).filter((d) => normaliseDiveTitle(d.title) === key && d.body.trim());

  const published = same.find((d) => d.state === 'published');
  const own = userId ? same.find((d) => d.createdBy === userId) : undefined;
  const hit = published ? { dive: published, via: 'published' as const } : own ? { dive: own, via: 'own' as const } : null;
  if (hit) {
    await showcaseDb.incrementDiveOpens(hit.dive.id, hit.dive.reusedFrom);
    return { dive: { ...hit.dive, opens: hit.dive.opens + 1 }, via: hit.via };
  }

  // Another reader's, only one they offered (suggested); copy the original, so its count holds every reader.
  const origin = same.find((d) => d.reusedFrom === null && d.state === 'suggested');
  if (!origin) return { dive: null, via: null };
  const copy = await showcaseDb.insertDive(chapterId, {
    title: origin.title,
    body: origin.body,
    sources: origin.sources,
    state: 'private',
    createdBy: userId,
    reusedFrom: origin.id,
  });
  await showcaseDb.incrementDiveOpens(copy.id, origin.id);
  return { dive: { ...copy, opens: 1 }, via: 'reused' };
}

/** The suggestions this reader may see: all of them for an admin, their own otherwise. */
export async function listSuggestions(
  mapId: string,
  userId: string | null,
  filter: { status?: string } = {},
): Promise<ShowcaseSuggestion[]> {
  if (filter.status !== undefined && !SHOWCASE_SUGGESTION_STATUSES.includes(filter.status as ShowcaseSuggestionStatus)) {
    throw new ShowcaseValidationError(`status is one of ${SHOWCASE_SUGGESTION_STATUSES.join(', ')}`);
  }
  const showcase = await showcaseDb.getShowcase(mapId);
  if (!showcase) return [];
  if (!userId) return [];
  const admin = await isAdmin(mapId, userId);
  return showcaseDb.listSuggestions(showcase.id, {
    status: filter.status as ShowcaseSuggestionStatus | undefined,
    suggestedBy: admin ? undefined : userId,
  });
}

/**
 * A reader's suggestion (edit). keep-dive: their own private dive, which
 * now waits for the owner (`suggested`). text-fix: new text for one
 * paragraph of a chapter (or the whole body when no paragraph is named).
 */
export async function createSuggestion(mapId: string, userId: string | null, input: ShowcaseSuggestionInput): Promise<ShowcaseSuggestion> {
  check(validateShowcaseSuggestionInput(input));
  const showcase = await requireShowcase(mapId);
  if (input.kind === 'keep-dive') {
    const dive = await showcaseDb.getDiveOnMap(mapId, input.diveId);
    if (!dive || !canSeeDive(dive, userId, false)) throw new ShowcaseNotFoundError(`Dive ${input.diveId} not found`);
    if (dive.createdBy !== userId) throw new ShowcaseForbiddenError('Only the reader who built a dive asks to keep it');
    if (dive.state !== 'private') throw new ShowcaseConflictError(`Dive ${dive.id} is ${dive.state}, not private`);
    await showcaseDb.setDiveState(dive.id, 'suggested');
    return showcaseDb.insertSuggestion({
      showcaseId: showcase.id,
      kind: 'keep-dive',
      chapterId: dive.chapterId,
      paragraph: null,
      diveId: dive.id,
      text: null,
      suggestedBy: userId,
    });
  }
  const chapter = await requireChapter(mapId, input.chapterId);
  const paragraph = input.paragraph ?? null;
  if (paragraph !== null && paragraph >= showcaseParagraphs(chapter.body).length) {
    throw new ShowcaseValidationError(`Chapter ${chapter.id} has no paragraph ${paragraph}`);
  }
  return showcaseDb.insertSuggestion({
    showcaseId: showcase.id,
    kind: 'text-fix',
    chapterId: chapter.id,
    paragraph,
    diveId: null,
    text: input.text,
    suggestedBy: userId,
  });
}

/**
 * Approve or reject a pending suggestion (admin, a person in the UI).
 * keep-dive: the dive becomes published or rejected. text-fix approved:
 * the paragraph (or body) takes the proposed text. `edits` = approve with
 * the owner's changes: a text fix's `text`, a kept dive's `title` / `body`.
 * A suggestion already decided, or a paragraph that no longer exists, is a
 * conflict.
 */
export async function decideSuggestion(
  mapId: string,
  userId: string | null,
  suggestionId: string,
  decision: unknown,
  edits: { text?: unknown; title?: unknown; body?: unknown } = {},
): Promise<ShowcaseSuggestion> {
  if (decision !== 'approve' && decision !== 'reject') throw new ShowcaseValidationError('decision is approve or reject');
  const showcase = await requireShowcase(mapId);
  const suggestion = await showcaseDb.getSuggestion(showcase.id, suggestionId);
  if (!suggestion) throw new ShowcaseNotFoundError(`Suggestion ${suggestionId} not found`);
  const input = { decision, text: edits.text, title: edits.title, body: edits.body };
  check(validateShowcaseDecisionInput(input, suggestion.kind));
  if (suggestion.status !== 'pending') throw new ShowcaseConflictError(`Suggestion ${suggestionId} is already ${suggestion.status}`);

  let newBody: { chapterId: string; body: string } | null = null;
  let newDiveBody: { diveId: string; body: string } | null = null;
  if (decision === 'approve' && suggestion.kind === 'text-fix' && suggestion.diveId) {
    // The re-check's rewrite of a dive (Showcase 10/12): the dive's body takes the text.
    const dive = await showcaseDb.getDiveOnMap(mapId, suggestion.diveId);
    if (!dive) throw new ShowcaseConflictError(`Dive ${suggestion.diveId} is gone`);
    newDiveBody = { diveId: dive.id, body: (input.text as string | undefined) ?? suggestion.text ?? '' };
  } else if (decision === 'approve' && suggestion.kind === 'text-fix' && suggestion.chapterId) {
    const chapter = await requireChapter(mapId, suggestion.chapterId);
    const text = (input.text as string | undefined) ?? suggestion.text ?? '';
    const body = suggestion.paragraph === null ? text : replaceShowcaseParagraph(chapter.body, suggestion.paragraph, text);
    if (body === null) throw new ShowcaseConflictError(`Chapter ${chapter.id} no longer has paragraph ${suggestion.paragraph}`);
    newBody = { chapterId: chapter.id, body };
  }

  const decided = await showcaseDb.decideSuggestion(suggestion.id, decision === 'approve' ? 'approved' : 'rejected', userId);
  if (!decided) throw new ShowcaseConflictError(`Suggestion ${suggestionId} was decided meanwhile`);
  if (suggestion.kind === 'keep-dive' && suggestion.diveId) {
    const diveEdits: { title?: string; body?: string } = {};
    if (decision === 'approve' && typeof input.title === 'string') diveEdits.title = input.title.trim();
    if (decision === 'approve' && typeof input.body === 'string') diveEdits.body = input.body;
    await showcaseDb.setDiveState(suggestion.diveId, decision === 'approve' ? 'published' : 'rejected', diveEdits);
  }
  if (newBody) await showcaseDb.updateChapter(newBody.chapterId, { body: newBody.body });
  if (newDiveBody) await showcaseDb.setDiveBody(newDiveBody.diveId, newDiveBody.body);
  await clearFlagOfSuggestion(mapId, decided);
  return decided;
}

/**
 * The owner decided the re-check's rewrite: approved (the text is new) or
 * rejected (the owner says it still holds) — either way the section is
 * current again, confirmed at the merge that flagged it.
 */
async function clearFlagOfSuggestion(mapId: string, suggestion: ShowcaseSuggestion): Promise<void> {
  if (suggestion.kind !== 'text-fix') return;
  const section = suggestion.diveId
    ? await showcaseDb.getDiveOnMap(mapId, suggestion.diveId)
    : suggestion.chapterId
      ? await showcaseDb.getChapterOnMap(mapId, suggestion.chapterId)
      : null;
  if (!section?.stale || section.stale.suggestionId !== suggestion.id) return;
  await showcaseDb.setSectionStale(suggestion.diveId ? 'dive' : 'chapter', section.id, null, section.stale.mergeCommit ?? section.sourceCommit);
}

/**
 * The owner checked a flagged section and it still holds (admin): the
 * flag goes, the section is confirmed at the merge that flagged it. A
 * rewrite waiting for it stays in the review list.
 */
export async function markSectionFresh(mapId: string, kind: unknown, sectionId: string): Promise<void> {
  if (kind !== 'chapter' && kind !== 'dive') throw new ShowcaseValidationError('kind is chapter or dive');
  const section = kind === 'dive' ? await showcaseDb.getDiveOnMap(mapId, sectionId) : await showcaseDb.getChapterOnMap(mapId, sectionId);
  if (!section) throw new ShowcaseNotFoundError(`${kind === 'dive' ? 'Dive' : 'Chapter'} ${sectionId} not found`);
  if (!section.stale) return;
  await showcaseDb.setSectionStale(kind, section.id, null, section.stale.mergeCommit ?? section.sourceCommit);
}

/**
 * What waits for the owner (admin): each pending suggestion with what it
 * changes — the paragraph (or body) a text fix replaces, the dive a
 * keep-dive publishes — and every reader's private or suggested dive with
 * how often it was opened, most opened first. Readers' private dives are
 * not shown (they stay private until the reader asks to keep one).
 */
export async function getReview(mapId: string): Promise<ShowcaseReview> {
  const showcase = await showcaseDb.getShowcase(mapId);
  if (!showcase) return { pending: [], dives: [] };
  const [chapters, pending] = await Promise.all([
    showcaseDb.listChapters(showcase.id),
    showcaseDb.listSuggestions(showcase.id, { status: 'pending' }),
  ]);
  const dives = await showcaseDb.listDives(chapters.map((c) => c.id));
  const chapterById = new Map(chapters.map((c) => [c.id, c]));
  const diveById = new Map(dives.map((d) => [d.id, d]));
  return {
    pending: pending.map((suggestion) => {
      const chapter = suggestion.chapterId ? chapterById.get(suggestion.chapterId) ?? null : null;
      let current: string | null = null;
      if (suggestion.kind === 'text-fix' && suggestion.diveId) {
        current = diveById.get(suggestion.diveId)?.body ?? null;
      } else if (chapter && suggestion.kind === 'text-fix') {
        current = suggestion.paragraph === null ? chapter.body : showcaseParagraphs(chapter.body)[suggestion.paragraph] ?? null;
      }
      const dive = suggestion.diveId ? diveById.get(suggestion.diveId) ?? null : null;
      const flag = (suggestion.diveId ? dive : chapter)?.stale ?? null;
      return {
        suggestion,
        chapterTitle: chapter?.title ?? null,
        current,
        dive,
        stale: flag?.suggestionId === suggestion.id ? flag : null,
      };
    }),
    // A private dive is the reader's own: never listed, never promoted
    // unless they ask to keep it (then it is a pending keep-dive above).
    // Listed: the dives a reader asked to keep (suggested) or that were
    // rejected once — the owner may reconsider those.
    dives: dives
      .filter((d) => d.state === 'suggested' || d.state === 'rejected')
      .map((d) => ({ ...d, chapterTitle: chapterById.get(d.chapterId)?.title ?? '' }))
      .sort((a, b) => b.opens - a.opens || a.createdAt.localeCompare(b.createdAt)),
  };
}

/** A reader opened a dive they may see: count it. */
export async function markDiveOpened(mapId: string, diveId: string, userId: string | null): Promise<void> {
  const dive = await showcaseDb.getDiveOnMap(mapId, diveId);
  if (!dive || !canSeeDive(dive, userId, await isAdmin(mapId, userId))) throw new ShowcaseNotFoundError(`Dive ${diveId} not found`);
  await showcaseDb.incrementDiveOpens(dive.id, dive.reusedFrom);
}

/**
 * Promote a dive into the showcase (admin): a rejected one — its reader
 * once asked to keep it — becomes published. A suggested one is decided
 * through its suggestion; a private one stays its reader's until they ask.
 */
export async function publishDive(mapId: string, diveId: string): Promise<void> {
  const dive = await showcaseDb.getDiveOnMap(mapId, diveId);
  if (!dive) throw new ShowcaseNotFoundError(`Dive ${diveId} not found`);
  if (dive.state === 'private') throw new ShowcaseForbiddenError(`Dive ${diveId} is a reader's private dive; it joins the showcase only when they ask to keep it`);
  if (dive.state === 'suggested') throw new ShowcaseConflictError(`Dive ${diveId} waits as a suggestion; approve that instead`);
  if (dive.state === 'published') return;
  await showcaseDb.setDiveState(dive.id, 'published');
}
