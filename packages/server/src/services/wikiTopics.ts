/**
 * Wiki topics — the one place REST and the chat backend share (rules in
 * core wikiTopics.ts):
 *
 *   - the doc list a person gets, with the map's topics and each page's
 *     topic on it. The list is what they may see (services/repoDocs), so a
 *     page that is hidden, deleted, or not merged yet never shows up by its
 *     topic; a reader also gets no topic that only such pages have;
 *   - add / rename / move / delete a topic, set one page's topic, propose a
 *     new page with its topic (kept by path, so it applies once the file is
 *     on the default branch);
 *   - "Suggest topics": the model the map's AI policy allows reads title and
 *     start of every page without a topic. The answer is only stored. It
 *     changes the wiki when a person approves it, as they reviewed it.
 *
 *   - "Propose a structure" (the Wiki setup card): the same suggestion, for
 *     what the map has none of — topics, "Start here" pages, or both.
 *
 * New pages are sorted into the topics there are without a click:
 * services/wikiTopicSort. It also stores suggestions of its own, which may
 * move pages that have a topic; what a person drops or leaves out of any
 * suggestion is remembered, so it does not come back unchanged.
 *
 * All but the list need edit on the map: the route / chat guard checks it.
 * An editor sees every page, so a suggestion shows them nothing new.
 *
 * A product can have one list for all its maps (db/wikiTopics `topicListOf`).
 * Then everything above works on that list for each of them, with one rule
 * more: only the product's owner changes the list itself. Sorting a page
 * into it still needs edit on the page's map, nothing else. The `…Product…`
 * functions are the same for the list as a whole; they check the owner here.
 *
 * The first pages of a topic: up to three an editor picked, in their order.
 * On a shared list each map's editors set those of their map, and
 * `setProductFirstPages` the order over all maps; a pick someone may not see
 * or change stays where it is, and nothing tells them of it.
 *
 * Such a list can hold names from maps a person can't open, or that an AI
 * must not get: services/wikiTopicSharing decides who gets which, and every
 * answer here goes through it. A topic someone does not get is, to them, one
 * that is not there: same answer, same error. `ai`: an AI asks for the person.
 */
import { eq } from 'drizzle-orm';
import {
  buildWiki,
  canHaveWikiTopic,
  cleanWikiTopicName,
  mergeFirstPages,
  parseProductPageKey,
  parseWikiStructureReply,
  parseWikiTopicsReply,
  productPageKey,
  wikiFirstPlaces,
  wikiSidebarPages,
  wikiStructureMessage,
  wikiStructurePrompt,
  wikiTitle,
  wikiTopicKey,
  wikiTopicNameProblem,
  wikiTopicsMaxTokens,
  wikiTopicsMessage,
  WIKI_FIRST_PAGES_MAX,
  WIKI_START_HERE_MAX,
  WIKI_SUGGEST_PAGES_MAX,
  WIKI_TOPIC_LARGE,
  WIKI_TOPICS_MAX,
  WIKI_TOPICS_SYSTEM_PROMPT,
  type MindMap,
  type WikiDroppedPage,
  type WikiStructureMissing,
  type WikiSuggestPage,
  type WikiTopic,
  type WikiTopicSuggestion,
} from '@mindblown/core';
import type { ProposeDocEditResult, RepoDocsList } from '@mindblown/tool-kit';
import { db as pg } from '../db/connection.js';
import { maps } from '../db/schema.js';
import * as db from '../db/wikiTopics.js';
import { listProductMapIds } from '../db/products.js';
import { consumerOf, resolveProviderForMap, AiPolicyError, type AiConsumer } from '../ai/policy.js';
import type { ChatProvider } from '../ai/providers/types.js';
import { broadcast } from '../ws.js';
import { readable } from './products.js';
import { isReader } from './readerVisibility.js';
import { listRepoDocs, proposeRepoDocEdit, readListedDocTexts, readRepoDoc, RepoDocsError, type WikiEditInput } from './repoDocs.js';
import { defaultLabel, LABEL_MAX } from './wikiBookmarks.js';
import { mainPagesFor } from './wikiMainPages.js';
import { sharedTopicsForOwner, sharedTopicsOnMap, sharedTopicsOnProduct, topicsForAi } from './wikiTopicSharing.js';

