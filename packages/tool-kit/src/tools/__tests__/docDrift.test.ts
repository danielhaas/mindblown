import { describe, it, expect, vi } from 'vitest';
import type { DocDriftRun } from '@mindblown/core';
import { docDriftRunsTool } from '../docDrift.js';
import type { ToolBackend } from '../../backend.js';

const run: DocDriftRun = {
  id: 'r1',
  mapId: 'm1',
  ranAt: '2026-12-01T06:00:00.000Z',
  trigger: 'schedule',
  provider: 'anthropic',
  docsTotal: 4,
  tokensUsed: 1234,
  error: null,
  docs: [
    {
      path: 'README.md',
      sha: 'a',
      outcome: 'stale',
      nodeId: 'n1',
      note: null,
      contradictions: [{ claim: 'Sign-in uses Clerk', actual: 'Keycloak', evidence: [{ path: 'src/auth.ts', line: 3, detail: 'x' }] }],
    },
    { path: 'docs/a.md', sha: 'b', outcome: 'clean', nodeId: null, note: null, contradictions: [] },
    { path: 'docs/b.md', sha: null, outcome: 'open', nodeId: 'n0', note: 'Ticket "Docs: docs/b.md …" is still open.', contradictions: [] },
  ],
  showcase: [
    { kind: 'chapter', id: 'c1', title: 'Sign-in', chapterTitle: null, outcome: 'rewrite', suggestionId: 's1', note: 'Names Clerk; src/auth.ts uses Keycloak' },
    { kind: 'dive', id: 'd1', title: 'Tokens', chapterTitle: 'Sign-in', outcome: 'current', suggestionId: null, note: null },
    { kind: 'chapter', id: 'c2', title: 'Vision', chapterTitle: null, outcome: 'current', suggestionId: null, note: 'This chapter names no files — it cannot be checked on merge. Add its sources so a merge flags it.' },
  ],
};

function backend(runs: DocDriftRun[] = [run]) {
  return {
    listDocDriftRuns: vi.fn(async () => ({ runs, running: false })),
    runDocDriftNow: vi.fn(async () => {}),
  };
}

describe('doc_drift_runs', () => {
  it('lists each run: the docs checked, what came of each, the stale one with its ticket and evidence', async () => {
    const b = backend();
    const out = await docDriftRunsTool.handler(b as unknown as ToolBackend, { mapId: 'm1' });
    expect(b.listDocDriftRuns).toHaveBeenCalledWith('m1', 5);
    expect(b.runDocDriftNow).not.toHaveBeenCalled();
    expect(out).toContain('2026-12-01 06:00 UTC (schedule, anthropic): 2 of 4 docs checked, 1 stale');
    expect(out).toContain('- README.md: STALE → ticket n1');
    expect(out).toContain('· Sign-in uses Clerk — code: Keycloak [src/auth.ts:3]');
    expect(out).toContain('- docs/a.md: clean');
    expect(out).toContain('- docs/b.md: ticket open → ticket n0');
  });

  it('lists the showcase sections the run checked next to the docs', async () => {
    const out = await docDriftRunsTool.handler(backend() as unknown as ToolBackend, { mapId: 'm1' });
    expect(out).toContain('Showcase: 3 of 3 sections checked, 1 out of date');
    expect(out).toContain('- chapter "Sign-in" [id: c1]: OUT OF DATE — rewrite waits in the showcase review → suggestion s1 (Names Clerk; src/auth.ts uses Keycloak)');
    expect(out).toContain('- dive "Tokens" (in "Sign-in") [id: d1]: still true');
    expect(out).toContain('- chapter "Vision" [id: c2]: still true (This chapter names no files — it cannot be checked on merge.');
  });

  it('run: true starts a run first', async () => {
    const b = backend([]);
    const out = await docDriftRunsTool.handler(b as unknown as ToolBackend, { mapId: 'm1', run: true, limit: 2 });
    expect(b.runDocDriftNow).toHaveBeenCalledWith('m1');
    expect(b.listDocDriftRuns).toHaveBeenCalledWith('m1', 2);
    expect(out).toMatch(/^Started a doc-drift run/);
  });
});
