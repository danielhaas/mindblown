/**
 * The product wiki, read: start page, sidebar and search over the wikis of
 * all maps of a product (shapes in core productWiki.ts). Nothing here is
 * stored; opening, editing and creating a page go through the page's map.
 *
 * Access is decided per map, with that map's own rules: only maps the reader
 * can view count (`readable`, as on the product overview), and of each only
 * the docs its doc list answers this reader. A map they can't view is in no
 * title, count, topic or "missing" line.
 *
 * A map whose repo can't be read is named in `missing`; the others show.
 */
import { createHash } from 'node:crypto';
import {
  canHaveWikiTopic,
  indexWiki,
  mainHitsFirst,
  parseProductPageKey,
  productPageKey,
  productWikiPages,
  searchWiki,
  wikiFirstPlaces,
  type MindMap,
  type Product,
  type ProductWiki,
  type ProductWikiPage,
  type ProductWikiSearch,
  type ProductWikiStartLink,
  type WikiMainPageLink,
  type WikiSearchIndex,
} from '@mindblown/core';
import type { RepoDocsList } from '@mindblown/tool-kit';
import type { AiConsumer } from '../ai/policy.js';
import { mainPagesIn } from '../db/wikiOverlaps.js';
import { hasSharedTopics, listTopics } from '../db/wikiTopics.js';
import { listWikiBookmarks } from '../db/wikiBookmarks.js';
import { readable, type ProductAccessError } from './products.js';
import { readListedDocTexts, RepoDocsError } from './repoDocs.js';
import { docsWithTopicIds } from './wikiTopics.js';
import { sharedTopicsOnProduct } from './wikiTopicSharing.js';

/** One map's pages with their texts. `key` changes when a page, its text or its topic does. */
interface MapPages {
  key: string;
  pages: ProductWikiPage[];
  texts: Map<string, string | null>;
}

/**
 * Titles come from the texts and the search index from all of them, so both
 * are kept while nothing changed: a page poll or a keystroke reads no blob.
 * The keys are made of what the reader may see, so two readers with
 * different rights never share an entry. Bounded, oldest out first.
 */
const mapPages = new Map<string, MapPages>();
const indexes = new Map<string, WikiSearchIndex>();
const MAP_PAGES_MAX = 40;
const INDEXES_MAX = 8;

function remember<T>(cache: Map<string, T>, max: number, key: string, value: T): T {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > max) cache.delete(cache.keys().next().value!);
  return value;
}

/** Test seam. */
export function _resetProductWikiForTests(): void {
  mapPages.clear();
  indexes.clear();
}

interface ReadMap extends MapPages {
  /** The files behind the pages, as this reader's doc list has them. */
  docs: Map<string, RepoDocsList['docs'][number]>;
  /** Of these, the picked first pages of their topics; `key` is the path. */
  picks: Array<{ key: string; topicId: string; rank: number }>;
  repoUrl: string;
  canEdit: boolean;
  startHere: ProductWikiStartLink[];
}

async function readMap(m: MindMap, userId: string): Promise<ReadMap> {
  const [{ list, docs: all, picks, topicList, reader }, bookmarks] = await Promise.all([docsWithTopicIds(m.id, userId), listWikiBookmarks(m.id, userId)]);
  const docs = all.filter((d) => canHaveWikiTopic(d.path));
  // Order the pages; the names go no further than the key.
  const topics = await listTopics(topicList);
  const key = createHash('sha256')
    .update(JSON.stringify([m.id, docs.map((d) => [d.path, d.sha, d.topicId]), topics]))
    .digest('hex');
  let read = mapPages.get(key);
  if (!read) {
    const texts = await readListedDocTexts(m.id, docs);
    read = { key, texts, pages: productWikiPages(m.id, docs.map((d) => ({ path: d.path, text: texts.get(d.path) ?? null, topicId: d.topicId })), topics) };
    // A text that could not be read is asked for again next time.
    if (docs.every((d) => texts.has(d.path))) remember(mapPages, MAP_PAGES_MAX, key, read);
  }
  const visible = new Set(all.map((d) => d.path));
  return {
    ...read,
    docs: new Map(docs.map((d) => [d.path, d])),
    picks,
    repoUrl: list.repo.webUrl,
    canEdit: !reader,
    startHere: bookmarks
      .filter((b) => b.scope === 'team' && visible.has(b.docPath))
      .map((b) => ({ id: b.id, mapId: m.id, path: b.docPath, headingId: b.headingId, label: b.label })),
  };
}

export interface LoadedProductWiki {
  product: Product;
  read: Array<{ map: MindMap; data: ReadMap }>;
  missing: ProductWiki['missing'];
}

