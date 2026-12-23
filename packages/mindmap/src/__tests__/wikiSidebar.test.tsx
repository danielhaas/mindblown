// @vitest-environment jsdom
/**
 * The Wiki sidebar's order: "Home", search and "New page", "Start here", "My
 * bookmarks", the pages, and one closed "More" for the rest. "More" carries
 * the total of what waits inside, opens by itself while the open page or
 * pane sits in it, and remembers the person's own choice.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const m = vi.hoisted(() => ({
  listRepoDocs: vi.fn(),
  listWikiBookmarks: vi.fn(),
  fetchAsksForMe: vi.fn(),
  listMapProposals: vi.fn(),
  getShowcase: vi.fn(),
  getDocsFill: vi.fn(),
  answerAsk: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  ...m,
  readRepoDoc: vi.fn(async (_m: string, path: string) => ({ path, sha: `sha-${path}`, size: 10, text: TEXT[path], utf8: true, webUrl: `https://f/o/r/blob/main/${path}` })),
  listDecisions: vi.fn(async () => ({ items: [] })),
  listPeople: vi.fn(async () => ({ people: [], agents: [] })),
  listDocDriftRuns: vi.fn(async () => ({ runs: [], running: false })),
  getWikiSetup: vi.fn(async () => {
    throw new Error('not in this test');
  }),
  listWikiChangeRequests: vi.fn(async () => []),
  listWaitingDocChanges: vi.fn(async () => []),
  aiConfig: vi.fn(async () => ({ capabilities: { chat: false } })),
}));

import { DocsView } from '../DocsView.js';
import { useMindmapStore } from '../store.js';

// The wait in open() is as long as vitest's default 5 s for a whole test.
vi.setConfig({ testTimeout: 15000 });

const T = '2026-12-01T10:00:00Z';
const TEXT: Record<string, string> = {
  'README.md': '# Navy',
  'NOTES.md': '# Notes',
  'docs/servers.md': '# Servers',
};

function setRepo(paths: string[]) {
  m.listRepoDocs.mockResolvedValue({
    repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'https://f/o/r', fileWebUrlBase: 'https://f/o/r/blob/main/' },
    treeSha: paths.join(),
    docs: paths.map((path) => ({ path, sha: `sha-${path}`, size: 10 })),
    truncated: false,
  });
}
const bookmark = (scope: 'team' | 'mine') => ({ id: scope, mapId: 'm1', scope, docPath: 'docs/servers.md', headingId: null, label: `${scope} servers`, position: 1, createdBy: 'u1', createdAt: T });
const proposal = (nodeId: string, over: object = {}) => ({
  nodeId, mapId: 'm1', title: `Idea ${nodeId}`, description: '', kind: 'addition', anchor: null, proposer: { kind: 'user', userId: 'u9' }, proposerName: 'Bo', stage: 'proposed',
  approval: { state: 'proposed', merge: 'pr-only', by: null, at: T }, declineReason: null, mergedInto: null, supporters: [], commentCount: 0, createdAt: T, ...over,
});
const ask = {
  askId: 'a1', mapId: 'm1', question: 'Which port?', title: 'Which port?', options: [], askedBy: 'Bo', forMe: true, whoKnows: null, urgent: false, since: T,
  context: { ticketUrl: null, ticketLabel: null, nodeId: null, nodeTitle: null, docPath: null, proposalId: null, proposalTitle: null },
};
const tour = {
  showcase: { id: 's1', mapId: 'm1', status: 'published', audiences: [{ id: 'n', label: 'a new teammate', suggestedPath: [0] }], sourceCommit: null, openQuestions: [], quick: false, freshnessCheckedAt: null, freshnessMerge: null, publishedBy: null, publishedAt: T, createdAt: T, updatedAt: T },
  chapters: [],
};

function signInAs(permission: 'view' | 'edit' | 'admin', userId = 'u1') {
  useMindmapStore.setState({
    currentMapId: 'm1',
    currentMap: { id: 'm1', name: 'Navy', createdBy: 'owner', rootNodeId: 'root', statusWorkflow: [] } as never,
    user: { id: userId } as never,
    members: [{ userId, name: 'Ann', email: 'a@x', permission }],
    membersMapId: 'm1',
    membersError: null,
    loadMembers: vi.fn(async () => {}) as never,
    activeView: 'wiki',
    wikiPage: 'README.md',
    wikiAt: null,
    wikiTour: null,
    wikiProposal: null,
    nodes: {},
    computed: new Map(),
    versions: [],
    showcasePending: 0,
  });
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  Element.prototype.scrollTo ??= () => {};
  for (const f of Object.values(m)) f.mockReset();
  setRepo(Object.keys(TEXT));
  m.listWikiBookmarks.mockResolvedValue([bookmark('team'), bookmark('mine')]);
  m.fetchAsksForMe.mockResolvedValue({ items: [ask] });
  m.listMapProposals.mockResolvedValue({ items: [proposal('p1'), proposal('p2'), proposal('mine', { proposer: { kind: 'user', userId: 'u1' }, stage: 'declined' })] });
  m.getShowcase.mockResolvedValue(tour);
  m.getDocsFill.mockResolvedValue({ enabled: false, canFill: true, reason: null, message: null, openTicket: null, started: false, offer: true });
  signInAs('admin');
});
afterEach(() => cleanup());

const more = () => screen.getByTestId('wiki-more') as HTMLDetailsElement;
const line = () => more().querySelector('summary')!;
const inMore = () => within(more());
async function open() {
  const view = render(<DocsView />);
  // A linked proposal has the page's place.
  if (useMindmapStore.getState().wikiProposal) await screen.findByTestId('wiki-more');
  // The file's first render takes over the default 1 s on a loaded runner.
  else await screen.findByRole('heading', { name: /Navy|Notes|Servers/ }, { timeout: 5000 });
  return view;
}
/** The elements come in this order in the page. */
function expectOrder(els: Element[]) {
  for (let i = 1; i < els.length; i++) expect(els[i - 1].compareDocumentPosition(els[i]) & Node.DOCUMENT_POSITION_FOLLOWING, `item ${i} after item ${i - 1}`).toBeTruthy();
}

