// @vitest-environment jsdom
/**
 * The Ask box of the product wiki, against a stub server (fetch): the
 * streamed events, the sources with their maps, what is not covered, and the
 * answer into the docs of one map.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ProductAskAnswer, ProductAskInfo } from '@mindblown/core';
import { ProductAskPanel } from '../ProductAskPanel.js';

const page = (map: string, path: string) => `/?product=p1&map=${map}&view=wiki&page=${path}`;
const ANSWER: ProductAskAnswer = {
  askId: 'a1',
  body: `Dumped at night, see [docs/backup.md (Alpha)](${page('m1', 'docs/backup.md')}).`,
  unanswered: null,
  sources: [
    { kind: 'page', mapId: 'm1', mapName: 'Alpha', path: 'docs/backup.md', section: null, url: page('m1', 'docs/backup.md') },
    { kind: 'file', mapId: 'm2', mapName: 'Beta', path: 'src/load.ts', section: null, url: 'https://web.example/load.ts' },
  ],
  coveredBy: null,
  stepLimit: false,
  notCovered: [],
  docs: null,
};
const INFO: ProductAskInfo = { available: true, localOnly: false, notCovered: [] };
const CHANGE = { id: 'c1', status: 'merged', path: 'docs/new.md', heading: 'New', created: true, prNumber: 1, prUrl: 'https://web.example/1', reasons: [] };

let info: ProductAskInfo;
let answer: ProductAskAnswer;
let posts: Array<[string, unknown]>;
let asked: object;
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
/** In small pieces: an event longer than one read must not get lost. */
function stream(events: Array<[string, unknown]>): Response {
  const bytes = new TextEncoder().encode(events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(''));
  return new Response(
    new ReadableStream({
      start(c) {
        for (let i = 0; i < bytes.length; i += 50) c.enqueue(bytes.slice(i, i + 50));
        c.close();
      },
    }),
  );
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  info = INFO;
  answer = ANSWER;
  posts = [];
  asked = { docs: null, docChange: null };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url).split('/api/products/p1/wiki')[1];
      if (init?.method !== 'POST') return json(path === '/ask' ? info : asked);
      posts.push([path, JSON.parse(String(init.body ?? '{}'))]);
      if (path === '/ask') {
        return stream([
          ['maps', { maps: [{ ref: 'map1', id: 'm1', name: 'Alpha' }, { ref: 'map2', id: 'm2', name: 'Beta' }] }],
          ['tool_call', { id: 't1', label: 'Searching the code for “load”…' }],
          ['tool_result', { id: 't1' }],
          ['delta', { content: 'Dumped at night, see map1/docs/backup.md.' }],
          ['answer', answer],
          ['done', {}],
        ]);
      }
      return json(CHANGE, 201);
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const box = () => screen.findByRole('region', { name: 'Ask about this product' });
async function ask(question: string) {
  fireEvent.change(await screen.findByRole('textbox', { name: 'Your question' }), { target: { value: question } });
  fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
}

describe('Ask in the product wiki', () => {
  it('every source names its map and links there', async () => {
    render(<ProductAskPanel productId="p1" />);
    await ask('How is it backed up?');
    await screen.findByText('Sources:');
    const links = within(await box()).getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')]);
    expect(links).toEqual([
      ['docs/backup.md (Alpha)', page('m1', 'docs/backup.md')],
      ['docs/backup.md (Alpha)', page('m1', 'docs/backup.md')],
      ['src/load.ts (Beta)', 'https://web.example/load.ts'],
    ]);
  });

  it('a follow-up names the question before it, not its text', async () => {
    render(<ProductAskPanel productId="p1" />);
    await ask('How is it backed up?');
    await screen.findByText('Sources:');
    await ask('Explain more');
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts.map((p) => p[1])).toEqual([{ question: 'How is it backed up?', after: [] }, { question: 'Explain more', after: ['a1'] }]);
  });

  it('says what is not covered, and that the local model answers', async () => {
    info = { available: true, localOnly: true, notCovered: [{ id: 'm3', name: 'Gamma', reason: 'no-ai' }] };
    render(<ProductAskPanel productId="p1" />);
    expect((await screen.findByRole('note')).textContent).toBe('Some of the product is not covered. No AI may read: Gamma.');
    expect((await box()).textContent).toContain('only the local AI model');
  });

  it('is not there without an AI', async () => {
    info = { ...INFO, available: false };
    const { container } = render(<ProductAskPanel productId="p1" />);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(container.innerHTML).toBe('');
  });

  it('says when it could not be loaded, and comes back with "Try again"', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({ error: { code: 'INTERNAL', message: 'x' } }, 500));
    render(<ProductAskPanel productId="p1" />);
    expect((await screen.findByRole('alert')).textContent).toContain('could not be loaded');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await box();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('asks which map the answer belongs to, and adds it there', async () => {
    answer = { ...ANSWER, docs: { state: 'skipped', note: 'x', mapId: null, options: [{ id: 'm1', name: 'Alpha' }, { id: 'm2', name: 'Beta' }] } };
    const changed = vi.fn();
    render(<ProductAskPanel productId="p1" onDocsChanged={changed} />);
    await ask('How is it backed up?');
    fireEvent.click(within(await screen.findByRole('group', { name: 'Add this to the docs' })).getByRole('button', { name: 'Beta' }));
    await screen.findByText('Docs of the map “Beta”:');
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(posts[1]).toEqual(['/asks/a1/docs', { mapId: 'm2' }]);
  });

  it('follows an answer that adds itself, and says why one is not added', async () => {
    answer = { ...ANSWER, docs: { state: 'adding', note: null, mapId: 'm1', options: [{ id: 'm1', name: 'Alpha' }] } };
    asked = { docs: 'failed', docsNote: 'the writer broke.' };
    render(<ProductAskPanel productId="p1" />);
    await ask('How is it backed up?');
    await screen.findByText('Not added to the docs: the writer broke.');
    answer = { ...ANSWER, docs: { state: 'skipped', note: 'not everyone can read it', mapId: null, options: [] } };
    await ask('And now?');
    await screen.findByText('Not added to any docs: not everyone can read it.');
  });
});