/** The main pages where this reader can open both pages; `id` is the decision's. */
export async function mainPagesOf(l: LoadedProductWiki): Promise<WikiMainPageLink[]> {
  const titles = new Map(l.read.flatMap(({ data }) => data.pages.map((p) => [productPageKey(p.mapId, p.path), p.title])));
  return (await mainPagesIn(l.read.map(({ map }) => map.id))).flatMap((m) => {
    const title = titles.get(productPageKey(m.mainMapId, m.mainPath));
    return title === undefined || !titles.has(productPageKey(m.mapId, m.docPath)) ? [] : [{ id: m.groupId, mapId: m.mapId, path: m.docPath, main: { mapId: m.mainMapId, path: m.mainPath, title } }];
  });
}

/** Every page of the product this person can open, with its text. */
export async function loadProductWiki(userId: string, productId: string): Promise<LoadedProductWiki | ProductAccessError> {
  const r = await readable(userId, productId);
  if ('status' in r) return r;
  const maps = r.visible.filter((m) => m.productId === r.product.id).sort((a, b) => a.name.localeCompare(b.name));
  const missing: ProductWiki['missing'] = [];
  const read = await Promise.all(
    maps.map(async (map) => {
      try {
        return { map, data: await readMap(map, userId) };
      } catch (err) {
        const known = err instanceof RepoDocsError;
        if (!known) console.error(`[wiki] map ${map.id} is missing in the wiki of product ${productId}:`, err);
        missing.push({ id: map.id, name: map.name, noRepo: known && err.code === 'NO_REPO', reason: known ? err.message : 'Its wiki could not be read' });
        return null;
      }
    }),
  );
  return { product: r.product, read: read.filter((x) => x !== null), missing: missing.sort((a, b) => a.name.localeCompare(b.name)) };
}

/** `ai`: an AI asks for the person; a page's topic it may not get the name of is not in `topics`. */
export async function getProductWiki(userId: string, productId: string, ai: AiConsumer | null = null): Promise<ProductWiki | ProductAccessError> {
  const l = await loadProductWiki(userId, productId);
  if ('status' in l) return l;
  const isOwner = l.product.ownerId === userId;
  const sharedTopics = await hasSharedTopics(l.product.id);
  const known = new Set(sharedTopics ? (await listTopics({ of: 'product', id: l.product.id })).map((t) => t.id) : []);
  // Off: a page's topic is its own map's, which means nothing here.
  const places = wikiFirstPlaces(l.read.flatMap(({ map, data }) => data.picks.filter((p) => known.has(p.topicId)).map((p) => ({ ...p, key: productPageKey(map.id, p.key) }))));
  const pages = l.read.flatMap(({ data }) =>
    data.pages.map((p): ProductWikiPage => {
      const topicFirst = places.get(productPageKey(p.mapId, p.path));
      return { ...p, topicId: p.topicId !== null && known.has(p.topicId) ? p.topicId : null, ...(topicFirst ? { topicFirst } : {}) };
    }),
  );
  const used = new Set(pages.map((p) => p.topicId));
  return {
    product: { id: l.product.id, name: l.product.name, isOwner },
    sharedTopics,
    topics: sharedTopics ? await sharedTopicsOnProduct(l.product, { userId, canEdit: l.read.some(({ data }) => data.canEdit), ai }, used) : [],
    maps: l.read.map(({ map, data }) => ({ id: map.id, name: map.name, canEdit: data.canEdit })),
    missing: l.missing,
    pages,
    startHere: l.read.flatMap(({ data }) => data.startHere),
    mainPages: await mainPagesOf(l),
  };
}

const HITS_MAX = 50;

/** The pages that match, best first whichever map they are in — the Wiki tab's own search (core wikiSearch.ts). */
export async function searchProductWiki(userId: string, productId: string, query: string): Promise<ProductWikiSearch | ProductAccessError> {
  const l = await loadProductWiki(userId, productId);
  if ('status' in l) return l;
  const names = new Map(l.read.map(({ map }) => [map.id, map.name]));
  const key = l.read.map(({ data }) => data.key).join();
  const complete = l.read.every(({ data }) => mapPages.has(data.key));
  let index = complete ? indexes.get(key) : undefined;
  if (!index) {
    index = indexWiki(
      l.read.flatMap(({ data }) => data.pages.map((p) => ({ path: productPageKey(p.mapId, p.path), title: p.title, text: data.texts.get(p.path) ?? null, matchPath: p.path }))),
    );
    if (complete) remember(indexes, INDEXES_MAX, key, index);
  }
  const found = searchWiki(index, query, HITS_MAX + 1);
  const mainOf = new Map((await mainPagesOf(l)).map((m) => [productPageKey(m.mapId, m.path), m.main]));
  const mainKey = (key: string) => {
    const main = mainOf.get(key);
    return main && productPageKey(main.mapId, main.path);
  };
  return {
    hits: mainHitsFirst(found.slice(0, HITS_MAX), mainKey).map((h) => {
      const { mapId, path } = parseProductPageKey(h.path)!;
      const mainPage = mainOf.get(h.path);
      return { ...h, path, mapId, mapName: names.get(mapId)!, ...(mainPage ? { mainPage } : {}) };
    }),
    more: found.length > HITS_MAX,
    missing: l.missing,
  };
}
