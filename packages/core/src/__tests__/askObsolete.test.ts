import { describe, it, expect } from 'vitest';
import type { Ask, AskRow } from '../asks.js';
import {
  isReplacedAnswer,
  replacedAnswer,
  replacedAsks,
  replacedLine,
  sameQuestionSlot,
  sanitizeObsoleteVerdict,
} from '../askObsolete.js';
import { askCheckTime, mootFromHint } from '../askCheck.js';
import { askSlackItems, slackItemMessage } from '../slack.js';

const NODE = '11111111-2222-3333-4444-555555555555';
const MAP = 'map-1';

function row(id: string, over: Partial<Ask> = {}, firstSeenAt = '2026-12-09T10:00:00.000Z', extra: Partial<AskRow> = {}): AskRow {
  const ask: Ask = {
    id, ticket: null, requirement: null, title: 'T', url: null, sources: ['fleet-worker'], question: 'Which?', question_author: null,
    options: [], answerer: 'Dan', hint: 'decision', priority: null, milestone: null, needs_version: false, idle_hours: null, moot: false,
    unblocks: { node_id: NODE, node_title: null, node_status: null, claimed_by: null, worker: null, pr: null, pr_state: null },
    ...over,
  };
  return { ask, mapId: MAP, status: 'open', pushedAt: firstSeenAt, firstSeenAt, answer: null, answeredBy: null, answeredAt: null, writes: [], workerPending: false, ...extra };
}

const LATER = '2026-12-10T10:00:00.000Z';

describe('replacedAsks', () => {
  it('a newer ask of the same ticket and source replaces the older one', () => {
    const old = row('fleet-a');
    const now = row('fleet-b', {}, LATER);
    expect(replacedAsks([old, now])).toEqual([{ older: old, newer: now }]);
  });

  it('the same forge ticket counts as the same ticket when one side names no node', () => {
    const noNode = { node_id: null, node_title: null, node_status: null, claimed_by: null, worker: null, pr: null, pr_state: null };
    const old = row('t-1', { sources: ['github'], ticket: 12, unblocks: noNode });
    const now = row('t-2', { sources: ['github'], ticket: 12 }, LATER);
    expect(replacedAsks([old, now]).map((x) => x.older.ask.id)).toEqual(['t-1']);
  });

  it('same forge ticket on two different nodes: both stay open (a split-off, an epic issue)', () => {
    const other = { ...row('x').ask.unblocks, node_id: 'node-b' };
    const old = row('fleet-a', { ticket: 12, unblocks: other });
    const now = row('fleet-b', { ticket: 12 }, LATER);
    expect(sameQuestionSlot(old, now)).toBe(false);
    expect(replacedAsks([old, now])).toEqual([]);
    const c1 = row('node:1111', { sources: ['github'], ticket: 12, unblocks: other });
    const c2 = row('node:2222', { sources: ['github'], ticket: 12 }, LATER);
    expect(replacedAsks([c1, c2])).toEqual([]);
  });

  it('a different source on the same ticket stays: worker vs collector', () => {
    expect(replacedAsks([row('fleet-a'), row('collector-b', { sources: ['pending-notes'] }, LATER)])).toEqual([]);
  });

  it('different collector sources on one node both stay open: a node blocker item and a rollup worker item', () => {
    const blocker = row('node:11111111', { sources: ['github', 'pending-notes'], ticket: 12 });
    const worker = row('q:Which build?', { sources: ['rollup:host-a'], ticket: 12 }, LATER);
    expect(sameQuestionSlot(blocker, worker)).toBe(false);
    expect(replacedAsks([blocker, worker])).toEqual([]);
    expect(replacedAsks([row('a', { sources: ['pending-notes'] }), row('b', { sources: ['github'] }, LATER)])).toEqual([]);
    // The same sources, in any order, are one source.
    const again = row('node:22222222', { sources: ['pending-notes', 'github'], ticket: 12 }, LATER);
    expect(replacedAsks([blocker, again])).toEqual([{ older: blocker, newer: again }]);
  });

  it('derived rows: a blocker question and a step on the same ticket are different questions; the same kind replaces', () => {
    const blocker = row(`blocker-${NODE}`, { sources: [] });
    const step = row(`step-${NODE}`, { sources: [] }, LATER);
    expect(sameQuestionSlot(blocker, step)).toBe(false);
    expect(replacedAsks([blocker, step])).toEqual([]);
    // Gate rows: one per map, the fingerprint changes — the newer replaces the older.
    const g1 = row(`gate-${NODE}-aaaa`, { sources: [] });
    const g2 = row(`gate-${NODE}-bbbb`, { sources: [] }, LATER);
    expect(replacedAsks([g1, g2])).toEqual([{ older: g1, newer: g2 }]);
    // A derived row never replaces a pushed one (different source).
    expect(replacedAsks([row('fleet-a'), blocker])).toEqual([]);
  });

  it('only open rows, only strictly newer, only from fresh rows; another map or ticket stays', () => {
    const old = row('fleet-a');
    expect(replacedAsks([{ ...old, status: 'answered' }, row('fleet-b', {}, LATER)])).toEqual([]);
    expect(replacedAsks([old, row('fleet-b')])).toEqual([]); // appeared together
    expect(replacedAsks([old, row('fleet-b', {}, LATER)], (r) => r.ask.id === 'fleet-a')).toEqual([]);
    expect(replacedAsks([old, { ...row('fleet-b', {}, LATER), mapId: 'map-2' }])).toEqual([]);
    const otherNode = { ...old.ask.unblocks, node_id: 'other' };
    expect(replacedAsks([old, row('fleet-b', { unblocks: otherNode }, LATER)])).toEqual([]);
  });
});

