// @vitest-environment jsdom
/**
 * The setup catalogue on screen (#722): the Setup tab of a map (admins
 * only) and "Your setup" at the top of the workspace Settings.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import type { MapSetupView, PersonSetupView, SetupEntry } from '@mindblown/core';

const { getMapSetup, getMySetup } = vi.hoisted(() => ({ getMapSetup: vi.fn(), getMySetup: vi.fn() }));
vi.mock('../api.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../api.js')>();
  return { ...real, getMapSetup, getMySetup };
});

import { API_WRITE_EVENT } from '../api.js';
import { SetupView, YourSetup, orderEntries } from '../SetupView.js';
import { isTabShown } from '../roles.js';
import { useMindmapStore } from '../store.js';
import { ProjectSetupCard, resetSetupCardSession } from '../ProjectSetupCard.js';

const entry = (id: string, on: boolean, anchor: SetupEntry['settingsAnchor'], scope: 'map' | 'person' = 'map'): SetupEntry =>
  ({ id, scope, label: `L-${id}`, why: `why ${id}`, on, detail: `detail ${id}`, settingsAnchor: anchor }) as SetupEntry;

const mapView: MapSetupView = {
  mapId: 'm1',
  mapName: 'Shop',
  entries: [
    entry('description', true, null),
    entry('repository', false, 'repository'),
    entry('fleet', true, 'fleet'),
    entry('deploy-probe', false, 'deploy-probe'),
  ] as MapSetupView['entries'],
};

const personView: PersonSetupView = {
  entries: [entry('slack-link', true, 'slack', 'person'), entry('daily-mail', false, 'daily-mail', 'person')] as PersonSetupView['entries'],
};

function setMap({ admin }: { admin: boolean }) {
  useMindmapStore.setState({
    currentMap: { id: 'm1', name: 'Shop', createdBy: 'owner', setupCompletedAt: '2026-11-01', archivedAt: null } as never,
    user: { id: 'u1', name: 'Ann' } as never,
    members: [{ userId: 'u1', name: 'Ann', email: 'a@x', permission: admin ? 'admin' : 'edit' }],
    membersMapId: 'm1',
    loadMembers: vi.fn(async () => {}) as never,
  });
}

beforeEach(() => {
  getMapSetup.mockReset().mockResolvedValue(mapView);
  getMySetup.mockReset().mockResolvedValue(personView);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('orderEntries', () => {
  it('puts off entries first, keeping the catalogue order within each', () => {
    expect(orderEntries(mapView.entries).map((e) => e.id)).toEqual(['repository', 'deploy-probe', 'description', 'fleet']);
  });
});

describe('Setup tab', () => {
  it('names the map and lists off entries first, on ones below and quieter', async () => {
    setMap({ admin: true });
    const { findByTestId, getByText, container } = render(<SetupView onOpenSettings={() => {}} />);
    await findByTestId('setup-entries');
    expect(getByText('Setup for Shop')).toBeTruthy();
    expect(getByText('2 of 4 not on yet.')).toBeTruthy();
    expect(getMapSetup).toHaveBeenCalledWith('m1');
    const rows = [...container.querySelectorAll('[data-testid^="setup-entry-"]')];
    expect(rows.map((r) => [r.getAttribute('data-testid'), r.getAttribute('data-on')])).toEqual([
      ['setup-entry-repository', 'false'],
      ['setup-entry-deploy-probe', 'false'],
      ['setup-entry-description', 'true'],
      ['setup-entry-fleet', 'true'],
    ]);
    const repo = rows[0] as HTMLElement;
    expect(repo.textContent).toContain('L-repository');
    expect(repo.textContent).toContain('why repository');
    expect(repo.textContent).toContain('detail repository');
    expect(repo.textContent).toContain('○');
    expect(rows[2].textContent).toContain('✓');
    expect((rows[2] as HTMLElement).style.opacity).toBe('0.65');
  });

  it("Open links to this map's Settings panel and opens it in place", async () => {
    setMap({ admin: true });
    const onOpen = vi.fn();
    const { findByTestId, queryByTestId } = render(<SetupView onOpenSettings={onOpen} />);
    const open = (await findByTestId('setup-open-deploy-probe')) as HTMLAnchorElement;
    expect(open.getAttribute('href')).toBe('/?map=m1&settings=deploy-probe');
    fireEvent.click(open);
    expect(onOpen).toHaveBeenCalledWith('deploy-probe');
    // Not set in Settings → no Open link.
    expect(queryByTestId('setup-open-description')).toBeNull();
  });

  it('refetches after a save anywhere', async () => {
    setMap({ admin: true });
    const { findByTestId } = render(<SetupView onOpenSettings={() => {}} />);
    await findByTestId('setup-entries');
    expect(getMapSetup).toHaveBeenCalledTimes(1);
    act(() => {
      window.dispatchEvent(new Event(API_WRITE_EVENT));
    });
    await waitFor(() => expect(getMapSetup).toHaveBeenCalledTimes(2));
  });

  it('a non-admin sees no Setup tab, and no setup if they land on it', async () => {
    expect(isTabShown('all', 'setup', 'mindmap', false)).toBe(false);
    expect(isTabShown('all', 'setup', 'setup', false)).toBe(false);
    expect(isTabShown('all', 'setup', 'mindmap', true)).toBe(true);
    expect(isTabShown('pm', 'setup', 'mindmap', true)).toBe(true);
    expect(isTabShown('stakeholder', 'setup', 'mindmap', true)).toBe(false);
    setMap({ admin: false });
    const { getByText, queryByTestId } = render(<SetupView onOpenSettings={() => {}} />);
    expect(getByText("Only the map's admins can see its setup.")).toBeTruthy();
    expect(queryByTestId('setup-entries')).toBeNull();
    expect(getMapSetup).not.toHaveBeenCalled();
  });
});

describe('Your setup', () => {
  it('shows the person entries, off first, with links into the workspace Settings', async () => {
    const onOpen = vi.fn();
    const { findByTestId, container } = render(<YourSetup onOpen={onOpen} />);
    await findByTestId('your-setup');
    const ids = [...container.querySelectorAll('[data-testid^="setup-entry-"]')].map((r) => r.getAttribute('data-testid'));
    expect(ids).toEqual(['setup-entry-daily-mail', 'setup-entry-slack-link']);
    const open = container.querySelector('[data-testid="setup-open-daily-mail"]') as HTMLAnchorElement;
    expect(open.getAttribute('href')).toBe('/?settings=daily-mail');
    fireEvent.click(open);
    expect(onOpen).toHaveBeenCalledWith('daily-mail');
  });
});

describe('Set up this project card', () => {
  it('once completed or dismissed, points at the Setup tab instead of vanishing', () => {
    resetSetupCardSession();
    const setActiveView = vi.fn();
    useMindmapStore.setState({
      currentMap: { id: 'm2', name: 'New', createdBy: 'u1', setupCompletedAt: null, archivedAt: null, description: '' } as never,
      user: { id: 'u1', name: 'Ann' } as never,
      nodes: {},
      setActiveView: setActiveView as never,
    });
    const { getByTestId, queryByTestId, rerender } = render(<ProjectSetupCard onContinue={() => {}} />);
    expect(getByTestId('project-setup-card')).toBeTruthy();
    act(() => {
      useMindmapStore.setState({ currentMap: { ...useMindmapStore.getState().currentMap!, setupCompletedAt: '2026-11-30' } });
    });
    rerender(<ProjectSetupCard onContinue={() => {}} />);
    expect(queryByTestId('project-setup-card')).toBeNull();
    fireEvent.click(getByTestId('project-setup-open-tab'));
    expect(setActiveView).toHaveBeenCalledWith('setup');
    expect(queryByTestId('project-setup-pointer')).toBeNull();
  });

  it('a map set up before this session shows nothing', () => {
    resetSetupCardSession();
    useMindmapStore.setState({
      currentMap: { id: 'm3', name: 'Old', createdBy: 'u1', setupCompletedAt: '2026-01-01', archivedAt: null } as never,
      user: { id: 'u1', name: 'Ann' } as never,
      nodes: {},
    });
    const { container } = render(<ProjectSetupCard onContinue={() => {}} />);
    expect(container.innerHTML).toBe('');
  });
});