export class WikiTopicError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 502 | 503,
    readonly code:
      | 'VALIDATION_ERROR'
      | 'FORBIDDEN'
      | 'NOT_FOUND'
      | 'PRODUCT_NOT_FOUND'
      | 'EXISTS'
      | 'CONFLICT'
      | 'ARCHIVED'
      | 'NOT_SHARED'
      | 'NOTHING_TO_SORT'
      | 'AI_FAILED'
      | 'AI_UNAVAILABLE',
    message: string,
  ) {
    super(message);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const invalid = (message: string) => new WikiTopicError(400, 'VALIDATION_ERROR', message);
const noTopic = (id: unknown) => new WikiTopicError(404, 'NOT_FOUND', `This wiki has no topic ${String(id)}`);

/** Open wikis re-list. Says only that something changed: readers of the map hear it too. */
const changed = (mapId: string) => broadcast(mapId, { type: 'docs:updated' });

async function listChanged(list: db.TopicList): Promise<void> {
  for (const mapId of list.of === 'map' ? [list.id] : await listProductMapIds(list.id)) changed(mapId);
}

/** The docs this person may see, each with its topic's id; `picks`: those of them picked as first pages. The product's wiki asks this too: it finds the topics' names and main pages itself. */
export async function docsWithTopicIds(mapId: string, viewer: string | null) {
  const { list: topicList, product } = await db.topicListOf(mapId);
  const [list, byPath] = await Promise.all([listRepoDocs(mapId, viewer, { titles: true }), db.pageTopics(topicList, mapId)]);
  const reader = !viewer || (await isReader(mapId, viewer));
  const docs = list.docs.map((d): RepoDocsList['docs'][number] => {
    const row = canHaveWikiTopic(d.path) ? byPath.get(d.path) : undefined;
    if (!row?.topicId) return d;
    return { ...d, topicId: row.topicId, ...(row.setBy === 'ai' && !reader ? { topicByAi: true as const, ...(row.weakFit ? { topicWeakFit: true as const } : {}) } : {}) };
  });
  const picks = docs.flatMap(({ path, topicId }) => {
    const rank = byPath.get(path)?.firstRank ?? null;
    return topicId && rank !== null ? [{ key: path, topicId, rank }] : [];
  });
  return { list, docs, picks, topicList, product, reader };
}

const listDocsWithTopicIds = async (mapId: string, viewer: string): Promise<RepoDocsList['docs']> => (await docsWithTopicIds(mapId, viewer)).docs;

/** `listRepoDocs` for a person (null = not signed in), with the pages' titles, their main pages and the topics they may see. */
export async function listDocsWithTopics(mapId: string, viewer: string | null, ai: AiConsumer | null = null): Promise<RepoDocsList> {
  const { list, docs: sorted, picks, topicList, product, reader } = await docsWithTopicIds(mapId, viewer);
  const mainPages = await mainPagesFor(mapId, viewer, list.docs);
  const places = wikiFirstPlaces(picks);
  const docs = sorted.map((d) => {
    const mainPage = mainPages.get(d.path);
    const topicFirst = places.get(d.path);
    return { ...d, ...(mainPage ? { mainPage } : {}), ...(topicFirst ? { topicFirst } : {}) };
  });
  const seen = new Set(docs.map((d) => d.topicId));
  const res: RepoDocsList = {
    ...list,
    docs,
    topics: product ? await sharedTopicsOnMap(product, mapId, { userId: viewer, reader, ai }, seen) : (await db.listTopics(topicList)).filter((t) => !reader || seen.has(t.id)),
    ...(product ? { sharedTopics: { productId: product.id, productName: product.name, canEdit: product.ownerId === viewer } } : {}),
  };
  const waits = !reader && (await suggestionFor({ list: topicList, mapId }, res)) !== null;
  return waits ? { ...res, topicSuggestionWaits: true } : res;
}

/**
 * The map's suggestion that waits, without the pages that are gone or have
 * another topic by now than when it was made, and without "Start here" once
 * the team has pinned something; null when nothing is left to decide.
 * `topics`: those whose names the answer may hold.
 */
export async function openSuggestion(scope: db.SuggestionScope, docs: RepoDocsList['docs'], topics: readonly WikiTopic[] = []): Promise<WikiTopicSuggestion | null> {
  const s = await db.getSuggestion(scope);
  if (!s) return null;
  const there = new Map(docs.map((d) => [d.path, d]));
  const names = new Map(topics.map((t) => [t.id, t.name]));
  const pages = s.pages.flatMap((p) => {
    const doc = there.get(p.path);
    if (!doc || doc.topicId !== p.from?.topicId) return [];
    if (!p.from) return [p];
    const name = names.get(p.from.topicId);
    return [{ ...p, from: { topicId: p.from.topicId, ...(name === undefined ? {} : { name }), ...(doc.topicByAi ? {} : { byPerson: true as const }) } }];
  });
  const startHere = scope.mapId && s.startHere.length > 0 && (await db.countStartHere(scope.mapId)) === 0
    ? s.startHere.flatMap(({ path, reason }) => {
        const doc = there.get(path);
        return doc ? [{ path, reason, ...(doc.readerHidden ? { readerHidden: doc.readerHidden } : {}) }] : [];
      })
    : [];
  return pages.length > 0 || startHere.length > 0 ? { ...s, pages, startHere } : null;
}

/** Whether a suggestion that waits already proposes everything the map has none of. */
const proposesMissing = (s: WikiTopicSuggestion | null, missing: WikiStructureMissing): boolean =>
  s !== null && (!missing.topics || s.pages.some((p) => p.topic !== null)) && (!missing.startHere || s.startHere.length > 0);

/** What the setup card's "Structure" step is decided by. `pages: null` = the repository could not be read. */
export async function wikiStructureState(mapId: string): Promise<{ topics: number; startHere: number; pages: number | null; waits: boolean }> {
  const { list } = await db.topicListOf(mapId);
  const [topics, startHere, byPath, docs] = await Promise.all([
    db.listTopics(list),
    db.countStartHere(mapId),
    db.pageTopics(list, mapId),
    listRepoDocs(mapId).then((l) => l.docs, () => null),
  ]);
  if (!docs) return { topics: topics.length, startHere, pages: null, waits: false };
  const missing = { topics: topics.length === 0, startHere: startHere === 0 };
  const waiting = missing.topics || missing.startHere ? await openSuggestion({ list, mapId }, docs.map((d) => ({ ...d, topicId: byPath.get(d.path)?.topicId ?? undefined }))) : null;
  const pages = wikiSidebarPages(buildWiki(docs.filter((d) => canHaveWikiTopic(d.path)).map((d) => ({ path: d.path, text: null })))).length;
  return { topics: topics.length, startHere, pages, waits: proposesMissing(waiting, missing) };
}

/**
 * A suggestion on a shared list as someone with these `mine` topics gets it,
 * or null: those are the ones to choose from. New topics are the owner's to
 * approve: the map's other editors are not asked, nor when a page would go
 * to a topic they do not get. `inList`: the whole list.
 */
function suggestionAsSeen(s: WikiTopicSuggestion, mine: readonly WikiTopic[], isOwner: boolean, inList: readonly WikiTopic[]): WikiTopicSuggestion | null {
  const names = new Map(mine.map((t) => [wikiTopicKey(t.name), t.name]));
  const all = new Set(inList.map((t) => wikiTopicKey(t.name)));
  const isNew = (name: string) => !all.has(wikiTopicKey(name));
  if (!isOwner && s.pages.some((p) => p.topic !== null && !names.has(wikiTopicKey(p.topic)))) return null;
  // The reason may name topics: it goes only to who gets every name it was written with.
  const { reason, ...rest } = s;
  const knowsAll = s.topics.every((name) => isNew(name) || names.has(wikiTopicKey(name)));
  return {
    ...rest,
    ...(reason && knowsAll ? { reason } : {}),
    topics: [...names.values(), ...(isOwner ? s.topics.filter(isNew) : [])],
    pages: s.pages.flatMap((p) => {
      if (p.topic === null || isNew(p.topic)) return [p];
      const topic = names.get(wikiTopicKey(p.topic));
      return topic === undefined ? [] : [{ ...p, topic }];
    }),
  };
}

/** The map's suggestion that waits, as the person whose list `asSeen` is gets it. */
async function suggestionFor(scope: db.SuggestionScope, asSeen: RepoDocsList): Promise<WikiTopicSuggestion | null> {
  const s = await openSuggestion(scope, asSeen.docs, asSeen.topics);
  if (!s || !asSeen.sharedTopics) return s;
  return suggestionAsSeen(s, asSeen.topics ?? [], asSeen.sharedTopics.canEdit, await db.listTopics(scope.list));
}

// ── Whose list ────────────────────────────────────────────────────

const ownerOnly = (product: string) =>
  new WikiTopicError(403, 'FORBIDDEN', `All maps of the product "${product}" share these topics: only the product's owner changes the list. Sorting a page into one of them works as before.`);

/** The list the map uses, when this person may change it. */
async function listToChange(mapId: string, userId: string): Promise<db.TopicList> {
  const { list, product } = await db.topicListOf(mapId);
  if (product && product.ownerId !== userId) throw ownerOnly(product.name);
  return list;
}

/** The product and the maps in it this person can view; throws unless they own it. */
async function ownedProduct(productId: string, userId: string): Promise<{ list: db.TopicList; maps: MindMap[] }> {
  const r = await readable(userId, productId);
  if ('status' in r) throw new WikiTopicError(404, 'PRODUCT_NOT_FOUND', r.message);
  if (r.product.ownerId !== userId) throw ownerOnly(r.product.name);
  return { list: { of: 'product', id: productId }, maps: r.visible.filter((m) => m.productId === productId) };
}

const notShared = () => new WikiTopicError(409, 'NOT_SHARED', 'Each map of this product has its own topics. Switch on one topic list for the product first.');

async function ownedList(productId: string, userId: string): Promise<{ list: db.TopicList; maps: MindMap[] }> {
  const owned = await ownedProduct(productId, userId);
  if (!(await db.hasSharedTopics(productId))) throw notShared();
  return owned;
}

/**
 * One topic list for all maps of the product, on or off (its owner). On: it
 * starts with the maps' own topics, equal names merged. Off: each map has
 * its own list back as it was, and the product's is gone.
 */
export async function setProductSharedTopics(productId: string, userId: string, on: unknown, ai: AiConsumer | null = null): Promise<WikiTopic[]> {
  const { list } = await ownedProduct(productId, userId);
  if (typeof on !== 'boolean') throw invalid('on must be true or false');
  if (await db.setSharedTopics(productId, on)) await listChanged(list);
  return sharedTopicsForOwner(productId, userId, ai);
}

// ── The topic list ────────────────────────────────────────────────

function topicName(value: unknown): string {
  if (typeof value !== 'string') throw invalid('A topic needs a name');
  const name = cleanWikiTopicName(value);
  const problem = wikiTopicNameProblem(name);
  if (problem) throw invalid(problem);
  return name;
}

/** Throws when a name is there already (whatever its case) or the list gets too long. */
function checkNew(names: string[], current: WikiTopic[]): void {
  const have = new Set(current.map((t) => wikiTopicKey(t.name)));
  for (const name of names) {
    if (have.has(wikiTopicKey(name))) throw new WikiTopicError(409, 'EXISTS', `There is already a topic "${name}"`);
    have.add(wikiTopicKey(name));
  }
  if (names.length > 0 && current.length + names.length > WIKI_TOPICS_MAX) throw invalid(`A wiki has at most ${WIKI_TOPICS_MAX} topics`);
}

/** Who changes a list they may change (`listToChange`, `ownedList`). */
interface By {
  userId: string;
  ai: AiConsumer | null;
}

/** The list after a change of it; a product's is changed by its owner only. */
const listAfter = (list: db.TopicList, by: By): Promise<WikiTopic[]> => (list.of === 'map' ? db.listTopics(list) : sharedTopicsForOwner(list.id, by.userId, by.ai));

async function addTo(list: db.TopicList, by: By, names: unknown): Promise<WikiTopic[]> {
  if (!Array.isArray(names) || names.length === 0) throw invalid('names must be a list with at least one topic name');
  const clean = names.map(topicName);
  await db.addTopics(list, clean, (current) => checkNew(clean, current));
  await listChanged(list);
  return listAfter(list, by);
}

/** `forProduct`: the mark "for the whole product", on a product's list only (services/wikiTopicSharing). */
export interface TopicPatch {
  name?: unknown;
  position?: unknown;
  forProduct?: unknown;
}

async function updateIn(list: db.TopicList, by: By, topicId: string, input: TopicPatch): Promise<WikiTopic[]> {
  const name = input.name === undefined ? undefined : topicName(input.name);
  const { position, forProduct } = input;
  if (position !== undefined && (typeof position !== 'number' || !Number.isInteger(position) || position < 1)) throw invalid('position must be a whole number from 1');
  if (forProduct !== undefined && typeof forProduct !== 'boolean') throw invalid('forProduct must be true or false');
  if (forProduct !== undefined && list.of === 'map') throw invalid('forProduct is for a topic list that all maps of a product share; this map has its own');
  if (name === undefined && position === undefined && forProduct === undefined) throw invalid('name, position or forProduct is required');
  await db.updateTopic(list, topicId, { name, position, forProduct }, (current) => {
    const others = current.filter((t) => t.id !== topicId);
    if (others.length === current.length) throw noTopic(topicId);
    if (name !== undefined && others.some((t) => wikiTopicKey(t.name) === wikiTopicKey(name))) throw new WikiTopicError(409, 'EXISTS', `There is already a topic "${name}"`);
  });
  await listChanged(list);
  return listAfter(list, by);
}

async function deleteFrom(list: db.TopicList, by: By, topicId: string): Promise<WikiTopic[]> {
  if (!UUID.test(topicId) || !(await db.deleteTopic(list, topicId))) throw noTopic(topicId);
  await listChanged(list);
  return listAfter(list, by);
}

/** Add one or more at the end, in this order. Answers the whole list, as every change of it does. */
export const addWikiTopics = async (mapId: string, userId: string, names: unknown, ai: AiConsumer | null = null) => addTo(await listToChange(mapId, userId), { userId, ai }, names);

/** Rename, move (`position` 1 = first) and/or mark for the whole product. */
export const updateWikiTopic = async (mapId: string, userId: string, topicId: string, input: TopicPatch, ai: AiConsumer | null = null) =>
  updateIn(await listToChange(mapId, userId), { userId, ai }, topicId, input);

/** Its pages go to "Not sorted yet"; no page is deleted. */
export const deleteWikiTopic = async (mapId: string, userId: string, topicId: string, ai: AiConsumer | null = null) => deleteFrom(await listToChange(mapId, userId), { userId, ai }, topicId);

export const addProductWikiTopics = async (productId: string, userId: string, names: unknown, ai: AiConsumer | null = null) =>
  addTo((await ownedList(productId, userId)).list, { userId, ai }, names);

export const updateProductWikiTopic = async (productId: string, userId: string, topicId: string, input: TopicPatch, ai: AiConsumer | null = null) =>
  updateIn((await ownedList(productId, userId)).list, { userId, ai }, topicId, input);

export const deleteProductWikiTopic = async (productId: string, userId: string, topicId: string, ai: AiConsumer | null = null) =>
  deleteFrom((await ownedList(productId, userId)).list, { userId, ai }, topicId);

// ── A page's topic ────────────────────────────────────────────────

/** The topic a page of the map is to get. One of a shared list that this person does not get is not there. */
async function topicFor(mapId: string, userId: string, topicId: string, ai: AiConsumer | null = null): Promise<WikiTopic> {
  const { list, product } = await db.topicListOf(mapId);
  const topics = product ? ((await listDocsWithTopics(mapId, userId, ai)).topics ?? []) : await db.listTopics(list);
  const topic = topics.find((t) => t.id === topicId);
  if (!topic) throw noTopic(topicId);
  return { id: topic.id, name: topic.name };
}

const checkPath = (path: string) => {
  if (!canHaveWikiTopic(path)) throw invalid(`'${path}' can't have a topic: only pages under docs/ and Markdown files at the top of the repository can`);
};

/** `topicId: null` = not sorted. The page must be in the repo as `userId` sees it. */
export async function setWikiPageTopic(mapId: string, userId: string, input: { path?: unknown; topicId?: unknown }, ai: AiConsumer | null = null): Promise<{ path: string; topic: WikiTopic | null }> {
  const { path, topicId } = input;
  if (typeof path !== 'string' || !path) throw invalid('path is required');
  if (topicId !== null && typeof topicId !== 'string') throw invalid('topicId must be a topic id, or null for no topic');
  checkPath(path);
  const { list } = await db.topicListOf(mapId);
  const topic = topicId === null ? null : await topicFor(mapId, userId, topicId, ai);
  const { docs } = await listRepoDocs(mapId, userId);
  if (!docs.some((d) => d.path === path)) throw new WikiTopicError(404, 'NOT_FOUND', `No document '${path}'`);
  await db.setPageTopic(list, mapId, path, topic?.id ?? null);
  changed(mapId);
  return { path, topic };
}

// ── The first pages of a topic ────────────────────────────────────

/** The chosen pages, each once, as keys. `known`: the pages of the topic this person may see. */
function chosenPages(pages: unknown, known: ReadonlySet<string>, keyOf: (page: unknown) => string | null, nameOf: (key: string) => string): string[] {
  if (!Array.isArray(pages)) throw invalid('pages must be a list of pages, in order; an empty one takes all picks away');
  const keys = pages.map((p) => {
    const key = keyOf(p);
    if (key === null) throw invalid('Each page needs its path, and in a product its mapId');
    return key;
  });
  if (new Set(keys).size !== keys.length) throw invalid('Each page can be named once');
  if (keys.length > WIKI_FIRST_PAGES_MAX) throw invalid(`A topic has at most ${WIKI_FIRST_PAGES_MAX} first pages`);
  const other = keys.find((k) => !known.has(k));
  if (other !== undefined) throw new WikiTopicError(404, 'NOT_FOUND', `'${nameOf(other)}' is no page of this topic`);
  return keys;
}

/** Stores the picks; those in `kept` stay where they are. */
async function saveFirstPages(list: db.TopicList, topicId: string, chosen: readonly string[], isKept: (page: db.FirstPage) => boolean): Promise<void> {
  await db.updateFirstPages(list, topicId, (stored) => {
    const keyOf = (p: db.FirstPage) => productPageKey(p.mapId, p.path);
    return mergeFirstPages(stored.map(keyOf), new Set(stored.filter(isKept).map(keyOf)), chosen).map((key) => parseProductPageKey(key)!);
  });
  await listChanged(list);
}

/** The first pages of a topic on this map, in order; [] = none. On a shared list the picks of other maps stay. */
export async function setWikiFirstPages(mapId: string, userId: string, topicId: string, paths: unknown, ai: AiConsumer | null = null): Promise<{ topic: WikiTopic; pages: string[] }> {
  const topic = await topicFor(mapId, userId, topicId, ai);
  const { docs, topicList } = await docsWithTopicIds(mapId, userId);
  const known = new Set(docs.filter((d) => d.topicId === topicId).map((d) => d.path));
  const pages = chosenPages(paths, known, (p) => (typeof p === 'string' && p ? p : null), (path) => path);
  await saveFirstPages(topicList, topicId, pages.map((path) => productPageKey(mapId, path)), (p) => p.mapId !== mapId);
  return { topic, pages };
}

/**
 * The first pages of a topic of a product's list, over all its maps. For
 * whoever can edit one of the maps, not only the owner: they pick, move and
 * drop pages of the maps they can edit. The picks they see of other maps
 * must all be named, in the order they have.
 */
export async function setProductFirstPages(productId: string, userId: string, topicId: string, pages: unknown, ai: AiConsumer | null = null): Promise<{ topic: WikiTopic; pages: db.FirstPage[] }> {
  const r = await readable(userId, productId);
  if ('status' in r) throw new WikiTopicError(404, 'PRODUCT_NOT_FOUND', r.message);
  if (!(await db.hasSharedTopics(productId))) throw notShared();
  // A map that can't be read right now: its picks stay.
  const read = (
    await Promise.all(
      r.visible.filter((m) => m.productId === productId).map(async (m) => {
        try {
          return { mapId: m.id, ...(await docsWithTopicIds(m.id, userId)) };
        } catch (err) {
          if (err instanceof RepoDocsError) return null;
          throw err;
        }
      }),
    )
  ).filter((m) => m !== null);
  const editable = new Set(read.filter((m) => !m.reader).map((m) => m.mapId));
  const used = new Set(read.flatMap((m) => m.docs.map((d) => d.topicId ?? null)));
  const topic = (await sharedTopicsOnProduct(r.product, { userId, canEdit: editable.size > 0, ai }, used)).find((t) => t.id === topicId);
  if (!topic) throw noTopic(topicId);
  if (editable.size === 0) throw new WikiTopicError(403, 'FORBIDDEN', 'You need edit permission on a map of the product to pick the first pages of a topic');

  const known = new Set(read.flatMap((m) => m.docs.filter((d) => d.topicId === topicId).map((d) => productPageKey(m.mapId, d.path))));
  const chosen = chosenPages(
    pages,
    known,
    (p) => {
      const { mapId, path } = (p ?? {}) as { mapId?: unknown; path?: unknown };
      return typeof mapId === 'string' && mapId && typeof path === 'string' && path ? productPageKey(mapId, path) : null;
    },
    (key) => parseProductPageKey(key)?.path ?? key,
  );
  const places = wikiFirstPlaces(read.flatMap((m) => m.picks.filter((p) => p.topicId === topicId).map((p) => ({ ...p, key: productPageKey(m.mapId, p.key) }))));
  const mine = (key: string) => editable.has(parseProductPageKey(key)!.mapId);
  const fixed = [...places.keys()].filter((key) => !mine(key));
  if (JSON.stringify(chosen.filter((key) => !mine(key))) !== JSON.stringify(fixed)) {
    throw new WikiTopicError(403, 'FORBIDDEN', 'You can pick, move and drop only pages of maps you can edit. Name the first pages of the other maps too, in the order they have.');
  }
  await saveFirstPages({ of: 'product', id: productId }, topicId, chosen, (p) => !editable.has(p.mapId) && !places.has(productPageKey(p.mapId, p.path)));
  return { topic: { id: topic.id, name: topic.name }, pages: chosen.map((key) => parseProductPageKey(key)!) };
}

/** `proposeRepoDocEdit`; a new page's topic is checked before, as `userId` gets it, and stored after its pull request is open. */
export async function proposeDocWithTopic(mapId: string, input: WikiEditInput, userId: string, proposedBy: string): Promise<ProposeDocEditResult> {
  const { topicId, ...edit } = input;
  if (edit.baseSha !== null) {
    if (topicId) throw invalid('topicId is for a new page (baseSha: null); an existing page has its topic changed directly');
    return proposeRepoDocEdit(mapId, edit, proposedBy);
  }
  const { list } = await db.topicListOf(mapId);
  if (topicId) {
    checkPath(edit.path);
    await topicFor(mapId, userId, topicId);
  }
  const res = await proposeRepoDocEdit(mapId, edit, proposedBy);
  try {
    // A page deleted at this path earlier may have left something. Without a topic the page is the AI's to sort.
    await db.forgetPageTopic(list, mapId, res.path);
    if (topicId) await db.setPageTopic(list, mapId, res.path, topicId);
  } catch (err) {
    // The pull request is open: that is the answer. The page comes in unsorted.
    console.warn(`[wiki] topic of the new page ${res.path} on map ${mapId} was not stored:`, err instanceof Error ? err.message : err);
  }
  return res;
}

// ── Suggest topics ────────────────────────────────────────────────

const AI_TIMEOUT_MS = 120_000;
/** Room in the answer for the "Start here" pages and their reasons. */
const START_HERE_TOKENS = 600;

/** `interactive`: a person waits for the answer. */
export async function askWikiAi(provider: ChatProvider, systemPrompt: string, text: string, maxTokens: number, interactive: boolean): Promise<string> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), AI_TIMEOUT_MS);
  try {
    return await provider.complete({
      systemPrompt,
      parts: [{ text }],
      format: 'json',
      temperature: 0,
      maxTokens,
      signal: abort.signal,
      ...(interactive ? { interactive } : {}),
    });
  } finally {
    clearTimeout(timer);
  }
}

