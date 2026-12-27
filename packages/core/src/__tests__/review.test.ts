/** Review steps (Delegate 3/3): which steps are reviews, their three sections, their answers, and the wait for a correction. */
import { describe, expect, it } from 'vitest';
import {
  buildAskReview,
  buildStepAsk,
  correctionDecision,
  correctionTicket,
  derivedAnswerPreview,
  discussSystemPrompt,
  dispatchHold,
  isReviewStep,
  parseDiscussProposal,
  parseReviewSections,
  reviewAnswer,
  stepWaitingFor,
  type Node,
} from '../index.js';

const node = (id: string, over: Partial<Node> = {}): Node =>
  ({ id, text: id, parentId: null, childrenIds: [], tags: [], status: 'todo', percentComplete: 0, dependencies: [], externalLinks: [], description: null, deletedAt: null, blockedReason: null, approval: { state: 'approved', merge: 'auto', by: null, at: '' }, ...over }) as unknown as Node;
const isDone = (s: string | null) => s === 'done';
const mapOf = (...ns: Node[]) => new Map(ns.map((n) => [n.id, n]));

describe('which steps are reviews', () => {
  it('review and parts-plan, whatever the case; nothing else', () => {
    expect(isReviewStep({ tags: ['needs-human', 'Review'] })).toBe(true);
    expect(isReviewStep({ tags: ['parts-plan'] })).toBe(true);
    expect(isReviewStep({ tags: ['needs-human', 'reviewed'] })).toBe(false);
    expect(isReviewStep({})).toBe(false);
  });
  it('only a review row carries the sections and Confirm / Correction', () => {
    expect(buildStepAsk(node('a', { tags: ['needs-human', 'review'], description: 'Your idea: a lamp' }), 'm')).toMatchObject({ options: ['Confirm', 'Correction'], review: { idea: 'a lamp', source: 'text' } });
    const plain = buildStepAsk(node('b', { tags: ['needs-human'], description: 'Your idea: a lamp' }), 'm');
    expect(plain.options).toEqual(['Done', 'Fleet can do it']);
    expect(plain.review).toBeUndefined();
  });
});

describe('the sections of a description', () => {
  const all = { idea: 'A lamp that dims.', built: 'A dimmer.\n\n- three steps', tested: 'On the bench.' };
  it.each([
    ['headings', '**Decision (Kim, 2026-12-01): go**\n\n## Your idea\nA lamp that dims.\n\n## What we built\nA dimmer.\n\n- three steps\n\n### How it was tested\nOn the bench.\n\n## Links\nnone'],
    ['bold labels', 'Intro.\n\n**Your idea:** A lamp that dims.\n\n**What we built**\nA dimmer.\n\n- three steps\n\n**How it was tested**: On the bench.\n\n**Links**\nnone'],
    ['plain labels', 'Your idea: A lamp that dims.\nWhat we built:\nA dimmer.\n\n- three steps\nHow it was tested\nOn the bench.'],
  ])('%s', (_name, text) => expect(parseReviewSections(text)).toEqual(all));
  it('a rich-text description', () => {
    const p = (type: string, text: string) => ({ type, content: [{ type: 'text', text }] });
    expect(parseReviewSections({ type: 'doc', content: [p('heading', 'Your idea'), p('paragraph', 'A lamp that dims.'), p('heading', 'What was built'), p('paragraph', 'A dimmer.')] })).toEqual({ idea: 'A lamp that dims.', built: 'A dimmer.', tested: null });
  });
  it('a deeper heading stays inside its section', () => {
    expect(parseReviewSections('## What we built\n### Case\nPrinted.')?.built).toBe('### Case\nPrinted.');
  });
  it('a sentence that starts like a label is no section; an empty label neither', () => {
    expect(parseReviewSections('The idea was to dim the lamp.\nWhat we built is in the shed.')).toBeNull();
    expect(parseReviewSections('## Your idea\n\n## What we built\n')).toBeNull();
    expect(parseReviewSections(null)).toBeNull();
  });
  it('own sections win over a draft; a draft over the bare text; else the text', () => {
    const draft = { idea: 'x', built: null, tested: null };
    expect(buildAskReview('Your idea: a lamp', draft)).toEqual({ idea: 'a lamp', built: null, tested: null, source: 'text', text: null });
    expect(buildAskReview('We made a lamp.', draft)).toEqual({ ...draft, source: 'ai', text: 'We made a lamp.' });
    expect(buildAskReview('We made a lamp.', { idea: null, built: null, tested: null })).toEqual({ idea: null, built: null, tested: null, source: null, text: 'We made a lamp.' });
  });
});

