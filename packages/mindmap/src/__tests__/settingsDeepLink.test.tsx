// @vitest-environment jsdom
/**
 * `?settings=<anchor>` deep links (setup catalogue): the URL names the panel,
 * Settings open scrolled to it and highlight it for ~2 s. Map anchors open
 * the map's Settings, person anchors the workspace's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';

vi.mock('../api.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../api.js')>();
  return {
    ...real,
    getGitHubInstallStatus: vi.fn(async () => ({ connected: false, identity: null, installations: [], appConfigured: true })),
    getGitHubRepositories: vi.fn(),
    getMySetup: vi.fn(async () => ({ entries: [] })),
  };
});
// The panels fetch their own data; only their place in Settings is under test.
const { Panel } = vi.hoisted(() => ({ Panel: (name: string) => () => <div data-testid={`panel-${name}`}>{name}</div> }));
vi.mock('../RegistrationPolicyPanel.js', () => ({ RegistrationPolicyPanel: Panel('registration') }));
vi.mock('../ChangePasswordPanel.js', () => ({ ChangePasswordPanel: Panel('password') }));
vi.mock('../DigestMailPanel.js', () => ({ DigestMailPanel: Panel('daily-mail') }));
// The Slack panel's member ID field is the one a deep link focuses (setup suggestions, #723).
vi.mock('../SlackPanel.js', () => ({ SlackPanel: () => <div data-testid="panel-slack"><input aria-label="Slack member ID" data-settings-focus /></div> }));
vi.mock('../LeavePanel.js', () => ({ LeavePanel: Panel('leave') }));
vi.mock('../AdminPasswordResetPanel.js', () => ({ AdminPasswordResetPanel: Panel('admin-reset') }));
vi.mock('../ClaudeConnectPanel.js', () => ({ ClaudeConnectPanel: Panel('claude') }));
vi.mock('../SettingsApiKeys.js', () => ({ SettingsApiKeys: Panel('api-keys') }));
vi.mock('../AiProviderPanel.js', () => ({ AiProviderPanel: Panel('ai-provider') }));
vi.mock('../MapAiPolicyPanel.js', () => ({ MapAiPolicyPanel: Panel('ai-policy') }));
vi.mock('../MapArchivePanel.js', () => ({ MapArchivePanel: Panel('archive') }));
vi.mock('../MapFleetPanel.js', async () => {
  const { useEffect, useState } = await import('react');
  return {
    MapFleetPanel: () => {
      const [ready, setReady] = useState(fleetGate.ready);
      useEffect(() => void fleetGate.wake.push(() => setReady(true)), []);
      return ready ? <div data-testid="panel-fleet">fleet</div> : null;
    },
  };
});
vi.mock('../MapTrustPolicyPanel.js', () => ({ MapTrustPolicyPanel: Panel('trust') }));
vi.mock('../MapProductPanel.js', () => ({ MapProductPanel: Panel('product') }));
// The deploy probe panel renders nothing until its data is in (as the real ones do); the fleet panel above it loads later still.
const { probeGate, fleetGate } = vi.hoisted(() => ({
  probeGate: { ready: true, wake: [] as Array<() => void> },
  fleetGate: { ready: true, wake: [] as Array<() => void> },
}));
vi.mock('../MapDeployProbePanel.js', async () => {
  const { useEffect, useState } = await import('react');
  return {
    MapDeployProbePanel: () => {
      const [ready, setReady] = useState(probeGate.ready);
      useEffect(() => void probeGate.wake.push(() => setReady(true)), []);
      return ready ? <div data-testid="panel-deploy-probe">deploy-probe</div> : null;
    },
  };
});
vi.mock('../MapSlackPanel.js', () => ({ MapSlackPanel: Panel('slack-channels') }));

import { WorkspaceSettings } from '../WorkspaceSettings.js';
import { useMindmapStore } from '../store.js';
import { readSettingsLink, isPersonAnchor, useSettingsDeepLink } from '../settingsLink.js';

const scrolled: Element[] = [];

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  scrolled.length = 0;
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this);
  };
  useMindmapStore.setState({ currentMap: { id: 'm1', name: 'Shop' } as never, loadMap: vi.fn() as never });
  probeGate.ready = true;
  probeGate.wake = [];
  fleetGate.ready = true;
  fleetGate.wake = [];
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('readSettingsLink', () => {
  it('reads the anchor and strips it, keeping the map', () => {
    expect(readSettingsLink('https://mb.example/?map=m1&settings=deploy-probe')).toEqual({ anchor: 'deploy-probe', mapId: 'm1', strip: '/?map=m1' });
    expect(readSettingsLink('https://mb.example/?settings=account')).toEqual({ anchor: null, mapId: null, strip: '/' });
    expect(readSettingsLink('https://mb.example/?settings=nope')).toBeNull();
    expect(readSettingsLink('https://mb.example/?map=m1')).toBeNull();
  });

  it('person anchors open the workspace Settings, map anchors the map\'s', () => {
    expect(isPersonAnchor('slack')).toBe(true);
    expect(isPersonAnchor('daily-mail')).toBe(true);
    expect(isPersonAnchor('deploy-probe')).toBe(false);
    expect(isPersonAnchor(null)).toBe(false);
  });
});

describe('?settings=deploy-probe', () => {
  it("opens the map's Settings scrolled to the deploy probe panel, highlighted for ~2 s", async () => {
    const link = readSettingsLink('https://mb.example/?map=m1&settings=deploy-probe')!;
    const { getByTestId } = render(<WorkspaceSettings onClose={() => {}} mapId="m1" anchor={link.anchor} />);
    const section = getByTestId('panel-deploy-probe').closest('[data-settings-anchor]')!;
    expect(section.getAttribute('data-settings-anchor')).toBe('deploy-probe');
    expect(section.id).toBe('settings-deploy-probe');
    expect(scrolled).toEqual([section]);
    expect(section.getAttribute('data-highlighted')).toBe('true');
    await act(async () => {
      vi.advanceTimersByTime(2100);
    });
    expect(section.getAttribute('data-highlighted')).toBeNull();
  });

  it('every map panel the catalogue links to has its anchor', () => {
    const { container } = render(<WorkspaceSettings onClose={() => {}} mapId="m1" />);
    const anchors = [...container.querySelectorAll('[data-settings-anchor]')].map((e) => e.getAttribute('data-settings-anchor'));
    expect(anchors).toEqual(['repository', 'fleet', 'trust-policy', 'ai-policy', 'deploy-probe', 'weekly-mail', 'slack-channels']);
    expect(scrolled).toEqual([]);
  });

  it('a person anchor scrolls the workspace Settings to its panel', () => {
    const { getByTestId } = render(<WorkspaceSettings onClose={() => {}} anchor="slack" />);
    expect(scrolled).toEqual([getByTestId('panel-slack').closest('[data-settings-anchor]')]);
  });

  it("focuses the panel's first field when it names one: Slack's member ID", () => {
    const { getByLabelText } = render(<WorkspaceSettings onClose={() => {}} anchor="slack" />);
    expect(document.activeElement).toBe(getByLabelText('Slack member ID'));
  });
});

describe('a map anchor with no map (#727)', () => {
  it('says the setting belongs to a map instead of silently doing nothing', () => {
    const { getByTestId } = render(<WorkspaceSettings onClose={() => {}} anchor="deploy-probe" />);
    expect(getByTestId('settings-needs-map').textContent).toContain('Deploy probe is a setting of one map');
  });

  it('a person anchor needs no map', () => {
    const { queryByTestId } = render(<WorkspaceSettings onClose={() => {}} anchor="slack" />);
    expect(queryByTestId('settings-needs-map')).toBeNull();
  });
});

describe('Your setup → from a map\'s Settings (#727)', () => {
  it("switches to the person's own settings", async () => {
    const { getByTestId, findByTestId, queryByTestId } = render(<WorkspaceSettings onClose={() => {}} mapId="m1" />);
    expect(queryByTestId('your-setup')).toBeNull();
    const link = getByTestId('settings-your-setup') as HTMLAnchorElement;
    expect(link.textContent).toBe('Your setup →');
    fireEvent.click(link);
    expect(await findByTestId('your-setup')).toBeTruthy();
    expect(queryByTestId('panel-fleet')).toBeNull();
    expect(getByTestId('panel-slack')).toBeTruthy();
  });
});

/** As App.tsx: Settings from the URL, on the link's map. */
function Shell() {
  const settings = useSettingsDeepLink();
  const currentMapId = useMindmapStore((st) => st.currentMap?.id ?? null);
  return settings.open ? <WorkspaceSettings onClose={settings.close} mapId={settings.mapIdFor(currentMapId)} anchor={settings.anchor} /> : null;
}

