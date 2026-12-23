import type { ActiveView } from './store.js';
import { defaultViewForRole } from './roles.js';
import type { ViewRole } from './roles.js';

/**
 * URL ⇄ view-state mirroring.
 *
 * Everything the app needs to put you back where you were when a link is
 * pasted or the page is reloaded. Pure functions only (no DOM, no store)
 * so the parse / serialize / validate rules are unit-testable; the wiring
 * lives in `useUrlState.ts` (desktop) and `mobile/MobileApp.tsx`.
 *
 * Design rules:
 *
 * - **Defaults are omitted from the URL.** A map opened on the mindmap at
 *   depth 1 still serializes to plain `?map=<id>`, exactly the URL shape
 *   that shipped before this module existed — old links keep working and
 *   new ones don't grow noise. The flip side: absent means *default*, not
 *   *unchanged*, so applying a parsed state must always write every key
 *   (otherwise going back from `?view=list` would leave you on the list).
 *
 * - **Unknown params survive a round trip.** `serializeUrlState` edits the
 *   caller's existing query string rather than building a fresh one, so
 *   `?m=1` (mobile override) and the GitHub OAuth `?gh=…` handshake aren't
 *   clobbered by a view switch.
 *
 * - **Ephemeral UI stays out.** Open panels, dialogs and modals are not
 *   mirrored: a shared link that reopens a half-filled Share dialog is
 *   worse than one that doesn't.
 */

// ── Param names ────────────────────────────────────────────────

const PARAM = {
  map: 'map',
  view: 'view',
  focus: 'focus',
  node: 'node',
  depth: 'depth',
  version: 'v',
  sprint: 's',
  phase: 'p',
  // Requirements register release filter — distinct from `v` (the canvas
  // scope filter): a version id, or 'none' for "no release assigned".
  reqVersion: 'rv',
  // 'exact' = "only this release"; absent = cumulative ("through").
  reqVersionMode: 'rvm',
  // The Wiki tab's open page (a repo path); only with view=wiki.
  page: 'page',
  // The Wiki tab's open tour (Wiki 3/5): an audience id, or TOUR_DEFAULT; only with view=wiki.
  tour: 'tour',
  // The wiki's open proposal (a node id) — the link a proposal is shared by; only with view=wiki.
  proposal: 'proposal',
  // The open tour's chapter, and that chapter's open dive-in; only with a tour.
  chapter: 'chapter',
  dive: 'dive',
  // A section of the open wiki page (a heading id); only with view=wiki and no tour.
  at: 'at',
} as const;

/**
 * `?tour=` for "the map's showcase as a tour", no audience named: the
 * reader's stored audience, else the first. What a retired
 * `?view=showcase` link lands on.
 */
export const TOUR_DEFAULT = 'showcase';

/** The literal `rv` value meaning "only requirements with no release". */
export const REQ_VERSION_NONE = 'none';

/** Every param this module owns — used to clear stale keys on write. */
const OWNED_PARAMS: readonly string[] = Object.values(PARAM);

// ── Defaults ───────────────────────────────────────────────────

export const DEFAULT_VIEW: ActiveView = 'mindmap';
export const DEFAULT_DEPTH = 1;

/** Upper bound for `depth`, mirroring the store's practical range. */
const MAX_DEPTH = 20;

const VIEW_IDS: ReadonlySet<string> = new Set<ActiveView>([
  'mindmap',
  'kanban',
  'gantt',
  'list',
  'calendar',
  'hill',
  'workload',
  'releases',
  'requirements',
  'guide',
  'digest',
  'cockpit',
  'fleet',
  'files',
  'wiki',
  'setup',
  'me',
]);

/** Retired view ids that shared links may still carry → where that content lives now. */
const LEGACY_VIEW: Record<string, ActiveView> = {
  // Questions moved from its own tab onto the Fleet page (2026-09-26).
  asks: 'fleet',
  // The Docs tab became the Wiki tab (epic 99c56387).
  docs: 'wiki',
  // The Showcase tab became a tour inside the wiki (Wiki 3/5): parseUrlState opens it.
  showcase: 'wiki',
  // The tabs' on-screen names (ViewSwitcher): a hand-typed `?view=overview`
  // or `?view=today` fell back to the role's landing page (the Wiki for a view user).
  overview: 'digest',
  today: 'cockpit',
};

// ── Shape ──────────────────────────────────────────────────────

/**
 * The mirrored slice of view state. `null` means "absent from the URL",
 * which for `view` and `depth` resolves to the default rather than to a
 * cleared value — see `resolveView` / `resolveDepth`.
 */
