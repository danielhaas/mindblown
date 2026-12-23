// @vitest-environment jsdom
/**
 * #812: the invite form warns when the map's wiki is not ready for a
 * reader — no repo, docs not filled, tour not published (not dismissed) —
 * names what is missing and links the Wiki setup card. It never blocks:
 * the button says "Invite anyway". No warning when the wiki is ready, a
 * missing step was dismissed, or the setup status cannot be read (not an
 * admin).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { wikiInviteGaps, wikiSetupSteps, type WikiSetupInput, type WikiSetupStatus } from '@mindblown/core';

const mocks = vi.hoisted(() => ({
  getWikiSetup: vi.fn(),
  fetchPermissions: vi.fn(),
  shareMap: vi.fn(),
  fetchShareSuggestions: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...mocks }));

import { ShareDialog } from '../ShareDialog.js';
import { useMindmapStore } from '../store.js';

const ready: WikiSetupInput = {
  repo: { owner: 'o', name: 'r', forgeKind: 'github', problem: null },
  fleet: { name: 'f' },
  aiPolicy: 'any',
  aiModel: 'claude',
  gap: { pages: [], toWrite: [] },
  gapError: null,
  docsFillTicket: null,
  structure: { topics: 1, startHere: 1, pages: 3, waits: false },
  tour: { status: 'published' },
  tourTicket: null,
  tourTicketDone: null,
  docDriftSweep: true,
  weekly: { enabled: true, weekday: 5 },
  readers: { hiddenFiles: 0, byReason: [], scanned: { docs: 4, chapters: 6, dives: 0 }, skippedDocs: 0, hits: [] },
  readersError: null,
  readerFixTicket: null,
  dismissed: [],
};

function status(over: Partial<WikiSetupInput> = {}): WikiSetupStatus {
  const i = { ...ready, ...over };
  return { mapId: 'm1', mapName: 'Sonar', ...wikiSetupSteps(i), aiModel: i.aiModel, weekly: i.weekly, gap: i.gap, readers: i.readers };
}

const notReady = status({
  tour: { status: 'draft' },
  gap: { pages: [], toWrite: [{ kind: 'api', title: 'API', status: 'missing', doc: null, missing: [], target: 'docs/api.md' }] },
});

let setActiveView: ReturnType<typeof vi.fn>;

beforeEach(() => {
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.fetchPermissions.mockResolvedValue({ permissions: [], pendingInvites: [] });
  mocks.fetchShareSuggestions.mockResolvedValue({ people: [] });
  mocks.shareMap.mockResolvedValue({ status: 'invited', email: 'maren@x.invalid', permission: 'edit' });
  setActiveView = vi.fn();
  useMindmapStore.setState({ user: { id: 'u1', name: 'Dan' } as never, currentMap: { id: 'm1', name: 'Sonar', createdBy: 'u1' } as never, setActiveView: setActiveView as never });
});
afterEach(() => cleanup());

describe('invite: the wiki is not ready for readers (#812)', () => {
  it('names what is missing, links the Wiki setup, and lets you invite anyway', async () => {
    mocks.getWikiSetup.mockResolvedValue(notReady);
    const onClose = vi.fn();
    render(<ShareDialog mapId="m1" onClose={onClose} />);
    const note = await screen.findByRole('note', { name: 'The wiki is not ready for readers' });
    expect(note.textContent).toContain('Missing: docs filled, tour published.');

    fireEvent.change(screen.getByPlaceholderText('Enter email address'), { target: { value: 'maren@x.invalid' } });
    fireEvent.click(screen.getByRole('button', { name: 'Invite anyway' }));
    await waitFor(() => expect(mocks.shareMap).toHaveBeenCalledWith('m1', 'maren@x.invalid', 'edit', expect.anything()));

    fireEvent.click(screen.getByRole('button', { name: 'Open the Wiki setup' }));
    expect(setActiveView).toHaveBeenCalledWith('wiki');
    expect(onClose).toHaveBeenCalled();
  });

  it('no warning when the wiki is ready, a missing step was dismissed, or the status cannot be read', async () => {
    for (const result of [status(), status({ tour: { status: 'draft' }, dismissed: ['tourPublished'] })]) {
      mocks.getWikiSetup.mockResolvedValueOnce(result);
      render(<ShareDialog mapId="m1" onClose={() => {}} />);
      await waitFor(() => expect(mocks.getWikiSetup).toHaveBeenCalled());
      await screen.findByRole('button', { name: 'Invite' });
      expect(screen.queryByRole('note', { name: 'The wiki is not ready for readers' })).toBeNull();
      cleanup();
      mocks.getWikiSetup.mockReset();
    }
    mocks.getWikiSetup.mockRejectedValueOnce(new Error('403'));
    render(<ShareDialog mapId="m1" onClose={() => {}} />);
    await screen.findByRole('button', { name: 'Invite' });
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('wikiInviteGaps: only repo, docs and the published tour count — not the weekly mail or the docs check', () => {
    const s = status({ docDriftSweep: false, weekly: { enabled: false, weekday: 5 }, repo: null });
    expect(wikiInviteGaps(s).map((x) => x.id)).toEqual(expect.arrayContaining(['repo']));
    expect(wikiInviteGaps(s).map((x) => x.id)).not.toContain('docCheck');
    expect(wikiInviteGaps(s).map((x) => x.id)).not.toContain('weeklyMail');
    expect(wikiInviteGaps(status())).toEqual([]);
  });
});

describe('invite: people from my other maps (#847)', () => {
  it('offers them on the email box, name and map shown, minus those already on the map', async () => {
    mocks.getWikiSetup.mockResolvedValue(status());
    mocks.fetchPermissions.mockResolvedValue({ permissions: [{ mapId: 'm1', userId: 'u-joe', permission: 'view', userName: 'Joe' }], pendingInvites: [] });
    mocks.fetchShareSuggestions.mockResolvedValue({
      people: [
        { userId: 'u-maren', name: 'Maren', email: 'maren@x.invalid', fromMap: 'Sonarpipe' },
        { userId: 'u-joe', name: 'Joe', email: 'joe@x.invalid', fromMap: 'Navy' },
      ],
    });
    render(<ShareDialog mapId="m1" onClose={vi.fn()} />);
    const box = await screen.findByPlaceholderText('Email, or a name from your other maps');
    const list = document.getElementById(box.getAttribute('list')!)!;
    await waitFor(() => expect([...list.querySelectorAll('option')].map((o) => o.getAttribute('label'))).toEqual(['Maren · Sonarpipe']));
    expect(list.querySelector('option')!.getAttribute('value')).toBe('maren@x.invalid');
    expect(mocks.fetchShareSuggestions).toHaveBeenCalledWith('m1');
  });
});
