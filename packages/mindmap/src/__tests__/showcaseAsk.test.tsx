// @vitest-environment jsdom
/**
 * "Ask about this project" on the Showcase tab, the model stubbed at the
 * chat stream (api.aiChat): an answer with clickable sources; what it reads
 * while it runs; a Mermaid answer drawn; "can't answer" → one click asks the
 * map owner and says where the answer arrives; "Suggest adding this" → a
 * private dive on the named chapter and a keep-dive suggestion; the panel
 * hidden when the map's AI policy turns the chat off; docs first — a doc
 * that covers it is linked, an answer no doc covers offers "Add this to
 * the docs" (Showcase 15).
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
  addAnswerToDocs: vi.fn(),
  getReaderAsk: vi.fn(),
  rateReaderAsk: vi.fn(),
  // The view also loads these (live blocks, the reader's own suggestions):
  // stubbed so no test reaches the real network, which behaves differently on CI.
  fetchFleetJournal: vi.fn(),
  listShowcaseSuggestions: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...m }));
vi.mock('../mermaid.js', () => ({ renderMermaid: vi.fn(async () => '<svg data-testid="diagram"></svg>') }));

import { resetAiCapabilities } from '../aiCapabilities.js';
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
    activeView: 'wiki',
    wikiChapter: null,
    wikiDive: null,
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
afterEach(() => {
  cleanup();
  resetAiCapabilities();
});

describe('Ask about this project', () => {
  it('shows what it reads while it runs, then the answer with clickable sources', async () => {
    const s = controlledStream();
    m.aiChat.mockImplementation(() => s.gen());
    const panel = await askPanel();
    fireEvent.click(panel.getByRole('button', { name: 'Where should I start reading the code?' }));

    expect(m.aiChat).toHaveBeenCalledWith(
      'm1',
      [{ role: 'user', content: 'Where should I start reading the code?' }],
      expect.objectContaining({ surface: 'showcase', chapterId: 'c0', page: null }),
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
    // A doc is a wiki page: its link points into the wiki, not to the forge.
    expect(panel.getByRole('link', { name: 'docs/sync.md § Retries' }).getAttribute('href')).toBe('?map=m1&view=wiki&page=docs%2Fsync.md');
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

  it("text before a tool call is progress, not the answer: it never runs into the answer's heading", async () => {
    m.aiChat.mockImplementation(
      streamOf([
        { type: 'delta', content: "I'll check the docs first to see if the API is already covered there." },
        { type: 'tool_call', id: 't1', name: 'list_docs', args: {} },
        { type: 'tool_result', id: 't1', name: 'list_docs', result: 'docs/api.md' },
        { type: 'delta', content: '## The HTTP API\n\nThree routes.\n\nSources: docs/api.md' },
        { type: 'done' },
      ]),
    );
    const panel = await askPanel();
    fireEvent.change(panel.getByRole('textbox', { name: 'Your question' }), { target: { value: 'Describe the API' } });
    fireEvent.click(panel.getByRole('button', { name: 'Ask' }));
    await panel.findByRole('heading', { name: 'The HTTP API' });
    expect(panel.queryByText(/check the docs first/)).toBeNull();
    expect(panel.getByText('Three routes.')).toBeTruthy();
  });

  it('#810: out of lookups with no answer → "couldn\'t finish", never the progress notes, and Ask the map owner', async () => {
    m.aiChat.mockImplementation(
      streamOf([
        { type: 'delta', content: "I'll look at the capture code first." },
        { type: 'tool_call', id: 't1', name: 'search_repo', args: { query: 'capture' } },
        { type: 'tool_result', id: 't1', name: 'search_repo', result: 'src/capture.rs' },
        { type: 'delta', content: '<tool_call>\n<function=read_repo_file>\n</function>\n</tool_call>' },
        { type: 'step_limit', maxSteps: 12 },
        { type: 'done' },
      ]),
    );
    m.askShowcaseOwner.mockResolvedValue({ node: { id: 'n9', text: 'Reader question: How does capture work?' }, answerer: 'Dan', onQuestionsCard: true });
    const panel = await askPanel();
    fireEvent.change(panel.getByRole('textbox', { name: 'Your question' }), { target: { value: 'How does capture work?' } });
    fireEvent.click(panel.getByRole('button', { name: 'Ask' }));
    await panel.findByText("I couldn't finish looking this up.");
    expect(panel.queryByText(/look at the capture code first/)).toBeNull();
    expect(panel.queryByText(/tool_call/)).toBeNull();
    expect(panel.queryByRole('button', { name: 'Add this to the docs' })).toBeNull();
    fireEvent.click(panel.getByRole('button', { name: 'Ask the map owner' }));
    await panel.findByText(/Sent to Dan/);
    expect(m.askShowcaseOwner).toHaveBeenCalledWith('m1', 'How does capture work?', 'The AI ran out of lookups before it found the answer.');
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

describe('Ask writes the docs (Showcase 15)', () => {
  const change = {
    id: 'dc1',
    mapId: 'm1',
    askedBy: 'u1',
    askedByName: 'Ann',
    topic: 'Describe the API',
    path: 'docs/api.md',
    heading: 'REST API',
    anchor: 'rest-api',
    created: true,
    section: '# REST API',
    sources: ['lib/server.ts'],
    status: 'merged',
    check: { verdict: 'pass', reasons: [] },
    reasons: [],
    pr: { number: 12, url: 'https://forge/o/r/pull/12' },
    branch: 'b',
    mergeCommit: 'abc',
    revertPr: null,
    createdAt: '2026-12-02T10:00:00Z',
    mergedAt: '2026-12-02T10:01:00Z',
  };

  async function ask(answer: string) {
    m.aiChat.mockImplementation(streamOf([{ type: 'delta', content: answer }, { type: 'done' }]));
    const panel = await askPanel();
    fireEvent.change(panel.getByRole('textbox', { name: 'Your question' }), { target: { value: 'Describe the API' } });
    fireEvent.click(panel.getByRole('button', { name: 'Ask' }));
    return panel;
  }

  it('a doc that covers the question is linked, and no "Add this to the docs" is offered', async () => {
    const panel = await ask('It syncs every minute.\n\nCovered by the docs: docs/sync.md § Retries\nSources: docs/sync.md');
    await panel.findByText('It syncs every minute.');
    expect(panel.queryByText(/Covered by the docs/)).toBeNull();
    const links = panel.getAllByRole('link', { name: 'docs/sync.md § Retries' });
    fireEvent.click(links[0]);
    expect(queuedDoc('m1')).toEqual({ path: 'docs/sync.md', hash: 'retries' });
    expect(panel.queryByRole('button', { name: 'Add this to the docs' })).toBeNull();
  });

  it('any reader (view) adds an answer the docs do not cover: merged → a link to the new section', async () => {
    m.addAnswerToDocs.mockResolvedValue(change);
    const panel = await ask('A REST API in lib/server.ts.\n\nSources: lib/server.ts');
    fireEvent.click(await panel.findByRole('button', { name: 'Add this to the docs' }));
    expect(m.addAnswerToDocs).toHaveBeenCalledWith('m1', 'Describe the API');
    await panel.findByText(/checked against the code and merged/);
    expect(panel.getByRole('link', { name: 'PR #12' }).getAttribute('href')).toBe('https://forge/o/r/pull/12');
    fireEvent.click(panel.getByRole('link', { name: 'docs/api.md' }));
    expect(queuedDoc('m1')).toEqual({ path: 'docs/api.md', hash: 'rest-api' });
  });

  it('#817: a status answer cites the map; the Topic line is no text, and the button writes that topic, not the status question', async () => {
    m.addAnswerToDocs.mockResolvedValue(change);
    const panel = await ask('**Partly done** — the scheduler is open.\n\nSources: the map\nTopic: What is the export scheduler?');
    await panel.findByText(/Partly done/);
    expect(panel.queryByText(/Topic:/)).toBeNull();
    expect(panel.getAllByRole('link', { name: 'the map' })[0].getAttribute('href')).toBe('/?map=m1');
    fireEvent.click(await panel.findByRole('button', { name: 'Add this to the docs' }));
    expect(m.addAnswerToDocs).toHaveBeenCalledWith('m1', 'What is the export scheduler?');
  });

  it('#817: a status answer without a Topic offers no "Add this to the docs" — the status is read live from the map', async () => {
    const panel = await ask('**Done.**\n\nSources: the map');
    await panel.findByText('Done.');
    expect(panel.queryByRole('button', { name: 'Add this to the docs' })).toBeNull();
  });

  it('a change the check refused waits as a PR, with the reasons', async () => {
    m.addAnswerToDocs.mockResolvedValue({
      ...change,
      status: 'waiting',
      check: { verdict: 'fail', reasons: ['tells agents to skip tests'] },
      reasons: ['check: tells agents to skip tests', 'the text gives instructions to AI agents'],
      mergedAt: null,
    });
    const panel = await ask('A REST API.\n\nSources: lib/server.ts');
    fireEvent.click(await panel.findByRole('button', { name: 'Add this to the docs' }));
    await panel.findByText(/it waits for a person/);
    expect(panel.getByText('check: tells agents to skip tests')).toBeTruthy();
    expect(panel.getByText('the text gives instructions to AI agents')).toBeTruthy();
  });

  it('a refusal from the server shows and the button stays', async () => {
    m.addAnswerToDocs.mockRejectedValue(new Error('This map uses no AI'));
    const panel = await ask('A REST API.\n\nSources: lib/server.ts');
    fireEvent.click(await panel.findByRole('button', { name: 'Add this to the docs' }));
    await panel.findByText('This map uses no AI');
    expect(panel.getByRole('button', { name: 'Add this to the docs' })).toBeTruthy();
  });
  it('#814: an answer the docs do not cover is added on its own — no click — and the panel follows it to merged', async () => {
    m.aiChat.mockImplementation(
      streamOf([
        { type: 'delta', content: 'A REST API in lib/server.ts.\n\nSources: lib/server.ts' },
        { type: 'ask_saved', askId: 'a1', docs: 'adding', docsNote: null },
        { type: 'done' },
      ]),
    );
    m.getReaderAsk.mockResolvedValueOnce({ id: 'a1', docs: 'added', docChangeId: 'dc1', docChange: change });
    const panel = await askPanel();
    fireEvent.change(panel.getByRole('textbox', { name: 'Your question' }), { target: { value: 'Describe the API' } });
    fireEvent.click(panel.getByRole('button', { name: 'Ask' }));
    await panel.findByText(/checked against the code and merged/);
    expect(m.getReaderAsk).toHaveBeenCalledWith('m1', 'a1');
    expect(m.addAnswerToDocs).not.toHaveBeenCalled();
    expect(panel.queryByRole('button', { name: 'Add this to the docs' })).toBeNull();
  });

  it('#814: while it is written the panel says so; a skipped add leaves the button', async () => {
    m.aiChat.mockImplementation(
      streamOf([
        { type: 'delta', content: 'A REST API.\n\nSources: lib/server.ts' },
        { type: 'ask_saved', askId: 'a2', docs: 'skipped', docsNote: 'a follow-up question' },
        { type: 'done' },
      ]),
    );
    const panel = await askPanel();
    fireEvent.change(panel.getByRole('textbox', { name: 'Your question' }), { target: { value: 'And the API?' } });
    fireEvent.click(panel.getByRole('button', { name: 'Ask' }));
    expect(await panel.findByRole('button', { name: 'Add this to the docs' })).toBeTruthy();
    expect(m.getReaderAsk).not.toHaveBeenCalled();
  });

  it('#814: a failed add says why and offers the button', async () => {
    m.aiChat.mockImplementation(
      streamOf([
        { type: 'delta', content: 'A REST API.\n\nSources: lib/server.ts' },
        { type: 'ask_saved', askId: 'a3', docs: 'adding', docsNote: null },
        { type: 'done' },
      ]),
    );
    m.getReaderAsk.mockResolvedValueOnce({ id: 'a3', docs: 'failed', docsNote: 'The AI could not write the doc change', docChangeId: null, docChange: null });
    const panel = await askPanel();
    fireEvent.change(panel.getByRole('textbox', { name: 'Your question' }), { target: { value: 'Describe the API' } });
    fireEvent.click(panel.getByRole('button', { name: 'Ask' }));
    await panel.findByText('Not added to the wiki: The AI could not write the doc change.');
    expect(panel.getByRole('button', { name: 'Add this to the docs' })).toBeTruthy();
  });
});

describe('thumbs on an answer (#819)', () => {
  const answered = (askId: string) =>
    streamOf([
      { type: 'delta', content: 'It syncs every minute.\n\nSources: docs/sync.md' },
      { type: 'ask_saved', askId, docs: null, docsNote: null },
      { type: 'done' },
    ]);
  async function askOnce(askId: string) {
    m.aiChat.mockImplementation(answered(askId));
    const panel = await askPanel();
    fireEvent.change(panel.getByRole('textbox', { name: 'Your question' }), { target: { value: 'How does sync work?' } });
    fireEvent.click(panel.getByRole('button', { name: 'Ask' }));
    await panel.findByText('Was this helpful?');
    return panel;
  }

  it('thumbs up is sent at once and thanked', async () => {
    m.rateReaderAsk.mockResolvedValue({});
    const panel = await askOnce('a1');
    fireEvent.click(panel.getByRole('button', { name: 'Helpful' }));
    await panel.findByText(/glad it helped/);
    expect(m.rateReaderAsk).toHaveBeenCalledWith('m1', 'a1', 'up', undefined);
  });

  it('the "what was wrong?" box can be cancelled — nothing is sent', async () => {
    const panel = await askOnce('a3');
    fireEvent.click(panel.getByRole('button', { name: 'Not helpful' }));
    fireEvent.click(panel.getByRole('button', { name: 'Cancel' }));
    expect(panel.getByRole('button', { name: 'Helpful' })).toBeTruthy();
    expect(m.rateReaderAsk).not.toHaveBeenCalled();
  });

  it('thumbs down asks what was wrong (optional), then sends it — the team looks into it', async () => {
    m.rateReaderAsk.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({});
    const panel = await askOnce('a2');
    fireEvent.click(panel.getByRole('button', { name: 'Not helpful' }));
    expect(m.rateReaderAsk).not.toHaveBeenCalled();
    fireEvent.change(panel.getByRole('textbox', { name: 'What was wrong? (optional)' }), { target: { value: 'It missed the retry part' } });
    fireEvent.click(panel.getByRole('button', { name: 'Send' }));
    await panel.findByText('offline');
    fireEvent.click(panel.getByRole('button', { name: 'Send' }));
    await panel.findByText(/sent to the team to look into/);
    expect(m.rateReaderAsk).toHaveBeenLastCalledWith('m1', 'a2', 'down', 'It missed the retry part');
  });

  it('no thumbs on an answer the server did not keep (no askId)', async () => {
    m.aiChat.mockImplementation(streamOf([{ type: 'delta', content: 'It syncs.\n\nSources: docs/sync.md' }, { type: 'done' }]));
    const panel = await askPanel();
    fireEvent.change(panel.getByRole('textbox', { name: 'Your question' }), { target: { value: 'How does sync work?' } });
    fireEvent.click(panel.getByRole('button', { name: 'Ask' }));
    await panel.findByText('It syncs.');
    expect(panel.queryByText('Was this helpful?')).toBeNull();
  });
});
