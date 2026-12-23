/**
 * Wiki topics: a map's ordered topic list, the topic of each page by path,
 * and the suggestion that waits for a person. The rules (who may, which
 * names, which pages) are in services/wikiTopics. Every change of the list
 * runs under one lock per map, so two editors at once can't end with the
 * same topic twice or a mixed-up order.
 */
import { and, asc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { wikiTopicKey, type WikiTopic, type WikiTopicSuggestion } from '@mindblown/core';
import { db } from './connection.js';
import { maps, wikiBookmarks, wikiPageTopics, wikiTopics, wikiTopicSuggestions } from './schema.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function locked<T>(mapId: string, run: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`wiki-topics:${mapId}`}))`);
    return run(tx);
  });
}

function topicsOf(q: Tx | typeof db, mapId: string): Promise<WikiTopic[]> {
  return q
    .select({ id: wikiTopics.id, name: wikiTopics.name })
    .from(wikiTopics)
    .where(eq(wikiTopics.mapId, mapId))
    .orderBy(asc(wikiTopics.position), asc(wikiTopics.id));
}

export const listTopics = (mapId: string): Promise<WikiTopic[]> => topicsOf(db, mapId);

/** `topicId` null: a person took the topic away, or the AI found none that fits what `askedFor` stands for. */
export interface PageTopicRow {
  topicId: string | null;
  setBy: 'person' | 'ai';
  askedFor: string | null;
}

/** Path → what is stored for it — also paths that are not in the repo. No entry = nobody has looked at the page yet. */
export async function pageTopics(mapId: string): Promise<Map<string, PageTopicRow>> {
  const rows = await db
    .select({ path: wikiPageTopics.docPath, topicId: wikiPageTopics.topicId, setBy: wikiPageTopics.setBy, askedFor: wikiPageTopics.askedFor })
    .from(wikiPageTopics)
    .where(eq(wikiPageTopics.mapId, mapId));
  return new Map(rows.map(({ path, ...row }) => [path, row]));
}

const append = (tx: Tx, mapId: string, names: string[]) =>
  tx.insert(wikiTopics).values(
    names.map((name, i) => ({ mapId, name, position: sql`(SELECT COALESCE(MAX(position), 0) FROM wiki_topics WHERE map_id = ${mapId}) + ${i + 1}` })),
  );

/** `check` sees the list as it is under the lock and throws to refuse the change. */
export function addTopics(mapId: string, names: string[], check: (current: WikiTopic[]) => void): Promise<void> {
  return locked(mapId, async (tx) => {
    check(await topicsOf(tx, mapId));
    await append(tx, mapId, names);
  });
}

/** Rename and/or move to the 1-based `position` (past the end = last). */
export function updateTopic(mapId: string, topicId: string, patch: { name?: string; position?: number }, check: (current: WikiTopic[]) => void): Promise<void> {
  return locked(mapId, async (tx) => {
    const current = await topicsOf(tx, mapId);
    check(current);
    if (patch.name !== undefined) await tx.update(wikiTopics).set({ name: patch.name }).where(eq(wikiTopics.id, topicId));
    if (patch.position === undefined) return;
    const order = current.map((t) => t.id).filter((id) => id !== topicId);
    order.splice(patch.position - 1, 0, topicId);
    for (const [i, id] of order.entries()) await tx.update(wikiTopics).set({ position: i + 1 }).where(eq(wikiTopics.id, id));
  });
}

/** False when the map has no such topic. Its pages lose their topic (FK cascade), nothing else. */
export async function deleteTopic(mapId: string, topicId: string): Promise<boolean> {
  const gone = await db.delete(wikiTopics).where(and(eq(wikiTopics.id, topicId), eq(wikiTopics.mapId, mapId))).returning({ id: wikiTopics.id });
  return gone.length > 0;
}

/** A person's decision, "no topic" (null) included: the AI never changes it. */
export async function setPageTopic(mapId: string, docPath: string, topicId: string | null, q: Tx | typeof db = db): Promise<void> {
  const set = { topicId, setBy: 'person' as const, askedFor: null };
  await q
    .insert(wikiPageTopics)
    .values({ mapId, docPath, ...set })
    .onConflictDoUpdate({ target: [wikiPageTopics.mapId, wikiPageTopics.docPath], set });
}

/** Nothing is known about the page any more: it is new, and the AI may sort it. */
export async function forgetPageTopic(mapId: string, docPath: string): Promise<void> {
  await db.delete(wikiPageTopics).where(and(eq(wikiPageTopics.mapId, mapId), eq(wikiPageTopics.docPath, docPath)));
}

/**
 * What the AI found for pages without a topic. What a person decided while
 * it was thinking stays, and a topic deleted meanwhile is left out. Answers
 * how many pages got a topic.
 */
export function savePagesSortedByAi(mapId: string, pages: Array<{ path: string; topicId: string | null; askedFor: string }>): Promise<number> {
  return locked(mapId, async (tx) => {
    const there = new Set((await topicsOf(tx, mapId)).map((t) => t.id));
    let sorted = 0;
    for (const { path, topicId, askedFor } of pages) {
      if (topicId && !there.has(topicId)) continue;
      const set = { topicId, setBy: 'ai' as const, askedFor };
      const written = await tx
        .insert(wikiPageTopics)
        .values({ mapId, docPath: path, ...set })
        .onConflictDoUpdate({
          target: [wikiPageTopics.mapId, wikiPageTopics.docPath],
          set,
          setWhere: and(eq(wikiPageTopics.setBy, 'ai'), isNull(wikiPageTopics.topicId)),
        })
        .returning({ path: wikiPageTopics.docPath });
      if (topicId) sorted += written.length;
    }
    return sorted;
  });
}

