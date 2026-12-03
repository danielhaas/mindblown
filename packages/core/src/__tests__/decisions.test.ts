import { describe, it, expect } from 'vitest';
import {
  decisionSummary,
  matchingDecisions,
  mergeAskDecisions,
  nodeDecisionEntries,
  pageDecisions,
  parseDecisionDate,
  parseDecisionLines,
  proposalDecisionEntry,
  revertDecisionEntry,
  searchDecisions,
  sortDecisions,
  visibleDecisions,
  decisionOptions,
  openDecisions,
  type DecisionEntry,
  type OpenDecisionNode,
} from '../decisions.js';
import type { Proposal } from '../proposals.js';

function proposal(over: Partial<Proposal> = {}): Proposal {
  return {
    nodeId: 'p1', mapId: 'm1', title: 'Rename tasks to goals everywhere', description: '', kind: 'change',
    anchor: { docPath: 'docs/glossary.md', quote: 'A node is a task.' },
    proposer: { kind: 'user', userId: 'u2' }, proposerName: 'Maren', stage: 'declined',
    approval: { state: 'rejected', merge: 'pr-only', by: 'u1', at: '2026-03-12T09:00:00.000Z' },
    declineReason: 'Tasks is the word customers use', mergedInto: null, supporters: [], commentCount: 0, createdAt: '2026-03-01T00:00:00.000Z', ...over,
  };
}

describe('decision lines', () => {
  it('reads «Decision (name, date): …», bold or not, and the older «Entscheid»', () => {
    const text = '**Decision (Dan, 2026-09-03): skip the old invoices**\n\nEntscheid (Rita, 28.10.2026): Stripe\nnot a Decision line\n> Decision (Thomas, sometime): keep it';
    expect(parseDecisionLines(text)).toEqual([
      { by: 'Dan', date: '2026-09-03', at: '2026-09-03T00:00:00.000Z', decision: 'skip the old invoices' },
      { by: 'Rita', date: '28.10.2026', at: '2026-10-28T00:00:00.000Z', decision: 'Stripe' },
      { by: 'Thomas', date: 'sometime', at: null, decision: 'keep it' },
    ]);
  });

  it('reads dates as written, refuses what is no date', () => {
    expect(parseDecisionDate('3.9.26')).toBe('2026-09-03T00:00:00.000Z');
    expect(parseDecisionDate('2026-02-30')).toBeNull();
    expect(parseDecisionDate('soon')).toBeNull();
  });

  it('a node line becomes an entry; an unreadable date takes the node\'s last change', () => {
    const [a, b] = nodeDecisionEntries({
      id: 'n1', title: 'Billing import', text: 'Decision (Dan, 2026-09-03): skip\nDecision (Rita, later): ok', updatedAt: '2026-09-05T00:00:00.000Z',
      ticket: { ref: '#42', url: 'u' },
    });
    expect(a).toMatchObject({ id: 'ask:n1:0', source: 'ask', outcome: 'decided', title: 'Billing import', decision: 'skip', by: 'Dan', at: '2026-09-03T00:00:00.000Z', nodeId: 'n1', ticket: { ref: '#42', url: 'u' } });
    expect(b.at).toBe('2026-09-05T00:00:00.000Z');
  });
});

