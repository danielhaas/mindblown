// @vitest-environment jsdom
/**
 * "Ask about this project" on the Showcase tab, the model stubbed at the
 * chat stream (api.aiChat): an answer with clickable sources; what it reads
 * while it runs; a Mermaid answer drawn; "can't answer" → one click asks the
 * map owner and says where the answer arrives; "Suggest adding this" → a
 * private dive on the named chapter and a keep-dive suggestion; the panel
 * hidden when the map's AI policy turns the chat off.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ShowcaseChapterView } from '@mindblown/core';
import type { ChatSSEEvent } from '../api.js';

const m = vi.hoisted(() => ({
  getShowcase: vi.fn(),
  listRepoDocs: vi.fn(),
  aiConfig: vi.fn(),
  aiChat: vi.fn(),
  askShowcaseOwner: vi.fn(),
  createShowcaseDive: vi.fn(),
  suggestKeepShowcaseDive: vi.fn(),
  // The view also loads these (live blocks, the reader's own suggestions):
  // stubbed so no test reaches the real network, which behaves differently on CI.
  fetchFleetJournal: vi.fn(),
  listShowcaseSuggestions: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...m }));
vi.mock('../mermaid.js', () => ({ renderMermaid: vi.fn(async () => '<svg data-testid="diagram"></svg>') }));

import { ShowcaseView } from '../ShowcaseView.js';
import { useMindmapStore } from '../store.js';
import { clearQueuedDoc, queuedDoc } from '../docs.js';

const chapter = (position: number, title: string): ShowcaseChapterView => ({
  id: `c${position}`,
  showcaseId: 's1',
  position,
  title,
  readingMinutes: 3,
  body: `Body of ${title}.`,
  sourceCommit: null,
  stale: null,
  diveTopics: [],
  example: null,
  sources: [],
  status: 'published',
  createdAt: '2026-11-29T10:00:00Z',
  updatedAt: '2026-11-29T10:00:00Z',
  dives: [],
});

const SHOWCASE = {
  showcase: {
    id: 's1',
    mapId: 'm1',
    status: 'published',
    audiences: [],
    sourceCommit: 'abcdef1234567890',
    publishedBy: null,
    publishedAt: '2026-11-30T10:00:00Z',
    createdAt: '2026-11-29T10:00:00Z',
    updatedAt: '2026-11-30T10:00:00Z',
  },
  chapters: [chapter(0, 'What it is'), chapter(1, 'How pushes work')],
};

const REPO = {
  repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'https://forge/o/r', fileWebUrlBase: 'https://forge/o/r/blob/main/' },
  treeSha: 't',
  docs: [{ path: 'docs/sync.md', sha: 'a', size: 1 }],
  truncated: false,
};

/** A chat stream the test drives event by event. */
function controlledStream() {
  const queue: Array<ChatSSEEvent | null> = [];
  let wake: (() => void) | null = null;
  const push = (ev: ChatSSEEvent | null) => {
    queue.push(ev);
    wake?.();
  };
  async function* gen(): AsyncGenerator<ChatSSEEvent> {
    while (true) {
      if (queue.length === 0) await new Promise<void>((r) => (wake = r));
      const ev = queue.shift()!;
      if (ev === null) return;
      yield ev;
    }
  }
  return { push, gen };
}

function streamOf(events: ChatSSEEvent[]) {
  return async function* () {
    for (const e of events) yield e;
  };
}

function setMap(permission: 'view' | 'edit') {
  useMindmapStore.setState({
    currentMapId: 'm1',
    currentMap: { id: 'm1', name: 'Push service', createdBy: 'owner', archivedAt: null } as never,
    user: { id: 'u1', name: 'Ann' } as never,
    members: [{ userId: 'u1', name: 'Ann', email: 'a@x', permission }] as never,
    membersMapId: 'm1',
    membersError: null,
    loadMembers: vi.fn(async () => {}) as never,
    activeView: 'showcase',
  });
}

async function askPanel() {
  render(<ShowcaseView />);
  return within(await screen.findByRole('complementary', { name: 'Ask about this project' }));
}

