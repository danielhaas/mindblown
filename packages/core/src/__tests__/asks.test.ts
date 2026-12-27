/**
 * Asks inbox — the pure parts: the collector contract survives parsing,
 * the write plan matches leidang-asks-apply's decision table, the
 * description prepend does not corrupt a ProseMirror doc, and the digest
 * counts what the terminal --digest counts.
 */
import { describe, it, expect } from 'vitest';
import {
  parseAskDocument,
  planAskWrites,
  prependDecision,
  replaceNextStep,
  decisionLine,
  decisionCommentBody,
  obsoleteCommentBody,
  obsoleteLine,
  sortAsks,
  isNoQuestion,
  isVersionOnly,
  countAsks,
  digestAsks,
  formatAskDigest,
} from '../asks.js';
import type { Ask, AskNodeState, AskRow } from '../asks.js';

const DATE = '2026-09-03';

function ask(over: Partial<Ask> = {}): Ask {
  return {
    id: '#6823',
    ticket: 6823,
    requirement: null,
    title: '#6823 Avione Migrationsskript',
    url: 'https://github.com/FulcrumCRM/crm/issues/6823',
    sources: ['tick:decision', 'github:human'],
    question: 'Skip or keep the legacy table? (skip / keep+cleanup)',
    question_author: 'worker',
    options: ['skip', 'keep+cleanup'],
    answerer: 'Dan',
    answerers: ['Dan'],
    hint: 'decision',
    priority: 'P1',
    milestone: null,
    needs_version: false,
    labels: [],
    idle_hours: 30,
    unblocks: { node_id: 'n1n1n1n1-0000', node_title: 'Avione', node_status: 'blocked', claimed_by: null, worker: null, pr: null, pr_state: null },
    moot: false,
    ...over,
  };
}

function row(a: Ask, over: Partial<AskRow> = {}): AskRow {
  return { ask: a, status: 'open', pushedAt: '2026-09-03T10:00:00Z', firstSeenAt: '2026-09-03T10:00:00Z', answer: null, answeredBy: null, answeredAt: null, writes: [], workerPending: false, ...over };
}

describe('parseAskDocument', () => {
  it('accepts a collector document and drops malformed / duplicate items', () => {
    const doc = parseAskDocument({
      meta: { generated_at: '2026-09-03T08:00:00', tick: '20260903T0800Z', map_id: 'm1' },
      items: [ask(), { id: 'dup' }, ask({ id: '#1' }), ask({ id: '#1' }), 'nope'],
    });
    expect(doc).not.toBeNull();
    expect(doc!.items.map((i) => i.id)).toEqual(['#6823', '#1']);
    expect(doc!.meta.tick).toBe('20260903T0800Z');
  });

  it('a fleet-wide document keeps the same id on two maps apart, and the map_id on the item (#479)', () => {
    const doc = parseAskDocument({ items: [ask({ id: '#1', map_id: 'a' }), ask({ id: '#1', map_id: 'b' }), ask({ id: '#1', map_id: 'a' }), ask({ id: '#1' })] });
    expect(doc!.items.map((i) => [i.id, i.map_id])).toEqual([['#1', 'a'], ['#1', 'b'], ['#1', undefined]]);
  });

  it('rejects anything without items[]', () => {
    expect(parseAskDocument({ meta: {} })).toBeNull();
    expect(parseAskDocument(null)).toBeNull();
  });

  it('defaults answerer/hint and tolerates missing unblocks', () => {
    const doc = parseAskDocument({ items: [{ id: 'q:x', question: 'y' }] });
    const a = doc!.items[0];
    expect(a.answerer).toBe('Dan');
    expect(a.hint).toBe('decision');
    expect(a.unblocks.node_id).toBeNull();
    expect(a.options).toEqual([]);
  });
});

