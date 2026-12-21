// @vitest-environment jsdom
/**
 * My page 3/7 — "Credit ideas" on the People page: only an admin viewer
 * sees it; the AI pass's proposals come all ticked with their reason; the
 * owner unticks what is wrong and confirms the rest in one go.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { IdeaCreditProposals, PeoplePage, PersonEntry } from '@mindblown/core';

const api = vi.hoisted(() => ({
  listPeople: vi.fn(),
  proposeIdeaCredits: vi.fn(),
  creditIdeas: vi.fn(),
  getMyWeekly: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...api }));

import { PeoplePane } from '../WikiPeople.js';

const empty = { ideasCredited: [], proposalsAccepted: [], proposalsMerged: [], proposalsDeclined: [], proposalsShipped: [], wikiPages: [], asksAnswered: [], decisions: [] };
const person = (p: Partial<PersonEntry>): PersonEntry => ({
  userId: 'u', name: 'X', role: null, permission: 'view', owner: false, ideaGiver: false, externalDocsSource: false,
  knowsAbout: null, hidden: false, you: false, contributions: empty, ...p,
});
const page = (viewer: 'admin' | 'edit'): PeoplePage => ({
  people: [
    person({ userId: 'u-dan', name: 'Dan', permission: viewer, owner: viewer === 'admin', you: true }),
    person({ userId: 'u-rita', name: 'Rita', ideaGiver: true, externalDocsSource: true }),
  ],
  agents: [],
});
const proposals: IdeaCreditProposals = {
  userId: 'u-rita',
  name: 'Rita',
  scanned: 20,
  truncated: false,
  proposals: [
    { nodeId: 'n1', text: 'Online pre-orders', reason: 'from the attached spec "Shop spec v2", section 3', currentReporter: 'Dan' },
    { nodeId: 'n2', text: 'Gluten-free line', reason: 'her comment on the menu', currentReporter: null },
    { nodeId: 'n3', text: 'Loyalty card', reason: 'a guess', currentReporter: 'Dan' },
  ],
};
const links = { onOpenProposal: vi.fn(), onOpenDoc: vi.fn() };

beforeEach(() => {
  api.listPeople.mockReset();
  api.proposeIdeaCredits.mockReset().mockResolvedValue(proposals);
  api.creditIdeas.mockReset().mockImplementation(async (_m: string, userId: string, nodeIds: string[]) => ({ userId, name: 'Rita', credited: nodeIds, notFound: [] }));
  api.getMyWeekly.mockReset().mockResolvedValue({ maps: [] });
});
afterEach(() => cleanup());

describe('Credit ideas (My page 3/7)', () => {
  it('an admin runs the pass, unticks one, credits the rest in one go', async () => {
    api.listPeople.mockResolvedValue(page('admin'));
    render(<PeoplePane mapId="m1" onBack={() => {}} links={links} />);
    const rows = await screen.findAllByTestId('person-row');
    expect(rows[1].textContent).toContain('source of the external documents');
    fireEvent.click(within(rows[1]).getByRole('button', { name: 'Credit ideas' }));
    const panel = await screen.findByTestId('credit-ideas');
    await within(panel).findByText('from the attached spec "Shop spec v2", section 3');
    expect(api.proposeIdeaCredits).toHaveBeenCalledWith('m1', 'u-rita');
    expect(panel.textContent).toContain('The AI proposes 3 of 20 nodes');
    expect(panel.textContent).toContain('now: nobody');

    fireEvent.click(within(panel).getByRole('checkbox', { name: 'Credit: Loyalty card' }));
    fireEvent.click(within(panel).getByRole('button', { name: 'Credit 2 to Rita' }));
    await waitFor(() => expect(api.creditIdeas).toHaveBeenCalledWith('m1', 'u-rita', ['n1', 'n2']));
    expect((await within(panel).findByRole('status')).textContent).toBe('Credited 2 ideas to Rita.');
  });

  it('an editor sees no Credit ideas', async () => {
    api.listPeople.mockResolvedValue(page('edit'));
    render(<PeoplePane mapId="m1" onBack={() => {}} links={links} />);
    await screen.findAllByTestId('person-row');
    expect(screen.queryByRole('button', { name: 'Credit ideas' })).toBeNull();
  });
});
