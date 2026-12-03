/**
 * Showcase storage (core showcase.ts): one showcase per map, its chapters,
 * their dives, and reader suggestions. Rows only — who may see or write
 * what lives in services/showcase.ts.
 */
import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type {
  Showcase,
  ShowcaseAudience,
  ShowcaseChangeRequest,
  ShowcaseChapter,
  ShowcaseChapterInput,
  ShowcaseChapterStatus,
  ShowcaseDive,
  ShowcaseDiveState,
  ShowcaseSource,
  ShowcaseStaleFlag,
  ShowcaseStatus,
  ShowcaseSuggestion,
  ShowcaseSuggestionKind,
  ShowcaseSuggestionStatus,
  ExternalLink,
} from '@mindblown/core';
import { ticketRef } from '@mindblown/core';
import { db } from './connection.js';
import { nodes, showcaseChangeRequests, showcaseChapters, showcaseDives, showcases, showcaseSuggestions } from './schema.js';

const iso = (d: Date | string | null): string | null => (d == null ? null : new Date(d).toISOString());

type ShowcaseRow = typeof showcases.$inferSelect;
type ChapterRow = typeof showcaseChapters.$inferSelect;
type DiveRow = typeof showcaseDives.$inferSelect;
type SuggestionRow = typeof showcaseSuggestions.$inferSelect;

function toShowcase(r: ShowcaseRow): Showcase {
  return {
    id: r.id,
    mapId: r.mapId,
    status: r.status as ShowcaseStatus,
    audiences: (r.audiences ?? []) as ShowcaseAudience[],
    sourceCommit: r.sourceCommit ?? null,
    openQuestions: (r.openQuestions ?? []) as string[],
    quick: r.quick ?? false,
    freshnessCheckedAt: iso(r.freshnessCheckedAt),
    freshnessMerge: r.freshnessMerge ?? null,
    publishedBy: r.publishedBy ?? null,
    publishedAt: iso(r.publishedAt),
    createdAt: iso(r.createdAt)!,
    updatedAt: iso(r.updatedAt)!,
  };
}

function toChapter(r: ChapterRow): ShowcaseChapter {
  return {
    id: r.id,
    showcaseId: r.showcaseId,
    position: r.position,
    title: r.title,
    readingMinutes: r.readingMinutes,
    body: r.body,
    example: r.example ?? null,
    sources: (r.sources ?? []) as ShowcaseSource[],
    status: r.status as ShowcaseChapterStatus,
    sourceCommit: r.sourceCommit ?? null,
    stale: (r.stale ?? null) as ShowcaseStaleFlag | null,
    diveTopics: (r.diveTopics ?? []) as string[],
    createdAt: iso(r.createdAt)!,
    updatedAt: iso(r.updatedAt)!,
  };
}

function toDive(r: DiveRow): ShowcaseDive {
  return {
    id: r.id,
    chapterId: r.chapterId,
    title: r.title,
    body: r.body,
    sources: (r.sources ?? []) as ShowcaseSource[],
    state: r.state as ShowcaseDiveState,
    createdBy: r.createdBy ?? null,
    opens: r.opens ?? 0,
    sourceCommit: r.sourceCommit ?? null,
    stale: (r.stale ?? null) as ShowcaseStaleFlag | null,
    reusedFrom: r.reusedFrom ?? null,
    createdAt: iso(r.createdAt)!,
    updatedAt: iso(r.updatedAt)!,
  };
}

function toSuggestion(r: SuggestionRow): ShowcaseSuggestion {
  return {
    id: r.id,
    showcaseId: r.showcaseId,
    kind: r.kind as ShowcaseSuggestionKind,
    chapterId: r.chapterId ?? null,
    paragraph: r.paragraph ?? null,
    diveId: r.diveId ?? null,
    text: r.text ?? null,
    suggestedBy: r.suggestedBy ?? null,
    status: r.status as ShowcaseSuggestionStatus,
    decidedBy: r.decidedBy ?? null,
    decidedAt: iso(r.decidedAt),
    createdAt: iso(r.createdAt)!,
  };
}

// ── Showcase ────────────────────────────────────────────────────

