/**
 * Wiki bookmarks 2/3 — the reader's own "My bookmarks" in the Wiki tab.
 *
 *   - `useWikiBookmarks`: the list for the map, and a star toggle that
 *     updates at once and rolls back with a toast when the server refuses;
 *   - `BookmarkStar`: the star in the page header (the page) and beside each
 *     heading's link icon (that section) — filled when bookmarked. It reads
 *     the list from `WikiBookmarksContext`, so the memoised markdown
 *     components stay as they are and only the stars re-render;
 *   - `MyBookmarks`: the sidebar section, hidden when empty. A bookmark
 *     whose page is gone shows greyed ("page moved or deleted") and can
 *     still be removed.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { WikiBookmark } from '@mindblown/core';
import * as api from './api.js';
import { showToast } from './toast.js';

const ACCENT = '#2563eb';
const INK = '#0f172a';
const MUTED = '#64748b';
const FAINT = '#94a3b8';
const STAR = '#f59e0b';
const HAIRLINE = '#e2e8f0';

export interface WikiBookmarksApi {
  /** Null while loading (or the map has none loaded yet). */
  bookmarks: WikiBookmark[] | null;
  /** The caller's own bookmark of this page / section, if any. */
  find: (docPath: string, headingId: string | null) => WikiBookmark | undefined;
  toggle: (docPath: string, headingId: string | null, label: string) => void;
  remove: (bookmark: WikiBookmark) => void;
}

const sameTarget = (b: WikiBookmark, docPath: string, headingId: string | null) => b.scope === 'mine' && b.docPath === docPath && b.headingId === headingId;

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function useWikiBookmarks(mapId: string | null): WikiBookmarksApi {
  const [bookmarks, setBookmarks] = useState<WikiBookmark[] | null>(null);
  const mapRef = useRef(mapId);
  mapRef.current = mapId;
  const listRef = useRef(bookmarks);
  listRef.current = bookmarks;

  useEffect(() => {
    setBookmarks(null);
    if (!mapId) return;
    let cancelled = false;
    api.listWikiBookmarks(mapId).then(
      (list) => !cancelled && setBookmarks(list),
      () => !cancelled && setBookmarks([]),
    );
    return () => {
      cancelled = true;
    };
  }, [mapId]);

  const find = useCallback((docPath: string, headingId: string | null) => bookmarks?.find((b) => sameTarget(b, docPath, headingId)), [bookmarks]);

  const remove = useCallback((bookmark: WikiBookmark) => {
    const forMap = mapRef.current;
    if (!forMap) return;
    setBookmarks((list) => list?.filter((b) => b.id !== bookmark.id) ?? list);
    // Not saved yet: the add's answer finds it gone and removes it then.
    if (bookmark.id.startsWith('pending-')) return;
    api.removeWikiBookmark(forMap, bookmark.id).catch((err) => {
      if (mapRef.current !== forMap) return;
      setBookmarks((list) => (list && !list.some((b) => b.id === bookmark.id) ? [...list, bookmark].sort((a, b) => a.position - b.position) : list));
      showToast(`Could not remove the bookmark — ${message(err)}`, undefined, { warn: true });
    });
  }, []);

  const toggle = useCallback(
    (docPath: string, headingId: string | null, label: string) => {
      const forMap = mapRef.current;
      if (!forMap) return;
      const existing = listRef.current?.find((b) => sameTarget(b, docPath, headingId));
      if (existing) {
        remove(existing);
        return;
      }
      const pending: WikiBookmark = {
        id: `pending-${Math.random().toString(36).slice(2)}`,
        mapId: forMap,
        scope: 'mine',
        docPath,
        headingId,
        label,
        position: Math.max(0, ...(listRef.current ?? []).map((b) => b.position)) + 1,
        createdBy: null,
        createdAt: new Date().toISOString(),
      };
      setBookmarks((list) => [...(list ?? []), pending]);
      api.addWikiBookmark(forMap, { docPath, headingId, label }).then(
        (saved) => {
          if (mapRef.current !== forMap) return;
          const stillWanted = listRef.current?.some((b) => b.id === pending.id) ?? false;
          if (!stillWanted) {
            // Un-starred while the add was on its way: remove what was saved.
            api.removeWikiBookmark(forMap, saved.id).catch(() => {});
            return;
          }
          setBookmarks((list) => list?.map((b) => (b.id === pending.id ? saved : b)).filter((b, i, all) => all.findIndex((x) => x.id === b.id) === i) ?? list);
        },
        (err) => {
          if (mapRef.current !== forMap) return;
          setBookmarks((list) => list?.filter((b) => b.id !== pending.id) ?? list);
          showToast(`Could not save the bookmark — ${message(err)}`, undefined, { warn: true });
        },
      );
    },
    [remove],
  );

  return useMemo(() => ({ bookmarks, find, toggle, remove }), [bookmarks, find, toggle, remove]);
}

