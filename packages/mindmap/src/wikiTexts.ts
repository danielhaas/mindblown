/**
 * The texts of a map's wiki pages, for the Wiki tab's search
 * and the map-wide search (the titles come with the page list): read one by one over the API, again only for a
 * blob whose sha moved. Only pages in `docs` — the server's list for this
 * person — are read or handed on, so a page hidden from readers never shows.
 */
import { buildWiki, mainPagesFirst, topicPagesFirst, wikiReadsText, wikiSidebarPages, type WikiPageLink, type WikiStructure } from '@mindblown/core';
import * as api from './api.js';

/** Pages read for the search: larger ones are found by title and path only. */
const TEXT_MAX_BYTES = 512 * 1024;
const TEXT_MAX_FILES = 300;
const TEXT_READS_AT_ONCE = 6;

export type PageTexts = Map<string, { sha: string; text: string | null }>;

/** Null when `cancelled` turned true meanwhile. */
export async function readPageTexts(mapId: string, docs: api.RepoDocsList['docs'], prev: PageTexts, cancelled: () => boolean): Promise<PageTexts | null> {
  const next: PageTexts = new Map();
  const todo: api.RepoDocsList['docs'] = [];
  for (const d of docs.filter((x) => wikiReadsText(x.path)).slice(0, TEXT_MAX_FILES)) {
    const hit = prev.get(d.path);
    if (hit && hit.sha === d.sha) next.set(d.path, hit);
    else if (d.size > TEXT_MAX_BYTES) next.set(d.path, { sha: d.sha, text: null });
    else todo.push(d);
  }
  let at = 0;
  const worker = async () => {
    while (at < todo.length && !cancelled()) {
      const d = todo[at++];
      const read = await api.readRepoDoc(mapId, d.path).catch(() => null);
      next.set(d.path, { sha: d.sha, text: read?.text ?? null });
    }
  };
  await Promise.all(Array.from({ length: Math.min(TEXT_READS_AT_ONCE, todo.length) }, worker));
  return cancelled() ? null : next;
}

export function wikiOf(list: Pick<api.RepoDocsList, 'docs' | 'topics'>, texts: PageTexts): WikiStructure {
  const wiki = buildWiki(list.docs.map((d) => ({ path: d.path, title: d.title, text: texts.get(d.path)?.text ?? null, topicId: d.topicId, topicFirst: d.topicFirst })), list.topics);
  const mainOf = mainPageOf(list);
  const ordered = (pages: WikiPageLink[]) => mainPagesFirst(pages, (p) => p.path, mainOf);
  return { ...wiki, topics: wiki.topics.map((t) => ({ ...t, pages: topicPagesFirst(ordered(t.pages)) })), groups: wiki.groups.map((g) => ({ ...g, pages: ordered(g.pages) })) };
}

/** Path → its main page's path, when that is on this map too. */
export function mainPageOf(list: Pick<api.RepoDocsList, 'docs'>): (path: string) => string | undefined {
  const mains = new Map(list.docs.flatMap((d) => (d.mainPage && !d.mainPage.mapName ? [[d.path, d.mainPage.path] as const] : [])));
  return (path) => mains.get(path);
}

/** Path → name of its topic, for the pages that have one. */
export function topicNames(wiki: WikiStructure): Map<string, string> {
  return new Map(wiki.topics.flatMap(({ topic, pages }) => (topic ? pages.map((p) => [p.path, topic.name] as const) : [])));
}

/** Every page of the wiki with its text, in sidebar order: what the search indexes. */
export function searchablePages(wiki: WikiStructure, texts: PageTexts): Array<WikiPageLink & { text: string | null }> {
  return [...wikiSidebarPages(wiki), ...wiki.other].map((p) => ({ ...p, text: texts.get(p.path)?.text ?? null }));
}
