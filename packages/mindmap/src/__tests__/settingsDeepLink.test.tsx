// @vitest-environment jsdom
/**
 * `?settings=<anchor>` deep links (setup catalogue): the URL names the panel,
 * Settings open scrolled to it and highlight it for ~2 s. Map anchors open
 * the map's Settings, person anchors the workspace's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';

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
vi.mock('../MapFleetPanel.js', () => ({ MapFleetPanel: Panel('fleet') }));
vi.mock('../MapTrustPolicyPanel.js', () => ({ MapTrustPolicyPanel: Panel('trust') }));
vi.mock('../MapDeployProbePanel.js', () => ({ MapDeployProbePanel: Panel('deploy-probe') }));
vi.mock('../MapSlackPanel.js', () => ({ MapSlackPanel: Panel('slack-channels') }));

import { WorkspaceSettings } from '../WorkspaceSettings.js';
import { useMindmapStore } from '../store.js';
import { readSettingsLink, isPersonAnchor } from '../settingsLink.js';

const scrolled: Element[] = [];

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  scrolled.length = 0;
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this);
  };
  useMindmapStore.setState({ currentMap: { id: 'm1', name: 'Shop' } as never, loadMap: vi.fn() as never });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('readSettingsLink', () => {
  it('reads the anchor and strips it, keeping the map', () => {
    expect(readSettingsLink('https://mb.example/?map=m1&settings=deploy-probe')).toEqual({ anchor: 'deploy-probe', strip: '/?map=m1' });
    expect(readSettingsLink('https://mb.example/?settings=account')).toEqual({ anchor: null, strip: '/' });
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
    expect(anchors).toEqual(['repository', 'fleet', 'trust-policy', 'deploy-probe', 'slack-channels']);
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
