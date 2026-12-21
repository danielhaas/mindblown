// @vitest-environment jsdom
/**
 * My page: the map's name and its description's first sentence; a headline
 * (ideas built / in progress, decisions waiting, the finish line) with one
 * primary action; everything else a collapsed summary row, expanded state
 * in the URL. "Your ideas" (2/7) groups each credited node by state, five
 * per group, a row opening its panel. Stub data only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import type { AskRow } from '@mindblown/core';

const { fetchReleaseForecast, fetchMyIdeas, fetchAsks, fetchOpenProposals } = vi.hoisted(() => ({
  fetchReleaseForecast: vi.fn(),
  fetchMyIdeas: vi.fn(),
  fetchAsks: vi.fn(),
  fetchOpenProposals: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../api.js')>();
  // The one box (6/7, its own test): stubbed so nothing reaches the network.
  return {
    ...real,
    fetchReleaseForecast,
    fetchMyIdeas,
    fetchAsks,
    fetchOpenProposals,
    aiConfig: vi.fn(async () => ({ capabilities: { chat: true }, policy: 'any' })),
    listRepoDocs: vi.fn(async () => Promise.reject(new Error('no repo'))),
    fetchMyPageAskTiming: vi.fn(async () => ({ policy: 'any', typicalMs: null, samples: 0 })),
  };
});

import { MyPage, myPageAction, myPageHeadline } from '../MyPage.js';
import { useMindmapStore } from '../store.js';
import { ASK } from './needsYouFixtures.js';

const ME = { id: 'u1', name: 'Rita Muster', email: 'r@x' };

const row = (p: Record<string, unknown>) => ({
  versionId: 'v1', versionName: 'V1', versionStatus: 'active', sortOrder: 1, targetDate: '2027-03-20',
  leaves: 18, noEstimateLeaves: 0, totalEffort: 18, remainingEffort: 6, remainingTickets: 6,
  effectiveStartDate: null, plannedFinishDate: '2027-03-10', velocityAdjustedFinishDate: '2027-03-14',
  ticketModelFinishDate: null, unestimatedOpenLeaves: 0,
  confidence: { level: 'agree', divergenceDays: 0, unestimatedOpenLeaves: 0, note: '' },
  slipPlannedDays: null, slipVelocityDays: null, slipTicketDays: null,
  plannedFinishDeltaDays7d: null, velocityFinishDeltaDays7d: null,
  ...p,
});

const idea = (p: Record<string, unknown>) => ({
  id: 'i', text: 'Idea', state: 'in_progress', note: null, description: null,
  verificationText: null, verificationUrl: null, prs: [], children: [], deletedAt: null, createdAt: null,
  ...p,
});

const ask = (id: string, firstSeenAt: string): AskRow => ({
  ...ASK,
  ask: { ...ASK.ask, id, title: `Question ${id}`, question: `What about ${id}?` },
  firstSeenAt,
  route: { userId: 'u1', userName: null, anyone: false, whoKnows: null, urgent: false, routedBy: null, routedAt: firstSeenAt, source: 'member', notifiedAt: null },
});

function asksOf(items: AskRow[]) {
  fetchAsks.mockResolvedValue({ items, counts: {}, pushedAt: ASK.pushedAt, meta: null, now: ASK.pushedAt });
}

/** 20 ideas: 12 built, 2 built differently, 3 in progress, 3 later — day N is idea N. */
const twenty = () => {
  const states = [...Array(12).fill('built'), 'built_differently', 'built_differently', 'in_progress', 'in_progress', 'in_progress', 'later', 'later', 'later'];
  return states.map((state, n) => idea({ id: `i${n}`, text: `Idea ${n}`, state, createdAt: `2026-11-${String(n + 1).padStart(2, '0')}T00:00:00Z` }));
};

afterEach(cleanup);

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, '', '/');
  fetchReleaseForecast.mockReset().mockResolvedValue({ releases: [] });
  fetchMyIdeas.mockReset().mockResolvedValue({ ideas: [] });
  fetchAsks.mockReset();
  asksOf([]);
  fetchOpenProposals.mockReset().mockResolvedValue({ items: [] });
  useMindmapStore.setState({
    user: ME as never,
    currentMapId: 'map-1',
    currentMap: { id: 'map-1', name: 'Bike shop', description: 'An online shop for used bikes. Built by two people.' } as never,
    activeView: 'me',
    mapAccess: null,
  });
});

