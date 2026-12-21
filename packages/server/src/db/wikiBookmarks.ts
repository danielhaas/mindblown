/**
 * Wiki bookmarks (Wiki bookmarks 2/3): a reader's saved wiki pages and
 * sections, per user and per map. A row with `user_id` NULL is a team
 * bookmark (3/3) — the map's "Start here" list, listed to everyone on the
 * map. Who may change which is decided in services/wikiBookmarks.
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

/** The map's team bookmarks, then the caller's own — each list in its order (position). */
export async function listWikiBookmarks(mapId: string, userId: string): Promise<WikiBookmark[]> {
  const rows = await db
    .select()
    .from(wikiBookmarks)
    .where(and(eq(wikiBookmarks.mapId, mapId), or(eq(wikiBookmarks.userId, userId), isNull(wikiBookmarks.userId))))
    .orderBy(asc(wikiBookmarks.position), asc(wikiBookmarks.createdAt));
  const team = (b: WikiBookmark) => (b.scope === 'team' ? 0 : 1);
  return rows.map((r) => toCore(r, userId)).sort((a, b) => team(a) - team(b));
}

export interface NewWikiBookmark {
  docPath: string;
  headingId: string | null;
  label: string;
}

/**
 * Add one at the end of the caller's own list (`mine`) or of the map's
 * team list (`team`). Bookmarking what is already in that list answers the
 * existing one (`created: false`).
 */
export async function addWikiBookmark(
  mapId: string,
  userId: string,
  input: NewWikiBookmark,
  scope: 'mine' | 'team' = 'mine',
): Promise<{ bookmark: WikiBookmark; created: boolean }> {
  const owner = scope === 'team' ? null : userId;
  const ownedBy = owner === null ? isNull(wikiBookmarks.userId) : eq(wikiBookmarks.userId, owner);
  const [last] = await db
    .select({ pos: max(wikiBookmarks.position) })
    .from(wikiBookmarks)
    .where(and(eq(wikiBookmarks.mapId, mapId), ownedBy));
  const [row] = await db
    .insert(wikiBookmarks)
    .values({ mapId, userId: owner, docPath: input.docPath, headingId: input.headingId, label: input.label, position: (last?.pos ?? 0) + 1, createdBy: userId })
    .onConflictDoNothing()
    .returning();
  if (row) return { bookmark: toCore(row, userId), created: true };
  const [existing] = await db
    .select()
    .from(wikiBookmarks)
    .where(
      and(
        eq(wikiBookmarks.mapId, mapId),
        ownedBy,
        eq(wikiBookmarks.docPath, input.docPath),
        input.headingId === null ? isNull(wikiBookmarks.headingId) : eq(wikiBookmarks.headingId, input.headingId),
      ),
    )
    .limit(1);
  if (!existing) throw new Error('Bookmark conflict without a matching row');
  return { bookmark: toCore(existing, userId), created: false };
}

/**
 * Whose bookmark this is: `{ userId: null }` for a team one, null when the
 * map has no such bookmark.
 */
export async function getWikiBookmarkOwner(mapId: string, bookmarkId: string): Promise<{ userId: string | null } | null> {
  const [row] = await db
    .select({ userId: wikiBookmarks.userId })
    .from(wikiBookmarks)
    .where(and(eq(wikiBookmarks.id, bookmarkId), eq(wikiBookmarks.mapId, mapId)))
    .limit(1);
  return row ?? null;
}

export async function deleteWikiBookmark(bookmarkId: string): Promise<void> {
  await db.delete(wikiBookmarks).where(eq(wikiBookmarks.id, bookmarkId));
}

/** Rename and/or move one; answers it as `userId` sees it. */
export async function updateWikiBookmark(bookmarkId: string, userId: string, patch: { label?: string; position?: number }): Promise<WikiBookmark> {
  const [row] = await db.update(wikiBookmarks).set(patch).where(eq(wikiBookmarks.id, bookmarkId)).returning();
  return toCore(row, userId);
}
