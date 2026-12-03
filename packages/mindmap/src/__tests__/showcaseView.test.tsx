// @vitest-environment jsdom
/**
 * The tour (the showcase, read in the Wiki since Wiki 3/5 — the Showcase
 * tab is gone, the Wiki is in every lens); the empty states for admins
 * and readers; a draft with Publish; the rail (audience, suggested path,
 * reading time, ✓ read); the chapter (body, example, "Read more in the
 * wiki" and "Where this lives" links, Back / Next); and the pure rules behind it (showcase.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Node, Showcase, ShowcaseChapterView, ShowcaseView as ShowcaseData } from '@mindblown/core';
import { computeTree } from '@mindblown/core';

const { getShowcase, setShowcaseStatus, listRepoDocs, fetchFleetJournal, markShowcaseSectionFresh, getShowcaseDraftReadiness, buildQuickShowcase, getDocsFill, startDocsFill } = vi.hoisted(() => ({
  buildQuickShowcase: vi.fn(),
  getDocsFill: vi.fn(),
  startDocsFill: vi.fn(),
  getShowcase: vi.fn(),
  getShowcaseDraftReadiness: vi.fn(),
  markShowcaseSectionFresh: vi.fn(),
  setShowcaseStatus: vi.fn(),
  listRepoDocs: vi.fn(),
  fetchFleetJournal: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  getShowcase,
  setShowcaseStatus,
  listRepoDocs,
  fetchFleetJournal,
  markShowcaseSectionFresh,
  getShowcaseDraftReadiness,
  buildQuickShowcase,
  getDocsFill,
  startDocsFill,
}));
vi.mock('../mermaid.js', () => ({ renderMermaid: vi.fn(async () => '<svg data-testid="diagram"></svg>') }));

import { ShowcaseView } from '../ShowcaseView.js';
import { ViewSwitcher } from '../ViewSwitcher.js';
import { ROLE_ORDER, reconcileView } from '../roles.js';
import { useMindmapStore } from '../store.js';
import { clearQueuedDoc, queuedDoc } from '../docs.js';
import {
  aboutLines,
  isSuggested,
  markChapterRead,
  pickAudience,
  readChapterIds,
  readerChapters,
  sourceLabel,
  isOpenTour,
  sourceTarget,
  splitChapterSources,
  tourAudienceId,
  tourEntries,
  wikiPageHref,
} from '../showcase.js';
import { TOUR_DEFAULT } from '../urlState.js';

const showcase = (over: Partial<Showcase> = {}): Showcase => ({
  id: 's1',
  mapId: 'm1',
  status: 'published',
  audiences: [
    { id: 'dev', label: 'Developer', suggestedPath: [1] },
    { id: 'pm', label: 'Product manager', suggestedPath: [0, 2] },
  ],
  sourceCommit: 'abcdef1234567890',
  openQuestions: [],
  quick: false,
  freshnessCheckedAt: null,
  freshnessMerge: null,
  publishedBy: 'u9',
  publishedAt: '2026-11-30T10:00:00Z',
  createdAt: '2026-11-29T10:00:00Z',
  updatedAt: '2026-11-30T10:00:00Z',
  ...over,
});

const chapter = (position: number, over: Partial<ShowcaseChapterView> = {}): ShowcaseChapterView => ({
  id: `c${position}`,
  showcaseId: 's1',
  position,
  title: `Chapter ${position}`,
  readingMinutes: 3,
  body: `Body of chapter ${position}.`,
  example: null,
  sources: [],
  status: 'published',
  sourceCommit: null,
  stale: null,
  diveTopics: [],
  createdAt: '2026-11-29T10:00:00Z',
  updatedAt: '2026-11-29T10:00:00Z',
  dives: [],
  ...over,
});

const REPO = {
  repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'https://forge/o/r', fileWebUrlBase: 'https://forge/o/r/blob/main/' },
  treeSha: 't',
  docs: [{ path: 'docs/sync.md', sha: 'a', size: 1 }],
  truncated: false,
};

function setMap({ admin }: { admin: boolean }) {
  useMindmapStore.setState({
    currentMapId: 'm1',
    currentMap: { id: 'm1', name: 'Shop', createdBy: 'owner', archivedAt: null, rootNodeId: 'root', statusWorkflow: [] } as never,
    nodes: {},
    computed: new Map(),
    versions: [],
    user: { id: 'u1', name: 'Ann' } as never,
    members: [
      { userId: 'u1', name: 'Ann', email: 'a@x', permission: admin ? 'admin' : 'view' },
      { userId: 'u9', name: 'Dana', email: 'd@x', permission: 'admin' },
    ],
    membersMapId: 'm1',
    membersError: null,
    loadMembers: vi.fn(async () => {}) as never,
    activeView: 'wiki',
  });
}

beforeEach(() => {
  localStorage.clear();
  clearQueuedDoc();
  getShowcase.mockReset();
  setShowcaseStatus.mockReset();
  buildQuickShowcase.mockReset().mockRejectedValue(new Error('not in this test'));
  listRepoDocs.mockReset().mockResolvedValue(REPO);
  fetchFleetJournal.mockReset().mockRejectedValue(new Error('no journal'));
  getDocsFill.mockReset().mockRejectedValue(new Error('not in this test'));
  startDocsFill.mockReset();
});
afterEach(() => cleanup());

describe('Showcase as a tour', () => {
  it('has no tab of its own: the Wiki, which carries the tour, is in every role lens, and a role change keeps it', () => {
    for (const role of ROLE_ORDER) {
      const r = render(<ViewSwitcher active="mindmap" role={role} isMapAdmin={false} onChange={() => {}} />);
      expect(r.queryByRole('button', { name: 'Showcase' }), role).toBeNull();
      expect(r.queryByRole('button', { name: 'Wiki' }), role).toBeTruthy();
      r.unmount();
    }
    expect(reconcileView('stakeholder', 'wiki')).toBe('wiki');
  });

  it('no showcase: an admin\'s open builds the quick version at once; it says so, with "Draft a tour from the code" beside it', async () => {
    const quick = { showcase: showcase({ status: 'draft', quick: true, publishedAt: null, publishedBy: null }), chapters: [chapter(0)] };
    getShowcase.mockResolvedValueOnce({ showcase: null, chapters: [] }).mockResolvedValue(quick);
    buildQuickShowcase.mockResolvedValue({ showcase: quick.showcase, chapters: 1, via: 'assembled', fallback: null });
    getShowcaseDraftReadiness.mockResolvedValue({ defaultAudience: 'a new teammate', openTicket: null, canDraft: true, reason: null, message: null });
    setMap({ admin: true });
    render(<ShowcaseView />);
    const note = await screen.findByRole('note', { name: 'Quick version' });
    expect(note.textContent).toContain('Quick version — written from the README, docs and map, not from the code');
    expect(note.textContent).toContain('The fleet’s full draft replaces it when it is imported.');
    expect(await within(note).findByRole('button', { name: 'Draft a tour from the code' })).toBeTruthy();
    expect(buildQuickShowcase).toHaveBeenCalledTimes(1);
    expect(buildQuickShowcase).toHaveBeenCalledWith('m1');
  });

  it('a reader never builds the quick version; an edited quick version tells the owner the import replaces the edits', async () => {
    getShowcase.mockResolvedValue({ showcase: null, chapters: [] });
    setMap({ admin: false });
    const reader = render(<ShowcaseView />);
    await reader.findByText('No tour yet');
    expect(buildQuickShowcase).not.toHaveBeenCalled();
    reader.unmount();

    const edited = { ...chapter(0), createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T12:00:00.000Z' };
    getShowcase.mockResolvedValue({ showcase: showcase({ status: 'draft', quick: true, publishedAt: null, publishedBy: null }), chapters: [edited] });
    getShowcaseDraftReadiness.mockResolvedValue({ defaultAudience: 'a new teammate', openTicket: null, canDraft: true, reason: null, message: null });
    setMap({ admin: true });
    render(<ShowcaseView />);
    const note = await screen.findByRole('note', { name: 'Quick version' });
    expect(note.textContent).toContain('your edits to 1 chapter included');
    expect(buildQuickShowcase).not.toHaveBeenCalled();
  });

  it('no showcase and the quick version fails: an admin gets the reason and a working "Draft a tour" (asks who it is for), a reader "No tour yet"', async () => {
    getShowcase.mockResolvedValue({ showcase: null, chapters: [] });
    getShowcaseDraftReadiness.mockResolvedValue({ defaultAudience: 'a new teammate', openTicket: null, canDraft: true, reason: null, message: null });
    setMap({ admin: true });
    const admin = render(<ShowcaseView />);
    const draft = await admin.findByRole('button', { name: 'Draft a tour' });
    expect(admin.getByRole('alert').textContent).toContain('not in this test');
    expect((draft as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(draft);
    expect(((await admin.findByLabelText('Who is it for?')) as HTMLInputElement).value).toBe('a new teammate');
    expect(admin.getByRole('button', { name: 'Create the ticket' })).toBeTruthy();
    admin.unmount();

    setMap({ admin: false });
    render(<ShowcaseView />);
    await screen.findByText('No tour yet');
    expect(screen.queryByRole('button', { name: 'Draft a tour' })).toBeNull();
  });

  it('a draft shows admins a Publish button that publishes and reloads', async () => {
    getShowcase.mockResolvedValue({ showcase: showcase({ status: 'draft', publishedAt: null, publishedBy: null }), chapters: [chapter(0)] });
    setShowcaseStatus.mockResolvedValue({ showcase: showcase() });
    setMap({ admin: true });
    render(<ShowcaseView />);
    await screen.findByText(/only the map's admins see it/);
    getShowcase.mockResolvedValue({ showcase: showcase(), chapters: [chapter(0)] });
    fireEvent.click(screen.getByRole('button', { name: 'Publish' }));
    await waitFor(() => expect(screen.queryByText(/only the map's admins see it/)).toBeNull());
    expect(setShowcaseStatus).toHaveBeenCalledWith('m1', 'published');
  });

  it('rail: audience switch marks its suggested chapters, reading time, ✓ after Next; About names commit and publisher', async () => {
    const data: ShowcaseData = { showcase: showcase(), chapters: [chapter(2), chapter(0), chapter(1, { readingMinutes: 1, body: 'word '.repeat(1400) })] };
    getShowcase.mockResolvedValue(data);
    setMap({ admin: false });
    render(<ShowcaseView />);
    const rail = within(await screen.findByRole('complementary', { name: 'Showcase chapters' }));
    const items = () => rail.getAllByRole('button');
    // Reading order, reading time — from the words (1,400 = 7 min), not the stored minutes.
    expect(items().map((b) => b.textContent)).toEqual(['1. Chapter 01 min', '●2. Chapter 17 min', '3. Chapter 21 min']);
    // The first audience (Developer) opens on its suggested chapter.
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Chapter 1');

    fireEvent.change(rail.getByRole('combobox'), { target: { value: 'pm' } });
    expect(items().map((b) => b.textContent?.startsWith('●'))).toEqual([true, false, true]);
    expect(localStorage.getItem('mindblown.showcase.audience:m1')).toBe('pm');

    fireEvent.click(items()[0]);
    fireEvent.click(screen.getByRole('button', { name: /Next: Chapter 1/ }));
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Chapter 1');
    expect(items()[0].textContent).toContain('✓');
    expect(readChapterIds('m1').has('c0')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '← Back' }));
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Chapter 0');

    expect(rail.getByText(/Written from commit abcdef1/)).toBeTruthy();
    expect(rail.getByText(/Published by Dana/)).toBeTruthy();
  });

  it('chapter: body with a Mermaid diagram, the example box, "Read more in the wiki" for docs/ pages and "Where this lives" for the rest', async () => {
    getShowcase.mockResolvedValue({
      showcase: showcase({ audiences: [] }),
      chapters: [
        chapter(0, {
          body: 'Intro.\n\n```mermaid\ngraph TD\n  A --> B\n```',
          example: '```ts\nsync()\n```',
          sources: [{ path: 'docs/sync.md', section: 'How it works' }, { path: 'src/sync.ts', test: 'syncs' }],
        }),
      ],
    });
    setMap({ admin: false });
    render(<ShowcaseView />);
    await screen.findByText('Intro.');
    await screen.findByTestId('diagram');
    const example = screen.getByRole('region', { name: 'Example from the code' });
    expect(example.textContent).toContain('sync()');

    const file = await screen.findByRole('link', { name: 'src/sync.ts (test: syncs)' });
    expect(file.getAttribute('href')).toBe('https://forge/o/r/blob/main/src/sync.ts');
    expect(screen.queryByRole('link', { name: 'docs/sync.md § How it works' })).toBeNull();
    const more = screen.getByLabelText('Read more in the wiki');
    const page = within(more).getByRole('link', { name: 'sync.md' });
    expect(page.getAttribute('href')).toBe(wikiPageHref('m1', 'docs/sync.md'));
    useMindmapStore.setState({ wikiTour: 'showcase' });
    fireEvent.click(page);
    expect(queuedDoc('m1')).toEqual({ path: 'docs/sync.md', hash: 'how-it-works' });
    expect(useMindmapStore.getState().activeView).toBe('wiki');
    expect(useMindmapStore.getState().wikiTour).toBeNull();
  });

  it('inside the wiki: a docs/ source reads "Read more in the wiki: <page title>" and opens through the wiki', async () => {
    getShowcase.mockResolvedValue({
      showcase: showcase({ audiences: [] }),
      chapters: [chapter(0, { body: 'Intro.', sources: [{ path: 'docs/sync.md' }, { path: 'README.md' }] })],
    });
    listRepoDocs.mockResolvedValue({ ...REPO, docs: [...REPO.docs, { path: 'README.md', sha: 'r', size: 1 }] });
    const onOpenDoc = vi.fn();
    setMap({ admin: false });
    render(<ShowcaseView tour="showcase" onOpenDoc={onOpenDoc} pageTitle={(p) => (p === 'docs/sync.md' ? 'Sync' : null)} />);
    await screen.findByText('Intro.');
    const more = await screen.findByLabelText('Read more in the wiki');
    expect(more.textContent).toBe('Read more in the wiki: Sync');
    fireEvent.click(within(more).getByRole('link', { name: 'Sync' }));
    expect(onOpenDoc).toHaveBeenCalledWith('docs/sync.md', null);
    // A doc outside docs/ is no wiki page of its own: it stays under "Where this lives".
    fireEvent.click(screen.getByRole('link', { name: 'README.md' }));
    expect(onOpenDoc).toHaveBeenLastCalledWith('README.md', null);
  });

  it('a tour named by an audience reads for it; switching "I\'m a" follows the tour', async () => {
    getShowcase.mockResolvedValue({ showcase: showcase(), chapters: [chapter(0), chapter(1), chapter(2)] });
    const onAudienceChange = vi.fn();
    setMap({ admin: false });
    render(<ShowcaseView tour="pm" onAudienceChange={onAudienceChange} />);
    const rail = within(await screen.findByRole('complementary', { name: 'Showcase chapters' }));
    expect((rail.getByRole('combobox') as HTMLSelectElement).value).toBe('pm');
    fireEvent.change(rail.getByRole('combobox'), { target: { value: 'dev' } });
    expect(onAudienceChange).toHaveBeenCalledWith('dev');
  });

  it('freshness: the rail box says what waits and when it was checked; a flagged chapter carries a marker and a note', async () => {
    const stale = { state: 'checking' as const, flaggedAt: '2026-12-02T10:00:00Z', prNumber: 42, mergeCommit: 'abc', files: ['src/a.ts'], suggestionId: null, note: null };
    getShowcase.mockResolvedValue({
      showcase: showcase({ audiences: [], freshnessCheckedAt: '2026-12-02T10:00:00Z' }),
      chapters: [chapter(0, { stale }), chapter(1, { stale: { ...stale, state: 'rewrite' } }), chapter(2)],
    });
    setMap({ admin: false });
    render(<ShowcaseView />);
    const rail = within(await screen.findByRole('complementary', { name: 'Showcase chapters' }));
    expect(rail.getByText('1 section being re-checked')).toBeTruthy();
    expect(rail.getByText('1 rewrite waiting')).toBeTruthy();
    expect(rail.getByText(/^Last checked /)).toBeTruthy();
    expect(rail.getAllByLabelText('May be out of date')).toHaveLength(2);
    expect(screen.getByRole('note').textContent).toContain('May be out of date — PR #42 changed the code it describes; it is being re-checked.');
    // A reader cannot clear it.
    expect(screen.queryByRole('button', { name: /mark up to date/ })).toBeNull();
    fireEvent.click(rail.getByRole('button', { name: /Chapter 2/ }));
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('freshness: nothing flagged reads "Up to date"; an admin marks a flagged chapter up to date', async () => {
    const stale = { state: 'owner' as const, flaggedAt: 'x', prNumber: 5, mergeCommit: 'abc', files: ['src/a.ts'], suggestionId: null, note: 'No AI' };
    getShowcase.mockResolvedValue({ showcase: showcase({ audiences: [] }), chapters: [chapter(0, { stale })] });
    markShowcaseSectionFresh.mockResolvedValue(undefined);
    setMap({ admin: true });
    render(<ShowcaseView />);
    await screen.findByText('1 section for the owner to check');
    getShowcase.mockResolvedValue({ showcase: showcase({ audiences: [] }), chapters: [chapter(0)] });
    fireEvent.click(await screen.findByRole('button', { name: 'Still true — mark up to date' }));
    await screen.findByText('Up to date');
    expect(markShowcaseSectionFresh).toHaveBeenCalledWith('m1', 'chapter', 'c0');
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('without a readable repo the sources are plain text', async () => {
    listRepoDocs.mockRejectedValue(new Error('NO_REPO'));
    getShowcase.mockResolvedValue({ showcase: showcase(), chapters: [chapter(0, { sources: [{ path: 'src/a.ts' }] })] });
    setMap({ admin: false });
    render(<ShowcaseView />);
    await screen.findByText('src/a.ts');
    expect(screen.queryByRole('link', { name: 'src/a.ts' })).toBeNull();
  });
});

describe('Showcase live blocks', () => {
  const leaf = (id: string, text: string, extra: Partial<Node> = {}) =>
    ({ id, mapId: 'm1', parentId: 'area', childrenIds: [], text, status: null, percentComplete: 0, effortEstimate: 1, dependencies: [], claimedBySession: null, claimedAt: null, ...extra }) as unknown as Node;
  const nodes = [
    leaf('root', 'Shop', { parentId: null, childrenIds: ['area'] }),
    leaf('area', 'Checkout', { parentId: 'root', childrenIds: ['a', 'b'] }),
    leaf('a', 'Card payments', { percentComplete: 100 }),
    leaf('b', 'Invoices', { claimedBySession: 'njoerd:worker-3:default', claimedAt: '2026-12-01T10:00:00Z' }),
  ];

  it('a status strip above the chapter; markers become blocks; an unknown marker shows nothing', async () => {
    getShowcase.mockResolvedValue({
      showcase: showcase({ audiences: [] }),
      chapters: [chapter(0, { body: 'Where we are.\n\n:::live status\n\n:::live open-by-area\n\n:::live weather\n\n:::live in-progress\n\n:::live recently-shipped\n\nThe end.' })],
    });
    setMap({ admin: false });
    useMindmapStore.setState({ nodes: Object.fromEntries(nodes.map((n) => [n.id, n])), computed: computeTree(nodes) });
    render(<ShowcaseView />);
    await screen.findByText('Where we are.');
    // Once, at the top of the tour — a `:::live status` marker doesn't draw it again.
    expect(screen.getAllByRole('region', { name: 'Live from the map' })).toHaveLength(1);
    const strip = screen.getByRole('region', { name: 'Live from the map' });
    expect(strip.textContent).toContain('50% done');
    expect(strip.textContent).toContain('1 open');
    expect(strip.textContent).toContain('— delivered in 7 days'); // journal not readable
    const areas = screen.getByRole('region', { name: 'Open work: the top areas by priority' });
    expect(areas.textContent).toContain('Checkout');
    expect(areas.textContent).toContain('1 open');
    expect(screen.getByRole('region', { name: 'In progress right now' }).textContent).toContain('Invoicesnjoerd · worker-3');
    expect(screen.getByRole('region', { name: 'Recently shipped' }).textContent).toContain('Not available right now.');
    expect(screen.getByText('The end.')).toBeTruthy();
    expect(document.body.textContent).not.toContain(':::');
    expect(document.body.textContent).not.toContain('weather');
  });
});

describe('showcase rules', () => {
  it('tours: one named after the map, or one per audience; none without a showcase', () => {
    expect(tourEntries(null, 'Navy')).toEqual([]);
    expect(tourEntries(showcase({ audiences: [] }), 'Navy')).toEqual([{ id: TOUR_DEFAULT, title: 'Navy tour', audienceId: null }]);
    expect(tourEntries(showcase({ audiences: [{ id: 'dev', label: 'Developer', suggestedPath: [] }] }), 'Navy').map((t) => t.title)).toEqual(['Navy tour']);
    const two = tourEntries(showcase(), 'Navy');
    expect(two.map((t) => [t.id, t.title])).toEqual([
      ['dev', 'Developer tour'],
      ['pm', 'Product manager tour'],
    ]);
    // The open tour: the one named, else the reader's audience.
    expect(isOpenTour(two[1], 'pm', two, 'dev')).toBe(true);
    expect(isOpenTour(two[0], TOUR_DEFAULT, two, 'dev')).toBe(true);
    expect(isOpenTour(two[0], null, two, 'dev')).toBe(false);
    expect(tourAudienceId(showcase().audiences, 'pm', 'dev')).toBe('pm');
    expect(tourAudienceId(showcase().audiences, TOUR_DEFAULT, 'dev')).toBe('dev');
  });

  it('a chapter\'s docs/ pages go to "Read more in the wiki" once each, by title; the rest stays where it lives', () => {
    const repo = { docPaths: new Set(['docs/a.md', 'README.md']), fileWebUrlBase: 'https://f/' };
    const split = splitChapterSources(
      [{ path: 'docs/a.md', section: 'Parts' }, { path: './docs/a.md' }, { path: 'README.md' }, { path: 'src/x.ts' }, { path: 'docs/gone.md' }],
      repo,
      (p) => (p === 'docs/a.md' ? 'Architecture' : null),
    );
    expect(split.wiki).toEqual([{ path: 'docs/a.md', hash: 'parts', title: 'Architecture' }]);
    expect(split.rest.map((s) => s.path)).toEqual(['README.md', 'src/x.ts', 'docs/gone.md']);
    // No repo: no wiki to send the reader to.
    expect(splitChapterSources([{ path: 'docs/a.md' }], null, () => 'A').wiki).toEqual([]);
  });

  it('readers get published chapters in reading order; admins the drafts too', () => {
    const cs = [chapter(1), chapter(0, { status: 'draft' }), chapter(2)];
    expect(readerChapters(cs, false).map((c) => c.id)).toEqual(['c1', 'c2']);
    expect(readerChapters(cs, true).map((c) => c.id)).toEqual(['c0', 'c1', 'c2']);
  });

  it('the stored audience while offered, else the first, else none; suggested = on its path', () => {
    const auds = showcase().audiences;
    expect(pickAudience(auds, 'pm')?.id).toBe('pm');
    expect(pickAudience(auds, 'gone')?.id).toBe('dev');
    expect(pickAudience([], 'pm')).toBeNull();
    expect(isSuggested(auds[1], { position: 2 })).toBe(true);
    expect(isSuggested(auds[1], { position: 1 })).toBe(false);
    expect(isSuggested(null, { position: 0 })).toBe(false);
  });

  it('a source: a doc → Docs tab (section as anchor), another file → forge, no repo → text', () => {
    const repo = { docPaths: new Set(['docs/a.md']), fileWebUrlBase: 'https://f/o/r/src/branch/main/' };
    expect(sourceTarget({ path: './docs/a.md', section: 'Set up' }, repo)).toEqual({ kind: 'doc', path: 'docs/a.md', hash: 'set-up' });
    expect(sourceTarget({ path: 'src/a b.ts' }, repo)).toEqual({ kind: 'forge', url: 'https://f/o/r/src/branch/main/src/a%20b.ts' });
    // A doc's app link is the wiki page (Wiki 2/5), the map kept.
    expect(wikiPageHref('m1', 'docs/a.md')).toBe('?map=m1&view=wiki&page=docs%2Fa.md');
    expect(sourceTarget({ path: 'docs/a.md' }, null)).toEqual({ kind: 'text' });
    expect(sourceLabel({ path: 'x.ts', test: 't' })).toBe('x.ts (test: t)');
  });

  it('About: the commit, and who published — or that it is a draft', () => {
    const names = (id: string) => (id === 'u9' ? 'Dana' : null);
    const [written, published] = aboutLines(showcase(), names);
    expect(written).toMatch(/^Written from commit abcdef1, /);
    expect(published).toMatch(/^Published by Dana on /);
    expect(aboutLines(showcase({ sourceCommit: null, status: 'draft', publishedAt: null }), names)[1]).toBe('Draft: not published yet.');
  });

  it('read marks are per map and survive bad storage', () => {
    markChapterRead('m1', 'c1');
    expect([...readChapterIds('m1')]).toEqual(['c1']);
    expect(readChapterIds('m2').size).toBe(0);
    localStorage.setItem('mindblown.showcase.read:m3', '{not json');
    expect(readChapterIds('m3').size).toBe(0);
  });
});
