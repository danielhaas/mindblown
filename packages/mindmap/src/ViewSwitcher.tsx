/**
 * The view tabs above the map (App.tsx): the role's tabs (roles.ts) in
 * on-screen order, plus Setup for the map's admins in every role. A
 * view-only reader gets Wiki, Overview, Kanban and Releases on the bar and
 * the rest under "More". Tabs the width has no room for go under "More" too,
 * for everyone; Wiki and the open tab stay on the bar (headerFit.ts).
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { ActiveView } from './store.js';
import type { ViewRole } from './roles.js';
import { isTabShown } from './roles.js';
import { fitTabs, TAB_GAP } from './headerFit.js';

export const VIEW_TABS: { id: ActiveView; label: string; enabled: boolean }[] = [
  // My page (1/7): the idea-giver's landing — and anyone's, one click away (roles.ts).
  { id: 'me', label: 'My page', enabled: true },
  // Role landing pages (roles.ts): the stakeholder's one-screen digest and
  // the PM's Monday cockpit. Listed first so they lead when their role is on.
  { id: 'digest', label: 'Overview', enabled: true },
  { id: 'cockpit', label: 'Today', enabled: true },
  // The Leidang operator surface (Dispatch + Fleet cards). Own tab so
  // nobody has to know it hides inside Today (it used to, and nobody found it).
  // Also holds Questions (/leidang-asks in the browser), answered there
  // instead of in the terminal round.
  { id: 'fleet', label: 'Fleet', enabled: true },
  { id: 'mindmap', label: 'Mindmap', enabled: true },
  { id: 'kanban', label: 'Kanban', enabled: true },
  { id: 'gantt', label: 'Gantt', enabled: true },
  { id: 'releases', label: 'Releases', enabled: true },
  { id: 'requirements', label: 'Requirements', enabled: true },
  // Reads the same requirement nodes as the register, for the opposite
  // reader: "how do I check this?" rather than "where does this stand?".
  // Sits next to it so the switch between the two is one click.
  { id: 'guide', label: 'How to verify', enabled: true },
  // The shared shelf: every file and link hung anywhere in the map, plus
  // a place to drop what belongs to the map rather than to one node.
  { id: 'files', label: 'Files', enabled: true },
  // The repo's docs/ as a wiki, plus its other markdown — read in place (#550, epic 99c56387).
  // Also the map's tour (the showcase, Wiki 3/5) — so every lens shows it (roles.ts).
  { id: 'wiki', label: 'Wiki', enabled: true },
  { id: 'list', label: 'List', enabled: true },
  { id: 'calendar', label: 'Calendar', enabled: true },
  { id: 'hill', label: 'Hill Chart', enabled: true },
  { id: 'workload', label: 'Workload', enabled: true },
  // The setup catalogue for this map (#722) — map admins only (ViewSwitcher).
  { id: 'setup', label: 'Setup', enabled: true },
];

/**
 * A view-only reader's tabs on the bar (the rest under "More"): what they
 * read the project by. Search is the header's own button beside them.
 */
export const VIEW_ONLY_TABS: ActiveView[] = ['me', 'wiki', 'digest', 'kanban', 'releases'];

/** Which shown tabs sit on the bar and which under "More". */
export function splitTabs(shown: ActiveView[], viewOnly: boolean): { bar: ActiveView[]; more: ActiveView[] } {
  if (!viewOnly) return { bar: shown, more: [] };
  // Setup is the admins' — never a reader's (isTabShown already drops it).
  const bar = VIEW_TABS.map((t) => t.id).filter((id) => VIEW_ONLY_TABS.includes(id));
  const more = shown.filter((id) => !VIEW_ONLY_TABS.includes(id) && id !== 'setup');
  return { bar, more };
}

const STRIP_PADDING = 2;
const MORE_MARGIN = 2;

const label = (id: ActiveView) => VIEW_TABS.find((t) => t.id === id)?.label ?? id;

