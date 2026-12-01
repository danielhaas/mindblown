import { describe, it, expect } from 'vitest';
import { waitLabel, NO_CI_GRACE_MS } from '../prMerge.js';

describe('waitLabel — no CI yet vs no CI at all (#750)', () => {
  const now = new Date('2026-12-01T06:20:00Z');
  const ago = (min: number) => new Date(now.getTime() - min * 60_000).toISOString();
  const pr = { draft: false, mergeable: true };

  it('no checks within the grace of the push waits on CI, not a person', () => {
    expect(waitLabel({ ...pr, headSince: ago(1) }, 'none', now)).toBeNull();
  });

  it('no checks after the grace is "No CI"', () => {
    expect(NO_CI_GRACE_MS).toBe(10 * 60_000);
    expect(waitLabel({ ...pr, headSince: ago(11) }, 'none', now)).toBe('No CI');
  });

  it('a mirror without headSince (older rows) is "No CI" as before', () => {
    expect(waitLabel(pr, 'none', now)).toBe('No CI');
    expect(waitLabel({ ...pr, headSince: null }, 'none', now)).toBe('No CI');
  });

  it('the grace touches only "none": a conflict, red CI and green CI read as before', () => {
    expect(waitLabel({ ...pr, mergeable: false, headSince: ago(1) }, 'none', now)).toBe('Merge conflict');
    expect(waitLabel({ ...pr, headSince: ago(1) }, 'failure', now)).toBe('CI red');
    expect(waitLabel({ ...pr, headSince: ago(1) }, 'success', now)).toBe('Needs a human merge');
  });
});
