// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { WebhookSubscription } from '@mindblown/core';

const api = vi.hoisted(() => ({
  getSlackSettings: vi.fn(),
  listMapWebhooks: vi.fn(),
  connectSlackChannel: vi.fn(),
  updateMapWebhook: vi.fn(),
  deleteMapWebhook: vi.fn(),
  pingMapWebhook: vi.fn(),
}));
vi.mock('../api.js', () => api);
vi.mock('../store.js', () => ({
  useMindmapStore: (sel: (s: unknown) => unknown) => sel({ currentMap: { id: 'm1', name: 'Navy App' } }),
}));

import { MapSlackPanel } from '../MapSlackPanel.js';

const hook = (over: Partial<WebhookSubscription> = {}): WebhookSubscription => ({
  id: 'w1', workspaceId: 'ws', mapId: 'm1', url: 'slack:C0CNR0PRZBJ', slackChannel: 'C0CNR0PRZBJ',
  events: ['node.question', 'node.done'], groupByTicket: false, active: true, description: null, createdAt: '2026-11-30T00:00:00Z',
  lastDeliveryAt: '2026-11-30T06:00:00Z', lastStatus: 200, lastError: null,
  ...over,
} as WebhookSubscription);

function setup(list: WebhookSubscription[], configured = true) {
  api.getSlackSettings.mockResolvedValue({ configured, link: null });
  api.listMapWebhooks.mockResolvedValue(list);
  render(<MapSlackPanel />);
}

afterEach(() => {
  cleanup();
  for (const f of Object.values(api)) f.mockReset();
});

