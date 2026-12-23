/**
 * Wiki bookmarks 2/3 — the reader's own "My bookmarks" in the Wiki tab —
 * and 3/3, the team's "Start here" list every reader sees.
 *
 *   - `useWikiBookmarks`: the list for the map, a star toggle (own list), a
 *     pin toggle (team list) and rename/move — each updates at once and
 *     rolls back with a toast when the server refuses;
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
import { MapLabel } from './WikiPageList.js';

const ACCENT = '#2563eb';
const INK = '#0f172a';
const MUTED = '#64748b';
const FAINT = '#94a3b8';
const STAR = '#f59e0b';
const HAIRLINE = '#e2e8f0';

type Scope = WikiBookmark['scope'];

export interface WikiBookmarksApi {
  /** Null while loading (or the map has none loaded yet). */
  bookmarks: WikiBookmark[] | null;
  /** The bookmark of this page / section in the caller's own list (default) or the team's, if any. */
  find: (docPath: string, headingId: string | null, scope?: Scope) => WikiBookmark | undefined;
  /** Add to / take off the caller's own list (default) or the team's ("Pin for the team" — editors). */
  toggle: (docPath: string, headingId: string | null, label: string, scope?: Scope) => void;
  remove: (bookmark: WikiBookmark) => void;
  /** Rename and/or move one (the team list: editors). */
  update: (bookmark: WikiBookmark, patch: { label?: string; position?: number }) => void;
  /** Read the lists again: something else pinned pages. */
  reload: () => Promise<void>;
}

const sameTarget = (b: WikiBookmark, docPath: string, headingId: string | null, scope: Scope = 'mine') =>
  b.scope === scope && b.docPath === docPath && b.headingId === headingId;

const byPosition = (a: WikiBookmark, b: WikiBookmark) => a.position - b.position;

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

  const find = useCallback(
    (docPath: string, headingId: string | null, scope: Scope = 'mine') => bookmarks?.find((b) => sameTarget(b, docPath, headingId, scope)),
    [bookmarks],
  );

  const remove = useCallback((bookmark: WikiBookmark) => {
    const forMap = mapRef.current;
    if (!forMap) return;
    setBookmarks((list) => list?.filter((b) => b.id !== bookmark.id) ?? list);
    // Not saved yet: the add's answer finds it gone and removes it then.
    if (bookmark.id.startsWith('pending-')) return;
    api.removeWikiBookmark(forMap, bookmark.id).catch((err) => {
      if (mapRef.current !== forMap) return;
      setBookmarks((list) => (list && !list.some((b) => b.id === bookmark.id) ? [...list, bookmark].sort(byPosition) : list));
      showToast(`Could not remove the bookmark — ${message(err)}`, undefined, { warn: true });
    });
  }, []);

  const toggle = useCallback(
    (docPath: string, headingId: string | null, label: string, scope: Scope = 'mine') => {
      const forMap = mapRef.current;
      if (!forMap) return;
      const existing = listRef.current?.find((b) => sameTarget(b, docPath, headingId, scope));
      if (existing) {
        remove(existing);
        return;
      }
      const pending: WikiBookmark = {
        id: `pending-${Math.random().toString(36).slice(2)}`,
        mapId: forMap,
        scope,
        docPath,
        headingId,
        label,
        position: Math.max(0, ...(listRef.current ?? []).filter((b) => b.scope === scope).map((b) => b.position)) + 1,
        createdBy: null,
        createdAt: new Date().toISOString(),
      };
      setBookmarks((list) => [...(list ?? []), pending]);
      api.addWikiBookmark(forMap, scope === 'team' ? { docPath, headingId, label, scope } : { docPath, headingId, label }).then(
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
          showToast(`Could not ${scope === 'team' ? 'pin it for the team' : 'save the bookmark'} — ${message(err)}`, undefined, { warn: true });
        },
      );
    },
    [remove],
  );

  const update = useCallback((bookmark: WikiBookmark, patch: { label?: string; position?: number }) => {
    const forMap = mapRef.current;
    // Not saved yet: nothing to change on the server.
    if (!forMap || bookmark.id.startsWith('pending-')) return;
    const before = listRef.current?.find((b) => b.id === bookmark.id) ?? bookmark;
    setBookmarks((list) => list?.map((b) => (b.id === bookmark.id ? { ...b, ...patch } : b)) ?? list);
    api.updateWikiBookmark(forMap, bookmark.id, patch).then(
      (saved) => mapRef.current === forMap && setBookmarks((list) => list?.map((b) => (b.id === saved.id ? saved : b)) ?? list),
      (err) => {
        if (mapRef.current !== forMap) return;
        setBookmarks((list) => list?.map((b) => (b.id === before.id ? before : b)) ?? list);
        showToast(`Could not change the bookmark — ${message(err)}`, undefined, { warn: true });
      },
    );
  }, []);

  const reload = useCallback(async () => {
    const forMap = mapRef.current;
    if (!forMap) return;
    const list = await api.listWikiBookmarks(forMap).catch(() => null);
    if (list && mapRef.current === forMap) setBookmarks(list);
  }, []);

  return useMemo(() => ({ bookmarks, find, toggle, remove, update, reload }), [bookmarks, find, toggle, remove, update, reload]);
}