export async function getShowcase(mapId: string): Promise<Showcase | null> {
  const [r] = await db.select().from(showcases).where(eq(showcases.mapId, mapId)).limit(1);
  return r ? toShowcase(r) : null;
}

export interface ShowcaseFields {
  status?: ShowcaseStatus;
  audiences?: ShowcaseAudience[];
  sourceCommit?: string | null;
  openQuestions?: string[];
  freshnessCheckedAt?: Date | null;
  freshnessMerge?: string | null;
  publishedBy?: string | null;
  publishedAt?: Date | null;
}

/** Create the map's showcase or update it — one row per map. */
export async function upsertShowcase(mapId: string, fields: ShowcaseFields): Promise<Showcase> {
  const [r] = await db
    .insert(showcases)
    .values({ mapId, ...fields })
    .onConflictDoUpdate({ target: showcases.mapId, set: { ...fields, updatedAt: new Date() } })
    .returning();
  return toShowcase(r);
}

// ── Chapters ────────────────────────────────────────────────────

export async function listChapters(showcaseId: string): Promise<ShowcaseChapter[]> {
  const rows = await db
    .select()
    .from(showcaseChapters)
    .where(eq(showcaseChapters.showcaseId, showcaseId))
    .orderBy(asc(showcaseChapters.position), asc(showcaseChapters.createdAt));
  return rows.map(toChapter);
}

/** The chapter, when it belongs to this map's showcase; null otherwise. */
export async function getChapterOnMap(mapId: string, chapterId: string): Promise<ShowcaseChapter | null> {
  const [r] = await db
    .select({ chapter: showcaseChapters })
    .from(showcaseChapters)
    .innerJoin(showcases, eq(showcases.id, showcaseChapters.showcaseId))
    .where(and(eq(showcaseChapters.id, chapterId), eq(showcases.mapId, mapId)))
    .limit(1);
  return r ? toChapter(r.chapter) : null;
}

export async function insertChapter(showcaseId: string, input: ShowcaseChapterInput & { title: string; body: string; position: number }): Promise<ShowcaseChapter> {
  const [r] = await db.insert(showcaseChapters).values({ showcaseId, ...input }).returning();
  return toChapter(r);
}

export async function updateChapter(chapterId: string, patch: ShowcaseChapterInput): Promise<ShowcaseChapter | null> {
  const [r] = await db
    .update(showcaseChapters)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(showcaseChapters.id, chapterId))
    .returning();
  return r ? toChapter(r) : null;
}

export async function deleteChapter(chapterId: string): Promise<boolean> {
  const rows = await db.delete(showcaseChapters).where(eq(showcaseChapters.id, chapterId)).returning({ id: showcaseChapters.id });
  return rows.length > 0;
}

// ── Dives ───────────────────────────────────────────────────────

export async function listDives(chapterIds: string[]): Promise<ShowcaseDive[]> {
  if (chapterIds.length === 0) return [];
  const rows = await db
    .select()
    .from(showcaseDives)
    .where(inArray(showcaseDives.chapterId, chapterIds))
    .orderBy(asc(showcaseDives.createdAt));
  return rows.map(toDive);
}

/** The dive, when its chapter belongs to this map's showcase; null otherwise. */
export async function getDiveOnMap(mapId: string, diveId: string): Promise<ShowcaseDive | null> {
  const [r] = await db
    .select({ dive: showcaseDives })
    .from(showcaseDives)
    .innerJoin(showcaseChapters, eq(showcaseChapters.id, showcaseDives.chapterId))
    .innerJoin(showcases, eq(showcases.id, showcaseChapters.showcaseId))
    .where(and(eq(showcaseDives.id, diveId), eq(showcases.mapId, mapId)))
    .limit(1);
  return r ? toDive(r.dive) : null;
}

export async function insertDive(
  chapterId: string,
  input: { title: string; body: string; sources: ShowcaseSource[]; state: ShowcaseDiveState; createdBy: string | null; reusedFrom?: string | null },
): Promise<ShowcaseDive> {
  const [r] = await db.insert(showcaseDives).values({ chapterId, ...input }).returning();
  return toDive(r);
}

