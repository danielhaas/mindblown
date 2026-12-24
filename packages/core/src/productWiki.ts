/**
 * The product wiki: the wikis of all maps of a product read as one. Shapes
 * and pure rules; who sees what is decided in server services/productWiki.
 *
 *   - A page is identified by its map AND its path, so `docs/setup.md` of two
 *     repos are two pages. `productPageKey` is that pair as one string.
 *   - Each map's pages and titles follow its own wiki's rules (wiki.ts).
 *   - With one topic list for the whole product, the pages of all maps are
 *     grouped by it; before that is switched on, by map.
 *   - A main page stands before the pages it covers (wikiOverlaps.ts); the
 *     picked first pages of a topic stand before all others.
 */
import { buildWiki, byTitle, topicPagesFirst, wikiSidebarPages, type WikiDocInput, type WikiPageLink, type WikiStructure } from './wiki.js';
import { mainPagesFirst, type WikiMainPageLink } from './wikiOverlaps.js';
import type { WikiSearchHit } from './wikiSearch.js';
import type { WikiTopic } from './wikiTopics.js';

export interface ProductWikiPage {
  mapId: string;
  /** Repo path in that map's repository. */
  path: string;
  title: string;
  /** One of the product's topics; null = not sorted, or the product has no list of its own. Not in `topics`: its name may not go to the AI that asked. */
  topicId: string | null;
  /** Its place among the first pages of that topic, over all maps; 1 = first. Absent = not picked. */
  topicFirst?: number;
}

/** One of the maps' "Start here" bookmarks. */
export interface ProductWikiStartLink {
  id: string;
  mapId: string;
  path: string;
  headingId: string | null;
  label: string;
}

/** GET /api/products/:id/wiki, as one reader sees it: maps they can't view are in no part of it. */
export interface ProductWiki {
  product: { id: string; name: string; isOwner: boolean };
  /** The product has one topic list for all its maps. */
  sharedTopics: boolean;
  /** That list in order. The owner gets all of it, others the topics with a page they may see; who can edit one of the maps also those marked for the whole product. */
  topics: WikiTopic[];
  /** The maps whose wiki could be read. `canEdit`: this reader may write pages there. */
  maps: Array<{ id: string; name: string; canEdit: boolean }>;
  /** Maps the reader can view whose repository could not be read just now, or that have none (`noRepo`). */
  missing: Array<{ id: string; name: string; noRepo: boolean; reason: string }>;
  pages: ProductWikiPage[];
  startHere: ProductWikiStartLink[];
  /** Pages whose subject another page explains in full (wikiOverlaps.ts); only where this reader can open both. */
  mainPages: WikiMainPageLink[];
}

/** One found page; `path` is the path in the map's repository. */
export interface ProductWikiHit extends WikiSearchHit {
  mapId: string;
  mapName: string;
  /** The main page on this page's subject, when the reader can open it. It stands before this hit when both match. */
  mainPage?: WikiMainPageLink['main'];
}

/** GET /api/products/:id/wiki/search, best match first. */
export interface ProductWikiSearch {
  hits: ProductWikiHit[];
  /** There are more than `hits`. */
  more: boolean;
  missing: ProductWiki['missing'];
}

export const productPageKey = (mapId: string, path: string): string => `${mapId}/${path}`;

/** Null when it is no such key. A map id holds no slash, a path may. */
export function parseProductPageKey(key: string): { mapId: string; path: string } | null {
  const at = key.indexOf('/');
  return at > 0 && at < key.length - 1 ? { mapId: key.slice(0, at), path: key.slice(at + 1) } : null;
}

/** A page of the product wiki: in its own map's Wiki tab, with the product's sidebar. Without a path, that map's Wiki tab. */
export function productPageHref(productId: string, mapId: string, path: string | null, headingId: string | null = null): string {
  const p = new URLSearchParams({ product: productId, map: mapId, view: 'wiki' });
  if (path) p.set('page', path);
  if (path && headingId) p.set('at', headingId);
  return `/?${p}`;
}

/** The pages one map brings, in its own sidebar's order. `topics` are the ones its `topicId`s name. */
export function productWikiPages(mapId: string, docs: readonly WikiDocInput[], topics: readonly WikiTopic[]): ProductWikiPage[] {
  const known = new Set(topics.map((t) => t.id));
  const topicOf = new Map(docs.map((d) => [d.path, d.topicId != null && known.has(d.topicId) ? d.topicId : null]));
  return wikiSidebarPages(buildWiki(docs, topics)).map(({ path, title }) => ({ mapId, path, title, topicId: topicOf.get(path) ?? null }));
}

/**
 * The product wiki in the shape the wiki's sidebar and start page draw:
 * each page's `path` is its key and `label` its map's name.
 */
export function productWikiStructure(wiki: Pick<ProductWiki, 'sharedTopics' | 'topics' | 'maps' | 'pages' | 'mainPages'>): WikiStructure {
  const mainOf = new Map(wiki.mainPages.map((m) => [productPageKey(m.mapId, m.path), productPageKey(m.main.mapId, m.main.path)]));
  const ordered = (pages: WikiPageLink[]) => mainPagesFirst(pages, (p) => p.path, (key) => mainOf.get(key));
  const names = new Map(wiki.maps.map((m) => [m.id, m.name]));
  const link = (p: ProductWikiPage): WikiPageLink => ({ path: productPageKey(p.mapId, p.path), title: p.title, label: names.get(p.mapId) ?? '' });
  const none: WikiStructure = { overview: null, topics: [], reference: [], groups: [], other: [], missing: [] };
  if (!wiki.sharedTopics) {
    return { ...none, groups: wiki.maps.map((m) => ({ dir: m.name, pages: ordered(wiki.pages.filter((p) => p.mapId === m.id).map(link)) })).filter((g) => g.pages.length > 0) };
  }
  const known = new Set(wiki.topics.map((t) => t.id));
  const topics = [...wiki.topics, null].map((topic) => ({
    topic,
    pages: topicPagesFirst(ordered(wiki.pages
      .filter((p) => (p.topicId !== null && known.has(p.topicId) ? p.topicId : null) === (topic?.id ?? null))
      .map((p) => ({ ...link(p), ...(topic && p.topicFirst !== undefined ? { topicFirst: p.topicFirst } : {}) }))
      .sort((a, b) => byTitle(a, b) || a.label!.localeCompare(b.label!)))),
  }));
  return { ...none, topics: topics.filter((t) => t.pages.length > 0) };
}