beforeEach(() => {
  localStorage.clear();
  clearQueuedDoc();
  Element.prototype.scrollTo ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
  for (const fn of Object.values(m)) fn.mockReset();
  m.getShowcase.mockResolvedValue(SHOWCASE);
  m.listRepoDocs.mockResolvedValue(REPO);
  m.aiConfig.mockResolvedValue({ capabilities: { chat: true } });
  m.fetchFleetJournal.mockRejectedValue(new Error('no journal'));
  m.listShowcaseSuggestions.mockResolvedValue({ suggestions: [] });
  setMap('view');
});
afterEach(() => cleanup());

describe('Ask about this project', () => {
  it('shows what it reads while it runs, then the answer with clickable sources', async () => {
    const s = controlledStream();
    m.aiChat.mockImplementation(() => s.gen());
    const panel = await askPanel();
    fireEvent.click(panel.getByRole('button', { name: 'Where should I start reading the code?' }));

    expect(m.aiChat).toHaveBeenCalledWith(
      'm1',
      [{ role: 'user', content: 'Where should I start reading the code?' }],
      expect.objectContaining({ surface: 'showcase', chapterId: 'c0' }),
    );
    s.push({ type: 'tool_call', id: 't1', name: 'read_repo_file', args: { path: 'lib/push-core.ts' } });
    // 5 s, not the 1 s default: on a loaded CI runner the first streamed render can take longer.
    await panel.findByText(/Reading lib\/push-core\.ts…/, undefined, { timeout: 5000 });
    s.push({ type: 'tool_result', id: 't1', name: 'read_repo_file', result: '1\tpush()' });
    s.push({ type: 'delta', content: 'Start at `push()` in the core.\n\nSources: chapter "How pushes work"; docs/sync.md § Retries; lib/push-core.ts' });
    s.push({ type: 'done' });
    s.push(null);

    await panel.findByText('Sources:');
    expect(panel.getByText('push()')).toBeTruthy();
    // No Sources line left in the body.
    expect(panel.queryByText(/Sources: chapter/)).toBeNull();
    // A file on the forge, a doc in the Docs tab, a chapter here.
    expect(panel.getByRole('link', { name: 'lib/push-core.ts' }).getAttribute('href')).toBe('https://forge/o/r/blob/main/lib/push-core.ts');
    fireEvent.click(panel.getByRole('link', { name: 'docs/sync.md § Retries' }));
    expect(queuedDoc('m1')).toEqual({ path: 'docs/sync.md', hash: 'retries' });
    fireEvent.click(panel.getByRole('link', { name: 'Chapter “How pushes work”' }));
    await screen.findByRole('heading', { name: 'How pushes work' });
    // A viewer cannot suggest it for the showcase.
    expect(panel.queryByRole('button', { name: 'Suggest adding this to the showcase' })).toBeNull();
  });

  it('draws a Mermaid answer', async () => {
    m.aiChat.mockImplementation(
      streamOf([
        { type: 'delta', content: 'The parts:\n\n```mermaid\ngraph TD\n  API --> Queue\n```\n\nSources: chapter "What it is"' },
        { type: 'done' },
      ]),
    );
    const panel = await askPanel();
    fireEvent.change(panel.getByRole('textbox', { name: 'Your question' }), { target: { value: 'Draw it' } });
    fireEvent.click(panel.getByRole('button', { name: 'Ask' }));
    await panel.findByTestId('diagram');
    expect(panel.getByRole('link', { name: 'Chapter “What it is”' })).toBeTruthy();
  });

  it("can't answer from the sources → one click asks the map owner, and says where the answer arrives", async () => {
    m.aiChat.mockImplementation(streamOf([{ type: 'delta', content: 'UNANSWERED: no doc names the first customers.' }, { type: 'done' }]));
    m.askShowcaseOwner.mockResolvedValue({ node: { id: 'n9', text: 'Reader question: Who are the customers?' }, answerer: 'Dan', onQuestionsCard: true });
    const panel = await askPanel();
    fireEvent.change(panel.getByRole('textbox', { name: 'Your question' }), { target: { value: 'Who are the customers?' } });
    fireEvent.click(panel.getByRole('button', { name: 'Ask' }));

    await panel.findByText("I can't answer this from the showcase, the docs or the code.");
    expect(panel.getByText('no doc names the first customers.')).toBeTruthy();
    expect(panel.queryByText(/UNANSWERED/)).toBeNull();
    fireEvent.click(panel.getByRole('button', { name: 'Ask the map owner' }));
    await panel.findByText(/Sent to Dan on the Questions card\. The answer will be written on the ticket “Reader question: Who are the customers\?” on this map\./);
    expect(m.askShowcaseOwner).toHaveBeenCalledWith('m1', 'Who are the customers?', 'no doc names the first customers.');
    expect(panel.queryByRole('button', { name: 'Ask the map owner' })).toBeNull();
  });

  it('sends the conversation so far with the next question', async () => {
    m.aiChat
      .mockImplementationOnce(
        streamOf([
          { type: 'tool_call', id: 't1', name: 'read_doc', args: { path: 'docs/sync.md' } },
          { type: 'tool_result', id: 't1', name: 'read_doc', result: '# Sync' },
          { type: 'delta', content: 'It syncs.\n\nSources: docs/sync.md' },
          { type: 'done' },
        ]),
      )
      .mockImplementationOnce(streamOf([{ type: 'delta', content: 'Every minute.' }, { type: 'done' }]));
    const panel = await askPanel();
    const box = panel.getByRole('textbox', { name: 'Your question' });
    fireEvent.change(box, { target: { value: 'Does it sync?' } });
    fireEvent.click(panel.getByRole('button', { name: 'Ask' }));
    await panel.findByText('It syncs.');
    fireEvent.change(box, { target: { value: 'How often?' } });
    fireEvent.click(panel.getByRole('button', { name: 'Ask' }));
    await panel.findByText('Every minute.');
    expect(m.aiChat.mock.calls[1][1]).toEqual([
      { role: 'user', content: 'Does it sync?' },
      {
        role: 'assistant',
        content: 'It syncs.\n\nSources: docs/sync.md',
        toolCalls: [{ id: 't1', name: 'read_doc', args: { path: 'docs/sync.md' }, result: '# Sync' }],
      },
      { role: 'user', content: 'How often?' },
    ]);
    // An answer that names no source says so.
    expect(panel.getByText('This answer names no source.')).toBeTruthy();
  });

  it('a reader who may edit suggests an answer for the chapter it names: a private dive, then keep-dive', async () => {
    setMap('edit');
    m.aiChat.mockImplementation(streamOf([{ type: 'delta', content: 'Through a queue.\n\nSources: chapter "How pushes work"; lib/q.ts' }, { type: 'done' }]));
    m.createShowcaseDive.mockResolvedValue({ dive: { id: 'd1' } });
    m.suggestKeepShowcaseDive.mockResolvedValue({ suggestion: { id: 'sg1' } });
    const panel = await askPanel();
    fireEvent.change(panel.getByRole('textbox', { name: 'Your question' }), { target: { value: 'How are pushes sent?' } });
    fireEvent.click(panel.getByRole('button', { name: 'Ask' }));
    fireEvent.click(await panel.findByRole('button', { name: 'Suggest adding this to the showcase' }));
    await panel.findByText('Suggested for the chapter “How pushes work”. The map\'s owner decides.');
    expect(m.createShowcaseDive).toHaveBeenCalledWith('m1', 'c1', { title: 'How are pushes sent?', body: 'Through a queue.', sources: [{ path: 'lib/q.ts' }] });
    expect(m.suggestKeepShowcaseDive).toHaveBeenCalledWith('m1', 'd1');
  });

  it('is hidden when the map\'s AI policy turns the chat off', async () => {
    m.aiConfig.mockResolvedValue({ capabilities: { chat: false } });
    render(<ShowcaseView />);
    await screen.findByRole('heading', { name: 'What it is' });
    await waitFor(() => expect(m.aiConfig).toHaveBeenCalledWith('m1'));
    expect(screen.queryByRole('complementary', { name: 'Ask about this project' })).toBeNull();
  });
});
