/**
 * Role lens — which view tabs and side panels a user sees.
 *
 * Modelled on Fulcrum CRM's `useActiveRole` + `ViewConfig`, but deliberately
 * a *lens*, not a permission: switching role never changes what the user may
 * read or write, only which chrome is in their face. Access control stays on
 * the map-membership role (`owner | admin | member | viewer`, core/types.ts).
 *
 * The tab/panel sets come from persona Round 1 (2026-08-26): three simulated
 * users (stakeholder, PM, developer) ran their real tasks against the prod
 * Fulcrum CRM map and reported which of the 9 tabs / 9 panels they actually
 * used. Gantt, Hill Chart and Workload were dropped by all three — nothing on
 * the map carries dates, hill positions or assignees, so those tabs were
 * "empty theatre". Gantt came back to the PM and stakeholder lenses on
 * 2026-11-19 (Dan): missing it, the PM took List for the Gantt. Config lives in code on purpose; promote to a DB table
 * only when someone asks to customise it.
 *
 * Later (Dan, 2026-08-26): a map will record who fills each role — a human
 * user or an AI agent (Jenna = PM, Kira/Leidang = developer). That is a
 * per-map `roles[]` with an occupant slot and will set the *default* lens
 * for the occupant; the lens itself stays a client preference.
 */
import type { ActiveView } from './store.js';
import { localDay } from './localTime.js';

export type ViewRole = 'stakeholder' | 'pm' | 'developer' | 'ideaGiver' | 'all';

export type PanelKey =
  | 'sprint'
  | 'blocked'
  | 'triage'
  | 'planHealth'
  | 'property'
  | 'aiChat'
  | 'mapChat';
// Comments are not a panel of their own: they live inside Property
// (per-node) and Map chat (map-wide), so they follow those two keys.
// GitHub settings sit in the user menu, not the toolbar — not role-gated.

export interface RoleConfig {
  label: string;
  /** One line for the switcher tooltip — the question this role opens the app with. */
  hint: string;
  /** Tabs in display order. First entry is the default view. */
  tabs: ActiveView[];
  panels: PanelKey[];
}

export const ALL_VIEWS: ActiveView[] = [
  'digest',
  'cockpit',
  'fleet',
  'mindmap',
  'kanban',
  'gantt',
  'releases',
  'requirements',
  'guide',
  'list',
  'calendar',
  'hill',
  'workload',
  'files',
  'wiki',
  'setup',
  'me',
];

export const ALL_PANELS: PanelKey[] = [
  'sprint',
  'blocked',
  'triage',
  'planHealth',
  'property',
  'aiChat',
  'mapChat',
];

export const ROLE_CONFIG: Record<ViewRole, RoleConfig> = {
  stakeholder: {
    label: 'Stakeholder',
    hint: 'When does it ship, is it on track, what threatens it?',
    // Round 2 (Thomas): Blocked is "219 developer paragraphs", Plan Health
    // unexplained — both dropped. Property stays so a click on a digest line
    // shows the node (review: otherwise the drill-down is a no-op).
    // Gantt (Dan, 2026-11-19): "when does it ship" is a timeline question.
    // Overview stays tabs[0] = the landing page.
    tabs: ['digest', 'gantt', 'releases'],
    panels: ['property'],
  },
  pm: {
    label: 'PM',
    hint: 'What slipped, who is blocked, what do I decide today?',
    // Fleet carries Questions = the PM's decision inbox ("what do I decide
    // today?" — literally).
    // Files: the shared shelf — specs, exports, screenshots — for whoever
    // works the plan. Not for the stakeholder lens, which stays small.
    // Wiki (#550, epic 99c56387): the repo's docs/ and READMEs — read by whoever works the plan.
    // Gantt (Dan, 2026-11-19): without it the PM took List — a table with
    // dates — for the Gantt. On screen it sits next to Releases (VIEW_TABS).
    // Setup (#722): what the map could still switch on — shown to map admins only (App.tsx).
    // Overview (PM round, 03.12.2026): the PM lens had dropped it — the one
    // screen with release, pace and scope — and the PM missed it first.
    tabs: ['cockpit', 'digest', 'fleet', 'gantt', 'releases', 'list', 'kanban', 'mindmap', 'files', 'wiki', 'setup'],
    panels: ['blocked', 'triage', 'sprint', 'planHealth', 'property', 'mapChat', 'aiChat'],
  },
  developer: {
    label: 'Developer',
    hint: 'What do I pick up next, why does it exist, where is the PR?',
    // Fleet is observability for developers ("who else is pulling, is the
    // queue alive?") — the steering knobs render read-only in this lens.
    // List stays tabs[0] = the landing page; on-screen ORDER comes from
    // App.tsx VIEW_TABS, not from this array.
    // Fleet's Questions section too (Dan, 2026-09-03): the developer lens
    // answers as well — the questions are the fleet's, whoever is looking
    // decides.
    // Plan health (Dan, 2026-09-28): since the sync pack, "is my done
    // ticket really done — issue closed, PR behind it?" is a developer
    // question, so the panel is theirs too.
    tabs: ['list', 'kanban', 'mindmap', 'fleet', 'files', 'wiki'],
    panels: ['blocked', 'planHealth', 'property', 'mapChat'],
  },
  ideaGiver: {
    label: 'Idea-giver',
    hint: 'Where does my idea stand, and when is it done?',
    // My page 1/7: the person whose idea the map is. My page is the landing
    // (tabs[0]); the owner marks them on the Share dialog (map_permissions.idea_giver),
    // which makes My page their landing even before they pick this lens.
    // A lens, not access: what they may read or write stays their membership.
    tabs: ['me', 'digest', 'releases', 'mindmap', 'wiki'],
    panels: ['property', 'mapChat'],
  },
  all: {
    label: 'All',
    hint: 'Every tab and panel — no filtering.',
    tabs: ALL_VIEWS,
    panels: ALL_PANELS,
  },
};

