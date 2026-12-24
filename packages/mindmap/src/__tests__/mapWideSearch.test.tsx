// @vitest-environment jsdom
/**
 * The map-wide search as the person uses it (Ctrl/Cmd+K dialog, stub data):
 * grouped results, where each opens, "Show all", the keyboard, what is
 * offered when nothing is found per permission, a page hidden from readers,
 * a map without a repository, and the phone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const m = vi.hoisted(() => ({
  listRepoDocs: vi.fn(),
  readRepoDoc: vi.fn(),
  aiConfig: vi.fn(),
  aiSearch: vi.fn(),
  aiChat: vi.fn(),
  fetchMap: vi.fn(),
  fetchMyMapAccess: vi.fn(),
  fetchVersions: vi.fn(async () => []),
  fetchAcceptances: vi.fn(async () => ({ acceptances: [] })),
  fetchSchedule: vi.fn(async () => ({ nodes: [], leave: [] })),
  listDocDriftRuns: vi.fn(async () => ({ runs: [], running: false })),
  getShowcase: vi.fn(async () => ({ showcase: null, chapters: [] })),
  getDocsFill: vi.fn(async () => ({ enabled: false, canFill: false, reason: null, message: null, openTicket: null, started: false, offer: false })),
}));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...m }));
vi.mock('../ws.js', () => ({ connectWs: () => ({ close: () => {}, send: () => {} }) }));

import { ApiError } from '../api.js';
import { resetAiCapabilities } from '../aiCapabilities.js';
import { CommandPalette } from '../CommandPalette.js';
import { DocsView } from '../DocsView.js';
import { FilesView } from '../FilesView.js';
import { ListView } from '../ListView.js';
import { MobileViewer } from '../mobile/MobileViewer.js';
import { useMindmapStore } from '../store.js';

const TEXT: Record<string, string> = {
  'README.md': '# Navy\n\nThe overview.',
  'docs/servers.md': '# Servers\n\n## Backup\n\nThe gutter server is saved nightly.',
  'docs/salaries.md': '# Salaries\n\nWho earns what.',
};

/** The server lists only what this person may see. */
function setRepo(paths: string[]) {
  m.listRepoDocs.mockResolvedValue({
    repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'https://f/o/r', fileWebUrlBase: 'https://f/o/r/blob/main/' },
    treeSha: paths.join(),
    docs: paths.map((path) => ({ path, sha: `sha-${path}`, size: 10 })),
    truncated: false,
  });
}

const node = (id: string, text: string, parentId: string | null, childrenIds: string[] = [], extra = {}) => ({
  id, mapId: 'm1', text, parentId, childrenIds, attachments: [], assigneeIds: [], tags: [], dependencies: [], externalLinks: [], status: 'todo', ...extra,
});
const NODES = [
  node('root', 'House', null, ['roof', 'door']),
  node('roof', 'Roof', 'root', ['g1', 'g2', 'g3', 'g4', 'g5', 'g6'], { collapsed: true }),
  ...[1, 2, 3, 4, 5, 6].map((i) => node(`g${i}`, `Gutter ${i}`, 'roof')),
  node('door', 'Door', 'root', [], {
    attachments: [{ id: 'f1', kind: 'link', title: 'Gutter offer', url: 'https://shop.example/gutter', addedAt: '2026-01-01T00:00:00Z' }],
  }),
];

function signInAs(permission: 'view' | 'edit') {
  useMindmapStore.setState({
    currentMapId: 'm1',
    currentMap: { id: 'm1', name: 'House', rootNodeId: 'root', createdBy: 'someone-else', phases: [], statusWorkflow: [] } as never,
    user: { id: 'u1' } as never,
    members: [{ userId: 'u1', name: 'Ann', email: 'a@x', permission }],
    membersMapId: 'm1',
    membersError: null,
    loadMembers: vi.fn(async () => {}) as never,
    nodes: Object.fromEntries(NODES.map((n) => [n.id, n])) as never,
    rootNodeId: 'root',
    activeView: 'gantt',
    selectedNodeId: null,
    focusNodeId: null,
    activeVersionFilter: null,
    searchRequest: null,
    wikiPage: null,
    wikiTour: null,
  });
}

const setAi = (caps: { chat?: boolean; embeddings?: boolean }) => m.aiConfig.mockResolvedValue({ capabilities: { chat: false, embeddings: false, ...caps } });