describe('the replaced answer', () => {
  it('is an Obsolete answer by MindBlown with the replaced line', () => {
    const a = replacedAnswer('fleet-b', '2026-12-10');
    expect(a).toEqual({ action: 'obsolete', by: 'MindBlown', decision: 'Replaced by a newer question — 2026-12-10', replacedBy: 'fleet-b' });
    expect(replacedLine('2026-12-10')).toBe('Replaced by a newer question — 2026-12-10');
    expect(isReplacedAnswer(a)).toBe(true);
    expect(isReplacedAnswer({ action: 'obsolete' })).toBe(false);
    expect(isReplacedAnswer({ action: 'answered', replacedBy: 'x' })).toBe(false);
  });
});

describe('the AI check verdict', () => {
  it('sanitizes the model reply', () => {
    expect(sanitizeObsoleteVerdict({ verdict: 'probably obsolete', reason: ' PR  merged ' })).toEqual({ verdict: 'probably_obsolete', reason: 'PR merged' });
    expect(sanitizeObsoleteVerdict({ verdict: 'Relevant' })).toEqual({ verdict: 'relevant', reason: '' });
    expect(sanitizeObsoleteVerdict({ verdict: 'close it' })).toBeNull();
    expect(sanitizeObsoleteVerdict(null)).toBeNull();
  });

  it('the badge is a context line next to the buttons (Obsolete among them) in Slack', () => {
    const r = row('fleet-a', {}, undefined, { check: mootFromHint({ reason: 'The PR merged.', provider: 'ollama', checkedAt: LATER }, new Date(LATER)) });
    const [item] = askSlackItems([r], new Map([[MAP, 'Navy']]), { id: 'f', name: 'F' }, 'Dan', 'http://x');
    expect(item.obsoleteHint).toBe(`Probably obsolete: The PR merged. (checked ${askCheckTime(LATER)})`);
    const msg = slackItemMessage(item, { interactive: true }) as { blocks: Array<{ type: string; elements?: Array<{ text?: string; action_id?: string }> }> };
    const types = msg.blocks.map((b) => b.type);
    expect(types).toEqual(['section', 'actions', 'context']);
    expect(msg.blocks[1].elements!.some((e) => e.action_id === 'mb_ask_obsolete')).toBe(true);
    expect(msg.blocks[2].elements![0].text).toContain('Probably obsolete: The PR merged.');
    // No badge: no context line.
    const [plain] = askSlackItems([row('fleet-a')], new Map([[MAP, 'Navy']]), { id: 'f', name: 'F' }, 'Dan', 'http://x');
    expect((slackItemMessage(plain, { interactive: true }) as { blocks: Array<{ type: string }> }).blocks.map((b) => b.type)).toEqual(['section', 'actions']);
  });
});
