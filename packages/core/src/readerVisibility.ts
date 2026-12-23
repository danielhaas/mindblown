/**
 * What readers may see (Team onboarding 2/6): the repo files a map hides
 * from users below edit access — in the wiki, Ask, the AI repo tools and
 * tours.
 *
 * Readers are the people a map is shared with to get them on board; they
 * are not the people who run the project. The owner decides what they
 * see: the setting is per map (`maps.reader_visibility`, admin only,
 * edited from the Wiki tab). A map that never set it gets
 * READER_VISIBILITY_DEFAULT:
 *
 *   - files under an operations folder (deploy/, infra/, ops/, terraform/,
 *     k8s/, ansible/, secrets/ … at any depth) and .github/;
 *   - files named like a runbook, an env file or a secret store;
 *   - docs whose text the deterministic scan (askDocs `scanDocText`) flags
 *     for a secret or an internal host.
 *
 * The owner sees those rules and what they hide, removes a rule or unhides
 * one file (`shown`), and adds their own paths and globs (`hidden`).
 *
 * Globs follow core mergeRisk `pathMatches` (`*` within a segment, `**`
 * across, case-insensitive), plus `{a,b}` alternatives. A glob that
 * matches a folder hides everything under it: `deploy` and `deploy/**`
 * both hide `deploy/README.md`.
 */
import { pathMatches } from './mergeRisk.js';
import { scanDocText } from './askDocs.js';

export interface ReaderVisibility {
  /** Paths and globs hidden from readers. */
  hidden: string[];
  /** Paths and globs shown to readers although a rule would hide them (the owner's "unhide"). */
  shown: string[];
  /** Hide docs whose text the deterministic scan flags for a secret or an internal host. */
  hideFlagged: boolean;
}

/** Folder names (any depth, case-insensitive) whose files readers don't see by default. */
export const READER_HIDDEN_DIRS = [
  'deploy',
  'deployment',
  'deployments',
  'infra',
  'infrastructure',
  'ops',
  'operations',
  'devops',
  'ansible',
  'terraform',
  'k8s',
  'kubernetes',
  'helm',
  'secrets',
  'private',
] as const;

export const READER_VISIBILITY_DEFAULT_HIDDEN: readonly string[] = [
  `**/{${READER_HIDDEN_DIRS.join(',')}}/**`,
  '.github/**',
  '**/{runbook,runbooks,oncall,on-call}{,.*}',
  '**/.env{,.*}',
  '**/*{secret,secrets,credential,credentials,password,passwords}{,.*}',
];

/** `.env.example` & co. show how to configure, not the values. */
export const READER_VISIBILITY_DEFAULT_SHOWN: readonly string[] = ['**/.env.{example,sample,template,dist}'];

export const READER_VISIBILITY_DEFAULT: ReaderVisibility = {
  hidden: [...READER_VISIBILITY_DEFAULT_HIDDEN],
  shown: [...READER_VISIBILITY_DEFAULT_SHOWN],
  hideFlagged: true,
};

export const READER_VISIBILITY_MAX_ENTRIES = 200;
export const READER_VISIBILITY_MAX_LEN = 300;

/** What a citation of a hidden file reads as for a reader. */
export const INTERNAL_FILE_LABEL = 'an internal file';

const clean = (p: string) => p.trim().replace(/^\.?\/+/, '').replace(/\/+$/, '');

/** Validate a setting a person sends; null = back to the defaults. */
export function checkReaderVisibility(input: unknown): { value: ReaderVisibility | null } | { error: string } {
  if (input === null) return { value: null };
  if (typeof input !== 'object' || Array.isArray(input)) return { error: 'readerVisibility must be an object or null' };
  const o = input as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!['hidden', 'shown', 'hideFlagged'].includes(k)) return { error: `readerVisibility.${k} is not a setting` };
  }
  const list = (key: 'hidden' | 'shown'): string[] | string => {
    const v = o[key] ?? [];
    if (!Array.isArray(v)) return `readerVisibility.${key} must be a list of paths or globs`;
    if (v.length > READER_VISIBILITY_MAX_ENTRIES) return `readerVisibility.${key} takes at most ${READER_VISIBILITY_MAX_ENTRIES} entries`;
    const out: string[] = [];
    for (const g of v) {
      if (typeof g !== 'string' || !clean(g) || g.length > READER_VISIBILITY_MAX_LEN) {
        return `readerVisibility.${key} entries must be non-empty strings of at most ${READER_VISIBILITY_MAX_LEN} characters`;
      }
      if (!out.includes(clean(g))) out.push(clean(g));
    }
    return out;
  };
  const hidden = list('hidden');
  if (typeof hidden === 'string') return { error: hidden };
  const shown = list('shown');
  if (typeof shown === 'string') return { error: shown };
  const hideFlagged = o.hideFlagged ?? true;
  if (typeof hideFlagged !== 'boolean') return { error: 'readerVisibility.hideFlagged must be true or false' };
  return { value: { hidden, shown, hideFlagged } };
}

