// @vitest-environment jsdom
/**
 * The Wiki tab on the phone (stub data): a link to the wiki, a page or a
 * section opens there and the URL stays, the tab opens the start page, Back
 * walks the pages, and a view-only person lands on it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const m = vi.hoisted(() => ({
  getMe: vi.fn(async () => ({ id: 'u1', name: 'Ann', email: 'a@x' })),
  getToken: vi.fn(() => 't'),
  fetchMaps: vi.fn(),
  fetchMap: vi.fn(),
  fetchMyMapAccess: vi.fn(),
  fetchVersions: vi.fn(async () => []),
  fetchAcceptances: vi.fn(async () => ({ acceptances: [] })),
  aiConfig: vi.fn(async () => ({ capabilities: { chat: false, embeddings: false } })),
  listRepoDocs: vi.fn(),
  readRepoDoc: vi.fn(),
  listDocDriftRuns: vi.fn(async () => ({ runs: [], running: false })),
  getShowcase: vi.fn(async () => ({ showcase: null, chapters: [] })),
  getDocsFill: vi.fn(async () => ({ enabled: false, canFill: false, reason: null, message: null, openTicket: null, started: false, offer: false })),
}));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...m }));
vi.mock('../ws.js', () => ({ connectWs: () => ({ close: () => {}, send: () => {} }) }));

import { resetAiCapabilities } from '../aiCapabilities.js';
import { MobileApp } from '../mobile/MobileApp.js';
import { useMindmapStore } from '../store.js';
import { parseUrlState } from '../urlState.js';

const TEXT: Record<string, string> = {
  'README.md': '# Harbour\n\nThe overview.',
  'docs/servers.md': '# Servers\n\n## Backup\n\nSaved nightly. See [the crane](crane.md).',
  'docs/crane.md': '# Crane\n\nLifts boats.',
};
const node = { id: 'root', mapId: 'm1', text: 'Root ticket', parentId: null, childrenIds: [], attachments: [], assigneeIds: [], tags: [], dependencies: [], externalLinks: [], scopes: [], status: 'todo', computedEffort: 0, computedProgress: 0, healthSignal: 'on_track' };
const mapOf = (id: string) => ({ id, name: `Map ${id}`, rootNodeId: 'root', phases: [], statusWorkflow: [] });

const scrolledTo = vi.fn();

function access(permission: 'view' | 'edit', extra = {}) {
  m.fetchMyMapAccess.mockResolvedValue({ permission, roleLabel: null, invitedByName: null, welcome: false, ...extra });
}

/** Opens the app on a link, as if tapped in a mail. */
function open(search: string) {
  window.history.pushState({}, '', `/${search}`);
  return render(<MobileApp />);
}
const url = () => {
  const { map, view, page, at, tour, proposal } = parseUrlState(window.location.search);
  return Object.fromEntries(Object.entries({ map, view, page, at, tour, proposal }).filter(([, v]) => v !== null));
};
const tab = (name: string) => screen.findByRole('tab', { name });
const startPage = () => screen.findByTestId('wiki-start');
const heading = (name: RegExp) => screen.findByRole('heading', { name });