/** The model the map's AI policy allows. Asked before any of its pages is read. */
async function providerFor(mapId: string): Promise<ChatProvider> {
  try {
    return await resolveProviderForMap(mapId);
  } catch (err) {
    if (err instanceof AiPolicyError) throw err;
    throw new WikiTopicError(503, 'AI_UNAVAILABLE', 'No AI is set up on this server. You can still sort the pages by hand.');
  }
}

/** The pages of the map's sidebar in its order, by their own titles, except those in `skip`. */
async function pagesToAsk(mapId: string, docs: RepoDocsList['docs'], skip: ReadonlySet<string>): Promise<WikiSuggestPage[]> {
  const readable = docs.filter((d) => canHaveWikiTopic(d.path));
  const texts = await readListedDocTexts(mapId, readable);
  return wikiSidebarPages(buildWiki(readable.map((d) => ({ path: d.path, text: texts.get(d.path) ?? null }))))
    .filter((p) => !skip.has(p.path))
    .slice(0, WIKI_SUGGEST_PAGES_MAX)
    .map(({ path }) => ({ path, title: wikiTitle(path, texts.get(path) ?? null), text: texts.get(path) ?? null }));
}

/** What the map's sidebar lists as "Not sorted yet", with the same titles. */
async function unsortedPages(mapId: string, userId: string): Promise<WikiSuggestPage[]> {
  const docs = await listDocsWithTopicIds(mapId, userId);
  return pagesToAsk(mapId, docs, new Set(docs.filter((d) => d.topicId).map((d) => d.path)));
}

