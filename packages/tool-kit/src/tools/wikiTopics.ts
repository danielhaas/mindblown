/**
 * Wiki topics: the map's own ordered topic list, and the topic of each wiki
 * page. View on the map reads them, edit changes them. An agent can have
 * the map's AI propose the structure of a wiki that has none
 * (propose_wiki_structure) and read the suggestion that waits
 * (get_wiki_topic_suggestion); the approval is a person's, in the Wiki tab.
 *
 * With `productId` the same tools work on a product's wiki: the pages of all
 * its maps the caller can view, and the topic list those maps share.
 */
import { z } from 'zod';
import {
  canHaveWikiTopic,
  isWikiPagePath,
  productWikiStructure,
  parseProductPageKey,
  productPageKey,
  topicPagesFirst,
  WIKI_FIRST_PAGES_MAX,
  WIKI_TOPIC_NAME_MAX,
  WIKI_UNSORTED,
  wikiTopicSharingText,
  type ProductWiki,
  type WikiPageLink,
  type WikiTopic,
  type WikiTopicSuggestion,
} from '@mindblown/core';
import type { ToolBackend } from '../backend.js';
import { defineTool } from '../spec.js';

/** `sharing` comes to the owner of a product's list only. */
const topicLine = (t: WikiTopic, i: number) => `${i + 1}. ${t.name} [id: ${t.id}]${t.sharing ? ` (${wikiTopicSharingText(t.sharing)})` : ''}`;

const listText = (topics: WikiTopic[], none = 'The map has no topics now.') => (topics.length > 0 ? `The topics now:\n${topics.map(topicLine).join('\n')}` : none);

/** On a page an editor picked as one of its topic's first pages. */
const firstText = (p: { topicFirst?: number }) => (p.topicFirst === undefined ? '' : ` (first page ${p.topicFirst})`);

/** Pages whose topic the server left unnamed: sorted, only not for this AI to know. */
const UNNAMED = 'Sorted, but the AI policy of a map keeps the topic\'s name from you (leave these as they are)';

const PRODUCT_ID = z.string().uuid().optional();
const needsMap = () => new Error('mapId is required (or productId, for the wiki of a whole product)');

const missingText = (missing: ProductWiki['missing']) => missing.map((m) => `NOTE: the pages of map "${m.name}" (mapId: ${m.id}) are missing here: ${m.reason}`);

const mainPageText = (m: { mapId: string; path: string; title: string }) => ` · main page: ${m.title} — ${m.path} (mapId: ${m.mapId})`;

export function renderProductWiki(w: ProductWiki): string {
  const mainOf = new Map(w.mainPages.map((m) => [productPageKey(m.mapId, m.path), m.main]));
  const pageLine = (p: WikiPageLink) => {
    const { mapId, path } = parseProductPageKey(p.path)!;
    const main = mainOf.get(p.path);
    return `   - ${p.title} — ${path} · map ${p.label} (mapId: ${mapId})${firstText(p)}${main ? mainPageText(main) : ''}`;
  };
  const s = productWikiStructure(w);
  const section = (head: string, pages: WikiPageLink[]) => `${head}\n${pages.length > 0 ? pages.map(pageLine).join('\n') : '   (no pages)'}`;
  const named = new Set(w.topics.map((t) => t.id));
  const unnamed = new Set(w.pages.filter((p) => p.topicId !== null && !named.has(p.topicId)).map((p) => productPageKey(p.mapId, p.path)));
  const rest = s.topics.find((t) => t.topic === null)?.pages ?? [];
  const last = [
    { head: UNNAMED, pages: rest.filter((p) => unnamed.has(p.path)) },
    { head: WIKI_UNSORTED, pages: rest.filter((p) => !unnamed.has(p.path)) },
  ];
  const lines = [
    `Wiki of the product ${w.product.name}: ${w.pages.length} page${w.pages.length === 1 ? '' : 's'} in ${w.maps.length} map${w.maps.length === 1 ? '' : 's'} you can view. Read one with read_doc(mapId, path).`,
    ...missingText(w.missing),
    ...(w.sharedTopics
      ? [...w.topics.map((t, i) => section(topicLine(t, i), s.topics.find((g) => g.topic?.id === t.id)?.pages ?? [])), ...last.filter((g) => g.pages.length > 0).map((g) => section(g.head, g.pages))]
      : [
          `Each map has its own topics; the pages are listed by map.${w.product.isOwner ? ' share_wiki_topics gives the product one list.' : ''}`,
          ...s.groups.map((g) => section(g.dir, g.pages)),
        ]),
  ];
  return lines.join('\n');
}

