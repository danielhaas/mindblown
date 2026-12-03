// @vitest-environment jsdom
/**
 * Proposals in the wiki (Contributions 3/5): a paragraph with open change
 * proposals shows "N proposals" in its badge row (closed ones and other
 * paragraphs don't count) and opens them; "Proposals" in the sidebar lists
 * them open first, sortable; a proposal takes a +1 and a comment from a
 * reader; someone with edit merges it into another; a merged one says
 * "Merged into #N".
 *
 * Contributor follow-through: an accepted proposal shows the ticket it is;
 * "Open it" on one merged into a plan ticket goes to that ticket; a
 * waiting one names who decides; the merge note; "new since your last
 * visit"; the open proposal is the URL's `?proposal=`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Proposal, ProposalDetail } from '@mindblown/core';

const api = vi.hoisted(() => ({
  listRepoDocs: vi.fn(),
  readRepoDoc: vi.fn(),
  getDocsFill: vi.fn(),
  listWikiChangeRequests: vi.fn(),
  listMapProposals: vi.fn(),
  fetchProposal: vi.fn(),
  supportProposal: vi.fn(),
  commentOnProposal: vi.fn(),
  fetchProposalMergeTargets: vi.fn(),
  decideProposal: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...api }));
vi.mock('../mermaid.js', () => ({ renderMermaid: vi.fn(async () => '<svg></svg>') }));

import { DocsView } from '../DocsView.js';
import { useMindmapStore } from '../store.js';

const PAGE = 'docs/api.md';
const PARA = 'The API answers with JSON only.';
const OTHER = 'Every route needs a token.';
const TEXT = `# API\n\n${PARA}\n\n${OTHER}\n`;

const proposal = (over: Partial<Proposal>): Proposal => ({
  nodeId: 'p1',
  mapId: 'm1',
  title: 'Answer in CSV too',
  description: 'Readers load results into sheets.',
  kind: 'change',
  anchor: { docPath: PAGE, quote: PARA },
  proposer: { kind: 'user', userId: 'u3' },
  proposerName: 'Maren',
  stage: 'proposed',
  approval: { state: 'proposed', merge: 'pr-only', by: null, at: '2026-12-01T00:00:00Z' },
  declineReason: null,
  mergedInto: null,
  supporters: [],
  commentCount: 0,
  createdAt: '2026-12-01T00:00:00Z',
  ...over,
});

const ITEMS: Proposal[] = [
  proposal({ nodeId: 'p1', title: 'Answer in CSV too', createdAt: '2026-12-01T00:00:00Z', supporters: [{ userId: 'a', userName: 'A', at: 'x' }, { userId: 'b', userName: 'B', at: 'x' }] }),
  proposal({ nodeId: 'p2', title: 'XML as well', createdAt: '2026-12-02T00:00:00Z', commentCount: 3 }),
  proposal({ nodeId: 'p3', title: 'Old declined idea', stage: 'declined', declineReason: 'Out of scope', createdAt: '2026-12-03T00:00:00Z' }),
  proposal({ nodeId: 'p4', title: 'Tokens optional', anchor: { docPath: PAGE, quote: OTHER } }),
  proposal({ nodeId: 'p5', title: 'Dark mode', kind: 'addition', anchor: null, createdAt: '2026-11-01T00:00:00Z' }),
];

const detail = (p: Proposal, over: Partial<ProposalDetail> = {}): ProposalDetail => ({ ...p, comments: [], ...over });

function setUser(permission: 'view' | 'edit') {
  useMindmapStore.setState({
    currentMapId: 'm1',
    currentMap: { id: 'm1', createdBy: 'u1', aiPolicy: 'any' } as never,
    user: { id: 'u2' } as never,
    members: [{ userId: 'u2', name: 'Rita', email: 'r@x', permission }],
    membersMapId: 'm1',
    membersError: null,
    loadMembers: vi.fn(async () => {}) as never,
    wikiPage: PAGE,
    wikiProposal: null,
    activeView: 'wiki',
    selectedNodeId: null,
  });
}

beforeEach(() => {
  Element.prototype.scrollTo ??= () => {};
  localStorage.clear();
  api.listRepoDocs.mockReset().mockResolvedValue({
    repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'https://f/o/r', fileWebUrlBase: 'https://f/o/r/blob/main/' },
    treeSha: 't',
    docs: [{ path: PAGE, sha: 's', size: 10 }],
    truncated: false,
  });
  api.readRepoDoc.mockReset().mockResolvedValue({ path: PAGE, sha: 's', size: 10, text: TEXT, utf8: true, webUrl: `https://f/o/r/blob/main/${PAGE}` });
  api.getDocsFill.mockReset().mockResolvedValue({ enabled: false, canFill: true, reason: null, message: null, openTicket: null, started: false, offer: false });
  api.listWikiChangeRequests.mockReset().mockResolvedValue([]);
  api.listMapProposals.mockReset().mockResolvedValue({ items: ITEMS });
  api.fetchProposal.mockReset().mockImplementation(async (_m: string, id: string) => detail(ITEMS.find((p) => p.nodeId === id)!));
  api.supportProposal.mockReset();
  api.commentOnProposal.mockReset();
  api.fetchProposalMergeTargets.mockReset();
  api.decideProposal.mockReset();
  setUser('view');
});
afterEach(() => cleanup());

const rowOf = (text: string) => screen.getByText(text).closest('p')!.nextElementSibling as HTMLElement;

describe('proposals in the wiki', () => {
  it('a paragraph shows how many open change proposals it has, and opening the marker lists them', async () => {
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'API' });
    // p1 and p2 are open on the paragraph; the declined p3 does not count.
    const marker = await within(rowOf(PARA)).findByRole('button', { name: '2 proposals' });
    expect(marker.closest('.mb-wrong-row')?.textContent).toContain('This is wrong');
    expect(within(rowOf(OTHER)).getByRole('button', { name: '1 proposal' })).toBeTruthy();

    fireEvent.click(marker);
    const list = screen.getByRole('region', { name: 'Proposals' });
    expect(within(list).getByText('Proposals on this paragraph')).toBeTruthy();
    const rows = within(list).getAllByTestId('wiki-proposal-row').map((r) => r.textContent);
    // Open first, newest first — the declined one last, still listed.
    expect(rows[0]).toContain('XML as well');
    expect(rows[1]).toContain('Answer in CSV too');
    expect(rows[2]).toContain('Old declined idea');
    expect(rows).toHaveLength(3);
  });

  it('"Proposals" in the sidebar: open first, by newest or most supported; each row says proposer, +1s, comments and status', async () => {
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'API' });
    const nav = await screen.findByRole('navigation', { name: 'Proposals' });
    fireEvent.click(await within(nav).findByRole('button', { name: /Proposals/ }));
    const list = screen.getByRole('region', { name: 'Proposals' });
    const titles = () => within(list).getAllByTestId('wiki-proposal-row').map((r) => r.textContent ?? '');
    expect(titles().map((t) => t.split('Maren')[0])).toEqual(['ChangeXML as well', 'ChangeAnswer in CSV too', 'ChangeTokens optional', 'IdeaDark mode', 'ChangeOld declined idea']);
    expect(titles()[0]).toContain('Maren · +0 · 3 comments · Waiting for a decision');
    expect(titles()[4]).toContain('Declined');
    fireEvent.click(within(list).getByRole('button', { name: 'Most supported' }));
    expect(titles()[0]).toContain('Answer in CSV too');
    expect(titles()[0]).toContain('+2');
  });

  it('one count everywhere: "waiting for a decision" — an accepted one is not waiting, in the list and in the sidebar', async () => {
    api.listMapProposals.mockResolvedValue({ items: [...ITEMS, proposal({ nodeId: 'p6', title: 'Accepted already', stage: 'accepted' })] });
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'API' });
    const nav = await screen.findByRole('navigation', { name: 'Proposals' });
    // p1, p2, p4, p5 wait; the declined p3 and the accepted p6 do not.
    expect(await within(nav).findByLabelText('4 waiting for a decision')).toBeTruthy();
    fireEvent.click(within(nav).getByRole('button', { name: /Proposals/ }));
    expect(screen.getByTestId('proposals-count').textContent).toBe('4 waiting for a decision · 6 proposals');
  });

  it('a reader +1s and comments; the proposal shows its paragraph with a link to the page', async () => {
    const p = ITEMS[0];
    api.supportProposal.mockResolvedValue(p);
    api.commentOnProposal.mockResolvedValue({ id: 'c1' });
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'API' });
    fireEvent.click(await within(rowOf(PARA)).findByRole('button', { name: '2 proposals' }));
    fireEvent.click(screen.getByText('Answer in CSV too'));
    const view = await screen.findByRole('article', { name: 'Answer in CSV too' });
    expect(within(view).getByText(PARA)).toBeTruthy();
    expect(within(view).getByRole('button', { name: PAGE })).toBeTruthy();
    expect(within(view).getByTestId('proposal-supporters').textContent).toBe('2 supporters: A, B');
    // No merge for a reader.
    expect(within(view).queryByRole('button', { name: 'Merge into…' })).toBeNull();

    fireEvent.click(within(view).getByRole('button', { name: '+1' }));
    await waitFor(() => expect(api.supportProposal).toHaveBeenCalledWith('m1', 'p1', true));
    fireEvent.change(within(view).getByLabelText('Comment'), { target: { value: '  We need this for sheets  ' } });
    fireEvent.click(within(view).getByRole('button', { name: 'Comment' }));
    await waitFor(() => expect(api.commentOnProposal).toHaveBeenCalledWith('m1', 'p1', 'We need this for sheets'));
  });

  it('no +1 button on your own proposal; a decided one says so and a declined one takes no comment', async () => {
    const own = proposal({ nodeId: 'p1', title: 'Answer in CSV too', proposer: { kind: 'user', userId: 'u2' } });
    const declined = proposal({ nodeId: 'p1', title: 'Answer in CSV too', stage: 'declined', declineReason: 'No', approval: { state: 'rejected', merge: 'pr-only', by: 'u1', at: 'x' } });
    for (const [p, comments] of [[own, true], [declined, false]] as const) {
      api.fetchProposal.mockResolvedValue(detail(p));
      // Opening a proposal puts it into the link (store); start each round on the page.
      useMindmapStore.setState({ wikiProposal: null });
      render(<DocsView />);
      await screen.findByRole('heading', { name: 'API' });
      fireEvent.click(await within(rowOf(PARA)).findByRole('button', { name: '2 proposals' }));
      fireEvent.click(screen.getByText('Answer in CSV too'));
      const view = await screen.findByRole('article', { name: 'Answer in CSV too' });
      expect(within(view).queryByRole('button', { name: '+1' })).toBeNull();
      expect(!!within(view).queryByLabelText('Comment')).toBe(comments);
      if (!comments) expect(within(view).getByTestId('proposal-decided').textContent).toContain('no new +1s or comments');
      cleanup();
    }
  });

  it('someone with edit merges a duplicate into another proposal; a merged one says "Merged into #N" and stays readable', async () => {
    setUser('edit');
    api.fetchProposalMergeTargets.mockResolvedValue({ items: [{ nodeId: 'p1', title: 'Answer in CSV too', isProposal: true, status: null }] });
    api.decideProposal.mockResolvedValue(ITEMS[1]);
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'API' });
    fireEvent.click(await within(rowOf(PARA)).findByRole('button', { name: '2 proposals' }));
    fireEvent.click(screen.getByText('XML as well'));
    const view = await screen.findByRole('article', { name: 'XML as well' });
    fireEvent.click(within(view).getByRole('button', { name: 'Merge into…' }));
    fireEvent.click(await within(view).findByRole('radio'));
    const merged = detail({ ...ITEMS[1], stage: 'merged', mergedInto: { nodeId: 'p1', title: 'Answer in CSV too', ref: '#42', isProposal: true } }, { comments: [{ id: 'c', nodeId: 'p2', userId: 'u3', userName: 'Maren', text: 'Still here', kind: 'comment', deliveredAt: null, createdAt: '2026-12-02T00:00:00Z', updatedAt: '2026-12-02T00:00:00Z' }] });
    api.fetchProposal.mockImplementation(async (_m: string, id: string) => (id === 'p2' ? merged : detail(ITEMS.find((x) => x.nodeId === id)!)));
    fireEvent.click(within(view).getByRole('button', { name: 'Merge into Answer in CSV too' }));
    await waitFor(() => expect(api.decideProposal).toHaveBeenCalledWith('m1', 'p2', { decision: 'merge', mergedInto: 'p1' }));
    const status = await within(view).findByRole('status', { name: 'Status' });
    await waitFor(() => expect(status.textContent).toContain('Merged into #42'));
    expect(status.textContent).toContain('your +1s moved to #42');
    expect(status.textContent).not.toContain('went along');
    expect(within(view).getByText('Still here')).toBeTruthy();
    fireEvent.click(within(status).getByRole('button', { name: 'Open it' }));
    await screen.findByRole('article', { name: 'Answer in CSV too' });
  });

  it('"Your input" (Contributions 5/5): the reader\'s proposals and +1s, each with what became of it; shipped links what changed', async () => {
    const mine = (over: Partial<Proposal>) => proposal({ proposer: { kind: 'user', userId: 'u2' }, proposerName: 'Rita', ...over });
    const supported = proposal({ nodeId: 'o1', title: 'Faster sync', stage: 'accepted', supporters: [{ userId: 'u2', userName: 'Rita', at: 'x' }] });
    api.fetchProposal.mockResolvedValue(detail(supported));
    api.listMapProposals.mockResolvedValue({
      items: [
        ...ITEMS,
        mine({ nodeId: 'm1', title: 'Rename nodes', stage: 'done', createdAt: '2026-12-05T00:00:00Z', shipped: { at: 'x', changes: [{ label: 'Wiki: docs/api.md', url: 'https://f/o/r/pull/9' }] } }),
        mine({ nodeId: 'm2', title: 'Kill the API', stage: 'declined', declineReason: 'Customers rely on it', createdAt: '2026-12-04T00:00:00Z' }),
        mine({ nodeId: 'm3', title: 'PDF', kind: 'addition', anchor: null, stage: 'in_progress', mergedInto: { nodeId: 't', title: 'Export', ref: '#42' }, createdAt: '2026-12-03T00:00:00Z' }),
        supported,
      ],
    });
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'API' });
    const nav = await screen.findByRole('navigation', { name: 'Your input' });
    const status = (group: string) => within(within(nav).getByRole('group', { name: group })).getAllByTestId('your-input-row').map((r) => r.textContent);
    expect(status('Your proposals')).toEqual([
      'Rename nodesshipped — what changed: Wiki: docs/api.md',
      'Kill the APIdeclined: Customers rely on it',
      'PDFmerged into #42 · in progress',
    ]);
    expect(status("You +1'd")).toEqual(['Faster syncaccepted']);
    expect(within(nav).getByRole('link', { name: 'Wiki: docs/api.md' }).getAttribute('href')).toBe('https://f/o/r/pull/9');
    // A row opens the proposal.
    fireEvent.click(within(nav).getByRole('button', { name: 'Faster sync' }));
    await waitFor(() => expect(api.fetchProposal).toHaveBeenCalledWith('m1', 'o1'));
  });

  it('"Your input" is not there for a reader with no proposals and no +1s', async () => {
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'API' });
    await screen.findByRole('navigation', { name: 'Proposals' });
    expect(screen.queryByRole('navigation', { name: 'Your input' })).toBeNull();
  });

  it('a link with ?proposal= (the message, the credit line, a chat) opens that proposal; opening one writes it back', async () => {
    // useUrlState puts `?proposal=` into the store (urlState.test.ts covers the parsing).
    useMindmapStore.setState({ wikiProposal: 'p2' });
    render(<DocsView />);
    await waitFor(() => expect(api.fetchProposal).toHaveBeenCalledWith('m1', 'p2'));
    expect(await screen.findByRole('heading', { name: 'XML as well' })).toBeTruthy();
    // Back to the list: no proposal in the link; another one opened: its id is.
    fireEvent.click(screen.getByRole('button', { name: /All proposals/ }));
    await waitFor(() => expect(useMindmapStore.getState().wikiProposal).toBeNull());
    fireEvent.click(within(screen.getByRole('region', { name: 'Proposals' })).getByText('Dark mode'));
    await waitFor(() => expect(useMindmapStore.getState().wikiProposal).toBe('p5'));
    // Back in the browser (the store changes from outside): the pane follows.
    useMindmapStore.setState({ wikiProposal: 'p1' });
    expect(await screen.findByRole('article', { name: 'Answer in CSV too' })).toBeTruthy();
  });

  it('an accepted proposal shows the ticket it is: where it sits, status, version, sprint, who is on it — and opens it on the map', async () => {
    const accepted = proposal({ nodeId: 'p6', title: 'Sheets export', stage: 'accepted', approval: { state: 'approved', merge: 'pr-only', by: 'u1', at: '2026-12-02T00:00:00Z' } });
    api.fetchProposal.mockResolvedValue(
      detail(accepted, { ticket: { nodeId: 'p6', title: 'Sheets export', path: ['Inbox'], status: 'In Progress', version: 'V2', sprint: 'Sprint 4', assignees: ['Maren'] } }),
    );
    useMindmapStore.setState({ wikiProposal: 'p6' });
    render(<DocsView />);
    const view = await screen.findByRole('article', { name: 'Sheets export' });
    const card = await within(view).findByTestId('proposal-ticket');
    expect(card.textContent).toContain('On the plan: Inbox › Sheets export');
    expect(card.textContent).toContain('Status: In Progress · Version: V2 · Sprint: Sprint 4 · On it: Maren');
    fireEvent.click(within(card).getByRole('button', { name: 'Open the ticket on the map' }));
    expect(useMindmapStore.getState().selectedNodeId).toBe('p6');
    expect(useMindmapStore.getState().activeView).toBe('mindmap');
  });

  it('"Open it" on a proposal merged into a plan ticket goes to the ticket, not the proposal viewer', async () => {
    // The merge target ac260ff5 is a node of the plan, not a proposal.
    const merged = detail(
      proposal({ nodeId: 'p7', title: 'CSV and PDF', stage: 'merged', approval: { state: 'rejected', merge: 'pr-only', by: 'u1', at: '2026-12-02T00:00:00Z' }, mergedInto: { nodeId: 'ac260ff5', title: 'Export', ref: null, isProposal: false }, mergeNote: 'PDF is its own ticket now: “PDF export”.' }),
      { ticket: { nodeId: 'ac260ff5', title: 'Export', path: ['Reports'], status: 'Todo', version: null, sprint: null, assignees: [] } },
    );
    api.fetchProposal.mockResolvedValue(merged);
    useMindmapStore.setState({ wikiProposal: 'p7' });
    render(<DocsView />);
    const view = await screen.findByRole('article', { name: 'CSV and PDF' });
    const status = await within(view).findByRole('status', { name: 'Status' });
    expect(status.textContent).toContain('Merged into “Export”');
    expect(status.textContent).toContain('your +1s moved to “Export”');
    expect(within(status).getByTestId('proposal-merge-note').textContent).toBe('What about the rest: PDF is its own ticket now: “PDF export”.');
    expect(within(status).getByTestId('proposal-ticket').textContent).toContain('Nobody on it yet');
    api.fetchProposal.mockClear();
    fireEvent.click(within(status).getByRole('button', { name: 'Open it' }));
    expect(useMindmapStore.getState().selectedNodeId).toBe('ac260ff5');
    expect(useMindmapStore.getState().activeView).toBe('mindmap');
    expect(api.fetchProposal).not.toHaveBeenCalledWith('m1', 'ac260ff5');
  });

  it('a waiting proposal names who decides', async () => {
    api.fetchProposal.mockResolvedValue(detail(ITEMS[1], { deciders: ['Daniel Haas', 'Viktor Vogel'] }));
    useMindmapStore.setState({ wikiProposal: 'p2' });
    render(<DocsView />);
    const view = await screen.findByRole('article', { name: 'XML as well' });
    expect((await within(view).findByTestId('proposal-deciders')).textContent).toBe(
      'Who decides: Daniel Haas, Viktor Vogel — the owner and everyone with edit access. Maren hears when they do.',
    );
  });

  it('the merge dialog takes an optional note for the part that does not fit', async () => {
    setUser('edit');
    api.fetchProposalMergeTargets.mockResolvedValue({ items: [{ nodeId: 't1', title: 'Export', isProposal: false, status: null }] });
    api.decideProposal.mockResolvedValue(ITEMS[1]);
    useMindmapStore.setState({ wikiProposal: 'p2' });
    render(<DocsView />);
    const view = await screen.findByRole('article', { name: 'XML as well' });
    fireEvent.click(within(view).getByRole('button', { name: 'Merge into…' }));
    fireEvent.click(await within(view).findByRole('radio'));
    fireEvent.change(within(view).getByLabelText('Merge note (optional)'), { target: { value: '  XML stays out: nobody asked twice.  ' } });
    fireEvent.click(within(view).getByRole('button', { name: 'Merge into Export' }));
    await waitFor(() => expect(api.decideProposal).toHaveBeenCalledWith('m1', 'p2', { decision: 'merge', mergedInto: 't1', note: 'XML stays out: nobody asked twice.' }));
  });

  it('"New since your last visit": the returning contributor is told once which of their ideas were decided', async () => {
    const mine = (over: Partial<Proposal>) => proposal({ proposer: { kind: 'user', userId: 'u2' }, proposerName: 'Rita', ...over });
    const decided = (at: string) => ({ state: 'approved' as const, merge: 'pr-only' as const, by: 'u1', at });
    api.listMapProposals.mockResolvedValue({
      items: [
        mine({ nodeId: 'r1', title: 'Sheets export', stage: 'accepted', approval: decided('2026-12-02T10:00:00Z') }),
        mine({ nodeId: 'r2', title: 'Kill XML', stage: 'declined', declineReason: 'No', approval: { ...decided('2026-12-02T11:00:00Z'), state: 'rejected' } }),
        mine({ nodeId: 'r3', title: 'Old one', stage: 'accepted', approval: decided('2026-11-01T00:00:00Z') }),
        mine({ nodeId: 'r4', title: 'Still waiting' }),
      ],
    });
    localStorage.setItem('mb-wiki-visit:m1:u2', '2026-12-01T00:00:00Z');
    render(<DocsView />);
    const nav = await screen.findByRole('navigation', { name: 'Your input' });
    expect((await within(nav).findByTestId('your-input-since')).textContent).toBe('New since your last visit: 2 of your ideas were decided.');
    const fresh = within(nav).getAllByTestId('your-input-new').map((b) => b.closest('li')!.textContent);
    expect(fresh).toEqual([expect.stringContaining('Sheets export'), expect.stringContaining('Kill XML')]);
    // The visit is recorded: the next visit is the normal page.
    cleanup();
    render(<DocsView />);
    const again = await screen.findByRole('navigation', { name: 'Your input' });
    expect(within(again).queryByTestId('your-input-since')).toBeNull();
    expect(within(again).queryByTestId('your-input-new')).toBeNull();
  });

  it('the first visit marks nothing new', async () => {
    api.listMapProposals.mockResolvedValue({
      items: [proposal({ nodeId: 'r1', proposer: { kind: 'user', userId: 'u2' }, title: 'Sheets export', stage: 'accepted', approval: { state: 'approved', merge: 'pr-only', by: 'u1', at: '2026-12-02T10:00:00Z' } })],
    });
    render(<DocsView />);
    const nav = await screen.findByRole('navigation', { name: 'Your input' });
    // The visit is stamped in an effect once the proposals and the user are in, which can land after the nav renders.
    await waitFor(() => expect(localStorage.getItem('mb-wiki-visit:m1:u2')).not.toBeNull());
    expect(within(nav).queryByTestId('your-input-since')).toBeNull();
  });
});

