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
import { ROLE_ORDER, isTabShown, reconcileView } from '../roles.js';
import { ViewSwitcher } from '../ViewSwitcher.js';
import { ProjectSetupWizard, type SetupWizardStep } from '../ProjectSetupWizard.js';
import { useState } from 'react';
import { useMindmapStore } from '../store.js';
import { ProjectSetupCard, resetSetupCardSession } from '../ProjectSetupCard.js';

const entry = (
  id: string,
  on: boolean | 'unavailable',
  anchor: SetupEntry['settingsAnchor'],
  scope: 'map' | 'person' = 'map',
  mapId = 'm1',
): SetupEntry =>
  ({
    id,
    scope,
    label: `L-${id}`,
    why: `why ${id}`,
    state: on === 'unavailable' ? 'unavailable' : on ? 'on' : 'off',
    unavailableReason: on === 'unavailable' ? `needs something for ${id}` : null,
    detail: `detail ${id}`,
    how: `how ${id}`,
    settingsAnchor: anchor,
    href: anchor ? (scope === 'map' ? `/?map=${mapId}&settings=${anchor}` : `/?settings=${anchor}`) : null,
  }) as SetupEntry;

const mapView: MapSetupView = {
  mapId: 'm1',
  mapName: 'Shop',
  entries: [
    entry('description', true, null),
    entry('repository', false, 'repository'),
    entry('fleet', true, 'fleet'),
    entry('deploy-probe', false, 'deploy-probe'),
    entry('slack-channel', 'unavailable', 'slack-channels'),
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
    membersError: null,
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
    expect(orderEntries(mapView.entries).map((e) => e.id)).toEqual(['repository', 'deploy-probe', 'slack-channel', 'description', 'fleet']);
  });
});