describe('MapSlackPanel', () => {
  it('lists the map\'s Slack channels — not its URL webhooks — with their events', async () => {
    setup([hook(), hook({ id: 'w2', url: 'https://hub.example', slackChannel: null })]);
    await screen.findByTestId('map-slack-row-C0CNR0PRZBJ');
    // Settings acts on the open map: the section names it.
    expect(screen.getByTestId('map-slack-title').textContent).toBe('Slack channels for Navy App');
    expect(screen.getAllByTestId(/^map-slack-row-/)).toHaveLength(1);
    expect((screen.getByTestId('map-slack-events-C0CNR0PRZBJ-node.question') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('map-slack-events-C0CNR0PRZBJ-node.blocked') as HTMLInputElement).checked).toBe(false);
    expect(screen.getByText('last post OK')).toBeTruthy();
  });

  it('connects a channel by name: sent as the name, the server looks it up', async () => {
    setup([]);
    await screen.findByText('No channel connected yet.');
    api.connectSlackChannel.mockResolvedValue(hook({ id: 'w8', slackChannel: 'C0TEAM0001', url: 'slack:C0TEAM0001', events: ['node.question', 'node.done'] }));
    fireEvent.change(screen.getByTestId('map-slack-channel'), { target: { value: ' #mb_team ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect channel' }));
    await screen.findByTestId('map-slack-row-C0TEAM0001');
    expect(api.connectSlackChannel.mock.calls[0][1]).toBe('mb_team');
  });

  it('connects a channel with the picked events; a bad id is refused before any call', async () => {
    setup([]);
    await screen.findByText('No channel connected yet.');
    fireEvent.change(screen.getByTestId('map-slack-channel'), { target: { value: 'two words' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect channel' }));
    expect(screen.getByTestId('map-slack-error').textContent).toMatch(/Channel ID/);
    expect(api.connectSlackChannel).not.toHaveBeenCalled();

    api.connectSlackChannel.mockResolvedValue(hook({ id: 'w9', slackChannel: 'C0123ABCD', url: 'slack:C0123ABCD', events: ['node.question', 'node.blocked'] }));
    fireEvent.click(screen.getByTestId('map-slack-new-node.done')); // off
    fireEvent.click(screen.getByTestId('map-slack-new-node.blocked')); // on
    fireEvent.change(screen.getByTestId('map-slack-channel'), { target: { value: ' c0123abcd ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect channel' }));
    await screen.findByTestId('map-slack-row-C0123ABCD');
    expect(api.connectSlackChannel).toHaveBeenCalledWith('m1', 'C0123ABCD', ['node.question', 'node.blocked'], true);
  });

  it('offers tickets waiting for approval (#714): off by default, sent when ticked', async () => {
    setup([]);
    await screen.findByText('No channel connected yet.');
    const box = screen.getByTestId('map-slack-new-ticket.proposed') as HTMLInputElement;
    expect(box.parentElement!.textContent).toBe('Tickets waiting for approval (with Approve / Reject)');
    expect(box.checked).toBe(false);
    api.connectSlackChannel.mockResolvedValue(hook({ id: 'w9', slackChannel: 'C0123ABCD', url: 'slack:C0123ABCD', events: ['node.question', 'ticket.proposed', 'node.done'] }));
    fireEvent.click(box);
    fireEvent.change(screen.getByTestId('map-slack-channel'), { target: { value: 'C0123ABCD' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect channel' }));
    await screen.findByTestId('map-slack-row-C0123ABCD');
    expect(api.connectSlackChannel).toHaveBeenCalledWith('m1', 'C0123ABCD', ['node.question', 'ticket.proposed', 'node.done'], true);
    expect((screen.getByTestId('map-slack-events-C0123ABCD-ticket.proposed') as HTMLInputElement).checked).toBe(true);
  });

  it('"Group by ticket": on for a new connection (untick to keep one message per event), toggled per connection', async () => {
    setup([hook()]);
    await screen.findByTestId('map-slack-row-C0CNR0PRZBJ');
    // An existing connection keeps what it has until someone ticks it.
    const existing = screen.getByTestId('map-slack-group-C0CNR0PRZBJ') as HTMLInputElement;
    expect(existing.checked).toBe(false);
    api.updateMapWebhook.mockResolvedValueOnce(hook({ groupByTicket: true }));
    fireEvent.click(existing);
    await vi.waitFor(() => expect(api.updateMapWebhook).toHaveBeenCalledWith('m1', 'w1', { groupByTicket: true }));
    await vi.waitFor(() => expect((screen.getByTestId('map-slack-group-C0CNR0PRZBJ') as HTMLInputElement).checked).toBe(true));

    const fresh = screen.getByTestId('map-slack-new-group') as HTMLInputElement;
    expect(fresh.checked).toBe(true);
    fireEvent.click(fresh);
    api.connectSlackChannel.mockResolvedValue(hook({ id: 'w9', slackChannel: 'C0123ABCD', url: 'slack:C0123ABCD' }));
    fireEvent.change(screen.getByTestId('map-slack-channel'), { target: { value: 'C0123ABCD' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect channel' }));
    await screen.findByTestId('map-slack-row-C0123ABCD');
    expect(api.connectSlackChannel).toHaveBeenCalledWith('m1', 'C0123ABCD', ['node.question', 'node.done'], false);
  });

  it('shows the server\'s refusal (who may connect) as is', async () => {
    setup([]);
    await screen.findByText('No channel connected yet.');
    api.connectSlackChannel.mockRejectedValue(new Error('Your linked Slack account is not a member of channel C0123ABCD — only its members may connect it'));
    fireEvent.change(screen.getByTestId('map-slack-channel'), { target: { value: 'C0123ABCD' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect channel' }));
    expect((await screen.findByTestId('map-slack-error')).textContent).toMatch(/not a member/);
  });

  it('changes events, pauses, tests and removes a connection', async () => {
    setup([hook()]);
    await screen.findByTestId('map-slack-row-C0CNR0PRZBJ');
    api.updateMapWebhook.mockResolvedValueOnce(hook({ events: ['node.question', 'node.done', 'node.blocked'] }));
    fireEvent.click(screen.getByTestId('map-slack-events-C0CNR0PRZBJ-node.blocked'));
    await vi.waitFor(() => expect(api.updateMapWebhook).toHaveBeenCalledWith('m1', 'w1', { events: ['node.done', 'node.question', 'node.blocked'] }));

    api.updateMapWebhook.mockResolvedValueOnce(hook({ active: false }));
    await vi.waitFor(() => expect((screen.getByRole('button', { name: 'Pause' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    await screen.findByText('paused');
    expect(api.updateMapWebhook).toHaveBeenLastCalledWith('m1', 'w1', { active: false });

    api.pingMapWebhook.mockResolvedValue({ delivered: false, status: 200, error: 'not_in_channel' });
    await vi.waitFor(() => expect((screen.getByRole('button', { name: 'Send test' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Send test' }));
    await screen.findByText('Slack refused: not_in_channel');

    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await vi.waitFor(() => expect((screen.getByRole('button', { name: 'Remove' }) as HTMLButtonElement).disabled).toBe(false));
    api.deleteMapWebhook.mockResolvedValue(undefined);
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await screen.findByText('No channel connected yet.');
    expect(api.deleteMapWebhook).toHaveBeenCalledWith('m1', 'w1');
  });

  it('a box changed keeps the events the panel does not offer; "all" opens up to every event', async () => {
    setup([hook({ events: ['queue.empty', 'node.question'] }), hook({ id: 'w3', slackChannel: 'C0ALLALL01', url: 'slack:C0ALLALL01', events: [] })]);
    await screen.findByTestId('map-slack-row-C0ALLALL01');
    api.updateMapWebhook.mockResolvedValue(hook());
    fireEvent.click(screen.getByTestId('map-slack-events-C0CNR0PRZBJ-node.done'));
    await vi.waitFor(() => expect(api.updateMapWebhook).toHaveBeenCalledWith('m1', 'w1', { events: ['node.done', 'node.question', 'queue.empty'] }));
    await vi.waitFor(() => expect((screen.getByTestId('map-slack-events-C0ALLALL01-node.behind') as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('map-slack-events-C0ALLALL01-node.behind'));
    await vi.waitFor(() => expect(api.updateMapWebhook).toHaveBeenCalledTimes(2));
    const sent = api.updateMapWebhook.mock.calls[1][2].events as string[];
    expect(sent).toContain('queue.empty');
    expect(sent).toContain('node.released');
    expect(sent).not.toContain('node.behind');
    // "All" never meant tickets waiting for approval (opt-in, #714): unticked, and not opened up by another box.
    expect(sent).not.toContain('ticket.proposed');
    expect((screen.getByTestId('map-slack-events-C0ALLALL01-ticket.proposed') as HTMLInputElement).checked).toBe(false);
  });

  it('a test refreshes the row\'s last-post status', async () => {
    setup([hook({ lastStatus: null, lastError: 'slack: not_in_channel' })]);
    await screen.findByText(/last post failed/);
    api.pingMapWebhook.mockResolvedValue({ delivered: true, status: 200, error: null });
    api.listMapWebhooks.mockResolvedValue([hook()]);
    fireEvent.click(screen.getByRole('button', { name: 'Send test' }));
    await screen.findByText('last post OK');
  });

  it('hidden for a non-admin (403) and without a Slack bot token', async () => {
    api.getSlackSettings.mockResolvedValue({ configured: true, link: null });
    api.listMapWebhooks.mockRejectedValue(new Error('Forbidden'));
    const { container } = render(<MapSlackPanel />);
    await vi.waitFor(() => expect(api.listMapWebhooks).toHaveBeenCalled());
    expect(container.innerHTML).toBe('');
    cleanup();
    setup([hook()], false);
    await vi.waitFor(() => expect(api.listMapWebhooks).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('map-slack-panel')).toBeNull();
  });
});