beforeEach(() => {
  Element.prototype.scrollTo ??= () => {};
  vi.stubGlobal('CSS', { escape: (s: string) => s });
  scrolledTo.mockReset();
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolledTo(this.id);
  };
  sessionStorage.clear();
  localStorage.clear();
  resetAiCapabilities();
  useMindmapStore.setState({ user: null, currentMapId: null, currentMap: null, nodes: {}, selectedNodeId: null, activeView: 'mindmap', searchRequest: null, wikiPage: null, wikiAt: null, wikiTour: null, wikiProposal: null, viewRole: 'all', error: null });
  m.fetchMaps.mockResolvedValue([mapOf('m1'), mapOf('m2')]);
  m.fetchMap.mockImplementation(async (id: string) => ({ map: mapOf(id), nodes: [{ ...node, mapId: id }] }));
  m.listRepoDocs.mockResolvedValue({
    repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'https://f/o/r', fileWebUrlBase: 'https://f/o/r/blob/main/' },
    treeSha: 't',
    docs: Object.keys(TEXT).map((path) => ({ path, sha: `sha-${path}`, size: 10, title: /^# (.*)/.exec(TEXT[path])![1] })),
    truncated: false,
  });
  m.readRepoDoc.mockImplementation(async (_m: string, path: string) => ({ path, sha: `sha-${path}`, size: 10, text: TEXT[path], utf8: true, webUrl: `https://f/${path}` }));
  access('edit');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the wiki on the phone', () => {
  it('a link to the wiki opens its start page, and the URL stays', async () => {
    open('?map=m1&view=wiki');
    await startPage();
    expect((await tab('Wiki')).getAttribute('aria-selected')).toBe('true');
    expect(url()).toEqual({ map: 'm1', view: 'wiki' });
    expect(screen.queryByRole('button', { name: 'Add node' })).toBeNull();
  });

  it('a link to a page with a section opens there, and the URL stays', async () => {
    open('?map=m1&view=wiki&page=docs/servers.md&at=backup');
    await heading(/Backup/);
    await waitFor(() => expect(scrolledTo).toHaveBeenCalledWith('backup'));
    expect(url()).toEqual({ map: 'm1', view: 'wiki', page: 'docs/servers.md', at: 'backup' });
  });

  it('a tour or a proposal in the link is handed to the wiki, and the URL stays', async () => {
    const { unmount } = open('?map=m1&view=wiki&tour=buyers');
    await waitFor(() => expect(useMindmapStore.getState()).toMatchObject({ currentMapId: 'm1', wikiTour: 'buyers' }));
    await waitFor(() => expect(useMindmapStore.getState().currentMap).not.toBeNull());
    expect(url()).toEqual({ map: 'm1', view: 'wiki', tour: 'buyers' });
    unmount();
    open('?map=m1&view=wiki&proposal=p1');
    await waitFor(() => expect(useMindmapStore.getState()).toMatchObject({ currentMapId: 'm1', wikiProposal: 'p1' }));
    await waitFor(() => expect(useMindmapStore.getState().currentMap).not.toBeNull());
    expect(url()).toEqual({ map: 'm1', view: 'wiki', proposal: 'p1' });
  });

  it('the tab opens the start page; Back leaves a page for the one before it, then the start page', async () => {
    open('?map=m1&view=list');
    await screen.findByRole('button', { name: 'Add node' });
    fireEvent.click(await tab('Wiki'));
    const start = await startPage();
    expect(url()).toEqual({ map: 'm1', view: 'wiki' });

    fireEvent.click(within(start).getByRole('button', { name: 'Servers' }));
    fireEvent.click(await screen.findByRole('link', { name: 'the crane' }));
    await heading(/^Crane/);
    expect(url()).toEqual({ map: 'm1', view: 'wiki', page: 'docs/crane.md' });

    const maps = m.fetchMaps.mock.calls.length;
    window.history.back();
    await heading(/Backup/);
    expect(url()).toMatchObject({ page: 'docs/servers.md' });
    window.history.back();
    await startPage();
    expect(url()).toEqual({ map: 'm1', view: 'wiki' });
    window.history.forward();
    await heading(/Backup/);
    expect(m.fetchMaps).toHaveBeenCalledTimes(maps);

    // The tab once more: the start page. Another tab leaves the page behind; Back returns to the wiki.
    fireEvent.click(await tab('Wiki'));
    await startPage();
    fireEvent.click(within(await startPage()).getByRole('button', { name: 'Servers' }));
    await heading(/Backup/);
    fireEvent.click(await tab('List'));
    await screen.findByRole('button', { name: 'Add node' });
    expect(url()).toEqual({ map: 'm1', view: 'list' });
    expect(useMindmapStore.getState().currentMapId).toBeNull();
    window.history.back();
    await startPage();
  });

  it('a view-only person lands on the wiki, whatever tab was last open; an editor on that tab', async () => {
    localStorage.setItem('mb_mobile_view', 'kanban');
    access('view');
    const { unmount } = open('?map=m1');
    await startPage();
    expect(url()).toEqual({ map: 'm1', view: 'wiki' });
    unmount();

    // A tab the link names wins.
    const named = open('?map=m1&view=list');
    await screen.findByRole('button', { name: 'Add node' });
    expect((await tab('List')).getAttribute('aria-selected')).toBe('true');
    named.unmount();

    access('edit');
    open('?map=m1');
    await waitFor(async () => expect((await tab('Kanban')).getAttribute('aria-selected')).toBe('true'));
  });

  it('the page does not follow into the next map', async () => {
    open('?map=m1&view=wiki&page=docs/servers.md');
    await heading(/Backup/);
    fireEvent.click(screen.getByRole('button', { name: '← Maps' }));
    expect(url()).toEqual({});
    fireEvent.click(await screen.findByText('Map m2'));
    await screen.findByRole('button', { name: 'Add node' });
    expect(url()).toEqual({ map: 'm2', view: 'list' });
    window.history.go(-2);
    await heading(/Backup/);
    expect(url()).toEqual({ map: 'm1', view: 'wiki', page: 'docs/servers.md' });
  });

  it('a ticket opened from the wiki shows in its sheet, over the page', async () => {
    open('?map=m1&view=wiki&page=docs/servers.md');
    await heading(/Backup/);
    await waitFor(() => expect(useMindmapStore.getState().currentMap).not.toBeNull());
    for (let i = 0; i < 2; i++) {
      useMindmapStore.getState().selectNode('root');
      useMindmapStore.getState().setActiveView('mindmap');
      fireEvent.click(await screen.findByRole('button', { name: 'Close' }));
      expect(useMindmapStore.getState()).toMatchObject({ activeView: 'wiki', selectedNodeId: null });
    }
    expect(screen.getByRole('heading', { name: /Backup/ })).toBeTruthy();
    expect(url()).toEqual({ map: 'm1', view: 'wiki', page: 'docs/servers.md' });
  });

  it('a search from the Wiki tab opens the page in the tab', async () => {
    open('?map=m1&view=wiki');
    await startPage();
    const search = screen.getByRole('button', { name: 'Search this map' }) as HTMLButtonElement;
    await waitFor(() => expect(search.disabled).toBe(false));
    fireEvent.click(search);
    fireEvent.change(screen.getByRole('combobox', { name: 'Search this map' }), { target: { value: 'nightly' } });
    fireEvent.click(await screen.findByRole('option', { name: /Servers/ }));
    await heading(/Backup/);
    expect(screen.queryByRole('dialog', { name: 'Wiki' })).toBeNull();
    expect(url()).toMatchObject({ view: 'wiki', page: 'docs/servers.md' });
  });
});