/** The bookmarks, the page on screen and whether the reader may pin for the team — what a heading's star and pin need. */
export const WikiBookmarksContext = createContext<(WikiBookmarksApi & { docPath: string | null; canEdit: boolean }) | null>(null);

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

/**
 * "Pin for the team" beside the star — people who can edit the map only:
 * puts the page / section on the map's "Start here" list every reader sees.
 */
export function PinButton({ docPath: path, headingId, label }: { docPath?: string; headingId: string | null; label: (button: HTMLElement) => string }) {
  const ctx = useContext(WikiBookmarksContext);
  const docPath = path ?? ctx?.docPath;
  if (!ctx || !docPath || !ctx.canEdit) return null;
  const on = !!ctx.find(docPath, headingId, 'team');
  const what = headingId ? 'section' : 'page';
  const text = on ? `Unpin this ${what} from Start here` : `Pin this ${what} for the team`;
  return (
    <button
      type="button"
      className="mb-docs-star mb-docs-pin"
      aria-label={text}
      aria-pressed={on}
      title={on ? 'Unpin from the team\'s Start here' : 'Pin for the team — every reader sees it under Start here'}
      data-on={on ? 'true' : undefined}
      onClick={(e) => ctx.toggle(docPath, headingId, label(e.currentTarget), 'team')}
      style={{ color: on ? ACCENT : undefined }}
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill={on ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
        <path d="M9 3h6l-1 6 4 4H6l4-4z" />
        <path d="M12 13v8" />
      </svg>
    </button>
  );
}

/** Where a bookmark sits among its neighbours after `dragged` is dropped onto `target` (the list ordered by position). */
export function droppedPosition(list: WikiBookmark[], draggedId: string, targetId: string): number | null {
  const from = list.findIndex((b) => b.id === draggedId);
  const to = list.findIndex((b) => b.id === targetId);
  if (from < 0 || to < 0 || from === to) return null;
  const rest = list.filter((b) => b.id !== draggedId);
  // Dragged down it lands after the target, dragged up before it — at
  // index `to` of the list without it either way.
  const prev = rest[to - 1];
  const next = rest[to];
  if (prev && next) return (prev.position + next.position) / 2;
  if (next) return next.position - 1;
  return prev ? prev.position + 1 : 0;
}

/**
 * "Start here" — the team's bookmarks at the top of the Wiki sidebar, for
 * every reader, in the order the team set; nothing when there are none.
 * Readers get the list only (a page gone from the repo is left out).
 * Editors drag to reorder, rename inline and unpin; they see a gone page
 * greyed so they can unpin it.
 */
export function StartHere({
  bookmarks,
  docExists,
  current,
  canEdit,
  onOpen,
  onRemove,
  onUpdate,
}: {
  bookmarks: WikiBookmark[] | null;
  docExists: (path: string) => boolean;
  current: string | null;
  canEdit: boolean;
  onOpen: (b: WikiBookmark) => void;
  onRemove: (b: WikiBookmark) => void;
  onUpdate: (b: WikiBookmark, patch: { label?: string; position?: number }) => void;
}) {
  const [renaming, setRenaming] = useState<string | null>(null);
  const [dragged, setDragged] = useState<string | null>(null);
  const team = (bookmarks ?? []).filter((b) => b.scope === 'team' && (canEdit || docExists(b.docPath))).sort(byPosition);
  if (team.length === 0) return null;
  return (
    <nav aria-label="Start here" style={{ padding: '6px 0 4px', borderBottom: `1px solid ${HAIRLINE}`, background: '#f8fafc' }}>
      <div style={{ padding: '8px 14px 2px', fontSize: 11, fontWeight: 600, color: MUTED, textTransform: 'uppercase', letterSpacing: 0.4 }}>Start here</div>
      {team.map((b) => {
        const gone = !docExists(b.docPath);
        const active = !gone && b.docPath === current && !b.headingId;
        if (renaming === b.id) {
          const done = (input: HTMLInputElement, save: boolean) => {
            // Once: Enter / Escape unmount the input, which may fire a blur after.
            if (input.dataset.done) return;
            input.dataset.done = 'true';
            setRenaming(null);
            const label = input.value.trim();
            if (save && label && label !== b.label) onUpdate(b, { label });
          };
          return (
            <div key={b.id} style={{ padding: '2px 10px' }}>
              <input
                autoFocus
                defaultValue={b.label}
                maxLength={200}
                aria-label={`New name for ${b.label}`}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') done(e.currentTarget, true);
                  if (e.key === 'Escape') done(e.currentTarget, false);
                }}
                onBlur={(e) => done(e.currentTarget, true)}
                style={{ width: '100%', boxSizing: 'border-box', font: 'inherit', fontSize: 13, padding: '3px 6px', border: `1px solid ${ACCENT}`, borderRadius: 4 }}
              />
            </div>
          );
        }
        return (
          <div
            key={b.id}
            className="mb-docs-bookmark"
            draggable={canEdit}
            onDragStart={canEdit ? (e) => {
              setDragged(b.id);
              e.dataTransfer?.setData('text/plain', b.id);
            } : undefined}
            onDragEnd={canEdit ? () => setDragged(null) : undefined}
            onDragOver={canEdit && dragged ? (e) => e.preventDefault() : undefined}
            onDrop={canEdit ? (e) => {
              e.preventDefault();
              const from = dragged ?? e.dataTransfer?.getData('text/plain');
              setDragged(null);
              if (!from) return;
              const position = droppedPosition(team, from, b.id);
              const moved = team.find((x) => x.id === from);
              if (position !== null && moved) onUpdate(moved, { position });
            } : undefined}
            title={canEdit ? 'Drag to reorder' : undefined}
            style={{ display: 'flex', alignItems: 'center', opacity: dragged === b.id ? 0.4 : 1, cursor: canEdit ? 'grab' : undefined }}
          >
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
            {canEdit && (
              <>
                <button
                  type="button"
                  className="mb-docs-bookmark-remove mb-docs-bookmark-rename"
                  aria-label={`Rename ${b.label}`}
                  title="Rename"
                  onClick={() => setRenaming(b.id)}
                >
                  ✎
                </button>
                <button
                  type="button"
                  className="mb-docs-bookmark-remove"
                  style={gone ? { opacity: 1 } : undefined}
                  aria-label={`Unpin ${b.label}`}
                  title="Unpin from Start here"
                  onClick={() => onRemove(b)}
                >
                  ×
                </button>
              </>
            )}
          </div>
        );
      })}
    </nav>
  );
}