const noAnswer = (mapId: string, err: unknown) => {
  console.warn(`[wiki] topic suggestion for map ${mapId} failed:`, err instanceof Error ? err.message : err);
  return new WikiTopicError(502, 'AI_FAILED', 'The AI did not answer. Try again later, or sort the pages by hand.');
};
const unusable = () => new WikiTopicError(502, 'AI_FAILED', 'The AI gave no usable answer. Try again, or sort the pages by hand.');

/** One map's pages, one question to its own model. */
async function suggestFor(mapId: string, provider: ChatProvider, topics: string[], pages: WikiSuggestPage[]): Promise<Pick<WikiTopicSuggestion, 'topics' | 'pages'>> {
  const raw = await askWikiAi(provider, WIKI_TOPICS_SYSTEM_PROMPT, wikiTopicsMessage(topics, pages), wikiTopicsMaxTokens(pages.length), true).catch((err) => {
    throw noAnswer(mapId, err);
  });
  const reply = parseWikiTopicsReply(raw, topics, pages.map((p) => p.path));
  if (!reply) throw unusable();
  return reply;
}

/** For someone who gets no topic, the map has none. */
const getsNoTopic = async (mapId: string, userId: string) => ((await listDocsWithTopics(mapId, userId)).topics ?? []).length === 0;

