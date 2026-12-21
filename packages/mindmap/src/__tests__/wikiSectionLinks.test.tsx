// @vitest-environment jsdom
/**
 * Wiki bookmarks 1/3: every heading's link icon copies a link to its
 * section (`?at=<heading id>`), and a page opened with `at` scrolls there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const { listRepoDocs, readRepoDoc } = vi.hoisted(() => ({ listRepoDocs: vi.fn(), readRepoDoc: vi.fn() }));
vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  listRepoDocs,
  readRepoDoc,
  aiConfig: vi.fn(async () => ({ capabilities: { chat: false } })),
}));

import { DocsView } from '../DocsView.js';
import { useMindmapStore } from '../store.js';
import { useToasts } from '../toast.js';

const TEXT: Record<string, string> = {
  'README.md': '# Readme',
  'docs/sync.md': '# Sync\n\nIntro, see [setup](#set-up).\n\n## Set up\n\nSteps.\n\n## Set up\n\nAgain.',
};

const scrolled: string[] = [];

beforeEach(() => {
  scrolled.length = 0;
  // jsdom has no CSS.escape; the ids here need none.
  globalThis.CSS ??= { escape: (s: string) => s } as never;
  Element.prototype.scrollTo ??= () => {};
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this.id);
  };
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
  useToasts.setState({ toasts: [] });
  window.history.replaceState({}, '', '/?map=m1&view=wiki&page=docs%2Fsync.md');
  useMindmapStore.setState({
    currentMapId: 'm1',
    currentMap: { id: 'm1', createdBy: 'u1' } as never,
    user: { id: 'u1' } as never,
    activeView: 'wiki',
    wikiPage: 'docs/sync.md',
    wikiAt: null,
    wikiTour: null,
  });
});
afterEach(() => cleanup());

describe('Wiki section links', () => {
  it("a heading's link icon copies the absolute link to its section and names it in the store", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<DocsView />);
    const icons = await screen.findAllByRole('button', { name: 'Copy link to this section' });
    // h1 + two h2s; the repeat is numbered like GitHub does.
    expect(icons).toHaveLength(3);
    fireEvent.click(icons[2]);
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/?map=m1&view=wiki&page=docs%2Fsync.md&at=set-up-1`);
    expect(useMindmapStore.getState().wikiAt).toBe('set-up-1');
    await waitFor(() => expect(useToasts.getState().toasts.map((t) => t.text)).toContain('Link copied'));
  });

  it('the icon has no text of its own, so copying the heading copies only its words', async () => {
    render(<DocsView />);
    const icon = (await screen.findAllByRole('button', { name: 'Copy link to this section' }))[0];
    expect(icon.textContent).toBe('');
    expect(icon.closest('h1')?.textContent).toBe('Sync');
  });

  it('a page opened with `at` scrolls to that heading', async () => {
    useMindmapStore.setState({ wikiAt: 'set-up-1' });
    render(<DocsView />);
    await screen.findAllByRole('button', { name: 'Copy link to this section' });
    await waitFor(() => expect(scrolled).toContain('set-up-1'));
  });

  it('an unknown `at` opens the page at its top, no error', async () => {
    useMindmapStore.setState({ wikiAt: 'gone' });
    render(<DocsView />);
    await screen.findAllByRole('button', { name: 'Copy link to this section' });
    await new Promise((r) => requestAnimationFrame(r));
    expect(scrolled).toEqual([]);
    expect(screen.queryByText('Could not open this doc')).toBeNull();
  });

  it('an in-page #anchor link names the section too', async () => {
    render(<DocsView />);
    fireEvent.click(await screen.findByRole('link', { name: 'setup' }));
    expect(scrolled).toEqual(['set-up']);
    expect(useMindmapStore.getState().wikiAt).toBe('set-up');
  });

  it('opening another page clears `at`; the same page keeps it', () => {
    useMindmapStore.setState({ wikiAt: 'set-up' });
    useMindmapStore.getState().setWikiPage('docs/sync.md');
    expect(useMindmapStore.getState().wikiAt).toBe('set-up');
    useMindmapStore.getState().setWikiPage('README.md');
    expect(useMindmapStore.getState().wikiAt).toBeNull();
  });
});
