// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { SlackSettings } from '@mindblown/core';

const api = vi.hoisted(() => ({
  settings: { configured: true, link: null } as SlackSettings,
  getSlackSettings: vi.fn(),
  startSlackLink: vi.fn(),
  verifySlackLink: vi.fn(),
  setSlackMuted: vi.fn(),
  setSlackDigest: vi.fn(),
  unlinkSlack: vi.fn(),
  fetchMaps: vi.fn(async () => [
    { id: 'm1', name: 'Navy', archivedAt: null },
    { id: 'm2', name: 'Roadmap', archivedAt: null },
    { id: 'm3', name: 'Old', archivedAt: '2026-01-01' },
  ]),
}));
vi.mock('../api.js', () => api);

import { SlackPanel } from '../SlackPanel.js';

const linked = (muted: string[] = [], digest = false): SlackSettings => ({
  configured: true,
  link: { slackUserId: 'U012AB3CD', verifiedAt: '2026-11-30T01:00:00Z', mutedMapIds: muted, digest },
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('SlackPanel', () => {
  it('hidden when the server has no Slack', async () => {
    api.getSlackSettings.mockResolvedValue({ configured: false, link: null });
    const { container } = render(<SlackPanel />);
    await vi.waitFor(() => expect(api.getSlackSettings).toHaveBeenCalled());
    expect(container.innerHTML).toBe('');
  });

  it('member ID → Send code → code → Link', async () => {
    api.getSlackSettings.mockResolvedValue({ configured: true, link: null });
    api.startSlackLink.mockResolvedValue({ configured: true, link: { slackUserId: 'U012AB3CD', verifiedAt: null, mutedMapIds: [], digest: false } });
    api.verifySlackLink.mockResolvedValue(linked());
    render(<SlackPanel />);
    fireEvent.change(await screen.findByLabelText('Slack member ID'), { target: { value: ' U012AB3CD ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send code' }));
    await vi.waitFor(() => expect(api.startSlackLink).toHaveBeenCalledWith('U012AB3CD'));
    fireEvent.change(await screen.findByLabelText('Code from Slack'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Link' }));
    await vi.waitFor(() => expect(api.verifySlackLink).toHaveBeenCalledWith('123456'));
    expect(await screen.findByText(/Linked to Slack member U012AB3CD/)).toBeTruthy();
  });

  it('shows the server refusal', async () => {
    api.getSlackSettings.mockResolvedValue({ configured: true, link: { slackUserId: 'U012AB3CD', verifiedAt: null, mutedMapIds: [], digest: false } });
    api.verifySlackLink.mockRejectedValue(new Error('That is not the code Slack sent you'));
    render(<SlackPanel />);
    fireEvent.change(await screen.findByLabelText('Code from Slack'), { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Link' }));
    expect(await screen.findByText('That is not the code Slack sent you')).toBeTruthy();
  });

  it('unticking a live map mutes it; archived maps are not listed', async () => {
    api.getSlackSettings.mockResolvedValue(linked(['m2']));
    api.setSlackMuted.mockResolvedValue(linked(['m2', 'm1']));
    render(<SlackPanel />);
    const navy = (await screen.findByText('Navy')).querySelector('input') as HTMLInputElement;
    expect(navy.checked).toBe(true);
    expect(((await screen.findByText('Roadmap')).querySelector('input') as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByText('Old')).toBeNull();
    fireEvent.click(navy);
    await vi.waitFor(() => expect(api.setSlackMuted).toHaveBeenCalledWith(['m2', 'm1']));
  });

  it('Daily digest in Slack (#712): off by default; ticking it saves it on, unticking off', async () => {
    api.getSlackSettings.mockResolvedValue(linked());
    api.setSlackDigest.mockResolvedValueOnce(linked([], true)).mockResolvedValueOnce(linked([], false));
    render(<SlackPanel />);
    const box = (await screen.findByText('Daily digest in Slack')).closest('label')!.querySelector('input') as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    await vi.waitFor(() => expect(api.setSlackDigest).toHaveBeenCalledWith(true));
    await vi.waitFor(() => expect(box.checked).toBe(true));
    fireEvent.click(box);
    await vi.waitFor(() => expect(api.setSlackDigest).toHaveBeenLastCalledWith(false));
    await vi.waitFor(() => expect(box.checked).toBe(false));
  });

  it('no digest checkbox before the link is verified', async () => {
    api.getSlackSettings.mockResolvedValue({ configured: true, link: { slackUserId: 'U012AB3CD', verifiedAt: null, mutedMapIds: [], digest: false } });
    render(<SlackPanel />);
    await screen.findByLabelText('Code from Slack');
    expect(screen.queryByText('Daily digest in Slack')).toBeNull();
  });
});
