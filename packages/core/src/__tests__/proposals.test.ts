import { describe, it, expect } from 'vitest';
import { proposalStage, validateDecideInput, validateProposalComment, validateProposeInput } from '../proposals.js';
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
});

describe('validateProposalComment', () => {
  it('plain text, not empty, bounded', () => {
    expect(validateProposalComment('See https://example.com/x')).toBeNull();
    expect(validateProposalComment('  ')).toMatch(/required/);
    expect(validateProposalComment(3)).toMatch(/required/);
    expect(validateProposalComment('x'.repeat(5001))).toMatch(/5000/);
  });
});
