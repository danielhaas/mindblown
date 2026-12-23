// @vitest-environment jsdom
/**
 * Wiki bookmarks 3/3: the team's "Start here" list at the top of the Wiki
 * sidebar (and on the start page), for every reader, in the team's order.
 * People who can edit the map pin a page / section ("Pin for the team"),
 * drag to reorder, rename inline and unpin; a reader sees the list only —
 * no controls, and a page gone from the repo is left out for them while an
 * editor sees it greyed so they can unpin it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { WikiBookmark } from '@mindblown/core';

const { listRepoDocs, readRepoDoc, listWikiBookmarks, addWikiBookmark, removeWikiBookmark, updateWikiBookmark } = vi.hoisted(() => ({
  listRepoDocs: vi.fn(),
  readRepoDoc: vi.fn(),
  listWikiBookmarks: vi.fn(),
  addWikiBookmark: vi.fn(),
  removeWikiBookmark: vi.fn(),
  updateWikiBookmark: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  listRepoDocs,
  readRepoDoc,
  listWikiBookmarks,
  addWikiBookmark,
  removeWikiBookmark,
  updateWikiBookmark,
  aiConfig: vi.fn(async () => ({ capabilities: { chat: false } })),
}));

import { DocsView } from '../DocsView.js';
import { droppedPosition } from '../WikiBookmarks.js';
import { useMindmapStore } from '../store.js';

const TEXT: Record<string, string> = {
  'README.md': '# Readme\n\nWelcome.',
  'docs/sync.md': '# Sync\n\nIntro.\n\n## Set up\n\nSteps.\n\n## Use it\n\nMore.',
};

function team(over: Partial<WikiBookmark>): WikiBookmark {
  return { id: 't1', mapId: 'm1', scope: 'team', docPath: 'docs/sync.md', headingId: null, label: 'Sync', position: 1, createdBy: 'u9', createdAt: '2026-12-21T00:00:00Z', ...over };
}

// Out of order on purpose: the box orders by position.
const PINNED = [
  team({ id: 'use', headingId: 'use-it', label: 'Use it', position: 2 }),
  team({ id: 'gone', docPath: 'docs/old.md', label: 'Old page', position: 3 }),
  team({ id: 'setup', headingId: 'set-up', label: 'Set up', position: 1 }),
];

function as(role: 'editor' | 'reader', page: string | null = 'docs/sync.md') {
  useMindmapStore.setState({
    currentMapId: 'm1',
    currentMap: { id: 'm1', createdBy: role === 'editor' ? 'u1' : 'u0' } as never,
    user: { id: 'u1' } as never,
    activeView: 'wiki',
    wikiPage: page,
    wikiAt: null,
    wikiTour: null,
  });
  window.history.replaceState({}, '', page ? `/?map=m1&view=wiki&page=${encodeURIComponent(page)}` : '/?map=m1&view=wiki');
}

beforeEach(() => {
  globalThis.CSS ??= { escape: (s: string) => s } as never;
  Element.prototype.scrollTo ??= () => {};
  Element.prototype.scrollIntoView = () => {};
  listRepoDocs.mockResolvedValue({
    repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'https://f/o/r', fileWebUrlBase: 'https://f/o/r/blob/main/' },
    treeSha: 't',
    docs: [
      { path: 'README.md', sha: 'a', size: 1 },
      { path: 'docs/sync.md', sha: 'b', size: 1 },
    ],
    truncated: false,
  });
  readRepoDoc.mockImplementation(async (_m: string, path: string) => ({ path, sha: path === 'README.md' ? 'a' : 'b', size: 1, text: TEXT[path], utf8: true, webUrl: `https://f/o/r/blob/main/${path}` }));
  listWikiBookmarks.mockReset().mockResolvedValue(PINNED);
  addWikiBookmark.mockReset();
  removeWikiBookmark.mockReset().mockResolvedValue(undefined);
  updateWikiBookmark.mockReset().mockImplementation(async (_m: string, id: string, patch: object) => ({ ...PINNED.find((b) => b.id === id)!, ...patch }));
});
afterEach(() => cleanup());

const box = () => screen.findByRole('navigation', { name: 'Start here' });
const labels = (el: HTMLElement) => within(el).getAllByRole('button').filter((b) => !b.getAttribute('aria-label')).map((b) => b.querySelector('span')?.textContent ?? b.textContent);

describe('Start here (team bookmarks)', () => {
  it('a reader sees the team list in its order — no controls, no pin, a gone page left out', async () => {
    as('reader');
    render(<DocsView />);
    const nav = await box();
    expect(labels(nav)).toEqual(['Set up', 'Use it']);
    expect(within(nav).queryByRole('button', { name: /^(Unpin|Rename)/ })).toBeNull();
    expect(within(nav).queryByText('Old page')).toBeNull();
    expect(nav.querySelector('[draggable="true"]')).toBeNull();
    await screen.findByRole('button', { name: 'Bookmark this page' });
    expect(screen.queryByRole('button', { name: /Pin this/ })).toBeNull();
    // "My bookmarks" holds only the reader's own.
    expect(screen.queryByRole('navigation', { name: 'My bookmarks' })).toBeNull();
  });

  it('no team bookmarks: no box', async () => {
    listWikiBookmarks.mockResolvedValue([]);
    as('reader');
    render(<DocsView />);
    await screen.findByRole('button', { name: 'Bookmark this page' });
    expect(screen.queryByRole('navigation', { name: 'Start here' })).toBeNull();
  });

  it('the start page links the list too, the overview does not', async () => {
    as('reader', 'README.md');
    const overview = render(<DocsView />);
    await screen.findByRole('heading', { name: /Readme/ });
    await box();
    expect(screen.queryByRole('region', { name: 'Start here links' })).toBeNull();
    overview.unmount();
    as('reader', null);
    render(<DocsView />);
    const links = await screen.findByRole('region', { name: 'Start here links' });
    expect(within(links).getAllByRole('button').map((b) => b.textContent)).toEqual(['Set up', 'Use it']);
    fireEvent.click(within(links).getByRole('button', { name: 'Use it' }));
    await screen.findByRole('heading', { name: /Sync/ });
  });

  it('an editor pins a section for the team', async () => {
    listWikiBookmarks.mockResolvedValue([]);
    addWikiBookmark.mockResolvedValue(team({ id: 'new', headingId: 'set-up', label: 'Set up' }));
    as('editor');
    render(<DocsView />);
    const pins = await screen.findAllByRole('button', { name: 'Pin this section for the team' });
    fireEvent.click(pins[1]);
    expect(addWikiBookmark).toHaveBeenCalledWith('m1', { docPath: 'docs/sync.md', headingId: 'set-up', label: 'Set up', scope: 'team' });
    expect(labels(await box())).toEqual(['Set up']);
    // Pinned is not bookmarked: the star stays empty.
    expect(screen.getAllByRole('button', { name: 'Bookmark this section' })).toHaveLength(3);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Unpin this section from Start here' })).toBeTruthy());
  });

  it('an editor drags to reorder, renames inline and unpins; a gone page shows greyed', async () => {
    as('editor');
    render(<DocsView />);
    const nav = await box();
    expect(labels(nav)).toEqual(['Set up', 'Use it', 'Old page']);
    expect(within(nav).getByText('page moved or deleted')).toBeTruthy();

    // Drag "Use it" onto "Set up": it goes first.
    const row = (name: string) => within(nav).getByRole('button', { name: new RegExp(`^${name}`) }).parentElement!;
    fireEvent.dragStart(row('Use it'));
    fireEvent.dragOver(row('Set up'));
    fireEvent.drop(row('Set up'));
    expect(updateWikiBookmark).toHaveBeenCalledWith('m1', 'use', { position: 0 });
    await waitFor(() => expect(labels(nav)).toEqual(['Use it', 'Set up', 'Old page']));

    fireEvent.click(within(nav).getByRole('button', { name: 'Rename Set up' }));
    const input = within(nav).getByRole('textbox', { name: 'New name for Set up' });
    fireEvent.change(input, { target: { value: 'Install first' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(updateWikiBookmark).toHaveBeenCalledWith('m1', 'setup', { label: 'Install first' });
    await waitFor(() => expect(labels(nav)).toEqual(['Use it', 'Install first', 'Old page']));

    fireEvent.click(within(nav).getByRole('button', { name: 'Unpin Old page' }));
    expect(removeWikiBookmark).toHaveBeenCalledWith('m1', 'gone');
    await waitFor(() => expect(labels(nav)).toEqual(['Use it', 'Install first']));
  });
});

describe('droppedPosition', () => {
  const list = [team({ id: 'a', position: 1 }), team({ id: 'b', position: 2 }), team({ id: 'c', position: 3 })];
  it('lands before the target dragged up, after it dragged down', () => {
    expect(droppedPosition(list, 'c', 'a')).toBe(0);
    expect(droppedPosition(list, 'c', 'b')).toBe(1.5);
    expect(droppedPosition(list, 'a', 'b')).toBe(2.5);
    expect(droppedPosition(list, 'a', 'c')).toBe(4);
    expect(droppedPosition(list, 'a', 'a')).toBeNull();
  });
});