/** The stored setting as the rules read it: unset = the defaults; unreadable = the defaults too (fail closed). */
export function readReaderVisibility(stored: unknown): ReaderVisibility {
  if (stored == null) return READER_VISIBILITY_DEFAULT;
  const r = checkReaderVisibility(stored);
  return 'value' in r && r.value ? r.value : READER_VISIBILITY_DEFAULT;
}

/** `{a,b}` alternatives spelled out (the first group, recursively). */
function expand(glob: string): string[] {
  const m = /\{([^{}]*)\}/.exec(glob);
  if (!m) return [glob];
  const head = glob.slice(0, m.index);
  const tail = glob.slice(m.index + m[0].length);
  return m[1].split(',').flatMap((alt) => expand(head + alt + tail));
}

/** `expand`, once per glob: a repo's every path is asked against the same few. */
const expanded = new Map<string, string[]>();

function matches(path: string, glob: string): boolean {
  let globs = expanded.get(glob);
  if (!globs) expanded.set(glob, (globs = expand(glob)));
  return globs.some((g) => pathMatches(path, g));
}

/**
 * Where the glob catches the path: the folder it sits in (`deploy/`) when
 * the glob names a folder of it, else the path itself; null when it does not.
 */
function globHit(path: string, glob: string): string | null {
  const folderGlob = glob.endsWith('/**') ? glob.slice(0, -3) : glob;
  const parts = path.split('/');
  for (let i = 1; i < parts.length; i++) {
    if (matches(parts.slice(0, i).join('/'), folderGlob)) return `${parts.slice(0, i).join('/')}/`;
  }
  return matches(path, glob) ? path : null;
}

const isShown = (p: string, vis: ReaderVisibility) => vis.shown.some((s) => s.toLowerCase() === p.toLowerCase() || matches(p, s));

/** The glob of the setting that hides this path, or null. `shown` wins. Ignores the text scan. */
export function readerHiddenByPath(path: string, vis: ReaderVisibility): string | null {
  const p = clean(path);
  if (!p || isShown(p, vis)) return null;
  return vis.hidden.find((g) => globHit(p, g)) ?? null;
}

/** Why the path alone keeps a file from readers, or null. */
export function readerHiddenPathReason(path: string, vis: ReaderVisibility = READER_VISIBILITY_DEFAULT): string | null {
  const p = clean(path);
  const glob = readerHiddenByPath(p, vis);
  if (!glob) return null;
  const hit = globHit(p, glob)!;
  return hit.endsWith('/') ? `it sits in ${hit}, which is hidden from readers` : `it matches ${glob}`;
}

/** Why the scan would hide a doc with this text (a secret or an internal host), or null. */
export function readerScanReason(text: string): string | null {
  const f = scanDocText(text, '').find((x) => x.blocking);
  return f ? `its text ${f.reason}` : null;
}

/**
 * Why a reader may not see this path, or null when they may. `flagged`
 * is what readerScanReason said about the file's text (null for a file
 * that is not a doc, or was not scanned).
 */
export function readerHiddenReason(path: string, vis: ReaderVisibility, flagged: string | null = null): string | null {
  const p = clean(path);
  if (isShown(p, vis)) return null;
  const byPath = readerHiddenPathReason(p, vis);
  if (byPath) return byPath;
  if (vis.hideFlagged && flagged) return flagged;
  return null;
}

