/**
 * Pure helpers for the Showcase tab (ShowcaseView.tsx): which chapters a
 * reader sees, the audience's suggested path, what a source links to,
 * the "About this showcase" lines, and the per-reader read marks.
 */
import type { Showcase, ShowcaseAudience, ShowcaseChapterView, ShowcaseSource, ShowcaseStaleFlag, ShowcaseSuggestion } from '@mindblown/core';
import { showcaseFreshness, showcaseFreshnessLines, showcaseStaleCause } from '@mindblown/core';
import { headingSlug } from './docs.js';

/** In reading order. A draft chapter is the owner's work in progress: admins only. */
export function readerChapters(chapters: ShowcaseChapterView[], isAdmin: boolean): ShowcaseChapterView[] {
  return chapters.filter((c) => isAdmin || c.status !== 'draft').sort((a, b) => a.position - b.position);
}

/** The audience to show: the stored pick while the showcase still offers it, else the first, else none. */
export function pickAudience(audiences: ShowcaseAudience[], storedId: string | null): ShowcaseAudience | null {
  return audiences.find((a) => a.id === storedId) ?? audiences[0] ?? null;
}

/** Is this chapter on the audience's suggested reading path? (suggestedPath holds chapter positions.) */
export function isSuggested(audience: ShowcaseAudience | null, chapter: Pick<ShowcaseChapterView, 'position'>): boolean {
  return !!audience && audience.suggestedPath.includes(chapter.position);
}

export type SourceTarget =
  /** A markdown doc of the repo: opens in the Docs tab, on the section when one is named. */
  | { kind: 'doc'; path: string; hash: string | null }
  /** Any other repo file: opens on the forge. */
  | { kind: 'forge'; url: string }
  /** No repo connected (or not readable): the path as text. */
  | { kind: 'text' };

/**
 * Where a "Where this lives" entry links. `docPaths` and `fileWebUrlBase`
 * come from the map's repo doc list; null when the map has no repo.
 */
export function sourceTarget(
  source: ShowcaseSource,
  repo: { docPaths: ReadonlySet<string>; fileWebUrlBase: string } | null,
): SourceTarget {
  const path = source.path.trim().replace(/^\.?\/+/, '');
  if (!repo || !path) return { kind: 'text' };
  if (repo.docPaths.has(path)) return { kind: 'doc', path, hash: source.section ? headingSlug(source.section) : null };
  return { kind: 'forge', url: repo.fileWebUrlBase + path.split('/').map(encodeURIComponent).join('/') };
}

/** The label of a source: its path, then the section or test it points at. */
export function sourceLabel(source: ShowcaseSource): string {
  const extra = source.section ? ` § ${source.section}` : source.test ? ` (test: ${source.test})` : '';
  return `${source.path}${extra}`;
}

function shortDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

/**
 * The "About this showcase" lines: what it was written from, who published
 * it. How current it is stands in the Freshness box (freshnessLines).
 */
export function aboutLines(showcase: Showcase, nameOf: (userId: string) => string | null): string[] {
  const lines: string[] = [];
  const written = shortDate(showcase.createdAt);
  lines.push(showcase.sourceCommit ? `Written from commit ${showcase.sourceCommit.slice(0, 7)}, ${written}.` : `Written ${written}.`);
  if (showcase.status === 'published' && showcase.publishedAt) {
    const who = showcase.publishedBy ? nameOf(showcase.publishedBy) : null;
    lines.push(`Published${who ? ` by ${who}` : ''} on ${shortDate(showcase.publishedAt)}.`);
  } else {
    lines.push('Draft: not published yet.');
  }
  return lines;
}

// ── Owner review (ShowcaseReview.tsx) ────────────────────────────

/** Sources as editable text: one per line, `path`, then ` § section` or ` (test: name)` — what sourceLabel shows. */
export function sourcesToText(sources: ShowcaseSource[]): string {
  return sources.map(sourceLabel).join('\n');
}

/** The inverse of sourcesToText; blank lines dropped. */
export function textToSources(text: string): ShowcaseSource[] {
  const out: ShowcaseSource[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const section = line.match(/^(.*?)\s*§\s*(.+)$/);
    if (section && section[1].trim()) {
      out.push({ path: section[1].trim(), section: section[2].trim() });
      continue;
    }
    const test = line.match(/^(.*?)\s*\(test:\s*(.+)\)$/);
    if (test && test[1].trim()) {
      out.push({ path: test[1].trim(), test: test[2].trim() });
      continue;
    }
    out.push({ path: line });
  }
  return out;
}

/**
 * Move a chapter one place up (-1) or down (+1) in reading order: the
 * position writes that make it so (the two chapters swap), or [] at an end.
 */
