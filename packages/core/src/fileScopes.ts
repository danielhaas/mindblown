/**
 * Same files (23.12.2026): do two tickets change the same code?
 *
 * Three tickets on the wiki code were built at once (#899, #900, #901);
 * when the first merged, the other two went into conflict, and each needed
 * a fix run, a new CI round and a new review. The pull now holds a ticket
 * whose scopes overlap with work in flight (core dispatch `sameFilesHolds`);
 * this file says what "overlap" means.
 *
 * A scope is one of
 *   - a file:      `packages/server/src/services/wiki.ts`
 *   - an area:     `packages/server/src/services/wiki` (a directory), or a
 *                  glob `packages/mindmap/src/Wiki*.tsx`, `…/wiki/**`
 *   - a tag:       `model:Mandate`, `wiki` — anything that is not a path;
 *                  two tags overlap only when they are the same tag.
 *
 * Overlap is the same file or a NARROW area — not "both touch
 * packages/server". An area is narrow when its path names at least two
 * segments that are not generic (`packages`, `src`, `services`, …):
 * `packages/server/src/services/wiki` is (server, wiki), `packages/server/src`
 * is not (server). Files nearly every ticket touches (`COMMON_FILE_GLOBS`:
 * the DB schema and migrations, barrel and tool-list index files, lock
 * files) never count: with them the fleet would work one ticket at a time.
 */
import { globToRegExp } from './mergeRisk.js';

/**
 * Files nearly every ticket touches. They do not hold a ticket on their own;
 * an overlap on another file still does.
 */
export const COMMON_FILE_GLOBS: readonly string[] = [
  '**/db/schema.*',
  '**/db/migrate.*',
  '**/src/index.ts',
  '**/src/index.tsx',
  '**/src/index.js',
  '**/src/types.ts',
  '**/package.json',
  '**/pnpm-lock.yaml',
  '**/package-lock.json',
  '**/yarn.lock',
  '**/bun.lockb',
  '**/Cargo.lock',
  '**/poetry.lock',
  '**/uv.lock',
  '**/go.sum',
  '**/Gemfile.lock',
  '**/composer.lock',
  '**/CHANGELOG.md',
  'docs/user-guide.md',
];

/** Path segments that say nothing about which code it is. */
const GENERIC_SEGMENTS = new Set([
  'packages', 'apps', 'app', 'libs', 'lib', 'src', 'source', 'pkg', 'internal', 'cmd',
  'services', 'service', 'routes', 'components', 'component', 'db', 'tools', 'utils', 'util',
  'helpers', 'common', 'shared', 'core', 'test', 'tests', '__tests__', 'spec', 'e2e', 'docs', 'scripts',
]);

/** A narrow area names at least this many non-generic segments. */
export const NARROW_AREA_SEGMENTS = 2;

type Scope =
  | { kind: 'file'; raw: string; path: string }
  | { kind: 'dir'; raw: string; path: string }
  | { kind: 'glob'; raw: string; glob: string; prefix: string }
  | { kind: 'tag'; raw: string; tag: string };

const HAS_EXTENSION = /\.[a-z0-9]{1,8}$/i;

/** Read one scope string; null for an empty one. */
function parseScope(raw: string): Scope | null {
  const s = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (s === '') return null;
  const isPath = s.includes('/') || s.includes('*') || HAS_EXTENSION.test(s);
  if (!isPath) return { kind: 'tag', raw, tag: s.toLowerCase() };
  // `dir/**` and `dir/*` and `dir/` are the directory.
  const dir = s.replace(/\/\*\*?$/, '').replace(/\/+$/, '');
  if (!dir.includes('*') && !dir.includes('?')) {
    return HAS_EXTENSION.test(dir) && dir === s ? { kind: 'file', raw, path: dir } : { kind: 'dir', raw, path: dir };
  }
  const cut = dir.search(/[*?]/);
  return { kind: 'glob', raw, glob: s, prefix: dir.slice(0, cut) };
}

/** How many segments of a path (or path prefix) say which code it is. */
function specificSegments(path: string): number {
  return path.split('/').filter((seg) => seg !== '' && !GENERIC_SEGMENTS.has(seg.toLowerCase())).length;
}

/** Whether an area (directory or glob prefix) is narrow enough to hold a ticket. */
export function isNarrowArea(path: string): boolean {
  return specificSegments(path) >= NARROW_AREA_SEGMENTS;
}

/** Whether a file is one nearly every ticket touches (`COMMON_FILE_GLOBS`). */
export function isCommonFile(path: string): boolean {
  const p = path.trim().replace(/^\.\//, '').replace(/^\/+/, '');
  return COMMON_FILE_GLOBS.some((g) => globToRegExp(g).test(p));
}

const lower = (s: string) => s.toLowerCase();
const within = (path: string, dir: string) => lower(path).startsWith(`${lower(dir)}/`);

/** The area two scopes share, or null. */
function shared(a: Scope, b: Scope): string | null {
  if (a.kind === 'tag' || b.kind === 'tag') return a.kind === 'tag' && b.kind === 'tag' && a.tag === b.tag ? a.raw.trim() : null;
  if (a.kind === 'file' && b.kind === 'file') return lower(a.path) === lower(b.path) ? a.path : null;
  if (a.kind === 'file' || b.kind === 'file') {
    const [file, other] = (a.kind === 'file' ? [a, b] : [b, a]) as [Extract<Scope, { kind: 'file' }>, Exclude<Scope, { kind: 'tag' }>];
    if (other.kind === 'dir') return isNarrowArea(other.path) && within(file.path, other.path) ? other.path : null;
    if (other.kind === 'glob') return isNarrowArea(other.prefix) && globToRegExp(other.glob).test(file.path) ? other.raw.trim() : null;
    return null;
  }
  // Two areas: one inside the other, and the outer one narrow.
  const pa = a.kind === 'dir' ? a.path : (a as Extract<Scope, { kind: 'glob' }>).prefix;
  const pb = b.kind === 'dir' ? b.path : (b as Extract<Scope, { kind: 'glob' }>).prefix;
  const sep = (s: Scope, p: string) => (s.kind === 'dir' ? `${p}/` : p);
  const aInB = lower(pa) === lower(pb) || lower(pa).startsWith(lower(sep(b, pb)));
  const bInA = lower(pa) === lower(pb) || lower(pb).startsWith(lower(sep(a, pa)));
  if (bInA && isNarrowArea(pa)) return a.raw.trim().replace(/\/\*\*?$/, '').replace(/\/+$/, '');
  if (aInB && isNarrowArea(pb)) return b.raw.trim().replace(/\/\*\*?$/, '').replace(/\/+$/, '');
  return null;
}

/**
 * The files or areas two scope lists share — empty when they do not
 * overlap. Common files (`isCommonFile`) are left out on both sides, so
 * they never count on their own. Either list empty = no overlap.
 */
export function fileOverlap(a: readonly string[], b: readonly string[]): string[] {
  const read = (list: readonly string[]) =>
    list.map(parseScope).filter((s): s is Scope => s !== null && !(s.kind === 'file' && isCommonFile(s.path)));
  const sa = read(a);
  const sb = read(b);
  const out = new Set<string>();
  for (const x of sa) {
    for (const y of sb) {
      const area = shared(x, y);
      if (area) out.add(area);
    }
  }
  return [...out];
}