describe('Setup tab', () => {
  it('names the map and lists off entries first, on ones below and quieter', async () => {
    setMap({ admin: true });
    const { findByTestId, getByText, container } = render(<SetupView onOpenSettings={() => {}} />);
    await findByTestId('setup-entries');
    expect(getByText('Setup for Shop')).toBeTruthy();
    expect(getByText('2 of 5 not on yet. 1 not available yet.')).toBeTruthy();
    expect(getMapSetup).toHaveBeenCalledWith('m1');
    const rows = [...container.querySelectorAll('[data-testid^="setup-entry-"]')];
    expect(rows.map((r) => [r.getAttribute('data-testid'), r.getAttribute('data-state')])).toEqual([
      ['setup-entry-repository', 'off'],
      ['setup-entry-deploy-probe', 'off'],
      ['setup-entry-slack-channel', 'unavailable'],
      ['setup-entry-description', 'on'],
      ['setup-entry-fleet', 'on'],
    ]);
    const repo = rows[0] as HTMLElement;
    expect(repo.textContent).toContain('L-repository');
    expect(repo.textContent).toContain('why repository');
    expect(repo.textContent).toContain('detail repository');
    expect(repo.textContent).toContain('How: how repository');
    expect(repo.textContent).toContain('○');
    expect(rows[3].textContent).toContain('✓');
    expect((rows[3] as HTMLElement).style.opacity).toBe('0.65');
  });

  it('a row that is not available yet is greyed, with the reason and no Open link', async () => {
    setMap({ admin: true });
    const { findByTestId, queryByTestId } = render(<SetupView onOpenSettings={() => {}} />);
    const row = await findByTestId('setup-entry-slack-channel');
    expect(row.style.opacity).toBe('0.5');
    expect(row.textContent).toContain('Not available yet: needs something for slack-channel');
    expect(row.textContent).not.toContain('How:');
    expect(queryByTestId('setup-open-slack-channel')).toBeNull();
  });

  it('switching maps starts from nothing: no entries or error of the last map', async () => {
    setMap({ admin: true });
    getMapSetup.mockRejectedValueOnce(new Error('m1 broke'));
    const { findByText, queryByText, queryByTestId } = render(<SetupView onOpenSettings={() => {}} />);
    expect(await findByText('m1 broke')).toBeTruthy();
    let resolve!: (v: MapSetupView) => void;
    getMapSetup.mockImplementationOnce(() => new Promise<MapSetupView>((r) => (resolve = r)));
    act(() => {
      useMindmapStore.setState({ currentMap: { id: 'm2', name: 'CRM', createdBy: 'u1', setupCompletedAt: '2026-11-01', archivedAt: null } as never });
    });
    expect(await findByText('Setup for CRM')).toBeTruthy();
    expect(queryByText('m1 broke')).toBeNull();
    expect(queryByTestId('setup-entries')).toBeNull();
    expect(getMapSetup).toHaveBeenLastCalledWith('m2');
    await act(async () => resolve({ ...mapView, mapId: 'm2', mapName: 'CRM' }));
    expect(queryByTestId('setup-entries')).toBeTruthy();
  });

  it('a non-creator admin sees Loading… until the members are in, not "only admins"', async () => {
    let finish!: () => void;
    const loadMembers = vi.fn(
      () =>
        new Promise<void>((r) => {
          finish = () => {
            useMindmapStore.setState({ members: [{ userId: 'u1', name: 'Ann', email: 'a@x', permission: 'admin' }], membersMapId: 'm1', membersError: null });
            r();
          };
        }),
    );
    setMap({ admin: true });
    useMindmapStore.setState({ members: [], membersMapId: null, loadMembers: loadMembers as never });
    const { getByTestId, findByTestId, queryByText } = render(<SetupView onOpenSettings={() => {}} />);
    expect(getByTestId('setup-status-line').textContent).toBe('Loading…');
    expect(queryByText("Only the map's admins can see its setup.")).toBeNull();
    await act(async () => finish());
    expect(await findByTestId('setup-entries')).toBeTruthy();
  });

  it('a failed members fetch offers a retry', async () => {
    setMap({ admin: true });
    const loadMembers = vi.fn(async () => {
      useMindmapStore.setState({ members: [{ userId: 'u1', name: 'Ann', email: 'a@x', permission: 'admin' }], membersMapId: 'm1', membersError: null });
    });
    useMindmapStore.setState({ members: [], membersMapId: 'm1', membersError: 'HTTP 502', loadMembers: loadMembers as never });
    const { getByTestId, findByTestId } = render(<SetupView onOpenSettings={() => {}} />);
    expect(getByTestId('setup-status-line').textContent).toContain('Could not check whether you are an admin of this map (HTTP 502).');
    fireEvent.click(getByTestId('setup-retry-members'));
    expect(loadMembers).toHaveBeenCalled();
    expect(await findByTestId('setup-entries')).toBeTruthy();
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

  it('the Setup tab is in every role lens for a map admin, in none for anyone else (the real ViewSwitcher)', () => {
    for (const role of ROLE_ORDER) {
      const admin = render(<ViewSwitcher active="mindmap" role={role} isMapAdmin onChange={() => {}} />);
      expect(admin.queryByRole('button', { name: 'Setup' }), `${role}, admin`).toBeTruthy();
      admin.unmount();
      const member = render(<ViewSwitcher active="setup" role={role} isMapAdmin={false} onChange={() => {}} />);
      expect(member.queryByRole('button', { name: 'Setup' }), `${role}, not admin`).toBeNull();
      member.unmount();
    }
    const onChange = vi.fn();
    const { getByRole } = render(<ViewSwitcher active="digest" role="stakeholder" isMapAdmin onChange={onChange} />);
    fireEvent.click(getByRole('button', { name: 'Setup' }));
    expect(onChange).toHaveBeenCalledWith('setup');
    // A role change keeps the admin on the Setup tab.
    expect(reconcileView('developer', 'setup')).toBe('setup');
  });

  it('a non-admin sees no Setup tab, and no setup if they land on it', async () => {
    expect(isTabShown('all', 'setup', 'mindmap', false)).toBe(false);
    expect(isTabShown('all', 'setup', 'setup', false)).toBe(false);
    expect(isTabShown('all', 'setup', 'mindmap', true)).toBe(true);
    expect(isTabShown('stakeholder', 'setup', 'mindmap', true)).toBe(true);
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
  beforeEach(() => resetSetupCardSession());

  it('once completed or dismissed, points at the Setup tab instead of vanishing', () => {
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
      useMindmapStore.setState({ currentMap: { ...useMindmapStore.getState().currentMap!, setupCompletedAt: new Date().toISOString() } });
    });
    rerender(<ProjectSetupCard onContinue={() => {}} />);
    expect(queryByTestId('project-setup-card')).toBeNull();
    fireEvent.click(getByTestId('project-setup-open-tab'));
    expect(setActiveView).toHaveBeenCalledWith('setup');
    expect(queryByTestId('project-setup-pointer')).toBeNull();
    // Closed stays closed.
    rerender(<ProjectSetupCard onContinue={() => {}} />);
    expect(queryByTestId('project-setup-pointer')).toBeNull();
  });

  it('after the New-map wizard (the card never on screen), the pointer is there', async () => {
    // As App.tsx: the wizard while a step is open, the card otherwise.
    function Shell() {
      const [step, setStep] = useState<SetupWizardStep | null>('start');
      return step ? <ProjectSetupWizard step={step} onStep={setStep} onClose={() => setStep(null)} /> : <ProjectSetupCard onContinue={setStep} />;
    }
    const updateMapSettings = vi.fn(async (fields: { setupCompleted?: boolean }) => {
      const map = useMindmapStore.getState().currentMap!;
      useMindmapStore.setState({ currentMap: { ...map, setupCompletedAt: fields.setupCompleted ? new Date().toISOString() : null } });
      return true;
    });
    useMindmapStore.setState({
      currentMap: {
        id: 'm9', name: 'Fresh', createdBy: 'u1', setupCompletedAt: null, archivedAt: null, description: '<p>A shop</p>',
        fleetId: null, maxActiveClaims: 0, rootNodeId: 'root', statusWorkflow: [],
      } as never,
      user: { id: 'u1', name: 'Ann' } as never,
      nodes: {},
      updateMapSettings: updateMapSettings as never,
      setActiveView: vi.fn() as never,
    });
    const { getByTestId, findByTestId, queryByTestId } = render(<Shell />);
    expect(queryByTestId('project-setup-card')).toBeNull();
    fireEvent.click(getByTestId('setup-finish'));
    expect(await findByTestId('project-setup-pointer')).toBeTruthy();
    expect(updateMapSettings).toHaveBeenCalledWith({ setupCompleted: true });
    expect(queryByTestId('project-setup-card')).toBeNull();
  });

  it('a map set up long ago shows nothing', () => {
    useMindmapStore.setState({
      currentMap: { id: 'm3', name: 'Old', createdBy: 'u1', setupCompletedAt: '2026-01-01', archivedAt: null } as never,
      user: { id: 'u1', name: 'Ann' } as never,
      nodes: {},
    });
    const { container } = render(<ProjectSetupCard onContinue={() => {}} />);
    expect(container.innerHTML).toBe('');
  });
});
