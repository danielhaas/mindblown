// @vitest-environment jsdom
/**
 * "This is wrong" (Showcase 8/12) on the Showcase tab, with the server
 * stubbed: a link under every written paragraph; the check's verdict
 * preselects the case and the reader may switch; the product case files a
 * ticket with the edited title, the text case a fix with the AI's
 * wording; without AI the reader picks; an open ticket badges its
 * paragraph. And bodyBlocks, the paragraph cut behind it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Showcase, ShowcaseChangeRequest, ShowcaseChapterView, ShowcaseWrongCheck } from '@mindblown/core';

const api = vi.hoisted(() => ({
  getShowcase: vi.fn(),
  listRepoDocs: vi.fn(),
  fetchFleetJournal: vi.fn(),
  listShowcaseSuggestions: vi.fn(),
  aiConfig: vi.fn(),
  checkShowcaseWrong: vi.fn(),
  reportShowcaseWrong: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...api }));
vi.mock('../mermaid.js', () => ({ renderMermaid: vi.fn(async () => '<svg data-testid="diagram"></svg>') }));

import { ShowcaseView } from '../ShowcaseView.js';
import { useMindmapStore } from '../store.js';
import { bodyBlocks, staleNote } from '../showcase.js';

const BODY = 'Rollups add up effort.\n\nExports are CSV only.\n\n:::live status\n\nDone nodes count fully.';

const showcase: Showcase = {
  id: 's1',
  mapId: 'm1',
  status: 'published',
  audiences: [],
  sourceCommit: null,
  openQuestions: [],
  quick: false,
  freshnessCheckedAt: null,
  freshnessMerge: null,
  publishedBy: null,
  publishedAt: null,
  createdAt: '2026-11-29T10:00:00Z',
  updatedAt: '2026-11-29T10:00:00Z',
};

const chapter: ShowcaseChapterView = {
  id: 'c1',
  showcaseId: 's1',
  position: 0,
  title: 'Exports',
  readingMinutes: 2,
  body: BODY,
  example: null,
  sources: [{ path: 'src/export.ts' }],
  status: 'published',
  sourceCommit: null,
  stale: null,
  diveTopics: [],
  createdAt: '2026-11-29T10:00:00Z',
  updatedAt: '2026-11-29T10:00:00Z',
  dives: [],
};

const request = (over: Partial<ShowcaseChangeRequest> = {}): ShowcaseChangeRequest => ({
  id: 'r1',
  showcaseId: 's1',
  chapterId: 'c1',
  paragraph: 1,
  docPath: null,
  quote: null,
  diveId: null,
  nodeId: 'n1',
  requestedBy: 'u2',
  createdAt: '2026-12-01T10:00:00Z',
  doneAt: null,
  ticket: { text: 'Export the map as PDF', ref: '#57', url: 'https://forge/o/r/issues/57' },
  ...over,
});

beforeEach(() => {
  for (const f of Object.values(api)) f.mockReset();
  api.getShowcase.mockResolvedValue({ showcase, chapters: [chapter], changeRequests: [] });
  api.listRepoDocs.mockRejectedValue(new Error('no repo'));
  api.fetchFleetJournal.mockRejectedValue(new Error('no journal'));
  api.listShowcaseSuggestions.mockResolvedValue({ suggestions: [] });
  api.aiConfig.mockRejectedValue(new Error('no ai'));
  useMindmapStore.setState({
    currentMapId: 'm1',
    currentMap: null,
    user: { id: 'u1', name: 'Rita' } as never,
    members: [{ userId: 'u1', name: 'Rita', email: 'r@x', permission: 'view' }],
    membersMapId: 'm1',
    membersError: null,
    loadMembers: vi.fn(async () => {}) as never,
    activeView: 'showcase',
  });
});
afterEach(() => cleanup());

const check = (over: Partial<ShowcaseWrongCheck> = {}): ShowcaseWrongCheck => ({
  verdict: 'product',
  reason: 'toCsv is the only exporter.',
  title: 'Export the map as PDF',
  proposedText: null,
  files: ['src/export.ts'],
  ...over,
});

async function openOnParagraph(index: number) {
  render(<ShowcaseView />);
  await screen.findByText('Exports are CSV only.');
  const links = screen.getAllByRole('button', { name: 'This is wrong' });
  // Three written paragraphs; the live marker gets none.
  expect(links).toHaveLength(3);
  fireEvent.click(links[index]);
  const form = screen.getByRole('region', { name: 'This is wrong' });
  fireEvent.change(within(form).getByLabelText('How should it be?'), { target: { value: 'There should be a PDF export.' } });
  return form;
}

describe('"This is wrong"', () => {
  it('product: the verdict is preselected, the title editable; the ticket is filed for that paragraph', async () => {
    api.checkShowcaseWrong.mockResolvedValue(check());
    api.reportShowcaseWrong.mockResolvedValue({ case: 'product', node: { id: 'n1', text: 'Export as PDF' }, request: request(), waitsForApproval: true });
    const form = await openOnParagraph(1);
    fireEvent.click(within(form).getByRole('button', { name: 'Check against the code' }));
    await within(form).findByText('The text matches the code — what you want is a change to the product.');
    expect(within(form).getByText('toCsv is the only exporter.')).toBeTruthy();
    expect((within(form).getByRole('radio', { name: /Change the product/ }) as HTMLInputElement).checked).toBe(true);
    expect(api.checkShowcaseWrong).toHaveBeenCalledWith('m1', { chapterId: 'c1', paragraph: 1, wanted: 'There should be a PDF export.' });

    fireEvent.change(within(form).getByLabelText('Ticket title'), { target: { value: 'Export as PDF' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Create ticket' }));
    await within(form).findByText('Ticket created: Export as PDF');
    expect(within(form).getByText(/waits for approval/)).toBeTruthy();
    expect(api.reportShowcaseWrong).toHaveBeenCalledWith('m1', {
      chapterId: 'c1',
      paragraph: 1,
      wanted: 'There should be a PDF export.',
      case: 'product',
      title: 'Export as PDF',
      files: ['src/export.ts'],
      reason: 'toCsv is the only exporter.',
    });
    // The showcase reloads (the badge comes with it).
    await waitFor(() => expect(api.getShowcase).toHaveBeenCalledTimes(2));
  });

  it('text: the AI wording fills the new text; the reader may switch the case', async () => {
    api.checkShowcaseWrong.mockResolvedValue(check({ verdict: 'text', reason: 'toPdf exists.', proposedText: 'Exports are CSV or PDF.' }));
    api.reportShowcaseWrong.mockResolvedValue({ case: 'text', suggestion: { id: 'sg1' } });
    const form = await openOnParagraph(1);
    fireEvent.click(within(form).getByRole('button', { name: 'Check against the code' }));
    await within(form).findByText('The text does not match the code — the text needs fixing.');
    expect((within(form).getByLabelText('New wording') as HTMLTextAreaElement).value).toBe('Exports are CSV or PDF.');
    // Switch and back: the reader decides.
    fireEvent.click(within(form).getByRole('radio', { name: /Change the product/ }));
    expect(within(form).getByLabelText('Ticket title')).toBeTruthy();
    fireEvent.click(within(form).getByRole('radio', { name: /Only the text/ }));
    fireEvent.click(within(form).getByRole('button', { name: 'Suggest this wording' }));
    await within(form).findByText('Sent to the owner as a text fix.');
    expect(api.reportShowcaseWrong).toHaveBeenCalledWith('m1', {
      chapterId: 'c1',
      paragraph: 1,
      wanted: 'There should be a PDF export.',
      case: 'text',
      proposedText: 'Exports are CSV or PDF.',
    });
  });

  it('no AI: no verdict, nothing preselected — the reader picks; the text fix starts from the paragraph', async () => {
    api.checkShowcaseWrong.mockResolvedValue(check({ verdict: null, reason: 'This map uses no AI. Pick the case yourself.', title: 'There should be a PDF export.' }));
    const form = await openOnParagraph(0);
    fireEvent.click(within(form).getByRole('button', { name: 'Check against the code' }));
    await within(form).findByText('This map uses no AI. Pick the case yourself.');
    const send = within(form).getByRole('button', { name: 'Create ticket' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.click(within(form).getByRole('radio', { name: /Only the text/ }));
    expect((within(form).getByLabelText('New wording') as HTMLTextAreaElement).value).toBe('Rollups add up effort.');
  });

  it('an open change ticket badges its paragraph for every reader', async () => {
    api.getShowcase.mockResolvedValue({ showcase, chapters: [chapter], changeRequests: [request()] });
    render(<ShowcaseView />);
    const badge = await screen.findByRole('link', { name: 'Change requested · #57' });
    expect(badge.getAttribute('href')).toBe('https://forge/o/r/issues/57');
    expect(screen.getAllByText(/Change requested/)).toHaveLength(1);
  });
});

describe('bodyBlocks', () => {
  it('keeps showcaseParagraphs indexes; a live marker and a code block with blank lines get no link', () => {
    const body = 'One.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n:::live status\n\nTwo.\n\n```mermaid\ngraph TD\n```';
    expect(bodyBlocks(body)).toEqual([
      { text: 'One.', paragraph: 0 },
      { text: '```ts\nconst a = 1;\n\nconst b = 2;\n```', paragraph: null },
      { text: ':::live status', paragraph: null },
      { text: 'Two.', paragraph: 4 },
      { text: '```mermaid\ngraph TD\n```', paragraph: 5 },
    ]);
  });
});

describe('staleNote of a done change ticket', () => {
  it('names the ticket and the paragraph', () => {
    const note = staleNote({
      state: 'owner',
      flaggedAt: '2026-12-02T10:00:00Z',
      prNumber: 0,
      mergeCommit: null,
      files: [],
      suggestionId: null,
      note: null,
      changeRequest: { nodeId: 'n1', text: 'Export as PDF', ref: '#57', paragraph: 1 },
    });
    expect(note).toBe('May be out of date — the change #57 a reader asked for is done, so paragraph 2 describes the old behaviour; the owner rewrites it.');
  });
});
