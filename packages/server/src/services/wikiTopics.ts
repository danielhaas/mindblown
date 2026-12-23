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
 * services/wikiTopicSort.
 *
 * All but the list need edit on the map: the route / chat guard checks it.
 * An editor sees every page, so a suggestion shows them nothing new.
 *
 * A product can have one list for all its maps (db/wikiTopics `topicListOf`).
 * Then everything above works on that list for each of them, with one rule
 * more: only the product's owner changes the list itself. Sorting a page
 * into it still needs edit on the page's map, nothing else. The `…Product…`
 * functions are the same for the list as a whole; they check the owner here.
 */
import { eq } from 'drizzle-orm';
import {
  buildWiki,
  canHaveWikiTopic,
  cleanWikiTopicName,
  parseProductPageKey,
  parseWikiStructureReply,
  parseWikiTopicsReply,
  productPageKey,
  wikiSidebarPages,
  wikiStructureMessage,
  wikiStructurePrompt,
  wikiTitle,
  wikiTopicKey,
  wikiTopicNameProblem,
  wikiTopicsMaxTokens,
  wikiTopicsMessage,
  WIKI_START_HERE_MAX,
  WIKI_SUGGEST_PAGES_MAX,
  WIKI_TOPICS_MAX,
  WIKI_TOPICS_SYSTEM_PROMPT,
  type MindMap,
  type WikiStructureMissing,
  type WikiSuggestPage,
  type WikiTopic,
  type WikiTopicSuggestion,
} from '@mindblown/core';
import type { ProposeDocEditInput, ProposeDocEditResult, RepoDocsList } from '@mindblown/tool-kit';
import { db as pg } from '../db/connection.js';
import { maps } from '../db/schema.js';
import * as db from '../db/wikiTopics.js';
import { listProductMapIds } from '../db/products.js';
import { resolveProviderForMap, AiPolicyError } from '../ai/policy.js';
import type { ChatProvider } from '../ai/providers/types.js';
import { broadcast } from '../ws.js';
import { readable } from './products.js';
import { isReader } from './readerVisibility.js';
import { listRepoDocs, proposeRepoDocEdit, readListedDocTexts, readRepoDoc, RepoDocsError } from './repoDocs.js';
import { defaultLabel, LABEL_MAX } from './wikiBookmarks.js';
import { mainPagesFor } from './wikiMainPages.js';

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

/** `listRepoDocs` for a person (null = not signed in), with the pages' titles and the topics they may see. */
export async function listDocsWithTopics(mapId: string, viewer: string | null): Promise<RepoDocsList> {
  const { list: topicList, product } = await db.topicListOf(mapId);
  const [list, topics, byPath] = await Promise.all([listRepoDocs(mapId, viewer, { titles: true }), db.listTopics(topicList), db.pageTopics(topicList, mapId)]);
  const [reader, mainPages] = await Promise.all([viewer ? isReader(mapId, viewer) : true, mainPagesFor(mapId, viewer, list.docs)]);
  const docs = list.docs.map((doc): RepoDocsList['docs'][number] => {
    const mainPage = mainPages.get(doc.path);
    const d = mainPage ? { ...doc, mainPage } : doc;
    const row = canHaveWikiTopic(d.path) ? byPath.get(d.path) : undefined;
    if (!row?.topicId) return d;
    return { ...d, topicId: row.topicId, ...(row.setBy === 'ai' && !reader ? { topicByAi: true as const } : {}) };
  });
  const seen = new Set(docs.map((d) => d.topicId));
  const res: RepoDocsList = {
    ...list,
    docs,
    topics: reader ? topics.filter((t) => seen.has(t.id)) : topics,
    ...(product ? { sharedTopics: { productId: product.id, productName: product.name, canEdit: product.ownerId === viewer } } : {}),
  };
  const waits = !reader && canApprove(await openSuggestion({ list: topicList, mapId }, docs), res);
  return waits ? { ...res, topicSuggestionWaits: true } : res;
}

/**
 * The map's suggestion that waits, without the pages that are gone or have
 * a topic by now, and without "Start here" once the team has pinned
 * something; null when nothing is left to decide.
 */