/** Maps whose new pages the AI may sort: switched on, not archived, with a repo and at least one topic. */
export async function mapsToSort(): Promise<string[]> {
  const rows = await db
    .selectDistinct({ id: maps.id })
    .from(maps)
    .innerJoin(wikiTopics, eq(wikiTopics.mapId, maps.id))
    .where(and(eq(maps.aiSortWikiPages, true), isNull(maps.archivedAt), isNotNull(maps.githubRepoName)));
  return rows.map((r) => r.id);
}

/** How many entries the team's "Start here" list has. */
export const countStartHere = (mapId: string, q: Tx | typeof db = db): Promise<number> => q.$count(wikiBookmarks, and(eq(wikiBookmarks.mapId, mapId), isNull(wikiBookmarks.userId)));

// ── The suggestion ────────────────────────────────────────────────

export async function getSuggestion(mapId: string): Promise<WikiTopicSuggestion | null> {
  const [row] = await db.select().from(wikiTopicSuggestions).where(eq(wikiTopicSuggestions.mapId, mapId));
  if (!row) return null;
  return { id: row.id, topics: row.topics as string[], pages: row.pages as WikiTopicSuggestion['pages'], startHere: row.startHere as WikiTopicSuggestion['startHere'], createdAt: new Date(row.createdAt).toISOString() };
}

/** Takes the place of the map's earlier one. */
export async function saveSuggestion(mapId: string, s: Pick<WikiTopicSuggestion, 'topics' | 'pages' | 'startHere'>): Promise<void> {
  const set = { id: sql`gen_random_uuid()`, topics: s.topics, pages: s.pages, startHere: s.startHere, createdAt: new Date() };
  await db.insert(wikiTopicSuggestions).values({ mapId, ...set }).onConflictDoUpdate({ target: wikiTopicSuggestions.mapId, set });
}

/** False when one is there already: it stays. */
export async function saveSuggestionIfNone(mapId: string, s: Pick<WikiTopicSuggestion, 'topics' | 'pages'>): Promise<boolean> {
  const saved = await db.insert(wikiTopicSuggestions).values({ mapId, topics: s.topics, pages: s.pages }).onConflictDoNothing().returning({ id: wikiTopicSuggestions.id });
  return saved.length > 0;
}

const suggestionIs = (mapId: string, id: string) => and(eq(wikiTopicSuggestions.mapId, mapId), eq(wikiTopicSuggestions.id, id));

/** False when it is no longer the one that waits. */
export async function dropSuggestion(mapId: string, id: string): Promise<boolean> {
  return (await db.delete(wikiTopicSuggestions).where(suggestionIs(mapId, id)).returning({ id: wikiTopicSuggestions.id })).length > 0;
}

/**
 * What a person approved, all or nothing: topics the map doesn't have yet
 * go to the end of its list, each page gets its topic, the suggestion is
 * gone. A page the person took out of its suggested topic (null) stays
 * unsorted for good, one the AI had no topic for either is still open. The
 * "Start here" pages are pinned for the team, unless someone has pinned
 * something since: a person's list stays as it is.
 * False when it no longer waits — someone else decided on it.
 */
export function applySuggestion(
  mapId: string,
  id: string,
  approved: { topics: string[]; pages: Array<{ path: string; topic: string | null }>; startHere: Array<{ docPath: string; label: string }>; by: string },
  check: (current: WikiTopic[], added: string[]) => void,
): Promise<boolean> {
  return locked(mapId, async (tx) => {
    const taken = await tx.delete(wikiTopicSuggestions).where(suggestionIs(mapId, id)).returning({ pages: wikiTopicSuggestions.pages });
    if (taken.length === 0) return false;
    const suggested = new Set((taken[0].pages as WikiTopicSuggestion['pages']).filter((p) => p.topic !== null).map((p) => p.path));
    const sorted = await tx
      .select({ path: wikiPageTopics.docPath })
      .from(wikiPageTopics)
      .where(and(eq(wikiPageTopics.mapId, mapId), isNotNull(wikiPageTopics.topicId)));
    const hasTopic = new Set(sorted.map((r) => r.path));
    const current = await topicsOf(tx, mapId);
    const have = new Set(current.map((t) => wikiTopicKey(t.name)));
    const added = approved.topics.filter((name) => !have.has(wikiTopicKey(name)));
    check(current, added);
    if (added.length > 0) await append(tx, mapId, added);
    const ids = new Map((await topicsOf(tx, mapId)).map((t) => [wikiTopicKey(t.name), t.id]));
    for (const p of approved.pages) {
      const topicId = p.topic === null ? null : ids.get(wikiTopicKey(p.topic));
      if (topicId) await setPageTopic(mapId, p.path, topicId, tx);
      // Sorted by someone else since: that stays.
      else if (topicId === null && suggested.has(p.path) && !hasTopic.has(p.path)) await setPageTopic(mapId, p.path, null, tx);
    }
    if (approved.startHere.length > 0 && (await countStartHere(mapId, tx)) === 0) {
      await tx
        .insert(wikiBookmarks)
        .values(approved.startHere.map((p, n) => ({ mapId, userId: null, ...p, position: n + 1, createdBy: approved.by })))
        .onConflictDoNothing();
    }
    return true;
  });
}