describe('MyPage', () => {
  it('shows the name, the first sentence and the finish line', async () => {
    fetchReleaseForecast.mockResolvedValue({ releases: [row({})] });
    const { getByText, findByTestId, queryByText } = render(<MyPage />);
    expect(getByText('Bike shop')).toBeTruthy();
    expect(getByText('An online shop for used bikes.')).toBeTruthy();
    expect(queryByText(/Built by two people/)).toBeNull();
    expect((await findByTestId('my-page-finish-line')).textContent).toBe('V1: 12 of 18 done · forecast 14 Mar');
    expect(fetchReleaseForecast).toHaveBeenCalledWith('map-1');
  });

  it('no release planned: no finish line at all', async () => {
    const { findByTestId, queryByTestId } = render(<MyPage />);
    await findByTestId('my-page-headline-text');
    expect(queryByTestId('my-page-finish-line')).toBeNull();
  });

  it('"Open the map" opens the mindmap', async () => {
    const { getByText } = render(<MyPage />);
    fireEvent.click(getByText(/Open the map/));
    await waitFor(() => expect(useMindmapStore.getState().activeView).toBe('mindmap'));
  });
});

describe('MyPage — headline and one action', () => {
  it('0 ideas, nothing waiting: one sentence and the one box, no rows', async () => {
    const { findByTestId, getByTestId, queryAllByTestId, queryByRole } = render(<MyPage />);
    expect((await findByTestId('my-page-headline-text')).textContent).toBe(
      'Nothing of yours is on this map yet — share an idea or ask a question.',
    );
    expect(within(getByTestId('my-page-action')).getByTestId('my-page-one-box')).toBeTruthy();
    expect(queryAllByTestId(/^my-page-row-/).filter((e) => e.tagName === 'SECTION')).toHaveLength(0);
    expect(queryByRole('button', { name: 'Answer' })).toBeNull();
  });

  it('0 ideas, 2 asks waiting: says so, "Answer"', async () => {
    asksOf([ask('a1', '2026-12-01T00:00:00Z'), ask('a2', '2026-12-02T00:00:00Z')]);
    const { findByTestId, getByRole, queryByTestId } = render(<MyPage />);
    expect((await findByTestId('my-page-headline-text')).textContent).toBe('2 things need a decision from you.');
    expect(getByRole('button', { name: 'Answer' })).toBeTruthy();
    expect(queryByTestId('my-page-row-ideas')).toBeNull();
  });

  it('20 ideas, 2 asks waiting: the headline, "Answer", collapsed rows — no list longer than 5 without a click', async () => {
    fetchMyIdeas.mockResolvedValue({ ideas: twenty() });
    asksOf([ask('a1', '2026-12-01T00:00:00Z'), ask('a2', '2026-12-02T00:00:00Z')]);
    const { findByTestId, getByRole, getByTestId, queryAllByTestId, getByText, findAllByTestId } = render(<MyPage />);
    expect((await findByTestId('my-page-headline-text')).textContent).toBe(
      '14 of your 20 ideas are built, 3 in progress — 2 things need a decision from you.',
    );
    expect(getByRole('button', { name: 'Answer' })).toBeTruthy();
    // Collapsed: nothing listed yet.
    expect(queryAllByTestId('idea-row')).toHaveLength(0);
    expect(queryAllByTestId('waiting-ask')).toHaveLength(0);
    expect(within(getByTestId('my-page-row-ideas')).getByTestId('my-page-row-summary').textContent).toBe(
      '— 20 · 12 built, 2 built differently, 3 in progress, 3 later',
    );
    expect(within(getByTestId('my-page-row-waiting')).getByTestId('my-page-row-summary').textContent).toBe('— 2 to answer');
    // The one box is a row too, not the action.
    expect(within(getByTestId('my-page-action')).queryByTestId('my-page-one-box')).toBeNull();
    expect(getByTestId('my-page-row-box')).toBeTruthy();

    fireEvent.click(getByRole('button', { name: 'Answer' }));
    expect(await findAllByTestId('waiting-ask')).toHaveLength(2);
    expect(new URLSearchParams(window.location.search).get('open')).toBe('waiting');

    fireEvent.click(getByText('Your ideas'));
    const groups = await findAllByTestId('idea-group');
    expect(groups.map((g) => within(g).queryAllByTestId('idea-row').length)).toEqual([5, 2, 3, 3]);
    // Newest first within a group.
    expect(within(groups[0]).getAllByTestId('idea-row').map((r) => r.querySelector('button')!.textContent)).toEqual([
      'BuiltIdea 11', 'BuiltIdea 10', 'BuiltIdea 9', 'BuiltIdea 8', 'BuiltIdea 7',
    ]);
    fireEvent.click(within(groups[0]).getByText('Show all 12'));
    expect(within(groups[0]).getAllByTestId('idea-row')).toHaveLength(12);
    expect(new URLSearchParams(window.location.search).get('open')).toBe('waiting,ideas');
  });

  it('an idea finished since the last visit: "See what was built" opens Your ideas; the next visit is quiet', async () => {
    fetchMyIdeas.mockResolvedValue({ ideas: [idea({ id: 'b', text: 'Photo upload', state: 'built' }), idea({ id: 'p', text: 'Bike search' })] });
    const first = render(<MyPage />);
    expect((await first.findByTestId('my-page-headline-text')).textContent).toBe('1 of your 2 ideas is built, 1 in progress.');
    fireEvent.click(await first.findByRole('button', { name: 'See what was built' }));
    expect((await first.findAllByTestId('idea-row')).length).toBe(2);
    first.unmount();
    expect(window.location.search).toBe('');

    const again = render(<MyPage />);
    await again.findByTestId('my-page-headline-text');
    await waitFor(() => expect(within(again.getByTestId('my-page-action')).getByTestId('my-page-one-box')).toBeTruthy());
    expect(again.queryByRole('button', { name: 'See what was built' })).toBeNull();
  });

  it('the pure pick: waiting first, then a new outcome, then the box', () => {
    expect(myPageAction(1, 3)).toBe('answer');
    expect(myPageAction(0, 1)).toBe('see-built');
    expect(myPageAction(0, 0)).toBe('box');
    expect(myPageHeadline([idea({ state: 'built' }) as never], 1)).toBe('1 of your 1 idea is built — 1 thing needs a decision from you.');
  });

  it('a link with ?open=ideas opens that row', async () => {
    window.history.replaceState(null, '', '/?view=me&open=ideas');
    fetchMyIdeas.mockResolvedValue({ ideas: [idea({ id: 'l', text: 'Gift cards', state: 'later' })] });
    const { findAllByTestId } = render(<MyPage />);
    expect(await findAllByTestId('idea-row')).toHaveLength(1);
  });
});