export const listWikiTopicsTool = defineTool({
  name: 'list_wiki_topics',
  description: `The map's wiki topics in their order, with id and pages, as the Wiki sidebar groups them; pages without a topic come last under "${WIKI_UNSORTED}". "(sorted by AI)", shown to callers with edit: the map's AI chose the topic and nobody has confirmed it; "only half fits": it found no better one. A last line says when a suggestion waits (get_wiki_topic_suggestion). "(first page 1)": an editor picked it to come first in its topic. Change a page's topic with set_page_topic, a topic's first pages with set_topic_first_pages, the list with edit_wiki_topics. With productId (instead of mapId): the wiki of the whole product, i.e. the pages of all its maps you can view, each with its map, by the product's topics, without the AI mark. Of a list the maps of a product share you get the topics with a page you may see and, with edit on a map, those marked "for the whole product"; the product's owner gets all, each with who gets its name. A name from a map whose AI policy forbids your model is left out until the owner marks the topic.`,
  schema: {
    mapId: z.string().optional().describe('The map ID'),
    productId: PRODUCT_ID.describe('A product ID (list_products): the wiki of all its maps; mapId is then not used'),
  },
  handler: async (backend, { mapId, productId }) => {
    if (productId) return renderProductWiki(await backend.getProductWiki(productId));
    if (!mapId) throw needsMap();
    const { docs, topics = [], sharedTopics, topicSuggestionWaits } = await backend.listRepoDocs(mapId);
    const sortable = docs.filter((d) => canHaveWikiTopic(d.path));
    const has = new Set(topics.map((t) => t.id));
    const unnamed = sortable.filter((d) => d.topicId && !has.has(d.topicId));
    if (topics.length === 0 && unnamed.length === 0) return 'This map has no wiki topics: its pages are grouped by folder. Add topics with edit_wiki_topics.';
    const pages = (list: typeof docs) => (list.length > 0 ? list.map((d) => `   - ${d.path}${firstText(d)}${d.topicByAi ? ` (sorted by AI${d.topicWeakFit ? ', only half fits' : ''})` : ''}`).join('\n') : '   (no pages)');
    // Root-level Markdown without a topic is not a page of the wiki, except the README.
    const unsorted = sortable.filter((d) => !d.topicId && (isWikiPagePath(d.path) || /^readme\./i.test(d.path)));
    return [
      ...(sharedTopics ? [`All maps of the product "${sharedTopics.productName}" (productId: ${sharedTopics.productId}) share these topics; its owner changes the list.`] : []),
      ...topics.map((t, i) => `${topicLine(t, i)}\n${pages(topicPagesFirst(sortable.filter((d) => d.topicId === t.id)))}`),
      ...(unnamed.length > 0 ? [`${UNNAMED}\n${pages(unnamed)}`] : []),
      ...(unsorted.length > 0 ? [`${WIKI_UNSORTED}\n${pages(unsorted)}`] : []),
      ...(topicSuggestionWaits ? ['A suggestion for these topics waits for a person: read it with get_wiki_topic_suggestion.'] : []),
    ].join('\n');
  },
});

export const setPageTopicTool = defineTool({
  name: 'set_page_topic',
  description:
    'Put one wiki page under a topic, or take its topic away. A page has one topic or none; the file itself is not touched. The AI that sorts new pages changes neither a topic set here nor "no topic" set here. Setting the topic a page already has confirms it. Works for pages under docs/ and Markdown files at the top of the repo. Needs edit permission on the map. In a product with one topic list, use the page\'s own mapId and a topic of the product.',
  schema: {
    mapId: z.string().describe('The map ID'),
    path: z.string().min(1).describe('Repo-relative path of the page, as list_docs prints it'),
    topicId: z.string().min(1).nullable().describe(`The topic's id from list_wiki_topics; null = no topic ("${WIKI_UNSORTED}")`),
  },
  handler: async (backend, { mapId, path, topicId }) => {
    const res = await backend.setWikiPageTopic(mapId, path, topicId);
    return res.topic ? `${res.path} is now under "${res.topic.name}".` : `${res.path} has no topic now ("${WIKI_UNSORTED}").`;
  },
});

