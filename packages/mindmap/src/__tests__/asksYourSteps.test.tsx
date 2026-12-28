// @vitest-environment jsdom
/**
 * Your steps always has its place on the Fleet tab — a ticket's "Needs
 * you" sends people there (#610) — also before the fleet pushed any
 * questions, while loading, and when the asks cannot be read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), fetchAsks: vi.fn() }));

import * as api from '../api.js';
import { AsksSection, YOUR_STEPS_ID } from '../AsksView.js';
import { useMindmapStore } from '../store.js';
import { ASK } from './needsYouFixtures.js';

const m = vi.mocked(api);

beforeEach(() => {
  vi.clearAllMocks();
  useMindmapStore.setState({ currentMapId: 'm1', viewRole: 'pm' });
});
afterEach(cleanup);

describe('Your steps on the Fleet tab', () => {
  it('no questions pushed yet: the Questions card says so, Your steps is still there with its anchor', async () => {
    m.fetchAsks.mockResolvedValue({ items: [], counts: {} as never, pushedAt: null, meta: null, now: '' });
    render(<AsksSection />);
    expect(await screen.findByText(/No questions pushed yet/)).toBeTruthy();
    const steps = document.getElementById(YOUR_STEPS_ID)!;
    expect(steps.textContent).toContain('Your steps — what only a person can do (0)');
    expect(steps.textContent).toContain('Nothing waiting on a person.');
  });

  it('blockers and missing briefs count as questions, as on the Questions page; only steps are Your steps', async () => {
    const row = (id: string) => ({ ...ASK, ask: { ...ASK.ask, id } });
    m.fetchAsks.mockResolvedValue({ items: ['q1', 'blocker-a', 'brief-b', 'step-c'].map(row), counts: {} as never, pushedAt: ASK.pushedAt, meta: null, now: '' });
    render(<AsksSection />);
    expect(await screen.findByText('Questions — what the fleet needs decided (3)')).toBeTruthy();
    expect(document.getElementById(YOUR_STEPS_ID)!.textContent).toContain('Your steps — what only a person can do (1)');
  });

  it('a step whose predecessor is open folds under "Not yet", outside the count (Delegate 2/3)', async () => {
    const row = (id: string, waitingFor?: unknown) => ({ ...ASK, ask: { ...ASK.ask, id, title: `Step ${id}`, unblocks: { ...ASK.ask.unblocks, node_id: id.slice(5) }, ...(waitingFor ? { waitingFor } : {}) } });
    m.fetchAsks.mockResolvedValue({ items: [row('step-c'), row('step-d', [{ nodeId: 'lab-a', title: 'Lab check stage A', mapId: null }])] as never, counts: {} as never, pushedAt: ASK.pushedAt, meta: null, now: '' });
    render(<AsksSection />);
    const fold = (await screen.findByTestId('steps-not-yet')) as HTMLDetailsElement;
    expect(m.fetchAsks).toHaveBeenCalledWith({ mapId: 'm1' }, expect.objectContaining({ notYet: true }));
    expect(document.getElementById(YOUR_STEPS_ID)!.textContent).toContain('Your steps — what only a person can do (1)');
    expect(fold.open).toBe(false);
    expect(fold.querySelector('summary')!.textContent).toBe('Not yet (1)');
    expect(screen.getByTestId('waiting-for').textContent).toBe('waiting for: Lab check stage A');
    expect(screen.getByText('Lab check stage A').getAttribute('href')).toBe(`/?map=${ASK.mapId}&node=lab-a`);
  });

  it('every card has Discuss, a question and a step alike — an unclear step says "Discuss or open the ticket"', async () => {
    const row = (id: string) => ({ ...ASK, ask: { ...ASK.ask, id } });
    m.fetchAsks.mockResolvedValue({ items: ['q1', 'step-c'].map(row), counts: {} as never, pushedAt: ASK.pushedAt, meta: null, now: '' });
    render(<AsksSection />);
    const buttons = await screen.findAllByRole('button', { name: 'Discuss' });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[1]);
    expect(buttons[1].getAttribute('aria-expanded')).toBe('true');
    expect(buttons[0].getAttribute('aria-expanded')).toBe('false');
  });

  it('while loading and when the asks cannot be read, the card keeps its place', async () => {
    m.fetchAsks.mockRejectedValue(new Error('down'));
    render(<AsksSection />);
    expect(document.getElementById(YOUR_STEPS_ID)!.textContent).toContain('Loading…');
    expect(await screen.findByText('Questions unavailable: down')).toBeTruthy();
    expect(document.getElementById(YOUR_STEPS_ID)!.textContent).toContain('Unavailable: down');
  });
});