describe('Wiki sidebar', () => {
  it('order for an admin: Home, search, New page, Start here, My bookmarks, pages, More with all the rest, Manage last', async () => {
    await open();
    const nav = (name: string) => screen.findByRole('navigation', { name });
    const outside = [screen.getByRole('button', { name: 'Home' }), screen.getByLabelText('Search the wiki'), screen.getByRole('button', { name: 'New page' }), await nav('Start here'), await nav('My bookmarks'), await nav('Wiki pages')];
    const inside = [
      await nav('Tours'),
      await nav('Can you help?'),
      await nav('Proposals'),
      await nav('Decisions'),
      await nav('People'),
      await nav('Your input'),
      inMore().getByRole('button', { name: 'Suggest an idea' }),
      inMore().getByText('Other files in the repo (1)'),
      inMore().getByRole('group', { name: 'Manage' }),
    ];
    expectOrder([...outside, line(), ...inside]);
    for (const el of outside) expect(more().contains(el)).toBe(false);
    for (const el of inside) expect(more().contains(el)).toBe(true);
    expect(more().open).toBe(false);
    const manage = within(inMore().getByRole('group', { name: 'Manage' }));
    expectOrder([await manage.findByRole('button', { name: 'Fill the docs' }), manage.getByRole('button', { name: 'Docs written from questions' }), manage.getByRole('button', { name: 'What readers may see' })]);
  });

  it('an editor gets New page but no Manage, a viewer neither; both get the rest', async () => {
    for (const permission of ['edit', 'view'] as const) {
      signInAs(permission);
      await open();
      expect(!!screen.queryByRole('button', { name: 'New page' })).toBe(permission === 'edit');
      expect(screen.queryByRole('group', { name: 'Manage' })).toBeNull();
      expect(screen.queryByRole('button', { name: /Docs written from|What readers may|Fill the docs/ })).toBeNull();
      for (const name of ['Tours', 'Can you help?', 'Proposals', 'Decisions', 'People', 'Your input']) expect(await inMore().findByRole('navigation', { name })).toBeTruthy();
      expect(inMore().getByRole('button', { name: 'Suggest an idea' })).toBeTruthy();
      cleanup();
    }
  });

  it('empty sections are not there, and nothing waiting shows no number', async () => {
    m.listWikiBookmarks.mockResolvedValue([]);
    m.fetchAsksForMe.mockResolvedValue({ items: [] });
    m.listMapProposals.mockResolvedValue({ items: [] });
    m.getShowcase.mockResolvedValue({ showcase: null, chapters: [] });
    setRepo(['README.md', 'docs/servers.md']);
    signInAs('view');
    await open();
    for (const name of ['Start here', 'My bookmarks', 'Tours', 'Can you help?', 'Your input']) expect(screen.queryByRole('navigation', { name })).toBeNull();
    expect(screen.queryByText(/Other files in the repo/)).toBeNull();
    expect(line().textContent).toBe('More');
  });

  it('the closed More adds up what waits: asks, open proposals, own ideas decided since the last visit, and an admin\'s tour suggestions', async () => {
    localStorage.setItem('mb-wiki-visit:m1:u1', '2026-11-01T00:00:00Z');
    useMindmapStore.setState({ showcasePending: 4 });
    await open();
    // 1 ask + 2 proposals + 1 decided + 4 suggestions.
    await waitFor(() => expect(line().textContent).toBe('More8'));
    expect(within(line()).getByLabelText('8 waiting')).toBeTruthy();
    // Open, each entry shows its own number.
    fireEvent.click(line());
    expect(line().textContent).toBe('More');
    fireEvent.click(line());
    cleanup();

    // A viewer has no tour suggestions to review; the decided idea was seen.
    signInAs('view');
    useMindmapStore.setState({ showcasePending: 4 });
    await open();
    await waitFor(() => expect(line().textContent).toBe('More3'));
  });

  it('an answered ask no longer counts', async () => {
    m.answerAsk.mockResolvedValue({ ask: { answeredBy: 'Ann' } });
    m.listMapProposals.mockResolvedValue({ items: [] });
    await open();
    await waitFor(() => expect(line().textContent).toBe('More1'));
    fireEvent.click(line());
    fireEvent.click(inMore().getByRole('button', { name: /Which port/ }));
    fireEvent.change(inMore().getByLabelText('Your answer'), { target: { value: '8080' } });
    fireEvent.click(inMore().getByRole('button', { name: 'Answer' }));
    await inMore().findByText(/Thanks — answered/);
    fireEvent.click(line());
    expect(line().textContent).toBe('More');
  });

  it('opens by itself for a page, a tour or a proposal inside it, and closes again after', async () => {
    useMindmapStore.setState({ wikiPage: 'NOTES.md' });
    await open();
    await waitFor(() => expect(more().open).toBe(true));
    const other = inMore().getByText('Other files in the repo (1)').closest('details')!;
    expect(other.open).toBe(true);
    expect(within(other).getByRole('button', { name: 'NOTES.md' }).getAttribute('aria-current')).toBe('page');
    act(() => useMindmapStore.setState({ wikiPage: null }));
    await screen.findByTestId('wiki-start');
    await waitFor(() => expect(more().open).toBe(false));
    act(() => useMindmapStore.setState({ wikiTour: 'n' }));
    expect(more().open).toBe(true);
    act(() => useMindmapStore.setState({ wikiTour: null }));
    expect(more().open).toBe(false);
    act(() => useMindmapStore.setState({ wikiProposal: 'p1' }));
    expect(more().open).toBe(true);
    // Opening by itself is not the person's choice: nothing is remembered.
    expect(localStorage.getItem('mb-wiki-more:u1')).toBeNull();
  });

  it('closed by hand it stays closed for that pane, and opens for the next one', async () => {
    useMindmapStore.setState({ wikiProposal: 'p1' });
    await open();
    expect(more().open).toBe(true);
    fireEvent.click(line());
    expect(more().open).toBe(false);
    act(() => useMindmapStore.setState({ wikiProposal: null }));
    act(() => useMindmapStore.setState({ wikiProposal: 'p2' }));
    expect(more().open).toBe(true);
  });

  it('does not fold away under an entry being used', async () => {
    useMindmapStore.setState({ wikiProposal: 'p1' });
    await open();
    fireEvent.click(await inMore().findByRole('button', { name: /Which port/ }));
    fireEvent.change(inMore().getByLabelText('Your answer'), { target: { value: 'half an ans' } });
    act(() => useMindmapStore.setState({ wikiProposal: null }));
    expect(more().open).toBe(true);
    expect((inMore().getByLabelText('Your answer') as HTMLTextAreaElement).value).toBe('half an ans');
  });

  it('remembers open and closed per person', async () => {
    const first = await open();
    fireEvent.click(line());
    expect(more().open).toBe(true);
    first.unmount();
    const again = await open();
    expect(more().open).toBe(true);
    again.unmount();
    signInAs('view', 'u2');
    const else_ = await open();
    expect(more().open).toBe(false);
    else_.unmount();
    signInAs('admin');
    const back = await open();
    fireEvent.click(line());
    back.unmount();
    await open();
    expect(more().open).toBe(false);
  });

  it('a repo with nothing under docs/ says where its files are', async () => {
    setRepo(['NOTES.md']);
    useMindmapStore.setState({ wikiPage: null });
    render(<DocsView />);
    await screen.findByText(/This wiki has no pages yet/);
    expect(within(screen.getByRole('navigation', { name: 'Wiki pages' })).getByText(/other files are under More/)).toBeTruthy();
    expect(inMore().getByText('Other files in the repo (1)')).toBeTruthy();
  });
});

