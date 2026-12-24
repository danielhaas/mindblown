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
import { and, asc, eq, exists, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import { parseProductPageKey, productPageKey, wikiTopicKey, type WikiDroppedPage, type WikiTopic, type WikiTopicSuggestion } from '@mindblown/core';
import { db } from './connection.js';
import { maps, products, wikiBookmarks, wikiPageTopics, wikiProductPageTopics, wikiProductTopicSuggestions, wikiStructureChecks, wikiTopics, wikiTopicSuggestions } from './schema.js';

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

/** The whole list. For a product's list, who gets which name is decided in services/wikiTopicSharing. */
export const listTopics = (list: TopicList): Promise<WikiTopic[]> => topicsOf(db, list);

/** A topic of a product's list, with what decides who gets its name. */
export interface SharedTopic extends WikiTopic {
  forProduct: boolean;
  /** The maps the name came from (ids; also maps that left or are gone). Empty = none is known. */
  fromMaps: string[];
}

export async function listSharedTopics(productId: string): Promise<SharedTopic[]> {
  const rows = await db
    .select({ id: wikiTopics.id, name: wikiTopics.name, forProduct: wikiTopics.forProduct, fromMaps: wikiTopics.fromMaps })
    .from(wikiTopics)
    .where(eq(wikiTopics.productId, productId))
    .orderBy(asc(wikiTopics.position), asc(wikiTopics.id));
  return rows.map((r) => ({ ...r, fromMaps: r.fromMaps ?? [] }));
}

/** The pages of a product's maps that have one of these topics, also paths that are not in the repo. */
export async function pagesWithTopics(topicIds: string[]): Promise<Array<{ mapId: string; path: string; topicId: string }>> {
  if (topicIds.length === 0) return [];
  const t = wikiProductPageTopics;
  const rows = await db.select({ mapId: t.mapId, path: t.docPath, topicId: t.topicId }).from(t).where(inArray(t.topicId, topicIds));
  return rows.map((r) => ({ ...r, topicId: r.topicId! }));
}

/** Where a list keeps the topics of pages: two tables with the same columns, so one can stand in for the other. */
const pageRows = (list: TopicList) => (list.of === 'map' ? wikiPageTopics : (wikiProductPageTopics as unknown as typeof wikiPageTopics));

/** `topicId` null: a person took the topic away, or the AI found none that fits what `askedFor` stands for. */
export interface PageTopicRow {
  topicId: string | null;
  setBy: 'person' | 'ai';
  askedFor: string | null;
  /** The AI chose the topic, and it only half fits. */
  weakFit: boolean;
  /** Its place among the picked first pages of the topic, as stored: never sent to anyone (core wikiFirstPlaces). */
  firstRank: number | null;
}

/** One map's pages: path → what is stored for it — also paths that are not in the repo. No entry = nobody has looked at the page yet. */
export async function pageTopics(list: TopicList, mapId: string): Promise<Map<string, PageTopicRow>> {
  const t = pageRows(list);
  const rows = await db.select({ path: t.docPath, topicId: t.topicId, setBy: t.setBy, askedFor: t.askedFor, weakFit: t.weakFit, firstRank: t.firstRank }).from(t).where(eq(t.mapId, mapId));
  return new Map(rows.map(({ path, ...row }) => [path, row]));
}

type NewTopic = { name: string } & Partial<Pick<SharedTopic, 'forProduct' | 'fromMaps'>>;

async function append(tx: Tx, list: TopicList, topics: NewTopic[]): Promise<void> {
  const [{ last }] = await tx.select({ last: sql<number>`COALESCE(MAX(${wikiTopics.position}), 0)::int` }).from(wikiTopics).where(inList(list));
  const owner = list.of === 'map' ? { mapId: list.id } : { productId: list.id };
  await tx.insert(wikiTopics).values(topics.map((t, i) => ({ ...owner, ...t, position: last + i + 1 })));
}

/** What a person typed: on a product's list it is for the whole product. `check` sees the list as it is under the lock and throws to refuse the change. */
export function addTopics(list: TopicList, names: string[], check: (current: WikiTopic[]) => void): Promise<void> {
  return locked(list, async (tx) => {
    check(await topicsOf(tx, list));
    await append(tx, list, names.map((name) => ({ name, forProduct: list.of === 'product' })));
  });
}

/** Rename, move to the 1-based `position` (past the end = last) and/or mark it for the whole product. */
export function updateTopic(list: TopicList, topicId: string, patch: { name?: string; position?: number; forProduct?: boolean }, check: (current: WikiTopic[]) => void): Promise<void> {
  return locked(list, async (tx) => {
    const current = await topicsOf(tx, list);
    check(current);
    if (patch.name !== undefined) await tx.update(wikiTopics).set({ name: patch.name }).where(eq(wikiTopics.id, topicId));
    if (patch.forProduct !== undefined) await tx.update(wikiTopics).set({ forProduct: patch.forProduct }).where(eq(wikiTopics.id, topicId));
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

/** A person's decision, "no topic" (null) included: the AI never changes it. A page that leaves its topic is none of its first pages any more. */
export async function setPageTopic(list: TopicList, mapId: string, docPath: string, topicId: string | null, q: Tx | typeof db = db): Promise<void> {
  const t = pageRows(list);
  const set = { topicId, setBy: 'person' as const, askedFor: null, weakFit: false };
  await q
    .insert(t)
    .values({ mapId, docPath, ...set })
    .onConflictDoUpdate({ target: [t.mapId, t.docPath], set: { ...set, firstRank: sql`CASE WHEN ${t.topicId} = ${topicId}::uuid THEN ${t.firstRank} END` } });
}

export interface FirstPage {
  mapId: string;
  path: string;
}

/** The picked first pages of a topic, in order. `next` sees them as they are under the lock and answers the new ones. */
export function updateFirstPages(list: TopicList, topicId: string, next: (stored: FirstPage[]) => FirstPage[]): Promise<void> {
  const t = pageRows(list);
  return locked(list, async (tx) => {
    const picked = and(eq(t.topicId, topicId), isNotNull(t.firstRank));
    const stored = await tx.select({ mapId: t.mapId, path: t.docPath }).from(t).where(picked).orderBy(asc(t.firstRank), asc(t.mapId), asc(t.docPath));
    const pages = next(stored);
    await tx.update(t).set({ firstRank: null }).where(picked);
    for (const [i, p] of pages.entries()) {
      // Moved to another topic a moment ago: then it is no page of this one.
      await tx.update(t).set({ firstRank: i + 1 }).where(and(eq(t.mapId, p.mapId), eq(t.docPath, p.path), eq(t.topicId, topicId)));
    }
  });
}

/** Nothing is known about the page any more: it is new, and the AI may sort it. */
export async function forgetPageTopic(list: TopicList, mapId: string, docPath: string): Promise<void> {
  const t = pageRows(list);
  await db.delete(t).where(and(eq(t.mapId, mapId), eq(t.docPath, docPath)));
}

/**
 * What the AI found for pages without a topic. What a person decided while
 * it was thinking stays, and a topic deleted meanwhile is left out. Answers
 * how many pages got a topic.
 */
export function savePagesSortedByAi(list: TopicList, mapId: string, pages: Array<{ path: string; topicId: string | null; askedFor: string; weakFit: boolean }>): Promise<number> {
  const t = pageRows(list);
  return locked(list, async (tx) => {
    const there = new Set((await topicsOf(tx, list)).map((topic) => topic.id));
    let sorted = 0;
    for (const { path, topicId, askedFor, weakFit } of pages) {
      if (topicId && !there.has(topicId)) continue;
      const set = { topicId, setBy: 'ai' as const, askedFor, weakFit };
      const written = await tx
        .insert(t)
        .values({ mapId, docPath: path, ...set })
        .onConflictDoUpdate({ target: [t.mapId, t.docPath], set, setWhere: and(eq(t.setBy, 'ai'), isNull(t.topicId)) })
        .returning({ path: t.docPath });
      if (topicId) sorted += written.length;
    }
    return sorted;
  });
}

/** Maps whose new pages the AI may sort: switched on, not archived, with a repo and at least one topic in the list they use. */
export async function mapsToSort(): Promise<string[]> {
  const rows = await db
    .select({ id: maps.id })
    .from(maps)
    .leftJoin(products, and(eq(products.id, maps.productId), eq(products.sharedWikiTopics, true)))
    .where(
      and(
        eq(maps.aiSortWikiPages, true),
        isNull(maps.archivedAt),
        isNotNull(maps.githubRepoName),
        exists(
          db
            .select({ id: wikiTopics.id })
            .from(wikiTopics)
            .where(or(eq(wikiTopics.productId, products.id), and(isNull(products.id), eq(wikiTopics.mapId, maps.id)))),
        ),
      ),
    );
  return rows.map((r) => r.id);
}

/** How many entries the map's team "Start here" list has. */
export const countStartHere = (mapId: string, q: Tx | typeof db = db): Promise<number> => q.$count(wikiBookmarks, and(eq(wikiBookmarks.mapId, mapId), isNull(wikiBookmarks.userId)));

// ── One list for a product ────────────────────────────────────────

/**
 * A map's own topics go into its product's list: a name that is there
 * already (whatever its case) is the same topic, others go to the end; its
 * pages keep the topic they have on the map, and who set it. A page a person
 * left without a topic stays so. A topic's first pages come along when the
 * product's topic has none yet. Reads the map's own rows only. The names
 * stay noted as this map's; none is marked for the whole product by it.
 */
async function mergeMap(tx: Tx, productId: string, mapId: string): Promise<void> {
  const list: TopicList = { of: 'product', id: productId };
  const own = await topicsOf(tx, { of: 'map', id: mapId });
  const have = new Set((await topicsOf(tx, list)).map((t) => wikiTopicKey(t.name)));
  const added = own.map((t) => t.name).filter((name) => !have.has(wikiTopicKey(name)));
  if (added.length > 0) await append(tx, list, added.map((name) => ({ name })));
  await tx.delete(wikiProductPageTopics).where(eq(wikiProductPageTopics.mapId, mapId));
  const shared = new Map((await topicsOf(tx, list)).map((t) => [wikiTopicKey(t.name), t.id]));
  // One statement per topic of the map (30 at most), however many pages it has.
  for (const t of own) {
    const id = shared.get(wikiTopicKey(t.name))!;
    await tx.execute(sql`UPDATE wiki_topics SET from_maps = COALESCE(from_maps, '[]'::jsonb) || to_jsonb(${mapId}::text) WHERE id = ${id} AND NOT COALESCE(from_maps, '[]'::jsonb) ? ${mapId}`);
    await tx.execute(sql`
      INSERT INTO wiki_product_page_topics (map_id, doc_path, topic_id, set_by, asked_for, weak_fit, first_rank)
      SELECT map_id, doc_path, ${id}::uuid, set_by, asked_for, weak_fit,
        CASE WHEN NOT EXISTS (SELECT 1 FROM wiki_product_page_topics p WHERE p.topic_id = ${id} AND p.first_rank IS NOT NULL) THEN first_rank END
      FROM wiki_page_topics WHERE map_id = ${mapId} AND topic_id = ${t.id}
    `);
  }
  await tx.execute(sql`
    INSERT INTO wiki_product_page_topics (map_id, doc_path, topic_id, set_by, asked_for, weak_fit)
    SELECT map_id, doc_path, NULL, set_by, asked_for, weak_fit FROM wiki_page_topics WHERE map_id = ${mapId} AND topic_id IS NULL
  `);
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
      await tx.delete(wikiStructureChecks).where(eq(wikiStructureChecks.listId, productId));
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
    await tx.delete(wikiStructureChecks).where(and(eq(wikiStructureChecks.mapId, mapId), ne(wikiStructureChecks.listId, mapId)));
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
  return { id: row.id, topics: row.topics as string[], pages: row.pages as WikiTopicSuggestion['pages'], startHere: row.startHere as WikiTopicSuggestion['startHere'], ...(row.reason ? { reason: row.reason } : {}), createdAt: new Date(row.createdAt).toISOString() };
}

/** Of a page's topic only which one it is: its name and who set it are read when the suggestion is shown. */
const storedPages = (pages: WikiTopicSuggestion['pages']): WikiTopicSuggestion['pages'] =>
  pages.map(({ path, topic, from }) => ({ path, topic, ...(from ? { from: { topicId: from.topicId } } : {}) }));

/** Takes the place of the earlier one. "Start here" is a map's: a product-wide suggestion has none. */
export async function saveSuggestion(scope: SuggestionScope, s: Pick<WikiTopicSuggestion, 'topics' | 'pages' | 'startHere' | 'reason'>): Promise<void> {
  const set = { id: sql`gen_random_uuid()`, topics: s.topics, pages: storedPages(s.pages), startHere: scope.mapId ? s.startHere : [], reason: s.reason ?? null, createdAt: new Date() };
  if (scope.list.of === 'map') {
    await db.insert(wikiTopicSuggestions).values({ mapId: scopeId(scope), ...set }).onConflictDoUpdate({ target: wikiTopicSuggestions.mapId, set });
  } else {
    await db
      .insert(wikiProductTopicSuggestions)
      .values({ scopeId: scopeId(scope), productId: scope.list.id, ...set })
      .onConflictDoUpdate({ target: wikiProductTopicSuggestions.scopeId, set: { ...set, productId: scope.list.id } });
  }
}

/** False when one is there already: it stays. */
export async function saveSuggestionIfNone(scope: SuggestionScope, s: Pick<WikiTopicSuggestion, 'topics' | 'pages' | 'reason'>): Promise<boolean> {
  const set = { topics: s.topics, pages: storedPages(s.pages), reason: s.reason ?? null };
  const saved =
    scope.list.of === 'map'
      ? await db.insert(wikiTopicSuggestions).values({ mapId: scopeId(scope), ...set }).onConflictDoNothing().returning({ id: wikiTopicSuggestions.id })
      : await db
          .insert(wikiProductTopicSuggestions)
          .values({ scopeId: scopeId(scope), productId: scope.list.id, ...set })
          .onConflictDoNothing()
          .returning({ id: wikiProductTopicSuggestions.id });
  return saved.length > 0;
}

/** Deletes it and answers its pages; null when it is no longer the one that waits. */
async function takeSuggestion(q: Tx | typeof db, scope: SuggestionScope, id: string): Promise<WikiTopicSuggestion['pages'] | null> {
  const [gone] =
    scope.list.of === 'map'
      ? await q.delete(wikiTopicSuggestions).where(and(eq(wikiTopicSuggestions.mapId, scopeId(scope)), eq(wikiTopicSuggestions.id, id))).returning({ pages: wikiTopicSuggestions.pages })
      : await q
          .delete(wikiProductTopicSuggestions)
          .where(and(eq(wikiProductTopicSuggestions.scopeId, scopeId(scope)), eq(wikiProductTopicSuggestions.id, id)))
          .returning({ pages: wikiProductTopicSuggestions.pages });
  return gone ? (gone.pages as WikiTopicSuggestion['pages']) : null;
}

/** False when it is no longer the one that waits. */
export const dropSuggestion = async (scope: SuggestionScope, id: string): Promise<boolean> => (await takeSuggestion(db, scope, id)) !== null;

// ── The structure check ───────────────────────────────────────────

export interface StructureCheck {
  /** The last question the AI answered (a hash); null = none, or it is to be asked again. */
  askedFor: string | null;
  /** The pages of suggestions a person dropped, as they were then. */
  dropped: WikiDroppedPage[];
}

export async function getStructureCheck(list: TopicList, mapId: string): Promise<StructureCheck> {
  const t = wikiStructureChecks;
  const [row] = await db.select().from(t).where(and(eq(t.mapId, mapId), eq(t.listId, list.id)));
  return { askedFor: row?.askedFor ?? null, dropped: (row?.dropped ?? []) as WikiDroppedPage[] };
}

async function setStructureCheck(q: Tx | typeof db, list: TopicList, mapId: string, set: Partial<StructureCheck>): Promise<void> {
  const t = wikiStructureChecks;
  await q
    .insert(t)
    .values({ mapId, listId: list.id, ...set })
    .onConflictDoUpdate({ target: [t.mapId, t.listId], set });
}

export const setStructureAskedFor = (list: TopicList, mapId: string, askedFor: string | null): Promise<void> => setStructureCheck(db, list, mapId, { askedFor });

/** Pages dropped earlier stay; of a page dropped again the later state counts. */
export function addDroppedPages(list: TopicList, mapId: string, pages: WikiDroppedPage[]): Promise<void> {
  return locked(list, async (tx) => {
    const t = wikiStructureChecks;
    const [row] = await tx.select({ dropped: t.dropped }).from(t).where(and(eq(t.mapId, mapId), eq(t.listId, list.id)));
    const again = new Set(pages.map((p) => p.path));
    const dropped = [...((row?.dropped ?? []) as WikiDroppedPage[]).filter((p) => !again.has(p.path)), ...pages];
    await setStructureCheck(tx, list, mapId, { dropped });
  });
}

/**
 * What a person approved, all or nothing: topics the list doesn't have yet
 * go to its end, each page gets its topic, the suggestion is gone. A page
 * the person took out of its suggested topic (null) stays unsorted for good,
 * one the AI had no topic for either is still open. A page that has a topic
 * leaves it only for the one approved, and only while it is still where the
 * suggestion showed it; null = it stays there. The "Start here" pages
 * are pinned for the map's team, unless someone has pinned something since:
 * a person's list stays as it is. False when it no longer waits — someone
 * else decided on it.
 *
 * On a product's list a new topic counts as from the maps whose pages it was
 * proposed for or got: the AI made its name out of their texts. A name that
 * was changed in the review counts as from every map that was asked about.
 */
export function applySuggestion(
  scope: SuggestionScope,
  id: string,
  approved: { topics: string[]; pages: Array<{ mapId: string; path: string; topic: string | null }>; startHere: Array<{ docPath: string; label: string }>; by: string },
  check: (current: WikiTopic[], added: string[]) => void,
): Promise<boolean> {
  const { list } = scope;
  return locked(list, async (tx) => {
    const taken = await takeSuggestion(tx, scope, id);
    if (!taken) return false;
    // A product's suggestion names its pages by key, a map's by path.
    const suggested = new Set(taken.filter((p) => p.topic !== null).map((p) => (scope.mapId ? productPageKey(scope.mapId, p.path) : p.path)));
    const t = pageRows(list);
    const mapIds = [...new Set(approved.pages.map((p) => p.mapId))];
    const movedFrom = new Map(taken.flatMap((p) => (p.from ? [[scope.mapId ? productPageKey(scope.mapId, p.path) : p.path, p.from.topicId] as const] : [])));
    const sorted = mapIds.length > 0 ? await tx.select({ mapId: t.mapId, path: t.docPath, topicId: t.topicId }).from(t).where(and(inArray(t.mapId, mapIds), isNotNull(t.topicId))) : [];
    const hasTopic = new Map(sorted.map((r) => [productPageKey(r.mapId, r.path), r.topicId]));
    const current = await topicsOf(tx, list);
    const have = new Set(current.map((t) => wikiTopicKey(t.name)));
    const added = approved.topics.filter((name) => !have.has(wikiTopicKey(name)));
    check(current, added);
    const proposed = taken.map((p) => ({ topic: p.topic, mapId: scope.mapId ?? parseProductPageKey(p.path)?.mapId }));
    const fromMaps = (name: string): string[] => {
      const isIt = (p: { topic: string | null }) => p.topic !== null && wikiTopicKey(p.topic) === wikiTopicKey(name);
      const asProposed = proposed.filter(isIt);
      const from = [...(asProposed.length > 0 ? asProposed : proposed), ...approved.pages.filter(isIt)].map((p) => p.mapId);
      return [...new Set(from.filter((id) => id !== undefined))];
    };
    if (added.length > 0) await append(tx, list, added.map((name) => (list.of === 'product' ? { name, fromMaps: fromMaps(name) } : { name })));
    const ids = new Map((await topicsOf(tx, list)).map((t) => [wikiTopicKey(t.name), t.id]));
    for (const p of approved.pages) {
      const topicId = p.topic === null ? null : ids.get(wikiTopicKey(p.topic));
      const key = productPageKey(p.mapId, p.path);
      if (movedFrom.has(key) && hasTopic.get(key) !== movedFrom.get(key)) continue;
      if (topicId) await setPageTopic(list, p.mapId, p.path, topicId, tx);
      // Sorted by someone else since: that stays.
      else if (topicId === null && suggested.has(key) && !hasTopic.has(key)) await setPageTopic(list, p.mapId, p.path, null, tx);
    }
    const pinOn = scope.mapId;
    if (pinOn && approved.startHere.length > 0 && (await countStartHere(pinOn, tx)) === 0) {
      await tx
        .insert(wikiBookmarks)
        .values(approved.startHere.map((p, n) => ({ mapId: pinOn, userId: null, ...p, position: n + 1, createdBy: approved.by })))
        .onConflictDoNothing();
    }
    return true;
  });
}
