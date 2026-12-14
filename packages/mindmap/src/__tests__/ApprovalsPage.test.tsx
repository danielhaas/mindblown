// @vitest-environment jsdom
/**
 * The Approvals page (`/?approvals`), the header count and the Fleet tab's
 * pointer. The API module is mocked; the components are the real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { OpenProposal, PendingApproval, WaitingDocPr } from '@mindblown/core';

vi.mock('../api.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../api.js')>();
  return {
    ...real,
    fetchAllApprovals: vi.fn(),
    fetchApprovals: vi.fn(),
    approveTicket: vi.fn(),
    rejectTicket: vi.fn(),
    setApprovalAiNote: vi.fn(),
    fetchOpenProposals: vi.fn(),
    fetchProposalMergeTargets: vi.fn(),
    decideProposal: vi.fn(),
    fetchWaitingDocPrs: vi.fn(),
    decideDocPr: vi.fn(),
    decideProposals: vi.fn(),
    listProducts: vi.fn(),
  };
});

import * as api from '../api.js';
import { ApprovalsBadge, ApprovalsLink, ApprovalsPage, groupApprovals, isApprovalsPage } from '../ApprovalsView.js';
import { useMindmapStore } from '../store.js';
import { PENDING } from './needsYouFixtures.js';

const m = vi.mocked(api);

const row = (nodeId: string, mapId: string, mapName: string, extra: Partial<PendingApproval> = {}): PendingApproval => ({
  ...PENDING,
  nodeId,
  mapId,
  mapName,
  title: `Ticket ${nodeId}`,
  ...extra,
});

const BETA_1 = row('b1', 'mb', 'Beta');
const ALPHA_1 = row('a1', 'ma', 'Alpha');
const ALPHA_2 = row('a2', 'ma', 'Alpha', { canApprove: false });
const list = (items: PendingApproval[]) => ({ items, now: PENDING.createdAt });

beforeEach(() => {
  vi.clearAllMocks();
  m.fetchAllApprovals.mockResolvedValue(list([BETA_1, ALPHA_1, ALPHA_2]));
  m.fetchOpenProposals.mockResolvedValue({ items: [] });
  m.fetchWaitingDocPrs.mockResolvedValue({ items: [] });
  m.listProducts.mockResolvedValue([]);
  useMindmapStore.setState({ currentMapId: null });
});
afterEach(cleanup);

describe('isApprovalsPage / groupApprovals', () => {
  it('reads the ?approvals flag', () => {
    expect(isApprovalsPage('?approvals')).toBe(true);
    expect(isApprovalsPage('?map=x&view=fleet')).toBe(false);
  });

  it('groups by project, projects by name, rows in server order', () => {
    const g = groupApprovals([BETA_1, ALPHA_1, ALPHA_2]);
    expect(g.map((x) => x.mapName)).toEqual(['Alpha', 'Beta']);
    expect(g[0].rows.map((r) => r.nodeId)).toEqual(['a1', 'a2']);
  });
});

describe('ApprovalsPage', () => {
  it('shows every project in its own card; rows the reader may not decide are read-only', async () => {
    render(<ApprovalsPage />);
    const groups = await screen.findAllByTestId('approval-group');
    expect(groups.map((g) => g.getAttribute('data-map-id'))).toEqual(['ma', 'mb']);
    expect(within(groups[0]).getAllByTestId('approve')).toHaveLength(1);
    expect(within(groups[1]).getAllByTestId('approve')).toHaveLength(1);
    expect(screen.getByText(/2 for you to decide/)).toBeTruthy();
    expect(m.fetchAllApprovals).toHaveBeenCalled();
    expect(m.fetchApprovals).not.toHaveBeenCalled();
  });

  it('a decided ticket leaves the list at once, with what was written under its project', async () => {
    m.approveTicket.mockResolvedValue({ approval: null, writes: [], ok: true });
    render(<ApprovalsPage />);
    const beta = (await screen.findAllByTestId('approval-group'))[1];
    // The refetch still carries it (the server is a beat behind): it must not come back.
    fireEvent.click(within(beta).getByTestId('approve'));
    await waitFor(() => expect(within(beta).getByText(/✓ Approved: Ticket b1/)).toBeTruthy());
    expect(m.approveTicket).toHaveBeenCalledWith('mb', 'b1', expect.objectContaining({ expectedRevision: 3 }));
    expect(within(beta).queryByTestId('approve')).toBeNull();
  });

  it('a project whose last ticket was decided keeps its name after the refetch drops it', async () => {
    m.approveTicket.mockResolvedValue({ approval: null, writes: [], ok: true });
    render(<ApprovalsPage />);
    const beta = (await screen.findAllByTestId('approval-group'))[1];
    m.fetchAllApprovals.mockResolvedValue(list([ALPHA_1, ALPHA_2]));
    fireEvent.click(within(beta).getByTestId('approve'));
    await waitFor(() => expect(m.fetchAllApprovals).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Beta (0)')).toBeTruthy();
    expect(screen.getByText(/✓ Approved: Ticket b1/)).toBeTruthy();
    expect(screen.queryByText(/Project \(0\)/)).toBeNull();
  });

  it('a ticket proposed again (newer revision) comes back', async () => {
    m.approveTicket.mockResolvedValue({ approval: null, writes: [], ok: true });
    render(<ApprovalsPage />);
    const beta = (await screen.findAllByTestId('approval-group'))[1];
    m.fetchAllApprovals.mockResolvedValue(list([ALPHA_1, ALPHA_2, { ...BETA_1, revision: 9 }]));
    fireEvent.click(within(beta).getByTestId('approve'));
    await waitFor(() => expect(within(screen.getAllByTestId('approval-group')[1]).getByTestId('approve')).toBeTruthy());
  });

  it('says so when nothing waits', async () => {
    m.fetchAllApprovals.mockResolvedValue(list([]));
    render(<ApprovalsPage />);
    expect(await screen.findByText('Nothing is waiting for approval.')).toBeTruthy();
  });
});

// #844: a note for the AI read — not a decision, the row stays and is read again.
describe('Note for the AI', () => {
  it('saves the note, keeps the row, refetches; the note and the linked tickets show on the card', async () => {
    m.setApprovalAiNote.mockResolvedValue({ aiNote: { text: 'Answers in #1222.', byName: 'Dan', at: PENDING.createdAt } });
    render(<ApprovalsPage />);
    const beta = (await screen.findAllByTestId('approval-group'))[1];
    fireEvent.click(within(beta).getByTestId('ai-note'));
    fireEvent.change(within(beta).getByLabelText('Note for the AI'), { target: { value: 'Answers in #1222.' } });
    const calls = m.fetchAllApprovals.mock.calls.length;
    m.fetchAllApprovals.mockResolvedValue(
      list([
        row('b1', 'mb', 'Beta', {
          aiNote: { text: 'Answers in #1222.', byName: 'Dan', at: PENDING.createdAt },
          review: { verdict: 'ready', reason: 'Clear with #1222.', questions: [], provider: 'claude', reviewedAt: PENDING.createdAt, askedAt: null, askedQuestions: null, linkedRefs: ['#1222'] },
        }),
        ALPHA_1,
        ALPHA_2,
      ]),
    );
    fireEvent.click(within(beta).getByTestId('confirm-ai-note'));
    await waitFor(() => expect(m.setApprovalAiNote).toHaveBeenCalledWith('mb', 'b1', 'Answers in #1222.'));
    await waitFor(() => expect(m.fetchAllApprovals.mock.calls.length).toBeGreaterThan(calls));
    await waitFor(() => expect(within(beta).getByTestId('approval-ai-note').textContent).toContain('Answers in #1222.'));
    expect(within(beta).getByTestId('approval-review').textContent).toContain('read together with #1222');
    // Still waiting for a decision.
    expect(within(beta).getByTestId('approve')).toBeTruthy();
  });
});

describe('ApprovalsBadge', () => {
  it('counts only the tickets the reader may decide, and links to the page', async () => {
    render(<ApprovalsBadge />);
    const badge = await screen.findByTestId('approvals-badge');
    expect(badge.textContent).toBe('2 to approve');
    expect(badge.getAttribute('href')).toBe('/?approvals');
  });

  it('renders nothing while none wait for this reader', async () => {
    m.fetchAllApprovals.mockResolvedValue(list([ALPHA_2]));
    const { container } = render(<ApprovalsBadge />);
    await waitFor(() => expect(m.fetchAllApprovals).toHaveBeenCalled());
    expect(container.innerHTML).toBe('');
  });
});

describe('ApprovalsLink (Fleet tab)', () => {
  it('points to the page with the scope’s count — no decision buttons on the tab', async () => {
    m.fetchApprovals.mockResolvedValue(list([ALPHA_1, ALPHA_2]));
    render(<ApprovalsLink target={{ mapId: 'ma' }} />);
    const link = await screen.findByTestId('approvals-link');
    expect(m.fetchApprovals).toHaveBeenCalledWith({ mapId: 'ma' });
    expect(link.textContent).toContain('2 proposed tickets wait for approval');
    expect(within(link).getByText('Open Approvals →').getAttribute('href')).toBe('/?approvals');
    expect(screen.queryByTestId('approve')).toBeNull();
  });

  it('renders nothing while the scope has none', async () => {
    m.fetchApprovals.mockResolvedValue(list([]));
    const { container } = render(<ApprovalsLink target={{ mapId: 'ma' }} />);
    await waitFor(() => expect(m.fetchApprovals).toHaveBeenCalled());
    expect(container.innerHTML).toBe('');
  });
});

const proposal = (nodeId: string, extra: Partial<OpenProposal> = {}): OpenProposal => ({
  nodeId,
  mapId: 'ma',
  mapName: 'Alpha',
  title: `Proposal ${nodeId}`,
  description: 'Goals read better.',
  kind: 'addition',
  anchor: null,
  proposer: { kind: 'user', userId: 'r1' },
  proposerName: 'Maren',
  stage: 'proposed',
  approval: { state: 'proposed', merge: 'pr-only', by: null, at: PENDING.createdAt },
  declineReason: null,
  mergedInto: null,
  supporters: [
    { userId: 's1', userName: 'A', at: PENDING.createdAt },
    { userId: 's2', userName: 'B', at: PENDING.createdAt },
  ],
  commentCount: 1,
  createdAt: PENDING.createdAt,
  canDecide: true,
  ...extra,
});

describe('Proposals (Contributions 4/5)', () => {
  it('a Proposals section: kind, title, proposer and +1 count; deciders get Accept / Merge into… / Decline', async () => {
    m.fetchOpenProposals.mockResolvedValue({ items: [proposal('p1', { kind: 'change' }), proposal('p2', { mapId: 'mb', mapName: 'Beta', canDecide: false })] });
    render(<ApprovalsPage />);
    const groups = await screen.findAllByTestId('proposal-group');
    expect(groups.map((g) => g.getAttribute('data-map-id'))).toEqual(['ma', 'mb']);
    expect(within(groups[0]).getByText('Change')).toBeTruthy();
    expect(within(groups[0]).getByText('Proposal p1')).toBeTruthy();
    expect(within(groups[0]).getByTestId('proposal-meta').textContent).toContain('from Maren · +2 supporters · 1 comment');
    expect(within(groups[0]).getByTestId('proposal-accept')).toBeTruthy();
    expect(within(groups[1]).queryByTestId('proposal-accept')).toBeNull();
    expect(within(groups[1]).getByText(/Only the map's owner and editors can decide/)).toBeTruthy();
    // Two tickets and one proposal for this reader.
    expect(screen.getByText(/3 for you to decide/)).toBeTruthy();
  });

  it('accept: the proposal leaves the list, the line says where it went', async () => {
    m.fetchOpenProposals.mockResolvedValue({ items: [proposal('p1')] });
    m.decideProposal.mockResolvedValue({} as never);
    render(<ApprovalsPage />);
    const group = await screen.findByTestId('proposal-group');
    fireEvent.click(within(group).getByTestId('proposal-accept'));
    await waitFor(() => expect(within(group).getByText(/✓ Created: Proposal p1 — in the map's inbox/)).toBeTruthy());
    expect(m.decideProposal).toHaveBeenCalledWith('ma', 'p1', { decision: 'accept' });
    // The new ticket, one click away.
    expect(within(group).getByText('Open →').getAttribute('href')).toBe('/?map=ma&node=p1');
    expect(within(group).queryByTestId('proposal-accept')).toBeNull();
  });

  it('decline needs a reason before it goes', async () => {
    m.fetchOpenProposals.mockResolvedValue({ items: [proposal('p1')] });
    m.decideProposal.mockResolvedValue({} as never);
    render(<ApprovalsPage />);
    const group = await screen.findByTestId('proposal-group');
    fireEvent.click(within(group).getByTestId('proposal-decline'));
    const confirm = within(group).getByTestId('confirm-decline') as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(group).getByLabelText('Decline reason'), { target: { value: '  Print to PDF does it.  ' } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(m.decideProposal).toHaveBeenCalledWith('ma', 'p1', { decision: 'decline', reason: 'Print to PDF does it.' }));
  });

  it('merge into…: a picker over open tickets and proposals, narrowed by typing', async () => {
    m.fetchOpenProposals.mockResolvedValue({ items: [proposal('p1')] });
    m.fetchProposalMergeTargets.mockResolvedValue({
      items: [
        { nodeId: 'n1', title: 'PDF export', isProposal: false, status: 'todo' },
        { nodeId: 'p9', title: 'PDF please', isProposal: true, status: null },
        { nodeId: 'n2', title: 'Dark mode', isProposal: false, status: 'todo' },
      ],
    });
    m.decideProposal.mockResolvedValue({} as never);
    render(<ApprovalsPage />);
    const group = await screen.findByTestId('proposal-group');
    fireEvent.click(within(group).getByTestId('proposal-merge'));
    expect(m.fetchProposalMergeTargets).toHaveBeenCalledWith('ma', 'p1');
    await waitFor(() => expect(within(group).getAllByTestId('merge-target')).toHaveLength(3));
    fireEvent.change(within(group).getByLabelText('Find a ticket to merge into'), { target: { value: 'pdf' } });
    const shown = within(group).getAllByTestId('merge-target');
    expect(shown.map((t) => t.textContent)).toEqual(['PDF export', 'proposalPDF please']);
    expect((within(group).getByTestId('confirm-merge') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(shown[1]).getByRole('radio'));
    fireEvent.click(within(group).getByTestId('confirm-merge'));
    await waitFor(() => expect(m.decideProposal).toHaveBeenCalledWith('ma', 'p1', { decision: 'merge', mergedInto: 'p9' }));
    expect(await within(group).findByText(/↪ Merged: Proposal p1 into PDF please — its supporters moved along/)).toBeTruthy();
  });

  it('merge into…: the duplicate check\'s matches come first, under their reason, the best one picked', async () => {
    m.fetchOpenProposals.mockResolvedValue({ items: [proposal('p1')] });
    m.fetchProposalMergeTargets.mockResolvedValue({
      items: [
        { nodeId: 'p9', title: 'PDF please', isProposal: true, status: null, match: 'Same words: export, pdf' },
        ...Array.from({ length: 40 }, (_, i) => ({ nodeId: `e${i}`, title: `Epic ${i}`, isProposal: false, status: 'todo', match: null })),
      ],
    });
    m.decideProposal.mockResolvedValue({} as never);
    render(<ApprovalsPage />);
    const group = await screen.findByTestId('proposal-group');
    fireEvent.click(within(group).getByTestId('proposal-merge'));
    const matches = await within(group).findByTestId('merge-matches');
    expect(matches.textContent).toContain('Looks like the same');
    expect(matches.textContent).toContain('PDF please— Same words: export, pdf');
    expect((within(matches).getByRole('radio') as HTMLInputElement).checked).toBe(true);
    // The rest still there, capped as before.
    expect(within(group).getByText(/…10 more — type to narrow/)).toBeTruthy();
    fireEvent.click(within(group).getByTestId('confirm-merge'));
    await waitFor(() => expect(m.decideProposal).toHaveBeenCalledWith('ma', 'p1', { decision: 'merge', mergedInto: 'p9' }));
  });

  it('spam: one click, no reason asked', async () => {
    m.fetchOpenProposals.mockResolvedValue({ items: [proposal('p1')] });
    m.decideProposal.mockResolvedValue({} as never);
    render(<ApprovalsPage />);
    const group = await screen.findByTestId('proposal-group');
    fireEvent.click(within(group).getByTestId('proposal-spam'));
    await waitFor(() => expect(m.decideProposal).toHaveBeenCalledWith('ma', 'p1', { decision: 'spam' }));
    expect(await within(group).findByText(/⊘ Spam: Proposal p1 — hidden, no public reason/)).toBeTruthy();
  });

  it('a flagged copy says what it duplicates; "Merge all similar" folds the cluster into the original', async () => {
    const dup = { nodeId: 'p1', title: 'Proposal p1' };
    m.fetchOpenProposals.mockResolvedValue({ items: [proposal('p1'), proposal('p2', { possibleDuplicateOf: dup }), proposal('p3', { possibleDuplicateOf: dup })] });
    m.decideProposals.mockResolvedValue({ decided: [{ nodeId: 'p2', title: 'Proposal p2' }, { nodeId: 'p3', title: 'Proposal p3' }] as never, failed: [] });
    render(<ApprovalsPage />);
    const group = await screen.findByTestId('proposal-group');
    expect(within(group).getAllByTestId('proposal-duplicate').map((d) => d.textContent)).toEqual(['Possible duplicate of «Proposal p1»', 'Possible duplicate of «Proposal p1»']);
    fireEvent.click(within(group).getByTestId('proposal-merge-similar'));
    await waitFor(() => expect(m.decideProposals).toHaveBeenCalledWith('ma', { nodeIds: ['p2', 'p3'], decision: 'merge', mergedInto: 'p1' }));
    expect(await within(group).findByText(/↪ Merged: Proposal p2 into Proposal p1/)).toBeTruthy();
  });

  it('batch: tick several, then Decline with one reason', async () => {
    m.fetchOpenProposals.mockResolvedValue({ items: [proposal('p1'), proposal('p2'), proposal('p3')] });
    m.decideProposals.mockResolvedValue({ decided: [{ nodeId: 'p1' }, { nodeId: 'p3' }] as never, failed: [] });
    render(<ApprovalsPage />);
    const group = await screen.findByTestId('proposal-group');
    expect(within(group).queryByTestId('proposal-batch')).toBeNull();
    const boxes = within(group).getAllByTestId('proposal-select');
    fireEvent.click(boxes[0]);
    fireEvent.click(boxes[2]);
    const bar = within(group).getByTestId('proposal-batch');
    expect(bar.textContent).toContain('2 selected');
    fireEvent.click(within(bar).getByTestId('batch-decline'));
    fireEvent.change(within(bar).getByLabelText('Batch decline reason'), { target: { value: 'Out of scope' } });
    fireEvent.click(within(bar).getByTestId('batch-confirm-decline'));
    await waitFor(() => expect(m.decideProposals).toHaveBeenCalledWith('ma', { nodeIds: ['p1', 'p3'], decision: 'decline', reason: 'Out of scope' }));
    expect(await within(group).findByText(/✗ Declined: Proposal p3/)).toBeTruthy();
    expect(within(group).queryByTestId('proposal-batch')).toBeNull();
  });

  it('the header badge counts the proposals the reader may decide', async () => {
    m.fetchAllApprovals.mockResolvedValue(list([ALPHA_2]));
    m.fetchOpenProposals.mockResolvedValue({ items: [proposal('p1'), proposal('p2'), proposal('p3', { canDecide: false })] });
    render(<ApprovalsBadge />);
    expect((await screen.findByTestId('approvals-badge')).textContent).toBe('2 to approve');
  });

  it('nothing waits only when neither tickets nor proposals do', async () => {
    m.fetchAllApprovals.mockResolvedValue(list([]));
    m.fetchOpenProposals.mockResolvedValue({ items: [proposal('p1')] });
    render(<ApprovalsPage />);
    expect(await screen.findByTestId('proposals-section')).toBeTruthy();
    expect(screen.queryByText('Nothing is waiting for approval.')).toBeNull();
  });
});

const docPr = (n: number, extra: Partial<WaitingDocPr> = {}): WaitingDocPr => ({
  mapId: 'ma',
  mapName: 'Alpha',
  pr: { number: n, url: `https://github.com/o/r/pull/${n}` },
  changes: [{ id: `c${n}`, path: 'docs/api.md', source: 'wrong', label: 'a paragraph of "Auth" in docs/api.md fixed, marked wrong by Maren' }],
  reasons: ['the second check failed: the endpoint is not in the code'],
  createdAt: PENDING.createdAt,
  canDecide: true,
  ...extra,
});

describe('Docs changes waiting for a person', () => {
  it('a section per project: what changes, why it waits, the PR — Merge / Close for a decider, read-only otherwise', async () => {
    m.fetchAllApprovals.mockResolvedValue(list([]));
    m.fetchWaitingDocPrs.mockResolvedValue({ items: [docPr(3), docPr(6, { mapId: 'mb', mapName: 'Beta', canDecide: false })] });
    render(<ApprovalsPage />);
    const groups = await screen.findAllByTestId('doc-pr-group');
    expect(groups.map((g) => g.getAttribute('data-map-id'))).toEqual(['ma', 'mb']);
    expect(within(groups[0]).getByText('PR #3').getAttribute('href')).toBe('https://github.com/o/r/pull/3');
    expect(within(groups[0]).getByText('This is wrong')).toBeTruthy();
    expect(within(groups[0]).getByText(/a paragraph of "Auth" in docs\/api.md fixed/)).toBeTruthy();
    expect(within(groups[0]).getByTestId('doc-pr-reasons').textContent).toBe('Waits because: the second check failed: the endpoint is not in the code');
    expect(within(groups[0]).getByTestId('doc-pr-merge')).toBeTruthy();
    expect(within(groups[1]).queryByTestId('doc-pr-merge')).toBeNull();
    expect(within(groups[1]).getByText(/Only the map's owner and editors can merge or close it/)).toBeTruthy();
    expect(screen.getByText(/1 for you to decide/)).toBeTruthy();
    expect(screen.queryByText('Nothing is waiting for approval.')).toBeNull();
  });

  it('merge: through the API, the row leaves, the line links the PR', async () => {
    m.fetchWaitingDocPrs.mockResolvedValue({ items: [docPr(3)] });
    m.decideDocPr.mockResolvedValue({ status: 'merged', pr: docPr(3).pr });
    render(<ApprovalsPage />);
    const group = await screen.findByTestId('doc-pr-group');
    fireEvent.click(within(group).getByTestId('doc-pr-merge'));
    await waitFor(() => expect(within(group).getByText(/✓ Merged: docs PR #3/)).toBeTruthy());
    expect(m.decideDocPr).toHaveBeenCalledWith('ma', 3, 'merge');
    expect(within(group).queryByTestId('doc-pr-row')).toBeNull();
    expect(within(group).getByText('PR →').getAttribute('href')).toBe('https://github.com/o/r/pull/3');
  });

  it('close asks first; a refusal shows the reason and refetches', async () => {
    m.fetchWaitingDocPrs.mockResolvedValue({ items: [docPr(4)] });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    m.decideDocPr.mockRejectedValue(new api.ApiError(409, 'Docs PR #4 was merged on the forge already', 'ALREADY_DECIDED'));
    render(<ApprovalsPage />);
    const group = await screen.findByTestId('doc-pr-group');
    fireEvent.click(within(group).getByTestId('doc-pr-close'));
    expect(m.decideDocPr).not.toHaveBeenCalled();
    fireEvent.click(within(group).getByTestId('doc-pr-close'));
    await waitFor(() => expect(within(group).getByText('Docs PR #4 was merged on the forge already')).toBeTruthy());
    expect(m.decideDocPr).toHaveBeenCalledWith('ma', 4, 'close');
    await waitFor(() => expect(m.fetchWaitingDocPrs).toHaveBeenCalledTimes(2));
    confirm.mockRestore();
  });

  it('the header badge counts tickets, proposals and docs PRs the reader may decide — and never shrinks', async () => {
    m.fetchAllApprovals.mockResolvedValue(list([ALPHA_1, ALPHA_2]));
    m.fetchOpenProposals.mockResolvedValue({ items: [proposal('p1')] });
    m.fetchWaitingDocPrs.mockResolvedValue({ items: [docPr(3), docPr(4, { canDecide: false })] });
    render(<ApprovalsBadge />);
    const badge = await screen.findByTestId('approvals-badge');
    await waitFor(() => expect(badge.textContent).toBe('3 to approve'));
    expect(badge.style.flexShrink).toBe('0');
  });
});

describe('ApprovalsPage: Product filter (Products 3/7)', () => {
  const product = (id: string, name: string, mapIds: string[]) =>
    ({ id, name, ownerId: 'u1', workspaceId: 'w', createdAt: 'x', isOwner: true, maps: mapIds.map((mid) => ({ id: mid, name: mid, computedProgress: 0, healthSignal: 'on_track', archivedAt: null })) }) as never;

  it('no dropdown without products', async () => {
    render(<ApprovalsPage />);
    await screen.findAllByTestId('approval-group');
    expect(screen.queryByTestId('product-filter')).toBeNull();
  });

  it('picking a product asks the server for it and hides the other product\'s projects', async () => {
    m.listProducts.mockResolvedValue([product('pA', 'Shop', ['ma']), product('pB', 'Billing', ['mb'])]);
    m.fetchOpenProposals.mockResolvedValue({ items: [proposal('pr1', { mapId: 'mb', mapName: 'Beta' })] });
    render(<ApprovalsPage />);
    const select = (await screen.findByTestId('product-filter')) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(['All products', 'Billing', 'Shop']);
    expect((await screen.findAllByTestId('approval-group')).map((g) => g.getAttribute('data-map-id'))).toEqual(['ma', 'mb']);
    expect(await screen.findByTestId('proposal-group')).toBeTruthy();
    expect(m.fetchAllApprovals).toHaveBeenLastCalledWith(null);

    // Even before the server's answer lands, the other product's rows are gone.
    fireEvent.change(select, { target: { value: 'pA' } });
    await waitFor(() => expect(m.fetchAllApprovals).toHaveBeenLastCalledWith('pA'));
    await waitFor(() => expect(screen.getAllByTestId('approval-group').map((g) => g.getAttribute('data-map-id'))).toEqual(['ma']));
    // Proposals on the other product's map leave too.
    expect(screen.queryByTestId('proposal-group')).toBeNull();

    fireEvent.change(select, { target: { value: '' } });
    await waitFor(() => expect(m.fetchAllApprovals).toHaveBeenLastCalledWith(null));
  });
});