describe('decision text', () => {
  it('is the apply script\'s line, on the issue and in the node', () => {
    expect(decisionLine('Dan', 'skip', DATE)).toBe('Decision (Dan, 2026-09-03): skip');
    expect(decisionCommentBody('Dan', 'skip', DATE)).toBe('**Decision (Dan, 2026-09-03): skip**\n\n_via /leidang-asks_');
  });

  it('prepends to a string description and to an empty one', () => {
    expect(prependDecision('old text', 'L')).toBe('**L**\n\nold text');
    expect(prependDecision(null, 'L')).toBe('**L**');
    expect(prependDecision('', 'L')).toBe('**L**');
  });

  it('a step\'s decision takes the place of its next-step lines at the top (#619)', () => {
    const desc = '**Next step (a person): allow it?**\n\n**Next step (a person): older**\n\nBody.\n\n**Next step (a person): further down stays**';
    expect(replaceNextStep(desc, 'D')).toBe('**D**\n\nBody.\n\n**Next step (a person): further down stays**');
    expect(replaceNextStep('**Next step (a person): x**', 'D')).toBe('**D**');
    expect(replaceNextStep(null, 'D')).toBe('**D**');
    const p = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
    const out = replaceNextStep({ type: 'doc', content: [p('Next step (a person): x'), p('Body')] }, 'D') as { content: unknown[] };
    expect(out.content).toEqual([{ type: 'paragraph', content: [{ type: 'text', text: 'D', marks: [{ type: 'bold' }] }] }, p('Body')]);
  });

  it('inserts a bold paragraph into a ProseMirror doc instead of corrupting it', () => {
    const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'old' }] }] };
    const out = prependDecision(doc, 'L') as { type: string; content: unknown[] };
    expect(out.type).toBe('doc');
    expect(out.content).toHaveLength(2);
    expect(out.content[0]).toEqual({ type: 'paragraph', content: [{ type: 'text', text: 'L', marks: [{ type: 'bold' }] }] });
    expect(doc.content).toHaveLength(1); // input untouched
  });
});

describe('planAskWrites — apply\'s decision table', () => {
  const answered = { action: 'answered' as const, decision: 'skip', by: 'Dan' };

  it('ticket + node: comment and requeue', () => {
    const p = planAskWrites(ask(), answered, { status: 'blocked', claimedBySession: null, isDone: false }, DATE);
    expect(p.github).toEqual({ ticket: 6823, body: decisionCommentBody('Dan', 'skip', DATE), milestone: null });
    expect(p.node).toEqual({ nodeId: 'n1n1n1n1-0000', requeue: true, why: expect.stringContaining('todo') });
    expect(p.worker).toBeNull();
    expect(p.skip).toBeNull();
  });

  it('never re-opens a done node, keeps a claimed node\'s status, honours noRequeue', () => {
    expect(planAskWrites(ask(), answered, { status: 'done', claimedBySession: null, isDone: true }, DATE).node!.requeue).toBe(false);
    const claimed = planAskWrites(ask(), answered, { status: 'in_progress', claimedBySession: 'sat3:worker-2', isDone: false }, DATE);
    expect(claimed.node!.requeue).toBe(false);
    expect(claimed.node!.why).toContain('sat3:worker-2');
    expect(planAskWrites(ask(), { ...answered, noRequeue: true }, { status: 'blocked', claimedBySession: null, isDone: false }, DATE).node!.requeue).toBe(false);
  });

  it('falls back to the collector\'s node_status/claimed_by when the node was not looked up', () => {
    const p = planAskWrites(ask({ unblocks: { ...ask().unblocks, node_status: 'done' } }), answered, null, DATE);
    expect(p.node!.requeue).toBe(false);
  });

  it('moot: nothing is written', () => {
    const p = planAskWrites(ask({ moot: true, unblocks: { ...ask().unblocks, worker: 'sat3:worker-1', pr: 6869, pr_state: 'MERGED' } }), answered, null, DATE);
    expect(p.skip).toContain('MERGED');
    expect(p.github).toBeNull();
    expect(p.node).toBeNull();
    expect(p.worker).toBeNull();
  });

  it('milestone only travels when the ticket carried NEEDS-VERSION', () => {
    expect(planAskWrites(ask(), { ...answered, milestone: 'V1.5' }, null, DATE).github!.milestone).toBeNull();
    expect(planAskWrites(ask({ needs_version: true }), { ...answered, milestone: 'V1.5' }, null, DATE).github!.milestone).toBe('V1.5');
  });

  it('a worker question is flagged, not written, and later/delegate write nothing', () => {
    const p = planAskWrites(ask({ unblocks: { ...ask().unblocks, worker: 'sat3:worker-2' } }), answered, null, DATE);
    expect(p.worker).toEqual({ worker: 'sat3:worker-2' });
    expect(planAskWrites(ask(), { action: 'later' }, null, DATE)).toMatchObject({ github: null, node: null, worker: null, skip: expect.stringContaining('deferred') });
    expect(planAskWrites(ask(), { action: 'delegate', delegateTo: 'Rita' }, null, DATE).skip).toContain('Rita');
  });
});

