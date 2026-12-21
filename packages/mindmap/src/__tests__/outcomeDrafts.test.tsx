// @vitest-environment jsdom
/**
 * My page 4/7: the owner reviews the AI's "built differently" drafts on My
 * page — approve (source null), edit (their text), drop (no note) — and can
 * draft now. One collapsed summary row, never in the headline; not shown to
 * a viewer below admin. Stub data only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';

const m = vi.hoisted(() => ({
  fetchReleaseForecast: vi.fn(),
  fetchMyIdeas: vi.fn(),
  fetchAsks: vi.fn(),
  fetchOpenProposals: vi.fn(),
  fetchOutcomeDrafts: vi.fn(),
  runOutcomeDrafts: vi.fn(),
  updateNode: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../api.js')>();
  return { ...real, ...m };
});

import { MyPage } from '../MyPage.js';
import { useMindmapStore } from '../store.js';

const drafts = [
  { nodeId: 'n1', text: 'Live news feed', note: 'Built as a weekly email instead of a live feed.', userId: 'u-rita', name: 'Rita' },
  { nodeId: 'n2', text: 'Recipe search', note: 'Searches titles only, not ingredients.', userId: 'u-rita', name: 'Rita' },
  { nodeId: 'n3', text: 'Gift cards', note: 'Paper cards only for now.', userId: 'u-rita', name: 'Rita' },
];

afterEach(cleanup);

function as(permission: 'admin' | 'view') {
  useMindmapStore.setState({
    currentMapId: 'map-1',
    currentMap: { id: 'map-1', name: 'Bakery', description: '' } as never,
    activeView: 'me',
    mapAccess: { mapId: 'map-1', permission, roleLabel: null, invitedByName: null, welcome: false } as never,
  });
}

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset();
  m.fetchReleaseForecast.mockResolvedValue({ releases: [] });
  m.fetchMyIdeas.mockResolvedValue({ ideas: [] });
  m.fetchOutcomeDrafts.mockResolvedValue({ drafts });
  m.updateNode.mockResolvedValue({});
  m.fetchAsks.mockResolvedValue({ items: [] });
  m.fetchOpenProposals.mockResolvedValue({ items: [] });
});

/** The row sits collapsed below the headline; a click opens it. */
async function openRow(utils: { findByText: (t: string) => Promise<HTMLElement> }) {
  fireEvent.click(await utils.findByText('Outcome notes to review'));
}

describe('My page — outcome notes to review (4/7)', () => {
  it('the owner approves, edits and drops drafts', async () => {
    as('admin');
    const utils = render(<MyPage />);
    const { findAllByTestId, getAllByText, getByLabelText, getByText, queryByText, findByTestId } = utils;
    expect((await findByTestId('my-page-headline-text')).textContent).not.toMatch(/draft|outcome/i);
    expect((await findByTestId('my-page-row-drafts')).textContent).toContain('3 drafts to approve');
    expect(queryByText('Live news feed')).toBeNull();
    await openRow(utils);
    expect(await findAllByTestId('outcome-draft')).toHaveLength(3);
    expect(getByText(/Built as a weekly email/)).toBeTruthy();

    fireEvent.click(getAllByText('Approve')[0]);
    await waitFor(() => expect(m.updateNode).toHaveBeenCalledWith('map-1', 'n1', { ideaOutcomeNoteSource: null }));
    await waitFor(() => expect(queryByText('Live news feed')).toBeNull());

    fireEvent.click(getAllByText('Edit')[0]);
    fireEvent.change(getByLabelText('Outcome note'), { target: { value: 'Searches recipe titles; ingredients come next.' } });
    fireEvent.click(getByText('Save'));
    await waitFor(() => expect(m.updateNode).toHaveBeenCalledWith('map-1', 'n2', { ideaOutcomeNote: 'Searches recipe titles; ingredients come next.' }));

    fireEvent.click(getAllByText('Drop')[0]);
    await waitFor(() => expect(m.updateNode).toHaveBeenCalledWith('map-1', 'n3', { ideaOutcomeNote: null }));
    expect(await findAllByTestId('outcome-draft').catch(() => [])).toHaveLength(0);
  });

  it('"Draft outcome notes" runs the AI and reloads the list', async () => {
    as('admin');
    m.fetchOutcomeDrafts.mockResolvedValueOnce({ drafts: [] }).mockResolvedValueOnce({ drafts: [drafts[0]] });
    m.runOutcomeDrafts.mockResolvedValue({ drafted: [drafts[0]], sameAsAsked: 2, failed: 0, remaining: 0 });
    const utils = render(<MyPage />);
    const { findByText, findByTestId, getByText } = utils;
    await openRow(utils);
    await findByText('No drafts waiting.');
    fireEvent.click(getByText('Draft outcome notes'));
    expect((await findByTestId('outcome-draft-summary')).textContent).toBe('1 drafted, 2 built as asked.');
    expect(await findByText('Live news feed')).toBeTruthy();
    expect(m.runOutcomeDrafts).toHaveBeenCalledWith('map-1', undefined);
  });

  it('an idea-giver (view) does not see the review list', async () => {
    as('view');
    const { findByTestId, queryByText } = render(<MyPage />);
    await findByTestId('my-page-headline-text');
    expect(queryByText('Outcome notes to review')).toBeNull();
    expect(m.fetchOutcomeDrafts).not.toHaveBeenCalled();
  });
});
