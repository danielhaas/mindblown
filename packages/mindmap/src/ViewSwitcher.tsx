/**
 * The view tabs above the map (App.tsx): the role's tabs (roles.ts) in
 * on-screen order, plus Setup for the map's admins in every role. A
 * view-only reader gets Wiki, Overview, Kanban and Releases on the bar and
 * the rest under "More".
 */
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { ActiveView } from './store.js';
import type { ViewRole } from './roles.js';
import { isTabShown } from './roles.js';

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

const label = (id: ActiveView) => VIEW_TABS.find((t) => t.id === id)?.label ?? id;

export function ViewSwitcher({
  active,
  role,
  isMapAdmin,
  viewOnly = false,
  onChange,
  badges = {},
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
}) {
  const shown = VIEW_TABS.filter((tab) => isTabShown(role, tab.id, active, isMapAdmin)).map((t) => t.id);
  const { bar, more } = splitTabs(shown, viewOnly);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!moreOpen) return;
    const onDown = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as globalThis.Node)) setMoreOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setMoreOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [moreOpen]);
  const activeInMore = more.includes(active);

  return (
    <div style={{ display: 'flex', alignItems: 'center', minWidth: 0, flexShrink: 1 }}>
      <div
        aria-label="Views"
        style={{
          display: 'flex',
          alignItems: 'center',
          background: '#f1f5f9',
          borderRadius: 6,
          padding: 2,
          gap: 1,
          // Too many tabs for the width: the strip scrolls, the header never wraps or pushes the page wide.
          minWidth: 0,
          overflowX: 'auto',
          scrollbarWidth: 'none',
        }}
      >
        {bar.map((id) => {
          const isActive = id === active;
          return (
            <button key={id} onClick={() => onChange(id)} style={tabStyle(isActive)}>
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
            </button>
          );
        })}
      </div>
      {more.length > 0 && (
        <div ref={moreRef} style={{ position: 'relative', marginLeft: 2, flexShrink: 0 }}>
          <button
            type="button"
            data-testid="view-more"
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen((o) => !o)}
            style={{ ...tabStyle(activeInMore), background: activeInMore ? '#ffffff' : '#f1f5f9' }}
          >
            {activeInMore ? `More: ${label(active)}` : 'More'} ▾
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
