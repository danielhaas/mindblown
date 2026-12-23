/**
 * Merge risk levels (#740): after the fleet's review, every PR head gets a
 * level, and the level decides whether the PR may merge by itself.
 *
 *   safe — merges on green CI
 *   low  — merges on green CI, listed in the next daily mail for a glance
 *   high — waits for a person (merge_pr / the Slack PR DM)
 *
 * The level is not the reviewer's to give alone: the reviewer is the same
 * fleet that wrote the code. Rules on the changed files set a floor
 * (riskFloor), the reviewer may only raise it (finalTier = the higher of
 * the two), and the map's `mergeRisk` policy says from which level on a
 * person decides. The ticket's own merge rule (`approval.merge`, from who
 * filed it) still applies: the stricter of the two wins (mergeDecision).
 *
 * A review belongs to one head: a new push needs a new review.
 */
import type { PrFileStat } from './prMerge.js';
import { additiveDbFile } from './additiveDb.js';

export const MERGE_RISK_TIERS = ['safe', 'low', 'high'] as const;
export type MergeRiskTier = (typeof MERGE_RISK_TIERS)[number];

export function isMergeRiskTier(v: unknown): v is MergeRiskTier {
  return typeof v === 'string' && (MERGE_RISK_TIERS as readonly string[]).includes(v);
}

const RANK: Record<MergeRiskTier, number> = { safe: 0, low: 1, high: 2 };

export function maxTier(a: MergeRiskTier, b: MergeRiskTier): MergeRiskTier {
  return RANK[a] >= RANK[b] ? a : b;
}

/** A map's merge-risk setting (maps.merge_risk). */
export interface MergeRiskPolicy {
  /** From this level on, a person decides the merge. Default `high`. */
  approvalAt: MergeRiskTier;
  /** Extra path globs that make a PR high risk, on top of DEFAULT_HIGH_RISK_PATHS. */
  highPaths: string[];
  /** Extra path globs a PR may touch and still be safe, on top of DEFAULT_SAFE_PATHS. High paths win. */
  safePaths: string[];
  /**
   * "Additive database changes may merge by themselves" — off by default. On:
   * a file that is high risk only as a database migration or schema loses
   * that reason when the server proves from its diff that every change only
   * adds (core additiveDb.ts). The PR is then at least low: listed in the
   * daily mail. Every other rule still holds.
   */
  additiveDbMayMerge: boolean;
}

export const DEFAULT_MERGE_RISK_POLICY: MergeRiskPolicy = { approvalAt: 'high', highPaths: [], safePaths: [], additiveDbMayMerge: false };

/** The default high-risk reasons `additiveDbMayMerge` may drop, and which check proves the file. */
const DB_REASONS: Readonly<Record<string, 'migration' | 'schema'>> = { 'database migration': 'migration', 'database schema': 'schema' };

/** The reason a proven additive database change carries (shown to the person and in the daily mail). */
export const ADDITIVE_DB_REASON = 'additive database change';

/** What the reviewer is told when the switch is on (the merge-review answer). */
export const ADDITIVE_DB_REVIEWER_NOTE =
  'This map lets additive database changes merge by themselves: an additive migration alone (new tables, nullable or defaulted columns, non-unique indexes, DROP NOT NULL) is no reason for "high" — the server checks the diff itself. A changed permission check, new automation that is on by default or a data backfill still is.';

/**
 * Paths that make any PR high risk, with the reason shown to the person.
 * Generic on purpose (every repo has them); a map adds its own sensitive
 * code with `highPaths`. A false positive only costs a click.
 */
