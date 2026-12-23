// @vitest-environment jsdom
/**
 * Wiki bookmarks 2/3: a star in the page header and beside every heading
 * saves the page / section to "My bookmarks" at the top of the sidebar.
 * Optimistic: the star fills at once and rolls back with a toast when the
 * server refuses. A bookmark whose page is gone shows greyed and can still
 * be removed; one entry opens the page at its section.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { WikiBookmark } from '@mindblown/core';

const { listRepoDocs, readRepoDoc, listWikiBookmarks, addWikiBookmark, removeWikiBookmark } = vi.hoisted(() => ({
  listRepoDocs: vi.fn(),
  readRepoDoc: vi.fn(),
  listWikiBookmarks: vi.fn(),
  addWikiBookmark: vi.fn(),
  removeWikiBookmark: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  listRepoDocs,
  readRepoDoc,
  listWikiBookmarks,
  addWikiBookmark,
  removeWikiBookmark,
  aiConfig: vi.fn(async () => ({ capabilities: { chat: false } })),
}));

import { DocsView } from '../DocsView.js';
import { useMindmapStore } from '../store.js';
import { useToasts } from '../toast.js';

const TEXT: Record<string, string> = {
  'README.md': '# Readme',
  'docs/sync.md': '# Sync\n\nIntro.\n\n## Set up\n\nSteps.',
};

const scrolled: string[] = [];

function bm(over: Partial<WikiBookmark>): WikiBookmark {
  return { id: 'b1', mapId: 'm1', scope: 'mine', docPath: 'docs/sync.md', headingId: null, label: 'Sync', position: 1, createdBy: 'u1', createdAt: '2026-12-21T00:00:00Z', ...over };
}

beforeEach(() => {
  scrolled.length = 0;
  globalThis.CSS ??= { escape: (s: string) => s } as never;
  Element.prototype.scrollTo ??= () => {};
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this.id);
  };
  listRepoDocs.mockResolvedValue({
    repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'https://f/o/r', fileWebUrlBase: 'https://f/o/r/blob/main/' },
    treeSha: 't',
    docs: [
      { path: 'README.md', sha: 'a', size: 1, title: 'Readme' },
      { path: 'docs/sync.md', sha: 'b', size: 1, title: 'Sync' },
    ],
    truncated: false,
  });
  readRepoDoc.mockImplementation(async (_m: string, path: string) => ({ path, sha: path === 'README.md' ? 'a' : 'b', size: 1, text: TEXT[path], utf8: true, webUrl: `https://f/o/r/blob/main/${path}` }));
  listWikiBookmarks.mockReset().mockResolvedValue([]);
  addWikiBookmark.mockReset();
  removeWikiBookmark.mockReset().mockResolvedValue(undefined);
  useToasts.setState({ toasts: [] });
  window.history.replaceState({}, '', '/?map=m1&view=wiki&page=docs%2Fsync.md');
  useMindmapStore.setState({
    currentMapId: 'm1',
    currentMap: { id: 'm1', createdBy: 'u0' } as never,
    user: { id: 'u1' } as never,
    activeView: 'wiki',
    wikiPage: 'docs/sync.md',
    wikiAt: null,
    wikiTour: null,
  });
});
afterEach(() => cleanup());

const sidebar = () => screen.queryByRole('navigation', { name: 'My bookmarks' });

describe('Wiki bookmarks', () => {
  it('no bookmarks: no "My bookmarks" section', async () => {
    render(<DocsView />);
    await screen.findByRole('button', { name: 'Bookmark this page' });
    expect(sidebar()).toBeNull();
  });

  it('the page star saves the page with its title; the entry shows at once', async () => {
    let resolve!: (b: WikiBookmark) => void;
    addWikiBookmark.mockReturnValue(new Promise((r) => (resolve = r)));
    render(<DocsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Bookmark this page' }));
    expect(addWikiBookmark).toHaveBeenCalledWith('m1', { docPath: 'docs/sync.md', headingId: null, label: 'Sync' });
    // Optimistic: filled and listed before the server answers.
    expect(screen.getByRole('button', { name: 'Remove this page from My bookmarks' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(sidebar()!).getByText('Sync')).toBeTruthy();
    resolve(bm({ id: 'saved-1' }));
    await waitFor(() => expect(within(sidebar()!).getByRole('button', { name: 'Remove bookmark Sync' })).toBeTruthy());
  });

  it("a heading's star saves that section, labelled with the heading's text", async () => {
    addWikiBookmark.mockResolvedValue(bm({ id: 'b2', headingId: 'set-up', label: 'Set up' }));
    render(<DocsView />);
    const stars = await screen.findAllByRole('button', { name: 'Bookmark this section' });
    expect(stars).toHaveLength(2);
    fireEvent.click(stars[1]);
    expect(addWikiBookmark).toHaveBeenCalledWith('m1', { docPath: 'docs/sync.md', headingId: 'set-up', label: 'Set up' });
    expect(await within(sidebar()!).findByText('Set up')).toBeTruthy();
  });

  it('a refused save rolls back with a toast', async () => {
    addWikiBookmark.mockRejectedValue(new Error('boom'));
    render(<DocsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Bookmark this page' }));
    await waitFor(() => expect(useToasts.getState().toasts.map((t) => t.text)).toContain('Could not save the bookmark — boom'));
    expect(sidebar()).toBeNull();
    expect(screen.getByRole('button', { name: 'Bookmark this page' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('× removes a bookmark; a refused remove puts it back with a toast', async () => {
    listWikiBookmarks.mockResolvedValue([bm({})]);
    removeWikiBookmark.mockRejectedValueOnce(new Error('nope'));
    render(<DocsView />);
    const nav = await screen.findByRole('navigation', { name: 'My bookmarks' });
    fireEvent.click(within(nav).getByRole('button', { name: 'Remove bookmark Sync' }));
    expect(removeWikiBookmark).toHaveBeenCalledWith('m1', 'b1');
    await waitFor(() => expect(useToasts.getState().toasts.map((t) => t.text)).toContain('Could not remove the bookmark — nope'));
    fireEvent.click(within(sidebar()!).getByRole('button', { name: 'Remove bookmark Sync' }));
    await waitFor(() => expect(sidebar()).toBeNull());
  });

  it('a bookmarked section opens its page there', async () => {
    useMindmapStore.setState({ wikiPage: 'README.md' });
    window.history.replaceState({}, '', '/?map=m1&view=wiki&page=README.md');
    listWikiBookmarks.mockResolvedValue([bm({ headingId: 'set-up', label: 'Set up' })]);
    render(<DocsView />);
    await screen.findByRole('heading', { name: /Readme/ });
    fireEvent.click(within(await screen.findByRole('navigation', { name: 'My bookmarks' })).getByRole('button', { name: 'Set up' }));
    await screen.findByRole('heading', { name: /Sync/ });
    await waitFor(() => expect(scrolled).toContain('set-up'));
  });

  it('a page gone from the repo shows greyed, cannot be opened, and can be removed', async () => {
    listWikiBookmarks.mockResolvedValue([bm({ id: 'gone', docPath: 'docs/old.md', label: 'Old page' })]);
    render(<DocsView />);
    const nav = await screen.findByRole('navigation', { name: 'My bookmarks' });
    expect(within(nav).getByText('page moved or deleted')).toBeTruthy();
    expect((within(nav).getByRole('button', { name: /^Old page/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(nav).getByRole('button', { name: 'Remove bookmark Old page' }));
    expect(removeWikiBookmark).toHaveBeenCalledWith('m1', 'gone');
  });
});
