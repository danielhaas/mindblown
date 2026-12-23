// @vitest-environment jsdom
/**
 * "Dive in more" under a chapter (Showcase 7/12), the model stubbed at the
 * chat stream (api.aiChat): a published topic opens at once; a suggested
 * "New" topic and a typed one are built live (steps shown) and saved as
 * the reader's private dive; a topic another reader built is reused, not
 * built again; "Keep this in the showcase" → a keep-dive suggestion and the
 * topic shows "Suggested"; a topic the sources do not cover is not saved;
 * a viewer (or a map without AI) only opens what exists.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ShowcaseChapterView, ShowcaseDive } from '@mindblown/core';
import type { ChatSSEEvent } from '../api.js';

const m = vi.hoisted(() => ({
  getShowcase: vi.fn(),
  listRepoDocs: vi.fn(),
  aiConfig: vi.fn(),
  aiChat: vi.fn(),
  openShowcaseDiveTopic: vi.fn(),
  markShowcaseDiveOpened: vi.fn(),
  createShowcaseDive: vi.fn(),
  suggestKeepShowcaseDive: vi.fn(),
  fetchFleetJournal: vi.fn(),
  listShowcaseSuggestions: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...m }));
vi.mock('../mermaid.js', () => ({ renderMermaid: vi.fn(async () => '<svg data-testid="diagram"></svg>') }));

import { resetAiCapabilities } from '../aiCapabilities.js';
import { ShowcaseView } from '../ShowcaseView.js';
import { useMindmapStore } from '../store.js';

const T = '2026-11-29T10:00:00Z';

const dive = (id: string, over: Partial<ShowcaseDive> = {}): ShowcaseDive => ({
  id,
  chapterId: 'c0',
  title: `Dive ${id}`,
  body: `- Point of ${id}.`,
  sources: [],
  state: 'published',
  createdBy: null,
  opens: 0,
  sourceCommit: null,
  stale: null,
  reusedFrom: null,
  createdAt: T,
  updatedAt: T,
  ...over,
});

const chapter = (over: Partial<ShowcaseChapterView> = {}): ShowcaseChapterView => ({
  id: 'c0',
  showcaseId: 's1',
  position: 0,
  title: 'How pushes work',
  readingMinutes: 3,
  body: 'Through a queue.',
  example: null,
  sources: [{ path: 'lib/queue.ts' }],
  status: 'published',
  sourceCommit: null,
  stale: null,
  diveTopics: ['The retry queue'],
  createdAt: T,
  updatedAt: T,
  dives: [dive('pub', { title: 'Who gets a push', body: '- Every subscriber.' })],
  ...over,
});

const view = (c: ShowcaseChapterView = chapter()) => ({
  showcase: {
    id: 's1',
    mapId: 'm1',
    status: 'published',
    audiences: [],
    sourceCommit: 'abcdef1234567890',
    openQuestions: [],
    quick: false,
    freshnessCheckedAt: null,
    freshnessMerge: null,
    publishedBy: null,
    publishedAt: T,
    createdAt: T,
    updatedAt: T,
  },
  chapters: [c],
});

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

async function diveBox() {
  render(<ShowcaseView />);
  return within(await screen.findByRole('region', { name: 'Dive in more' }));
}

const topic = (box: ReturnType<typeof within>, name: RegExp) => box.getByRole('button', { name });

beforeEach(() => {
  localStorage.clear();
  Element.prototype.scrollTo ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
  for (const fn of Object.values(m)) fn.mockReset();
  m.getShowcase.mockResolvedValue(view());
  m.listRepoDocs.mockRejectedValue(new Error('no repo'));
  // Chat off: the Ask panel stays out of the way; tests that build turn it on.
  m.aiConfig.mockResolvedValue({ capabilities: { chat: false } });
  m.fetchFleetJournal.mockRejectedValue(new Error('no journal'));
  m.listShowcaseSuggestions.mockResolvedValue({ suggestions: [] });
  m.markShowcaseDiveOpened.mockResolvedValue(undefined);
  setMap('edit');
});
afterEach(() => {
  cleanup();
  resetAiCapabilities();
});

describe('Dive in more', () => {
  it('a dive-in has a link of its own: opening one writes ?dive= (with its chapter); a link to it opens it', async () => {
    const box = await diveBox();
    fireEvent.click(topic(box, /Who gets a push/));
    await box.findByText('Every subscriber.');
    await waitFor(() => expect(useMindmapStore.getState()).toMatchObject({ wikiChapter: 'c0', wikiDive: 'pub' }));
    cleanup();
    m.markShowcaseDiveOpened.mockClear();
    // The shared link: the same chapter and dive open straight away.
    useMindmapStore.setState({ wikiChapter: 'c0', wikiDive: 'pub' });
    const again = await diveBox();
    expect(await again.findByText('Every subscriber.')).toBeTruthy();
  });

  it('a link to a dive this reader cannot see opens none and leaves the link', async () => {
    useMindmapStore.setState({ wikiChapter: 'c0', wikiDive: 'someone-elses-private' });
    const box = await diveBox();
    expect(topic(box, /Who gets a push/)).toBeTruthy();
    await waitFor(() => expect(useMindmapStore.getState().wikiDive).toBeNull());
    expect(box.queryByText('Every subscriber.')).toBeNull();
  });

  it('lists the topics: a published one opens at once and counts, a suggested one is New; an example question', async () => {
    m.aiConfig.mockResolvedValue({ capabilities: { chat: true } });
    const box = await diveBox();
    expect(topic(box, /Who gets a push.*In the showcase/)).toBeTruthy();
    expect(topic(box, /The retry queue.*New/)).toBeTruthy();
    await box.findByRole('textbox', { name: 'Or dive into' });
    fireEvent.click(box.getByRole('button', { name: 'What does queue.ts do, step by step?' }));
    expect((box.getByRole('textbox', { name: 'Or dive into' }) as HTMLInputElement).value).toBe('What does queue.ts do, step by step?');

    fireEvent.click(topic(box, /Who gets a push/));
    await box.findByText('Every subscriber.');
    expect(box.getByText('Part of the showcase — every reader sees it.')).toBeTruthy();
    expect(m.markShowcaseDiveOpened).toHaveBeenCalledWith('m1', 'pub');
    expect(m.aiChat).not.toHaveBeenCalled();
    expect(m.openShowcaseDiveTopic).not.toHaveBeenCalled();
  });

  it('a New topic is built live — the steps shown — and saved as the reader\'s private dive; keep → suggested', async () => {
    m.aiConfig.mockResolvedValue({ capabilities: { chat: true } });
    m.openShowcaseDiveTopic.mockResolvedValue({ dive: null, via: null });
    const s = controlledStream();
    m.aiChat.mockImplementation(() => s.gen());
    const built = dive('mine', { title: 'The retry queue', body: '### Retries\n\n- Three tries, then the dead-letter list.', sources: [{ path: 'lib/queue.ts' }], state: 'private', createdBy: 'u1' });
    m.createShowcaseDive.mockResolvedValue({ dive: built });
    m.suggestKeepShowcaseDive.mockResolvedValue({ suggestion: { id: 'sg1' } });
    const box = await diveBox();
    await box.findByRole('textbox', { name: 'Or dive into' });

    fireEvent.click(topic(box, /The retry queue.*New/));
    await waitFor(() => expect(m.aiChat).toHaveBeenCalled());
    expect(m.openShowcaseDiveTopic).toHaveBeenCalledWith('m1', 'c0', 'The retry queue');
    expect(m.aiChat).toHaveBeenCalledWith(
      'm1',
      [{ role: 'user', content: 'Dive into: The retry queue' }],
      expect.objectContaining({ surface: 'showcase', chapterId: 'c0', dive: 'The retry queue' }),
    );
    s.push({ type: 'tool_call', id: 't1', name: 'read_repo_file', args: { path: 'lib/queue.ts' } });
    await box.findByText(/Reading lib\/queue\.ts…/, undefined, { timeout: 5000 });
    expect(box.getByText('Building “The retry queue” for you…')).toBeTruthy();
    s.push({ type: 'tool_result', id: 't1', name: 'read_repo_file', result: '1\tretry()' });
    // The reloaded showcase holds the reader's new dive.
    m.getShowcase.mockResolvedValue(view(chapter({ dives: [chapter().dives[0], built] })));
    s.push({ type: 'delta', content: '### Retries\n\n- Three tries, then the dead-letter list.\n\nSources: lib/queue.ts' });
    s.push({ type: 'done' });
    s.push(null);

    await box.findByText('Three tries, then the dead-letter list.');
    expect(m.createShowcaseDive).toHaveBeenCalledWith('m1', 'c0', {
      title: 'The retry queue',
      body: '### Retries\n\n- Three tries, then the dead-letter list.',
      sources: [{ path: 'lib/queue.ts' }],
    });
    expect(m.markShowcaseDiveOpened).toHaveBeenCalledWith('m1', 'mine');
    await waitFor(() => expect(topic(box, /The retry queue.*Yours/)).toBeTruthy());
    expect(box.getByText('Only you see this.')).toBeTruthy();

    m.getShowcase.mockResolvedValue(view(chapter({ dives: [chapter().dives[0], { ...built, state: 'suggested' }] })));
    fireEvent.click(box.getByRole('button', { name: 'Keep this in the showcase' }));
    await box.findByText("Suggested — the map's owner decides whether every reader gets it.");
    expect(m.suggestKeepShowcaseDive).toHaveBeenCalledWith('m1', 'mine');
    await waitFor(() => expect(topic(box, /The retry queue.*Suggested/)).toBeTruthy());
  });

  it('free text: a typed topic is built the same way', async () => {
    m.aiConfig.mockResolvedValue({ capabilities: { chat: true } });
    m.openShowcaseDiveTopic.mockResolvedValue({ dive: null, via: null });
    m.aiChat.mockImplementation(streamOf([{ type: 'delta', content: '### Queue down\n\n- Pushes wait in memory.\n\nSources: lib/queue.ts' }, { type: 'done' }]));
    m.createShowcaseDive.mockImplementation(async (_m: string, _c: string, d: { title: string; body: string }) => ({
      dive: dive('typed', { ...d, state: 'private', createdBy: 'u1' }),
    }));
    const box = await diveBox();
    fireEvent.change(await box.findByRole('textbox', { name: 'Or dive into' }), { target: { value: '  What if the   queue is down ' } });
    fireEvent.click(box.getByRole('button', { name: 'Dive in' }));
    await box.findByText('Pushes wait in memory.');
    expect(m.openShowcaseDiveTopic).toHaveBeenCalledWith('m1', 'c0', 'What if the queue is down');
    expect(m.aiChat).toHaveBeenCalledWith('m1', expect.anything(), expect.objectContaining({ dive: 'What if the queue is down' }));
    expect(m.createShowcaseDive).toHaveBeenCalledWith('m1', 'c0', expect.objectContaining({ title: 'What if the queue is down' }));
  });

  it('reuse: a topic another reader built comes back from the server — not built again', async () => {
    m.aiConfig.mockResolvedValue({ capabilities: { chat: true } });
    const copy = dive('copy', { title: 'The retry queue', body: '- Built for someone else first.', state: 'private', createdBy: 'u1', reusedFrom: 'orig' });
    m.openShowcaseDiveTopic.mockResolvedValue({ dive: copy, via: 'reused' });
    const box = await diveBox();
    await box.findByRole('textbox', { name: 'Or dive into' });
    fireEvent.click(topic(box, /The retry queue.*New/));
    await box.findByText('Built for someone else first.');
    expect(box.getByText(/Another reader opened this topic before/)).toBeTruthy();
    expect(m.aiChat).not.toHaveBeenCalled();
    expect(m.createShowcaseDive).not.toHaveBeenCalled();
    // Reloaded: the copy is the reader's own now.
    await waitFor(() => expect(m.getShowcase).toHaveBeenCalledTimes(2));
  });

  it('a topic the sources do not cover says so and is not saved', async () => {
    m.aiConfig.mockResolvedValue({ capabilities: { chat: true } });
    m.openShowcaseDiveTopic.mockResolvedValue({ dive: null, via: null });
    m.aiChat.mockImplementation(streamOf([{ type: 'delta', content: 'UNANSWERED: nothing names the retry policy.' }, { type: 'done' }]));
    const box = await diveBox();
    await box.findByRole('textbox', { name: 'Or dive into' });
    fireEvent.click(topic(box, /The retry queue.*New/));
    await box.findByText('nothing names the retry policy.');
    expect(m.createShowcaseDive).not.toHaveBeenCalled();
  });

  it('a viewer, or a map without AI, opens what exists but builds nothing', async () => {
    setMap('view');
    m.aiConfig.mockResolvedValue({ capabilities: { chat: true } });
    let box = await diveBox();
    await screen.findByRole('complementary', { name: 'Ask about this project' });
    expect((topic(box, /The retry queue.*New/) as HTMLButtonElement).disabled).toBe(true);
    expect((topic(box, /Who gets a push/) as HTMLButtonElement).disabled).toBe(false);
    expect(box.queryByRole('textbox', { name: 'Or dive into' })).toBeNull();
    cleanup();
    resetAiCapabilities();

    setMap('edit');
    m.aiConfig.mockResolvedValue({ capabilities: { chat: false } });
    box = await diveBox();
    await waitFor(() => expect(m.aiConfig).toHaveBeenCalled());
    expect((topic(box, /The retry queue.*New/) as HTMLButtonElement).disabled).toBe(true);
    expect(box.queryByRole('textbox', { name: 'Or dive into' })).toBeNull();
  });
});
