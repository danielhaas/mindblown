import { describe, it, expect } from 'vitest';
import { groupWaitingDocChanges, waitingDocFixLabel } from '../askDocs.js';
import { isOpenProposal, isWaitingProposal } from '../proposals.js';

describe('groupWaitingDocChanges', () => {
  it('one group per PR, oldest PR first; changes without a PR are left out', () => {
    const c = (id: string, pr: number | null, createdAt: string) => ({ id, pr: pr === null ? null : { number: pr, url: `u${pr}` }, createdAt });
    const groups = groupWaitingDocChanges([c('a', 6, '2026-12-02T00:00:00Z'), c('b', 3, '2026-12-03T00:00:00Z'), c('c', 6, '2026-12-01T00:00:00Z'), c('d', null, '2026-11-01T00:00:00Z')]);
    expect(groups.map((g) => [g.pr.number, g.changes.map((x) => x.id)])).toEqual([
      [6, ['a', 'c']],
      [3, ['b']],
    ]);
  });

  it('the wiki marker names the PR', () => {
    expect(waitingDocFixLabel({ number: 4 })).toBe('A fix is waiting · PR #4');
  });
});

describe('isWaitingProposal — the one "open" count', () => {
  it('only a proposal waiting for a decision; accepted and in-progress ones are open work, not waiting', () => {
    expect(isWaitingProposal({ stage: 'proposed' })).toBe(true);
    for (const stage of ['accepted', 'in_progress', 'declined', 'merged', 'done'] as const) expect(isWaitingProposal({ stage })).toBe(false);
    expect(isOpenProposal({ stage: 'accepted' })).toBe(true);
  });
});