// ── What AI doc and tour writers may cite ────────────────────────
//
// Text that ends up in a reader-visible doc or tour chapter is built only
// from files a reader may see — whoever triggered the writer, the result is
// published to every reader. The writers read through the reader gate; the
// deterministic check below catches a text that still names or links a
// hidden path (in its prose or its Sources line), so it never merges on its
// own.

/** `../deploy/ship.sh#L3`, `./a.ts:12` → `deploy/ship.sh`, `a.ts`; a forge web link → the repo path it points at; null for other URLs. */
function citedPath(raw: string): string | null {
  let p = raw.trim().replace(/^[<("'*_]+|[>)"'*_.,;:!?]+$/g, '');
  if (/^[a-z][a-z0-9+.-]*:/i.test(p)) {
    // https://forge/o/r/blob/main/deploy/ship.sh, …/src/branch/main/…, …/tree/main/…
    const m = /\/(?:blob|tree|raw|src\/branch|src\/commit)\/[^/]+\/(.+)$/.exec(p.replace(/[#?].*$/, ''));
    if (!m) return null;
    p = decodeURIComponent(m[1]);
  }
  p = p.replace(/[#?].*$/, '').replace(/:\d+([-–]\d+)?$/, '').replace(/^(\.\.\/)+|^\.?\/+/, '');
  return p && !/\s/.test(p) && p !== '.' && p !== '..' ? p : null;
}

/**
 * The repo paths a markdown text names: back-ticked tokens, link targets,
 * and bare words with a `/` in them (`deploy/ship.sh`, `.claude/`). A
 * folder keeps its trailing `/`. Over-collects on purpose — each candidate
 * is only checked against the reader gate.
 */
export function pathsNamedIn(text: string): string[] {
  const out = new Set<string>();
  const add = (raw: string) => {
    const p = citedPath(raw);
    if (p) out.add(p);
  };
  for (const m of text.matchAll(/`([^`\s]+)`/g)) add(m[1]);
  for (const m of text.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) add(m[1]);
  for (const m of text.matchAll(/^\s*\[[^\]]+\]:\s*(\S+)/gm)) add(m[1]);
  for (const word of text.split(/[\s`()[\]<>"',;|]+/)) if (word.includes('/')) add(word);
  return [...out];
}

/** What to ask a gate about a named path: a folder (`deploy/`) by a file in it, so a folder glob catches it. */
export function hiddenProbePath(path: string): string {
  return path.endsWith('/') ? `${path}_` : path;
}

/**
 * The repo's paths the setting hides by path, for a writer's brief: a
 * hidden folder once (`deploy/`), else the file; sorted, at most `max`.
 * Text-scan hides are not listed (they need each file's text).
 */
export function readerHiddenEntries(paths: Iterable<string>, vis: ReaderVisibility, max = 40): { entries: string[]; more: number } {
  const hits = new Set<string>();
  for (const raw of paths) {
    const p = clean(raw);
    const glob = readerHiddenByPath(p, vis);
    if (glob) hits.add(globHit(p, glob)!);
  }
  const all = [...hits].sort((a, b) => a.localeCompare(b));
  return { entries: all.slice(0, max), more: Math.max(0, all.length - max) };
}

/**
 * The rule for a writer whose text readers will see (the docs fill and
 * tour draft briefs): only files readers may see, the hidden ones named.
 */
export function readerOnlySourcesRule(hidden: { entries: string[]; more: number }, vis: ReaderVisibility): string[] {
  const lines = [
    '- **Only from files readers may see.** Everyone the map is shared with reads this text, and some files are hidden from them. Do not read, quote, describe, link or cite these files, not even in a `Sources:` or `Where this lives:` line — MindBlown does not merge a text that names one on its own:',
  ];
  if (hidden.entries.length > 0) {
    lines.push(...hidden.entries.map((e) => `  - \`${e}\``));
    if (hidden.more > 0) lines.push(`  - … and ${hidden.more} more matching the rules below`);
  }
  if (vis.hidden.length > 0) lines.push(`  - anything matching: ${vis.hidden.map((g) => `\`${g}\``).join(', ')}${vis.shown.length > 0 ? ` (except ${vis.shown.map((g) => `\`${g}\``).join(', ')})` : ''}`);
  if (vis.hideFlagged) lines.push('  - any doc whose text holds a secret or an internal host');
  return lines;
}