export const setTopicFirstPagesTool = defineTool({
  name: 'set_topic_first_pages',
  description: `Pick the pages of a wiki topic that come first: on its card on the start page, in the opened topic and in the sidebar. Up to ${WIKI_FIRST_PAGES_MAX}, in order; they replace the picks there are, and the other pages follow by title. An empty list takes all picks away. A page that is moved to another topic, renamed or deleted drops out. Needs edit permission on the map. On a list the maps of a product share, mapId sets the picks of that map's pages and leaves the other maps' alone; productId sets the order over all its maps. There you can change only pages of maps you can edit, and must name the other picks too, in the order they have.`,
  schema: {
    mapId: z.string().optional().describe('The map ID'),
    productId: PRODUCT_ID.describe('A product ID (list_products) whose maps share one topic list; mapId is then not used'),
    topicId: z.string().min(1).describe('The topic (from list_wiki_topics)'),
    pages: z
      .array(z.object({ path: z.string().min(1).describe('Repo-relative path of the page, as list_wiki_topics prints it'), mapId: z.string().optional().describe("With productId: the page's map") }))
      .max(WIKI_FIRST_PAGES_MAX)
      .describe('The first pages, in order; [] = none'),
  },
  handler: async (backend, { mapId, productId, topicId, pages }) => {
    const text = (topic: WikiTopic, paths: string[]) =>
      paths.length > 0 ? `"${topic.name}" now starts with:\n${paths.map((p, i) => `${i + 1}. ${p}`).join('\n')}` : `"${topic.name}" has no first pages now: its pages are listed by title.`;
    if (productId) {
      const refs = pages.map((p) => {
        if (!p.mapId) throw new Error(`With productId each page needs its mapId (from list_wiki_topics): ${p.path}`);
        return { mapId: p.mapId, path: p.path };
      });
      const res = await backend.setProductFirstPages(productId, topicId, refs);
      return text(res.topic, res.pages.map((p) => `${p.path} (mapId: ${p.mapId})`));
    }
    if (!mapId) throw needsMap();
    const other = pages.find((p) => p.mapId && p.mapId !== mapId);
    if (other) throw new Error(`${other.path} is a page of another map: use productId to order pages of several maps`);
    const res = await backend.setWikiFirstPages(mapId, topicId, pages.map((p) => p.path));
    return text(res.topic, res.pages);
  },
});

type TopicPatch = Parameters<ToolBackend['updateWikiTopic']>[2];

/** The three changes of a list: the product's, or the map's. */
function topicListOf(backend: ToolBackend, { mapId, productId }: { mapId?: string; productId?: string }) {
  if (productId) {
    return {
      add: (names: string[]) => backend.addProductWikiTopics(productId, names),
      update: (id: string, input: TopicPatch) => backend.updateProductWikiTopic(productId, id, input),
      remove: (id: string) => backend.deleteProductWikiTopic(productId, id),
    };
  }
  if (!mapId) throw needsMap();
  return {
    add: (names: string[]) => backend.addWikiTopics(mapId, names),
    update: (id: string, input: TopicPatch) => backend.updateWikiTopic(mapId, id, input),
    remove: (id: string) => backend.deleteWikiTopic(mapId, id),
  };
}

