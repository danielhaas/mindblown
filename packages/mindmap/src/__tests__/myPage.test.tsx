// @vitest-environment jsdom
/**
 * My page (1/7): the map's name, its description's first sentence, the
 * finish line of the active version, and "Open the map". Stub data only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';

const { fetchReleaseForecast } = vi.hoisted(() => ({ fetchReleaseForecast: vi.fn() }));
vi.mock('../api.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../api.js')>();
  // The one box (6/7, its own test): stubbed so nothing reaches the network.
  return {
    ...real,
    fetchReleaseForecast,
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