export async function setDiveState(
  diveId: string,
  state: ShowcaseDiveState,
  edits: { title?: string; body?: string } = {},
): Promise<void> {
  await db.update(showcaseDives).set({ ...edits, state, updatedAt: new Date() }).where(eq(showcaseDives.id, diveId));
}

/** A dive's body replaced (the owner approved the re-check's rewrite). */
export async function setDiveBody(diveId: string, body: string): Promise<void> {
  await db.update(showcaseDives).set({ body, updatedAt: new Date() }).where(eq(showcaseDives.id, diveId));
}

/** One more open of the dive (a reader opened it) — and of the dive it is a reused copy of, if any. */
export async function incrementDiveOpens(diveId: string, reusedFrom: string | null = null): Promise<void> {
  const ids = reusedFrom ? [diveId, reusedFrom] : [diveId];
  await db.update(showcaseDives).set({ opens: sql`${showcaseDives.opens} + 1` }).where(inArray(showcaseDives.id, ids));
}

// ── Suggestions ─────────────────────────────────────────────────

export async function listSuggestions(
  showcaseId: string,
  filter: { status?: ShowcaseSuggestionStatus; suggestedBy?: string } = {},
): Promise<ShowcaseSuggestion[]> {
  const where: SQL[] = [eq(showcaseSuggestions.showcaseId, showcaseId)];
  if (filter.status) where.push(eq(showcaseSuggestions.status, filter.status));
  if (filter.suggestedBy) where.push(eq(showcaseSuggestions.suggestedBy, filter.suggestedBy));
  const rows = await db
    .select()
    .from(showcaseSuggestions)
    .where(and(...where))
    .orderBy(asc(showcaseSuggestions.createdAt));
  return rows.map(toSuggestion);
}

export async function getSuggestion(showcaseId: string, suggestionId: string): Promise<ShowcaseSuggestion | null> {
  const [r] = await db
    .select()
    .from(showcaseSuggestions)
    .where(and(eq(showcaseSuggestions.id, suggestionId), eq(showcaseSuggestions.showcaseId, showcaseId)))
    .limit(1);
  return r ? toSuggestion(r) : null;
}

export async function insertSuggestion(input: {
  showcaseId: string;
  kind: ShowcaseSuggestionKind;
  chapterId: string | null;
  paragraph: number | null;
  diveId: string | null;
  text: string | null;
  suggestedBy: string | null;
}): Promise<ShowcaseSuggestion> {
  const [r] = await db.insert(showcaseSuggestions).values(input).returning();
  return toSuggestion(r);
}

/**
 * Decide a pending suggestion. Only a pending one moves, so two admins
 * deciding at once cannot both win: the loser gets null.
 */
export async function decideSuggestion(
  suggestionId: string,
  status: 'approved' | 'rejected',
  decidedBy: string | null,
): Promise<ShowcaseSuggestion | null> {
  const [r] = await db
    .update(showcaseSuggestions)
    .set({ status, decidedBy, decidedAt: new Date() })
    .where(and(eq(showcaseSuggestions.id, suggestionId), eq(showcaseSuggestions.status, 'pending')))
    .returning();
  return r ? toSuggestion(r) : null;
}

/** A pending suggestion on one of these maps, with the chapter and dive titles it names. */
export interface PendingShowcaseSuggestion {
  mapId: string;
  suggestion: ShowcaseSuggestion;
  chapterTitle: string | null;
  diveTitle: string | null;
}

/** Every pending suggestion on these maps' showcases, oldest first (waiting_on_humans, the daily mail). */
export async function listPendingSuggestionsForMaps(mapIds: string[]): Promise<PendingShowcaseSuggestion[]> {
  if (mapIds.length === 0) return [];
  const rows = await db
    .select({ mapId: showcases.mapId, suggestion: showcaseSuggestions, chapterTitle: showcaseChapters.title, diveTitle: showcaseDives.title })
    .from(showcaseSuggestions)
    .innerJoin(showcases, eq(showcases.id, showcaseSuggestions.showcaseId))
    .leftJoin(showcaseChapters, eq(showcaseChapters.id, showcaseSuggestions.chapterId))
    .leftJoin(showcaseDives, eq(showcaseDives.id, showcaseSuggestions.diveId))
    .where(and(inArray(showcases.mapId, mapIds), eq(showcaseSuggestions.status, 'pending')))
    .orderBy(asc(showcaseSuggestions.createdAt));
  return rows.map((r) => ({ mapId: r.mapId, suggestion: toSuggestion(r.suggestion), chapterTitle: r.chapterTitle ?? null, diveTitle: r.diveTitle ?? null }));
}