export async function openSuggestion(scope: db.SuggestionScope, docs: RepoDocsList['docs']): Promise<WikiTopicSuggestion | null> {
  const s = await db.getSuggestion(scope);
  if (!s) return null;
  const open = new Set(docs.filter((d) => !d.topicId).map((d) => d.path));
  const pages = s.pages.filter((p) => open.has(p.path));
  const there = new Map(docs.map((d) => [d.path, d]));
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

/** New topics for a shared list are its owner's to approve: the map's other editors are not asked. */
function canApprove(s: WikiTopicSuggestion | null, { topics = [], sharedTopics }: RepoDocsList): boolean {
  if (!s) return false;
  const have = new Set(topics.map((t) => wikiTopicKey(t.name)));
  return !sharedTopics || sharedTopics.canEdit || s.topics.every((name) => have.has(wikiTopicKey(name)));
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

async function ownedList(productId: string, userId: string): Promise<{ list: db.TopicList; maps: MindMap[] }> {
  const owned = await ownedProduct(productId, userId);
  if (!(await db.hasSharedTopics(productId))) throw new WikiTopicError(409, 'NOT_SHARED', 'Each map of this product has its own topics. Switch on one topic list for the product first.');
  return owned;
}

/**
 * One topic list for all maps of the product, on or off (its owner). On: it
 * starts with the maps' own topics, equal names merged. Off: each map has
 * its own list back as it was, and the product's is gone.
 */
export async function setProductSharedTopics(productId: string, userId: string, on: unknown): Promise<WikiTopic[]> {
  const { list } = await ownedProduct(productId, userId);
  if (typeof on !== 'boolean') throw invalid('on must be true or false');
  if (await db.setSharedTopics(productId, on)) await listChanged(list);
  return db.listTopics(list);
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

async function addTo(list: db.TopicList, names: unknown): Promise<WikiTopic[]> {
  if (!Array.isArray(names) || names.length === 0) throw invalid('names must be a list with at least one topic name');
  const clean = names.map(topicName);
  await db.addTopics(list, clean, (current) => checkNew(clean, current));
  await listChanged(list);
  return db.listTopics(list);
}

async function updateIn(list: db.TopicList, topicId: string, input: { name?: unknown; position?: unknown }): Promise<WikiTopic[]> {
  const name = input.name === undefined ? undefined : topicName(input.name);
  const position = input.position;
  if (position !== undefined && (typeof position !== 'number' || !Number.isInteger(position) || position < 1)) throw invalid('position must be a whole number from 1');
  if (name === undefined && position === undefined) throw invalid('name or position is required');
  await db.updateTopic(list, topicId, { name, position }, (current) => {
    const others = current.filter((t) => t.id !== topicId);
    if (others.length === current.length) throw noTopic(topicId);
    if (name !== undefined && others.some((t) => wikiTopicKey(t.name) === wikiTopicKey(name))) throw new WikiTopicError(409, 'EXISTS', `There is already a topic "${name}"`);
  });
  await listChanged(list);
  return db.listTopics(list);
}

async function deleteFrom(list: db.TopicList, topicId: string): Promise<WikiTopic[]> {
  if (!UUID.test(topicId) || !(await db.deleteTopic(list, topicId))) throw noTopic(topicId);
  await listChanged(list);
  return db.listTopics(list);
}

/** Add one or more at the end, in this order. Answers the whole list, as every change of it does. */
export const addWikiTopics = async (mapId: string, userId: string, names: unknown) => addTo(await listToChange(mapId, userId), names);

/** Rename and/or move (`position` 1 = first). */
export const updateWikiTopic = async (mapId: string, userId: string, topicId: string, input: { name?: unknown; position?: unknown }) =>
  updateIn(await listToChange(mapId, userId), topicId, input);

/** Its pages go to "Not sorted yet"; no page is deleted. */
export const deleteWikiTopic = async (mapId: string, userId: string, topicId: string) => deleteFrom(await listToChange(mapId, userId), topicId);

export const addProductWikiTopics = async (productId: string, userId: string, names: unknown) => addTo((await ownedList(productId, userId)).list, names);

export const updateProductWikiTopic = async (productId: string, userId: string, topicId: string, input: { name?: unknown; position?: unknown }) =>
  updateIn((await ownedList(productId, userId)).list, topicId, input);

export const deleteProductWikiTopic = async (productId: string, userId: string, topicId: string) => deleteFrom((await ownedList(productId, userId)).list, topicId);

// ── A page's topic ────────────────────────────────────────────────

async function topicIn(list: db.TopicList, topicId: unknown): Promise<WikiTopic> {
  const topic = (await db.listTopics(list)).find((t) => t.id === topicId);
  if (!topic) throw noTopic(topicId);
  return topic;
}

const checkPath = (path: string) => {
  if (!canHaveWikiTopic(path)) throw invalid(`'${path}' can't have a topic: only pages under docs/ and Markdown files at the top of the repository can`);
};

/** `topicId: null` = not sorted. The page must be in the repo as `userId` sees it. */
export async function setWikiPageTopic(mapId: string, userId: string, input: { path?: unknown; topicId?: unknown }): Promise<{ path: string; topic: WikiTopic | null }> {
  const { path, topicId } = input;
  if (typeof path !== 'string' || !path) throw invalid('path is required');
  if (topicId !== null && typeof topicId !== 'string') throw invalid('topicId must be a topic id, or null for no topic');
  checkPath(path);
  const { list } = await db.topicListOf(mapId);
  const topic = topicId === null ? null : await topicIn(list, topicId);
  const { docs } = await listRepoDocs(mapId, userId);
  if (!docs.some((d) => d.path === path)) throw new WikiTopicError(404, 'NOT_FOUND', `No document '${path}'`);
  await db.setPageTopic(list, mapId, path, topic?.id ?? null);
  changed(mapId);
  return { path, topic };
}

/** `proposeRepoDocEdit`; a new page's topic is checked before and stored after its pull request is open. */
export async function proposeDocWithTopic(mapId: string, input: ProposeDocEditInput, proposedBy: string): Promise<ProposeDocEditResult> {
  const { topicId, ...edit } = input;
  if (edit.baseSha !== null) {
    if (topicId) throw invalid('topicId is for a new page (baseSha: null); an existing page has its topic changed directly');
    return proposeRepoDocEdit(mapId, edit, proposedBy);
  }
  const { list } = await db.topicListOf(mapId);
  if (topicId) {
    checkPath(edit.path);
    await topicIn(list, topicId);
  }
  const res = await proposeRepoDocEdit(mapId, edit, proposedBy);
  try {
    if (topicId) await db.setPageTopic(list, mapId, res.path, topicId);
    // A page deleted at this path earlier may have left something. Without a topic the page is the AI's to sort.
    else await db.forgetPageTopic(list, mapId, res.path);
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
export function askForTopics(provider: ChatProvider, topics: readonly string[], pages: readonly WikiSuggestPage[], interactive: boolean): Promise<string> {
  return ask(provider, WIKI_TOPICS_SYSTEM_PROMPT, wikiTopicsMessage(topics, pages), wikiTopicsMaxTokens(pages.length), interactive);
}

async function ask(provider: ChatProvider, systemPrompt: string, text: string, maxTokens: number, interactive: boolean): Promise<string> {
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
  const { docs } = await listDocsWithTopics(mapId, userId);
  return pagesToAsk(mapId, docs, new Set(docs.filter((d) => d.topicId).map((d) => d.path)));
}

const noAnswer = (mapId: string, err: unknown) => {
  console.warn(`[wiki] topic suggestion for map ${mapId} failed:`, err instanceof Error ? err.message : err);
  return new WikiTopicError(502, 'AI_FAILED', 'The AI did not answer. Try again later, or sort the pages by hand.');
};
const unusable = () => new WikiTopicError(502, 'AI_FAILED', 'The AI gave no usable answer. Try again, or sort the pages by hand.');

/** One map's pages, one question to its own model. */
async function suggestFor(mapId: string, provider: ChatProvider, topics: string[], pages: WikiSuggestPage[]): Promise<Pick<WikiTopicSuggestion, 'topics' | 'pages'>> {
  const raw = await askForTopics(provider, topics, pages, true).catch((err) => {
    throw noAnswer(mapId, err);
  });
  const reply = parseWikiTopicsReply(raw, topics, pages.map((p) => p.path));
  if (!reply) throw unusable();
  return reply;
}

const nothingToSort = () => new WikiTopicError(409, 'NOTHING_TO_SORT', 'Every page already has a topic.');

/** Ask the map's AI for a topic per unsorted page and store it, in place of topics suggested earlier. Changes no topic. */
export async function suggestWikiTopics(mapId: string, userId: string): Promise<WikiTopicSuggestion | null> {
  const provider = await providerFor(mapId);
  const { list, product } = await db.topicListOf(mapId);
  const topics = (await db.listTopics(list)).map((t) => t.name);
  // Not the owner of the shared list: only topics that are there can be approved, so only those are proposed.
  const fixed = product !== null && product.ownerId !== userId;
  if (fixed && topics.length === 0) throw ownerOnly(product.name);
  const pages = await unsortedPages(mapId, userId);
  if (pages.length === 0) throw nothingToSort();
  let reply = await suggestFor(mapId, provider, topics, pages);
  if (fixed) {
    reply = { topics, pages: reply.pages.map((p) => ({ ...p, topic: p.topic !== null && topics.includes(p.topic) ? p.topic : null })) };
    if (reply.pages.every((p) => p.topic === null)) throw new WikiTopicError(502, 'AI_FAILED', "The AI found no page that fits the product's topics. Sort the pages by hand, or ask the product's owner to add topics.");
  }
  // "Start here" pages that wait were not asked about: they still wait.
  await db.saveSuggestion({ list, mapId }, { ...reply, startHere: (await getWikiTopicSuggestion(mapId, userId))?.startHere ?? [] });
  changed(mapId);
  return getWikiTopicSuggestion(mapId, userId);
}

/**
 * "Propose a structure": ask the map's AI for what the map has none of —
 * topics with their pages, "Start here" pages, or both — and store it for
 * a person to approve. A proposal that already waits comes back as it is.
 * On a product's shared list only its owner gets topics proposed: nobody
 * else could approve them.
 */
export async function suggestWikiStructure(mapId: string, userId: string): Promise<WikiTopicSuggestion | null> {
  const [map] = await pg.select({ name: maps.name, description: maps.description, archivedAt: maps.archivedAt }).from(maps).where(eq(maps.id, mapId));
  if (!map) throw new WikiTopicError(404, 'NOT_FOUND', `Map ${mapId} not found`);
  if (map.archivedAt) throw new WikiTopicError(409, 'ARCHIVED', 'This map is archived.');
  const provider = await providerFor(mapId);
  const { list, product } = await db.topicListOf(mapId);
  const [topics, pinned] = await Promise.all([db.listTopics(list), db.countStartHere(mapId)]);
  const fixed = product !== null && product.ownerId !== userId;
  const missing = { topics: topics.length === 0 && !fixed, startHere: pinned === 0 };
  if (!missing.topics && !missing.startHere) {
    if (fixed && topics.length === 0) throw ownerOnly(product.name);
    throw new WikiTopicError(409, 'NOTHING_TO_SORT', 'The wiki already has topics and "Start here" pages.');
  }
  const { docs } = await listDocsWithTopics(mapId, userId);
  const waiting = await openSuggestion({ list, mapId }, docs);
  if (proposesMissing(waiting, missing)) return waiting;

  const pages = await pagesToAsk(mapId, docs, new Set());
  if (pages.length === 0) throw new WikiTopicError(409, 'NOTHING_TO_SORT', 'The wiki has no pages yet.');
  const raw = await ask(provider, wikiStructurePrompt(missing), wikiStructureMessage(map, pages), wikiTopicsMaxTokens(pages.length) + START_HERE_TOKENS, true).catch((err) => {
    throw noAnswer(mapId, err);
  });
  const reply = parseWikiStructureReply(raw, missing, pages.map((p) => p.path));
  if (!reply) throw unusable();
  // New topics that wait on a map with topics were not asked about: they still wait.
  const before = missing.topics ? null : await getWikiTopicSuggestion(mapId, userId);
  await db.saveSuggestion({ list, mapId }, before ? { ...reply, topics: before.topics, pages: before.pages } : reply);
  changed(mapId);
  return getWikiTopicSuggestion(mapId, userId);
}

export async function getWikiTopicSuggestion(mapId: string, userId: string): Promise<WikiTopicSuggestion | null> {
  const { list } = await db.topicListOf(mapId);
  const docs = await listDocsWithTopics(mapId, userId);
  const s = await openSuggestion({ list, mapId }, docs.docs);
  return canApprove(s, docs) ? s : null;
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

/** Apply what the person reviewed: their topic names, the pages they gave a topic (`topic: null` = leave it unsorted), and the paths to pin under "Start here" (none when absent). */
export async function approveWikiTopicSuggestion(mapId: string, userId: string, id: string, input: { topics?: unknown; pages?: unknown; startHere?: unknown }): Promise<WikiTopic[]> {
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
  const ok = await db.applySuggestion({ list, mapId }, id, approved, (current, added) => {
    if (added.length > 0 && product && product.ownerId !== userId) throw ownerOnly(product.name);
    checkNew(added, current);
  });
  if (!ok) throw decided();
  await listChanged(list);
  return db.listTopics(list);
}

export async function dropWikiTopicSuggestion(mapId: string, id: string): Promise<void> {
  const { list } = await db.topicListOf(mapId);
  if (!UUID.test(id) || !(await db.dropSuggestion({ list, mapId }, id))) throw decided();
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
 * own AI policy allows; the topics found for one map are offered to the next.
 * A map whose policy forbids AI, or whose repo can't be read, is left out.
 */
export async function suggestProductTopics(productId: string, userId: string): Promise<WikiTopicSuggestion | null> {
  const { list, maps } = await ownedList(productId, userId);
  let topics = (await db.listTopics(list)).map((t) => t.name);
  const pages: WikiTopicSuggestion['pages'] = [];
  let problem: unknown = null;
  for (const m of await mapsToSort(maps, userId)) {
    try {
      const provider = await providerFor(m.id);
      const open = await unsortedPages(m.id, userId);
      if (open.length === 0) continue;
      const reply = await suggestFor(m.id, provider, topics, open);
      topics = reply.topics;
      pages.push(...reply.pages.map((p) => ({ path: productPageKey(m.id, p.path), topic: p.topic })));
    } catch (err) {
      if (!(err instanceof WikiTopicError || err instanceof AiPolicyError || err instanceof RepoDocsError)) throw err;
      // A map without a repo has no pages: no reason to report.
      if (!(err instanceof RepoDocsError && err.code === 'NO_REPO')) problem ??= err;
    }
  }
  if (pages.length === 0) throw problem ?? nothingToSort();
  await db.saveSuggestion({ list, mapId: null }, { topics, pages, startHere: [] });
  await listChanged(list);
  return getProductTopicSuggestion(productId, userId);
}

export async function getProductTopicSuggestion(productId: string, userId: string): Promise<WikiTopicSuggestion | null> {
  const { list, maps } = await ownedList(productId, userId);
  const s = await db.getSuggestion({ list, mapId: null });
  if (!s) return null;
  const open = new Set<string>();
  await Promise.all(
    (await mapsToSort(maps, userId)).map(async (m) => {
      // A map that can't be read right now: its pages come back with it.
      const docs = await listDocsWithTopics(m.id, userId).then((l) => l.docs, () => []);
      for (const d of docs) if (!d.topicId) open.add(productPageKey(m.id, d.path));
    }),
  );
  const pages = s.pages.filter((p) => open.has(p.path));
  return pages.length > 0 ? { ...s, pages } : null;
}

export async function approveProductTopicSuggestion(productId: string, userId: string, id: string, input: { topics?: unknown; pages?: unknown }): Promise<WikiTopic[]> {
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
  return db.listTopics(list);
}

export async function dropProductTopicSuggestion(productId: string, userId: string, id: string): Promise<void> {
  const { list } = await ownedList(productId, userId);
  if (!UUID.test(id) || !(await db.dropSuggestion({ list, mapId: null }, id))) throw decided();
  await listChanged(list);
}
