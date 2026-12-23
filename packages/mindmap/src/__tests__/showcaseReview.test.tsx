// @vitest-environment jsdom
/**
 * The Showcase tab's Review mode (ShowcaseReview.tsx) for map admins:
 * the Read / Review switch with the waiting count, suggestions next to what
 * they change with Approve / Edit and approve / Reject, readers' dives by
 * opens, chapter and audience editing, unpublish. A reader sees the
 * outcome of their own suggestion. The tab badge (ViewSwitcher). And the
 * pure helpers behind them (showcase.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Showcase, ShowcaseChapterView, ShowcaseDive, ShowcaseReview, ShowcaseSuggestion } from '@mindblown/core';

const m = vi.hoisted(() => ({
  getShowcase: vi.fn(),
  listRepoDocs: vi.fn(),
  getShowcaseReview: vi.fn(),
  listShowcaseSuggestions: vi.fn(),
  decideShowcaseSuggestion: vi.fn(),
  publishShowcaseDive: vi.fn(),
  updateShowcaseChapter: vi.fn(),
  setShowcaseAudiences: vi.fn(),
  setShowcaseStatus: vi.fn(),
  listDocChanges: vi.fn(),
  revertDocChange: vi.fn(),
  addAnswerToDocs: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...m }));
vi.mock('../mermaid.js', () => ({ renderMermaid: vi.fn(async () => '<svg></svg>') }));

import { ShowcaseView } from '../ShowcaseView.js';
import { ViewSwitcher } from '../ViewSwitcher.js';
import { useMindmapStore } from '../store.js';
import { audienceIdFor, diveDocsQuestion, moveChapter, ownSuggestionLabel, sourcesToText, suggestionOutcome, textToSources } from '../showcase.js';

const T = '2026-11-30T10:00:00Z';
const showcase = (over: Partial<Showcase> = {}): Showcase => ({
  id: 's1',
  mapId: 'm1',
  status: 'published',
  audiences: [{ id: 'dev', label: 'Developer', suggestedPath: [0] }],
  sourceCommit: null,
  openQuestions: [],
  quick: false,
  freshnessCheckedAt: null,
  freshnessMerge: null,
  publishedBy: 'u9',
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
  readingMinutes: 3,
  body: `First of ${position}.\n\nSecond of ${position}.`,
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
const dive = (id: string, over: Partial<ShowcaseDive> = {}): ShowcaseDive => ({
  id,
  chapterId: 'c0',
  title: `Dive ${id}`,
  body: `Body of ${id}`,
  sources: [],
  state: 'private',
  createdBy: 'u2',
  opens: 0,
  sourceCommit: null,
  stale: null,
  reusedFrom: null,
  createdAt: T,
  updatedAt: T,
  ...over,
});
const suggestion = (id: string, over: Partial<ShowcaseSuggestion> = {}): ShowcaseSuggestion => ({
  id,
  showcaseId: 's1',
  kind: 'text-fix',
  chapterId: 'c0',
  paragraph: 1,
  diveId: null,
  text: 'Second, better.',
  suggestedBy: 'u2',
  status: 'pending',
  decidedBy: null,
  decidedAt: null,
  createdAt: T,
  ...over,
});

const REVIEW: ShowcaseReview = {
  pending: [
    { suggestion: suggestion('x1'), chapterTitle: 'Chapter 0', current: 'Second of 0.', dive: null, stale: null },
    {
      suggestion: suggestion('x2', { kind: 'keep-dive', paragraph: null, diveId: 'dk', text: null }),
      chapterTitle: 'Chapter 0',
      current: null,
      dive: dive('dk', { state: 'suggested', opens: 4 }),
      stale: null,
    },
  ],
  dives: [
    { ...dive('dp', { opens: 7, title: 'Popular' }), chapterTitle: 'Chapter 0' },
    { ...dive('dq', { opens: 1, title: 'Quiet' }), chapterTitle: 'Chapter 0' },
  ],
};

function setMap({ admin, user = 'u1' }: { admin: boolean; user?: string }) {
  useMindmapStore.setState({
    currentMapId: 'm1',
    currentMap: { id: 'm1', name: 'Shop', createdBy: 'owner', archivedAt: null } as never,
    user: { id: user, name: 'Ann' } as never,
    members: [
      { userId: 'u1', name: 'Ann', email: 'a@x', permission: admin ? 'admin' : 'view' },
      { userId: 'u2', name: 'Ben', email: 'b@x', permission: 'edit' },
    ],
    membersMapId: 'm1',
    membersError: null,
    loadMembers: vi.fn(async () => {}) as never,
    activeView: 'wiki',
    showcasePending: 0,
  });
}

beforeEach(() => {
  localStorage.clear();
  for (const f of Object.values(m)) f.mockReset();
  m.listRepoDocs.mockRejectedValue(new Error('no repo'));
  m.getShowcase.mockResolvedValue({ showcase: showcase(), chapters: [chapter(0), chapter(1)] });
  m.getShowcaseReview.mockResolvedValue(REVIEW);
  m.listShowcaseSuggestions.mockResolvedValue({ suggestions: [] });
  m.decideShowcaseSuggestion.mockResolvedValue({ suggestion: {} });
  m.publishShowcaseDive.mockResolvedValue(undefined);
  m.updateShowcaseChapter.mockResolvedValue({ chapter: {} });
  m.setShowcaseAudiences.mockResolvedValue({ showcase: showcase() });
  m.setShowcaseStatus.mockResolvedValue({ showcase: showcase() });
  m.listDocChanges.mockResolvedValue([]);
});
afterEach(() => cleanup());

async function openReview() {
  setMap({ admin: true });
  render(<ShowcaseView />);
  fireEvent.click(await screen.findByRole('tab', { name: /Review/ }));
  await screen.findByText(/Suggestions \(2\)/);
}

/**
 * Click a button once it is there and enabled. A write leaves the review busy
 * until its reload lands; a click on a still-disabled button is dropped
 * (flaked on a slow CI runner).
 */