export const DEFAULT_HIGH_RISK_PATHS: ReadonlyArray<{ glob: string; reason: string }> = [
  { glob: '**/migrations/**', reason: 'database migration' },
  { glob: '**/migrate.*', reason: 'database migration' },
  { glob: '**/*.sql', reason: 'database migration' },
  { glob: '**/db/schema.*', reason: 'database schema' },
  { glob: '**/*auth*', reason: 'authentication' },
  { glob: '**/*auth*/**', reason: 'authentication' },
  { glob: '**/*permission*', reason: 'access control' },
  { glob: '**/*secret*', reason: 'secrets' },
  { glob: '**/*credential*', reason: 'secrets' },
  { glob: '**/.env*', reason: 'secrets' },
  { glob: '**/*.pem', reason: 'secrets' },
  { glob: '.github/workflows/**', reason: 'CI workflow' },
  { glob: '.gitea/workflows/**', reason: 'CI workflow' },
  { glob: '.forgejo/workflows/**', reason: 'CI workflow' },
  { glob: '.github/actions/**', reason: 'CI workflow' },
  { glob: '.husky/**', reason: 'git hooks' },
  { glob: '.claude/**', reason: 'agent settings' },
  { glob: '**/.mcp.json', reason: 'agent settings' },
  { glob: '**/CLAUDE.md', reason: 'agent instructions' },
  { glob: '**/AGENTS.md', reason: 'agent instructions' },
  { glob: '**/.npmrc', reason: 'dependencies' },
  { glob: '**/pnpm-workspace.yaml', reason: 'dependencies' },
  { glob: '**/turbo.json', reason: 'build' },
  { glob: '**/Makefile', reason: 'build' },
  { glob: '**/package.json', reason: 'dependencies' },
  { glob: '**/pnpm-lock.yaml', reason: 'dependencies' },
  { glob: '**/package-lock.json', reason: 'dependencies' },
  { glob: '**/yarn.lock', reason: 'dependencies' },
  { glob: '**/requirements*.txt', reason: 'dependencies' },
  { glob: '**/pyproject.toml', reason: 'dependencies' },
  { glob: '**/go.mod', reason: 'dependencies' },
  { glob: '**/Cargo.toml', reason: 'dependencies' },
  { glob: 'deploy/**', reason: 'deployment' },
  { glob: '**/Dockerfile*', reason: 'deployment' },
  { glob: '**/docker-compose*', reason: 'deployment' },
  { glob: '**/*.service', reason: 'deployment' },
  { glob: '**/systemd/**', reason: 'deployment' },
  { glob: '**/Caddyfile', reason: 'deployment' },
];

/** Paths that alone cannot break anything that runs: docs and tests. */
export const DEFAULT_SAFE_PATHS: readonly string[] = [
  '**/*.md',
  'docs/**',
  '**/__tests__/**',
  '**/*.test.*',
  '**/*.spec.*',
  'tests/**',
  '**/test_*.py',
  'LICENSE',
];

/** Lines changed (added + deleted) above which a PR is high risk by size alone. */
export const HIGH_RISK_LINES = 1500;

/** Limits on a stored policy and on a review's text. */
export const MERGE_RISK_MAX_PATHS = 50;
export const MERGE_RISK_MAX_PATH_LEN = 200;
export const MERGE_REVIEW_MAX_REASONS = 10;
export const MERGE_REVIEW_MAX_REASON_LEN = 300;
export const MERGE_REVIEW_MAX_SUMMARY = 4000;

const globCache = new Map<string, RegExp>();

/**
 * A path glob as a RegExp over the whole repo-relative path, case-insensitive:
 * `**` any number of directories, `*` anything but `/`, `?` one character.
 * `**\/x` also matches `x` at the root.
 */
export function globToRegExp(glob: string): RegExp {
  const hit = globCache.get(glob);
  if (hit) return hit;
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  const out = new RegExp(`^${re}$`, 'i');
  globCache.set(glob, out);
  return out;
}

export function pathMatches(path: string, glob: string): boolean {
  return globToRegExp(glob).test(path.replace(/^\/+/, ''));
}

export interface RiskAssessment {
  tier: MergeRiskTier;
  reasons: string[];
}

/**
 * The floor the files set. `filesComplete` false (the forge listed fewer
 * files than the PR has) is high: what was not seen cannot be called safe.
 */
