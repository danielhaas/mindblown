/**
 * Wiki bookmarks — the reader's own "My bookmarks" (2/3) and the map's
 * team "Start here" list (3/3) in the Wiki tab: list them, bookmark a page
 * or a section, rename/move one, remove one. View on the map is enough for
 * your own list; the team list is changed only by people who can edit the
 * map, and every reader sees it.
 */
import { z } from 'zod';
import type { WikiBookmark } from '@mindblown/core';
import { defineTool } from '../spec.js';

function where(b: WikiBookmark): string {
  return b.headingId ? `${b.docPath} § ${b.headingId}` : b.docPath;
}

export function renderWikiBookmark(b: WikiBookmark): string {
  return `- "${b.label}" — ${where(b)}${b.scope === 'team' ? ` (team, position ${b.position})` : ''} [id: ${b.id}]`;
}

export const listWikiBookmarksTool = defineTool({
  name: 'list_wiki_bookmarks',
  description:
    "The map's team bookmarks (the \"Start here\" list at the top of the Wiki sidebar, every reader sees it), marked (team) and in their order, then your own (\"My bookmarks\", only you see them). Each names the doc path and, for a section, its heading id — read it with read_doc. Rename or reorder one with update_wiki_bookmark; remove one with remove_wiki_bookmark.",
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
    "Save a wiki page — or one section of it — to your own \"My bookmarks\" list on the map (only you see it), or with scope 'team' pin it to the map's \"Start here\" list that every reader sees at the top of the Wiki (needs edit on the map; it goes to the end — reorder with update_wiki_bookmark). docPath is the repo path as list_docs prints it; headingId the section's anchor (GitHub style: lower-case, spaces → '-', punctuation dropped, e.g. 'getting-started'). The label defaults to the heading's text, else the page title. Bookmarking the same page/section again in the same list changes nothing. View on the map is enough for your own list.",
  schema: {
    mapId: z.string().describe('The map ID'),
    docPath: z.string().min(1).describe("Repo-relative path of the doc, e.g. 'docs/product-vision.md'"),
    headingId: z.string().optional().describe('Anchor id of a heading to bookmark that section; omit for the whole page'),
    label: z.string().max(200).optional().describe('Text shown in the list (default: the heading text or page title)'),
    scope: z.enum(['mine', 'team']).optional().describe("'mine' (default): your own list. 'team': the map's \"Start here\" list every reader sees — needs edit on the map"),
  },
  handler: async (backend, { mapId, docPath, headingId, label, scope }) => {
    const { bookmark, created } = await backend.bookmarkWikiPage(mapId, { docPath, headingId, label, scope });
    const verb = scope === 'team' ? (created ? 'Pinned for the team' : 'Already pinned for the team') : created ? 'Bookmarked' : 'Already bookmarked';
    return `${verb}: "${bookmark.label}" — ${where(bookmark)} [id: ${bookmark.id}]`;
  },
});

export const removeWikiBookmarkTool = defineTool({
  name: 'remove_wiki_bookmark',
  description:
    "Remove a wiki bookmark by its id (from list_wiki_bookmarks): one of your own, or a team one — unpinning it from the map's \"Start here\" list needs edit on the map.",
  schema: {
    mapId: z.string().describe('The map ID'),
    bookmarkId: z.string().describe('The bookmark id'),
  },
  handler: async (backend, { mapId, bookmarkId }) => {
    await backend.removeWikiBookmark(mapId, bookmarkId);
    return `Removed bookmark ${bookmarkId}.`;
  },
});

export const updateWikiBookmarkTool = defineTool({
  name: 'update_wiki_bookmark',
  description:
    "Rename and/or move a team bookmark in the map's \"Start here\" list (needs edit on the map) — or one of your own. The list is ordered by position, ascending: to put one first, give it a position below the current first one's (list_wiki_bookmarks shows each team bookmark's position; any number works, e.g. halfway between two neighbours).",
  schema: {
    mapId: z.string().describe('The map ID'),
    bookmarkId: z.string().describe('The bookmark id (from list_wiki_bookmarks)'),
    label: z.string().trim().min(1).max(200).optional().describe('New text shown in the list'),
    position: z.number().finite().optional().describe('New position; the list is ordered by it, ascending'),
  },
  handler: async (backend, { mapId, bookmarkId, label, position }) => {
    if (label === undefined && position === undefined) throw new Error('Give a label, a position, or both');
    const b = await backend.updateWikiBookmark(mapId, bookmarkId, { label, position });
    return `Updated: "${b.label}" — ${where(b)}${b.scope === 'team' ? ' (team)' : ''}, position ${b.position} [id: ${b.id}]`;
  },
});

export const wikiBookmarkTools = [listWikiBookmarksTool, bookmarkWikiPageTool, removeWikiBookmarkTool, updateWikiBookmarkTool];