/** Runs `then` right after the commit that shows the page texts are in, before React has run that commit's effects. */
async function onTextsIn(then: () => void) {
  let ran = false;
  const seen = new MutationObserver(() => {
    if (ran || !screen.queryByRole('button', { name: 'Servers' })) return;
    ran = true;
    then();
  });
  seen.observe(document.body, { childList: true, subtree: true, characterData: true });
  render(<DocsView />);
  await waitFor(() => expect(ran).toBe(true));
  seen.disconnect();
}
const pages = () => within(screen.getByRole('navigation', { name: 'Wiki pages' }));

describe('the open page and the address stay in step', () => {
  it('a page picked while the texts come in opens', async () => {
    useMindmapStore.setState({ wikiPage: 'README.md' });
    await onTextsIn(() => pages().getByRole('button', { name: 'Servers' }).click());
    await screen.findByRole('heading', { name: /Servers/ });
    expect(useMindmapStore.getState().wikiPage).toBe('docs/servers.md');
  });

  it('Back while the page texts come in is followed, not written over', async () => {
    useMindmapStore.setState({ wikiPage: 'docs/servers.md' });
    await onTextsIn(() => useMindmapStore.setState({ wikiPage: null }));
    await screen.findByRole('region', { name: 'Pages' });
    expect(screen.queryByRole('heading', { name: /Servers/ })).toBeNull();
    expect(useMindmapStore.getState().wikiPage).toBeNull();
  });
});
