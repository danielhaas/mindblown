// @vitest-environment jsdom
/**
 * Guided idea-giver setup: one checklist on My page for the map's admins —
 * pick the person, credit their ideas, review their notes, preview their
 * My page, switch them on — one step open at a time, each done from the
 * data. Only the last step writes the Idea-giver flag. Stub data only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';

const m = vi.hoisted(() => ({
  fetchReleaseForecast: vi.fn(),
  fetchMyIdeas: vi.fn(),
  fetchAsks: vi.fn(),
  fetchOpenProposals: vi.fn(),
  fetchOutcomeDrafts: vi.fn(),
  runOutcomeDrafts: vi.fn(),
  updateNode: vi.fn(),
  listPeople: vi.fn(),
  fetchMyPagePreview: vi.fn(),
  proposeIdeaCredits: vi.fn(),
  creditIdeas: vi.fn(),
  setIdeaGiver: vi.fn(),
  setExternalDocsSource: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../api.js')>();
  return { ...real, ...m };
});

import { MyPage } from '../MyPage.js';
import { setupDone, currentStep, openIdeaGiverSetup } from '../IdeaGiverSetup.js';
import { useMindmapStore } from '../store.js';

const person = (o: Record<string, unknown>) => ({
  role: null, permission: 'view', owner: false, ideaGiver: false, externalDocsSource: false, knowsAbout: null, hidden: false, contributions: null, you: false, ...o,
});
let rita = person({ userId: 'u-rita', name: 'Rita' });
const me = person({ userId: 'u-me', name: 'Owner', permission: 'admin', owner: true, you: true });

const idea = (id: string, text: string, state: string) => ({ id, text, state, note: null, description: null, verificationText: null, verificationUrl: null, prs: [], children: [], deletedAt: null, createdAt: '2026-12-01T00:00:00Z' });
let credited: ReturnType<typeof idea>[] = [];
let drafts: { nodeId: string; text: string; note: string; userId: string; name: string }[] = [];

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

function as(permission: 'admin' | 'view') {
  useMindmapStore.setState({
    currentMapId: 'map-1',
    currentMap: { id: 'map-1', name: 'Bakery', description: '' } as never,
    activeView: 'me',
    user: { id: 'u-me', name: 'Owner' } as never,
    mapAccess: { mapId: 'map-1', permission, roleLabel: null, invitedByName: null, welcome: false } as never,
  });
}

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset();
  rita = person({ userId: 'u-rita', name: 'Rita' });
  credited = [];
  drafts = [{ nodeId: 'n9', text: 'Gift cards', note: 'Paper cards only.', userId: 'u-rita', name: 'Rita' }, { nodeId: 'n8', text: 'Other', note: 'x', userId: 'u-other', name: 'Otto' }];
  m.fetchReleaseForecast.mockResolvedValue({ releases: [] });
  m.fetchMyIdeas.mockResolvedValue({ ideas: [] });
  m.fetchAsks.mockResolvedValue({ items: [] });
  m.fetchOpenProposals.mockResolvedValue({ items: [] });
  m.fetchOutcomeDrafts.mockImplementation(async () => ({ drafts }));
  m.updateNode.mockImplementation(async (_m: string, id: string) => {
    drafts = drafts.filter((d) => d.nodeId !== id);
    return {};
  });
  m.listPeople.mockImplementation(async () => ({ people: [me, rita], agents: [] }));
  m.fetchMyPagePreview.mockImplementation(async (_map: string, userId: string) => ({
    person: { userId, name: 'Rita', ideaGiver: rita.ideaGiver, externalDocsSource: false },
    ideas: credited,
    waiting: { asks: [{ askId: 'k1', mapId: 'map-1', question: 'Which flour?', title: null, options: [], forMe: true }], proposals: [] },
    mail: { optedOut: false, wouldSend: true, news: { waiting: 1, newWaiting: 1, finished: [] }, subject: 'Bakery: 1 decision waits for you', text: 'One decision waits for you.\n\nOpen My page: …' },
  }));
  m.proposeIdeaCredits.mockResolvedValue({ proposals: [{ nodeId: 'n1', text: 'Sourdough', reason: 'She asked for it', currentReporter: null }], scanned: 4, truncated: false });
  m.creditIdeas.mockImplementation(async () => {
    credited = [idea('n1', 'Sourdough', 'built')];
    return { credited: ['n1'] };
  });
  m.setIdeaGiver.mockImplementation(async (_m: string, _u: string, on: boolean) => {
    rita = { ...rita, ideaGiver: on };
    return { mapId: 'map-1', userId: 'u-rita', ideaGiver: on };
  });
});

describe('setup steps from the data', () => {
  it('the current step is the first not done; the flag finishes it', () => {
    const base = { person: { userId: 'u', ideaGiver: false }, ideas: 0, pendingNotes: 1, skippedCredit: false, previewed: false };
    expect(currentStep(setupDone({ ...base, person: null }))).toBe('person');
    expect(currentStep(setupDone(base))).toBe('credit');
    expect(currentStep(setupDone({ ...base, skippedCredit: true }))).toBe('notes');
    expect(currentStep(setupDone({ ...base, ideas: 2, pendingNotes: 0 }))).toBe('preview');
    expect(currentStep(setupDone({ ...base, ideas: 2, pendingNotes: 0, previewed: true }))).toBe('switch');
    expect(currentStep(setupDone({ ...base, person: { userId: 'u', ideaGiver: true }, ideas: 2, pendingNotes: 0 }))).toBeNull();
  });
});

describe('My page — set up an idea-giver', () => {
  it('goes from nothing to a switched-on idea-giver without leaving the checklist; only the last step sets the flag', async () => {
    as('admin');
    const { findByText, findByTestId, getByLabelText, getByText, queryByTestId } = render(<MyPage />);
    fireEvent.click(await findByText('Set up an idea-giver'));
    const setup = await findByTestId('idea-giver-setup');

    // 1. Pick the person — only step 1 is open.
    expect(within(setup).getByTestId('setup-step-1').querySelector('[aria-expanded="true"]')).toBeTruthy();
    expect(within(setup).getByTestId('setup-step-2').querySelector('[aria-expanded="false"]')).toBeTruthy();
    expect(within(getByLabelText('Idea-giver')).queryByText('Owner')).toBeNull();
    fireEvent.change(getByLabelText('Idea-giver'), { target: { value: 'u-rita' } });

    // 2. Credit their ideas — the People page flow, embedded.
    expect(await findByTestId('credit-ideas')).toBeTruthy();
    expect(within(setup).getByTestId('setup-step-1').getAttribute('data-done')).toBe('true');
    fireEvent.click(await findByText('Credit 1 to Rita'));
    await waitFor(() => expect(m.creditIdeas).toHaveBeenCalledWith('map-1', 'u-rita', ['n1']));

    // 3. Their drafts only (Otto's stays out); approving the last one finishes the step.
    expect(await findByText('Gift cards')).toBeTruthy();
    expect(within(setup).queryByText('Other')).toBeNull();
    expect(within(setup).getByTestId('setup-step-2').textContent).toContain('1 idea credited');
    fireEvent.click(getByText('Approve'));

    // 4. The preview: their headline and what waits for them, nothing to click.
    const preview = await findByTestId('my-page-preview');
    expect(within(preview).getByTestId('my-page-preview-headline').textContent).toBe('1 of your 1 idea is built — 1 thing needs a decision from you.');
    expect(within(preview).getByText('Which flour?')).toBeTruthy();
    expect((within(preview).getByText('Answer') as HTMLButtonElement).disabled).toBe(true);
    expect(m.fetchMyPagePreview).toHaveBeenCalledWith('map-1', 'u-rita');
    expect(m.setIdeaGiver).not.toHaveBeenCalled();
    fireEvent.click(getByText('Looks right'));

    // 5. What they will get, then the switch.
    expect((await findByTestId('setup-mail-preview')).textContent).toContain('Bakery: 1 decision waits for you');
    fireEvent.click(getByText('Switch Rita on'));
    await waitFor(() => expect(m.setIdeaGiver).toHaveBeenCalledWith('map-1', 'u-rita', true));

    // Finished: one line, on the row too.
    expect((await findByTestId('idea-giver-setup-done')).textContent).toContain('Idea-giver set up ✓ — Rita');
    expect(queryByTestId('idea-giver-setup')).toBeNull();
    expect((await findByTestId('my-page-row-setup')).textContent).toContain('Idea-giver set up ✓');
    expect(m.setIdeaGiver).toHaveBeenCalledTimes(1);
  });

  it('a done step reopens on a click; skip finishes step 2', async () => {
    as('admin');
    window.history.replaceState(null, '', '/?setup=u-rita&open=setup');
    const { findByTestId, getByText, findByText } = render(<MyPage />);
    const setup = await findByTestId('idea-giver-setup');
    await findByTestId('credit-ideas');
    fireEvent.click(getByText(/^Skip/));
    expect(await findByText('Gift cards')).toBeTruthy();
    expect(within(setup).getByTestId('setup-step-2').textContent).toContain('skipped');
    // Step 1 reopens; step 3 closes.
    fireEvent.click(within(within(setup).getByTestId('setup-step-1')).getByRole('button'));
    await waitFor(() => expect(within(setup).queryByText('Gift cards')).toBeNull());
    expect(within(setup).getByLabelText('Idea-giver')).toBeTruthy();
  });

  it("the Share dialog's link opens an open My page on the person", async () => {
    as('admin');
    const { findByTestId, findByText } = render(<MyPage />);
    await findByText('Set up an idea-giver');
    openIdeaGiverSetup('u-rita');
    expect(await findByTestId('credit-ideas')).toBeTruthy();
  });

  it('a viewer below admin never sees the checklist', async () => {
    as('view');
    const { findByTestId, queryByText } = render(<MyPage />);
    await findByTestId('my-page-headline-text');
    expect(queryByText('Set up an idea-giver')).toBeNull();
    expect(m.listPeople).not.toHaveBeenCalled();
    expect(m.fetchMyPagePreview).not.toHaveBeenCalled();
  });
});
