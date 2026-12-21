/**
 * list_wiki_bookmarks / bookmark_wiki_page / remove_wiki_bookmark (Wiki
 * bookmarks 2/3): the three tools round-trip through a backend that keeps
 * the bookmarks — star a page and a section, list them, remove one.
 */
import { describe, it, expect } from 'vitest';
import type { WikiBookmark } from '@mindblown/core';
import { allTools } from '../../index.js';
import type { ToolBackend } from '../../backend.js';
import { bookmarkWikiPageTool, listWikiBookmarksTool, removeWikiBookmarkTool } from '../wikiBookmarks.js';

function memoryBackend() {
  const rows: WikiBookmark[] = [
    { id: 'team-1', mapId: 'm1', scope: 'team', docPath: 'README.md', headingId: null, label: 'Start here', position: 1, createdBy: 'u-owner', createdAt: '2026-12-01T00:00:00Z' },
  ];
  const calls: unknown[][] = [];
  let n = 0;
  const backend = {
    listWikiBookmarks: async (mapId: string) => {
      calls.push(['listWikiBookmarks', mapId]);
      return rows.filter((b) => b.mapId === mapId);
    },
    bookmarkWikiPage: async (mapId: string, input: { docPath: string; headingId?: string; label?: string }) => {
      calls.push(['bookmarkWikiPage', mapId, input]);
      const headingId = input.headingId ?? null;
      const existing = rows.find((b) => b.scope === 'mine' && b.docPath === input.docPath && b.headingId === headingId);
      if (existing) return { bookmark: existing, created: false };
      const bookmark: WikiBookmark = {
        id: `b${++n}`, mapId, scope: 'mine', docPath: input.docPath, headingId,
        label: input.label ?? (headingId ? 'Getting started' : 'User guide'), position: n, createdBy: 'u-rita', createdAt: '2026-12-21T00:00:00Z',
      };
      rows.push(bookmark);
      return { bookmark, created: true };
    },
    removeWikiBookmark: async (mapId: string, bookmarkId: string) => {
      calls.push(['removeWikiBookmark', mapId, bookmarkId]);
      const i = rows.findIndex((b) => b.id === bookmarkId && b.scope === 'mine');
      if (i < 0) throw new Error(`Bookmark ${bookmarkId} not found`);
      rows.splice(i, 1);
    },
  } as unknown as ToolBackend;
  return { backend, calls };
}

describe('wiki bookmark tools', () => {
  it('are registered', () => {
    const names = allTools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['list_wiki_bookmarks', 'bookmark_wiki_page', 'remove_wiki_bookmark']));
  });

  it('validate their input', () => {
    expect(bookmarkWikiPageTool.schema.docPath.safeParse('').success).toBe(false);
    expect(bookmarkWikiPageTool.schema.headingId.safeParse(undefined).success).toBe(true);
    expect(bookmarkWikiPageTool.schema.label.safeParse('x'.repeat(201)).success).toBe(false);
  });

  it('round-trip: star a page and a section, list, remove', async () => {
    const { backend, calls } = memoryBackend();

    expect(await bookmarkWikiPageTool.handler(backend, { mapId: 'm1', docPath: 'docs/guide.md' })).toBe(
      'Bookmarked: "User guide" — docs/guide.md [id: b1]',
    );
    expect(await bookmarkWikiPageTool.handler(backend, { mapId: 'm1', docPath: 'docs/guide.md', headingId: 'getting-started' })).toBe(
      'Bookmarked: "Getting started" — docs/guide.md § getting-started [id: b2]',
    );
    expect(await bookmarkWikiPageTool.handler(backend, { mapId: 'm1', docPath: 'docs/guide.md' })).toMatch(/^Already bookmarked: "User guide"/);
    expect(calls[1]).toEqual(['bookmarkWikiPage', 'm1', { docPath: 'docs/guide.md', headingId: 'getting-started', label: undefined }]);

    const listed = await listWikiBookmarksTool.handler(backend, { mapId: 'm1' });
    expect(listed).toBe(
      [
        '3 wiki bookmarks:',
        '- "Start here" — README.md (team) [id: team-1]',
        '- "User guide" — docs/guide.md [id: b1]',
        '- "Getting started" — docs/guide.md § getting-started [id: b2]',
      ].join('\n'),
    );

    expect(await removeWikiBookmarkTool.handler(backend, { mapId: 'm1', bookmarkId: 'b1' })).toBe('Removed bookmark b1.');
    const after = await listWikiBookmarksTool.handler(backend, { mapId: 'm1' });
    expect(after).not.toContain('[id: b1]');
    expect(after).toContain('[id: b2]');
  });

  it('says so when there are none', async () => {
    const { backend } = memoryBackend();
    expect(await listWikiBookmarksTool.handler(backend, { mapId: 'other' })).toMatch(/^No wiki bookmarks/);
  });
});