describe('the answers', () => {
  it('Confirm (or Done) and Correction; other text is neither', () => {
    expect(reviewAnswer('Confirm')).toEqual({ kind: 'confirm', note: '' });
    expect(reviewAnswer('done — looks right')).toEqual({ kind: 'confirm', note: 'looks right' });
    expect(reviewAnswer(correctionDecision(' It must be red.\nNot blue. '))).toEqual({ kind: 'correction', text: 'It must be red.\nNot blue.' });
    expect(reviewAnswer('Correct, all good')).toBeNull();
    expect(reviewAnswer('Correction needed for the lid')).toBeNull();
  });
  it('the ticket: first line as title, whole text and what was reviewed as brief', () => {
    const t = correctionTicket({ text: 'Check the lamp', description: '## Your idea\nDims.\n## What we built\nA switch.' }, `${'long '.repeat(30)}\nsecond line`, 'Kim');
    expect(t.text.length).toBeLessThanOrEqual('Correction: '.length + 80);
    expect(t.description).toContain('second line');
    expect(t.description).toContain('Kim asked for this when reviewing "Check the lamp".');
    expect(t.description).toContain('## What was built\nA switch.');
  });
  it('the preview says what each writes', () => {
    const ask = buildStepAsk(node('a', { tags: ['needs-human', 'review'] }), 'm');
    expect(derivedAnswerPreview(ask, 'Confirm')![0]).toContain('Confirmed');
    expect(derivedAnswerPreview(ask, 'Correction: red')![0]).toContain('credited to you');
  });
  it('Discuss proposes only what a review takes', () => {
    const ask = buildStepAsk(node('a', { tags: ['needs-human', 'review'] }), 'm');
    expect(parseDiscussProposal({ decision: 'confirm', why: 'same' }, ask)).toMatchObject({ decision: 'Confirm', next: null });
    expect(parseDiscussProposal({ decision: 'Correction — make it red', why: 'colour' }, ask)).toMatchObject({ decision: 'Correction: make it red' });
    expect(parseDiscussProposal({ decision: 'Fleet can do it', why: 'x' }, ask)).toContain('review');
    expect(parseDiscussProposal({ decision: 'Correction', why: 'x' }, ask)).toContain('what is wrong');
    expect(discussSystemPrompt('s', { canRecheck: false, step: true, review: true })).toContain('review what was built');
  });
});

describe('a correction under a review', () => {
  const review = (over: Partial<Node> = {}) => node('r', { tags: ['needs-human', 'review'], childrenIds: ['c'], ...over });
  const child = (over: Partial<Node> = {}) => node('c', { parentId: 'r', tags: ['correction'], ...over });
  const waits = (r: Node, c: Node) => stepWaitingFor(r, mapOf(r, c), isDone);

  it('the review waits for it until it is done, rejected or deleted', () => {
    expect(waits(review(), child())).toEqual([{ nodeId: 'c', title: 'c', mapId: null, correction: true }]);
    expect(waits(review(), child({ status: 'done' }))).toEqual([]);
    expect(waits(review(), child({ approval: { state: 'rejected' } as Node['approval'] }))).toEqual([]);
    expect(waits(review(), child({ deletedAt: '2026-12-01' }))).toEqual([]);
  });
  it('another child, or a correction under a plain step, is not waited for', () => {
    expect(waits(review(), child({ tags: [] }))).toEqual([]);
    expect(waits(review({ tags: ['needs-human'] }), child())).toEqual([]);
  });
  it("the review's own skip tag does not keep the fleet from the correction or what is below it", () => {
    const hold = (n: Node, ...above: Node[]) => dispatchHold(n, { nodeMap: mapOf(n, ...above), isDone });
    expect(hold(child(), review())).toBeNull();
    expect(hold(node('g', { parentId: 'c' }), child(), review())).toBeNull();
    // Every other hold stands: another child, a plain step, a blocker, a missing approval.
    expect(hold(child({ tags: [] }), review())?.tag).toBe('needs-human');
    expect(hold(child(), review({ tags: ['needs-human'] }))?.tag).toBe('needs-human');
    expect(hold(child(), review({ blockedReason: 'waits' }))?.blockedReason).toBe('waits');
    expect(hold(child({ approval: { state: 'proposed' } as Node['approval'] }), review())?.approval).toBe('proposed');
  });
});