// ── Freshness (Showcase 10/12) ──────────────────────────────────

export type ShowcaseSectionKind = 'chapter' | 'dive';

/** A section's flag, and its confirmed commit when the flag is cleared. `commit` undefined = unchanged. */
export async function setSectionStale(kind: ShowcaseSectionKind, id: string, stale: ShowcaseStaleFlag | null, commit?: string | null): Promise<void> {
  const set = { stale, ...(commit !== undefined ? { sourceCommit: commit } : {}) };
  if (kind === 'chapter') await db.update(showcaseChapters).set(set).where(eq(showcaseChapters.id, id));
  else await db.update(showcaseDives).set(set).where(eq(showcaseDives.id, id));
}

/**
 * Claim one merge for the freshness check: the showcase's `freshnessMerge`
 * moves to it only when it is not there already — a webhook replay (or the
 * merge_pr path racing the webhook) gets false.
 */
export async function claimFreshnessMerge(showcaseId: string, mergeCommit: string): Promise<boolean> {
  const rows = await db
    .update(showcases)
    .set({ freshnessMerge: mergeCommit })
    .where(and(eq(showcases.id, showcaseId), sql`${showcases.freshnessMerge} IS DISTINCT FROM ${mergeCommit}`))
    .returning({ id: showcases.id });
  return rows.length > 0;
}

export async function markFreshnessChecked(showcaseId: string, at: Date): Promise<void> {
  await db.update(showcases).set({ freshnessCheckedAt: at }).where(eq(showcases.id, showcaseId));
}

// ── Change requests ("This is wrong", Showcase 8/12) ────────────

/** A change request with what the badge and the done check need of its ticket. */
export interface ChangeRequestRow {
  request: ShowcaseChangeRequest;
  /** The ticket is done (completed). */
  done: boolean;
  mergedPrNumber: number | null;
}

export async function insertChangeRequest(input: {
  showcaseId: string | null;
  chapterId: string | null;
  paragraph: number | null;
  diveId: string | null;
  /** A wiki paragraph (Wiki 4/5): the map, the page and the paragraph's text; no showcase. */
  mapId?: string | null;
  docPath?: string | null;
  quote?: string | null;
  nodeId: string;
  requestedBy: string | null;
}): Promise<string> {
  const [r] = await db.insert(showcaseChangeRequests).values(input).returning({ id: showcaseChangeRequests.id });
  return r.id;
}

/** The showcase's change requests whose ticket still exists (not deleted), oldest first. */
export async function listChangeRequests(showcaseId: string, opts: { open?: boolean } = {}): Promise<ChangeRequestRow[]> {
  return changeRequestRows(eq(showcaseChangeRequests.showcaseId, showcaseId), opts);
}

/** The map's change requests on wiki paragraphs (Wiki 4/5) whose ticket still exists, oldest first. */
export async function listDocChangeRequests(mapId: string, opts: { open?: boolean } = {}): Promise<ChangeRequestRow[]> {
  return changeRequestRows(and(eq(showcaseChangeRequests.mapId, mapId), sql`${showcaseChangeRequests.docPath} IS NOT NULL`)!, opts);
}

