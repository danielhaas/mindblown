/**
 * Wiki topics: a map's ordered topic list, the topic of each page by path,
 * and the suggestion that waits for a person. The rules (who may, which
 * names, which pages) are in services/wikiTopics. Every change of the list
 * runs under one lock per map, so two editors at once can't end with the
 * same topic twice or a mixed-up order.
 */
import { and, asc, eq, sql } from 'drizzle-orm';
import { wikiTopicKey, type WikiTopic, type WikiTopicSuggestion } from '@mindblown/core';
import { db } from './connection.js';
import { wikiPageTopics, wikiTopics, wikiTopicSuggestions } from './schema.js';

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

/** Path → topic id, for every path that has one — also paths that are not in the repo. */
export async function pageTopics(mapId: string): Promise<Map<string, string>> {
  const rows = await db.select({ path: wikiPageTopics.docPath, topicId: wikiPageTopics.topicId }).from(wikiPageTopics).where(eq(wikiPageTopics.mapId, mapId));
  return new Map(rows.map((r) => [r.path, r.topicId]));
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

async function writePageTopic(q: Tx | typeof db, mapId: string, docPath: string, topicId: string): Promise<void> {
  await q
    .insert(wikiPageTopics)
    .values({ mapId, docPath, topicId })
    .onConflictDoUpdate({ target: [wikiPageTopics.mapId, wikiPageTopics.docPath], set: { topicId } });
}

export async function setPageTopic(mapId: string, docPath: string, topicId: string | null): Promise<void> {
  if (topicId) await writePageTopic(db, mapId, docPath, topicId);
  else await db.delete(wikiPageTopics).where(and(eq(wikiPageTopics.mapId, mapId), eq(wikiPageTopics.docPath, docPath)));
}

// ── The suggestion ────────────────────────────────────────────────

export async function getSuggestion(mapId: string): Promise<WikiTopicSuggestion | null> {
  const [row] = await db.select().from(wikiTopicSuggestions).where(eq(wikiTopicSuggestions.mapId, mapId));
  if (!row) return null;
  return { id: row.id, topics: row.topics as string[], pages: row.pages as WikiTopicSuggestion['pages'], createdAt: new Date(row.createdAt).toISOString() };
}

/** Takes the place of the map's earlier one. */
export async function saveSuggestion(mapId: string, s: Pick<WikiTopicSuggestion, 'topics' | 'pages'>): Promise<void> {
  const set = { id: sql`gen_random_uuid()`, topics: s.topics, pages: s.pages, createdAt: new Date() };
  await db.insert(wikiTopicSuggestions).values({ mapId, ...set }).onConflictDoUpdate({ target: wikiTopicSuggestions.mapId, set });
}

const suggestionIs = (mapId: string, id: string) => and(eq(wikiTopicSuggestions.mapId, mapId), eq(wikiTopicSuggestions.id, id));

/** False when it is no longer the one that waits. */
export async function dropSuggestion(mapId: string, id: string): Promise<boolean> {
  return (await db.delete(wikiTopicSuggestions).where(suggestionIs(mapId, id)).returning({ id: wikiTopicSuggestions.id })).length > 0;
}

/**
 * What a person approved, all or nothing: topics the map doesn't have yet
 * go to the end of its list, each page gets its topic, the suggestion is
 * gone. False when it no longer waits — someone else decided on it.
 */
export function applySuggestion(
  mapId: string,
  id: string,
  approved: { topics: string[]; pages: Array<{ path: string; topic: string }> },
  check: (current: WikiTopic[], added: string[]) => void,
): Promise<boolean> {
  return locked(mapId, async (tx) => {
    const taken = await tx.delete(wikiTopicSuggestions).where(suggestionIs(mapId, id)).returning({ id: wikiTopicSuggestions.id });
    if (taken.length === 0) return false;
    const current = await topicsOf(tx, mapId);
    const have = new Set(current.map((t) => wikiTopicKey(t.name)));
    const added = approved.topics.filter((name) => !have.has(wikiTopicKey(name)));
    check(current, added);
    if (added.length > 0) await append(tx, mapId, added);
    const ids = new Map((await topicsOf(tx, mapId)).map((t) => [wikiTopicKey(t.name), t.id]));
    for (const p of approved.pages) {
      const topicId = ids.get(wikiTopicKey(p.topic));
      if (topicId) await writePageTopic(tx, mapId, p.path, topicId);
    }
    return true;
  });
}
