import { describe, expect, it } from 'vitest';
import type { DocDriftDocResult, DocDriftRun } from '../docDrift.js';
import { wikiCheckedLine, wikiDriftReason, wikiFreshness } from '../wikiFreshness.js';

const result = (path: string, outcome: DocDriftDocResult['outcome'], extra: Partial<DocDriftDocResult> = {}): DocDriftDocResult => ({
  path,
  sha: outcome === 'clean' || outcome === 'stale' ? `sha-${path}` : null,
  outcome,
  contradictions: [],
  nodeId: null,
  note: null,
  ...extra,
});

const run = (ranAt: string, docs: DocDriftDocResult[]): DocDriftRun => ({
  id: `run-${ranAt}`,
  mapId: 'm1',
  ranAt,
  trigger: 'schedule',
  provider: 'claude',
  docsTotal: docs.length,
  docs,
  showcase: [],
  tokensUsed: 0,
  error: null,
});

const clerk = { claim: 'Sign-in uses Clerk', actual: 'Keycloak', evidence: [{ path: 'src/auth.ts', line: 3, detail: 'Keycloak client' }] };

describe('wikiFreshness', () => {
  const pages = [
    { path: 'README.md', sha: 'sha-README.md' },
    { path: 'docs/api.md', sha: 'sha-docs/api.md' },
    { path: 'docs/never.md', sha: 'sha-docs/never.md' },
  ];

  it('flags a page whose latest check was stale, with the reason, its ticket and when it was checked', () => {
    const runs = [run('2026-11-20T10:00:00.000Z', [result('README.md', 'stale', { contradictions: [clerk], nodeId: 'n1' }), result('docs/api.md', 'clean')])];
    const f = wikiFreshness(runs, pages);
    expect(f.get('README.md')).toEqual({ status: 'flagged', checkedAt: '2026-11-20T10:00:00.000Z', commit: null, reason: 'says Sign-in uses Clerk; the code: Keycloak', nodeId: 'n1' });
    expect(f.get('docs/api.md')).toEqual({ status: 'checked', checkedAt: '2026-11-20T10:00:00.000Z', commit: null });
    expect(f.has('docs/never.md')).toBe(false);
  });

  it("takes the reason from the sweep ticket's title when the map has it", () => {
    const runs = [run('2026-11-20T10:00:00.000Z', [result('README.md', 'stale', { contradictions: [clerk], nodeId: 'n1' })])];
    const f = wikiFreshness(runs, pages, (id) => (id === 'n1' ? 'Docs: README.md describes Clerk; the code uses Keycloak' : null));
    expect(f.get('README.md')).toMatchObject({ status: 'flagged', reason: 'describes Clerk; the code uses Keycloak' });
  });

  it('keeps the flag while the ticket is open — the later run did not check it, the finding is the earlier one', () => {
    const runs = [
      run('2026-11-27T10:00:00.000Z', [result('README.md', 'open', { nodeId: 'n1' })]),
      run('2026-11-20T10:00:00.000Z', [result('README.md', 'stale', { contradictions: [clerk], nodeId: 'n1' })]),
    ];
    expect(wikiFreshness(runs, pages).get('README.md')).toMatchObject({ status: 'flagged', checkedAt: '2026-11-20T10:00:00.000Z', nodeId: 'n1' });
  });

  it('does not flag a page edited after the finding (its blob sha moved)', () => {
    const runs = [run('2026-11-20T10:00:00.000Z', [result('README.md', 'stale', { contradictions: [clerk], nodeId: 'n1' })])];
    const f = wikiFreshness(runs, [{ path: 'README.md', sha: 'sha-after-the-fix' }]);
    expect(f.get('README.md')).toEqual({ status: 'edited', checkedAt: '2026-11-20T10:00:00.000Z', commit: null });
  });

  it('nor one edited while its ticket is still open', () => {
    const runs = [
      run('2026-11-27T10:00:00.000Z', [result('README.md', 'open', { nodeId: 'n1' })]),
      run('2026-11-20T10:00:00.000Z', [result('README.md', 'stale', { contradictions: [clerk], nodeId: 'n1' })]),
    ];
    expect(wikiFreshness(runs, [{ path: 'README.md', sha: 'sha-after-the-fix' }]).get('README.md')?.status).toBe('edited');
  });

  it('a newer clean check clears an older finding; skipped and failed checks say nothing', () => {
    const runs = [
      run('2026-11-20T10:00:00.000Z', [result('README.md', 'stale', { contradictions: [clerk], nodeId: 'n1' }), result('docs/api.md', 'clean')]),
      run('2026-12-01T10:00:00.000Z', [result('README.md', 'clean'), result('docs/api.md', 'skipped')]),
      run('2026-11-27T10:00:00.000Z', [result('docs/api.md', 'error', { note: 'timeout' })]),
    ];
    const f = wikiFreshness(runs, pages);
    expect(f.get('README.md')).toEqual({ status: 'checked', checkedAt: '2026-12-01T10:00:00.000Z', commit: null });
    expect(f.get('docs/api.md')).toEqual({ status: 'checked', checkedAt: '2026-11-20T10:00:00.000Z', commit: null });
  });

  it('a page the runs only skipped is absent', () => {
    const runs = [run('2026-11-20T10:00:00.000Z', [result('docs/never.md', 'skipped')])];
    expect(wikiFreshness(runs, pages).size).toBe(0);
  });
});

describe('wikiDriftReason', () => {
  it('counts the further contradictions', () => {
    expect(wikiDriftReason('README.md', result('README.md', 'stale', { contradictions: [clerk, clerk, clerk] }))).toBe('says Sign-in uses Clerk; the code: Keycloak (+2 more)');
  });
});

describe('the page foot: the commit and date of the last check, or "never checked"', () => {
  const day = (iso: string) => iso.slice(0, 10);
  it('names the commit the sweep read, and says "never checked" for a page no run checked', () => {
    const runs = [run('2026-12-01T10:00:00.000Z', [result('docs/api.md', 'clean', { commit: 'a1b2c3d4e5f6' }), result('README.md', 'skipped')])];
    const f = wikiFreshness(runs, [
      { path: 'docs/api.md', sha: 'sha-docs/api.md' },
      { path: 'README.md', sha: 'x' },
    ]);
    expect(f.get('docs/api.md')).toEqual({ status: 'checked', checkedAt: '2026-12-01T10:00:00.000Z', commit: 'a1b2c3d4e5f6' });
    expect(wikiCheckedLine(f.get('docs/api.md'), day)).toBe('Checked against the code 2026-12-01 at a1b2c3d');
    expect(wikiCheckedLine(f.get('README.md'), day)).toBe('Never checked against the code');
    // A run from before the commit was recorded: the date alone.
    expect(wikiCheckedLine({ status: 'checked', checkedAt: '2026-11-01T00:00:00Z', commit: null }, day)).toBe('Checked against the code 2026-11-01');
    expect(wikiCheckedLine({ status: 'edited', checkedAt: '2026-11-01T00:00:00Z', commit: 'ffff0000aaaa' }, day)).toMatch(/^Edited since the doc-drift check of 2026-11-01 at ffff000/);
  });
});
