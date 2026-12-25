// @vitest-environment jsdom
/**
 * The Wiki's start page: what the tab opens on without a link to a page —
 * the map's name and one sentence, the map-wide search, "Start here", the
 * topics as cards (or the pages as the sidebar groups them) and, for editors,
 * "New page". A link to a page or section still opens that. Stub data only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const m = vi.hoisted(() => ({ listRepoDocs: vi.fn(), readRepoDoc: vi.fn(), listWikiBookmarks: vi.fn(), aiConfig: vi.fn(), getWikiSetup: vi.fn() }));
vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  ...m,
  getShowcase: vi.fn(async () => ({ showcase: null, chapters: [] })),
  listDocDriftRuns: vi.fn(async () => ({ runs: [], running: false })),
  listDecisions: vi.fn(async () => ({ items: [] })),
  listMapProposals: vi.fn(async () => ({ items: [] })),
  fetchAsksForMe: vi.fn(async () => ({ items: [] })),
  listWikiChangeRequests: vi.fn(async () => []),
  listWaitingDocChanges: vi.fn(async () => []),
}));

import { wikiTitle, type WikiBookmark, type WikiStructure } from '@mindblown/core';
import { resetAiCapabilities } from '../aiCapabilities.js';
import { DocsView } from '../DocsView.js';
import { firstSentence, WikiStart } from '../WikiStart.js';
import { useMindmapStore } from '../store.js';

vi.setConfig({ testTimeout: 15000 });

const TEXT: Record<string, string> = {
  'README.md': '# Readme\n\nWelcome aboard.\n\n## Set up\n\nSteps.',
  'docs/backups.md': '# Backups',
  'docs/deploys.md': '# Deploys\n\n## Roll back\n\nHow.',
  'docs/incidents.md': '# Incidents',
  'docs/secrets.md': '# Secrets',
  'docs/guide/guests.md': '# Guests',
};
const HIDDEN = 'docs/secrets.md';
const OPS = { id: 't-ops', name: 'Operations' };
const HOW = { id: 't-how', name: 'How it works' };
const TOPIC_OF: Record<string, string> = { 'README.md': 't-how', 'docs/backups.md': 't-ops', 'docs/deploys.md': 't-ops', 'docs/incidents.md': 't-ops', [HIDDEN]: 't-ops' };

/** As the server answers this person: a reader's list lacks the hidden page. */
function setRepo(paths: string[], topics: Array<{ id: string; name: string }> = [], reader = false) {
  m.listRepoDocs.mockResolvedValue({
    repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'https://f/r', fileWebUrlBase: 'https://f/r/' },
    treeSha: 't',
    topics,
    docs: paths
      .filter((path) => !reader || path !== HIDDEN)
      .map((path) => ({ path, sha: `sha-${path}`, size: 10, title: wikiTitle(path, TEXT[path] ?? null), ...(topics.length ? { topicId: TOPIC_OF[path] } : {}), ...(path === HIDDEN ? { readerHidden: 'by path' } : {}) })),
    truncated: false,
  });
}
function signInAs(permission: 'view' | 'edit' | 'admin', over: object = {}) {
  useMindmapStore.setState({
    currentMapId: 'm1',
    currentMap: { id: 'm1', name: 'Harbour', description: '# About\n\nHarbour books **berths**, e.g. for boats. It also bills them.', createdBy: 'owner', rootNodeId: 'root', statusWorkflow: [] } as never,
    user: { id: 'u1' } as never,
    members: [{ userId: 'u1', name: 'Ann', email: 'a@x', permission }],
    membersMapId: 'm1',
    membersError: null,
    loadMembers: vi.fn(async () => {}) as never,
    activeView: 'wiki',
    wikiPage: null,
    wikiAt: null,
    wikiTour: null,
    wikiProposal: null,
    searchRequest: null,
    mapSearchOpen: false,
    nodes: {},
    ...over,
  });
}

beforeEach(() => {
  globalThis.CSS ??= { escape: (s: string) => s } as never;
  Element.prototype.scrollTo ??= () => {};
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
  sessionStorage.clear();
  setRepo(Object.keys(TEXT));
  m.readRepoDoc.mockReset().mockImplementation(async (_m: string, path: string) => ({ path, sha: `sha-${path}`, size: 10, text: TEXT[path], utf8: true, webUrl: `https://f/${path}` }));
  m.listWikiBookmarks.mockReset().mockResolvedValue([]);
  m.aiConfig.mockReset().mockResolvedValue({ capabilities: { chat: false } });
  m.getWikiSetup.mockReset().mockRejectedValue(new Error('not in this test'));
  signInAs('view');
});
afterEach(() => {
  cleanup();
  resetAiCapabilities();
});

