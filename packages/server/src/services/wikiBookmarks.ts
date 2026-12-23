/**
 * Wiki bookmarks — a reader's own "My bookmarks" (2/3) and the map's
 * "Start here" team list (3/3) in the Wiki tab, the one place REST and the
 * chat backend share:
 *
 *   - list: the caller's own + the team ones, `scope` on each, each list
 *     in its order (position);
 *   - add: a page (no heading) or a section of it, to `mine` (default) or
 *     `team`. The doc must be one the caller may read (services/repoDocs —
 *     a reader cannot bookmark a page hidden from readers). No label → the
 *     heading's text, else the page title (its first `#` heading), else the
 *     file name;
 *   - update (label, position) and remove: the caller's own, or a team one.
 *
 * View on the map is enough for the caller's own list: a view-only reader
 * keeps a personal list. The route / chat guard checks that before this
 * runs. Pinning, renaming, reordering or unpinning a team bookmark needs
 * edit on the map — checked here (lib/mapAccess), so REST and chat agree.
 */
import type { WikiBookmark } from '@mindblown/core';
import * as db from '../db/wikiBookmarks.js';
import { checkMapAccess } from '../lib/mapAccess.js';
import { readRepoDoc, RepoDocsError } from './repoDocs.js';

export class WikiBookmarkError extends Error {
  constructor(
    readonly status: 400 | 403 | 404,
    readonly code: 'VALIDATION_ERROR' | 'FORBIDDEN' | 'NOT_FOUND' | 'DOC_NOT_FOUND',
    message: string,
  ) {
    super(message);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const LABEL_MAX = 200;

export interface AddWikiBookmarkInput {
  docPath?: unknown;
  headingId?: unknown;
  label?: unknown;
  /** 'mine' (default) or 'team' — the map's "Start here" list, needs edit. */
  scope?: unknown;
}

export interface UpdateWikiBookmarkInput {
  label?: unknown;
  position?: unknown;
}

/** A team bookmark is changed only by people who can edit the map. */
async function requireTeamEdit(mapId: string, userId: string): Promise<void> {
  if (await checkMapAccess(userId, mapId, 'edit')) {
    throw new WikiBookmarkError(403, 'FORBIDDEN', 'Only people who can edit the map change its team bookmarks');
  }
}

export function listWikiBookmarks(mapId: string, userId: string): Promise<WikiBookmark[]> {
  return db.listWikiBookmarks(mapId, userId);
}

export async function addWikiBookmark(mapId: string, userId: string, input: AddWikiBookmarkInput): Promise<{ bookmark: WikiBookmark; created: boolean }> {
  const docPath = typeof input.docPath === 'string' ? input.docPath.trim() : '';
  if (!docPath) throw new WikiBookmarkError(400, 'VALIDATION_ERROR', 'docPath is required');
  if (input.headingId != null && typeof input.headingId !== 'string') throw new WikiBookmarkError(400, 'VALIDATION_ERROR', 'headingId must be a string');
  if (input.label != null && typeof input.label !== 'string') throw new WikiBookmarkError(400, 'VALIDATION_ERROR', 'label must be a string');
  if (input.scope != null && input.scope !== 'mine' && input.scope !== 'team') throw new WikiBookmarkError(400, 'VALIDATION_ERROR', "scope must be 'mine' or 'team'");
  const scope = input.scope === 'team' ? 'team' : 'mine';
  if (scope === 'team') await requireTeamEdit(mapId, userId);
  const headingId = (input.headingId as string | undefined)?.trim().toLowerCase() || null;
  let label = (input.label as string | undefined)?.trim() || null;

  let text: string;
  try {
    text = (await readRepoDoc(mapId, docPath, userId)).text;
  } catch (err) {
    if (err instanceof RepoDocsError && (err.code === 'NOT_FOUND' || err.code === 'NO_REPO')) {
      throw new WikiBookmarkError(404, 'DOC_NOT_FOUND', err.message);
    }
    // A forge hiccup (or a doc too large to read) must not lose the star: keep the label we have.
    if (!(err instanceof RepoDocsError)) throw err;
    text = '';
  }
  if (!label) label = defaultLabel(text, docPath, headingId);
  return db.addWikiBookmark(mapId, userId, { docPath, headingId, label: label.slice(0, LABEL_MAX) }, scope);
}

/**
 * The caller's own bookmark or a team one (edit needed); someone else's own
 * does not exist for this caller (404).
 */
async function mayChange(mapId: string, userId: string, bookmarkId: string): Promise<void> {
  const notFound = new WikiBookmarkError(404, 'NOT_FOUND', `Bookmark ${bookmarkId} not found`);
  if (!UUID.test(bookmarkId)) throw notFound;
  const row = await db.getWikiBookmarkOwner(mapId, bookmarkId);
  if (!row || (row.userId !== null && row.userId !== userId)) throw notFound;
  if (row.userId === null) await requireTeamEdit(mapId, userId);
}

export async function removeWikiBookmark(mapId: string, userId: string, bookmarkId: string): Promise<void> {
  await mayChange(mapId, userId, bookmarkId);
  await db.deleteWikiBookmark(bookmarkId);
}

/** Rename (`label`) and/or move (`position`, the list is ordered by it). */
export async function updateWikiBookmark(mapId: string, userId: string, bookmarkId: string, input: UpdateWikiBookmarkInput): Promise<WikiBookmark> {
  const patch: { label?: string; position?: number } = {};
  if (input.label !== undefined) {
    const label = typeof input.label === 'string' ? input.label.trim() : '';
    if (!label) throw new WikiBookmarkError(400, 'VALIDATION_ERROR', 'label must be a non-empty string');
    patch.label = label.slice(0, LABEL_MAX);
  }
  if (input.position !== undefined) {
    if (typeof input.position !== 'number' || !Number.isFinite(input.position)) throw new WikiBookmarkError(400, 'VALIDATION_ERROR', 'position must be a number');
    patch.position = input.position;
  }
  if (patch.label === undefined && patch.position === undefined) throw new WikiBookmarkError(400, 'VALIDATION_ERROR', 'label or position is required');
  await mayChange(mapId, userId, bookmarkId);
  return db.updateWikiBookmark(bookmarkId, userId, patch);
}

// ── Labels ─────────────────────────────────────────────────────────

/** The heading's text, else the page title, else the file name. */
export function defaultLabel(markdown: string, docPath: string, headingId: string | null): string {
  const headings = markdownHeadings(markdown);
  if (headingId) {
    const h = headings.find((x) => x.id === headingId);
    if (h) return h.text;
  }
  const title = headings.find((x) => x.depth === 1)?.text;
  return title || (docPath.split('/').pop() ?? docPath).replace(/\.(md|markdown)$/i, '');
}

/**
 * The ATX headings of a doc (fenced code skipped) with the anchor ids the
 * Wiki gives them — GitHub's slug, repeats numbered `-1`, `-2` (as
 * mindmap/src/docs.ts `remarkHeadingIds`).
 */
export function markdownHeadings(markdown: string): Array<{ depth: number; text: string; id: string }> {
  const out: Array<{ depth: number; text: string; id: string }> = [];
  const seen = new Map<string, number>();
  let fence: string | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (f) {
      if (fence === null) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const m = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
    if (!m) continue;
    const text = plainText(m[2]);
    const base = text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
    let id = base;
    while (seen.has(id)) {
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      id = `${base}-${n}`;
    }
    seen.set(id, 0);
    out.push({ depth: m[1].length, text, id });
  }
  return out;
}

/** Inline markdown as it reads: links to their text, images and HTML dropped, `*` and code marks gone. */
function plainText(s: string): string {
  return s
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/[*`]+/g, '')
    .trim();
}
