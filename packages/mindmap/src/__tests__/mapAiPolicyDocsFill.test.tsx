// @vitest-environment jsdom
/**
 * Settings → AI policy: the map's docsFill switch (Showcase 16) saves
 * through the map settings, needs a repo; "Fill the docs" sits under it for
 * an admin while it is offered.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const { getDocsFill } = vi.hoisted(() => ({ getDocsFill: vi.fn() }));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), getDocsFill }));
vi.mock('../aiCapabilities.js', () => ({ invalidateAiCapabilities: vi.fn() }));

import { MapAiPolicyPanel } from '../MapAiPolicyPanel.js';
import { useMindmapStore } from '../store.js';

function setMap(map: Record<string, unknown>) {
  const updateMapSettings = vi.fn(async () => true);
  useMindmapStore.setState({
    currentMapId: 'm1',
    currentMap: { id: 'm1', name: 'Shop', createdBy: 'u1', aiPolicy: 'any', ...map } as never,
    user: { id: 'u1', name: 'Ann' } as never,
    members: [{ userId: 'u1', name: 'Ann', email: 'a@x', permission: 'admin' }],
    membersMapId: 'm1',
    membersError: null,
    loadMembers: vi.fn(async () => {}) as never,
    updateMapSettings: updateMapSettings as never,
  });
  return updateMapSettings;
}

afterEach(() => cleanup());

describe('AI policy panel: Fill the docs', () => {
  it('the switch saves docsFill; without a repo it is disabled', async () => {
    getDocsFill.mockResolvedValue({ enabled: false, canFill: true, reason: null, message: null, openTicket: null, started: false, offer: true });
    const update = setMap({ githubRepoName: 'shop', docsFill: false });
    render(<MapAiPolicyPanel />);
    const box = screen.getByTestId('map-docs-fill') as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    await waitFor(() => expect(update).toHaveBeenCalledWith({ docsFill: true }));
    expect(await screen.findByRole('button', { name: 'Fill the docs' })).toBeTruthy();
    cleanup();

    setMap({ githubRepoName: null, docsFill: true });
    render(<MapAiPolicyPanel />);
    expect((screen.getByTestId('map-docs-fill') as HTMLInputElement).disabled).toBe(true);
  });
});