beforeEach(() => {
  Element.prototype.scrollTo ??= () => {};
  // jsdom has no CSS.escape.
  vi.stubGlobal('CSS', { escape: (s: string) => s });
  Element.prototype.scrollIntoView ??= () => {};
  sessionStorage.clear();
  localStorage.clear();
  resetAiCapabilities();
  setAi({});
  m.aiSearch.mockResolvedValue({ matches: [] });
  setRepo(['README.md', 'docs/servers.md']);
  m.readRepoDoc.mockReset().mockImplementation(async (_m: string, path: string) => ({ path, sha: `sha-${path}`, size: 10, text: TEXT[path], utf8: true, webUrl: `https://f/${path}` }));
  signInAs('edit');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const onClose = vi.fn();
const palette = () => {
  onClose.mockReset();
  return render(<CommandPalette open onClose={onClose} onFitToScreen={() => {}} onZoomIn={() => {}} onZoomOut={() => {}} />);
};
const box = () => screen.getByRole('combobox', { name: 'Search this map' });
const type = (q: string) => fireEvent.change(box(), { target: { value: q } });
const options = () => screen.getAllByRole('option').map((o) => o.textContent);
const selected = () => screen.getAllByRole('option').find((o) => o.getAttribute('aria-selected') === 'true')?.textContent;
const store = () => useMindmapStore.getState();
const searched = () => waitFor(() => expect(screen.queryByText('Searching the wiki…')).toBeNull());

describe('map-wide search', () => {
  it('groups pages, files and tickets; a page opens at the matching section', async () => {
    palette();
    type('gutter');
    const page = await screen.findByRole('option', { name: /Servers/ });
    const all = options();
    expect(all[0]).toMatch(/^Servers/);
    expect(all[1]).toMatch(/^Gutter offer/);
    expect(all.slice(2, 8)).toEqual(['Gutter 1Roof', 'Gutter 2Roof', 'Gutter 3Roof', 'Gutter 4Roof', 'Gutter 5Roof', 'Show all tickets']);
    expect(screen.queryByText(/Nothing found/)).toBeNull();
    fireEvent.click(page);
    expect(onClose).toHaveBeenCalled();
    expect(store()).toMatchObject({ activeView: 'wiki', searchRequest: { action: 'page', path: 'docs/servers.md', hash: 'backup' } });
  });

  it('a file opens itself; a ticket opens on the mindmap, out of a filter that hides it', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    palette();
    type('gutter');
    await searched();
    fireEvent.click(screen.getByRole('option', { name: /Gutter offer/ }));
    expect(open).toHaveBeenCalledWith('https://shop.example/gutter', '_blank', expect.any(String));
    act(() => store().setActiveVersionFilter('v1'));
    fireEvent.click(screen.getByRole('option', { name: /Gutter 3/ }));
    expect(store()).toMatchObject({ activeView: 'mindmap', selectedNodeId: 'g3', focusNodeId: 'roof', activeVersionFilter: null });
    open.mockRestore();
  });

  it('keyboard: arrows move, Enter opens, Esc closes; Enter never runs a command while results are still coming', async () => {
    let listed!: (v: unknown) => void;
    const list = await m.listRepoDocs();
    m.listRepoDocs.mockReturnValue(new Promise((r) => (listed = r)));
    palette();
    expect(document.activeElement).toBe(box());
    type('ode');
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(onClose).not.toHaveBeenCalled();
    type('gutter');
    await waitFor(() => expect(selected()).toMatch(/^Gutter offer/));
    await act(async () => listed(list));
    await screen.findByRole('option', { name: /Servers/ });
    // The wiki came in above: the selection stays where it was.
    expect(selected()).toMatch(/^Gutter offer/);
    fireEvent.keyDown(box(), { key: 'ArrowUp' });
    expect(selected()).toMatch(/^Servers/);
    fireEvent.keyDown(box(), { key: 'ArrowDown' });
    fireEvent.keyDown(box(), { key: 'ArrowDown' });
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(store().selectedNodeId).toBe('g1');
    onClose.mockReset();
    fireEvent.keyDown(box(), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('still runs commands', async () => {
    palette();
    type('gantt');
    await searched();
    act(() => store().setActiveView('list'));
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(store().activeView).toBe('gantt');
  });

  it('a page hidden from readers is not there for a reader, by title or text', async () => {
    signInAs('view');
    palette();
    type('salaries');
    await screen.findByText("Nothing found for 'salaries'.");
    expect(screen.queryByRole('option', { name: /Salaries/ })).toBeNull();
    type('earns');
    await screen.findByText("Nothing found for 'earns'.");
    cleanup();
    // An editor's list has it.
    signInAs('edit');
    setRepo(['README.md', 'docs/salaries.md']);
    palette();
    type('earns');
    await screen.findByRole('option', { name: /Salaries/ });
  });

  it.each([
    ['edit' as const, true, true, true],
    ['edit' as const, false, true, false],
    ['view' as const, true, false, true],
    ['view' as const, false, false, false],
  ])('nothing found (%s, chat %s): offers a page %s, Ask %s', async (permission, chat, page, ask) => {
    signInAs(permission);
    setAi({ chat });
    palette();
    type('Zebra plan');
    await screen.findByText("Nothing found for 'Zebra plan'.");
    if (chat) await screen.findByRole('option', { name: "Ask 'Zebra plan'" });
    expect(screen.queryByRole('option', { name: "Create a page called 'Zebra plan'" }) !== null).toBe(page);
    expect(screen.queryByRole('option', { name: "Ask 'Zebra plan'" }) !== null).toBe(ask);
  });

  it('only close matches: they are listed, and the page is offered too', async () => {
    palette();
    type('gutter zebra');
    await screen.findByText("No exact match for 'gutter zebra'.");
    expect(screen.getByText('Tickets · close matches')).toBeTruthy();
    expect(screen.getByRole('option', { name: "Create a page called 'gutter zebra'" })).toBeTruthy();
  });

  it('semantic neighbours are a group of their own and do not count as found', async () => {
    setAi({ embeddings: true });
    m.aiSearch.mockResolvedValue({ matches: [{ nodeId: 'door' }, { nodeId: 'gone' }] });
    palette();
    type('entrance');
    await screen.findByText('Related tickets');
    expect(screen.getByText("Nothing found for 'entrance'.")).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Door' })).toBeTruthy();
  });

  it('no repository: files and tickets work, and nothing is offered that needs one', async () => {
    setAi({ chat: true });
    m.listRepoDocs.mockRejectedValue(new ApiError(409, 'No repo', 'NO_REPO'));
    palette();
    type('gutter');
    await searched();
    expect(options().slice(0, 2)).toEqual([expect.stringMatching(/^Gutter offer/), 'Gutter 1Roof']);
    expect(screen.queryByText(/could not be read/)).toBeNull();
    type('zebra');
    await screen.findByText("Nothing found for 'zebra'.");
    expect(screen.queryByRole('option', { name: /Create a page|Ask/ })).toBeNull();
  });

  it('a wiki that cannot be read says so', async () => {
    m.listRepoDocs.mockRejectedValue(new Error('down'));
    palette();
    type('gutter');
    await screen.findByText(/The wiki could not be read/);
  });

  it('opened again, it lists the wiki anew but reads no text twice', async () => {
    const view = palette();
    const again = (open: boolean) => view.rerender(<CommandPalette open={open} onClose={onClose} onFitToScreen={() => {}} onZoomIn={() => {}} onZoomOut={() => {}} />);
    type('gutter');
    await screen.findByRole('option', { name: /Servers/ });
    const reads = m.readRepoDoc.mock.calls.length;
    const lists = m.listRepoDocs.mock.calls.length;
    again(false);
    again(true);
    type('gutter');
    await screen.findByRole('option', { name: /Servers/ });
    expect(m.listRepoDocs.mock.calls.length).toBe(lists + 1);
    expect(m.readRepoDoc.mock.calls.length).toBe(reads);
  });
});

describe('what the tabs do with it', () => {
  it('"Show all wiki pages": listed in place from the start page, in the sidebar when a page is open', async () => {
    setRepo([1, 2, 3, 4, 5, 6, 7].map((i) => `docs/gutter-${i}.md`));
    m.readRepoDoc.mockImplementation(async (_m: string, path: string) => ({ path, sha: `sha-${path}`, size: 10, text: '# Gutter plan', utf8: true, webUrl: '' }));
    palette();
    type('gutter');
    await searched();
    const found = () => screen.getAllByRole('option', { name: /^Gutter plan/ });
    expect(found()).toHaveLength(5);
    // Tickets and files are found from there too.
    expect(screen.getByRole('option', { name: /Gutter offer/ })).toBeTruthy();
    expect(screen.getByRole('option', { name: /Gutter 1/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('option', { name: 'Show all wiki pages' }));
    expect(found()).toHaveLength(7);
    expect(onClose).not.toHaveBeenCalled();
    cleanup();

    useMindmapStore.setState({ wikiPage: 'docs/gutter-1.md' });
    palette();
    type('gutter');
    await searched();
    fireEvent.click(screen.getByRole('option', { name: 'Show all wiki pages' }));
    expect(store().searchRequest).toEqual({ view: 'wiki', action: 'filter', query: 'gutter' });
  });

  it('"Show all tickets": the List lists them, out of a folded branch, until its box is changed', async () => {
    palette();
    type('gutterr');
    await searched();
    fireEvent.click(screen.getByRole('option', { name: 'Show all tickets' }));
    expect(store().activeView).toBe('list');
    cleanup();
    render(<ListView />);
    const input = screen.getByPlaceholderText('Search nodes...') as HTMLInputElement;
    expect(input.value).toBe('gutterr');
    expect(screen.getByText('Gutter 6')).toBeTruthy();
    expect(screen.queryByText('Door')).toBeNull();
    fireEvent.change(input, { target: { value: 'door' } });
    expect(screen.getByText('Door')).toBeTruthy();
    expect(screen.queryByText('Gutter 6')).toBeNull();
  });

  it('Files: the box is filled and the matches listed', () => {
    store().requestFromSearch({ view: 'files', action: 'filter', query: 'guttr', ids: ['f1'] });
    render(<FilesView />);
    const input = screen.getByLabelText('Search files') as HTMLInputElement;
    expect(input.value).toBe('guttr');
    expect(screen.getByText('Gutter offer')).toBeTruthy();
    fireEvent.change(input, { target: { value: 'guttrx' } });
    expect(screen.queryByText('Gutter offer')).toBeNull();
  });

  it('Wiki: opens the page at its section, also when it is the one on screen', async () => {
    const scrolled: string[] = [];
    const spy = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
      scrolled.push(this.id);
    });
    store().requestFromSearch({ view: 'wiki', action: 'page', path: 'docs/servers.md', hash: 'backup' });
    render(<DocsView />);
    await screen.findByRole('heading', { name: /Backup/ });
    await waitFor(() => expect(scrolled).toContain('backup'));
    scrolled.length = 0;
    act(() => store().requestFromSearch({ view: 'wiki', action: 'page', path: 'docs/servers.md', hash: 'backup' }));
    await waitFor(() => expect(scrolled).toContain('backup'));
    expect(store().searchRequest).toBeNull();
    spy.mockRestore();
  });

  it('Wiki: the search box, the New page form and the Ask box take the typed text; nothing is sent', async () => {
    setAi({ chat: true });
    useMindmapStore.setState({ wikiPage: 'README.md' });
    render(<DocsView />);
    await screen.findByRole('heading', { name: /Navy/ });
    act(() => store().requestFromSearch({ view: 'wiki', action: 'filter', query: 'backup' }));
    expect((screen.getByLabelText('Search the wiki') as HTMLInputElement).value).toBe('backup');
    act(() => store().requestFromSearch({ view: 'wiki', action: 'new-page', title: 'Zebra plan' }));
    expect((screen.getByLabelText('Title of the new page') as HTMLInputElement).value).toBe('Zebra plan');
    act(() => store().requestFromSearch({ view: 'wiki', action: 'ask', text: 'zebra plan' }));
    expect((screen.getByLabelText('Your question') as HTMLInputElement).value).toBe('zebra plan');
    expect(m.aiChat).not.toHaveBeenCalled();
  });

  it('a request nobody took is dropped with the next tab', () => {
    store().requestFromSearch({ view: 'wiki', action: 'filter', query: 'x' });
    store().setActiveView('list');
    expect(store().searchRequest).toBeNull();
  });
});

describe('on the phone', () => {
  it('finds, lists the rest in place, opens a wiki page and comes back', async () => {
    const map = { id: 'm1', name: 'House', rootNodeId: 'root', phases: [], statusWorkflow: [] };
    m.fetchMap.mockResolvedValue({ map, nodes: NODES.map((n) => ({ ...n, computedEffort: 0, computedProgress: 0, healthSignal: 'on_track' })) });
    m.fetchMyMapAccess.mockResolvedValue({ permission: 'view' });
    useMindmapStore.setState({ currentMapId: null, currentMap: null, nodes: {} });
    // From a ticket tab; without a view in the URL this reader lands on the Wiki tab (mobileWiki.test.tsx).
    window.history.replaceState({}, '', '/?map=m1&view=list');
    render(<MobileViewer map={map as never} />);
    const button = screen.getByRole('button', { name: 'Search this map' }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    type('gutter');
    await screen.findByRole('option', { name: /Servers/ });
    const dialog = screen.getByRole('dialog', { name: 'Search this map' });
    expect(within(dialog).queryByRole('option', { name: /Gutter 6/ })).toBeNull();
    fireEvent.click(within(dialog).getByRole('option', { name: 'Show all tickets' }));
    expect(within(dialog).getByRole('option', { name: /Gutter 6/ })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('option', { name: /Servers/ }));
    const wiki = await screen.findByRole('dialog', { name: 'Wiki' });
    await within(wiki).findByRole('heading', { name: /Backup/ });

    // The wiki's start page has the same search; what it finds opens without loading the map again.
    const loads = m.fetchMap.mock.calls.length;
    fireEvent.click(within(wiki).getByRole('button', { name: 'Home' }));
    fireEvent.click(await within(wiki).findByRole('button', { name: /Search pages, files and tickets/ }));
    type('gutter');
    fireEvent.click(await screen.findByRole('option', { name: /Servers/ }));
    await within(wiki).findByRole('heading', { name: /Backup/ });
    expect(m.fetchMap).toHaveBeenCalledTimes(loads);

    fireEvent.click(within(wiki).getByRole('button', { name: '← Back' }));
    expect(screen.queryByRole('dialog', { name: 'Wiki' })).toBeNull();
    expect(store().currentMapId).toBeNull();
  });
});
