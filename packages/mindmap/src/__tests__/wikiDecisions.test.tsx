// @vitest-environment jsdom
/**
 * Decisions in the wiki (Onboarding 4/6): "Decisions" in the sidebar lists
 * what was decided, newest first, with who, when, why and the links, and
 * searches them; the page a proposal was anchored to lists "Decisions about
 * this page" at its bottom; "Suggest a change" shows the earlier decline
 * before filing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { DecisionEntry, Proposal } from '@mindblown/core';

const api = vi.hoisted(() => ({
  listRepoDocs: vi.fn(),
  readRepoDoc: vi.fn(),
  getDocsFill: vi.fn(),
  listWikiChangeRequests: vi.fn(),
  listMapProposals: vi.fn(),
  listDecisions: vi.fn(),
  fetchProposal: vi.fn(),
  draftProposal: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...api }));
vi.mock('../mermaid.js', () => ({ renderMermaid: vi.fn(async () => '<svg></svg>') }));

import { DocsView } from '../DocsView.js';
import { useMindmapStore } from '../store.js';

const PAGE = 'docs/api.md';
const PARA = 'The API answers with JSON only.';
const TEXT = `# API\n\n${PARA}\n\nEvery route needs a token.\n`;

const DECLINE: DecisionEntry = {
  id: 'proposal:p1', source: 'proposal', outcome: 'declined', title: 'Answer in CSV too', decision: 'Declined', reason: 'JSON keeps the clients simple',
  by: 'Dan', at: '2026-03-12T09:00:00.000Z', nodeId: 'p1', ticket: null, askId: null, docPath: PAGE, quote: PARA, link: null,
};
const ASKED: DecisionEntry = {
  id: 'ask:n1:0', source: 'ask', outcome: 'decided', title: 'Billing import', decision: 'skip the old invoices', reason: null,
  by: 'Rita', at: '2026-03-14T00:00:00.000Z', nodeId: 'n1', ticket: { ref: '#42', url: 'https://f/o/r/issues/42' }, askId: null, docPath: null, quote: null, link: null,
};
const REVERT: DecisionEntry = {
  id: 'revert:c1', source: 'revert', outcome: 'reverted', title: '“REST API” in docs/guide.md', decision: 'Taken back out of the docs', reason: 'The API page says it already',
  by: 'Dan', at: '2026-03-01T00:00:00.000Z', nodeId: null, ticket: null, askId: null, docPath: 'docs/guide.md', quote: null, link: { label: 'Revert PR #9', url: 'https://f/o/r/pull/9' },
};

const proposal: Proposal = {
  nodeId: 'p1', mapId: 'm1', title: 'Answer in CSV too', description: '', kind: 'change', anchor: { docPath: PAGE, quote: PARA },
  proposer: { kind: 'user', userId: 'u3' }, proposerName: 'Maren', stage: 'declined',
  approval: { state: 'rejected', merge: 'pr-only', by: 'u1', at: '2026-03-12T09:00:00.000Z' },
  declineReason: 'JSON keeps the clients simple', mergedInto: null, supporters: [], commentCount: 0, createdAt: '2026-03-01T00:00:00Z',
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
  api.listDecisions.mockReset().mockResolvedValue({ items: [ASKED, DECLINE, REVERT] });
  api.fetchProposal.mockReset().mockResolvedValue({ ...proposal, comments: [] });
  api.draftProposal.mockReset();
  useMindmapStore.setState({
    currentMapId: 'm1',
    currentMap: { id: 'm1', createdBy: 'u1', aiPolicy: 'any' } as never,
    user: { id: 'u2' } as never,
    members: [{ userId: 'u2', name: 'Maren', email: 'm@x', permission: 'view' }],
    membersMapId: 'm1',
    membersError: null,
    loadMembers: vi.fn(async () => {}) as never,
    wikiPage: PAGE,
    wikiProposal: null,
  });
});
afterEach(() => cleanup());

describe('decisions in the wiki', () => {
  it('"Decisions" in the sidebar: each entry says what, who, when, why and links to where it came from; search narrows them', async () => {
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'API' });
    const nav = await screen.findByRole('navigation', { name: 'Decisions' });
    fireEvent.click(within(nav).getByRole('button', { name: 'Decisions' }));
    const pane = screen.getByRole('region', { name: 'Decisions' });
    const rows = within(pane).getAllByTestId('decision-row');
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining('Billing import'),
      expect.stringContaining('Answer in CSV too'),
      expect.stringContaining('“REST API” in docs/guide.md'),
    ]);
    expect(rows[0].textContent).toContain('skip the old invoices · by Rita');
    expect(within(rows[0]).getByRole('link', { name: 'Ticket #42 ↗' }).getAttribute('href')).toBe('https://f/o/r/issues/42');
    expect(rows[1].textContent).toContain('Declined');
    expect(within(rows[1]).getByTestId('decision-reason').textContent).toBe('Why: JSON keeps the clients simple');
    expect(within(rows[1]).getByRole('button', { name: PAGE })).toBeTruthy();
    expect(within(rows[2]).getByRole('link', { name: 'Revert PR #9 ↗' }).getAttribute('href')).toBe('https://f/o/r/pull/9');

    fireEvent.change(within(pane).getByRole('searchbox', { name: 'Search the decisions' }), { target: { value: 'clients simple' } });
    expect(within(pane).getAllByTestId('decision-row')).toHaveLength(1);
    fireEvent.change(within(pane).getByRole('searchbox', { name: 'Search the decisions' }), { target: { value: 'nothing like this' } });
    expect(within(pane).getByText('Nothing matches.')).toBeTruthy();

    // "The proposal" opens it in the proposals pane.
    fireEvent.change(within(pane).getByRole('searchbox', { name: 'Search the decisions' }), { target: { value: '' } });
    fireEvent.click(within(within(pane).getAllByTestId('decision-row')[1]).getByRole('button', { name: 'The proposal' }));
    expect(screen.queryByRole('region', { name: 'Decisions' })).toBeNull();
    expect(api.fetchProposal).toHaveBeenCalledWith('m1', 'p1');
  });

  it('"Open decisions" on the page (PM round, 03.12.2026): tickets titled "Decide …" or tagged decision, with owner, due date and options', async () => {
    const leaf = (id: string, text: string, over: Record<string, unknown> = {}) => ({
      id, text, parentId: 'root', childrenIds: [], tags: [], description: null, dueDate: null, assigneeIds: [], status: null, ...over,
    });
    useMindmapStore.setState({
      nodes: {
        root: { ...leaf('root', 'Navy'), parentId: null, childrenIds: ['d1', 'd2', 't1'] },
        d1: leaf('d1', 'Decide the brand name', { assigneeIds: ['u2'], dueDate: '2026-12-12', description: 'Options:\n- Navy\n- Harbour' }),
        d2: leaf('d2', 'Legal entity', { tags: ['decision'] }),
        t1: leaf('t1', 'Build the login page'),
      } as never,
    });
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'API' });
    const nav = await screen.findByRole('navigation', { name: 'Decisions' });
    fireEvent.click(within(nav).getByRole('button', { name: 'Decisions' }));
    const open = within(screen.getByRole('region', { name: 'Decisions' })).getByRole('region', { name: 'Open decisions' });
    const rows = within(open).getAllByTestId('open-decision-row');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('Decide the brand name');
    expect(rows[0].textContent).toContain('Owner: Maren');
    expect(rows[0].textContent).toMatch(/due (12 Dec|Dec 12)/);
    expect(rows[0].textContent).toContain('Options: Navy · Harbour');
    expect(rows[1].textContent).toContain('Legal entity');
    expect(rows[1].textContent).toContain('No owner yet · no due date');
    // The decided ones still follow.
    expect(screen.getAllByTestId('decision-row')).toHaveLength(3);
    // Search narrows the open ones too.
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search the decisions' }), { target: { value: 'harbour' } });
    expect(within(open).getAllByTestId('open-decision-row')).toHaveLength(1);
  });

  it('the anchored page lists its decision at the bottom', async () => {
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'API' });
    const footer = await screen.findByRole('region', { name: 'Decisions about this page' });
    const rows = within(footer).getAllByTestId('decision-row');
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain('Answer in CSV too');
    expect(rows[0].textContent).toContain('Why: JSON keeps the clients simple');
    expect(rows[0].textContent).toContain(PARA);
  });

  it('no decisions about a page: no footer', async () => {
    api.listDecisions.mockResolvedValue({ items: [ASKED] });
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'API' });
    await screen.findByRole('navigation', { name: 'Decisions' });
    expect(screen.queryByRole('region', { name: 'Decisions about this page' })).toBeNull();
  });

  it('"Suggest a change" shows the earlier decline before filing', async () => {
    api.draftProposal.mockResolvedValue({ ai: true, note: null, title: 'CSV please', description: 'x', questions: [], tickets: [], pages: [], decisions: [DECLINE] });
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'API' });
    fireEvent.click(screen.getAllByRole('button', { name: 'Suggest a change' })[0]);
    const dialog = screen.getByRole('dialog', { name: 'Suggest a change' });
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'csv too' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));
    const before = await within(dialog).findByRole('region', { name: 'Decided before' });
    expect(within(before).getByTestId('earlier-decision').textContent).toContain('Declined on 12.03.2026 because JSON keeps the clients simple');
    expect(within(before).getByRole('link', { name: 'Answer in CSV too' }).getAttribute('href')).toContain('node=p1');
  });
});
