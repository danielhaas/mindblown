// @vitest-environment jsdom
/**
 * The Wiki setup card: each step done / open / not possible with its one
 * button — the buttons call the existing actions, "File a fix" lists the
 * hidden-path hits, a step can be dismissed, "Wiki ready ✓" when the rest
 * is done; a compact line in the onboarding card. Admins only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { wikiSetupSteps, type WikiSetupInput, type WikiSetupStatus } from '@mindblown/core';

const mocks = vi.hoisted(() => ({
  getWikiSetup: vi.fn(),
  setWikiSetupDismissed: vi.fn(),
  fileWikiReaderFix: vi.fn(),
  suggestWikiStructure: vi.fn(),
  startDocsFill: vi.fn(),
  draftShowcase: vi.fn(),
  importShowcaseDraft: vi.fn(),
  setMapWeekly: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...mocks }));

import { WikiSetupCard } from '../WikiSetupCard.js';
import { useMindmapStore } from '../store.js';

const base: WikiSetupInput = {
  repo: { owner: 'LOKE-Future', name: 'loke-support', forgeKind: 'github', problem: null },
  fleet: { name: 'gamora-loke' },
  aiPolicy: 'any',
  aiModel: 'claude',
  gap: { pages: [], toWrite: [{ kind: 'api', title: 'API', status: 'missing', doc: null, missing: [], target: 'docs/api.md' }] },
  gapError: null,
  docsFillTicket: null,
  structure: { topics: 0, startHere: 0, pages: 4, waits: false },
  tour: null,
  tourTicket: null,
  tourTicketDone: null,
  docDriftSweep: false,
  weekly: { enabled: false, weekday: 5 },
  readers: {
    hiddenFiles: 2,
    byReason: [{ reason: 'deploy/', count: 2 }],
    scanned: { docs: 4, chapters: 0, dives: 0 },
    skippedDocs: 0,
    hits: [{ kind: 'doc', id: 'docs/ops.md', title: 'docs/ops.md', paths: ['deploy/ship.sh'] }],
  },
  readersError: null,
  readerFixTicket: null,
  dismissed: [],
};

function status(over: Partial<WikiSetupInput> = {}): WikiSetupStatus {
  const i = { ...base, ...over };
  return { mapId: 'm1', mapName: 'Loke', ...wikiSetupSteps(i), aiModel: i.aiModel, weekly: i.weekly, gap: i.gap, readers: i.readers };
}

function setAdmin(permission: 'admin' | 'view' = 'admin') {
  const updateMapSettings = vi.fn(async () => true);
  const setActiveView = vi.fn();
  useMindmapStore.setState({
    currentMapId: 'm1',
    // The creator counts as admin: a view user is someone else.
    currentMap: { id: 'm1', name: 'Loke', createdBy: permission === 'admin' ? 'u1' : 'u9' } as never,
    user: { id: 'u1', name: 'Ann' } as never,
    members: [{ userId: 'u1', name: 'Ann', email: 'a@x', permission }],
    membersMapId: 'm1',
    membersError: null,
    loadMembers: vi.fn(async () => {}) as never,
    updateMapSettings: updateMapSettings as never,
    setActiveView: setActiveView as never,
  });
  return { updateMapSettings, setActiveView };
}

beforeEach(() => {
  window.localStorage.clear();
  for (const m of Object.values(mocks)) m.mockReset();
});
afterEach(() => cleanup());

describe('WikiSetupCard', () => {
  it('shows each step with its state and one button', async () => {
    mocks.getWikiSetup.mockResolvedValue(status());
    setAdmin();
    render(<WikiSetupCard onOpenTour={vi.fn()} />);
    expect(await screen.findByTestId('wiki-setup-card')).toBeTruthy();
    expect(screen.getByTestId('wiki-setup-summary').textContent).toBe('2 of 9 done');
    expect(screen.getByTestId('wiki-setup-step-repo').dataset.state).toBe('done');
    expect(screen.getByTestId('wiki-setup-step-tourPublished').dataset.state).toBe('unavailable');
    expect(screen.getByTestId('wiki-setup-step-tourPublished').textContent).toContain('Not possible: no tour yet — draft it first.');
    expect(screen.getByRole('button', { name: 'Fill the docs' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Draft the tour' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'File a fix' })).toBeTruthy();
    expect(screen.getByTestId('wiki-setup-hits').textContent).toContain('docs/ops.md cites deploy/ship.sh');
  });

  it('the buttons run the existing actions and read the status again', async () => {
    mocks.getWikiSetup.mockResolvedValue(status());
    mocks.fileWikiReaderFix.mockResolvedValue({ node: null, created: true, hits: [], message: 'Ticket created: “Wiki: rewrite”.' });
    mocks.startDocsFill.mockResolvedValue({ node: null, created: true, gap: { pages: [], toWrite: [] }, message: 'Ticket created: fill.' });
    mocks.setMapWeekly.mockResolvedValue({ enabled: true, weekday: 1 });
    const { updateMapSettings } = setAdmin();
    render(<WikiSetupCard onOpenTour={vi.fn()} />);

    fireEvent.click(await screen.findByRole('button', { name: 'File a fix' }));
    expect(await screen.findByText('Ticket created: “Wiki: rewrite”.')).toBeTruthy();
    expect(mocks.fileWikiReaderFix).toHaveBeenCalledWith('m1');
    expect(mocks.getWikiSetup).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole('button', { name: 'Fill the docs' }));
    await waitFor(() => expect(mocks.startDocsFill).toHaveBeenCalledWith('m1'));

    const weekly = screen.getByTestId('wiki-setup-step-weeklyMail');
    fireEvent.change(weekly.querySelector('select')!, { target: { value: '1' } });
    fireEvent.click(weekly.querySelector('button:not([style*="underline"])') as HTMLElement);
    await waitFor(() => expect(mocks.setMapWeekly).toHaveBeenCalledWith('m1', { enabled: true, weekday: 1 }));

    fireEvent.click(screen.getByTestId('wiki-setup-step-docCheck').querySelector('button:not([style*="underline"])') as HTMLElement);
    await waitFor(() => expect(updateMapSettings).toHaveBeenCalledWith({ docDriftSweep: true }));
  });

  it('draft ticket done, nothing imported: "Tour drafted" stays open — "Import now" imports it and reads the card again', async () => {
    mocks.getWikiSetup
      .mockResolvedValueOnce(status({ tourTicketDone: { id: 'n-draft', text: 'Showcase draft', status: 'done' } }))
      .mockResolvedValue(status({ tour: { status: 'draft' } }));
    mocks.importShowcaseDraft.mockResolvedValue({ imported: true, chapters: 6, openQuestions: 5 });
    setAdmin();
    render(<WikiSetupCard onOpenTour={vi.fn()} />);
    const step = await screen.findByTestId('wiki-setup-step-tourDraft');
    expect(step.dataset.state).toBe('open');
    expect(step.textContent).toContain('PR merged but the draft was not imported');
    expect(screen.queryByRole('button', { name: 'Draft the tour' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Import now' }));
    expect(await screen.findByText('Draft imported: 6 chapter(s), 5 open question(s).')).toBeTruthy();
    expect(mocks.importShowcaseDraft).toHaveBeenCalledWith('m1');
    await waitFor(() => expect(screen.getByTestId('wiki-setup-step-tourDraft').dataset.state).toBe('done'));
  });

  it('a draft tour: "Review the tour" opens it — publishing stays the owner\'s click there', async () => {
    mocks.getWikiSetup.mockResolvedValue(status({ tour: { status: 'draft' } }));
    setAdmin();
    const onOpenTour = vi.fn();
    render(<WikiSetupCard onOpenTour={onOpenTour} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review the tour' }));
    expect(onOpenTour).toHaveBeenCalled();
  });

  it('structure: "Propose a structure" asks the AI, then opens the review; one that waits is only opened; "Not now" dismisses it', async () => {
    mocks.getWikiSetup.mockResolvedValue(status());
    mocks.suggestWikiStructure.mockResolvedValue(null);
    mocks.setWikiSetupDismissed.mockResolvedValue({ dismissed: ['structure'] });
    setAdmin();
    const onReview = vi.fn();
    render(<WikiSetupCard onReviewStructure={onReview} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Propose a structure' }));
    await waitFor(() => expect(onReview).toHaveBeenCalledTimes(1));
    expect(mocks.suggestWikiStructure).toHaveBeenCalledWith('m1');
    await waitFor(() => expect((screen.getByRole('button', { name: 'Not now' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    await waitFor(() => expect(mocks.setWikiSetupDismissed).toHaveBeenCalledWith('m1', ['structure']));
    cleanup();

    mocks.getWikiSetup.mockResolvedValue(status({ structure: { topics: 0, startHere: 0, pages: 4, waits: true } }));
    render(<WikiSetupCard onReviewStructure={onReview} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review the proposal' }));
    expect(onReview).toHaveBeenCalledTimes(2);
    expect(mocks.suggestWikiStructure).toHaveBeenCalledTimes(1);
  });

  it('structure: a refusal is shown on the step and opens nothing', async () => {
    mocks.getWikiSetup.mockResolvedValue(status());
    mocks.suggestWikiStructure.mockRejectedValue(new Error('The AI did not answer.'));
    setAdmin();
    const onReview = vi.fn();
    render(<WikiSetupCard onReviewStructure={onReview} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Propose a structure' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The AI did not answer.');
    expect(onReview).not.toHaveBeenCalled();
  });

  it('a step can be dismissed; the rest done reads "Wiki ready ✓" and the card starts collapsed', async () => {
    mocks.getWikiSetup.mockResolvedValue(status());
    mocks.setWikiSetupDismissed.mockResolvedValue({ dismissed: ['weeklyMail'] });
    setAdmin();
    render(<WikiSetupCard />);
    const weekly = await screen.findByTestId('wiki-setup-step-weeklyMail');
    fireEvent.click(weekly.querySelector('button[style*="underline"]') as HTMLElement);
    await waitFor(() => expect(mocks.setWikiSetupDismissed).toHaveBeenCalledWith('m1', ['weeklyMail']));
    cleanup();

    mocks.getWikiSetup.mockResolvedValue(
      status({ gap: { pages: [], toWrite: [] }, structure: { topics: 2, startHere: 3, pages: 4, waits: false }, tour: { status: 'published' }, docDriftSweep: true, readers: { ...base.readers!, hits: [] }, dismissed: ['weeklyMail'] }),
    );
    render(<WikiSetupCard />);
    expect((await screen.findByTestId('wiki-setup-summary')).textContent).toBe('Wiki ready ✓');
    expect(screen.queryByTestId('wiki-setup-step-repo')).toBeNull();
  });

  it('compact (the onboarding card): one line that opens the Wiki tab', async () => {
    mocks.getWikiSetup.mockResolvedValue(status());
    const { setActiveView } = setAdmin();
    render(<WikiSetupCard compact />);
    expect((await screen.findByTestId('wiki-setup-line')).textContent).toContain('Wiki: 2 of 9 steps');
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(setActiveView).toHaveBeenCalledWith('wiki');
  });

  it('not for a view user', async () => {
    mocks.getWikiSetup.mockResolvedValue(status());
    setAdmin('view');
    const { container } = render(<WikiSetupCard />);
    await new Promise((r) => setTimeout(r, 0));
    expect(container.innerHTML).toBe('');
    expect(mocks.getWikiSetup).not.toHaveBeenCalled();
  });
});