async function changeRequestRows(scope: SQL, opts: { open?: boolean }): Promise<ChangeRequestRow[]> {
  const rows = await db
    .select({
      r: showcaseChangeRequests,
      text: nodes.text,
      externalLinks: nodes.externalLinks,
      completedAt: nodes.completedAt,
    })
    .from(showcaseChangeRequests)
    .innerJoin(nodes, eq(nodes.id, showcaseChangeRequests.nodeId))
    .where(
      and(
        scope,
        sql`${nodes.deletedAt} IS NULL`,
        ...(opts.open ? [sql`${showcaseChangeRequests.doneAt} IS NULL`] : []),
      ),
    )
    .orderBy(asc(showcaseChangeRequests.createdAt));
  return rows.map(({ r, text, externalLinks, completedAt }) => {
    const links = (externalLinks ?? []) as ExternalLink[];
    const link = ticketRef(links);
    const mergedPrNumber = links.find((l) => typeof l.mergedPrNumber === 'number')?.mergedPrNumber ?? null;
    return {
      request: {
        id: r.id,
        showcaseId: r.showcaseId,
        chapterId: r.chapterId,
        paragraph: r.paragraph ?? null,
        diveId: r.diveId ?? null,
        docPath: r.docPath ?? null,
        quote: r.quote ?? null,
        nodeId: r.nodeId,
        requestedBy: r.requestedBy ?? null,
        createdAt: iso(r.createdAt)!,
        doneAt: iso(r.doneAt),
        ticket: { text, ref: link?.ref ?? null, url: link?.url ?? null },
      },
      done: completedAt != null,
      mergedPrNumber,
    };
  });
}

/** Mark a change request done — once: a second caller (two readers opening the showcase at once) gets false. */
export async function markChangeRequestDone(id: string, at: Date): Promise<boolean> {
  const rows = await db
    .update(showcaseChangeRequests)
    .set({ doneAt: at })
    .where(and(eq(showcaseChangeRequests.id, id), sql`${showcaseChangeRequests.doneAt} IS NULL`))
    .returning({ id: showcaseChangeRequests.id });
  return rows.length > 0;
}

// ── Draft import ────────────────────────────────────────────────

export interface DraftChapterRow {
  title: string;
  body: string;
  example: string | null;
  sources: ShowcaseSource[];
  readingMinutes: number;
  dives: Array<{ title: string; body: string; sources: ShowcaseSource[] }>;
  diveTopics: string[];
}

/**
 * Replace the map's showcase with an imported draft, in one transaction:
 * the showcase row becomes this draft, its old chapters go (their dives and
 * suggestions with them), the new chapters and their dives (published —
 * part of the draft) come in. Refuses (null) when the showcase is published.
 *
 * `quick` marks the quick version (Showcase 13); the fleet's import clears
 * it. `ifAbsent`: only when the map has no showcase yet (null otherwise) —
 * the quick version never replaces anything.
 */
export async function replaceWithDraft(
  mapId: string,
  fields: { audiences: ShowcaseAudience[]; sourceCommit: string | null; openQuestions: string[]; quick?: boolean },
  chapters: DraftChapterRow[],
  opts: { ifAbsent?: boolean } = {},
): Promise<Showcase | null> {
  return db.transaction(async (tx) => {
    const [current] = await tx.select().from(showcases).where(eq(showcases.mapId, mapId)).limit(1).for('update');
    if (current?.status === 'published') return null;
    if (current && opts.ifAbsent) return null;
    const set = { ...fields, quick: fields.quick ?? false, status: 'draft', publishedBy: null, publishedAt: null };
    // Two first opens at once: the insert that loses the race gets no row.
    const [row] = opts.ifAbsent
      ? await tx.insert(showcases).values({ mapId, ...set }).onConflictDoNothing({ target: showcases.mapId }).returning()
      : await tx
          .insert(showcases)
          .values({ mapId, ...set })
          .onConflictDoUpdate({ target: showcases.mapId, set: { ...set, updatedAt: new Date() } })
          .returning();
    if (!row) return null;
    await tx.delete(showcaseChapters).where(eq(showcaseChapters.showcaseId, row.id));
    for (const [position, c] of chapters.entries()) {
      const [chapter] = await tx
        .insert(showcaseChapters)
        .values({
          showcaseId: row.id,
          position,
          title: c.title,
          body: c.body,
          example: c.example,
          sources: c.sources,
          readingMinutes: c.readingMinutes,
          diveTopics: c.diveTopics,
          status: 'draft',
        })
        .returning({ id: showcaseChapters.id });
      if (c.dives.length > 0) {
        await tx.insert(showcaseDives).values(
          c.dives.map((d) => ({ chapterId: chapter.id, title: d.title, body: d.body, sources: d.sources, state: 'published', createdBy: null })),
        );
      }
    }
    return toShowcase(row);
  });
}
