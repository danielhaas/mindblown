/**
 * What readers may see (Onboarding 2/6): the repo files a map hides from
 * users below edit access — in the wiki, Ask, the AI repo tools and tours.
 *
 * The setting is per map (`maps.reader_visibility`, admin only). A map
 * that never set it gets READER_VISIBILITY_DEFAULT: the usual internal
 * folders and secret-named files by path, plus any doc whose text the
 * deterministic scan (askDocs `scanDocText`) flags for a secret or an
 * internal host. `shown` lets the owner unhide one path a rule catches.
 *
 * Globs follow core mergeRisk `pathMatches` (`*` within a segment, `**`
 * across, case-insensitive). A glob that matches a folder hides
 * everything under it: `deploy` and `deploy/**` both hide
 * `deploy/README.md`.
 */
import { pathMatches } from './mergeRisk.js';
import { scanDocText } from './askDocs.js';

export interface ReaderVisibility {
  /** Paths and globs hidden from readers. */
  hidden: string[];
  /** Paths shown to readers although a rule would hide them (the owner's "unhide"). */
  shown: string[];
  /** Hide docs whose text the deterministic scan flags for a secret or an internal host. */
  hideFlagged: boolean;
}

export const READER_VISIBILITY_DEFAULT_HIDDEN: readonly string[] = ['deploy/**', 'ops/**', 'infra/**', '.github/**', '**/secrets*', '**/*.env*'];

export const READER_VISIBILITY_DEFAULT: ReaderVisibility = {
  hidden: [...READER_VISIBILITY_DEFAULT_HIDDEN],
  shown: [],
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

/** The path itself or one of its folders matches the glob. */
function globHits(path: string, glob: string): boolean {
  if (pathMatches(path, glob)) return true;
  const parts = path.split('/');
  for (let i = 1; i < parts.length; i++) if (pathMatches(parts.slice(0, i).join('/'), glob)) return true;
  return false;
}

/** The glob of the setting that hides this path, or null. `shown` wins. Ignores the text scan. */
export function readerHiddenByPath(path: string, vis: ReaderVisibility): string | null {
  const p = clean(path);
  if (!p) return null;
  if (vis.shown.some((s) => s.toLowerCase() === p.toLowerCase())) return null;
  return vis.hidden.find((g) => globHits(p, g)) ?? null;
}

/** Why the scan would hide a doc with this text (a secret or an internal host), or null. */
export function readerScanReason(text: string): string | null {
  const f = scanDocText(text, '').find((x) => x.kind === 'secret' || x.kind === 'internal-host');
  return f ? `its text ${f.reason}` : null;
}

/**
 * Why a reader may not see this path, or null when they may. `flagged`
 * is what readerScanReason said about the file's text (null for a file
 * that is not a doc, or was not scanned).
 */
export function readerHiddenReason(path: string, vis: ReaderVisibility, flagged: string | null = null): string | null {
  const p = clean(path);
  if (vis.shown.some((s) => s.toLowerCase() === p.toLowerCase())) return null;
  const glob = readerHiddenByPath(p, vis);
  if (glob) return `matches ${glob}`;
  if (vis.hideFlagged && flagged) return flagged;
  return null;
}
