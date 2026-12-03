import { describe, it, expect } from 'vitest';
import {
  paragraphProposals,
  proposalMarkerLabel,
  sortProposals,
  proposalStage,
  proposalStatusLabel,
  proposalCreditLine,
  proposalDecisionNotice,
  proposalShippedNotice,
  proposalUrl,
  yourInput,
  validateDecideInput, validateProposalComment,
  validateProposeInput,
  type ProposalStage,
} from '../proposals.js';
import type { NodeApproval, StatusDef } from '../types.js';

const WF: StatusDef[] = [
  { id: 'todo', name: 'Todo', category: 'todo', color: '#000', position: 0 },
  { id: 'doing', name: 'Doing', category: 'in_progress', color: '#000', position: 1 },
  { id: 'shipped', name: 'Shipped', category: 'done', color: '#000', position: 2 },
];
const stamp = (state: NodeApproval['state']): NodeApproval => ({ state, merge: 'pr-only', by: 'u', at: '2026-12-03T00:00:00Z' });

describe('proposalStage', () => {
  it('proposed until someone decides — also without a stamp', () => {
    expect(proposalStage({ approval: stamp('proposed'), status: 'doing' }, null, null, WF)).toBe('proposed');
    expect(proposalStage({ approval: null, status: null }, null, null, WF)).toBe('proposed');
  });

  it('accepted, then in progress and done with the node\'s own status (by the map\'s workflow)', () => {
    expect(proposalStage({ approval: stamp('approved'), status: null }, null, null, WF)).toBe('accepted');
    expect(proposalStage({ approval: stamp('approved'), status: 'todo' }, null, null, WF)).toBe('accepted');
    expect(proposalStage({ approval: stamp('approved'), status: 'doing' }, null, null, WF)).toBe('in_progress');
    expect(proposalStage({ approval: stamp('approved'), status: 'Shipped' }, null, null, WF)).toBe('done');
    expect(proposalStage({ approval: stamp('approved'), status: 'done' }, null, null, [])).toBe('done');
  });

  it('declined is rejected without a merge target', () => {
    expect(proposalStage({ approval: stamp('rejected'), status: null }, null, null, WF)).toBe('declined');
  });

  it('merged follows the target\'s status, and stays merged when the target is gone', () => {
    expect(proposalStage({ approval: stamp('rejected'), status: null }, 't', { status: 'todo' }, WF)).toBe('merged');
    expect(proposalStage({ approval: stamp('rejected'), status: null }, 't', { status: 'doing' }, WF)).toBe('in_progress');
    expect(proposalStage({ approval: stamp('rejected'), status: null }, 't', { status: 'shipped' }, WF)).toBe('done');
    expect(proposalStage({ approval: stamp('rejected'), status: null }, 't', null, WF)).toBe('merged');
  });
});

describe('validateProposeInput', () => {
  const anchor = { docPath: 'docs/glossary.md', quote: 'A node is a task.' };
  it('a change needs its wiki paragraph, an addition has none', () => {
    expect(validateProposeInput({ kind: 'change', title: 'Say goal', anchor })).toBeNull();
    expect(validateProposeInput({ kind: 'addition', title: 'Export PDF', description: 'please' })).toBeNull();
    expect(validateProposeInput({ kind: 'change', title: 'x' })).toMatch(/anchor/);
    expect(validateProposeInput({ kind: 'change', title: 'x', anchor: { docPath: 'a.md', quote: ' ' } })).toMatch(/quote/);
    expect(validateProposeInput({ kind: 'change', title: 'x', anchor: { docPath: 3, quote: 'q' } })).toMatch(/docPath/);
    expect(validateProposeInput({ kind: 'addition', title: 'x', anchor })).toMatch(/no anchor/);
  });
  it('kind and title are required', () => {
    expect(validateProposeInput({ kind: 'bug', title: 'x' })).toMatch(/kind/);
    expect(validateProposeInput({ kind: 'addition', title: '  ' })).toMatch(/title/);
    expect(validateProposeInput({ kind: 'addition', title: 'x'.repeat(201) })).toMatch(/200/);
    expect(validateProposeInput(null)).toMatch(/object/);
  });
});