export const editWikiTopicsTool = defineTool({
  name: 'edit_wiki_topics',
  description: `Change the map's wiki topic list, one change per call: "add" (name) puts a new topic at the end, "rename" (topicId, name), "move" (topicId, position; 1 = first), "delete" (topicId). Deleting a topic never deletes a page: its pages go to "${WIKI_UNSORTED}". Every reader sees the change at once. Needs edit permission on the map. With productId (instead of mapId): the topic list all maps of the product share. Changing that one, through either id, needs you to own the product. Only there: "mark" (topicId, forProduct) says whether a topic is for the whole product, i.e. everyone who can edit one of its maps sees the name and their AI gets it. A topic you add is; one that came from a map is not, until you mark it.`,
  schema: {
    mapId: z.string().optional().describe('The map ID'),
    productId: PRODUCT_ID.describe("A product ID (list_products): its shared topic list; mapId is then not used"),
    action: z.enum(['add', 'rename', 'move', 'delete', 'mark']),
    topicId: z.string().optional().describe('The topic to change (from list_wiki_topics); not for add'),
    name: z.string().max(WIKI_TOPIC_NAME_MAX).optional().describe('For add and rename: a short name, e.g. "How it works"'),
    position: z.number().int().min(1).optional().describe('For move: the new place in the list, 1 = first'),
    forProduct: z.boolean().optional().describe('For mark: true = for the whole product, false = take the mark away'),
  },
  handler: async (backend, { mapId, productId, action, topicId, name, position, forProduct }) => {
    const list = topicListOf(backend, { mapId, productId });
    const text = (topics: WikiTopic[]) => listText(topics, productId ? 'The product has no topics now.' : undefined);
    if (action === 'add') {
      if (!name) throw new Error('add needs a name');
      return text(await list.add([name]));
    }
    if (!topicId) throw new Error(`${action} needs a topicId (from list_wiki_topics)`);
    if (action === 'delete') return text(await list.remove(topicId));
    if (action === 'rename') {
      if (!name) throw new Error('rename needs a name');
      return text(await list.update(topicId, { name }));
    }
    if (action === 'mark') {
      if (forProduct === undefined) throw new Error('mark needs forProduct (true or false)');
      return text(await list.update(topicId, { forProduct }));
    }
    if (position === undefined) throw new Error('move needs a position');
    return text(await list.update(topicId, { position }));
  },
});

export const shareWikiTopicsTool = defineTool({
  name: 'share_wiki_topics',
  description:
    "Give a product one wiki topic list for all its maps (on: true), or each map its own again (on: false). On: the list starts with the maps' own topics, equal names merged, and every page keeps its topic; from then on the maps' Wiki tabs and topic tools use it. Who gets the names: you, and people with a page in the topic that they may see; an AI only when every map the name came from allows it. Marking a topic (edit_wiki_topics, \"mark\") gives its name to everyone who can edit one of the maps, and to their AI. Off: each map has its own list back as it was before, and the product's list with everything sorted into it since is deleted. Needs you to own the product.",
  schema: {
    productId: z.string().uuid().describe('The product id (list_products)'),
    on: z.boolean().describe('true = one list for the product; false = one per map, as before'),
  },
  handler: async (backend, { productId, on }) => {
    const topics = await backend.setProductSharedTopics(productId, on);
    return on ? `All maps of the product share one topic list. ${listText(topics, 'It has no topics yet; add some with edit_wiki_topics.')}` : 'Each map of the product has its own topic list again.';
  },
});

export const searchProductWikiTool = defineTool({
  name: 'search_product_wiki',
  description:
    'Search the wiki pages of all maps of a product you can view, best match first whichever map a page is in. Matches titles, headings and text, ignoring case and accents, with typos; "double quotes" search an exact phrase. Each hit names its map; read it with read_doc(mapId, path).',
  schema: {
    productId: z.string().uuid().describe('The product id (list_products)'),
    query: z.string().min(1).describe('What to look for'),
  },
  handler: async (backend, { productId, query }) => {
    const { hits, more, missing } = await backend.searchProductWiki(productId, query);
    const lines = hits.map((h) => `- ${h.title} — ${h.path} · map ${h.mapName} (mapId: ${h.mapId})${h.close ? ' · close match' : ''}${h.mainPage ? mainPageText(h.mainPage) : ''}${h.snippet ? `\n    ${h.snippet}` : ''}`);
    return [hits.length > 0 ? `${more ? `The best ${hits.length}` : hits.length} page${hits.length === 1 ? '' : 's'}:` : `No page matches "${query}".`, ...lines, ...missingText(missing)].join('\n');
  },
});

