import { describe, expect, it } from 'vitest';
import { isStatusQuestion, matchStatusNodes, renderStatusContext, statusLabel, statusQueryTerms, type StatusNode } from '../statusAsk.js';
import { parseShowcaseAnswer, shouldAddAnswerToDocs } from '../showcaseAsk.js';

const node = (id: string, text: string, parentId: string | null = 'root', status: string | null = 'done', progress: number | null = 100, updatedAt = '2026-10-03T10:00:00Z'): StatusNode => ({
  id,
  parentId,
  text,
  status,
  progress,
  updatedAt,
});

const MAP: StatusNode[] = [
  node('root', 'Shop', null),
  node('exp', 'CSV exports'),
  node('e1', 'Invoice export: one row per line item', 'exp'),
  node('e2', 'Export scheduler: nightly runs', 'exp', 'in_progress', 40, '2026-12-01T10:00:00Z'),
  node('l1', 'Login rework: passkeys'),
  node('l2', 'Login rework: session timeout setting', 'root', null, 0),
  node('x1', 'Checkout detection of duplicate orders'),
  node('x2', 'Checkout export of receipts'),
  node('x3', 'Detection of stale carts'),
];

describe('isStatusQuestion (#817)', () => {
  it('a question about where the work stands', () => {
    for (const q of [
      'can you tell me the status of the login rework',
      'How far is the export scheduler?',
      'Is the invoice export done?',
      'when will passkeys ship?',
      "what's left on checkout?",
      'Wie weit ist der Export?',
      'Ist das Login fertig?',
    ]) expect(isStatusQuestion(q), q).toBe(true);
  });

  it('not a question about how the product works, nor a bare follow-up', () => {
    for (const q of [
      'How does the invoice export work?',
      'explain more',
      'What is a passkey here?',
      'Which file handles checkout?',
      'How is authentication implemented?',
      'When does the scheduler recompute rollups?',
      'When is a node marked at risk?',
      'How is progress rolled up to parents?',
      'How is the status of a node derived?',
      'How does the timeline view work?',
      'Why is the export not working?',
    ]) expect(isStatusQuestion(q), q).toBe(false);
  });
});

describe('matchStatusNodes (#817)', () => {
  it('the words that name the work: stop words and status words out', () => {
    expect(statusQueryTerms('Can you tell me the status of the login rework?')).toEqual(['login', 'rework']);
    expect(statusQueryTerms('status of ' + Array.from({ length: 300 }, (_, i) => `word${i}`).join(' '))).toHaveLength(12);
  });

  it('the rare word that names the work outweighs a common one; parents count at half weight; the root never matches', () => {
    const ids = matchStatusNodes('status of the export scheduler', MAP).map((m) => m.node.id);
    expect(ids[0]).toBe('e2');
    expect(ids).toContain('e1');
    expect(ids).not.toContain('root');
    expect(ids).not.toContain('l1');
  });

  it('a semantic match adds to the score — a ticket the words miss can still come up', () => {
    const ids = matchStatusNodes('status of the sign-in changes', MAP, [{ nodeId: 'l1', score: 0.8 }]).map((m) => m.node.id);
    expect(ids[0]).toBe('l1');
    // A loose semantic neighbour never outranks the words that name the work.
    const words = matchStatusNodes('status of the export scheduler', MAP, [{ nodeId: 'l1', score: 0.55 }, { nodeId: 'x3', score: 0.75 }]).map((m) => m.node.id);
    expect(words[0]).toBe('e2');
    expect(words).not.toContain('l1');
  });

  it('renders each ticket as a link with its path, status, progress and date', () => {
    const text = renderStatusContext('m1', matchStatusNodes('status of the export scheduler', MAP));
    expect(text).toContain('- [Export scheduler: nightly runs](/?map=m1&node=e2) (under CSV exports) — in progress, 40%, last changed 2026-12-01');
    expect(renderStatusContext('m1', [])).toMatch(/No ticket/);
  });

  it('statusLabel: the node\'s own status, else from its progress', () => {
    expect(statusLabel({ status: 'in_review', progress: 50 })).toBe('in review');
    expect(statusLabel({ status: null, progress: 100 })).toBe('done');
    expect(statusLabel({ status: null, progress: 20 })).toBe('in progress');
    expect(statusLabel({ status: null, progress: null })).toBe('not started');
  });
});

describe('status answers and the wiki (#817)', () => {
  const answer = '**Partly done** — the scheduler is open.\n- [Export scheduler](/?map=m1&node=e2) — in progress\n\nSources: the map\nTopic: What is the export scheduler and how does it work?';

  it('"Sources: the map" is a map source; the Topic line is read and left out of the body', () => {
    const p = parseShowcaseAnswer(answer, []);
    expect(p.sources).toEqual([{ kind: 'map' }]);
    expect(p.topic).toBe('What is the export scheduler and how does it work?');
    expect(p.body).not.toContain('Topic:');
    expect(p.body).not.toContain('Sources:');
  });

  it('the status never goes into the docs — what the work IS does, on its Topic, when no doc covers it', () => {
    expect(shouldAddAnswerToDocs(answer, 'answered', [], { statusQuestion: true })).toBe(true);
    const noTopic = answer.replace(/\nTopic:.*$/, '');
    expect(shouldAddAnswerToDocs(noTopic, 'answered', [], { statusQuestion: true })).toBe(false);
    const covered = noTopic.replace('Sources: the map', 'Covered by the docs: docs/exports.md § Scheduler\nSources: the map; docs/exports.md');
    expect(shouldAddAnswerToDocs(covered, 'answered', [], { statusQuestion: true })).toBe(false);
  });

  it('a "- Topic:" bullet in the body is body text, not the topic', () => {
    const p = parseShowcaseAnswer('Covers:\n- Topic: retries\n\nSources: lib/q.ts', []);
    expect(p.topic).toBeNull();
    expect(p.body).toContain('- Topic: retries');
  });

  it('a follow-up\'s Topic line restates it for the docs', () => {
    const p = parseShowcaseAnswer('It runs nightly from cron.\n\nSources: lib/scheduler.ts\nTopic: How does the export scheduler run?', []);
    expect(p.topic).toBe('How does the export scheduler run?');
    expect(p.sources).toEqual([{ kind: 'file', path: 'lib/scheduler.ts', section: null }]);
  });
});