export function moveChapter(
  chapters: Array<Pick<ShowcaseChapterView, 'id' | 'position'>>,
  chapterId: string,
  dir: -1 | 1,
): Array<{ id: string; position: number }> {
  const ordered = [...chapters].sort((a, b) => a.position - b.position);
  const i = ordered.findIndex((c) => c.id === chapterId);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= ordered.length) return [];
  // Positions may have gaps or repeats: renumber by index so the swap is exact.
  return [
    { id: ordered[i].id, position: j },
    { id: ordered[j].id, position: i },
    ...ordered.map((c, k) => ({ id: c.id, position: k })).filter((c, k) => k !== i && k !== j && ordered[k].position !== k),
  ];
}

/** An audience id for a new label: a slug, unique among `taken`. */
export function audienceIdFor(label: string, taken: ReadonlySet<string>): string {
  const base = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'audience';
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

/** A reader's own suggestion, named under the chapter it is about. */
export function ownSuggestionLabel(s: Pick<ShowcaseSuggestion, 'kind' | 'paragraph'>, diveTitle: string | null): string {
  if (s.kind === 'keep-dive') return `Keep the dive “${diveTitle ?? 'untitled'}”`;
  return s.paragraph == null ? 'Your rewrite of this chapter' : `Your fix to paragraph ${s.paragraph + 1}`;
}

/** What a reader reads about their own suggestion's outcome. */
export function suggestionOutcome(s: Pick<ShowcaseSuggestion, 'kind' | 'status'>): string {
  if (s.status === 'pending') return 'waiting for the owner';
  if (s.status === 'rejected') return s.kind === 'keep-dive' ? 'not kept — it stays yours' : 'not taken';
  return s.kind === 'keep-dive' ? 'kept — every reader sees it now' : 'taken — the chapter reads this way now';
}

// ── Per-reader memory (this browser) ─────────────────────────────

const readKey = (mapId: string) => `mindblown.showcase.read:${mapId}`;
const audienceKey = (mapId: string) => `mindblown.showcase.audience:${mapId}`;

type Store = Pick<Storage, 'getItem' | 'setItem'>;

function storage(): Store | undefined {
  try {
    return typeof window !== 'undefined' ? window.localStorage : undefined;
  } catch {
    return undefined;
  }
}

/** The chapter ids this reader has read on this map. */
export function readChapterIds(mapId: string, store: Store | undefined = storage()): Set<string> {
  try {
    const raw = JSON.parse(store?.getItem(readKey(mapId)) ?? '[]');
    return new Set(Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

/** Mark a chapter read; returns the new set. */
export function markChapterRead(mapId: string, chapterId: string, store: Store | undefined = storage()): Set<string> {
  const ids = readChapterIds(mapId, store);
  if (ids.has(chapterId)) return ids;
  ids.add(chapterId);
  try {
    store?.setItem(readKey(mapId), JSON.stringify([...ids]));
  } catch {
    // Full or blocked: the ✓ just won't survive a reload.
  }
  return ids;
}

export function readStoredAudience(mapId: string, store: Store | undefined = storage()): string | null {
  try {
    return store?.getItem(audienceKey(mapId)) ?? null;
  } catch {
    return null;
  }
}

export function writeStoredAudience(mapId: string, audienceId: string, store: Store | undefined = storage()): void {
  try {
    store?.setItem(audienceKey(mapId), audienceId);
  } catch {
    // As above.
  }
}

/**
 * The starter questions of "Ask about this project". Generic for now; the
 * showcase draft (Showcase 4/12) brings questions of its own.
 */
export function starterQuestions(): string[] {
  return [
    'What does this project do, in a few sentences?',
    'Draw the main parts and how they talk to each other.',
    'Where should I start reading the code?',
  ];
}

// ── Freshness (Showcase 10/12) ───────────────────────────────────

/** The Freshness box: the chapters the reader sees and their published dives. */
export function freshnessLines(showcase: Showcase, chapters: ShowcaseChapterView[]): string[] {
  const sections = chapters.flatMap((c) => [c, ...c.dives.filter((d) => d.state === 'published')]);
  const time = (iso: string) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  };
  return showcaseFreshnessLines(showcaseFreshness(showcase, sections), time);
}

/** The note on a flagged section: which merge (or the weekly check), and where its re-check stands. */
export function staleNote(stale: ShowcaseStaleFlag): string {
  const where =
    stale.state === 'checking' ? 'it is being re-checked' : stale.state === 'rewrite' ? 'a rewrite waits for the owner' : 'the owner checks it';
  return `May be out of date — ${showcaseStaleCause(stale)}; ${where}.`;
}
