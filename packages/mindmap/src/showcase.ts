/**
 * Pure helpers for the Showcase tab (ShowcaseView.tsx): which chapters a
 * reader sees, the audience's suggested path, what a source links to,
 * the "About this showcase" lines, and the per-reader read marks.
 */
import type { Showcase, ShowcaseAudience, ShowcaseChapterView, ShowcaseSource } from '@mindblown/core';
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
 * it. (The freshness line — how far the code moved since — comes with the
 * freshness check; until then the commit and its date say how old it is.)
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
