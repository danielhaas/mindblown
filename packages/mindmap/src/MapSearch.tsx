/**
 * The map-wide search box: wiki pages, files and tickets in one list
 * (useMapSearch.ts). The header's Search button and Ctrl/Cmd+K open it on
 * every tab, with the commands below the results (CommandPalette.tsx); the
 * phone has it in its tab bar (mobile/MobileViewer.tsx).
 *
 * Where a row leads is the caller's: this component finds, lists and moves
 * the selection. When nothing matches exactly it offers a new wiki page and
 * the Ask box, each only where the caller says the person has it — and only
 * once the wiki was searched too.
 */
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { Node } from '@mindblown/core';
import { Marked } from './Marked.js';
import { matchingSection, type SearchGroup, type SearchKind } from './mapSearch.js';
import { typeLabel, type FileRow } from './files.js';
import { useMapSearch, type KeptTexts } from './useMapSearch.js';

const INK = '#1e293b';
const MUTED = '#64748b';
const FAINT = '#94a3b8';
const HAIRLINE = '#e2e8f0';
const ACCENT = '#4f46e5';

const GROUP_LABEL: Record<SearchKind, string> = { pages: 'Wiki pages', files: 'Files', tickets: 'Tickets' };

export interface SearchRow {
  key: string;
  section: string;
  label: ReactNode;
  /** Second line. */
  detail?: ReactNode;
  shortcut?: string;
  run: () => void;
  /** The list stays open after it. */
  stay?: boolean;
  /** Of `moreRows`: it says what was typed, so it comes before close matches and the offers. */
  strong?: boolean;
}

export interface MapSearchProps {
  open: boolean;
  onClose: () => void;
  mapId: string | null;
  nodes: Record<string, Node>;
  rootNodeId: string | null;
  onOpenPage: (path: string, headingId: string | null) => void;
  onOpenFile: (row: FileRow) => void;
  onOpenTicket: (nodeId: string) => void;
  /** The matching tab with the search filled in; without it "Show all" lists the rest here. */
  onShowAll?: (kind: SearchKind, query: string, ids: string[]) => void;
  /** The rest of the wiki pages is listed here all the same: the Wiki tab would open on its start page, which has no list to fill. */
  allPagesHere?: boolean;
  /** Absent: no edit permission. */
  onCreatePage?: (title: string) => void;
  /** A new wiki page that is saved but not live yet, by its waiting change (the server lists those to editors only). */
  onOpenWaitingPage?: (changeId: string) => void;
  /** Absent: no Ask on this map. */
  onAsk?: (text: string) => void;
  /** Rows after the results (the palette's commands). */
  moreRows?: SearchRow[];
  /** Told of every change, for `moreRows`. */
  onQueryChange?: (query: string) => void;
  /** Full screen, larger rows. */
  mobile?: boolean;
}

export function MapSearch(props: MapSearchProps) {
  const kept = useRef<KeptTexts>(null);
  // Mounted per opening: each one starts empty.
  return props.open ? <OpenMapSearch {...props} kept={kept} /> : null;
}

const NONE: ReadonlySet<SearchKind> = new Set();