export interface UrlState {
  map: string | null;
  view: ActiveView | null;
  focus: string | null;
  node: string | null;
  depth: number | null;
  version: string | null;
  sprint: string | null;
  phase: string | null;
  /** Requirements register release filter: version id, 'none', or absent. */
  reqVersion: string | null;
  /** 'exact' when the register shows only the selected release; null = cumulative. */
  reqVersionMode: 'exact' | null;
  /** The Wiki tab's open page, a repo path (`docs/api.md`); null = its home page. */
  page: string | null;
  /** The Wiki tab's open tour (an audience id, or TOUR_DEFAULT); null = none, a page shows. */
  tour: string | null;
  /** The wiki's open proposal (its node id); null = none. */
  proposal?: string | null;
  /** The open tour's chapter id; null = the tour picks. */
  chapter?: string | null;
  /** The chapter's open dive-in (a dive id); null = none. */
  dive?: string | null;
  /** The section of the open wiki page (a heading id, Wiki bookmarks 1/3); null = its top. */
  at?: string | null;
}

export const EMPTY_URL_STATE: UrlState = {
  map: null,
  view: null,
  focus: null,
  node: null,
  depth: null,
  version: null,
  sprint: null,
  phase: null,
  reqVersion: null,
  reqVersionMode: null,
  page: null,
  tour: null,
  proposal: null,
  chapter: null,
  dive: null,
  at: null,
};

/** Keys that count as navigation — these push a history entry. */
export const NAV_KEYS: readonly (keyof UrlState)[] = ['map', 'view', 'focus', 'node', 'page', 'tour', 'proposal', 'chapter', 'dive'];

// ── Parse ──────────────────────────────────────────────────────

