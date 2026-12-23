/**
 * Wiki topics: an ordered topic list, the topic of each page by map and
 * path, and the suggestion that waits for a person. The rules (who may,
 * which names, which pages) are in services/wikiTopics. Every change of a
 * list runs under one lock per list, so two editors at once can't end with
 * the same topic twice or a mixed-up order.
 *
 * A list belongs to a map or to a product (`TopicList`). While a product has
 * its own list (`products.shared_wiki_topics`), its maps use that one and
 * `topicListOf` answers it; a map's own rows stay as they are, so they are
 * back when the product's list is switched off or the map leaves.
 */
import { and, asc, eq, sql } from 'drizzle-orm';
import { wikiTopicKey, type WikiTopic, type WikiTopicSuggestion } from '@mindblown/core';
import { db } from './connection.js';
import { maps, products, wikiPageTopics, wikiProductPageTopics, wikiProductTopicSuggestions, wikiTopics, wikiTopicSuggestions } from './schema.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface TopicList {
  of: 'map' | 'product';
  /** The map's or the product's id. */
  id: string;
}

export interface SharedBy {
  id: string;
  name: string;
  ownerId: string;
}

/** The list this map uses now, and the product it shares it with (null = its own). */
export async function topicListOf(mapId: string): Promise<{ list: TopicList; product: SharedBy | null }> {
  const [product] = await db
    .select({ id: products.id, name: products.name, ownerId: products.ownerId })
    .from(maps)
    .innerJoin(products, eq(products.id, maps.productId))
    .where(and(eq(maps.id, mapId), eq(products.sharedWikiTopics, true)));
  return product ? { list: { of: 'product', id: product.id }, product } : { list: { of: 'map', id: mapId }, product: null };
}