export const proposeWikiStructureTool = defineTool({
  name: 'propose_wiki_structure',
  description:
    'The Wiki setup card\'s "Propose a structure": the map\'s AI reads the wiki pages and proposes what the map has none of — up to 8 topics with the pages sorted into them, and 2 to 5 "Start here" pages with a reason each. Topics and pins that exist are kept. Changes nothing: the proposal waits until a person reviews and approves it in the Wiki tab (More > Edit topics). One that already waits comes back as it is. Takes up to two minutes. Needs edit permission and a map whose AI policy allows a model.',
  schema: {
    mapId: z.string().describe('The map ID'),
  },
  handler: async (backend, { mapId }) => {
    const s = await backend.proposeWikiStructure(mapId);
    if (!s) return 'Nothing is left to propose: the wiki was set up in the meantime.';
    const pages = (topic: string | null) => s.pages.filter((p) => p.topic === topic).map((p) => `   - ${p.path}`);
    const topics = s.topics.map((t, i) => [`${i + 1}. ${t}`, ...pages(t)].join('\n'));
    const unsorted = pages(null);
    return [
      'Proposed, nothing is changed yet. A person approves it in the Wiki tab: More > Edit topics.',
      ...(s.pages.length > 0 ? ['', 'Topics:', ...topics, ...(unsorted.length > 0 ? [`${WIKI_UNSORTED}\n${unsorted.join('\n')}`] : [])] : []),
      ...(s.startHere.length > 0
        ? ['', 'Start here:', ...s.startHere.map((p, i) => `${i + 1}. ${p.path}${p.reason ? ` — ${p.reason}` : ''}${p.readerHidden ? ` (view-only readers don't see this page: ${p.readerHidden})` : ''}`)]
        : []),
    ].join('\n');
  },
});

const APPROVAL = 'Nothing is changed yet. A person approves, changes or drops it in the Wiki tab: More > Edit topics.';

export function renderTopicSuggestion(s: WikiTopicSuggestion): string {
  const moves = s.pages.filter((p) => p.topic !== null);
  const now = ({ from }: WikiTopicSuggestion['pages'][number]) =>
    from ? `now in ${from.name === undefined ? 'a topic whose name a map\'s AI policy keeps from you' : `"${from.name}"`}${from.byPerson ? ', put there by a person' : ''}` : 'has no topic now';
  return [
    APPROVAL,
    ...(s.reason ? [`Why: ${s.reason}`] : []),
    ...[...new Set(moves.map((p) => p.topic))].map((topic) => `To "${topic}":\n${moves.filter((p) => p.topic === topic).map((p) => `   - ${p.path} (${now(p)})`).join('\n')}`),
    ...(s.startHere.length > 0 ? [`To pin under "Start here":\n${s.startHere.map((p) => `   - ${p.path}${p.reason ? ` — ${p.reason}` : ''}`).join('\n')}`] : []),
  ].join('\n');
}

export const getWikiTopicSuggestionTool = defineTool({
  name: 'get_wiki_topic_suggestion',
  description:
    'The suggestion for the map\'s wiki topics that waits for a person, if there is one: why, and each page with the topic it is in now and the one it would get. The map\'s AI makes one on its own when several pages only half fit their topic, or when a large topic (more than 12 pages) mixes subjects; a dropped one stays away until the pages or topics concerned change clearly. Changes nothing, and the approval is a person\'s, in the Wiki tab. Do not carry it out yourself with edit_wiki_topics and set_page_topic unless the person asks you to. Needs edit permission on the map.',
  schema: {
    mapId: z.string().describe('The map ID'),
  },
  handler: async (backend, { mapId }) => {
    const s = await backend.getWikiTopicSuggestion(mapId);
    return s ? renderTopicSuggestion(s) : 'No suggestion waits for this wiki.';
  },
});

export const wikiTopicTools = [listWikiTopicsTool, setPageTopicTool, setTopicFirstPagesTool, editWikiTopicsTool, proposeWikiStructureTool, getWikiTopicSuggestionTool, shareWikiTopicsTool, searchProductWikiTool];