describe('planAskWrites — an option that ends the ticket (option_next)', () => {
  const CLOSE = "I'll test it myself, close";
  const open: AskNodeState = { status: 'blocked', claimedBySession: null, isDone: false };
  const a =ask({ options: [CLOSE, "I'll do it", 'Fleet can do it'], option_next: { [CLOSE]: 'done', "I'll do it": 'mine' } });
  const plan = (decision: string, over: object = {}, node = open) => planAskWrites(a, { action: 'answered', decision, ...over }, node, DATE).node!;

  it('done / mine never requeue; an unmarked option requeues as before', () => {
    expect(plan(CLOSE)).toMatchObject({ requeue: false, next: 'done' });
    expect(plan(`${CLOSE} — on Friday`)).toMatchObject({ requeue: false, next: 'done' });
    expect(plan("I'll do it")).toMatchObject({ requeue: false, next: 'mine' });
    expect(plan('Fleet can do it')).toEqual({ nodeId: 'n1n1n1n1-0000', requeue: true, why: expect.stringContaining('todo') });
  });

  it('closes a claimed ticket too, never touches a done one', () => {
    expect(plan(CLOSE, {}, { ...open, claimedBySession: 'sat3:worker-2' }).next).toBe('done');
    expect(plan(CLOSE, {}, { ...open, status: 'done', isDone: true }).next).toBeUndefined();
  });

  it('an explicit next wins over the option, then noRequeue; the wording alone decides nothing', () => {
    expect(plan(CLOSE, { next: 'fleet' }).requeue).toBe(true);
    expect(plan('Fleet can do it', { next: 'done' }).next).toBe('done');
    expect(plan(CLOSE, { noRequeue: true })).toEqual({ nodeId: 'n1n1n1n1-0000', requeue: false, why: expect.stringContaining('status stays') });
    expect(planAskWrites(ask({ options: [CLOSE] }), { action: 'answered', decision: CLOSE }, open, DATE).node!.requeue).toBe(true);
  });

  it('survives the push; entries for unknown options or follow-ups are dropped', () => {
    const doc = parseAskDocument({ items: [{ ...a, option_next: { [CLOSE]: 'done', "I'll do it": 'close', other: 'done' } }, { ...a, id: '#2', option_next: 'done' }] });
    expect(doc!.items[0].option_next).toEqual({ [CLOSE]: 'done' });
    expect(doc!.items[1]).not.toHaveProperty('option_next');
  });
});

describe('planAskWrites — obsolete', () => {
  const obsolete = { action: 'obsolete' as const, by: 'Rita' };

  it('node: the blocker is cleared, the status never changes — not even an unclaimed one', () => {
    const p = planAskWrites(ask({ ticket: null }), obsolete, { status: 'blocked', claimedBySession: null, isDone: false }, DATE);
    expect(p.node).toEqual({ nodeId: 'n1n1n1n1-0000', requeue: false, why: expect.stringContaining('status stays') });
    expect(p.github).toBeNull();
    expect(p.skip).toBeNull();
    const claimed = planAskWrites(ask({ ticket: null }), obsolete, { status: 'in_progress', claimedBySession: 'sat3:worker-2', isDone: false }, DATE);
    expect(claimed.node!.requeue).toBe(false);
    expect(planAskWrites(ask(), obsolete, { status: 'done', claimedBySession: null, isDone: true }, DATE).node!.requeue).toBe(false);
  });

  it('ticket: «Obsolete — by, date» as the comment, never a milestone', () => {
    const p = planAskWrites(ask({ needs_version: true }), { ...obsolete, milestone: 'V1.5' }, null, DATE);
    expect(p.github).toEqual({ ticket: 6823, body: obsoleteCommentBody('Rita', DATE), milestone: null });
    expect(p.github!.body).toContain(obsoleteLine('Rita', DATE));
    expect(obsoleteLine('Rita', DATE)).toBe(`Obsolete — Rita, ${DATE}`);
  });

  it('worker: flagged for the note, like any worker answer', () => {
    const p = planAskWrites(ask({ unblocks: { ...ask().unblocks, worker: 'sat3:worker-2' } }), obsolete, null, DATE);
    expect(p.worker).toEqual({ worker: 'sat3:worker-2' });
    expect(p.node!.requeue).toBe(false);
  });

  it('moot: the same as the dismiss — nothing written', () => {
    const p = planAskWrites(ask({ moot: true, unblocks: { ...ask().unblocks, worker: 'sat3:worker-1', pr: 6869, pr_state: 'MERGED' } }), obsolete, null, DATE);
    expect(p).toMatchObject({ github: null, node: null, worker: null, skip: expect.stringContaining('moot') });
  });
});