describe('MyPage — Your ideas (2/7)', () => {
  /** Ideas sit one click below the headline. */
  async function openIdeas(utils: ReturnType<typeof render>) {
    fireEvent.click(await utils.findByText('Your ideas'));
  }

  it('labels five credited ideas in different states, in plain words', async () => {
    fetchMyIdeas.mockResolvedValue({
      ideas: [
        idea({ id: 'd', text: 'Fax orders', state: 'dropped', note: 'Nobody faxes any more.', deletedAt: '2026-12-01T00:00:00Z' }),
        idea({ id: 'l', text: 'Gift cards', state: 'later' }),
        idea({ id: 'p', text: 'Bike search', state: 'in_progress' }),
        idea({ id: 'x', text: 'Price export', state: 'built_differently', note: 'CSV instead of PDF — the bank reads CSV.' }),
        idea({ id: 'b', text: 'Photo upload', state: 'built' }),
      ],
    });
    const utils = render(<MyPage />);
    await openIdeas(utils);
    const rows = await utils.findAllByTestId('idea-row');
    expect(fetchMyIdeas).toHaveBeenCalledWith('map-1');
    expect(rows.map((r) => r.querySelector('button')!.textContent)).toEqual([
      'BuiltPhoto upload',
      'Built differentlyPrice exportCSV instead of PDF — the bank reads CSV.',
      'In progressBike search',
      'LaterGift cards',
      'DroppedFax ordersNobody faxes any more.',
    ]);
    expect(utils.getAllByTestId('idea-state').map((e) => e.textContent)).toEqual([
      'Built', 'Built differently', 'In progress', 'Later', 'Dropped',
    ]);
    expect(utils.getAllByTestId('idea-note').map((e) => e.textContent)).toEqual([
      'CSV instead of PDF — the bank reads CSV.',
      'Nobody faxes any more.',
    ]);
  });

  it('a row opens what was built, how to try it, and what it grew into', async () => {
    fetchMyIdeas.mockResolvedValue({
      ideas: [
        idea({
          text: 'Price export',
          state: 'built',
          description: 'Export the price list.',
          verificationText: '1. Open Prices\n2. Click Export',
          verificationUrl: 'https://staging.example/prices',
          prs: [{ number: 34, url: 'https://github.com/o/r/pull/34', state: 'merged' }],
          children: [{ id: 'c1', text: 'CSV format', state: 'built' }],
        }),
      ],
    });
    const utils = render(<MyPage />);
    await openIdeas(utils);
    const { findByText, getByTestId, queryByTestId, getByText } = utils;
    expect(queryByTestId('idea-panel')).toBeNull();
    fireEvent.click(await findByText('Price export'));
    const panel = getByTestId('idea-panel');
    expect(panel.textContent).toContain('Export the price list.');
    expect(panel.textContent).toContain('Try it');
    expect(panel.textContent).toContain('2. Click Export');
    expect(getByText('Open it →').getAttribute('href')).toBe('https://staging.example/prices');
    expect(getByText('Change #34').getAttribute('href')).toBe('https://github.com/o/r/pull/34');
    expect(panel.textContent).toContain('It grew into');
    expect(panel.textContent).toContain('CSV format');
  });
});