const nothingToSort = () => new WikiTopicError(409, 'NOTHING_TO_SORT', 'Every page already has a topic.');

/** Ask the map's AI for a topic per unsorted page and store it, in place of topics suggested earlier. Changes no topic. */
export async function suggestWikiTopics(mapId: string, userId: string, ai: AiConsumer | null = null): Promise<WikiTopicSuggestion | null> {
  const provider = await providerFor(mapId);
  const { list, product } = await db.topicListOf(mapId);
  // On a shared list: the names that both this person and the map's AI may get.
  const topics = (product ? ((await listDocsWithTopics(mapId, userId, consumerOf(provider))).topics ?? []) : await db.listTopics(list)).map((t) => t.name);
  // Not the owner of the shared list: only topics that are there can be approved, so only those are proposed.
  const fixed = product !== null && product.ownerId !== userId;
  if (fixed && topics.length === 0) {
    if (await getsNoTopic(mapId, userId)) throw ownerOnly(product.name);
    throw new WikiTopicError(502, 'AI_FAILED', "None of the topics here may go to this map's AI. Sort the pages by hand, or ask the product's owner to mark topics for the whole product.");
  }
  const pages = await unsortedPages(mapId, userId);
  if (pages.length === 0) throw nothingToSort();
  let reply = await suggestFor(mapId, provider, topics, pages);
  if (fixed) {
    reply = { topics, pages: reply.pages.map((p) => ({ ...p, topic: p.topic !== null && topics.includes(p.topic) ? p.topic : null })) };
    if (reply.pages.every((p) => p.topic === null)) throw new WikiTopicError(502, 'AI_FAILED', "The AI found no page that fits the product's topics. Sort the pages by hand, or ask the product's owner to add topics.");
  }
  // "Start here" pages that wait were not asked about: they still wait.
  const before = await openSuggestion({ list, mapId }, await listDocsWithTopicIds(mapId, userId));
  await db.saveSuggestion({ list, mapId }, { ...reply, startHere: before?.startHere ?? [] });
  // Nobody decided on the moves it replaces: the structure check asks again.
  if (before?.pages.some((p) => p.from)) await db.setStructureAskedFor(list, mapId, null);
  changed(mapId);
  return getWikiTopicSuggestion(mapId, userId, ai);
}