/** The team's "Start here" links on the Wiki's start page (WikiStart.tsx); nothing when there are none. */
export function StartHereLinks({
  bookmarks,
  docExists,
  onOpen,
  mapOf,
}: {
  bookmarks: WikiBookmark[] | null;
  docExists: (path: string) => boolean;
  onOpen: (b: WikiBookmark) => void;
  /** The product wiki names each link's map. */
  mapOf?: (b: WikiBookmark) => string;
}) {
  const team = (bookmarks ?? []).filter((b) => b.scope === 'team' && docExists(b.docPath)).sort(byPosition);
  if (team.length === 0) return null;
  return (
    <section aria-label="Start here links" style={{ margin: '0 0 16px', padding: '10px 14px', border: `1px solid ${HAIRLINE}`, borderRadius: 8, background: '#f8fafc' }}>
      <div style={{ fontSize: 12, fontWeight: 600, color: MUTED, marginBottom: 4 }}>Start here</div>
      <ol style={{ margin: 0, paddingLeft: 20 }}>
        {team.map((b) => (
          <li key={b.id} style={{ margin: '2px 0' }}>
            <button type="button" onClick={() => onOpen(b)} style={{ padding: 0, border: 'none', background: 'none', color: ACCENT, cursor: 'pointer', font: 'inherit', fontSize: 14, textAlign: 'left' }}>
              {b.label}
            </button>
            {mapOf && <MapLabel name={mapOf(b)} />}
          </li>
        ))}
      </ol>
    </section>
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
  .mb-docs-pin:hover { color: ${ACCENT}; }
  .mb-docs-bookmark-rename { margin-right: 0; font-size: 12px; }
  .mb-docs-bookmark-rename:hover { color: ${ACCENT}; }
`;