function OpenMapSearch({
  onClose,
  mapId,
  nodes,
  rootNodeId,
  onOpenPage,
  onOpenFile,
  onOpenTicket,
  onShowAll,
  allPagesHere = false,
  onCreatePage,
  onOpenWaitingPage,
  onAsk,
  moreRows = [],
  onQueryChange,
  mobile = false,
  kept,
}: MapSearchProps & { kept: RefObject<KeptTexts> }) {
  const [typed, setTyped] = useState('');
  const [expanded, setExpanded] = useState(NONE);
  const search = useMapSearch({ mapId, nodes, rootNodeId, typed, all: expanded, kept });
  /** The selected row, by key: rows that load later don't move the selection. Null = the first one, once all is searched. */
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const text = typed.trim();
  const { query, groups } = search;

  const pathOf = (nodeId: string): string => {
    const parts: string[] = [];
    for (let n = nodes[nodes[nodeId]?.parentId ?? '']; n && n.id !== rootNodeId; n = nodes[n.parentId ?? '']) parts.unshift(n.text);
    return parts.join(' › ');
  };

  const groupRows = (g: SearchGroup): SearchRow[] => {
    const section = g.close ? `${GROUP_LABEL[g.kind]} · close matches` : GROUP_LABEL[g.kind];
    const own = g.hits.map((h): SearchRow => {
      const snippet = h.snippet && <Marked text={h.snippet} marks={h.marks} />;
      if (g.kind === 'pages') {
        const topic = search.pageTopic(h.path);
        return {
          key: `page-${h.path}`,
          section,
          label: topic ? (
            <>
              {h.title} <span style={{ fontSize: mobile ? 13 : 11, fontWeight: 400, color: MUTED }}>{topic}</span>
            </>
          ) : (
            h.title
          ),
          detail: snippet || h.path,
          run: () => onOpenPage(h.path, matchingSection(search.pageText(h.path) ?? '', query)),
        };
      }
      if (g.kind === 'files') {
        const row = search.file(h.path)!;
        return {
          key: `file-${h.path}`,
          section,
          label: h.title,
          detail: (
            <>
              {typeLabel(row.attachment)} · {row.mapLevel ? 'on the map' : <>on {snippet || row.node.text}</>}
            </>
          ),
          run: () => onOpenFile(row),
        };
      }
      const path = pathOf(h.path);
      return {
        key: `ticket-${h.path}`,
        section,
        label: h.title,
        detail: (path || snippet) && (
          <>
            {path && <span style={{ display: 'block' }}>{path}</span>}
            {snippet}
          </>
        ),
        run: () => onOpenTicket(h.path),
      };
    });
    if (!g.more) return own;
    const here = !onShowAll || (allPagesHere && g.kind === 'pages');
    return [
      ...own,
      {
        key: `all-${g.kind}`,
        section,
        label: <span style={{ color: ACCENT }}>Show all {GROUP_LABEL[g.kind].toLowerCase()}</span>,
        run: () => (here ? setExpanded(new Set([...expanded, g.kind])) : onShowAll(g.kind, query, search.allIds(g.kind))),
        stay: here,
      },
    ];
  };

  /** Everything was searched and nothing has all the words. */
  const settled = text !== '' && query === text && search.wiki !== 'loading';
  const nothingExact = settled && groups.every((g) => g.close);
  const rows: SearchRow[] = [
    ...groups.filter((g) => !g.close).flatMap(groupRows),
    ...search.waitingPages.map((c): SearchRow => ({ key: `waiting-${c.id}`, section: 'Wiki pages not live yet', label: c.edit.title, detail: c.edit.reason, run: () => onOpenWaitingPage?.(c.id) })),
    ...moreRows.filter((r) => r.strong),
    ...groups.filter((g) => g.close).flatMap(groupRows),
  ];
  // Both live in the wiki: without a readable repository there is no page to add and no Ask box.
  if (nothingExact && search.wiki === 'ready') {
    if (onCreatePage && search.waitingPages.length === 0) rows.push({ key: 'create-page', section: 'Not what you are looking for?', label: `Create a page called '${text}'`, run: () => onCreatePage(text) });
    if (onAsk) rows.push({ key: 'ask', section: 'Not what you are looking for?', label: `Ask '${text}'`, run: () => onAsk(text) });
  }
  const shown = new Set(rows.map((r) => r.key));
  rows.push(...moreRows.filter((r) => !shown.has(r.key)));

  const pinned = rows.findIndex((r) => r.key === activeKey);
  // Nothing is selected while a better row may still come: Enter must not run a command instead.
  const activeIndex = pinned >= 0 ? pinned : text === '' || settled ? 0 : -1;
  const firstFound = query === text && groups.length > 0 ? rows[0].key : null;
  useEffect(() => {
    if (pinned < 0) setActiveKey(firstFound);
  }, [pinned, firstFound]);
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex]);

  const run = (row: SearchRow) => {
    if (!row.stay) onClose();
    row.run();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = rows[activeIndex + (e.key === 'ArrowDown' ? 1 : -1)];
      if (next) setActiveKey(next.key);
    } else if (e.key === 'Enter' && e.target === inputRef.current) {
      e.preventDefault();
      // While the results still catch up with the typing, Enter would open an old one.
      if (rows[activeIndex] && query === text) run(rows[activeIndex]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  };

  const change = (value: string) => {
    setTyped(value);
    setActiveKey(null);
    setExpanded(NONE);
    onQueryChange?.(value);
  };

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1000,
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'center',
        paddingTop: mobile ? 0 : 80,
        background: 'rgba(0,0,0,0.3)',
        backdropFilter: 'blur(2px)',
      }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-label="Search this map"
        style={{
          background: '#fff',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          boxSizing: 'border-box',
          ...(mobile
            ? { width: '100%', height: '100dvh', paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)' }
            : { width: 560, maxWidth: '90vw', maxHeight: 'min(560px, calc(100vh - 120px))', borderRadius: 12, boxShadow: '0 16px 48px rgba(0,0,0,0.15)' }),
        }}
        onKeyDown={onKeyDown}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '12px 16px', borderBottom: `1px solid ${HAIRLINE}` }}>
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-label="Search this map"
            aria-expanded={rows.length > 0}
            aria-controls={listId}
            aria-activedescendant={rows[activeIndex] ? `${listId}-${activeIndex}` : undefined}
            autoComplete="off"
            value={typed}
            onChange={(e) => change(e.target.value)}
            placeholder={mobile ? 'Search wiki, files, tickets…' : 'Search wiki pages, files and tickets, or type a command…'}
            style={{ flex: 1, minWidth: 0, border: 'none', outline: 'none', fontSize: mobile ? 16 : 15, fontFamily: 'inherit', color: INK, background: 'transparent' }}
          />
          {mobile && (
            <button type="button" onClick={onClose} style={{ border: 'none', background: 'none', color: ACCENT, fontSize: 15, padding: '0 4px' }}>
              Close
            </button>
          )}
        </div>

        {/* What the search has to say; the rows follow. */}
        <div role="status" style={{ fontSize: 13, color: MUTED }}>
          {text !== '' && search.wiki === 'loading' && <div style={noteStyle}>Searching the wiki…</div>}
          {text !== '' && search.wiki === 'error' && <div style={noteStyle}>The wiki could not be read, so its pages are not searched.</div>}
          {nothingExact && (
            <div style={{ ...noteStyle, color: INK, overflowWrap: 'anywhere' }}>
              {groups.length === 0 ? 'Nothing found for' : 'No exact match for'} '{text}'.
            </div>
          )}
        </div>

        <div ref={listRef} id={listId} role="listbox" aria-label="Results" style={{ flex: 1, overflowY: 'auto', padding: '4px 0' }}>
          {rows.map((row, i) => (
            <div key={row.key} role="presentation">
              {row.section !== rows[i - 1]?.section && (
                <div
                  role="presentation"
                  style={{ padding: '8px 16px 4px', fontSize: 10, fontWeight: 600, color: FAINT, textTransform: 'uppercase', letterSpacing: '0.05em' }}
                >
                  {row.section}
                </div>
              )}
              <div
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === activeIndex}
                onClick={() => run(row)}
                onMouseMove={() => row.key !== activeKey && setActiveKey(row.key)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  padding: '8px 16px',
                  margin: '0 4px',
                  minHeight: mobile ? 44 : undefined,
                  boxSizing: 'border-box',
                  borderRadius: 6,
                  cursor: 'pointer',
                  background: i === activeIndex ? '#f1f5f9' : 'transparent',
                }}
              >
                <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                  <span style={{ fontSize: mobile ? 15 : 13, color: INK, fontWeight: 500 }}>{row.label}</span>
                  {row.detail && <span style={{ display: 'block', fontSize: mobile ? 13 : 11, color: MUTED }}>{row.detail}</span>}
                </span>
                {row.shortcut && !mobile && <kbd style={kbdStyle}>{row.shortcut}</kbd>}
              </div>
            </div>
          ))}
        </div>

        {!mobile && (
          <div style={{ padding: '8px 16px', borderTop: `1px solid ${HAIRLINE}`, display: 'flex', gap: 12, fontSize: 11, color: FAINT }}>
            <span><kbd style={{ fontFamily: 'monospace' }}>↑↓</kbd> navigate</span>
            <span><kbd style={{ fontFamily: 'monospace' }}>↵</kbd> open</span>
            <span><kbd style={{ fontFamily: 'monospace' }}>Esc</kbd> close</span>
          </div>
        )}
      </div>
    </div>
  );
}

const noteStyle: React.CSSProperties = { padding: '10px 16px 4px' };

const kbdStyle: React.CSSProperties = {
  fontSize: 11,
  color: FAINT,
  background: '#f1f5f9',
  padding: '2px 6px',
  borderRadius: 4,
  fontFamily: 'monospace',
  border: `1px solid ${HAIRLINE}`,
  flexShrink: 0,
};
