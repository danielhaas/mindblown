/**
 * Wiki bookmarks 2/3 — the reader's own "My bookmarks" in the Wiki tab,
 * per user and per map: list them, bookmark a page or a section, remove
 * one. View on the map is enough. Team bookmarks (3/3) are listed too,
 * marked, and are not removable here.
 */
import { z } from 'zod';
import type { WikiBookmark } from '@mindblown/core';
import { defineTool } from '../spec.js';

function where(b: WikiBookmark): string {
  return b.headingId ? `${b.docPath} § ${b.headingId}` : b.docPath;
}

export function renderWikiBookmark(b: WikiBookmark): string {
  return `- "${b.label}" — ${where(b)}${b.scope === 'team' ? ' (team)' : ''} [id: ${b.id}]`;
}

export const listWikiBookmarksTool = defineTool({
  name: 'list_wiki_bookmarks',
  description:
    "Your own wiki bookmarks on a map (the \"My bookmarks\" list in the Wiki sidebar) and the map's team bookmarks, marked (team). Each names the doc path and, for a section, its heading id — read it with read_doc. Remove one of yours with remove_wiki_bookmark.",
  schema: {
    mapId: z.string().describe('The map ID'),
  },
  handler: async (backend, { mapId }) => {
    const list = await backend.listWikiBookmarks(mapId);
    if (list.length === 0) return 'No wiki bookmarks on this map. Add one with bookmark_wiki_page.';
    return `${list.length} wiki bookmark${list.length === 1 ? '' : 's'}:\n${list.map(renderWikiBookmark).join('\n')}`;
  },
});

export const bookmarkWikiPageTool = defineTool({
  name: 'bookmark_wiki_page',
  description:
    "Save a wiki page — or one section of it — to your own \"My bookmarks\" list on the map (only you see it). docPath is the repo path as list_docs prints it; headingId the section's anchor (GitHub style: lower-case, spaces → '-', punctuation dropped, e.g. 'getting-started'). The label defaults to the heading's text, else the page title. Bookmarking the same page/section again changes nothing. View on the map is enough.",
  schema: {
    mapId: z.string().describe('The map ID'),
    docPath: z.string().min(1).describe("Repo-relative path of the doc, e.g. 'docs/product-vision.md'"),
    headingId: z.string().optional().describe('Anchor id of a heading to bookmark that section; omit for the whole page'),
    label: z.string().max(200).optional().describe('Text shown in the list (default: the heading text or page title)'),
  },
  handler: async (backend, { mapId, docPath, headingId, label }) => {
    const { bookmark, created } = await backend.bookmarkWikiPage(mapId, { docPath, headingId, label });
    return `${created ? 'Bookmarked' : 'Already bookmarked'}: "${bookmark.label}" — ${where(bookmark)} [id: ${bookmark.id}]`;
  },
});

export const removeWikiBookmarkTool = defineTool({
  name: 'remove_wiki_bookmark',
  description: 'Remove one of your own wiki bookmarks by its id (from list_wiki_bookmarks). Team bookmarks cannot be removed here.',
  schema: {
    mapId: z.string().describe('The map ID'),
    bookmarkId: z.string().describe('The bookmark id'),
  },
  handler: async (backend, { mapId, bookmarkId }) => {
    await backend.removeWikiBookmark(mapId, bookmarkId);
    return `Removed bookmark ${bookmarkId}.`;
  },
});

export const wikiBookmarkTools = [listWikiBookmarksTool, bookmarkWikiPageTool, removeWikiBookmarkTool];
