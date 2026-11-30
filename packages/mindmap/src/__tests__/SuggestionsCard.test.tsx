// @vitest-environment jsdom
/**
 * Setup suggestions (#723) on the Fleet tab and Your steps: Set it up opens
 * Settings or makes its change and says what changed; Mark deployed asks
 * first; Not now / Never take the row away.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { SuggestionView } from '@mindblown/core';

vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  fetchSuggestions: vi.fn(),
  dismissSuggestion: vi.fn(),
  actOnSuggestion: vi.fn(),
}));

import * as api from '../api.js';
import { SuggestionsCard, SuggestionsList } from '../SuggestionsCard.js';
import { OPEN_SETTINGS_EVENT } from '../settingsLink.js';

const base = { mapId: 'm1', mapName: 'Shop', shownAt: null, confirm: null };
const markDeployed: SuggestionView = {
  ...base,
  key: 'mark-deployed',
  id: 'mark-deployed',
  audience: 'admin',
  message: '2 finished tickets wait for a deploy. Mark deployed?',
  actionLabel: 'Mark deployed',
  action: { kind: 'mark-deployed' },
  confirm: 'Mark this map deployed?',
};
const probe: SuggestionView = {
  ...base,
  key: 'deploy-probe',
  id: 'deploy-probe',
  audience: 'admin',
  message: "Merged work sat 5 h undeployed. Let MindBlown see what's live?",
  actionLabel: 'Open the deploy probe setting',
  action: { kind: 'open-settings', anchor: 'deploy-probe', href: '/?map=m1&settings=deploy-probe' },
};
const slackLink: SuggestionView = {
  ...base,
  key: 'slack-link',
  id: 'slack-link',
  audience: 'person',
  message: '3 questions waited over a day for you. Get them in Slack?',
  actionLabel: 'Open Settings → Slack',
  action: { kind: 'open-settings', anchor: 'slack', href: '/?settings=slack' },
};
const parked: SuggestionView = {
  ...base,
  key: 'parked-question:later',
  id: 'parked-question',
  audience: 'person',
  message: '1 question waits on the parked branch «Later» until it is un-parked: "Pick API". Un-parking it: 40 tickets become pullable by the fleet.',
  actionLabel: 'Un-park «Later»',
  action: { kind: 'unpark', nodeId: 'later', holderIds: ['later'], questionIds: ['q'] },
  confirm: 'Un-park «Later» — 40 tickets become pullable by the fleet?',
};
const notLive: SuggestionView = {
  ...markDeployed,
  message: '3 merged commits are not live yet: 2 finished tickets wait for that deploy.',
  actionLabel: 'Nothing to click: deploy, and the reporters are asked then.',
  action: { kind: 'none' },
  confirm: null,
};

beforeEach(() => {
  vi.mocked(api.fetchSuggestions).mockResolvedValue({ items: [markDeployed, probe, slackLink] });
  vi.mocked(api.dismissSuggestion).mockResolvedValue({ ok: true, choice: 'not-now', until: null });
  vi.mocked(api.actOnSuggestion).mockReset();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('SuggestionsCard (Fleet tab)', () => {
  it("shows the map admins' ones only, with Set it up / Not now / Never", async () => {
    render(<SuggestionsCard mapId="m1" />);
    expect(await screen.findByText('Suggestions (2)')).toBeTruthy();
    expect(screen.getByText(markDeployed.message)).toBeTruthy();
    expect(screen.queryByText(slackLink.message)).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Set it up' })).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: 'Not now' })).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: 'Never' })).toHaveLength(2);
    expect(api.fetchSuggestions).toHaveBeenCalledWith('m1');
  });

  it('Mark deployed asks first; cancelled, nothing happens; confirmed, the card says what changed', async () => {
    vi.mocked(api.actOnSuggestion).mockResolvedValue({ changed: 'Marked deployed: 2 reporters asked.', open: null });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    render(<SuggestionsCard mapId="m1" />);
    await screen.findByText(markDeployed.message);
    const row = () => document.querySelector('[data-suggestion="mark-deployed"]')!;
    fireEvent.click(row().querySelector('button')!);
    expect(confirm).toHaveBeenCalledWith('Mark this map deployed?');
    expect(api.actOnSuggestion).not.toHaveBeenCalled();
    fireEvent.click(row().querySelector('button')!);
    expect(await screen.findByText('✓ Marked deployed: 2 reporters asked.')).toBeTruthy();
    expect(api.actOnSuggestion).toHaveBeenCalledWith('m1', 'mark-deployed');
  });

  it('a Settings suggestion opens Settings at its panel', async () => {
    vi.mocked(api.actOnSuggestion).mockResolvedValue({ changed: null, open: 'deploy-probe' });
    const opened: string[] = [];
    const listen = (e: Event) => opened.push((e as CustomEvent<string>).detail);
    window.addEventListener(OPEN_SETTINGS_EVENT, listen);
    render(<SuggestionsCard mapId="m1" />);
    await screen.findByText(probe.message);
    fireEvent.click(document.querySelector('[data-suggestion="deploy-probe"] button')!);
    await waitFor(() => expect(opened).toEqual(['deploy-probe']));
    window.removeEventListener(OPEN_SETTINGS_EVENT, listen);
  });

  it('Not now / Never take the row away', async () => {
    render(<SuggestionsCard mapId="m1" />);
    await screen.findByText(probe.message);
    fireEvent.click(screen.getAllByRole('button', { name: 'Never' })[1]);
    await waitFor(() => expect(screen.queryByText(probe.message)).toBeNull());
    expect(api.dismissSuggestion).toHaveBeenCalledWith('m1', 'deploy-probe', 'never');
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    await waitFor(() => expect(screen.queryByText('Suggestions (1)')).toBeNull());
    expect(api.dismissSuggestion).toHaveBeenCalledWith('m1', 'mark-deployed', 'not-now');
  });

  it('renders nothing when none is open, or the read fails', async () => {
    vi.mocked(api.fetchSuggestions).mockResolvedValueOnce({ items: [slackLink] });
    const { container, unmount } = render(<SuggestionsCard mapId="m1" />);
    await waitFor(() => expect(api.fetchSuggestions).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(container.innerHTML).toBe('');
    unmount();
    vi.mocked(api.fetchSuggestions).mockRejectedValueOnce(new Error('down'));
    const second = render(<SuggestionsCard mapId="m1" />);
    await new Promise((r) => setTimeout(r, 0));
    expect(second.container.innerHTML).toBe('');
  });
});

describe('SuggestionsList (Your steps)', () => {
  it("shows the person's own ones", async () => {
    render(<SuggestionsList mapId="m1" audience="person" />);
    expect(await screen.findByText(slackLink.message)).toBeTruthy();
    expect(screen.queryByText(markDeployed.message)).toBeNull();
  });

  it('Un-park asks first, naming the branch and what it releases; cancelled, nothing changes', async () => {
    vi.mocked(api.fetchSuggestions).mockResolvedValue({ items: [parked] });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<SuggestionsList mapId="m1" audience="person" />);
    expect(await screen.findByText(parked.message)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Set it up' }));
    expect(confirm).toHaveBeenCalledWith('Un-park «Later» — 40 tickets become pullable by the fleet?');
    expect(api.actOnSuggestion).not.toHaveBeenCalled();
  });
});

describe('a notice', () => {
  it('"merged commits are not live yet" has no Set it up, only Not now / Never', async () => {
    vi.mocked(api.fetchSuggestions).mockResolvedValue({ items: [notLive] });
    render(<SuggestionsCard mapId="m1" />);
    expect(await screen.findByText(notLive.message)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Set it up' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Never' })).toBeTruthy();
  });
});