export const ROLE_ORDER: ViewRole[] = ['stakeholder', 'pm', 'developer', 'ideaGiver', 'all'];

/** Existing users keep today's behaviour until they pick a role. */
export const DEFAULT_ROLE: ViewRole = 'all';

export function isViewRole(value: unknown): value is ViewRole {
  return typeof value === 'string' && (ROLE_ORDER as string[]).includes(value);
}

export function isTabVisible(role: ViewRole, view: ActiveView): boolean {
  return ROLE_CONFIG[role].tabs.includes(view);
}

/**
 * Is this tab in the view switcher? The role's tabs, plus the active one
 * even when the role hides it (deep link, or the role changed under it) so
 * the user can see where they are. Setup is a permission, not a lens: map
 * admins see it in every role, nobody else in any.
 */
export function isTabShown(role: ViewRole, view: ActiveView, active: ActiveView, isMapAdmin: boolean): boolean {
  // In every lens for a map admin (#727), in none for anyone else.
  if (view === 'setup') return isMapAdmin;
  // Every map has a tour (the showcase, Wiki 3/5), for every reader, and it
  // lives in the Wiki: in every lens.
  if (view === 'wiki') return true;
  // My page (1/7) is anyone's, one click away — not only the idea-giver's.
  if (view === 'me') return true;
  return isTabVisible(role, view) || view === active;
}

export function isPanelVisible(role: ViewRole, panel: PanelKey): boolean {
  return ROLE_CONFIG[role].panels.includes(panel);
}

export function defaultViewForRole(role: ViewRole): ActiveView {
  return role === 'all' ? 'mindmap' : ROLE_CONFIG[role].tabs[0];
}

/**
 * The view to land on when the role changes: keep the current one if the new
 * role still shows it, otherwise the role's default.
 */
export function reconcileView(role: ViewRole, current: ActiveView): ActiveView {
  // Setup is in every lens (for the admins who can open it): a role change keeps it.
  // So is the Wiki, which carries the map's tour (for everyone).
  // My page too: it is in every lens.
  if (current === 'setup' || current === 'wiki' || current === 'me') return current;
  return isTabVisible(role, current) ? current : defaultViewForRole(role);
}

// ── "Current sprint" for the List view's one-click scope ─────────────

/**
 * The sprint a developer means by "this sprint": the one whose date range
 * contains today; failing that the one marked active. Sprint `status` is
 * unreliable on real maps (persona Round 1 found a sprint ending today still
 * `planned`), so dates win over status. When cycles overlap (Round 2: a
 * month-long leftover bucket next to two-week sprints), the one that
 * started most recently wins — that is the plan somebody made last.
 */
export function pickCurrentCycle<C extends { id: string; startDate: string; endDate: string; status: string }>(
  cycles: C[],
  today: Date = new Date(),
): C | null {
  const t = localDay(today);
  const containing = cycles
    .filter((c) => c.startDate.slice(0, 10) <= t && t <= c.endDate.slice(0, 10))
    .sort((a, b) => b.startDate.localeCompare(a.startDate) || (a.status === 'active' ? -1 : 1));
  return containing[0] ?? cycles.find((c) => c.status === 'active') ?? null;
}

// ── Persistence (per browser, like Fulcrum's sidebar.showAll) ────────

export const VIEW_ROLE_STORAGE_KEY = 'mindblown.viewRole';

export function readStoredRole(storage: Pick<Storage, 'getItem'> | undefined = safeStorage()): ViewRole {
  try {
    const raw = storage?.getItem(VIEW_ROLE_STORAGE_KEY);
    return isViewRole(raw) ? raw : DEFAULT_ROLE;
  } catch {
    return DEFAULT_ROLE;
  }
}

export function writeStoredRole(role: ViewRole, storage: Pick<Storage, 'setItem'> | undefined = safeStorage()): void {
  try {
    storage?.setItem(VIEW_ROLE_STORAGE_KEY, role);
  } catch {
    // private mode / quota — the lens just won't survive a reload
  }
}

function safeStorage(): Storage | undefined {
  try {
    return typeof window !== 'undefined' ? window.localStorage : undefined;
  } catch {
    return undefined;
  }
}