function locked<T>(list: TopicList, run: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`wiki-topics:${list.id}`}))`);
    return run(tx);
  });
}

const inList = (list: TopicList) => eq(list.of === 'map' ? wikiTopics.mapId : wikiTopics.productId, list.id);

function topicsOf(q: Tx | typeof db, list: TopicList): Promise<WikiTopic[]> {
  return q
    .select({ id: wikiTopics.id, name: wikiTopics.name })
    .from(wikiTopics)
    .where(inList(list))
    .orderBy(asc(wikiTopics.position), asc(wikiTopics.id));
}

export const listTopics = (list: TopicList): Promise<WikiTopic[]> => topicsOf(db, list);

/** Where a list keeps the topics of pages: two tables with the same columns, so one can stand in for the other. */
const pageRows = (list: TopicList) => (list.of === 'map' ? wikiPageTopics : (wikiProductPageTopics as unknown as typeof wikiPageTopics));

/** One map's pages: path → topic id, for every path that has one — also paths that are not in the repo. */
export async function pageTopics(list: TopicList, mapId: string): Promise<Map<string, string>> {
  const t = pageRows(list);
  const rows = await db.select({ path: t.docPath, topicId: t.topicId }).from(t).where(eq(t.mapId, mapId));
  return new Map(rows.map((r) => [r.path, r.topicId]));
}

async function append(tx: Tx, list: TopicList, names: string[]): Promise<void> {
  const [{ last }] = await tx.select({ last: sql<number>`COALESCE(MAX(${wikiTopics.position}), 0)::int` }).from(wikiTopics).where(inList(list));
  const owner = list.of === 'map' ? { mapId: list.id } : { productId: list.id };
  await tx.insert(wikiTopics).values(names.map((name, i) => ({ ...owner, name, position: last + i + 1 })));
}

/** `check` sees the list as it is under the lock and throws to refuse the change. */
export function addTopics(list: TopicList, names: string[], check: (current: WikiTopic[]) => void): Promise<void> {
  return locked(list, async (tx) => {
    check(await topicsOf(tx, list));
    await append(tx, list, names);
  });
}

/** Rename and/or move to the 1-based `position` (past the end = last). */
export function updateTopic(list: TopicList, topicId: string, patch: { name?: string; position?: number }, check: (current: WikiTopic[]) => void): Promise<void> {
  return locked(list, async (tx) => {
    const current = await topicsOf(tx, list);
    check(current);
    if (patch.name !== undefined) await tx.update(wikiTopics).set({ name: patch.name }).where(eq(wikiTopics.id, topicId));
    if (patch.position === undefined) return;
    const order = current.map((t) => t.id).filter((id) => id !== topicId);
    order.splice(patch.position - 1, 0, topicId);
    for (const [i, id] of order.entries()) await tx.update(wikiTopics).set({ position: i + 1 }).where(eq(wikiTopics.id, id));
  });
}

/** False when the list has no such topic. Its pages lose their topic (FK cascade), nothing else. */
export async function deleteTopic(list: TopicList, topicId: string): Promise<boolean> {
  const gone = await db.delete(wikiTopics).where(and(eq(wikiTopics.id, topicId), inList(list))).returning({ id: wikiTopics.id });
  return gone.length > 0;
}

async function writePageTopic(q: Tx | typeof db, list: TopicList, mapId: string, docPath: string, topicId: string): Promise<void> {
  const t = pageRows(list);
  await q
    .insert(t)
    .values({ mapId, docPath, topicId })
    .onConflictDoUpdate({ target: [t.mapId, t.docPath], set: { topicId } });
}

export async function setPageTopic(list: TopicList, mapId: string, docPath: string, topicId: string | null): Promise<void> {
  const t = pageRows(list);
  if (topicId) await writePageTopic(db, list, mapId, docPath, topicId);
  else await db.delete(t).where(and(eq(t.mapId, mapId), eq(t.docPath, docPath)));
}

// ── One list for a product ────────────────────────────────────────

/**
 * A map's own topics go into its product's list: a name that is there
 * already (whatever its case) is the same topic, others go to the end; its
 * pages keep the topic they have on the map. Reads the map's own rows only.
 */
async function mergeMap(tx: Tx, productId: string, mapId: string): Promise<void> {
  const list: TopicList = { of: 'product', id: productId };
  const own = await topicsOf(tx, { of: 'map', id: mapId });
  const have = new Set((await topicsOf(tx, list)).map((t) => wikiTopicKey(t.name)));
  const added = own.map((t) => t.name).filter((name) => !have.has(wikiTopicKey(name)));
  if (added.length > 0) await append(tx, list, added);
  await tx.delete(wikiProductPageTopics).where(eq(wikiProductPageTopics.mapId, mapId));
  const shared = new Map((await topicsOf(tx, list)).map((t) => [wikiTopicKey(t.name), t.id]));
  // One statement per topic of the map (30 at most), however many pages it has.
  for (const t of own) {
    await tx.execute(sql`
      INSERT INTO wiki_product_page_topics (map_id, doc_path, topic_id)
      SELECT map_id, doc_path, ${shared.get(wikiTopicKey(t.name))!}::uuid FROM wiki_page_topics WHERE map_id = ${mapId} AND topic_id = ${t.id}
    `);
  }
}

/**
 * Switch the product's own list on (seeded from its maps, oldest first) or
 * off (the list and what was sorted into it go; each map's own is back).
 * False when it was so already.
 */
export function setSharedTopics(productId: string, on: boolean): Promise<boolean> {
  return locked({ of: 'product', id: productId }, async (tx) => {
    const done = await tx.update(products).set({ sharedWikiTopics: on }).where(and(eq(products.id, productId), eq(products.sharedWikiTopics, !on))).returning({ id: products.id });
    if (done.length === 0) return false;
    if (on) {
      const members = await tx.select({ id: maps.id }).from(maps).where(eq(maps.productId, productId)).orderBy(asc(maps.createdAt), asc(maps.id));
      for (const m of members) await mergeMap(tx, productId, m.id);
    } else {
      await tx.delete(wikiTopics).where(eq(wikiTopics.productId, productId));
      await tx.delete(wikiProductTopicSuggestions).where(eq(wikiProductTopicSuggestions.productId, productId));
    }
    return true;
  });
}

/** The map is in another product now (null = in none): what it had in the old one's list goes, a shared list of the new one takes its topics in. */
export async function moveMapTopics(mapId: string, productId: string | null): Promise<void> {
  // Under the product's lock, so a list being switched on right now is seen.
  await locked({ of: productId ? 'product' : 'map', id: productId ?? mapId }, async (tx) => {
    await tx.delete(wikiProductPageTopics).where(eq(wikiProductPageTopics.mapId, mapId));
    await tx.delete(wikiProductTopicSuggestions).where(eq(wikiProductTopicSuggestions.scopeId, mapId));
    if (!productId) return;
    const [p] = await tx.select({ on: products.sharedWikiTopics }).from(products).where(eq(products.id, productId));
    if (p?.on) await mergeMap(tx, productId, mapId);
  });
}

export async function hasSharedTopics(productId: string): Promise<boolean> {
  const [p] = await db.select({ on: products.sharedWikiTopics }).from(products).where(eq(products.id, productId));
  return p?.on === true;
}

// ── The suggestion ────────────────────────────────────────────────

/**
 * What a suggestion is about: one map's pages (`mapId`), or all of a
 * product's (null). One on a shared list is kept apart from the one the map
 * may have waiting for its own list.
 */
export interface SuggestionScope {
  list: TopicList;
  mapId: string | null;
}

const scopeId = (s: SuggestionScope) => s.mapId ?? s.list.id;

export async function getSuggestion(scope: SuggestionScope): Promise<WikiTopicSuggestion | null> {
  const [row] =
    scope.list.of === 'map'
      ? await db.select().from(wikiTopicSuggestions).where(eq(wikiTopicSuggestions.mapId, scopeId(scope)))
      : await db.select().from(wikiProductTopicSuggestions).where(eq(wikiProductTopicSuggestions.scopeId, scopeId(scope)));
  if (!row) return null;
  return { id: row.id, topics: row.topics as string[], pages: row.pages as WikiTopicSuggestion['pages'], createdAt: new Date(row.createdAt).toISOString() };
}

/** Takes the place of the earlier one. */
export async function saveSuggestion(scope: SuggestionScope, s: Pick<WikiTopicSuggestion, 'topics' | 'pages'>): Promise<void> {
  const set = { id: sql`gen_random_uuid()`, topics: s.topics, pages: s.pages, createdAt: new Date() };
  if (scope.list.of === 'map') {
    await db.insert(wikiTopicSuggestions).values({ mapId: scopeId(scope), ...set }).onConflictDoUpdate({ target: wikiTopicSuggestions.mapId, set });
  } else {
    await db
      .insert(wikiProductTopicSuggestions)
      .values({ scopeId: scopeId(scope), productId: scope.list.id, ...set })
      .onConflictDoUpdate({ target: wikiProductTopicSuggestions.scopeId, set: { ...set, productId: scope.list.id } });
  }
}

/** False when it is no longer the one that waits. */
export async function dropSuggestion(scope: SuggestionScope, id: string, q: Tx | typeof db = db): Promise<boolean> {
  const gone =
    scope.list.of === 'map'
      ? await q.delete(wikiTopicSuggestions).where(and(eq(wikiTopicSuggestions.mapId, scopeId(scope)), eq(wikiTopicSuggestions.id, id))).returning({ id: wikiTopicSuggestions.id })
      : await q
          .delete(wikiProductTopicSuggestions)
          .where(and(eq(wikiProductTopicSuggestions.scopeId, scopeId(scope)), eq(wikiProductTopicSuggestions.id, id)))
          .returning({ id: wikiProductTopicSuggestions.id });
  return gone.length > 0;
}

/**
 * What a person approved, all or nothing: topics the list doesn't have yet
 * go to its end, each page gets its topic, the suggestion is gone. False
 * when it no longer waits — someone else decided on it.
 */
export function applySuggestion(
  scope: SuggestionScope,
  id: string,
  approved: { topics: string[]; pages: Array<{ mapId: string; path: string; topic: string }> },
  check: (current: WikiTopic[], added: string[]) => void,
): Promise<boolean> {
  const { list } = scope;
  return locked(list, async (tx) => {
    if (!(await dropSuggestion(scope, id, tx))) return false;
    const current = await topicsOf(tx, list);
    const have = new Set(current.map((t) => wikiTopicKey(t.name)));
    const added = approved.topics.filter((name) => !have.has(wikiTopicKey(name)));
    check(current, added);
    if (added.length > 0) await append(tx, list, added);
    const ids = new Map((await topicsOf(tx, list)).map((t) => [wikiTopicKey(t.name), t.id]));
    for (const p of approved.pages) {
      const topicId = ids.get(wikiTopicKey(p.topic));
      if (topicId) await writePageTopic(tx, list, p.mapId, p.path, topicId);
    }
    return true;
  });
}