const store = () => useMindmapStore.getState();
const start = () => within(screen.getByTestId('wiki-start'));
const pages = () => within(screen.getByRole('navigation', { name: 'Wiki pages' }));
const home = () => screen.getByRole('button', { name: 'Home' });
const cards = async () => within(await screen.findByRole('region', { name: 'Topics' }, { timeout: 5000 })).getAllByRole('button').map((b) => [...b.children].map((c) => c.textContent));

describe('Wiki start page', () => {
  it('without a link: name, one sentence, search, pages as the sidebar groups them; nothing else', async () => {
    render(<DocsView />);
    const region = within(await screen.findByRole('region', { name: 'Pages' }, { timeout: 5000 }));
    expect(start().getByRole('heading', { level: 1 }).textContent).toBe('Harbour');
    expect(start().getByText('Harbour books berths, e.g. for boats.')).toBeTruthy();
    expect(region.getAllByRole('button').map((b) => b.textContent)).toEqual(pages().getAllByRole('button').map((b) => b.textContent?.replace('editors only', '')));
    expect(region.getAllByRole('heading').map((h) => h.textContent)).toEqual(['More pages', 'guide']);
    expect(start().queryByRole('region', { name: 'Start here links' })).toBeNull();
    expect(store().wikiPage).toBeNull();
    expect(home().getAttribute('aria-current')).toBe('page');
    expect(screen.queryByText('Welcome aboard.')).toBeNull();
    fireEvent.click(region.getByRole('button', { name: 'Guests' }));
    await screen.findByRole('heading', { name: /Guests/ });
    expect(store().wikiPage).toBe('docs/guide/guests.md');
  });

  it('no description: no sentence', async () => {
    signInAs('view', { currentMap: { id: 'm1', name: 'Harbour', description: null, createdBy: 'owner', statusWorkflow: [] } });
    render(<DocsView />);
    await screen.findByTestId('wiki-start');
    expect(screen.getByTestId('wiki-start').querySelector('header p')).toBeNull();
  });

  it('the big box opens the map-wide search', async () => {
    render(<DocsView />);
    await screen.findByTestId('wiki-start');
    fireEvent.click(start().getByRole('button', { name: /Search pages, files and tickets/ }));
    expect(store().mapSearchOpen).toBe(true);
  });

  it('one search box: the large one here, the sidebar\'s with a page or a tour open; the row it sits in stays', async () => {
    signInAs('edit');
    render(<DocsView />);
    await screen.findByTestId('wiki-start');
    const sideBox = () => screen.queryByRole('searchbox', { name: 'Search the wiki' }) as HTMLInputElement | null;
    const row = () => screen.getAllByRole('button', { name: 'New page' }).find((b) => !screen.queryByTestId('wiki-start')?.contains(b))!.parentElement!;
    expect(sideBox()).toBeNull();
    const height = row().style.height;
    expect(height).toMatch(/px$/);

    fireEvent.click(pages().getByRole('button', { name: 'Deploys' }));
    await screen.findByRole('heading', { name: /Deploys/ });
    expect(row().contains(sideBox())).toBe(true);
    expect(row().style.height).toBe(height);
    fireEvent.change(sideBox()!, { target: { value: 'incidents' } });
    await waitFor(() => expect(pages().queryByRole('button', { name: 'Guests' })).toBeNull());

    // Home takes the search along: nothing would show why pages are missing.
    fireEvent.click(home());
    expect(sideBox()).toBeNull();
    await waitFor(() => expect(pages().getByRole('button', { name: 'Guests' })).toBeTruthy());

    act(() => store().setWikiTour('newcomer'));
    await waitFor(() => expect(sideBox()?.value).toBe(''));
    act(() => store().setWikiTour(null));
    await waitFor(() => expect(sideBox()).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'Decisions', hidden: true }));
    expect(sideBox()).toBeTruthy();
  });

  it('topics as cards with count and first three titles; a click lists the topic, Home leads back to the cards', async () => {
    setRepo(Object.keys(TEXT), [OPS, HOW]);
    signInAs('edit');
    render(<DocsView />);
    expect(await cards()).toEqual([
      ['Operations', '4 pages', 'Backups', 'Deploys', 'Incidents'],
      ['How it works', '1 page', 'Readme'],
      ['Not sorted yet', '1 page', 'Guests'],
    ]);
    fireEvent.click(start().getByRole('button', { name: /^Operations/ }));
    const topic = within(start().getByRole('region', { name: 'Operations' }));
    expect(topic.getAllByRole('button').map((b) => b.textContent)).toEqual(['← All topics', 'Backups', 'Deploys', 'Incidents', 'Secrets']);
    fireEvent.click(topic.getByRole('button', { name: 'Deploys' }));
    await screen.findByRole('heading', { name: /Deploys/ });
    fireEvent.click(home());
    expect(await cards()).toHaveLength(3);
    expect(store().wikiPage).toBeNull();
  });

  it('45 pages: cards and sidebar show the titles from the list, before any page text is asked for; the search finds text once it is in', async () => {
    const many = Array.from({ length: 45 }, (_, i) => `docs/p${i}.md`);
    const list = {
      repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'https://f/r', fileWebUrlBase: 'https://f/r/' },
      treeSha: 't45',
      topics: [OPS],
      docs: many.map((path, i) => ({ path, sha: `s${i}`, size: 10, title: `Title ${i}`, topicId: 't-ops' })),
      truncated: false,
    };
    m.listRepoDocs.mockResolvedValue(list);
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    m.readRepoDoc.mockImplementation(async (_m: string, path: string) => {
      await gate;
      return { path, sha: '', size: 10, text: path === 'docs/p7.md' ? '# Title 7\n\nAbout bollards.' : '# T', utf8: true, webUrl: '' };
    });
    // Every text the page ever shows: no file name may flash first.
    const seen: string[] = [];
    const watch = new MutationObserver(() => seen.push(document.body.textContent ?? ''));
    watch.observe(document.body, { childList: true, subtree: true, characterData: true });
    render(<DocsView />);
    expect(await cards()).toEqual([['Operations', '45 pages', 'Title 0', 'Title 1', 'Title 10']]);
    expect(pages().getAllByRole('button')).toHaveLength(45);
    expect(m.readRepoDoc).not.toHaveBeenCalled();
    watch.disconnect();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((t) => /p\d+/.test(t))).toEqual([]);

    fireEvent.click(pages().getByRole('button', { name: 'Title 0' }));
    fireEvent.change(screen.getByPlaceholderText('Search the wiki…'), { target: { value: 'bollards' } });
    await waitFor(() => expect(m.readRepoDoc).toHaveBeenCalled());
    expect(pages().queryByRole('button', { name: /Title 7/ })).toBeNull();
    release();
    await waitFor(() => expect(pages().getByRole('button', { name: /Title 7/ }).textContent).toContain('bollards'));
  });

  it('a page hidden from readers is in no card, count or list of theirs', async () => {
    setRepo(Object.keys(TEXT), [OPS, HOW], true);
    render(<DocsView />);
    expect((await cards())[0]).toEqual(['Operations', '3 pages', 'Backups', 'Deploys', 'Incidents']);
    fireEvent.click(start().getByRole('button', { name: /^Operations/ }));
    expect(screen.queryByText('Secrets')).toBeNull();
    cleanup();
    setRepo(Object.keys(TEXT), [], true);
    render(<DocsView />);
    await screen.findByRole('region', { name: 'Pages' });
    expect(screen.queryByText('Secrets')).toBeNull();
  });

  it('"New page" is there with edit permission only', async () => {
    render(<DocsView />);
    await screen.findByTestId('wiki-start');
    expect(screen.queryByRole('button', { name: 'New page' })).toBeNull();
    cleanup();
    signInAs('edit');
    render(<DocsView />);
    await screen.findByTestId('wiki-start');
    fireEvent.click(start().getByRole('button', { name: 'New page' }));
    expect(screen.getByLabelText('Title of the new page')).toBeTruthy();
  });

  it('an empty wiki explains itself, with "New page" for editors', async () => {
    setRepo([]);
    render(<DocsView />);
    await screen.findByText(/This wiki has no pages yet/);
    expect(start().queryAllByRole('button')).toHaveLength(0);
    cleanup();
    signInAs('edit');
    render(<DocsView />);
    await screen.findByText(/This wiki has no pages yet/);
    expect(start().getAllByRole('button').map((b) => b.textContent)).toEqual(['New page']);
  });

  it('the setup card is below the content, for admins', async () => {
    m.getWikiSetup.mockResolvedValue({ mapId: 'm1', mapName: 'Harbour', steps: [], ready: false, done: 1, wanted: 3, next: null, aiModel: null, weekly: { enabled: false, weekday: 1 }, gap: null, readers: null });
    signInAs('admin');
    render(<DocsView />);
    const card = await screen.findByTestId('wiki-setup-card');
    expect(screen.getByTestId('wiki-start').compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('the Ask box is above the start page, and the same one stays on a page and back at Home', async () => {
    m.aiConfig.mockResolvedValue({ capabilities: { chat: true } });
    render(<DocsView />);
    const box = await screen.findByLabelText('Your question');
    expect(box.closest('[hidden]')).toBeNull();
    expect(box.compareDocumentPosition(screen.getByTestId('wiki-start')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    act(() => store().requestFromSearch({ view: 'wiki', action: 'ask', text: 'who moors?' }));
    await waitFor(() => expect((box as HTMLInputElement).value).toBe('who moors?'));
    fireEvent.click(home());
    expect(screen.getByLabelText('Your question')).toBe(box);
  });

  it('no Ask box where the map\'s AI policy allows no chat', async () => {
    render(<DocsView />);
    await screen.findByTestId('wiki-start');
    await waitFor(() => expect(m.aiConfig).toHaveBeenCalledWith('m1'));
    expect(screen.queryByLabelText('Your question')).toBeNull();
  });
});

describe('order of the blocks', () => {
  const PINNED = [{ id: 'b', mapId: 'm1', scope: 'team', docPath: 'docs/deploys.md', headingId: null, label: 'Deploys first', position: 1, createdBy: 'u1', createdAt: '2026-12-01T00:00:00Z' }] as WikiBookmark[];
  /** The start page's blocks from top to bottom. */
  const blocks = () =>
    [...screen.getByTestId('wiki-start').children].map((el) => el.getAttribute('aria-label') ?? (el.tagName === 'HEADER' ? 'title' : el.className === 'mb-start-search' ? 'search' : el.textContent));
  const openOperations = () => fireEvent.click(start().getByRole('button', { name: /^Operations/ }));

  beforeEach(() => {
    setRepo(Object.keys(TEXT), [OPS, HOW]);
    signInAs('edit');
  });

  it('with bookmarks: "Start here" right under the search; under the pages while a topic is open', async () => {
    m.listWikiBookmarks.mockResolvedValue(PINNED);
    render(<DocsView />);
    await cards();
    expect(blocks()).toEqual(['title', 'search', 'Start here links', 'Topics', 'New page']);
    openOperations();
    expect(blocks()).toEqual(['title', 'search', 'Operations', 'Start here links', 'New page']);
  });

  it('without bookmarks: the block is left out', async () => {
    render(<DocsView />);
    await cards();
    expect(blocks()).toEqual(['title', 'search', 'Topics', 'New page']);
    openOperations();
    expect(blocks()).toEqual(['title', 'search', 'Operations', 'New page']);
  });

  it('a map without topics: "Start here" above the pages', async () => {
    setRepo(Object.keys(TEXT));
    m.listWikiBookmarks.mockResolvedValue(PINNED);
    render(<DocsView />);
    await screen.findByRole('region', { name: 'Pages' });
    expect(blocks()).toEqual(['title', 'search', 'Start here links', 'Pages', 'New page']);
  });

  it('bookmarks after the topics: the cards wait for them, so nothing on screen moves down', async () => {
    let arrive = (_: WikiBookmark[]) => {};
    m.listWikiBookmarks.mockReturnValue(new Promise<WikiBookmark[]>((r) => (arrive = r)));
    render(<DocsView />);
    await screen.findByTestId('wiki-start');
    expect(blocks()).toEqual(['title', 'search', 'Loading…']);
    await act(async () => arrive(PINNED));
    expect(blocks()).toEqual(['title', 'search', 'Start here links', 'Topics', 'New page']);
  });

  it('bookmarks that fail to load do not keep the cards away', async () => {
    m.listWikiBookmarks.mockRejectedValue(new Error('down'));
    render(<DocsView />);
    await cards();
    expect(blocks()).toEqual(['title', 'search', 'Topics', 'New page']);
  });

  it('the product wiki (links that name their map): the same order', () => {
    const wiki: WikiStructure = { topics: [{ topic: OPS, pages: [{ path: 'docs/deploys.md', title: 'Deploys', label: 'Harbour' }] }], reference: [], groups: [] } as never;
    const noop = () => {};
    render(<WikiStart name="Port" description={null} wiki={wiki} openTopic={null} onOpenTopic={noop} bookmarks={PINNED} bookmarkMap={() => 'Harbour'} docExists={() => true} onSearch={noop} onOpenPage={noop} onOpenBookmark={noop} onNewPage={noop} />);
    expect(blocks()).toEqual(['title', 'search', 'Start here links', 'Topics', 'New page']);
  });

  it('the large box searching by itself: what it found right under it, "Start here" below, without waiting for the bookmarks', () => {
    const wiki: WikiStructure = { topics: [{ topic: OPS, pages: [{ path: 'docs/deploys.md', title: 'Deploys', label: 'Harbour' }] }], reference: [], groups: [] } as never;
    const noop = () => {};
    const page = (query: string, bookmarks: WikiBookmark[] | null) => (
      <WikiStart name="Port" description={null} wiki={wiki} openTopic={null} onOpenTopic={noop} bookmarks={bookmarks} bookmarkMap={() => 'Harbour'} docExists={() => true} search={{ placeholder: 'Search', label: 'Search', query, onQuery: noop, inputRef: null, results: 'found' }} onOpenPage={noop} onOpenBookmark={noop} onNewPage={noop} />
    );
    const { rerender } = render(page('', PINNED));
    expect(blocks()).toEqual(['title', 'search', 'Start here links', 'Topics', 'New page']);
    rerender(page('dep', PINNED));
    expect(blocks()).toEqual(['title', 'search', 'Search results', 'Start here links', 'New page']);
    rerender(page('dep', null));
    expect(blocks()).toEqual(['title', 'search', 'Search results', 'New page']);
  });
});

describe('links', () => {
  it('a link to a page opens the page; Back leads to the start page', async () => {
    signInAs('view', { wikiPage: 'docs/deploys.md' });
    render(<DocsView />);
    await screen.findByRole('heading', { name: /Deploys/ });
    expect(screen.queryByTestId('wiki-start')).toBeNull();
    expect(home().getAttribute('aria-current')).toBeNull();
    act(() => useMindmapStore.setState({ wikiPage: null }));
    await screen.findByTestId('wiki-start');
    expect(screen.queryByRole('heading', { name: /Deploys/ })).toBeNull();
  });

  it('a section opened again from the start page is scrolled to again', async () => {
    m.listWikiBookmarks.mockResolvedValue([{ id: 'b', mapId: 'm1', scope: 'team', docPath: 'docs/deploys.md', headingId: 'roll-back', label: 'Roll back', position: 1, createdBy: 'u1', createdAt: '2026-12-01T00:00:00Z' }]);
    render(<DocsView />);
    for (const times of [1, 2]) {
      const links = within(await screen.findByRole('region', { name: 'Start here links' }));
      fireEvent.click(links.getByRole('button', { name: 'Roll back' }));
      await screen.findByRole('heading', { name: /Deploys/ });
      await waitFor(() => expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(times));
      fireEvent.click(home());
    }
  });

  it('a section link without a page, from when the wiki opened on the overview, still opens it there', async () => {
    signInAs('view', { wikiAt: 'set-up' });
    render(<DocsView />);
    await screen.findByRole('heading', { name: /Set up/ }, { timeout: 5000 });
    expect(store()).toMatchObject({ wikiPage: 'README.md', wikiAt: 'set-up' });
    await waitFor(() => expect(Element.prototype.scrollIntoView).toHaveBeenCalled());
  });

  it('a link to a page that is not there (any more) lands on the start page', async () => {
    signInAs('view', { wikiPage: 'docs/gone.md' });
    render(<DocsView />);
    await screen.findByTestId('wiki-start');
    await waitFor(() => expect(store().wikiPage).toBeNull());
  });
});

describe('firstSentence', () => {
  it.each([
    [null, ''],
    ['', ''],
    ['# Only a heading', ''],
    ['# Title\nBooks berths. And bills.', 'Books berths.'],
    ['Books berths, e.g. for boats\nand ships', 'Books berths, e.g. for boats and ships'],
    ['Runs on v1.2 of [the kit](https://x.y). More', 'Runs on v1.2 of the kit.'],
  ])('%j → %j', (text, out) => expect(firstSentence(text)).toBe(out));
  it('cuts a very long one', () => expect(firstSentence('word '.repeat(100))).toHaveLength(240));
});

describe('the first pages of a topic', () => {
  it('lead its card and the opened topic, the others follow by title', async () => {
    setRepo(Object.keys(TEXT), [OPS, HOW]);
    const list = await m.listRepoDocs();
    const first: Record<string, number> = { [HIDDEN]: 1, 'docs/incidents.md': 2 };
    m.listRepoDocs.mockResolvedValue({ ...list, docs: list.docs.map((d: { path: string }) => ({ ...d, ...(first[d.path] ? { topicFirst: first[d.path] } : {}) })) });
    render(<DocsView />);
    expect((await cards())[0]).toEqual(['Operations', '4 pages', 'Secrets', 'Incidents', 'Backups']);
    fireEvent.click(start().getByRole('button', { name: /^Operations/ }));
    const opened = within(start().getByRole('region', { name: 'Operations' }));
    expect(opened.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Secrets', 'Incidents', 'Backups', 'Deploys']);
  });
});