describe('validateDecideInput', () => {
  it('decline needs a reason, merge a target, accept nothing', () => {
    expect(validateDecideInput({ decision: 'accept' })).toBeNull();
    expect(validateDecideInput({ decision: 'decline', reason: 'Out of scope' })).toBeNull();
    expect(validateDecideInput({ decision: 'decline' })).toMatch(/reason/);
    expect(validateDecideInput({ decision: 'decline', reason: '  ' })).toMatch(/reason/);
    expect(validateDecideInput({ decision: 'merge', mergedInto: 'n2' })).toBeNull();
    expect(validateDecideInput({ decision: 'merge' })).toMatch(/mergedInto/);
    expect(validateDecideInput({ decision: 'accept', mergedInto: 'n2' })).toMatch(/goes with/);
    expect(validateDecideInput({ decision: 'approve' })).toMatch(/decision/);
  });

  it('a merge takes an optional note; other decisions do not', () => {
    expect(validateDecideInput({ decision: 'merge', mergedInto: 'n2', note: 'The CSV part is #43' })).toBeNull();
    expect(validateDecideInput({ decision: 'merge', mergedInto: 'n2', note: 7 })).toMatch(/note/);
    expect(validateDecideInput({ decision: 'accept', note: 'x' })).toMatch(/goes with/);
  });
});

describe('validateProposalComment', () => {
  it('plain text, not empty, bounded', () => {
    expect(validateProposalComment('See https://example.com/x')).toBeNull();
    expect(validateProposalComment('  ')).toMatch(/required/);
    expect(validateProposalComment(3)).toMatch(/required/);
    expect(validateProposalComment('x'.repeat(5001))).toMatch(/5000/);
  });
});

describe('the wiki\'s Proposals list and paragraph markers (Contributions 3/5)', () => {
  const p = (id: string, stage: ProposalStage, createdAt: string, supporters: number, anchor: { docPath: string; quote: string } | null = null) => ({
    id,
    stage,
    createdAt,
    kind: anchor ? ('change' as const) : ('addition' as const),
    anchor,
    supporters: Array.from({ length: supporters }, (_, i) => ({ userId: `u${i}`, userName: null, at: createdAt })),
  });
  const list = [
    p('old-open', 'proposed', '2026-12-01T00:00:00Z', 3),
    p('declined', 'declined', '2026-12-03T00:00:00Z', 9),
    p('new-open', 'proposed', '2026-12-02T00:00:00Z', 1),
    p('accepted', 'accepted', '2026-11-30T00:00:00Z', 1),
    p('merged', 'merged', '2026-12-02T12:00:00Z', 0),
  ];

  it('open first, then newest', () => {
    expect(sortProposals(list, 'newest').map((x) => x.id)).toEqual(['new-open', 'old-open', 'accepted', 'declined', 'merged']);
  });

  it('open first, then most supported (newest on a tie)', () => {
    expect(sortProposals(list, 'supported').map((x) => x.id)).toEqual(['old-open', 'new-open', 'accepted', 'declined', 'merged']);
  });

  it('a paragraph counts its open change proposals — not closed ones, other paragraphs or pages', () => {
    const quote = 'The API answers in JSON.';
    const here = { docPath: 'docs/api.md', quote };
    const items = [
      p('a', 'proposed', '2026-12-01T00:00:00Z', 0, here),
      p('b', 'in_progress', '2026-12-01T00:00:00Z', 0, { docPath: 'docs/api.md', quote: `${quote}\n` }),
      p('declined', 'declined', '2026-12-01T00:00:00Z', 0, here),
      p('merged', 'merged', '2026-12-01T00:00:00Z', 0, here),
      p('done', 'done', '2026-12-01T00:00:00Z', 0, here),
      p('other-para', 'proposed', '2026-12-01T00:00:00Z', 0, { docPath: 'docs/api.md', quote: 'Another paragraph.' }),
      p('other-page', 'proposed', '2026-12-01T00:00:00Z', 0, { docPath: 'docs/guide.md', quote }),
      p('addition', 'proposed', '2026-12-01T00:00:00Z', 0),
    ];
    const marked = paragraphProposals(items, 'docs/api.md', quote);
    expect(marked.map((x) => x.id)).toEqual(['a', 'b']);
    expect(proposalMarkerLabel(marked.length)).toBe('2 proposals');
    expect(proposalMarkerLabel(1)).toBe('1 proposal');
    expect(paragraphProposals(items, 'docs/api.md', '  ')).toEqual([]);
  });
});

