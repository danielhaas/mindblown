/**
 * The view tabs above the map (App.tsx): the role's tabs (roles.ts) in
 * on-screen order, plus Setup for the map's admins in every role.
 */
import type { ActiveView } from './store.js';
import type { ViewRole } from './roles.js';
import { isTabShown } from './roles.js';

export const VIEW_TABS: { id: ActiveView; label: string; enabled: boolean }[] = [
  // Role landing pages (roles.ts): the stakeholder's one-screen digest and
  // the PM's Monday cockpit. Listed first so they lead when their role is on.
  { id: 'digest', label: 'Overview', enabled: true },
  { id: 'cockpit', label: 'Today', enabled: true },
  // The map's guided read-through of what was built — every map, every lens (roles.ts).
  { id: 'showcase', label: 'Showcase', enabled: true },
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
  { id: 'wiki', label: 'Wiki', enabled: true },
  { id: 'list', label: 'List', enabled: true },
  { id: 'calendar', label: 'Calendar', enabled: true },
  { id: 'hill', label: 'Hill Chart', enabled: true },
  { id: 'workload', label: 'Workload', enabled: true },
  // The setup catalogue for this map (#722) — map admins only (ViewSwitcher).
  { id: 'setup', label: 'Setup', enabled: true },
];

export function ViewSwitcher({
  active,
  role,
  isMapAdmin,
  onChange,
  badges = {},
}: {
  active: ActiveView;
  role: ViewRole;
  /** Setup is the map admins' tab — a permission, not a lens. */
  isMapAdmin: boolean;
  onChange: (v: ActiveView) => void;
  /** A count on a tab (e.g. showcase suggestions waiting on an admin); 0 or absent = none. */
  badges?: Partial<Record<ActiveView, number>>;
}) {
  const tabs = VIEW_TABS.filter((tab) => isTabShown(role, tab.id, active, isMapAdmin));
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        background: '#f1f5f9',
        borderRadius: 6,
        padding: 2,
        gap: 1,
      }}
    >
      {tabs.map((tab) => {
        const isActive = tab.id === active;
        return (
          <button
            key={tab.id}
            onClick={() => tab.enabled && onChange(tab.id)}
            disabled={!tab.enabled}
            style={{
              fontSize: 11,
              fontWeight: isActive ? 600 : 500,
              color: !tab.enabled ? '#cbd5e1' : isActive ? '#1e293b' : '#64748b',
              background: isActive ? '#ffffff' : 'transparent',
              border: 'none',
              borderRadius: 4,
              padding: '3px 10px',
              cursor: tab.enabled ? 'pointer' : 'default',
              fontFamily: 'inherit',
              transition: 'all 0.15s',
              boxShadow: isActive ? '0 1px 2px rgba(0,0,0,0.06)' : 'none',
            }}
          >
            {tab.label}
            {(badges[tab.id] ?? 0) > 0 && (
              <span
                aria-label={`${badges[tab.id]} waiting`}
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
                {badges[tab.id]}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