export function ViewSwitcher({
  active,
  role,
  isMapAdmin,
  viewOnly = false,
  onChange,
  badges = {},
  onWidths,
}: {
  active: ActiveView;
  role: ViewRole;
  /** Setup is the map admins' tab — a permission, not a lens. */
  isMapAdmin: boolean;
  /** View access on the map: a few tabs on the bar, the rest under "More". */
  viewOnly?: boolean;
  onChange: (v: ActiveView) => void;
  /** A count on a tab (e.g. showcase suggestions waiting on an admin); 0 or absent = none. */
  badges?: Partial<Record<ActiveView, number>>;
  /** What the tabs take: all of them on the bar, and at the least — for the header's other buttons. */
  onWidths?: (w: { natural: number; min: number }) => void;
}) {
  const shown = VIEW_TABS.filter((tab) => isTabShown(role, tab.id, active, isMapAdmin)).map((t) => t.id);
  const split = splitTabs(shown, viewOnly);
  const pinned = split.bar.filter((id) => id === 'wiki' || id === active);
  const alwaysMore = split.more.length > 0;
  const moreLabel = split.more.includes(active) ? `More: ${label(active)}` : 'More';

  // Every tab and the "More" button, laid out unseen: their widths, and the room there is.
  const wrapRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ widths: Partial<Record<ActiveView, number>>; moreWidth: number; room: number } | null>(null);
  const measure = () => {
    const wrap = wrapRef.current;
    const row = measureRef.current;
    // No layout (jsdom): every tab stays on the bar.
    if (!wrap || !row || row.getBoundingClientRect().width === 0) return;
    const [moreEl, ...tabEls] = [...row.children].map((el) => Math.ceil(el.getBoundingClientRect().width));
    const next = {
      widths: Object.fromEntries(split.bar.map((id, i) => [id, tabEls[i]])),
      moreWidth: moreEl + MORE_MARGIN,
      room: Math.floor(wrap.getBoundingClientRect().width) - 2 * STRIP_PADDING,
    };
    setSize((cur) => (JSON.stringify(cur) === JSON.stringify(next) ? cur : next));
  };
  const measureNow = useRef(measure);
  useLayoutEffect(() => {
    measureNow.current = measure;
    measure();
  });
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measureNow.current());
    for (const el of [wrapRef.current, measureRef.current]) if (el) ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const take = (ids: ActiveView[], withMore: boolean) =>
    size ? ids.reduce((w, id) => w + (size.widths[id] ?? 0) + TAB_GAP, 2 * STRIP_PADDING) + (withMore ? size.moreWidth : 0) : 0;
  const natural = take(split.bar, alwaysMore);
  const min = Math.min(natural, take(pinned, true));
  useLayoutEffect(() => {
    if (natural > 0) onWidths?.({ natural, min });
  }, [natural, min, onWidths]);

  const bar = size ? fitTabs({ ids: split.bar, ...size, alwaysMore, pinned }) : split.bar;
  const more = shown.filter((id) => split.more.includes(id) || (split.bar.includes(id) && !bar.includes(id)));
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!moreOpen) return;
    const onDown = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as globalThis.Node)) setMoreOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setMoreOpen(false);
      moreButtonRef.current?.focus();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [moreOpen]);
  const activeInMore = split.more.includes(active);

  const tabContent = (id: ActiveView) => (
    <>
      {label(id)}
      {(badges[id] ?? 0) > 0 && (
        <span
          aria-label={`${badges[id]} waiting`}
          style={{
            marginLeft: 4,
            padding: '0 5px',
            borderRadius: 8,
            background: '#4f46e5',
            color: '#fff',
            fontSize: 10,
            fontWeight: 600,
          }}
        >
          {badges[id]}
        </span>
      )}
    </>
  );

  return (
    <div
      ref={wrapRef}
      data-view-tabs
      style={{ position: 'relative', display: 'flex', alignItems: 'center', flex: size ? `0 1 ${natural}px` : '0 1 auto', minWidth: min }}
    >
      <div
        ref={measureRef}
        aria-hidden
        style={{ position: 'absolute', top: 0, left: 0, display: 'flex', width: 'max-content', height: 0, overflow: 'hidden', visibility: 'hidden', pointerEvents: 'none' }}
      >
        <span style={tabStyle(activeInMore)}>{moreLabel} ▾</span>
        {split.bar.map((id) => (
          <span key={id} style={tabStyle(id === active)}>
            {tabContent(id)}
          </span>
        ))}
      </div>
      <div
        aria-label="Views"
        style={{
          display: 'flex',
          alignItems: 'center',
          background: '#f1f5f9',
          borderRadius: 6,
          padding: STRIP_PADDING,
          gap: TAB_GAP,
        }}
      >
        {bar.map((id) => {
          const isActive = id === active;
          return (
            <button key={id} onClick={() => onChange(id)} aria-current={isActive ? 'page' : undefined} style={tabStyle(isActive)}>
              {tabContent(id)}
            </button>
          );
        })}
      </div>
      {more.length > 0 && (
        <div
          ref={moreRef}
          onKeyDown={(e) => {
            // The arrows walk the open menu; from the button, into it.
            if (!moreOpen || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
            e.preventDefault();
            const entries = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')];
            const at = entries.indexOf(document.activeElement as HTMLElement);
            const next = e.key === 'ArrowDown' ? at + 1 : at < 0 ? -1 : at - 1;
            entries.at(next % entries.length)?.focus();
          }}
          style={{ position: 'relative', marginLeft: MORE_MARGIN, flexShrink: 0 }}>
          <button
            ref={moreButtonRef}
            type="button"
            data-testid="view-more"
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen((o) => !o)}
            style={{ ...tabStyle(activeInMore), background: activeInMore ? '#ffffff' : '#f1f5f9' }}
          >
            {moreLabel} ▾
          </button>
          {moreOpen && (
            <div
              role="menu"
              style={{
                position: 'absolute',
                top: 'calc(100% + 4px)',
                left: 0,
                zIndex: 30,
                minWidth: 150,
                background: '#fff',
                border: '1px solid #e2e8f0',
                borderRadius: 6,
                boxShadow: '0 6px 20px rgba(15, 23, 42, 0.12)',
                padding: 4,
                display: 'flex',
                flexDirection: 'column',
              }}
            >
              {more.map((id) => (
                <button
                  key={id}
                  role="menuitem"
                  onClick={() => {
                    setMoreOpen(false);
                    moreButtonRef.current?.focus();
                    onChange(id);
                  }}
                  style={{ ...tabStyle(id === active), textAlign: 'left', boxShadow: 'none', background: id === active ? '#f1f5f9' : 'transparent' }}
                >
                  {label(id)}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function tabStyle(isActive: boolean): CSSProperties {
  return {
    fontSize: 11,
    fontWeight: isActive ? 600 : 500,
    color: isActive ? '#1e293b' : '#64748b',
    background: isActive ? '#ffffff' : 'transparent',
    border: 'none',
    borderRadius: 4,
    padding: '3px 10px',
    cursor: 'pointer',
    fontFamily: 'inherit',
    transition: 'all 0.15s',
    boxShadow: isActive ? '0 1px 2px rgba(0,0,0,0.06)' : 'none',
    // "How to verify" on one line, never three.
    whiteSpace: 'nowrap',
    flexShrink: 0,
  };
}