export function riskFloor(
  files: PrFileStat[],
  policy: MergeRiskPolicy = DEFAULT_MERGE_RISK_POLICY,
  opts: { filesComplete?: boolean } = {},
): RiskAssessment {
  const reasons: string[] = [];
  const add = (r: string) => {
    if (!reasons.includes(r)) reasons.push(r);
  };
  if (opts.filesComplete === false) add('file list incomplete');
  // A rename counts with both paths: moving a workflow into docs/ switches it off.
  const pathsOf = (f: PrFileStat) => (f.previousPath ? [f.previousPath, f.path] : [f.path]);
  const additive: string[] = [];
  const additiveFiles: string[] = [];
  for (const f of files) {
    const fileReasons: Array<{ reason: string; text: string }> = [];
    for (const path of pathsOf(f)) {
      for (const h of DEFAULT_HIGH_RISK_PATHS) if (pathMatches(path, h.glob)) fileReasons.push({ reason: h.reason, text: `${h.reason}: ${path}` });
      for (const g of policy.highPaths) if (pathMatches(path, g)) fileReasons.push({ reason: '', text: `sensitive path (${g}): ${path}` });
    }
    // Off (the default) never reaches the check: the reasons stand as they always did.
    const kinds = new Set(fileReasons.map((r) => DB_REASONS[r.reason]).filter(Boolean));
    if (policy.additiveDbMayMerge && kinds.size > 0) {
      // A file both a migration and a schema (unlikely) must pass both checks.
      const checks = [...kinds].map((k) => additiveDbFile(f, k));
      if (checks.every((c) => c.additive)) {
        for (const c of checks) if (c.additive) additive.push(...c.changes);
        additiveFiles.push(f.path);
        for (const r of fileReasons) if (!DB_REASONS[r.reason]) add(r.text);
        continue;
      }
    }
    for (const r of fileReasons) add(r.text);
  }
  const lines = files.reduce((n, f) => n + f.additions + f.deletions, 0);
  if (lines > HIGH_RISK_LINES) add(`large change: ${lines} lines`);
  // What changed (tables, columns), or only the files when the schema alone changed.
  const listed = additive.length > 0 ? additive : additiveFiles;
  const additiveReason = additiveFiles.length > 0 ? cutReason(`${ADDITIVE_DB_REASON}: ${[...new Set(listed)].join(', ')}`) : null;
  // One reason per file is plenty; cap what goes to a person.
  if (reasons.length > 0) return { tier: 'high', reasons: capReasons(additiveReason ? [...reasons, additiveReason] : reasons) };
  // Never safe: the change is listed in the daily mail for a glance.
  if (additiveReason) return { tier: 'low', reasons: [additiveReason] };
  const safeGlobs = [...DEFAULT_SAFE_PATHS, ...policy.safePaths];
  if (files.length > 0 && files.every((f) => pathsOf(f).every((p) => safeGlobs.some((g) => pathMatches(p, g))))) {
    return { tier: 'safe', reasons: ['only docs and tests'] };
  }
  return { tier: 'low', reasons: [] };
}

function cutReason(r: string): string {
  return r.length <= MERGE_REVIEW_MAX_REASON_LEN ? r : `${r.slice(0, MERGE_REVIEW_MAX_REASON_LEN - 1)}…`;
}

function capReasons(reasons: string[]): string[] {
  if (reasons.length <= MERGE_REVIEW_MAX_REASONS) return reasons;
  return [...reasons.slice(0, MERGE_REVIEW_MAX_REASONS - 1), `… and ${reasons.length - MERGE_REVIEW_MAX_REASONS + 1} more`];
}

/** What the worker does with a reviewed head. */
export const MERGE_DECISIONS = ['merge', 'merge-notify', 'wait-approval'] as const;
export type MergeDecision = (typeof MERGE_DECISIONS)[number];

/**
 * The stricter of the ticket's merge rule and the risk level. `pr-only`
 * (an outsider's approved ticket) always waits; otherwise the level
 * against the map's `approvalAt`; a low level that may merge is listed.
 */
export function mergeDecision(
  tier: MergeRiskTier,
  policy: MergeRiskPolicy = DEFAULT_MERGE_RISK_POLICY,
  ticketMerge: 'auto' | 'pr-only' = 'auto',
): MergeDecision {
  if (ticketMerge === 'pr-only') return 'wait-approval';
  if (RANK[tier] >= RANK[policy.approvalAt]) return 'wait-approval';
  return tier === 'low' ? 'merge-notify' : 'merge';
}