/**
 * "Propose a structure": ask the map's AI for what the map has none of —
 * topics with their pages, "Start here" pages, or both — and store it for
 * a person to approve. A proposal that already waits comes back as it is.
 * On a product's shared list only its owner gets topics proposed: nobody
 * else could approve them.
 */
export async function suggestWikiStructure(mapId: string, userId: string, ai: AiConsumer | null = null): Promise<WikiTopicSuggestion | null> {
  const [map] = await pg.select({ name: maps.name, description: maps.description, archivedAt: maps.archivedAt }).from(maps).where(eq(maps.id, mapId));
  if (!map) throw new WikiTopicError(404, 'NOT_FOUND', `Map ${mapId} not found`);
  if (map.archivedAt) throw new WikiTopicError(409, 'ARCHIVED', 'This map is archived.');
  const provider = await providerFor(mapId);
  const { list, product } = await db.topicListOf(mapId);
  const [topics, pinned] = await Promise.all([db.listTopics(list), db.countStartHere(mapId)]);
  const fixed = product !== null && product.ownerId !== userId;
  const missing = { topics: topics.length === 0 && !fixed, startHere: pinned === 0 };
  if (!missing.topics && !missing.startHere) {
    if (fixed && (await getsNoTopic(mapId, userId))) throw ownerOnly(product.name);
    throw new WikiTopicError(409, 'NOTHING_TO_SORT', 'The wiki already has topics and "Start here" pages.');
  }
  const asSeen = await listDocsWithTopics(mapId, userId, ai);
  const { docs } = asSeen;
  const waiting = await openSuggestion({ list, mapId }, docs, asSeen.topics);
  if (waiting && proposesMissing(waiting, missing)) {
    // Topics in it that are not this person's to approve are not in the answer.
    return product ? (suggestionAsSeen(waiting, asSeen.topics ?? [], !fixed, topics) ?? { ...waiting, topics: [], pages: [] }) : waiting;
  }

  const pages = await pagesToAsk(mapId, docs, new Set());
  if (pages.length === 0) throw new WikiTopicError(409, 'NOTHING_TO_SORT', 'The wiki has no pages yet.');
  const raw = await askWikiAi(provider, wikiStructurePrompt(missing), wikiStructureMessage(map, pages), wikiTopicsMaxTokens(pages.length) + START_HERE_TOKENS, true).catch((err) => {
    throw noAnswer(mapId, err);
  });
  const reply = parseWikiStructureReply(raw, missing, pages.map((p) => p.path));
  if (!reply) throw unusable();
  // New topics that wait on a map with topics were not asked about: they still wait.
  const before = missing.topics ? null : await openSuggestion({ list, mapId }, await listDocsWithTopicIds(mapId, userId));
  await db.saveSuggestion({ list, mapId }, before ? { ...reply, topics: before.topics, pages: before.pages, reason: before.reason } : reply);
  changed(mapId);
  return getWikiTopicSuggestion(mapId, userId, ai);
}

export async function getWikiTopicSuggestion(mapId: string, userId: string, ai: AiConsumer | null = null): Promise<WikiTopicSuggestion | null> {
  const { list } = await db.topicListOf(mapId);
  return suggestionFor({ list, mapId }, await listDocsWithTopics(mapId, userId, ai));
}

const decided = () => new WikiTopicError(404, 'NOT_FOUND', 'This suggestion no longer waits: someone approved or dropped it, or asked for a new one.');