function readId(params: URLSearchParams, key: string): string | null {
  const raw = params.get(key);
  if (raw === null) return null;
  const trimmed = raw.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * Read the mirrored state out of a query string. Malformed values are
 * dropped rather than surfaced as errors — a hand-edited or truncated
 * link should degrade to "sensible default", never to a crash.
 */
export function parseUrlState(search: string): UrlState {
  const params = new URLSearchParams(search);

  const rawView = readId(params, PARAM.view);
  let view: ActiveView | null = null;
  if (rawView !== null) {
    if (VIEW_IDS.has(rawView)) view = rawView as ActiveView;
    // hasOwn: a plain lookup would answer `?view=toString` with a function.
    else if (Object.hasOwn(LEGACY_VIEW, rawView)) view = LEGACY_VIEW[rawView];
  }

  const rawDepth = readId(params, PARAM.depth);
  let depth: number | null = null;
  if (rawDepth !== null) {
    const n = Number(rawDepth);
    // 0 is meaningful here — the store reads it as "unlimited".
    if (Number.isInteger(n) && n >= 0 && n <= MAX_DEPTH) depth = n;
  }

  // A retired `?view=showcase` link (pushes, mails, Slack) opens the tour.
  const tour = view === 'wiki' ? (readId(params, PARAM.tour) ?? (rawView === 'showcase' ? TOUR_DEFAULT : null)) : null;
  const chapter = tour ? readId(params, PARAM.chapter) : null;

  return {
    map: readId(params, PARAM.map),
    view,
    focus: readId(params, PARAM.focus),
    node: readId(params, PARAM.node),
    depth,
    version: readId(params, PARAM.version),
    sprint: readId(params, PARAM.sprint),
    phase: readId(params, PARAM.phase),
    reqVersion: readId(params, PARAM.reqVersion),
    reqVersionMode: readId(params, PARAM.reqVersionMode) === 'exact' ? 'exact' : null,
    // A page means something only on the wiki — a stray one on another view is dropped.
    page: view === 'wiki' ? readId(params, PARAM.page) : null,
    tour,
    proposal: view === 'wiki' ? readId(params, PARAM.proposal) : null,
    chapter,
    dive: chapter ? readId(params, PARAM.dive) : null,
    // A section means something only on a wiki page — not on a tour, which hides the page.
    at: view === 'wiki' && !tour ? readId(params, PARAM.at) : null,
  };
}

// ── Serialize ──────────────────────────────────────────────────

/**
 * Write `state` into `search`, preserving any param this module doesn't
 * own. Values equal to their default are deleted rather than written, so
 * the common case stays at `?map=<id>`.
 *
 * Returns a query string including the leading `?`, or `''` when empty.
 */
export function serializeUrlState(search: string, state: UrlState): string {
  const params = new URLSearchParams(search);

  // `?product=` beside a map is the product wiki around that map's page
  // (ProductWiki.tsx). Off the Wiki, or back on the map list, it would open
  // the product page instead.
  if (params.has(PARAM.map) && !(state.map && state.view === 'wiki')) params.delete('product');

  for (const key of OWNED_PARAMS) params.delete(key);

  if (state.map) params.set(PARAM.map, state.map);
  // Always written: since roles, a bare URL means "the role's default view",
  // so eliding 'mindmap' would send a PM's copied mindmap link to the cockpit.
  if (state.view) params.set(PARAM.view, state.view);
  if (state.focus) params.set(PARAM.focus, state.focus);
  if (state.node) params.set(PARAM.node, state.node);
  if (state.depth !== null && state.depth !== DEFAULT_DEPTH) {
    params.set(PARAM.depth, String(state.depth));
  }
  if (state.version) params.set(PARAM.version, state.version);
  if (state.sprint) params.set(PARAM.sprint, state.sprint);
  if (state.phase) params.set(PARAM.phase, state.phase);
  if (state.reqVersion) {
    params.set(PARAM.reqVersion, state.reqVersion);
    // Mode only matters alongside a concrete release — 'none' and "all
    // releases" ignore it, so don't let it linger in the URL.
    if (state.reqVersionMode === 'exact' && state.reqVersion !== REQ_VERSION_NONE) {
      params.set(PARAM.reqVersionMode, state.reqVersionMode);
    }
  }

  if (state.page && state.view === 'wiki') params.set(PARAM.page, state.page);
  if (state.tour && state.view === 'wiki') params.set(PARAM.tour, state.tour);
  if (state.proposal && state.view === 'wiki') params.set(PARAM.proposal, state.proposal);
  if (state.chapter && state.tour && state.view === 'wiki') {
    params.set(PARAM.chapter, state.chapter);
    if (state.dive) params.set(PARAM.dive, state.dive);
  }
  if (state.at && state.view === 'wiki' && !state.tour) params.set(PARAM.at, state.at);

  const str = params.toString();
  return str === '' ? '' : `?${str}`;
}

// ── Validate ───────────────────────────────────────────────────

/**
 * What the loaded map actually contains, for checking a link against
 * reality. Built by the caller after the map (and its versions / sprints)
 * have loaded.
 */
export interface UrlStateContext {
  nodeIds: ReadonlySet<string>;
  versionIds: ReadonlySet<string>;
  sprintIds: ReadonlySet<string>;
  phaseIds: ReadonlySet<string>;
}

/**
 * Drop references that no longer resolve.
 *
 * This is the difference between a stale link degrading gracefully and one
 * that looks like data loss: a `?v=` pointing at a deleted version would
 * otherwise filter every node out and render an empty map. Unknown ids are
 * cleared, which falls back to root / no filter.
 *
 * `map` is deliberately not validated here — a wrong map id is a load
 * failure the caller surfaces as an error, not something to silently drop.
 */
export function validateUrlState(state: UrlState, ctx: UrlStateContext): UrlState {
  return {
    map: state.map,
    view: state.view,
    focus: state.focus && ctx.nodeIds.has(state.focus) ? state.focus : null,
    node: state.node && ctx.nodeIds.has(state.node) ? state.node : null,
    depth: state.depth,
    version: state.version && ctx.versionIds.has(state.version) ? state.version : null,
    sprint: state.sprint && ctx.sprintIds.has(state.sprint) ? state.sprint : null,
    phase: state.phase && ctx.phaseIds.has(state.phase) ? state.phase : null,
    reqVersion:
      state.reqVersion &&
      (state.reqVersion === REQ_VERSION_NONE || ctx.versionIds.has(state.reqVersion))
        ? state.reqVersion
        : null,
    reqVersionMode: state.reqVersionMode,
    // Checked by the Wiki tab against the repo's files (a deleted page opens home).
    page: state.page,
    // Checked by the tour against the showcase's audiences (an unknown one opens the default).
    tour: state.tour,
    // Checked by the wiki (a proposal not on the map says so) and the tour (an unknown chapter or dive opens none).
    proposal: state.proposal ?? null,
    chapter: state.chapter ?? null,
    dive: state.dive ?? null,
    // Checked by the page: an unknown heading opens the page at its top.
    at: state.at ?? null,
  };
}

// ── Resolve ────────────────────────────────────────────────────

export function resolveView(view: ActiveView | null, role: ViewRole = 'all'): ActiveView {
  return view ?? defaultViewForRole(role);
}

/**
 * The view a map opens on (Onboarding 1/6). A view the URL names always
 * wins; then an idea-giver (My page 1/7) lands on My page; then someone with view-only access lands on the Wiki — the
 * map's tour and docs, not a mindmap they can't change — and edit/admin
 * users get the role's default as before.
 */
export function landingView(
  view: ActiveView | null,
  permission: 'view' | 'edit' | 'admin' | null,
  role: ViewRole = 'all',
  ideaGiver = false,
): ActiveView {
  if (view) return view;
  // My page 1/7: the owner marked them as idea-giver — My page, whatever their access.
  if (ideaGiver) return 'me';
  if (permission === 'view') return 'wiki';
  return resolveView(null, role);
}

export function resolveDepth(depth: number | null): number {
  return depth ?? DEFAULT_DEPTH;
}

// ── Compare ────────────────────────────────────────────────────

/** True when `a` and `b` differ in at least one navigation key. */
export function isNavChange(a: UrlState, b: UrlState): boolean {
  return NAV_KEYS.some((k) => a[k] !== b[k]);
}
