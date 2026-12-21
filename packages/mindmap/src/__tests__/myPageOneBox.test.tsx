// @vitest-environment jsdom
/**
 * My page 6/7 — one box. Stub data only: the API stubbed, the chat stubbed
 * at the stream (api.aiChat). An idea goes to …/my-page/ideas and is
 * confirmed in words; a question goes to the wiki Ask with origin 'my-page'
 * and its answer links the node; the guess is a toggle the person flips;
 * a local map says how long it takes, measured; no AI → ideas only; no
 * "Add this to the docs" from here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ChatSSEEvent } from '../api.js';

const m = vi.hoisted(() => ({
  aiConfig: vi.fn(),
  listRepoDocs: vi.fn(),
  fetchMyPageAskTiming: vi.fn(),
  addMyPageIdea: vi.fn(),
  aiChat: vi.fn(),
  rateReaderAsk: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...m }));

import { MyPageOneBox, askTimingNote } from '../MyPageOneBox.js';

/** A chat stream the test ends when it wants to. */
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

const box = () => screen.getByLabelText('An idea or a question') as HTMLTextAreaElement;
const type = (text: string) => fireEvent.change(box(), { target: { value: text } });

afterEach(cleanup);

beforeEach(() => {
  Element.prototype.scrollIntoView ??= () => {};
  for (const fn of Object.values(m)) fn.mockReset();
  m.aiConfig.mockResolvedValue({ capabilities: { chat: true }, policy: 'any' });
  m.listRepoDocs.mockResolvedValue({
    repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'https://forge/o/r', fileWebUrlBase: 'https://forge/o/r/blob/main/' },
    treeSha: 't',
    docs: [{ path: 'docs/export.md', sha: 'a', size: 1 }],
    truncated: false,
  });
  m.fetchMyPageAskTiming.mockResolvedValue({ policy: 'any', typicalMs: null, samples: 0 });
});

