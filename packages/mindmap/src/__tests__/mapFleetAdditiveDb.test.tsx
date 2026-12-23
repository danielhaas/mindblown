// @vitest-environment jsdom
/**
 * Map settings → Fleet: "Additive database changes may merge by themselves"
 * — off by default, shown to a map admin only, switched on after a confirm,
 * sent with the rest of the map's merge-risk policy (the server replaces it).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  listFleets: vi.fn(async () => []),
}));

import { MapFleetPanel } from '../MapFleetPanel.js';
import { useMindmapStore } from '../store.js';

const updateMapSettings = vi.fn(async (_fields: object) => true);

function setMap(over: object, userId = 'u1') {
  useMindmapStore.setState({
    currentMap: { id: 'm1', name: 'Navy', createdBy: 'u1', fleetId: null, ...over } as never,
    user: { id: userId, email: 'a@b', name: 'A' } as never,
    members: [],
    membersMapId: 'm1',
    loadMembers: vi.fn(async () => {}) as never,
    updateMapSettings: updateMapSettings as never,
    nodes: {},
  });
}

beforeEach(() => {
  updateMapSettings.mockClear();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('additive database changes switch', () => {
  it('off by default; switching on keeps the rest of the policy', async () => {
    setMap({ mergeRisk: { approvalAt: 'low', highPaths: ['worker/**'], safePaths: [], additiveDbMayMerge: false } });
    render(<MapFleetPanel />);
    const box = screen.getByTestId('map-fleet-additive-db').querySelector('input') as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    await waitFor(() => expect(updateMapSettings).toHaveBeenCalled());
    expect(window.confirm).toHaveBeenCalled();
    expect(updateMapSettings).toHaveBeenCalledWith({ mergeRisk: { approvalAt: 'low', highPaths: ['worker/**'], safePaths: [], additiveDbMayMerge: true } });
  });

  it('no stored policy: sends the defaults with the switch on', async () => {
    setMap({ mergeRisk: null });
    render(<MapFleetPanel />);
    fireEvent.click(screen.getByTestId('map-fleet-additive-db').querySelector('input')!);
    await waitFor(() => expect(updateMapSettings).toHaveBeenCalledWith({ mergeRisk: { approvalAt: 'high', highPaths: [], safePaths: [], additiveDbMayMerge: true } }));
  });

  it('a member who is not admin does not see it', () => {
    setMap({}, 'someone-else');
    render(<MapFleetPanel />);
    expect(screen.queryByTestId('map-fleet-additive-db')).toBeNull();
  });
});
