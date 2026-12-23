import { describe, it, expect } from 'vitest';
import {
  checkMergeRiskPolicy,
  DEFAULT_MERGE_RISK_POLICY,
  HIGH_RISK_LINES,
  maxTier,
  mergeDecision,
  pathMatches,
  readMergeRiskPolicy,
  riskFloor,
  ticketMergeRule,
} from '../mergeRisk.js';

const f = (path: string, additions = 5, deletions = 1) => ({ path, additions, deletions });

describe('pathMatches', () => {
  it('** spans directories and matches at the root', () => {
    expect(pathMatches('packages/server/src/db/migrate.ts', '**/migrate.*')).toBe(true);
    expect(pathMatches('migrate.ts', '**/migrate.*')).toBe(true);
    expect(pathMatches('a/b/migrations/001.sql', '**/migrations/**')).toBe(true);
  });
  it('* stays inside one segment', () => {
    expect(pathMatches('docs/a.md', 'docs/*.md')).toBe(true);
    expect(pathMatches('docs/x/a.md', 'docs/*.md')).toBe(false);
  });
  it('is anchored and case-insensitive', () => {
    expect(pathMatches('src/readme.md', 'README.md')).toBe(false);
    expect(pathMatches('README.MD', '**/*.md')).toBe(true);
  });
  it('escapes regex characters in a glob', () => {
    expect(pathMatches('a+b.ts', 'a+b.ts')).toBe(true);
    expect(pathMatches('aab.ts', 'a+b.ts')).toBe(false);
  });
});

describe('riskFloor', () => {
  it('docs and tests only → safe', () => {
    const r = riskFloor([f('docs/guide.md'), f('packages/core/src/__tests__/x.test.ts')]);
    expect(r.tier).toBe('safe');
  });
  it('ordinary code → low, no reasons', () => {
    expect(riskFloor([f('packages/mindmap/src/Kanban.tsx'), f('docs/a.md')])).toEqual({ tier: 'low', reasons: [] });
  });
  it('a migration, CI, agent settings or dependencies → high with the path named', () => {
    for (const path of ['packages/server/src/db/migrate.ts', '.github/workflows/ci.yml', '.github/actions/setup/action.yml', '.claude/settings.json', '.mcp.json', 'packages/x/package.json', '.npmrc', 'CLAUDE.md', 'AGENTS.md']) {
      const r = riskFloor([f(path)]);
      expect(r.tier, path).toBe('high');
      expect(r.reasons.join(' ')).toContain(path);
    }
  });
  it('a high path wins over a safe one (CLAUDE.md is a .md file)', () => {
    expect(riskFloor([f('CLAUDE.md')]).tier).toBe('high');
  });
  it('a large change is high by size', () => {
    const r = riskFloor([f('src/a.ts', HIGH_RISK_LINES, 1)]);
    expect(r.tier).toBe('high');
    expect(r.reasons[0]).toMatch(/large change/);
  });
  it('an incomplete file list is high', () => {
    expect(riskFloor([f('docs/a.md')], DEFAULT_MERGE_RISK_POLICY, { filesComplete: false }).tier).toBe('high');
  });
  it('no files is not safe', () => {
    expect(riskFloor([]).tier).toBe('low');
  });
  it("the map's own high and safe paths count", () => {
    const policy = { approvalAt: 'high' as const, highPaths: ['packages/server/src/lib/mapAccess.ts'], safePaths: ['fixtures/**'], additiveDbMayMerge: false };
    expect(riskFloor([f('packages/server/src/lib/mapAccess.ts')], policy).tier).toBe('high');
    expect(riskFloor([f('fixtures/a.json')], policy).tier).toBe('safe');
  });
  it('caps the reasons a person reads', () => {
    const files = Array.from({ length: 30 }, (_, i) => f(`db/migrations/${i}.sql`));
    const r = riskFloor(files);
    expect(r.reasons.length).toBe(10);
    expect(r.reasons[9]).toMatch(/more$/);
  });
});