describe('reading', () => {
  it('orders answerer → priority → idle', () => {
    const rows = [
      row(ask({ id: 'r', answerer: 'Rita', priority: 'P0' })),
      row(ask({ id: 'd2', answerer: 'Dan', priority: 'P2', idle_hours: 5 })),
      row(ask({ id: 'd1', answerer: 'Dan', priority: 'P2', idle_hours: 50 })),
      row(ask({ id: 'd0', answerer: 'Dan', priority: null, idle_hours: 999 })),
    ];
    expect(sortAsks(rows).map((r) => r.ask.id)).toEqual(['d1', 'd2', 'd0', 'r']);
  });

  it('folds already-decided / parked-plan and the NEEDS-VERSION-only tickets', () => {
    expect(isNoQuestion(ask({ hint: 'parked-plan' }))).toBe(true);
    expect(isNoQuestion(ask({ hint: 'decision' }))).toBe(false);
    expect(isVersionOnly(ask({ sources: ['github:needs-version'] }))).toBe(true);
    expect(isVersionOnly(ask({ sources: ['github:needs-version', 'tick:map'] }))).toBe(false);
  });

  it('counts by answerer, hint and status', () => {
    const c = countAsks([row(ask()), row(ask({ id: 'x', answerer: 'Rita', hint: 'ops-task' }), { status: 'later' })]);
    expect(c).toEqual({ total: 2, notYet: 0, byAnswerer: { Dan: 1, Rita: 1 }, byHint: { decision: 1, 'ops-task': 1 }, byStatus: { open: 1, later: 1 } });
  });

  it('digest sums a run like --digest', () => {
    const rows: AskRow[] = [
      row(ask(), {
        status: 'answered',
        answeredAt: '2026-09-03T11:00:00Z',
        answer: { action: 'answered', decision: 'skip' },
        writes: [
          { kind: 'gh-comment', target: '#6823', detail: '', done: true },
          { kind: 'mb-put', target: 'n1n1n1n1', detail: 'status → todo', done: true },
        ],
      }),
      row(ask({ id: '#2', ticket: 2 }), { status: 'later', answeredAt: '2026-09-03T11:00:00Z' }),
      row(ask({ id: '#3', ticket: 3 }), { status: 'delegated', answeredAt: '2026-09-03T11:00:00Z', answer: { action: 'delegate', delegateTo: 'Rita' } }),
      row(ask({ id: '#4', ticket: 4 }), { status: 'answered', answeredAt: '2026-09-01T11:00:00Z' }), // before since
      row(ask({ id: '#5', ticket: 5 })),
    ];
    const d = digestAsks(rows, '2026-09-03T00:00:00Z');
    expect(d).toEqual({ answered: 1, later: 1, delegated: 1, tickets: ['#6823'], requeued: ['n1n1n1n1'], delegated_to: ['#3→Rita'], workerPending: [] });
    expect(formatAskDigest(d, '2026-09-03')).toBe('/leidang-asks 2026-09-03: 1 answered, 1 deferred, 1 delegated · tickets #6823 · requeued: n1n1n1n1 · delegated: #3→Rita');
  });
});