/** The bookmarks and the page on screen — what a heading's star needs. */
export const WikiBookmarksContext = createContext<(WikiBookmarksApi & { docPath: string | null }) | null>(null);

/**
 * The star: fills when the page (headingId null) or section is in My
 * bookmarks. `docPath` defaults to the page on screen; `label` is read when
 * clicked, from the star's own button (a heading reads its text).
 */
export function BookmarkStar({ docPath: path, headingId, label }: { docPath?: string; headingId: string | null; label: (button: HTMLElement) => string }) {
  const ctx = useContext(WikiBookmarksContext);
  const docPath = path ?? ctx?.docPath;
  if (!ctx || !docPath) return null;
  const on = !!ctx.find(docPath, headingId);
  const what = headingId ? 'section' : 'page';
  const text = on ? `Remove this ${what} from My bookmarks` : `Bookmark this ${what}`;
  return (
    <button
      type="button"
      className="mb-docs-star"
      aria-label={text}
      aria-pressed={on}
      title={text}
      data-on={on ? 'true' : undefined}
      onClick={(e) => ctx.toggle(docPath, headingId, label(e.currentTarget))}
      style={{ color: on ? STAR : undefined }}
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill={on ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 2.5l2.9 6.1 6.6.8-4.9 4.6 1.3 6.6L12 17.3l-5.9 3.3 1.3-6.6-4.9-4.6 6.6-.8z" />
      </svg>
    </button>
  );
}

/** "My bookmarks" at the top of the Wiki sidebar; nothing when the reader has none. */
export function MyBookmarks({
  bookmarks,
  docExists,
  current,
  onOpen,
  onRemove,
}: {
  bookmarks: WikiBookmark[] | null;
  docExists: (path: string) => boolean;
  current: string | null;
  onOpen: (b: WikiBookmark) => void;
  onRemove: (b: WikiBookmark) => void;
}) {
  const mine = (bookmarks ?? []).filter((b) => b.scope === 'mine');
  if (mine.length === 0) return null;
  return (
    <nav aria-label="My bookmarks" style={{ padding: '6px 0 4px', borderBottom: `1px solid ${HAIRLINE}` }}>
      <div style={{ padding: '8px 14px 2px', fontSize: 11, fontWeight: 600, color: MUTED, textTransform: 'uppercase', letterSpacing: 0.4 }}>My bookmarks</div>
      {mine.map((b) => {
        const gone = !docExists(b.docPath);
        const active = !gone && b.docPath === current && !b.headingId;
        return (
          <div key={b.id} className="mb-docs-bookmark" style={{ display: 'flex', alignItems: 'center' }}>
            <button
              type="button"
              className="mb-docs-item"
              disabled={gone}
              onClick={() => onOpen(b)}
              title={gone ? `${b.docPath} — page moved or deleted` : b.headingId ? `${b.docPath} § ${b.headingId}` : b.docPath}
              aria-current={active ? 'page' : undefined}
              style={{ flex: 1, minWidth: 0, background: 'transparent', color: gone ? FAINT : active ? ACCENT : INK, cursor: gone ? 'default' : 'pointer' }}
            >
              <span style={{ textDecoration: gone ? 'line-through' : undefined }}>{b.label}</span>
              {gone && <span style={{ display: 'block', fontSize: 11, color: FAINT }}>page moved or deleted</span>}
            </button>
            <button
              type="button"
              className="mb-docs-bookmark-remove"
              style={gone ? { opacity: 1 } : undefined}
              aria-label={`Remove bookmark ${b.label}`}
              title="Remove bookmark"
              onClick={() => onRemove(b)}
            >
              ×
            </button>
          </div>
        );
      })}
    </nav>
  );
}

export const WIKI_BOOKMARKS_CSS = `
  .mb-docs-star { margin-left: 4px; padding: 2px; border: none; background: none; color: ${FAINT}; cursor: pointer; vertical-align: middle; line-height: 0; border-radius: 4px; user-select: none; -webkit-user-select: none; }
  .mb-docs-star:hover { color: ${STAR}; }
  .mb-md :is(h1, h2, h3, h4) .mb-docs-star:not([data-on]) { opacity: 0; }
  .mb-md :is(h1, h2, h3, h4):hover .mb-docs-star, .mb-docs-star:focus-visible { opacity: 1; }
  .mb-docs-bookmark-remove { margin-right: 8px; padding: 0 4px; border: none; background: none; color: ${FAINT}; font-size: 14px; cursor: pointer; border-radius: 4px; opacity: 0; }
  .mb-docs-bookmark:hover .mb-docs-bookmark-remove, .mb-docs-bookmark-remove:focus-visible { opacity: 1; }
  .mb-docs-bookmark-remove:hover { color: #dc2626; }
`;
