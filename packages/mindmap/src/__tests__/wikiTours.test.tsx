// @vitest-environment jsdom
/**
 * Tours in the wiki (Wiki 3/5): the map's showcase is listed under "Tours"
 * above the pages (one tour, or one per audience), opens in the wiki with
 * its chapters, and a chapter's docs/ sources open the wiki page. No
 * showcase: an admin's "Draft a tour"; no repo either: only that and the
 * connect line.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Showcase, ShowcaseChapterView } from '@mindblown/core';

const m = vi.hoisted(() => ({
  listRepoDocs: vi.fn(),
  readRepoDoc: vi.fn(),
  getDocsFill: vi.fn(),
  listDocDriftRuns: vi.fn(),
  getShowcase: vi.fn(),
  listShowcaseSuggestions: vi.fn(),
  fetchFleetJournal: vi.fn(),
  buildQuickShowcase: vi.fn(),
  getShowcaseDraftReadiness: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  ...m,
  aiConfig: vi.fn(async () => ({ capabilities: { chat: false } })),
}));
vi.mock('../mermaid.js', () => ({ renderMermaid: vi.fn(async () => '<svg></svg>') }));

import { DocsView } from '../DocsView.js';
import { ApiError } from '../api.js';
import { useMindmapStore } from '../store.js';
import { TOUR_DEFAULT } from '../urlState.js';

const T = '2026-12-01T10:00:00Z';
const TEXT: Record<string, string> = {
  'README.md': '# Navy\n\nThe app.',
  'docs/architecture.md': '# Architecture\n\nThe parts.',
};

const showcase = (over: Partial<Showcase> = {}): Showcase => ({
  id: 's1',
  mapId: 'm1',
  status: 'published',
  audiences: [{ id: 'newcomer', label: 'a new teammate', suggestedPath: [0, 1] }],
  sourceCommit: null,
  openQuestions: [],
  quick: false,
  freshnessCheckedAt: null,
  freshnessMerge: null,
  publishedBy: null,
  publishedAt: T,
  createdAt: T,
  updatedAt: T,
  ...over,
});
const chapter = (position: number, over: Partial<ShowcaseChapterView> = {}): ShowcaseChapterView => ({
  id: `c${position}`,
  showcaseId: 's1',
  position,
  title: `Chapter ${position}`,
  readingMinutes: 2,
  body: `Text of ${position}.`,
  example: null,
  sources: [],
  status: 'published',
  sourceCommit: null,
  stale: null,
  diveTopics: [],
  createdAt: T,
  updatedAt: T,
  dives: [],
  ...over,
});

function setMap({ admin }: { admin: boolean }) {
  useMindmapStore.setState({
    currentMapId: 'm1',
    currentMap: { id: 'm1', name: 'Navy', createdBy: 'owner', rootNodeId: 'root', statusWorkflow: [] } as never,
    user: { id: 'u1' } as never,
    members: [{ userId: 'u1', name: 'Ann', email: 'a@x', permission: admin ? 'admin' : 'view' }],
    membersMapId: 'm1',
    membersError: null,
    loadMembers: vi.fn(async () => {}) as never,
    activeView: 'wiki',
    wikiPage: null,
    wikiTour: null,
    wikiChapter: null,
    wikiDive: null,
    wikiProposal: null,
    nodes: {},
    computed: new Map(),
    versions: [],
    showcasePending: 0,
  });
}

beforeEach(() => {
  localStorage.clear();
  Element.prototype.scrollTo ??= () => {};
  for (const f of Object.values(m)) f.mockReset();
  m.listRepoDocs.mockResolvedValue({
    repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'https://f/o/r', fileWebUrlBase: 'https://f/o/r/blob/main/' },
    treeSha: 't',
    docs: Object.keys(TEXT).map((path) => ({ path, sha: `sha-${path}`, size: 10 })),
    truncated: false,
  });
  m.readRepoDoc.mockImplementation(async (_m: string, path: string) => ({ path, sha: `sha-${path}`, size: 10, text: TEXT[path], utf8: true, webUrl: `https://f/o/r/blob/main/${path}` }));
  m.listDocDriftRuns.mockResolvedValue({ runs: [], running: false });
  m.getDocsFill.mockRejectedValue(new Error('not in this test'));
  m.listShowcaseSuggestions.mockResolvedValue({ suggestions: [] });
  m.fetchFleetJournal.mockRejectedValue(new Error('no journal'));
  m.buildQuickShowcase.mockRejectedValue(new Error('no AI here'));
  m.getShowcaseDraftReadiness.mockResolvedValue({ defaultAudience: 'a new teammate', openTicket: null, canDraft: true, reason: null, message: null });
  m.getShowcase.mockResolvedValue({
    showcase: showcase(),
    chapters: [chapter(0), chapter(1, { title: 'How it is built', sources: [{ path: 'docs/architecture.md' }, { path: 'src/app.ts' }] })],
  });
});
afterEach(() => cleanup());

const tours = () => screen.findByRole('navigation', { name: 'Tours' });

describe('Tours in the wiki', () => {
  it('lists the showcase as a tour above the pages; opening it shows the chapters; a chapter opens its docs/ page in the wiki', async () => {
    setMap({ admin: false });
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'Navy' });
    const list = await tours();
    // Above the pages.
    expect(list.compareDocumentPosition(screen.getByRole('navigation', { name: 'Wiki pages' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(within(list).getByRole('button', { name: 'Navy tour' }));
    expect(useMindmapStore.getState().wikiTour).toBe(TOUR_DEFAULT);

    const rail = within(await screen.findByRole('complementary', { name: 'Showcase chapters' }));
    // Title, then the reading time (from the words).
    expect(rail.getAllByRole('button').map((b) => b.textContent)).toEqual(['●1. Chapter 01 min', '●2. How it is built1 min']);
    expect(within(list).getByRole('button', { name: 'Navy tour' }).getAttribute('aria-current')).toBe('page');

    fireEvent.click(rail.getByRole('button', { name: /How it is built/ }));
    const more = await screen.findByLabelText('Read more in the wiki');
    expect(more.textContent).toBe('Read more in the wiki: Architecture');
    fireEvent.click(within(more).getByRole('link', { name: 'Architecture' }));
    await screen.findByRole('heading', { name: 'Architecture' });
    expect(useMindmapStore.getState().wikiTour).toBeNull();
    expect(screen.queryByRole('complementary', { name: 'Showcase chapters' })).toBeNull();
  });

  it('a showcase with several audiences lists a tour per audience', async () => {
    m.getShowcase.mockResolvedValue({
      showcase: showcase({
        audiences: [
          { id: 'newcomer', label: 'newcomer', suggestedPath: [0] },
          { id: 'contributor', label: 'Contributor', suggestedPath: [1] },
        ],
      }),
      chapters: [chapter(0), chapter(1)],
    });
    setMap({ admin: false });
    render(<DocsView />);
    const list = await tours();
    await waitFor(() => expect(within(list).getAllByRole('button').map((b) => b.textContent)).toEqual(['Newcomer tour', 'Contributor tour']));
    fireEvent.click(within(list).getByRole('button', { name: 'Contributor tour' }));
    expect(useMindmapStore.getState().wikiTour).toBe('contributor');
    const rail = within(await screen.findByRole('complementary', { name: 'Showcase chapters' }));
    expect((rail.getByRole('combobox') as HTMLSelectElement).value).toBe('contributor');
    // "I'm a" switches the tour along.
    fireEvent.change(rail.getByRole('combobox'), { target: { value: 'newcomer' } });
    expect(useMindmapStore.getState().wikiTour).toBe('newcomer');
  });

  it('a tour chapter has a link of its own: opening one writes ?chapter=; a link to it opens that chapter', async () => {
    setMap({ admin: false });
    useMindmapStore.setState({ wikiTour: TOUR_DEFAULT });
    render(<DocsView />);
    const rail = within(await screen.findByRole('complementary', { name: 'Showcase chapters' }));
    fireEvent.click(rail.getByRole('button', { name: /How it is built/ }));
    expect(useMindmapStore.getState().wikiChapter).toBe('c1');
    cleanup();
    setMap({ admin: false });
    useMindmapStore.setState({ wikiTour: TOUR_DEFAULT, wikiChapter: 'c1' });
    render(<DocsView />);
    expect(await screen.findByRole('heading', { name: 'How it is built' })).toBeTruthy();
  });

  it('a ?tour= link (and a retired ?view=showcase one) lands on the tour', async () => {
    setMap({ admin: false });
    useMindmapStore.setState({ wikiTour: TOUR_DEFAULT });
    render(<DocsView />);
    expect(await screen.findByRole('complementary', { name: 'Showcase chapters' })).toBeTruthy();
  });

  it('a draft tour is marked for the admins (the server holds it back from the rest)', async () => {
    m.getShowcase.mockResolvedValue({ showcase: showcase({ status: 'draft', publishedAt: null }), chapters: [chapter(0)] });
    setMap({ admin: true });
    render(<DocsView />);
    const list = await tours();
    await waitFor(() => expect(within(list).getByRole('button', { name: /Navy tour/ }).textContent).toBe('Navy tour (draft)'));
  });

  it('no showcase: an admin gets "Draft a tour", which opens the tour and builds the quick version; a reader no Tours at all', async () => {
    m.getShowcase.mockResolvedValue({ showcase: null, chapters: [] });
    setMap({ admin: false });
    const reader = render(<DocsView />);
    await screen.findByRole('heading', { name: 'Navy' });
    await waitFor(() => expect(m.getShowcase).toHaveBeenCalled());
    expect(screen.queryByRole('navigation', { name: 'Tours' })).toBeNull();
    reader.unmount();

    setMap({ admin: true });
    render(<DocsView />);
    fireEvent.click(await within(await tours()).findByRole('button', { name: 'Draft a tour' }));
    expect(useMindmapStore.getState().wikiTour).toBe(TOUR_DEFAULT);
    await waitFor(() => expect(m.buildQuickShowcase).toHaveBeenCalledWith('m1'));
  });

  it('no repo and no showcase: only the connect line and "Draft a tour"; no repo with a showcase: its tour', async () => {
    m.listRepoDocs.mockRejectedValue(new ApiError(404, 'This map has no repository connected', 'NO_REPO'));
    m.getShowcase.mockResolvedValue({ showcase: null, chapters: [] });
    setMap({ admin: true });
    const empty = render(<DocsView />);
    expect(await screen.findByText('No repository connected')).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Draft a tour' })).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'Wiki pages' })).toBeNull();
    empty.unmount();

    m.getShowcase.mockResolvedValue({ showcase: showcase(), chapters: [chapter(0)] });
    render(<DocsView />);
    fireEvent.click(await within(await tours()).findByRole('button', { name: 'Navy tour' }));
    expect(await screen.findByRole('complementary', { name: 'Showcase chapters' })).toBeTruthy();
  });
});

describe('First visit: the tour, not the README', () => {
  const access = (welcome: boolean, mapId = 'm1') => ({ mapId, permission: 'view', roleLabel: 'Teammate', invitedByName: 'Dan', welcome }) as never;

  it('an invited person who already dismissed the welcome lands on the home page', async () => {
    setMap({ admin: false });
    useMindmapStore.setState({ mapAccess: access(false) });
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'Navy' });
    await tours();
    expect(useMindmapStore.getState().wikiTour).toBeNull();
  });

  it('a link to a page wins over the tour', async () => {
    setMap({ admin: false });
    useMindmapStore.setState({ mapAccess: access(true), wikiPage: 'docs/architecture.md' });
    render(<DocsView />);
    await tours();
    await waitFor(() => expect(m.getShowcase).toHaveBeenCalled());
    expect(useMindmapStore.getState().wikiTour).toBeNull();
  });

  it('a first visit to a map with a published tour opens the tour', async () => {
    setMap({ admin: false });
    useMindmapStore.setState({ mapAccess: access(true) });
    render(<DocsView />);
    await waitFor(() => expect(useMindmapStore.getState().wikiTour).toBe(TOUR_DEFAULT));
    expect(await screen.findByRole('complementary', { name: 'Showcase chapters' })).toBeTruthy();
  });
});