describe('collecting entries from each source', () => {
  it('a declined proposal: who, when, the reason and the paragraph', () => {
    expect(proposalDecisionEntry(proposal(), 'Dan')).toEqual({
      id: 'proposal:p1', source: 'proposal', outcome: 'declined', title: 'Rename tasks to goals everywhere', decision: 'Declined',
      reason: 'Tasks is the word customers use', by: 'Dan', at: '2026-03-12T09:00:00.000Z', nodeId: 'p1', ticket: null, askId: null,
      docPath: 'docs/glossary.md', quote: 'A node is a task.', link: null,
    });
  });

  it('accepted (however far the work got) and merged; a waiting one is no decision', () => {
    expect(proposalDecisionEntry(proposal({ stage: 'done', approval: { state: 'approved', merge: 'pr-only', by: 'u1', at: '2026-03-12T00:00:00Z' }, declineReason: null }), 'Dan')).toMatchObject({ outcome: 'accepted', decision: 'Accepted', reason: null });
    expect(proposalDecisionEntry(proposal({ stage: 'merged', mergedInto: { nodeId: 'n9', title: 'PDF', ref: '#7' } }), null)).toMatchObject({ outcome: 'merged', decision: 'Merged into #7', reason: null, by: null });
    expect(proposalDecisionEntry(proposal({ stage: 'proposed', approval: { state: 'proposed', merge: 'pr-only', by: null, at: 'x' } }), null)).toBeNull();
  });

  it('an answered ask folds into its node\'s line; one without becomes its own entry', () => {
    const fromNodes = nodeDecisionEntries({ id: 'n1', title: 'Billing import', text: 'Decision (Dan, 2026-09-03): Skip  the old invoices', updatedAt: 'x', ticket: null });
    const out = mergeAskDecisions(fromNodes, [
      { askId: 'ticket-42', title: 'Billing', decision: 'skip the old invoices', by: 'Dan', at: '2026-09-03T10:00:00Z', nodeId: 'n1', ticket: null, docPath: 'docs/billing.md' },
      { askId: 'fleet-1', title: 'Which region?', decision: 'eu-west', by: 'Dan', at: '2026-09-04T10:00:00Z', nodeId: null, ticket: { ref: '#5', url: 'u5' }, docPath: null },
      { askId: 'empty', title: 'x', decision: '  ', by: null, at: 'x', nodeId: null, ticket: null, docPath: null },
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ id: 'ask:n1:0', askId: 'ticket-42', docPath: 'docs/billing.md' });
    expect(out[1]).toMatchObject({ id: 'ask:fleet-1', title: 'Which region?', decision: 'eu-west', nodeId: null, ticket: { ref: '#5', url: 'u5' } });
    expect(fromNodes[0].askId).toBeNull();
  });

  it('a reverted doc change with its reason and the revert PR', () => {
    expect(
      revertDecisionEntry({ id: 'c1', path: 'docs/api.md', heading: 'REST API', fixedParagraph: false, created: false, reason: ' duplicate ', by: 'Dan', at: '2026-03-02T00:00:00Z', revertPr: { number: 9, url: 'pr9' } }),
    ).toMatchObject({ id: 'revert:c1', source: 'revert', outcome: 'reverted', title: '“REST API” in docs/api.md', reason: 'duplicate', docPath: 'docs/api.md', link: { label: 'Revert PR #9', url: 'pr9' } });
  });
});

const entry = (over: Partial<DecisionEntry>): DecisionEntry => ({
  id: 'x', source: 'proposal', outcome: 'declined', title: 't', decision: 'Declined', reason: null, by: null, at: '2026-01-01T00:00:00Z',
  nodeId: 'n', ticket: null, askId: null, docPath: null, quote: null, link: null, ...over,
});