describe('closing the loop (Contributions 5/5)', () => {
  /** The status line "Your input" shows, derived from the stamp and the node's (or target's) status. */
  const label = (approval: NodeApproval['state'], status: string | null, merged?: { status: string | null }, declineReason: string | null = null) =>
    proposalStatusLabel({
      stage: proposalStage({ approval: stamp(approval), status }, merged ? 't' : null, merged ?? null, WF),
      mergedInto: merged ? { nodeId: 't', title: 'PDF export', ref: '#42' } : null,
      declineReason,
    });

  it('derives every status: proposed, accepted, in progress, shipped', () => {
    expect(label('proposed', null)).toBe('proposed');
    expect(label('approved', 'todo')).toBe('accepted');
    expect(label('approved', 'doing')).toBe('in progress');
    expect(label('approved', 'Shipped')).toBe('shipped');
  });

  it('through a merge: merged into #N, then the target\'s progress, then shipped when the target is done', () => {
    expect(label('rejected', null, { status: 'todo' })).toBe('merged into #42');
    expect(label('rejected', null, { status: 'doing' })).toBe('merged into #42 · in progress');
    expect(label('rejected', null, { status: 'Shipped' })).toBe('shipped');
    expect(proposalStatusLabel({ stage: 'merged', mergedInto: { nodeId: 't', title: 'PDF export', ref: null }, declineReason: null })).toBe('merged into “PDF export”');
  });

  it('declined carries the reason', () => {
    expect(label('rejected', null, undefined, 'Out of scope')).toBe('declined: Out of scope');
    expect(label('rejected', null)).toBe('declined');
  });

  it('"Your input": my proposals, and the ones I +1\'d that are not mine, newest first', () => {
    const p = (nodeId: string, proposer: string, supporters: string[], createdAt: string) => ({
      nodeId,
      proposer: { kind: 'user' as const, userId: proposer },
      supporters: supporters.map((userId) => ({ userId, userName: null, at: createdAt })),
      createdAt,
    });
    const items = [p('a', 'maren', [], '2026-12-01T00:00:00Z'), p('b', 'eda', ['maren'], '2026-12-02T00:00:00Z'), p('c', 'maren', ['maren'], '2026-12-03T00:00:00Z'), p('d', 'eda', [], '2026-12-04T00:00:00Z')];
    const mine = yourInput(items, 'maren');
    expect(mine.proposed.map((x) => x.nodeId)).toEqual(['c', 'a']);
    expect(mine.supported.map((x) => x.nodeId)).toEqual(['b']);
  });

  it('the credit line names the proposer and links the proposal', () => {
    const url = proposalUrl('https://mb.example/', 'm1', 'n1');
    expect(url).toBe('https://mb.example/?map=m1&view=wiki&proposal=n1');
    expect(proposalCreditLine('Maren', url)).toBe('_Changed after a suggestion by Maren — [the proposal](https://mb.example/?map=m1&view=wiki&proposal=n1)._');
    expect(proposalCreditLine('[x](evil)', url)).not.toContain('[x]');
  });

  it('the messages: one per decision kind, and the ship one with what changed', () => {
    const base = { title: 'Call it a goal', mergedInto: null, declineReason: null };
    expect(proposalDecisionNotice({ ...base, stage: 'accepted' }, 'Navy', 'U').subject).toBe('Navy: your proposal was accepted');
    expect(proposalDecisionNotice({ ...base, stage: 'declined', declineReason: 'Out of scope' }, 'Navy', 'U').text).toContain('was declined: Out of scope');
    expect(proposalDecisionNotice({ ...base, stage: 'merged', mergedInto: { nodeId: 't', title: 'X', ref: '#42' } }, 'Navy', 'U').subject).toBe('Navy: your proposal was merged into #42');
    const withNote = proposalDecisionNotice({ ...base, stage: 'merged', mergedInto: { nodeId: 't', title: 'X', ref: '#42' }, mergeNote: 'The CSV part is #43' }, 'Navy', 'U');
    expect(withNote.text).toContain('What about the rest: The CSV part is #43');
    const shipped = proposalShippedNotice({ title: 'Call it a goal', shipped: { at: null, changes: [{ label: 'Pull request #7', url: 'https://f/pr/7' }] } }, 'Navy', 'U', 'supporter');
    expect(shipped.subject).toBe('Navy: a proposal you +1’d shipped');
    expect(shipped.text).toContain('- Pull request #7: https://f/pr/7');
  });
});
