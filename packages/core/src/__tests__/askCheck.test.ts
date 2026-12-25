import { describe, it, expect } from 'vitest';
import { askCheckFingerprint, askCheckLines, askCheckStale, currentAskCheck, mootFromHint, parseAskCheckInput, type AskCheck } from '../askCheck.js';

const NOW = new Date('2026-12-25T12:00:00.000Z');
const check = (over: Partial<AskCheck> = {}): AskCheck => ({
  verdict: 'recommend', recommendation: 'keep', reason: 'It is used.', evidence: [], checkedAt: '2026-12-25T10:00:00.000Z', checkedBy: 'check pass', stale: null, ...over,
});

describe('parseAskCheckInput', () => {
  it('takes an option (spelled as the option) or free text, with one-line evidence', () => {
    expect(parseAskCheckInput({ recommendation: ' KEEP ', reason: 'It is\n used.', evidence: ['support1:  live', ' '], checkedAt: '2026-12-25T10:00:00Z', checkedBy: 'check pass' }, ['skip', 'Keep'], NOW)).toEqual({
      verdict: 'recommend', recommendation: 'Keep', reason: 'It is used.', evidence: ['support1: live'], checkedAt: '2026-12-25T10:00:00.000Z', checkedBy: 'check pass',
    });
    expect(parseAskCheckInput({ recommendation: 'Ask Rita', reason: 'r' }, ['skip'], NOW)).toMatchObject({ recommendation: 'Ask Rita', checkedAt: NOW.toISOString(), checkedBy: null });
  });

  it('moot has no recommendation; a time ahead of now is now', () => {
    expect(parseAskCheckInput({ moot: true, reason: 'Merged.', checkedAt: '2027-01-01T00:00:00Z' }, [], NOW)).toMatchObject({ verdict: 'moot', recommendation: null, checkedAt: NOW.toISOString() });
  });

  it.each([
    [{ reason: 'r' }, /either/],
    [{ recommendation: 'a', moot: true, reason: 'r' }, /either/],
    [{ recommendation: 'a' }, /reason is required/],
    [{ recommendation: 'a', reason: 'x'.repeat(601) }, /reason is over/],
    [{ recommendation: 'a', reason: 'r', evidence: 'x' }, /list of strings/],
    [{ recommendation: 'a', reason: 'r', evidence: Array(11).fill('x') }, /over 10/],
    [{ recommendation: 'a', reason: 'r', checkedAt: 'yesterday' }, /ISO 8601/],
    [null, /either/],
  ])('refuses %j', (input, why) => {
    expect(parseAskCheckInput(input, [], NOW)).toMatch(why);
  });
});

describe('staleness', () => {
  it('the ask changed, or older than 24 h', () => {
    expect(askCheckStale('2026-12-25T10:00:00Z', false, NOW)).toBeNull();
    expect(askCheckStale('2026-12-24T11:59:00Z', false, NOW)).toBe('old');
    expect(askCheckStale('2026-12-25T10:00:00Z', true, NOW)).toBe('changed');
  });

  it('a waiting time counting up is no change; other wording or options are', () => {
    const f = (question: string, options = ['a']) => askCheckFingerprint({ question, options });
    expect(f('[idle 30h] Which?')).toBe(f('[idle 31h] Which?'));
    expect(f('No change for 3 days. Done?')).toBe(f('No change for 4 days. Done?'));
    expect(f('Which?')).not.toBe(f('Which one?'));
    expect(f('Which?')).not.toBe(f('Which?', ['a', 'b']));
  });
});

describe('which check shows', () => {
  const daily = mootFromHint({ reason: 'Merged.', provider: 'anthropic', checkedAt: '2026-12-25T09:00:00.000Z' }, NOW);
  it('the newer one — unless the ask moved past the written one', () => {
    expect(daily).toMatchObject({ verdict: 'moot', checkedBy: 'AI check (Claude)', stale: null });
    expect(currentAskCheck(check(), daily)?.verdict).toBe('recommend');
    expect(currentAskCheck(check({ checkedAt: '2026-12-25T08:00:00.000Z' }), daily)?.verdict).toBe('moot');
    expect(currentAskCheck(check({ stale: 'changed' }), daily)?.verdict).toBe('moot');
    expect(currentAskCheck(check({ stale: 'changed' }), null)?.stale).toBe('changed');
    expect(currentAskCheck(null, null)).toBeNull();
  });
});

it('prints as lines, stale spelled out', () => {
  expect(askCheckLines(check({ evidence: ['a: 1', 'b: 2'], stale: 'old' }))).toEqual([
    'Recommendation (AI suggestion): keep — It is used.',
    'Evidence: a: 1 · b: 2',
    'Checked 2026-12-25 10:00 UTC by check pass · STALE: older than 24 h',
  ]);
});
