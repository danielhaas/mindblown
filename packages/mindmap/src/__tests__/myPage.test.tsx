// @vitest-environment jsdom
/**
 * My page (1/7): the map's name, its description's first sentence, the
 * finish line of the active version, and "Open the map". (2/7): "Your
 * ideas" — each credited node with its state, a row opening its panel.
 * Stub data only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';

const { fetchReleaseForecast, fetchMyIdeas } = vi.hoisted(() => ({ fetchReleaseForecast: vi.fn(), fetchMyIdeas: vi.fn() }));
vi.mock('../api.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../api.js')>();
  // The one box (6/7, its own test): stubbed so nothing reaches the network.
  return {
    ...real,
    fetchReleaseForecast,
    fetchMyIdeas,
    aiConfig: vi.fn(async () => ({ capabilities: { chat: true }, policy: 'any' })),
    listRepoDocs: vi.fn(async () => Promise.reject(new Error('no repo'))),
    fetchMyPageAskTiming: vi.fn(async () => ({ policy: 'any', typicalMs: null, samples: 0 })),
  };
});

import { MyPage } from '../MyPage.js';
import { useMindmapStore } from '../store.js';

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

afterEach(cleanup);

beforeEach(() => {
  fetchReleaseForecast.mockReset();
  fetchMyIdeas.mockReset().mockResolvedValue({ ideas: [] });
  useMindmapStore.setState({
    currentMapId: 'map-1',
    currentMap: { id: 'map-1', name: 'Bike shop', description: 'An online shop for used bikes. Built by two people.' } as never,
    activeView: 'me',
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

  it('says so when no release is planned', async () => {
    fetchReleaseForecast.mockResolvedValue({ releases: [] });
    const { findByText } = render(<MyPage />);
    expect(await findByText('No release planned yet.')).toBeTruthy();
  });

  it('"Open the map" opens the mindmap', async () => {
    fetchReleaseForecast.mockResolvedValue({ releases: [] });
    const { getByText } = render(<MyPage />);
    fireEvent.click(getByText(/Open the map/));
    await waitFor(() => expect(useMindmapStore.getState().activeView).toBe('mindmap'));
  });
});

const idea = (p: Record<string, unknown>) => ({
  id: 'i', text: 'Idea', state: 'in_progress', note: null, description: null,
  verificationText: null, verificationUrl: null, prs: [], children: [], deletedAt: null,
  ...p,
});

describe('MyPage — Your ideas (2/7)', () => {
  it('labels five credited ideas in different states, in plain words', async () => {
    fetchReleaseForecast.mockResolvedValue({ releases: [] });
    fetchMyIdeas.mockResolvedValue({
      ideas: [
        idea({ id: 'd', text: 'Fax orders', state: 'dropped', note: 'Nobody faxes any more.', deletedAt: '2026-12-01T00:00:00Z' }),
        idea({ id: 'l', text: 'Gift cards', state: 'later' }),
        idea({ id: 'p', text: 'Bike search', state: 'in_progress' }),
        idea({ id: 'x', text: 'Price export', state: 'built_differently', note: 'CSV instead of PDF — the bank reads CSV.' }),
        idea({ id: 'b', text: 'Photo upload', state: 'built' }),
      ],
    });
    const { findAllByTestId, getAllByTestId } = render(<MyPage />);
    const rows = await findAllByTestId('idea-row');
    expect(fetchMyIdeas).toHaveBeenCalledWith('map-1');
    expect(rows.map((r) => r.querySelector('button')!.textContent)).toEqual([
      'BuiltPhoto upload',
      'Built differentlyPrice exportCSV instead of PDF — the bank reads CSV.',
      'In progressBike search',
      'LaterGift cards',
      'DroppedFax ordersNobody faxes any more.',
    ]);
    expect(getAllByTestId('idea-state').map((e) => e.textContent)).toEqual([
      'Built', 'Built differently', 'In progress', 'Later', 'Dropped',
    ]);
    expect(getAllByTestId('idea-note').map((e) => e.textContent)).toEqual([
      'CSV instead of PDF — the bank reads CSV.',
      'Nobody faxes any more.',
    ]);
  });

  it('a row opens what was built, how to try it, and what it grew into', async () => {
    fetchReleaseForecast.mockResolvedValue({ releases: [] });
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
    const { findByText, getByTestId, queryByTestId, getByText } = render(<MyPage />);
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

  it('says so when nothing is credited to the viewer', async () => {
    fetchReleaseForecast.mockResolvedValue({ releases: [] });
    const { findByText } = render(<MyPage />);
    expect(await findByText('No ideas credited to you on this map yet.')).toBeTruthy();
  });
});
