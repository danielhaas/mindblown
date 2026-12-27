import { describe, expect, it } from 'vitest';
import { parsePrDiscussProposal, prDiscussSeed, prDiscussSystemPrompt, type PrSummary } from '../index.js';

const PR = {
  mapId: 'm1',
  nodeId: 'n1',
  ticket: 'CSV export',
  forge: 'github',
  repo: 'o/r',
  number: 12,
  url: 'https://github.com/o/r/pull/12',
  title: 'Add CSV export',
  author: 'fleet-bot',
  worker: null,
  base: 'master',
  head: 'fleet/csv',
  headSha: 'abc1234def5678',
  state: 'open',
  draft: false,
  mergeable: true,
  ci: 'success',
  checks: [],
  reviews: [],
  waits: 'Needs a human merge',
  files: [{ path: 'src/export.ts', additions: 40, deletions: 2 }],
  filesTotal: 1,
  additions: 40,
  deletions: 2,
  risk: null,
  approval: null,
  hold: null,
  readAt: '2026-12-27T10:00:00Z',
} as PrSummary;

describe('Discuss on a PR (Questions 10)', () => {
  it('takes Merge or Leave it, spelled either way, with why', () => {
    expect(parsePrDiscussProposal({ decision: ' merge ', why: 'CI green,\n additive.' })).toEqual({ decision: 'Merge', why: 'CI green, additive.' });
    expect(parsePrDiscussProposal({ decision: 'Leave it', why: 'Not reversible.' })).toEqual({ decision: 'Leave it', why: 'Not reversible.' });
    expect(parsePrDiscussProposal({ decision: 'Squash it', why: 'x' })).toMatch(/decision must be one of: Merge, Leave it/);
    expect(parsePrDiscussProposal({ decision: 'Merge' })).toMatch(/why is required/);
    expect(parsePrDiscussProposal(null)).toMatch(/decision/);
  });

  it('seeds the PR, its review (flagged when of an older head) and whether the person may merge', () => {
    const seed = prDiscussSeed(PR, { tier: 'high', reasons: ['touches the schema'], summary: 'Adds a column.', headSha: 'fff0000' }, { mapName: 'Shop', canMerge: false });
    for (const t of ['PR #12 in o/r on the map "Shop"', 'Title: Add CSV export', 'CI: success', 'src/export.ts +40 −2', 'Merge-risk review (of an older head — the code changed since): high', '  - touches the schema', 'Adds a column.', 'may NOT merge'])
      expect(seed).toContain(t);
    expect(prDiscussSeed(PR, null, { mapName: 'Shop', canMerge: true })).toContain('Merge-risk review: none yet.');
    expect(prDiscussSystemPrompt(seed)).toContain(`<pr>\n${seed}\n</pr>`);
  });
});