/** What the person reviewed, checked: their topic names, and the pages with one of them or none (null). */
function reviewed(input: { topics?: unknown; pages?: unknown }): Pick<WikiTopicSuggestion, 'topics' | 'pages'> {
  if (!Array.isArray(input.topics) || !Array.isArray(input.pages)) throw invalid('topics (names) and pages ({ path, topic }) are required lists');
  const topics = input.topics.map(topicName);
  const names = new Set(topics.map(wikiTopicKey));
  const pages: WikiTopicSuggestion['pages'] = [];
  for (const p of input.pages as Array<{ path?: unknown; topic?: unknown } | null>) {
    if (typeof p?.path !== 'string') throw invalid('Each page needs a path');
    const topic = p.topic === null ? null : topicName(p.topic);
    if (topic !== null && !names.has(wikiTopicKey(topic))) throw invalid(`"${topic}" is not one of the topics sent along`);
    pages.push({ path: p.path, topic });
  }
  return { topics, pages };
}

/** The paths of the map a topic can be set on, as this person sees them. */
const sortablePaths = async (mapId: string, userId: string) => new Set((await listRepoDocs(mapId, userId)).docs.map((d) => d.path).filter(canHaveWikiTopic));

type SuggestedPages = WikiTopicSuggestion['pages'];

/**
 * These pages of a map as they are now, for "a person said no to this": what
 * brings the suggestion back is a change against it. `whole`: all of it was
 * refused, so for a large topic that includes the pages that would have
 * stayed; splitting it the other way round is the same suggestion.
 */
async function refusedPages(list: db.TopicList, mapId: string, pages: SuggestedPages, whole: boolean): Promise<WikiDroppedPage[]> {
  const refused = new Set(pages.filter((p) => p.topic !== null).map((p) => p.path));
  if (refused.size === 0) return [];
  const [{ docs }, rows, topics] = await Promise.all([listRepoDocs(mapId, undefined, { titles: true }), db.pageTopics(list, mapId), db.listTopics(list)]);
  const state = pageStates(docs, rows, topics);
  const split = new Set(whole ? state.filter((p) => refused.has(p.path) && p.fromPages > WIKI_TOPIC_LARGE).map((p) => p.from) : []);
  return state.filter((p) => refused.has(p.path) || (p.from !== null && split.has(p.from)));
}

/** Every page that can have a topic, as `isDroppedWikiSuggestion` compares it. */
export function pageStates(docs: RepoDocsList['docs'], rows: ReadonlyMap<string, db.PageTopicRow>, topics: readonly WikiTopic[]): WikiDroppedPage[] {
  const names = new Map(topics.map((t) => [t.id, wikiTopicKey(t.name)]));
  const pages = docs.filter((d) => canHaveWikiTopic(d.path)).map((d) => ({ ...d, from: names.get(rows.get(d.path)?.topicId ?? '') ?? null }));
  const count = new Map<string | null, number>();
  for (const p of pages) count.set(p.from, (count.get(p.from) ?? 0) + 1);
  return pages.map((p) => ({ path: p.path, title: p.title ?? wikiTitle(p.path, null), size: p.size, from: p.from, fromPages: p.from === null ? 0 : count.get(p.from)! }));
}

/** `refusedPages`, but a repo that can't be read never stops a person from deciding; then the check only knows what it asked. */
const refusedOrNone = (list: db.TopicList, mapId: string, pages: SuggestedPages, whole: boolean) =>
  refusedPages(list, mapId, pages, whole).catch((err) => {
    if (!(err instanceof RepoDocsError)) throw err;
    return [];
  });

/** Of a suggestion, the pages that did not get a new topic, and whether that is all of them. */
function leftOut(suggested: SuggestedPages, approved: ReadonlyArray<{ path: string; topic: string | null }>): { pages: SuggestedPages; whole: boolean } {
  const given = new Set(approved.filter((p) => p.topic !== null).map((p) => p.path));
  const proposed = suggested.filter((p) => p.topic !== null);
  const pages = proposed.filter((p) => !given.has(p.path));
  return { pages, whole: pages.length === proposed.length };
}

/** Apply what the person reviewed: their topic names, the pages they gave a topic (`topic: null` = leave it as it is: unsorted, or in the topic it has), and the paths to pin under "Start here" (none when absent). */
export async function approveWikiTopicSuggestion(mapId: string, userId: string, id: string, input: { topics?: unknown; pages?: unknown; startHere?: unknown }, ai: AiConsumer | null = null): Promise<WikiTopic[]> {
  const { topics, pages } = reviewed(input);
  const pins = input.startHere ?? [];
  if (!Array.isArray(pins) || pins.some((p) => typeof p !== 'string')) throw invalid('startHere must be a list of page paths');
  const pinPaths = [...new Set(pins as string[])];
  if (pinPaths.length > WIKI_START_HERE_MAX) throw invalid(`At most ${WIKI_START_HERE_MAX} pages can be pinned under "Start here" at once`);
  if (!UUID.test(id)) throw decided();
  const { list, product } = await db.topicListOf(mapId);
  const there = await sortablePaths(mapId, userId);
  const startHere = await Promise.all(
    pinPaths
      .filter((path) => there.has(path))
      .map(async (docPath) => ({ docPath, label: defaultLabel(await readRepoDoc(mapId, docPath, userId).then((d) => d.text, () => ''), docPath, null).slice(0, LABEL_MAX) })),
  );
  const approved = { topics, pages: pages.filter((p) => there.has(p.path)).map((p) => ({ ...p, mapId })), startHere, by: userId };
  // A name that is on the list but not for this person is refused like one that is not on it: the answer confirms neither.
  const fixed = product !== null && product.ownerId !== userId;
  const mine = new Set(fixed ? ((await listDocsWithTopics(mapId, userId)).topics ?? []).map((t) => wikiTopicKey(t.name)) : []);
  // As it is before the approval moves the others.
  const suggested = await db.getSuggestion({ list, mapId });
  const rest = leftOut(suggested?.id === id ? suggested.pages : [], pages);
  const refused = await refusedOrNone(list, mapId, rest.pages, rest.whole);
  const ok = await db.applySuggestion({ list, mapId }, id, approved, (current, added) => {
    if (fixed && (added.length > 0 || topics.some((name) => !mine.has(wikiTopicKey(name))))) throw ownerOnly(product.name);
    checkNew(added, current);
  });
  if (!ok) throw decided();
  if (refused.length > 0) await db.addDroppedPages(list, mapId, refused);
  await listChanged(list);
  return product ? ((await listDocsWithTopics(mapId, userId, ai)).topics ?? []) : db.listTopics(list);
}