describe('renames (#740 review)', () => {
  it('moving a workflow or a migration into docs/ is high by its old path', () => {
    const r = riskFloor([{ path: 'docs/deploy.yml', previousPath: '.github/workflows/deploy.yml', additions: 0, deletions: 0 }]);
    expect(r.tier).toBe('high');
    expect(r.reasons).toEqual(['CI workflow: .github/workflows/deploy.yml']);
  });
  it('code moved into docs/ is not safe', () => {
    expect(riskFloor([{ path: 'docs/a.ts', previousPath: 'src/a.ts', additions: 0, deletions: 0 }]).tier).toBe('low');
  });
  it('a rename inside docs stays safe', () => {
    expect(riskFloor([{ path: 'docs/b.md', previousPath: 'docs/a.md', additions: 0, deletions: 0 }]).tier).toBe('safe');
  });
});

describe('ticketMergeRule', () => {
  it('no stamp = trusted; approved says its rule; proposed or rejected never merges', () => {
    expect(ticketMergeRule(undefined)).toBe('auto');
    expect(ticketMergeRule({ state: 'approved', merge: 'auto' })).toBe('auto');
    expect(ticketMergeRule({ state: 'approved', merge: 'pr-only' })).toBe('pr-only');
    expect(ticketMergeRule({ state: 'approved' })).toBe('pr-only');
    expect(ticketMergeRule({ state: 'proposed', merge: 'auto' })).toBe('pr-only');
    expect(ticketMergeRule({ state: 'rejected', merge: 'auto' })).toBe('pr-only');
  });
});

describe('maxTier / mergeDecision', () => {
  it('the reviewer can only raise the level', () => {
    expect(maxTier('high', 'safe')).toBe('high');
    expect(maxTier('safe', 'low')).toBe('low');
  });
  it('defaults: safe merges, low merges and is listed, high waits', () => {
    expect(mergeDecision('safe')).toBe('merge');
    expect(mergeDecision('low')).toBe('merge-notify');
    expect(mergeDecision('high')).toBe('wait-approval');
  });
  it("a pr-only ticket always waits, even when safe", () => {
    expect(mergeDecision('safe', DEFAULT_MERGE_RISK_POLICY, 'pr-only')).toBe('wait-approval');
  });
  it('approvalAt low makes low wait too', () => {
    const p = { ...DEFAULT_MERGE_RISK_POLICY, approvalAt: 'low' as const };
    expect(mergeDecision('low', p)).toBe('wait-approval');
    expect(mergeDecision('safe', p)).toBe('merge');
  });
});

describe('checkMergeRiskPolicy', () => {
  it('fills defaults and dedupes globs', () => {
    expect(checkMergeRiskPolicy({ highPaths: ['a/**', 'a/**', ' b '] })).toEqual({ value: { approvalAt: 'high', highPaths: ['a/**', 'b'], safePaths: [], additiveDbMayMerge: false } });
  });
  it('additiveDbMayMerge is a boolean, off by default', () => {
    expect(checkMergeRiskPolicy({ additiveDbMayMerge: true })).toEqual({ value: { ...DEFAULT_MERGE_RISK_POLICY, additiveDbMayMerge: true } });
    expect(checkMergeRiskPolicy({ additiveDbMayMerge: 'yes' })).toHaveProperty('error');
    expect(readMergeRiskPolicy({ approvalAt: 'high', highPaths: [], safePaths: [] }).additiveDbMayMerge).toBe(false);
  });
  it('null is back to defaults', () => {
    expect(checkMergeRiskPolicy(null)).toEqual({ value: null });
  });
  it('refuses unknown keys, bad levels and bad globs', () => {
    expect(checkMergeRiskPolicy({ approvalAt: 'none' })).toHaveProperty('error');
    expect(checkMergeRiskPolicy({ off: true })).toHaveProperty('error');
    expect(checkMergeRiskPolicy({ highPaths: [''] })).toHaveProperty('error');
    expect(checkMergeRiskPolicy({ highPaths: 'a/**' })).toHaveProperty('error');
    expect(checkMergeRiskPolicy([])).toHaveProperty('error');
  });
  it('nothing stored is the default; a stored value that no longer reads is the strictest setting', () => {
    expect(readMergeRiskPolicy(undefined)).toEqual(DEFAULT_MERGE_RISK_POLICY);
    expect(readMergeRiskPolicy({ approvalAt: 7 }).approvalAt).toBe('safe');
  });
});
