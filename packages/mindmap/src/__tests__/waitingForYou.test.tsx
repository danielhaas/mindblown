// @vitest-environment jsdom
/**
 * My page 5/7 — "Waiting for you": the viewer's asks and decidable
 * proposals, three at a time, answered through the same api calls as the
 * Questions card and the Approvals page. Stub data only; the API module is
 * mocked, the components are the real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { AskRow, OpenProposal } from '@mindblown/core';

vi.mock('../api.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../api.js')>();
  return {
    ...real,
    fetchAsks: vi.fn(),
    answerAsk: vi.fn(),
    fetchOpenProposals: vi.fn(),
    decideProposal: vi.fn(),
    fetchReleaseForecast: vi.fn(async () => ({ releases: [] })),
    fetchMyIdeas: vi.fn(async () => ({ ideas: [] })),
  };
});

import * as api from '../api.js';
import { WaitingForYou, isAskForViewer, waitingItems } from '../WaitingForYou.js';
import { MyPage } from '../MyPage.js';
import { useMindmapStore } from '../store.js';
import { ASK, MAP_ID } from './needsYouFixtures.js';

const m = vi.mocked(api);
const ME = { id: 'u1', name: 'Rita Muster', email: 'r@x' };

const route = (userId: string | null, anyone = false) => ({
  userId,
  userName: null,
  anyone,
  whoKnows: null,
  urgent: false,
  routedBy: null,
  routedAt: '2026-12-01T00:00:00.000Z',
  source: 'member' as const,
  notifiedAt: null,
});

const ask = (id: string, firstSeenAt: string, extra: Partial<AskRow> = {}, answerer = 'Dan'): AskRow => ({
  ...ASK,
  ask: { ...ASK.ask, id, title: `Question ${id}`, question: `What about ${id}?`, answerer },
  firstSeenAt,
  route: route('u1'),
  ...extra,
});

const proposal = (nodeId: string, createdAt: string, extra: Partial<OpenProposal> = {}): OpenProposal => ({
  nodeId,
  mapId: MAP_ID,
  mapName: 'Bike shop',
  title: `Proposal ${nodeId}`,
  description: 'Goals read better.',
  kind: 'addition',
  anchor: null,
  proposer: { kind: 'user', userId: 'r1' },
  proposerName: 'Maren',
  stage: 'proposed',
  approval: { state: 'proposed', merge: 'pr-only', by: null, at: createdAt },
  declineReason: null,
  mergedInto: null,
  supporters: [],
  commentCount: 0,
  createdAt,
  canDecide: true,
  ...extra,
});

function asksOf(items: AskRow[]) {
  m.fetchAsks.mockResolvedValue({ items, counts: {} as never, pushedAt: ASK.pushedAt, meta: null, now: ASK.pushedAt });
}

beforeEach(() => {
  vi.clearAllMocks();
  asksOf([]);
  m.fetchOpenProposals.mockResolvedValue({ items: [] });
  useMindmapStore.setState({ user: ME as never, viewRole: 'all' as never, currentMapId: MAP_ID, currentMap: { id: MAP_ID, name: 'Bike shop', description: '' } as never });
});
afterEach(cleanup);

describe('isAskForViewer / waitingItems', () => {
  it('routed to me, not to someone else or to anyone; unrouted by my answerer name', () => {
    expect(isAskForViewer(ask('a', '2026-12-01'), ME)).toBe(true);
    expect(isAskForViewer(ask('a', '2026-12-01', { route: route('u2') }), ME)).toBe(false);
    expect(isAskForViewer(ask('a', '2026-12-01', { route: route(null, true) }), ME)).toBe(false);
    expect(isAskForViewer(ask('a', '2026-12-01', { route: null }, 'Rita'), ME)).toBe(true);
    expect(isAskForViewer(ask('a', '2026-12-01', { route: null }, 'Dan'), ME)).toBe(false);
    expect(isAskForViewer(ask('a', '2026-12-01', { status: 'answered' }), ME)).toBe(false);
  });

  it('this map\'s decidable proposals with the asks, oldest first', () => {
    const items = waitingItems(
      [ask('a2', '2026-12-03T00:00:00Z'), ask('a1', '2026-12-01T00:00:00Z')],
      [
        proposal('p1', '2026-12-02T00:00:00Z'),
        proposal('p-other-map', '2026-11-01T00:00:00Z', { mapId: 'other' }),
        proposal('p-no-right', '2026-11-01T00:00:00Z', { canDecide: false }),
        proposal('p-accepted', '2026-11-01T00:00:00Z', { stage: 'accepted' }),
      ],
      MAP_ID,
      ME,
    );
    expect(items.map((i) => i.key)).toEqual([`ask|${MAP_ID}|a1`, 'proposal|p1', `ask|${MAP_ID}|a2`]);
  });
});

describe('WaitingForYou', () => {
  it('empty: says so plainly', async () => {
    render(<WaitingForYou mapId={MAP_ID} />);
    expect(await screen.findByText('Nothing waiting for you.')).toBeTruthy();
    expect(m.fetchAsks).toHaveBeenCalledWith({ mapId: MAP_ID }, { status: 'open', notYet: true });
  });

  it('shows three, oldest first; "N more" shows the rest', async () => {
    asksOf([ask('a1', '2026-12-01T00:00:00Z'), ask('a2', '2026-12-02T00:00:00Z'), ask('a4', '2026-12-04T00:00:00Z'), ask('a5', '2026-12-05T00:00:00Z')]);
    m.fetchOpenProposals.mockResolvedValue({ items: [proposal('p3', '2026-12-03T00:00:00Z')] });
    render(<WaitingForYou mapId={MAP_ID} />);
    await screen.findByText('Question a1');
    expect(screen.getAllByTestId('waiting-ask')).toHaveLength(2);
    expect(screen.getAllByTestId('waiting-proposal')).toHaveLength(1);
    expect(screen.queryByText('Question a4')).toBeNull();
    fireEvent.click(screen.getByTestId('waiting-more'));
    expect(screen.getByText('Question a4')).toBeTruthy();
    expect(screen.getByText('Question a5')).toBeTruthy();
    expect(screen.queryByTestId('waiting-more')).toBeNull();
  });

  it('"2 more" counts what is hidden', async () => {
    asksOf(['a1', 'a2', 'a3', 'a4', 'a5'].map((id, n) => ask(id, `2026-12-0${n + 1}T00:00:00Z`)));
    render(<WaitingForYou mapId={MAP_ID} />);
    expect((await screen.findByTestId('waiting-more')).textContent).toBe('2 more');
  });

  it('an ask answered here goes through answer_ask exactly as the Asks page, and leaves the list', async () => {
    asksOf([ask('a1', '2026-12-01T00:00:00Z', { ask: { ...ASK.ask, id: 'a1', title: 'Question a1', options: ['Recharts', 'visx'] } })]);
    m.answerAsk.mockResolvedValue({ ask: { ...ASK, status: 'answered', answeredBy: 'Rita', writes: [] }, plan: {} as never, ok: true, node: null });
    render(<WaitingForYou mapId={MAP_ID} />);
    const card = await screen.findByTestId('waiting-ask');
    // The context link: the node it holds up.
    expect(within(card).getByText(/Node “Pick a chart library”/)).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: 'Recharts' }));
    fireEvent.click(within(card).getByRole('button', { name: 'Answer' }));
    await waitFor(() => expect(m.answerAsk).toHaveBeenCalledWith(MAP_ID, 'a1', expect.objectContaining({ action: 'answered', decision: 'Recharts', by: 'Rita' })));
    await screen.findByText('✓ Answered: Question a1');
    expect(screen.queryByTestId('waiting-ask')).toBeNull();
  });

  it('a step handed to me: Done answers it; one handed to someone else is not here', async () => {
    const step = (id: string, to: string) => ask(id, '2026-12-01T00:00:00Z', { route: route(to), ask: { ...ASK.ask, id, title: `Step ${id}`, options: ['Done', 'Fleet can do it'] } });
    asksOf([step('step-n1', 'u1'), step('step-n2', 'u2')]);
    m.answerAsk.mockResolvedValue({ ask: { ...ASK, status: 'answered', writes: [] }, plan: {} as never, ok: true, node: null });
    render(<WaitingForYou mapId={MAP_ID} />);
    const card = await screen.findByTestId('waiting-ask');
    fireEvent.click(within(card).getByRole('button', { name: 'Done' }));
    fireEvent.click(within(card).getByRole('button', { name: 'Answer' }));
    await screen.findByText('✓ Answered: Step step-n1');
    expect(m.answerAsk).toHaveBeenCalledWith(MAP_ID, 'step-n1', expect.objectContaining({ action: 'answered', decision: 'Done' }));
  });

  it('a step handed to me whose predecessor is open: folded under "Not yet", not in the list or the count (Delegate 2/3)', async () => {
    const step = (id: string, waitingFor?: NonNullable<AskRow['ask']['waitingFor']>) =>
      ask(id, '2026-12-01T00:00:00Z', { route: route('u1'), ask: { ...ASK.ask, id, title: `Step ${id}`, options: ['Done', 'Fleet can do it'], unblocks: { ...ASK.ask.unblocks, node_id: id.slice(5) }, waitingFor } });
    const rows = [step('step-due'), step('step-later', [{ nodeId: 'lab-a', title: 'Lab check stage A', mapId: null }])];
    expect(waitingItems(rows, [], MAP_ID, ME).map((i) => i.key)).toEqual([`ask|${MAP_ID}|step-due`]);
    asksOf(rows);
    render(<WaitingForYou mapId={MAP_ID} />);
    expect(await screen.findAllByTestId('waiting-ask')).toHaveLength(1);
    const fold = screen.getByTestId('waiting-not-yet') as HTMLDetailsElement;
    expect(fold.open).toBe(false);
    expect(fold.querySelector('summary')!.textContent).toBe('Not yet (1)');
    const row = within(fold).getByTestId('not-yet-row');
    expect(row.querySelector('a')!.getAttribute('href')).toBe(`/?map=${MAP_ID}&node=later`);
    expect(within(row).getByTestId('waiting-for').textContent).toBe('waiting for: Lab check stage A');
    expect(within(row).getByText('Lab check stage A').getAttribute('href')).toBe(`/?map=${MAP_ID}&node=lab-a`);
  });

  it('an ask that was settled meanwhile leaves the list and says so, not "Answered"', async () => {
    asksOf([ask('a1', '2026-12-01T00:00:00Z')]);
    m.answerAsk.mockResolvedValue({ alreadyResolved: 'PR #791 is closed and the ticket is "Done"', ok: true, ask: null, plan: null, node: null });
    render(<WaitingForYou mapId={MAP_ID} />);
    const card = await screen.findByTestId('waiting-ask');
    fireEvent.click(within(card).getByRole('button', { name: 'Recharts' }));
    fireEvent.click(within(card).getByRole('button', { name: 'Answer' }));
    await screen.findByText('Already resolved: PR #791 is closed and the ticket is "Done". Nothing was written.');
    expect(screen.queryByTestId('waiting-ask')).toBeNull();
    expect(screen.queryByText(/✓ Answered/)).toBeNull();
  });

  it('an answer that fails stays, with why', async () => {
    asksOf([ask('a1', '2026-12-01T00:00:00Z')]);
    m.answerAsk.mockRejectedValue(new Error('boom'));
    render(<WaitingForYou mapId={MAP_ID} />);
    const card = await screen.findByTestId('waiting-ask');
    fireEvent.click(within(card).getByRole('button', { name: 'Recharts' }));
    fireEvent.click(within(card).getByRole('button', { name: 'Answer' }));
    await screen.findByText('boom');
    expect(screen.getByTestId('waiting-ask')).toBeTruthy();
  });

  it('a proposal decided here goes through decideProposal and leaves the list', async () => {
    m.fetchOpenProposals.mockResolvedValue({ items: [proposal('p1', '2026-12-01T00:00:00Z')] });
    m.decideProposal.mockResolvedValue({} as never);
    render(<WaitingForYou mapId={MAP_ID} />);
    fireEvent.click(await screen.findByTestId('proposal-accept'));
    await waitFor(() => expect(m.decideProposal).toHaveBeenCalledWith(MAP_ID, 'p1', { decision: 'accept' }));
    await screen.findByText(/✓ Created: Proposal p1/);
    expect(screen.queryByTestId('waiting-proposal')).toBeNull();
  });

  it('a review shows the three blocks; a correction leaves the list for "Not yet" and the review comes back', async () => {
    const row = (waitingFor?: AskRow['ask']['waitingFor']) => {
      const a = ask('step-r', '2026-12-01T00:00:00Z');
      return { ...a, ask: { ...a.ask, options: ['Confirm', 'Correction'], review: { idea: 'A lamp.', built: 'A dimmer.', tested: 'On the bench.', source: 'text' as const, text: null }, ...(waitingFor ? { waitingFor } : {}) } };
    };
    asksOf([row()]);
    m.answerAsk.mockResolvedValue({ ask: { ...row(), status: 'answered', writes: [] }, plan: {}, ok: true, node: null } as never);
    render(<WaitingForYou mapId={MAP_ID} />);
    const card = await screen.findByTestId('waiting-ask');
    expect(within(card).getByTestId('review-built').textContent).toContain('A dimmer.');
    expect(within(card).queryByRole('button', { name: 'Answer' })).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: 'Correct…' }));
    fireEvent.change(screen.getByLabelText('What is wrong'), { target: { value: 'Red, please' } });
    asksOf([row([{ nodeId: 'c1', title: 'Correction: Red, please', mapId: null, correction: true }])]);
    fireEvent.click(screen.getByRole('button', { name: 'Send correction' }));
    expect((await screen.findByTestId('waiting-not-yet')).textContent).toContain('correction in progress: Correction: Red, please');
    expect(m.answerAsk).toHaveBeenCalledWith(MAP_ID, 'step-r', { action: 'answered', decision: 'Correction: Red, please', by: 'Rita' });
    expect(screen.queryByTestId('waiting-ask')).toBeNull();
    asksOf([row()]);
    useMindmapStore.setState((s) => ({ asksRev: s.asksRev + 1 }));
    expect(await screen.findByTestId('waiting-ask')).toBeTruthy();
  });

  it('sits on My page: "Answer" opens it', async () => {
    asksOf([ask('a1', '2026-12-01T00:00:00Z')]);
    render(<MyPage />);
    expect(await screen.findByText('Waiting for you')).toBeTruthy();
    expect(screen.queryByText('Question a1')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Answer' }));
    expect(await screen.findByText('Question a1')).toBeTruthy();
  });
});