export async function dropWikiTopicSuggestion(mapId: string, id: string): Promise<void> {
  const { list } = await db.topicListOf(mapId);
  const suggested = await db.getSuggestion({ list, mapId });
  if (!UUID.test(id) || suggested?.id !== id) throw decided();
  const refused = await refusedOrNone(list, mapId, suggested.pages, true);
  if (!(await db.dropSuggestion({ list, mapId }, id))) throw decided();
  if (refused.length > 0) await db.addDroppedPages(list, mapId, refused);
  changed(mapId);
}

// ── Suggest topics for the whole product (its owner) ──────────────

/** Of the product's maps, those whose pages this person may sort: edit on the map, as for one page. */
async function mapsToSort(maps: MindMap[], userId: string): Promise<MindMap[]> {
  const readers = await Promise.all(maps.map((m) => isReader(m.id, userId)));
  return maps.filter((_, i) => !readers[i]);
}

/**
 * Every map is asked about on its own, so its pages reach only the model its
 * own AI policy allows; the topics found for one map are offered to the next
 * when that one's AI may get names from there (services/wikiTopicSharing).
 * A map whose policy forbids AI, or whose repo can't be read, is left out.
 */
export async function suggestProductTopics(productId: string, userId: string, ai: AiConsumer | null = null): Promise<WikiTopicSuggestion | null> {
  const { list, maps } = await ownedList(productId, userId);
  const shared = await db.listSharedTopics(productId);
  // Proposed so far; each counts as from the maps whose pages it was proposed for.
  const fresh: db.SharedTopic[] = [];
  const byName = new Map(shared.map((t) => [wikiTopicKey(t.name), t]));
  const pages: WikiTopicSuggestion['pages'] = [];
  let problem: unknown = null;
  for (const m of await mapsToSort(maps, userId)) {
    try {
      const provider = await providerFor(m.id);
      const open = await unsortedPages(m.id, userId);
      if (open.length === 0) continue;
      const offered = await topicsForAi([...shared, ...fresh], consumerOf(provider));
      const reply = await suggestFor(m.id, provider, offered.map((t) => t.name), open);
      const topicOf = (name: string): string => {
        let topic = byName.get(wikiTopicKey(name));
        if (!topic) {
          topic = { id: '', name, forProduct: false, fromMaps: [] };
          byName.set(wikiTopicKey(name), topic);
          fresh.push(topic);
        }
        if (fresh.includes(topic) && !topic.fromMaps.includes(m.id)) topic.fromMaps.push(m.id);
        return topic.name;
      };
      pages.push(...reply.pages.map((p) => ({ path: productPageKey(m.id, p.path), topic: p.topic === null ? null : topicOf(p.topic) })));
    } catch (err) {
      if (!(err instanceof WikiTopicError || err instanceof AiPolicyError || err instanceof RepoDocsError)) throw err;
      // A map without a repo has no pages: no reason to report.
      if (!(err instanceof RepoDocsError && err.code === 'NO_REPO')) problem ??= err;
    }
  }
  if (pages.length === 0) throw problem ?? nothingToSort();
  await db.saveSuggestion({ list, mapId: null }, { topics: [...shared, ...fresh].map((t) => t.name), pages, startHere: [] });
  await listChanged(list);
  return getProductTopicSuggestion(productId, userId, ai);
}

export async function getProductTopicSuggestion(productId: string, userId: string, ai: AiConsumer | null = null): Promise<WikiTopicSuggestion | null> {
  const { list, maps } = await ownedList(productId, userId);
  const s = await db.getSuggestion({ list, mapId: null });
  if (!s) return null;
  const open = new Set<string>();
  await Promise.all(
    (await mapsToSort(maps, userId)).map(async (m) => {
      // A map that can't be read right now: its pages come back with it.
      const docs = await listDocsWithTopicIds(m.id, userId).catch(() => []);
      for (const d of docs) if (!d.topicId) open.add(productPageKey(m.id, d.path));
    }),
  );
  const pages = s.pages.filter((p) => open.has(p.path));
  if (pages.length === 0) return null;
  const [mine, inList] = await Promise.all([sharedTopicsForOwner(productId, userId, ai), db.listTopics(list)]);
  return suggestionAsSeen({ ...s, pages }, mine, true, inList);
}

export async function approveProductTopicSuggestion(productId: string, userId: string, id: string, input: { topics?: unknown; pages?: unknown }, ai: AiConsumer | null = null): Promise<WikiTopic[]> {
  const { list, maps } = await ownedList(productId, userId);
  const { topics, pages } = reviewed(input);
  if (!UUID.test(id)) throw decided();
  const asked = pages.flatMap((p) => {
    const at = parseProductPageKey(p.path);
    return at ? [{ ...at, topic: p.topic }] : [];
  });
  // A repo that can't be read now refuses the whole approval: it would lose that map's part.
  const there = new Map<string, Set<string>>();
  for (const m of await mapsToSort(maps, userId)) if (asked.some((p) => p.mapId === m.id)) there.set(m.id, await sortablePaths(m.id, userId));
  const ok = await db.applySuggestion({ list, mapId: null }, id, { topics, pages: asked.filter((p) => there.get(p.mapId)?.has(p.path)), startHere: [], by: userId }, (current, added) => checkNew(added, current));
  if (!ok) throw decided();
  await listChanged(list);
  return sharedTopicsForOwner(productId, userId, ai);
}

export async function dropProductTopicSuggestion(productId: string, userId: string, id: string): Promise<void> {
  const { list } = await ownedList(productId, userId);
  const suggested = await db.getSuggestion({ list, mapId: null });
  if (!UUID.test(id) || suggested?.id !== id || !(await db.dropSuggestion({ list, mapId: null }, id))) throw decided();
  // The check of each map must not bring its part back.
  const byMap = new Map<string, SuggestedPages>();
  for (const p of suggested.pages) {
    const at = parseProductPageKey(p.path);
    if (at) byMap.set(at.mapId, [...(byMap.get(at.mapId) ?? []), { path: at.path, topic: p.topic }]);
  }
  const members = new Set(await listProductMapIds(productId));
  for (const [mapId, pages] of byMap) {
    const refused = members.has(mapId) ? await refusedOrNone(list, mapId, pages, true) : [];
    if (refused.length > 0) await db.addDroppedPages(list, mapId, refused);
  }
  await listChanged(list);
}
