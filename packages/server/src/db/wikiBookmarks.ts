/**
 * Wiki bookmarks (Wiki bookmarks 2/3): a reader's saved wiki pages and
 * sections, per user and per map. A row with `user_id` NULL is a team
 * bookmark (3/3) — listed to everyone on the map, never removable here.
 */
import { and, asc, eq, isNull, max, or } from 'drizzle-orm';
import type { WikiBookmark } from '@mindblown/core';
import { db } from './connection.js';
import { wikiBookmarks } from './schema.js';

type Row = typeof wikiBookmarks.$inferSelect;

function toCore(r: Row, userId: string): WikiBookmark {
  return {
    id: r.id,
    mapId: r.mapId,
    scope: r.userId === userId ? 'mine' : 'team',
    docPath: r.docPath,
    headingId: r.headingId,
    label: r.label,
    position: r.position,
    createdBy: r.createdBy,
    createdAt: new Date(r.createdAt).toISOString(),
  };
}

/** The caller's own bookmarks on the map and the team ones, in list order. */
export async function listWikiBookmarks(mapId: string, userId: string): Promise<WikiBookmark[]> {
  const rows = await db
    .select()
    .from(wikiBookmarks)
    .where(and(eq(wikiBookmarks.mapId, mapId), or(eq(wikiBookmarks.userId, userId), isNull(wikiBookmarks.userId))))
    .orderBy(asc(wikiBookmarks.position), asc(wikiBookmarks.createdAt));
  return rows.map((r) => toCore(r, userId));
}

export interface NewWikiBookmark {
  docPath: string;
  headingId: string | null;
  label: string;
}

/**
 * Add one to the caller's own list, at the end. Bookmarking what is
 * already bookmarked answers the existing one (`created: false`).
 */
export async function addWikiBookmark(mapId: string, userId: string, input: NewWikiBookmark): Promise<{ bookmark: WikiBookmark; created: boolean }> {
  const [last] = await db
    .select({ pos: max(wikiBookmarks.position) })
    .from(wikiBookmarks)
    .where(and(eq(wikiBookmarks.mapId, mapId), eq(wikiBookmarks.userId, userId)));
  const [row] = await db
    .insert(wikiBookmarks)
    .values({ mapId, userId, docPath: input.docPath, headingId: input.headingId, label: input.label, position: (last?.pos ?? 0) + 1, createdBy: userId })
    .onConflictDoNothing()
    .returning();
  if (row) return { bookmark: toCore(row, userId), created: true };
  const [existing] = await db
    .select()
    .from(wikiBookmarks)
    .where(
      and(
        eq(wikiBookmarks.mapId, mapId),
        eq(wikiBookmarks.userId, userId),
        eq(wikiBookmarks.docPath, input.docPath),
        input.headingId === null ? isNull(wikiBookmarks.headingId) : eq(wikiBookmarks.headingId, input.headingId),
      ),
    )
    .limit(1);
  if (!existing) throw new Error('Bookmark conflict without a matching row');
  return { bookmark: toCore(existing, userId), created: false };
}

/**
 * Remove one of the caller's own. `not_found` for no such bookmark on the
 * map (someone else's own included); `not_yours` for a team bookmark.
 */
export async function removeWikiBookmark(mapId: string, userId: string, bookmarkId: string): Promise<'removed' | 'not_found' | 'not_yours'> {
  const [row] = await db
    .select({ userId: wikiBookmarks.userId })
    .from(wikiBookmarks)
    .where(and(eq(wikiBookmarks.id, bookmarkId), eq(wikiBookmarks.mapId, mapId)))
    .limit(1);
  // Someone else's own bookmark does not exist for this caller.
  if (!row || (row.userId !== null && row.userId !== userId)) return 'not_found';
  if (row.userId !== userId) return 'not_yours';
  await db.delete(wikiBookmarks).where(eq(wikiBookmarks.id, bookmarkId));
  return 'removed';
}