describe('MyPageOneBox', () => {
  it('an idea: guessed as one, added to later, credited to the viewer — said in words', async () => {
    m.addMyPageIdea.mockResolvedValue({ node: { id: 'n9', text: 'Export the map as PDF', parentId: 'ideas' } });
    render(<MyPageOneBox mapId="map-1" />);
    await waitFor(() => expect(m.aiConfig).toHaveBeenCalledWith('map-1'));
    type('Export the map as PDF');
    expect(screen.getByRole('radio', { name: 'Idea' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('my-page-kind-note').textContent).toContain('Looks like an idea');
    fireEvent.click(screen.getByRole('button', { name: 'Add idea' }));
    const done = await screen.findByTestId('my-page-idea-added');
    expect(done.textContent).toBe('«Export the map as PDF» — Added to later, credited to you. It comes up when the owner reviews the later list.');
    expect(m.addMyPageIdea).toHaveBeenCalledWith('map-1', 'Export the map as PDF');
    expect(m.aiChat).not.toHaveBeenCalled();
    expect(box().value).toBe('');
  });

  it('"Where is the export?": the wiki Ask from My page; progress while it runs; the answer links the node; nothing offered for the wiki', async () => {
    const s = controlledStream();
    m.aiChat.mockImplementation(() => s.gen());
    render(<MyPageOneBox mapId="map-1" />);
    await waitFor(() => expect(m.listRepoDocs).toHaveBeenCalled());
    type('Where is the export?');
    expect(screen.getByRole('radio', { name: 'Question' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

    await waitFor(() => expect(m.aiChat).toHaveBeenCalled());
    const [mapId, messages, opts] = m.aiChat.mock.calls[0];
    expect(mapId).toBe('map-1');
    expect(messages).toEqual([{ role: 'user', content: 'Where is the export?' }]);
    expect(opts).toMatchObject({ surface: 'showcase', origin: 'my-page', page: null });
    expect(await screen.findByText(/Thinking/)).toBeTruthy();

    s.push({ type: 'tool_call', id: 't1', name: 'search_nodes', args: { query: 'export' } });
    expect(await screen.findByText(/Looking through the map/)).toBeTruthy();
    s.push({ type: 'tool_result', id: 't1', name: 'search_nodes', result: [] });
    s.push({ type: 'delta', content: '[Export to CSV](/?map=map-1&node=n1), under Views — done.\n\nSources: the map; docs/export.md' });
    s.push({ type: 'ask_saved', askId: 'ask-1', docs: null });
    s.push({ type: 'done' });
    s.push(null);

    const link = (await screen.findByRole('link', { name: 'Export to CSV' })) as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('/?map=map-1&node=n1');
    expect(screen.getByRole('link', { name: /export\.md/ })).toBeTruthy();
    expect(screen.queryByText('Add this to the docs')).toBeNull();
    expect(screen.queryByText(/Suggest adding this/)).toBeNull();
    expect(m.addMyPageIdea).not.toHaveBeenCalled();
    // The timing is read again once the answer is in.
    await waitFor(() => expect(m.fetchMyPageAskTiming).toHaveBeenCalledTimes(2));
  });

  it('the guess is a toggle: a question-looking idea is sent as an idea when flipped', async () => {
    m.addMyPageIdea.mockResolvedValue({ node: { id: 'n9', text: 'How about dark mode?', parentId: 'ideas' } });
    render(<MyPageOneBox mapId="map-1" />);
    await waitFor(() => expect(m.aiConfig).toHaveBeenCalled());
    type('How about dark mode?');
    expect(screen.getByRole('radio', { name: 'Question' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('radio', { name: 'Idea' }));
    expect(screen.getByTestId('my-page-kind-note').textContent).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Add idea' }));
    await screen.findByTestId('my-page-idea-added');
    expect(m.addMyPageIdea).toHaveBeenCalledWith('map-1', 'How about dark mode?');
    expect(m.aiChat).not.toHaveBeenCalled();
  });

  it('on a local map, the running answer says how long it takes here — measured', async () => {
    m.aiConfig.mockResolvedValue({ capabilities: { chat: true }, policy: 'local' });
    m.fetchMyPageAskTiming.mockResolvedValue({ policy: 'local', typicalMs: 42_000, samples: 5 });
    const s = controlledStream();
    m.aiChat.mockImplementation(() => s.gen());
    render(<MyPageOneBox mapId="map-1" />);
    await waitFor(() => expect(m.fetchMyPageAskTiming).toHaveBeenCalled());
    type('Where is the export?');
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    const note = await screen.findByTestId('ask-running-note');
    expect(note.textContent).toMatch(/^\d+ s so far\. On this map's local model this takes about 42 s \(measured over the last 5 answers\)\.$/);
    s.push({ type: 'done' });
    s.push(null);
  });

  it('a map whose AI policy turns the AI off: ideas only, said so', async () => {
    m.aiConfig.mockResolvedValue({ capabilities: { chat: false }, policy: 'none' });
    render(<MyPageOneBox mapId="map-1" />);
    await waitFor(() => expect((screen.getByRole('radio', { name: 'Question' }) as HTMLButtonElement).disabled).toBe(true));
    type('Where is the export?');
    expect(screen.getByRole('radio', { name: 'Idea' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('my-page-kind-note').textContent).toContain('Questions are off');
    expect(screen.getByRole('button', { name: 'Add idea' })).toBeTruthy();
  });
});

describe('askTimingNote', () => {
  it('only on a local map; honest when nothing is timed yet', () => {
    expect(askTimingNote(null)).toBeNull();
    expect(askTimingNote({ policy: 'any', typicalMs: 5_000, samples: 3 })).toBeNull();
    expect(askTimingNote({ policy: 'local', typicalMs: null, samples: 0 })).toContain('the first answer here is being timed now');
    expect(askTimingNote({ policy: 'local', typicalMs: 3_000, samples: 1 })).toBe("On this map's local model this takes about 3 s (measured over the last 1 answer).");
  });
});