describe('reading them', () => {
  it('newest first', () => {
    expect(sortDecisions([entry({ id: 'a', at: '2026-01-01T00:00:00Z' }), entry({ id: 'b', at: '2026-02-01T00:00:00Z' })]).map((e) => e.id)).toEqual(['b', 'a']);
  });

  it('visibility: a reader gets nothing about a hidden page, no ask off the map\'s tickets, no ask ids; an editor gets all', () => {
    const items = [
      entry({ id: 'shown', docPath: 'docs/glossary.md' }),
      entry({ id: 'hidden', docPath: 'deploy/README.md' }),
      entry({ id: 'fleet-ask', source: 'ask', outcome: 'decided', nodeId: null, askId: 'a1' }),
      entry({ id: 'node-ask', source: 'ask', outcome: 'decided', nodeId: 'n1', askId: 'a2' }),
    ];
    const hidden = new Set(['deploy/README.md']);
    const forReader = visibleDecisions(items, true, hidden);
    expect(forReader.map((e) => e.id)).toEqual(['shown', 'node-ask']);
    expect(forReader[1].askId).toBeNull();
    expect(visibleDecisions(items, false, hidden).map((e) => e.id)).toEqual(['shown', 'hidden', 'fleet-ask', 'node-ask']);
  });

  it('search: every word, anywhere — title, reason, who, page', () => {
    const items = [entry({ id: 'a', title: 'Dark mode', reason: 'Not this year', by: 'Dan' }), entry({ id: 'b', title: 'Export', docPath: 'docs/export.md' })];
    expect(searchDecisions(items, 'dark YEAR').map((e) => e.id)).toEqual(['a']);
    expect(searchDecisions(items, 'export.md').map((e) => e.id)).toEqual(['b']);
    expect(searchDecisions(items, '  ')).toHaveLength(2);
  });

  it('a page lists the ones about it', () => {
    expect(pageDecisions([entry({ id: 'a', docPath: 'docs/a.md' }), entry({ id: 'b' })], 'docs/a.md').map((e) => e.id)).toEqual(['a']);
  });

  it('a new suggestion meets the earlier decline: same paragraph first, then by words', () => {
    const decline = proposalDecisionEntry(proposal(), 'Dan')!;
    const other = entry({ id: 'other', title: 'Rename projects to programs everywhere', at: '2026-04-01T00:00:00Z' });
    const unrelated = entry({ id: 'u', title: 'Dark mode' });
    expect(matchingDecisions([other, unrelated, decline], 'Call it a goal', { docPath: 'docs/glossary.md', quote: ' A node is a task. ' }).map((e) => e.id)).toEqual(['proposal:p1']);
    expect(matchingDecisions([unrelated, decline], 'Please rename tasks to goals', null).map((e) => e.id)).toEqual(['proposal:p1']);
    expect(matchingDecisions([unrelated], 'Please rename tasks to goals', null)).toEqual([]);
  });

  it('the one line a suggestion shows', () => {
    expect(decisionSummary(proposalDecisionEntry(proposal(), 'Dan')!)).toBe('Declined on 12.03.2026 because Tasks is the word customers use');
    expect(decisionSummary(entry({ outcome: 'decided', decision: 'skip', at: '2026-09-03T00:00:00Z' }))).toBe('Decided on 03.09.2026: skip');
  });
});

describe('open decisions (PM round, 03.12.2026)', () => {
  const node = (over: Partial<OpenDecisionNode>): OpenDecisionNode => ({
    id: 'n', text: 'Something', tags: [], description: null, dueDate: null, assigneeIds: [], status: null, parentId: 'root', ...over,
  });
  const names: Record<string, string> = { u1: 'Rita Meier' };
  const run = (nodes: OpenDecisionNode[]) => openDecisions(nodes, (n) => n.status === 'done', (id) => names[id] ?? null);

  it('lists tickets titled "Decide …" or tagged decision, due first, with owner and options', () => {
    const out = run([
      node({ id: 'brand', text: 'Decide the brand name', assigneeIds: ['u1'], description: 'Options:\n- Navy\n- Harbour\n\nBy Friday.' }),
      node({ id: 'legal', text: 'Legal entity', tags: ['Decision', 'needs-dan'], dueDate: '2026-12-10' }),
      node({ id: 'price', text: '🔶 decide pricing tiers', description: 'Option A: flat fee\nOption B: per seat' }),
      node({ id: 'other', text: 'Build the login page' }),
      node({ id: 'decided', text: 'Decide the logo', description: 'Decision (Dan, 01.12.2026): the blue one' }),
      node({ id: 'done', text: 'Decide the host', status: 'done' }),
      node({ id: 'root', text: 'Decide everything', parentId: null }),
    ]);
    expect(out.map((d) => d.nodeId)).toEqual(['legal', 'price', 'brand']);
    expect(out[0]).toEqual({ nodeId: 'legal', title: 'Legal entity', owner: 'Dan', due: '2026-12-10', options: [] });
    expect(out[2].owner).toBe('Rita Meier');
    expect(out[2].options).toEqual(['Navy', 'Harbour']);
    expect(out[1].options).toEqual(['A: flat fee', 'B: per seat']);
    expect(out[1].owner).toBeNull();
  });

  it('reads options from a ProseMirror or HTML description', () => {
    const pm = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Options:' }] },
        { type: 'bulletList', content: [
          { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '- GmbH' }] }] },
        ] },
      ],
    };
    expect(decisionOptions(pm)).toEqual(['GmbH']);
    expect(decisionOptions('<p>Options:</p><ul><li>AG</li><li>GmbH</li></ul>')).toEqual(['AG', 'GmbH']);
    expect(decisionOptions('Just a paragraph.')).toEqual([]);
  });
});
