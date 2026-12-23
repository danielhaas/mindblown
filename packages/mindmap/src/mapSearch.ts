/**
 * The map-wide search, without the screen: wiki pages, files and tickets,
 * each through the wiki's own search (core wikiSearch.ts), so a word, a typo
 * and a "quoted phrase" match the same way everywhere.
 *
 * A file is a page named like its title, with its file name as the path and
 * the node it hangs on as the text. A ticket is a node: its title, then its
 * description.
 */
import { indexWiki, markdownToPlain, searchWiki, type Node, type WikiSearchHit, type WikiSearchIndex } from '@mindblown/core';
import { createSlugger } from './docs.js';
import type { FileRow } from './files.js';

export type SearchKind = 'pages' | 'files' | 'tickets';

export interface SearchGroup {
  kind: SearchKind;
  hits: WikiSearchHit[];
  /** There are more than `hits`. */
  more: boolean;
  /** No hit has every word as typed. */
  close: boolean;
}

/** How many of each kind are listed before "Show all". */
export const GROUP_SIZE = 5;

/** An uploaded file's name, from its address; a link has none. */
function fileNameOf({ attachment }: FileRow): string {
  if (attachment.kind !== 'file') return '';
  const last = attachment.url.split(/[?#]/)[0].split('/').pop() ?? '';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/** Hits carry the attachment's id as `path`. */
export function indexFiles(rows: readonly FileRow[]): WikiSearchIndex {
  return indexWiki(rows.map((r) => ({ path: r.attachment.id, title: r.attachment.title, text: r.node.text, matchPath: fileNameOf(r) })));
}

/** Hits carry the node's id as `path`. */
export function indexTickets(nodes: readonly Pick<Node, 'id' | 'text' | 'description'>[]): WikiSearchIndex {
  return indexWiki(nodes.map((n) => ({ path: n.id, title: n.text, text: n.description ?? null, matchPath: '' })));
}

/**
 * The groups that have something, as Wiki pages, Files, Tickets — but one
 * with only close matches comes after those with a real one, so the first
 * row is the best answer. `all` names the groups to list in full.
 */
export function searchGroups(indexes: Partial<Record<SearchKind, WikiSearchIndex | null>>, query: string, all: ReadonlySet<SearchKind> = new Set()): SearchGroup[] {
  const groups = (['pages', 'files', 'tickets'] as const).flatMap((kind): SearchGroup[] => {
    const index = indexes[kind];
    if (!index) return [];
    const size = all.has(kind) ? Infinity : GROUP_SIZE;
    const found = searchWiki(index, query, size + 1);
    if (found.length === 0) return [];
    return [{ kind, hits: found.slice(0, size), more: found.length > size, close: found[0].close }];
  });
  return [...groups.filter((g) => !g.close), ...groups.filter((g) => g.close)];
}

/**
 * The heading id of the section of a page that matches the query best; null
 * = the top of the page (before the first heading, or under the page's title).
 */
export function matchingSection(markdown: string, query: string): string | null {
  const slug = createSlugger();
  const sections: Array<{ id: string | null; title: string; lines: string[] }> = [{ id: null, title: '', lines: [] }];
  let fence = false;
  for (const line of markdown.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const heading = fence ? null : /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
    if (!heading) {
      sections[sections.length - 1].lines.push(line);
      continue;
    }
    const title = markdownToPlain(heading[2]).trim();
    const id = slug(title);
    // The page's own title is its top.
    const isTop = heading[1].length === 1 && sections.length === 1;
    sections.push({ id: isTop ? null : id, title, lines: [] });
  }
  const [best] = searchWiki(indexWiki(sections.map((s, i) => ({ path: String(i), title: s.title, text: s.lines.join('\n'), matchPath: '' }))), query, 1);
  return best ? sections[Number(best.path)].id : null;
}