/** One stored review of one PR head. */
export interface MergeReview {
  id: string;
  mapId: string;
  nodeId: string;
  repo: string;
  number: number;
  headSha: string;
  /** What the file rules said. */
  floor: MergeRiskTier;
  /** What the reviewer said. */
  reviewer: MergeRiskTier;
  /** The higher of the two — the level. */
  tier: MergeRiskTier;
  /** File-rule reasons first, then the reviewer's. */
  reasons: string[];
  summary: string | null;
  decision: MergeDecision;
  reviewedBy: string | null;
  reviewedAt: string;
}

/** POST /api/maps/:id/nodes/:nodeId/merge-review — what the reviewer sends. */
export interface MergeReviewInput {
  headSha: string;
  tier: MergeRiskTier;
  reasons?: string[];
  summary?: string;
}

/** Validate a sent policy (null = back to defaults). */
export function checkMergeRiskPolicy(input: unknown): { value: MergeRiskPolicy | null } | { error: string } {
  if (input === null) return { value: null };
  if (typeof input !== 'object' || Array.isArray(input)) return { error: 'mergeRisk must be an object or null' };
  const o = input as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!['approvalAt', 'highPaths', 'safePaths', 'additiveDbMayMerge'].includes(k)) return { error: `mergeRisk.${k} is not a setting` };
  }
  const approvalAt = o.approvalAt ?? DEFAULT_MERGE_RISK_POLICY.approvalAt;
  if (!isMergeRiskTier(approvalAt)) return { error: 'mergeRisk.approvalAt must be "safe", "low" or "high"' };
  const paths = (key: 'highPaths' | 'safePaths'): string[] | string => {
    const v = o[key] ?? [];
    if (!Array.isArray(v)) return `mergeRisk.${key} must be a list of path globs`;
    if (v.length > MERGE_RISK_MAX_PATHS) return `mergeRisk.${key} takes at most ${MERGE_RISK_MAX_PATHS} globs`;
    const out: string[] = [];
    for (const g of v) {
      if (typeof g !== 'string' || !g.trim() || g.length > MERGE_RISK_MAX_PATH_LEN) {
        return `mergeRisk.${key} entries must be non-empty strings of at most ${MERGE_RISK_MAX_PATH_LEN} characters`;
      }
      if (!out.includes(g.trim())) out.push(g.trim());
    }
    return out;
  };
  const highPaths = paths('highPaths');
  if (typeof highPaths === 'string') return { error: highPaths };
  const safePaths = paths('safePaths');
  if (typeof safePaths === 'string') return { error: safePaths };
  const additiveDbMayMerge = o.additiveDbMayMerge ?? false;
  if (typeof additiveDbMayMerge !== 'boolean') return { error: 'mergeRisk.additiveDbMayMerge must be true or false' };
  return { value: { approvalAt, highPaths, safePaths, additiveDbMayMerge } };
}

/**
 * A stored value as a policy. Nothing stored = the defaults; something
 * stored that no longer reads is the strictest setting (every PR waits) —
 * falling back to the defaults could let through what the map meant to hold.
 */
export function readMergeRiskPolicy(stored: unknown): MergeRiskPolicy {
  if (stored == null) return DEFAULT_MERGE_RISK_POLICY;
  const r = checkMergeRiskPolicy(stored);
  return 'value' in r && r.value ? r.value : { ...DEFAULT_MERGE_RISK_POLICY, approvalAt: 'safe' };
}

/**
 * The ticket's merge rule as the pull hands it to the worker: no approval
 * stamp = trusted (core dispatch), an approved stamp says its rule, any
 * other state (proposed, rejected) never merges by itself.
 */
export function ticketMergeRule(approval: { state?: string; merge?: string } | null | undefined): 'auto' | 'pr-only' {
  if (!approval) return 'auto';
  return approval.state === 'approved' && approval.merge === 'auto' ? 'auto' : 'pr-only';
}
