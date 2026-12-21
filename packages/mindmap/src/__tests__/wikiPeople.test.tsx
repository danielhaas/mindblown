// @vitest-environment jsdom
/**
 * People in the wiki (Onboarding 6/6): "People" in the sidebar lists the
 * map's people with role, what they know about and their contributions
 * (counts that open their links), "Contributions hidden" for someone who
 * hid them, your own row to edit, and the fleet apart under "Agents".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { PeoplePage, Proposal } from '@mindblown/core';

const api = vi.hoisted(() => ({
  listRepoDocs: vi.fn(),
  readRepoDoc: vi.fn(),
  getDocsFill: vi.fn(),
  listWikiChangeRequests: vi.fn(),
  listMapProposals: vi.fn(),
  listDecisions: vi.fn(),
  fetchProposal: vi.fn(),
  listPeople: vi.fn(),
  setMyPeopleEntry: vi.fn(),
  getMyWeekly: vi.fn(),
  setMyWeekly: vi.fn(),
  previewMapWeekly: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...api }));
vi.mock('../mermaid.js', () => ({ renderMermaid: vi.fn(async () => '<svg></svg>') }));

import { DocsView } from '../DocsView.js';
import { useMindmapStore } from '../store.js';

const PAGE = 'docs/api.md';
const TEXT = '# API\n\nThe API answers with JSON only.\n';
const empty = { ideasCredited: [], proposalsAccepted: [], proposalsMerged: [], proposalsDeclined: [], proposalsShipped: [], wikiPages: [], asksAnswered: [], decisions: [] };

const PEOPLE: PeoplePage = {
  people: [
    {
      userId: 'u1', name: 'Daniel Haas', role: 'Owner', permission: 'admin', owner: true, ideaGiver: false, externalDocsSource: false, knowsAbout: 'everything billing', hidden: false, you: false,
      contributions: { ...empty, decisions: [{ title: 'Answer in CSV too', at: '2026-03-12T09:00:00Z', proposalId: 'p1', docPath: null, nodeId: null, url: null }] },
    },
    {
      userId: 'u2', name: 'Rita Reader', role: 'Reviewer', permission: 'view', owner: false, ideaGiver: false, externalDocsSource: false, knowsAbout: 'Stripe', hidden: false, you: true,
      contributions: {
        ...empty,
        wikiPages: [{ title: PAGE, at: '2026-03-14T00:00:00Z', proposalId: null, docPath: PAGE, nodeId: null, url: null }],
        asksAnswered: [{ title: 'Billing import', at: '2026-03-14T00:00:00Z', proposalId: null, docPath: null, nodeId: 'n1', url: 'https://f/o/r/issues/42' }],
      },
    },
    { userId: 'u3', name: 'Maren', role: 'Contributor', permission: 'edit', owner: false, ideaGiver: false, externalDocsSource: false, knowsAbout: null, hidden: true, you: false, contributions: null },
  ],
  agents: [{ fleetId: 'f1', name: 'claudia', hosts: ['claudia'], builtCount: 1, built: [{ nodeId: 'n9', title: 'People page', at: '2026-11-28T00:00:00Z', pr: { label: 'PR #7', url: 'https://f/o/r/pull/7' } }] }],
};

const proposal: Proposal = {
  nodeId: 'p1', mapId: 'm1', title: 'Answer in CSV too', description: '', kind: 'addition', anchor: null,
  proposer: { kind: 'user', userId: 'u3' }, proposerName: 'Maren', stage: 'declined', approval: null,
  declineReason: null, mergedInto: null, supporters: [], commentCount: 0, createdAt: '2026-03-01T00:00:00Z',
};

beforeEach(() => {
  Element.prototype.scrollTo ??= () => {};
  api.listRepoDocs.mockReset().mockResolvedValue({
    repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'https://f/o/r', fileWebUrlBase: 'https://f/o/r/blob/main/' },
    treeSha: 't',
    docs: [{ path: PAGE, sha: 's', size: 10 }],
    truncated: false,
  });
  api.readRepoDoc.mockReset().mockResolvedValue({ path: PAGE, sha: 's', size: 10, text: TEXT, utf8: true, webUrl: `https://f/o/r/blob/main/${PAGE}` });
  api.getDocsFill.mockReset().mockResolvedValue({ enabled: false, canFill: true, reason: null, message: null, openTicket: null, started: false, offer: false });
  api.listWikiChangeRequests.mockReset().mockResolvedValue([]);
  api.listMapProposals.mockReset().mockResolvedValue({ items: [proposal] });
  api.listDecisions.mockReset().mockResolvedValue({ items: [] });
  api.fetchProposal.mockReset().mockResolvedValue({ ...proposal, comments: [] });
  api.listPeople.mockReset().mockResolvedValue(PEOPLE);
  api.setMyPeopleEntry.mockReset().mockResolvedValue({ userId: 'u2', knowsAbout: 'Stripe, invoices', hideContributions: false });
  api.getMyWeekly.mockReset().mockResolvedValue({ maps: [{ mapId: 'm1', mapName: 'M', mapEnabled: true, weekday: 5, enabled: true, channel: 'mail' }] });
  api.setMyWeekly.mockReset().mockResolvedValue({ mapId: 'm1', enabled: false });
  api.previewMapWeekly.mockReset().mockResolvedValue({
    userId: 'u2', mapEnabled: true, weekday: 5, optedOut: false, channel: 'mail', wouldSend: true,
    subject: 'What changed on M this week', text: '**Shipped**', html: '<h2>Shipped</h2>',
  });
  useMindmapStore.setState({
    currentMapId: 'm1',
    currentMap: { id: 'm1', createdBy: 'u1', aiPolicy: 'any' } as never,
    user: { id: 'u2' } as never,
    members: [{ userId: 'u2', name: 'Rita Reader', email: 'r@x', permission: 'view' }],
    membersMapId: 'm1',
    membersError: null,
    loadMembers: vi.fn(async () => {}) as never,
    wikiPage: PAGE,
    wikiProposal: null,
  });
});
afterEach(() => cleanup());

async function openPeople() {
  render(<DocsView />);
  await screen.findByRole('heading', { name: 'API' });
  const nav = await screen.findByRole('navigation', { name: 'People' });
  fireEvent.click(within(nav).getByRole('button', { name: 'People' }));
  const pane = screen.getByRole('region', { name: 'People' });
  await within(pane).findAllByTestId('person-row');
  return pane;
}

describe('people in the wiki', () => {
  it('lists each person with role, knows about and contribution counts that open their links; no email', async () => {
    const pane = await openPeople();
    expect(api.listPeople).toHaveBeenCalledWith('m1');
    const rows = within(pane).getAllByTestId('person-row');
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining('Daniel HaasOwner'),
      expect.stringContaining('Rita ReaderReviewer(you)'),
      expect.stringContaining('MarenContributor'),
    ]);
    expect(within(rows[0]).getByTestId('knows-about').textContent).toBe('Knows about: everything billing');
    expect(pane.textContent).not.toMatch(/@/);

    // Dan's decision count opens the list; the link opens the proposal.
    fireEvent.click(within(rows[0]).getByTestId('contrib-decisions'));
    expect(within(rows[0]).getByTestId('contrib-decisions').textContent).toBe('1 decision');
    fireEvent.click(within(rows[0]).getByRole('button', { name: 'Answer in CSV too' }));
    expect(screen.queryByRole('region', { name: 'People' })).toBeNull();
    expect(api.fetchProposal).toHaveBeenCalledWith('m1', 'p1');
  });

  it('a wiki page and an answered ask link to where they live; hidden contributions say so', async () => {
    const pane = await openPeople();
    const rita = within(pane).getAllByTestId('person-row')[1];
    fireEvent.click(within(rita).getByTestId('contrib-asksAnswered'));
    expect(within(rita).getByRole('link', { name: 'Billing import ↗' }).getAttribute('href')).toBe('https://f/o/r/issues/42');
    fireEvent.click(within(rita).getByTestId('contrib-wikiPages'));
    expect(within(rita).getByRole('button', { name: PAGE })).toBeTruthy();
    const maren = within(pane).getAllByTestId('person-row')[2];
    expect(maren.textContent).toContain('Contributions hidden.');
  });

  it('your own row: say what you know about, hide your contributions', async () => {
    const pane = await openPeople();
    const rita = within(pane).getAllByTestId('person-row')[1];
    const input = within(rita).getByRole('textbox', { name: 'What you know about' }) as HTMLInputElement;
    expect(input.value).toBe('Stripe');
    fireEvent.change(input, { target: { value: 'Stripe, invoices' } });
    fireEvent.click(within(rita).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.setMyPeopleEntry).toHaveBeenCalledWith('m1', { knowsAbout: 'Stripe, invoices' }));
    // Confirmed, and it says who sees it.
    expect((await within(rita).findByRole('status')).textContent).toBe('Saved');
    expect(rita.textContent).toContain('Everyone on this map sees it here');
    fireEvent.click(within(rita).getByRole('checkbox', { name: /Hide my contributions from the People page/ }));
    await waitFor(() => expect(api.setMyPeopleEntry).toHaveBeenCalledWith('m1', { hideContributions: true }));
    await waitFor(() => expect(api.listPeople).toHaveBeenCalledTimes(3));
  });

  it('your own row: your weekly "what changed" — the day, your address, the switch and the mail as it looks', async () => {
    useMindmapStore.setState({ user: { id: 'u2', email: 'rita@example.test' } as never });
    const pane = await openPeople();
    const rita = within(pane).getAllByTestId('person-row')[1];
    const sw = await within(rita).findByTestId('my-weekly-switch');
    expect(sw.textContent).toContain('Fridays, by mail to rita@example.test');
    // Nobody else's row carries it.
    expect(within(pane).getAllByTestId('person-row')[0].querySelector('[data-testid="my-weekly-switch"]')).toBeNull();
    fireEvent.click(within(sw).getByTestId('my-weekly-m1'));
    await waitFor(() => expect(api.setMyWeekly).toHaveBeenCalledWith('m1', false));
    fireEvent.click(within(sw).getByRole('button', { name: 'Preview this week’s' }));
    const mail = await within(sw).findByTestId('weekly-preview-mail');
    expect(mail.textContent).toContain('What changed on M this week');
    expect(mail.querySelector('iframe')?.getAttribute('srcdoc')).toBe('<h2>Shipped</h2>');
    expect(mail.textContent).not.toContain('**');
  });

  it('accepted, merged and declined proposals count apart; hiding says "Hidden from the People page"', async () => {
    const link = (id: string) => ({ title: `Idea ${id}`, at: '2026-03-14T00:00:00Z', proposalId: id, docPath: null, nodeId: null, url: null });
    api.listPeople.mockResolvedValue({
      ...PEOPLE,
      people: [
        {
          ...PEOPLE.people[1],
          hidden: true,
          contributions: { ...empty, proposalsAccepted: [link('a1'), link('a2')], proposalsMerged: [link('m1')], proposalsDeclined: [link('d1')] },
        },
      ],
    });
    const pane = await openPeople();
    const ida = within(pane).getAllByTestId('person-row')[0];
    expect(within(ida).getByTestId('contrib-proposalsAccepted').textContent).toBe('2 proposals accepted');
    expect(within(ida).getByTestId('contrib-proposalsMerged').textContent).toBe('1 proposal merged');
    expect(within(ida).getByTestId('contrib-proposalsDeclined').textContent).toBe('1 proposal declined');
    expect(ida.textContent).toContain('Hidden from the People page.');
    expect(ida.textContent).not.toContain('Only you see');
  });

  it('ideas credited to a person count first and each opens its node; none = the empty state', async () => {
    const idea = (nodeId: string, title: string) => ({ title, at: '2026-03-10T00:00:00Z', proposalId: null, docPath: null, nodeId, url: null });
    const selectNode = vi.fn();
    useMindmapStore.setState({ selectNode: selectNode as never });
    api.listPeople.mockResolvedValue({
      people: [
        { ...PEOPLE.people[0], contributions: { ...empty, ideasCredited: [idea('n-a', 'Bulk export'), idea('n-b', 'Dark invoices'), idea('n-c', 'Reminders')] } },
        { ...PEOPLE.people[1], contributions: empty },
        PEOPLE.people[2],
      ],
      agents: [],
    } satisfies PeoplePage);
    const pane = await openPeople();
    const [dan, rita, maren] = within(pane).getAllByTestId('person-row');
    expect(within(dan).getByTestId('contrib-ideasCredited').textContent).toBe('3 ideas credited');
    fireEvent.click(within(dan).getByTestId('contrib-ideasCredited'));
    expect(within(dan).getAllByRole('listitem').map((li) => li.textContent?.split(' · ')[0])).toEqual(['Bulk export', 'Dark invoices', 'Reminders']);
    fireEvent.click(within(dan).getByRole('button', { name: 'Dark invoices' }));
    expect(selectNode).toHaveBeenCalledWith('n-b');
    expect(rita.textContent).toContain('No contributions yet.');
    expect(maren.textContent).toContain('Contributions hidden.');
  });

  it('the fleet shows apart under Agents with what it built', async () => {
    const pane = await openPeople();
    const agents = within(pane).getByRole('region', { name: 'Agents' });
    const row = within(agents).getByTestId('agent-row');
    expect(row.textContent).toContain('claudia');
    expect(row.textContent).toContain('People page');
    expect(within(row).getByRole('link', { name: 'PR #7 ↗' }).getAttribute('href')).toBe('https://f/o/r/pull/7');
    expect(within(pane).getAllByTestId('person-row').some((r) => r.textContent?.includes('claudia'))).toBe(false);
  });
});