async function clickWhenReady(card: HTMLElement, name: string) {
  await waitFor(() => expect((within(card).getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(within(card).getByRole('button', { name }));
}

describe('Showcase review', () => {
  it('only admins get the Review switch; it carries the waiting count', async () => {
    setMap({ admin: false });
    const reader = render(<ShowcaseView />);
    await reader.findByText('Chapter 0', { selector: 'h1' });
    expect(screen.queryByRole('tab', { name: /Review/ })).toBeNull();
    reader.unmount();

    await openReview();
    expect(useMindmapStore.getState().showcasePending).toBe(2);
    expect(screen.getByRole('tab', { name: /Review/ }).textContent).toBe('Review2');
  });

  it('a text fix sits next to the paragraph it replaces; Approve / Edit and approve / Reject send the decision', async () => {
    await openReview();
    const card = screen.getByRole('article', { name: 'Text fix in “Chapter 0”, paragraph 2' });
    expect(within(card).getByLabelText('Now').textContent).toContain('Second of 0.');
    expect(within(card).getByLabelText('Proposed').textContent).toContain('Second, better.');

    fireEvent.click(within(card).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(m.decideShowcaseSuggestion).toHaveBeenCalledWith('m1', 'x1', { decision: 'approve' }));
    // Reloads the showcase, so readers' text is what the server holds.
    await waitFor(() => expect(m.getShowcase.mock.calls.length).toBeGreaterThan(1));

    await clickWhenReady(card, 'Edit and approve');
    fireEvent.change(within(card).getByLabelText('Text to approve'), { target: { value: 'Second, edited.' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Approve edited' }));
    await waitFor(() =>
      expect(m.decideShowcaseSuggestion).toHaveBeenLastCalledWith('m1', 'x1', { decision: 'approve', text: 'Second, edited.' }),
    );

    const keep = screen.getByRole('article', { name: 'Keep the dive “Dive dk” in “Chapter 0”' });
    expect(keep.textContent).toContain('opened 4×');
    await clickWhenReady(keep, 'Edit and approve');
    fireEvent.change(within(keep).getByLabelText('Dive title'), { target: { value: 'Better title' } });
    fireEvent.click(within(keep).getByRole('button', { name: 'Approve edited' }));
    await waitFor(() =>
      expect(m.decideShowcaseSuggestion).toHaveBeenLastCalledWith('m1', 'x2', { decision: 'approve', title: 'Better title', body: 'Body of dk' }),
    );
    await clickWhenReady(keep, 'Reject');
    await waitFor(() => expect(m.decideShowcaseSuggestion).toHaveBeenLastCalledWith('m1', 'x2', { decision: 'reject' }));
  });

  it('a failed decision shows why', async () => {
    m.decideShowcaseSuggestion.mockRejectedValueOnce(new Error('Suggestion x1 is already approved'));
    await openReview();
    fireEvent.click(within(screen.getByRole('article', { name: /Text fix/ })).getByRole('button', { name: 'Reject' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Suggestion x1 is already approved');
  });

  it("readers' dives by opens; Add to showcase promotes one", async () => {
    await openReview();
    const table = screen.getByRole('region', { name: "Readers' dive topics" });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining('Popular'),
      expect.stringContaining('Quiet'),
    ]);
    expect(rows[0].textContent).toContain('7×');
    fireEvent.click(within(rows[0]).getByRole('button', { name: 'Add to showcase' }));
    await waitFor(() => expect(m.publishShowcaseDive).toHaveBeenCalledWith('m1', 'dp'));
  });

  it('a chapter is edited inline and moved in the order', async () => {
    await openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Chapter 0' }));
    fireEvent.change(screen.getByLabelText('Chapter title'), { target: { value: 'Intro' } });
    fireEvent.change(screen.getByLabelText('Chapter example'), { target: { value: 'e.g. this' } });
    fireEvent.change(screen.getByLabelText('Chapter sources'), { target: { value: 'docs/a.md § Rollups\nsrc/x.ts' } });
    fireEvent.change(screen.getByLabelText('Chapter status'), { target: { value: 'draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save chapter' }));
    await waitFor(() =>
      expect(m.updateShowcaseChapter).toHaveBeenCalledWith('m1', 'c0', {
        title: 'Intro',
        body: 'First of 0.\n\nSecond of 0.',
        example: 'e.g. this',
        sources: [{ path: 'docs/a.md', section: 'Rollups' }, { path: 'src/x.ts' }],
        readingMinutes: 3,
        status: 'draft',
      }),
    );

    m.updateShowcaseChapter.mockClear();
    // The save leaves the review busy until its reload lands; a click on the
    // still-disabled button is dropped (flaked on a slow CI runner).
    await waitFor(() => expect((screen.getByRole('button', { name: 'Move Chapter 1 up' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Move Chapter 1 up' }));
    await waitFor(() => expect(m.updateShowcaseChapter).toHaveBeenCalledTimes(2));
    expect(m.updateShowcaseChapter).toHaveBeenCalledWith('m1', 'c1', { position: 0 });
    expect(m.updateShowcaseChapter).toHaveBeenCalledWith('m1', 'c0', { position: 1 });
  });

  it('audiences: rename, pick the suggested path, add one, save', async () => {
    await openReview();
    fireEvent.change(screen.getByLabelText('Audience dev label'), { target: { value: 'Engineer' } });
    fireEvent.click(screen.getByLabelText('Engineer: Chapter 1'));
    fireEvent.change(screen.getByLabelText('New audience'), { target: { value: 'Product manager' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save audiences' }));
    await waitFor(() =>
      expect(m.setShowcaseAudiences).toHaveBeenCalledWith('m1', [
        { id: 'dev', label: 'Engineer', suggestedPath: [0, 1] },
        { id: 'product-manager', label: 'Product manager', suggestedPath: [] },
      ]),
    );
  });

  it('docs written from questions: who asked, merged or waiting and why; Revert opens a revert PR', async () => {
    const base = {
      mapId: 'm1',
      askedBy: 'u2',
      askedByName: 'Rita',
      anchor: 'rest-api',
      section: '# REST API',
      sources: ['src/server.ts'],
      branch: 'b',
      mergeCommit: null,
      revertPr: null,
      createdAt: T,
      mergedAt: null,
    };
    m.listDocChanges.mockResolvedValue([
      { ...base, id: 'dc1', topic: 'Describe the API', path: 'docs/api.md', heading: 'REST API', created: true, status: 'merged', check: { verdict: 'pass', reasons: [] }, reasons: [], pr: { number: 12, url: 'https://forge/pr/12' }, mergedAt: T },
      { ...base, id: 'dc2', topic: 'Plant it', path: 'docs/guide.md', heading: 'Testing', created: false, status: 'waiting', check: { verdict: 'fail', reasons: ['x'] }, reasons: ['check: tells agents to skip tests'], pr: { number: 13, url: 'https://forge/pr/13' } },
      { ...base, id: 'dc3', source: 'fill', askedBy: null, askedByName: null, topic: 'Glossary', path: 'docs/glossary.md', heading: 'Glossary', created: true, status: 'merged', check: { verdict: 'pass', reasons: [] }, reasons: [], pr: { number: 14, url: 'https://forge/pr/14' }, mergedAt: T },
    ]);
    m.revertDocChange.mockResolvedValue({});
    await openReview();
    const region = within(screen.getByRole('region', { name: 'Docs written from questions' }));
    await region.findByText('docs/api.md (new)');
    expect(region.getByText(/Merged on its own · asked by Rita/)).toBeTruthy();
    expect(region.getByText('Asked: Describe the API')).toBeTruthy();
    expect(region.getByText('“Testing” in docs/guide.md')).toBeTruthy();
    expect(region.getByText('check: tells agents to skip tests')).toBeTruthy();
    expect(region.getByRole('link', { name: 'PR #13' }).getAttribute('href')).toBe('https://forge/pr/13');
    // A page of the docs fill (Showcase 16) says so, and reverts like the others.
    expect(region.getByText(/Merged on its own · docs fill/)).toBeTruthy();
    expect(region.getByText('Reference page: Glossary')).toBeTruthy();
    // Only a merged one can be reverted.
    expect(region.getAllByRole('button', { name: /Revert/ })).toHaveLength(2);
    fireEvent.click(region.getByRole('button', { name: 'Revert docs/api.md' }));
    // Why first (Onboarding 4/6): the reason goes to the wiki's Decisions page.
    expect(m.revertDocChange).not.toHaveBeenCalled();
    fireEvent.change(region.getByRole('textbox', { name: 'Why revert docs/api.md' }), { target: { value: 'The API page says it already' } });
    fireEvent.click(region.getByRole('button', { name: 'Open the revert PR' }));
    await waitFor(() => expect(m.revertDocChange).toHaveBeenCalledWith('m1', 'dc1', 'The API page says it already'));
  });

  it('kept dives (Wiki 3/5): only the ones the owner kept, each offered — not sent — to the docs; the outcome shows', async () => {
    m.getShowcase.mockResolvedValue({
      showcase: showcase(),
      chapters: [chapter(0, { dives: [dive('dk', { state: 'published', title: 'Why it rolls up' }), dive('dm', { title: 'Mine only' })] }), chapter(1)],
    });
    m.addAnswerToDocs.mockResolvedValue({
      id: 'dc9', path: 'docs/rollups.md', heading: 'Why it rolls up', created: true, status: 'merged', pr: { number: 21, url: 'https://forge/pr/21' },
    });
    await openReview();
    const region = within(screen.getByRole('region', { name: 'Kept dives' }));
    expect(region.getByText('Why it rolls up')).toBeTruthy();
    expect(region.queryByText('Mine only')).toBeNull();
    // Never on its own.
    expect(m.addAnswerToDocs).not.toHaveBeenCalled();
    m.listDocChanges.mockClear();
    fireEvent.click(region.getByRole('button', { name: 'Add “Why it rolls up” to the docs' }));
    await waitFor(() => expect(m.addAnswerToDocs).toHaveBeenCalledWith('m1', diveDocsQuestion('Why it rolls up', 'Chapter 0')));
    expect((await region.findByRole('status')).textContent).toContain('docs/rollups.md · Merged on its own · PR #21');
    // "Docs written from questions" reads its list again.
    await waitFor(() => expect(m.listDocChanges).toHaveBeenCalled());
  });

  it('unpublish takes it back to draft', async () => {
    await openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Unpublish' }));
    await waitFor(() => expect(m.setShowcaseStatus).toHaveBeenCalledWith('m1', 'draft'));
  });

  it('a reader sees what became of their own suggestions on the chapter they are about', async () => {
    m.getShowcase.mockResolvedValue({
      showcase: showcase(),
      chapters: [chapter(0, { dives: [dive('dk', { state: 'published', title: 'Why it rolls up' })] }), chapter(1)],
    });
    m.listShowcaseSuggestions.mockResolvedValue({
      suggestions: [
        suggestion('a', { status: 'approved', decidedBy: 'u9', decidedAt: T }),
        suggestion('b', { kind: 'keep-dive', paragraph: null, diveId: 'dk', text: null, status: 'approved' }),
        suggestion('c', { paragraph: null, status: 'rejected' }),
        suggestion('d', { status: 'pending', suggestedBy: 'u3' }),
        suggestion('e', { chapterId: 'c1', status: 'pending' }),
      ],
    });
    setMap({ admin: false, user: 'u2' });
    render(<ShowcaseView />);
    const mine = await screen.findByRole('region', { name: 'Your suggestions' });
    expect(within(mine).getAllByText(/:/).map((el) => el.textContent)).toEqual([
      'Your fix to paragraph 2: taken — the chapter reads this way now',
      'Keep the dive “Why it rolls up”: kept — every reader sees it now',
      'Your rewrite of this chapter: not taken',
    ]);
  });
});

describe('Wiki tab badge (the tour lives there)', () => {
  it('shows a count on the Wiki tab; none at 0', () => {
    const r = render(<ViewSwitcher active="mindmap" role="all" isMapAdmin onChange={() => {}} badges={{ wiki: 3 }} />);
    expect(r.getByRole('button', { name: /Wiki/ }).textContent).toBe('Wiki3');
    r.unmount();
    const z = render(<ViewSwitcher active="mindmap" role="all" isMapAdmin onChange={() => {}} badges={{ wiki: 0 }} />);
    expect(z.getByRole('button', { name: /Wiki/ }).textContent).toBe('Wiki');
  });
});

describe('review helpers', () => {
  it('sources round-trip through text', () => {
    const sources = [{ path: 'docs/a.md', section: 'Core' }, { path: 'src/b.ts', test: 'it rolls up' }, { path: 'c.ts' }];
    expect(textToSources(sourcesToText(sources))).toEqual(sources);
    expect(textToSources('\n  x.ts  \n\n')).toEqual([{ path: 'x.ts' }]);
  });

  it('moveChapter swaps neighbours, renumbers gaps, does nothing at an end', () => {
    const cs = [
      { id: 'a', position: 0 },
      { id: 'b', position: 1 },
      { id: 'c', position: 2 },
    ];
    expect(moveChapter(cs, 'b', -1)).toEqual([
      { id: 'b', position: 0 },
      { id: 'a', position: 1 },
    ]);
    expect(moveChapter(cs, 'a', -1)).toEqual([]);
    expect(moveChapter(cs, 'c', 1)).toEqual([]);
    expect(moveChapter([{ id: 'a', position: 0 }, { id: 'b', position: 5 }, { id: 'c', position: 9 }], 'a', 1)).toEqual([
      { id: 'a', position: 1 },
      { id: 'b', position: 0 },
      { id: 'c', position: 2 },
    ]);
  });

  it('audience ids are unique slugs', () => {
    expect(audienceIdFor('Product Manager!', new Set())).toBe('product-manager');
    expect(audienceIdFor('Dev', new Set(['dev', 'dev-2']))).toBe('dev-3');
    expect(audienceIdFor('—', new Set())).toBe('audience');
  });

  it('a kept dive goes to the docs as its title and the chapter it deepens', () => {
    expect(diveDocsQuestion(' Why it rolls up ', 'Planning')).toBe('Why it rolls up (from the tour chapter “Planning”)');
  });

  it('outcomes and own labels', () => {
    expect(suggestionOutcome({ kind: 'text-fix', status: 'pending' })).toBe('waiting for the owner');
    expect(suggestionOutcome({ kind: 'keep-dive', status: 'rejected' })).toBe('not kept — it stays yours');
    expect(ownSuggestionLabel({ kind: 'text-fix', paragraph: 0 }, null)).toBe('Your fix to paragraph 1');
  });
});