describe('?map=<id>&settings=<anchor> from the URL, with panels that load (#727)', () => {
  it('opens on the right map, scrolls once the panel has content, and again while panels above it shift', async () => {
    window.history.replaceState({}, '', '/?map=m2&settings=deploy-probe');
    // Another map is open while ?map=m2 still loads.
    useMindmapStore.setState({ currentMap: { id: 'm1', name: 'Shop' } as never });
    probeGate.ready = false;
    fleetGate.ready = false;
    const { getByTestId, queryByTestId, findByTestId } = render(<Shell />);
    expect(window.location.search).toBe('?map=m2');
    // Not the open map's Settings: they wait for m2.
    expect(getByTestId('settings-waiting-map')).toBeTruthy();
    expect(queryByTestId('panel-deploy-probe')).toBeNull();
    expect(scrolled).toEqual([]);

    act(() => useMindmapStore.setState({ currentMap: { id: 'm2', name: 'CRM' } as never }));
    expect(queryByTestId('settings-waiting-map')).toBeNull();
    // The panel is there but empty (still loading): no scroll yet.
    const section = document.querySelector('[data-settings-anchor="deploy-probe"]')!;
    expect(section.childElementCount).toBe(0);
    expect(scrolled).toEqual([]);

    await act(async () => probeGate.wake.forEach((w) => w()));
    await findByTestId('panel-deploy-probe');
    expect(scrolled).toEqual([section]);
    expect(section.getAttribute('data-highlighted')).toBe('true');

    // The fleet panel above loads and pushes it down: scrolled to again.
    await act(async () => {
      vi.advanceTimersByTime(500);
      fleetGate.wake.forEach((w) => w());
    });
    expect(scrolled.length).toBeGreaterThan(1);
    expect(scrolled.every((el) => el === section)).toBe(true);

    // After the settle window, later changes leave the scroll alone.
    const count = scrolled.length;
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    act(() => useMindmapStore.setState({ currentMap: { id: 'm2', name: 'CRM renamed' } as never }));
    expect(scrolled.length).toBe(count);
  });

  it("?map=m2&settings=repository never highlights the open map's (m1) repository panel (#731)", async () => {
    window.history.replaceState({}, '', '/?map=m2&settings=repository');
    useMindmapStore.setState({ currentMap: { id: 'm1', name: 'Shop' } as never });
    render(<Shell />);
    const section = document.querySelector('[data-settings-anchor="repository"]')!;
    await act(async () => {
      vi.advanceTimersByTime(2100);
    });
    expect(scrolled).toEqual([]);
    expect(section.getAttribute('data-highlighted')).toBeNull();

    act(() => useMindmapStore.setState({ currentMap: { id: 'm2', name: 'CRM' } as never }));
    expect(scrolled).toEqual([document.querySelector('[data-settings-anchor="repository"]')]);
  });
});
