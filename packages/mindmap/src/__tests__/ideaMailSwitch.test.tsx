// @vitest-environment jsdom
/**
 * My page 7/7 — the idea-giver's own switch for the short mail and its
 * preview, under the weekly switch (People page) and in Settings → Daily
 * mail (where the mail's footer sends them). Only for an idea-giver.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const api = vi.hoisted(() => ({
  getMyWeekly: vi.fn(),
  setMyWeekly: vi.fn(),
  previewMapWeekly: vi.fn(),
  setMyIdeaMail: vi.fn(),
  previewMyIdeaMail: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...api }));

import { MyWeeklySwitch } from '../WeeklyMail.js';
import { WeeklySwitches } from '../DigestMailPanel.js';

const entry = (over: object = {}) => ({ mapId: 'm1', mapName: 'Navy', mapEnabled: true, weekday: 5, enabled: true, channel: 'mail', ideaGiver: true, ideaMail: true, ...over });

beforeEach(() => {
  api.getMyWeekly.mockReset().mockResolvedValue({ maps: [entry()] });
  api.setMyIdeaMail.mockReset().mockImplementation(async (mapId: string, ideaMail: boolean) => ({ mapId, ideaMail }));
  api.previewMyIdeaMail.mockReset().mockResolvedValue({
    optedOut: false,
    wouldSend: true,
    subject: 'Navy: 2 decisions waiting, 1 idea finished',
    text: '2 decisions waiting · 1 idea finished: CSV export',
    html: '<p>2 decisions waiting · 1 idea finished: CSV export</p>',
  });
});
afterEach(cleanup);

describe("the idea-giver's mail switch", () => {
  it('shows under the weekly switch, turns it off, and previews the mail', async () => {
    render(<MyWeeklySwitch mapId="m1" email="rita@example.com" />);
    const sw = await screen.findByTestId('my-idea-mail-switch');
    expect(sw.textContent).toContain('by mail to rita@example.com');
    const box = within(sw).getByTestId('my-idea-mail-m1') as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    await waitFor(() => expect(api.setMyIdeaMail).toHaveBeenCalledWith('m1', false));
    await waitFor(() => expect(box.checked).toBe(false));

    fireEvent.click(within(sw).getByText('Preview'));
    expect((await within(sw).findByTestId('weekly-preview-mail')).textContent).toContain('Navy: 2 decisions waiting, 1 idea finished');
  });

  it('not for someone who is not the map\'s idea-giver', async () => {
    api.getMyWeekly.mockResolvedValue({ maps: [entry({ ideaGiver: false })] });
    render(<MyWeeklySwitch mapId="m1" email="rita@example.com" />);
    await screen.findByTestId('my-weekly-switch');
    expect(screen.queryByTestId('my-idea-mail-switch')).toBeNull();
  });

  it('in Settings → Daily mail, for each map they give ideas to', async () => {
    api.getMyWeekly.mockResolvedValue({ maps: [entry(), entry({ mapId: 'm2', mapName: 'Other', ideaGiver: false })] });
    render(<WeeklySwitches />);
    const list = await screen.findByTestId('idea-mail-switches');
    expect(within(list).getByTestId('my-idea-mail-m1')).toBeTruthy();
    expect(within(list).queryByTestId('my-idea-mail-m2')).toBeNull();
  });
});
