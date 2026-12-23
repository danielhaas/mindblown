import { create } from 'zustand';
import type { Node, NodeId, ComputedNodeValues, MindMap, Cycle, Version, MisfiledRepo, ForeignPredecessor } from '@mindblown/core';
import { computeTree } from '@mindblown/core';
import * as api from './api.js';
import { showMisfiledToast } from './misfiledToast.js';
import { showVersionDefaultToast, type VersionDefault } from './versionDefaultToast.js';
import type { MapSummary, AuthUser } from './api.js';
import { connectWs } from './ws.js';
import type { WsClient } from './ws.js';
import { collectScopeMatches, hasActiveScopeFilter } from './scopeFilter.js';
import { readStoredRole, writeStoredRole, reconcileView, defaultViewForRole } from './roles.js';
import type { ViewRole } from './roles.js';
import { landingView } from './urlState.js';
import { wikiOpeningMap, wikiOpens, wikiShown } from './wikiStart.js';

// ── Helpers ────────────────────────────────────────────────────

/** Map fields a `map:updated` broadcast may overwrite locally (mirrors the
 *  server's AUDITED_MAP_FIELDS plus the timestamp). Deliberately NOT the
 *  whole row: the broadcast fires on every PUT (rename, phases, triage
 *  flags too), and those keep their pre-existing no-live-sync behaviour —
 *  merging them would revert optimistic edits such as an in-flight rename. */
const BROADCAST_MAP_SETTINGS = [
  'setupCompletedAt',
  'maxActiveClaims',
  'dispatchGate',
  'dispatchPolicy',
  'profilePolicy',
  'wipLimit',
  'focusFactor',
  'workerCount',
  // Who does the work (#664): the Gantt's People picker follows it.
  'workers',
  // Fleet connection (#477) — another tab or an agent connects the map.
  'fleetId',
  'fleetShare',
  'fleetCanEditCi',
  // Merge risk (#740) — "additive database changes may merge by themselves" in the Fleet settings follows it.
  'mergeRisk',
  // Holiday calendar (#110): the Gantt's label and dates follow it.
  'holidayJurisdiction',
  'holidayOverrides',
  // Deploy probe — the Fleet tab's "merged, not live" follows it.
  'deployProbe',
  // "Wiki edits need approval first" — the switch in the Wiki tab.
  'wikiEditsNeedApproval',
  // "Sort new pages with AI" — beside it.
  'aiSortWikiPages',
  // "Ask people the open questions on wiki pages" — beside it too.
  'askWikiQuestions',
  // "Hold tickets on the same files" — the Dispatch card's switch.
  'holdSameFiles',
  // Archive flips in another tab must land here: the banner and the
  // agent-refusal state follow the server, never an optimistic edit.
  'archivedAt',
  // Freeze / delete baseline (#113) from another tab or an agent.
  'baselines',
  'updatedAt',
] as const satisfies readonly (keyof MindMap)[];

function recomputeValues(nodes: Record<string, Node>): Map<NodeId, ComputedNodeValues> {
  const arr = Object.values(nodes);
  if (arr.length === 0) return new Map();
  return computeTree(arr);
}

// ── Store types ────────────────────────────────────────────────

export type ActiveView =
  | 'mindmap'
  | 'kanban'
  | 'gantt'
  | 'list'
  | 'calendar'
  | 'hill'
  | 'workload'
  | 'releases'
  | 'requirements'
  | 'guide'
  | 'digest'
  | 'cockpit'
  | 'fleet'
  | 'files'
  | 'wiki'
  | 'setup'
  // My page (1/7): the project in one line, its finish line, the map one click away.
  | 'me';

export interface VisibleNode {
  node: Node;
  depth: number; // depth relative to focusNode (0 = focusNode itself)
  hasHiddenChildren: boolean;
  hiddenDescendantCount: number;
  isDimmed: boolean; // true for the focus node's ancestors, shown as the way back (depth < 0)
}

/** What the map-wide search (MapSearch.tsx) hands to a tab. */
export type SearchRequest =
  | { view: 'wiki'; action: 'page'; path: string; hash: string | null }
  | { view: 'wiki'; action: 'filter'; query: string }
  | { view: 'wiki'; action: 'new-page'; title: string }
  /** A new page that is saved but not live yet, by its waiting change. */
  | { view: 'wiki'; action: 'waiting-page'; id: string }
  | { view: 'wiki'; action: 'ask'; text: string }
  /** `ids`: what the search found — the tab lists these until its box is changed. */
  | { view: 'files' | 'list'; action: 'filter'; query: string; ids: string[] };

/**
 * Options for getVisibleNodes(). Focus and collapse default to true
 * (drill-down semantics — what the tree-shaped views want); the depth
 * limit defaults to FALSE. Aggregate views (Hill Chart, Workload) pass
 * all three as false so ONLY the version/sprint scope walk (incl. tag
 * inheritance + ancestor connect) applies.
 */
export interface VisibleNodesOptions {
  /** Walk from the drill-down focus node and append dimmed context siblings. */
  respectFocus?: boolean;
  /**
   * Truncate the walk at the maxDepth level (0 = unlimited). Opt-in:
   * maxDepth is the mindmap canvas's Depth control, and only the mindmap
   * editor passes true. A view that inherited it showed one level on
   * every map load with no control to change it (List #641, Calendar).
   */
  respectDepth?: boolean;
  /** Don't descend into collapsed nodes. */
  respectCollapsed?: boolean;
}

/**
 * Live presence info for another user on this map.
 * Broadcast over WebSocket; viewport is encoded as a logical SVG center
 * (cx, cy) + zoom so it survives different window sizes.
 */
/**
 * The mindmap's Depth on map load. A product decision with history: 1
 * (April) → 3 (#53, "can the map support more than three layers?") → 1
 * again (f64bd90, unreviewed, inside a search-button commit). Depth 1
 * is only usable because the "+N" pill drills in on click (#640) and no
 * other view reads maxDepth (#641). Pinned by a test; change it on
 * purpose, not on the side.
 */
export const DEFAULT_MAX_DEPTH = 1;

export interface RemotePresence {
  userId: string;
  name: string;
  cx: number;
  cy: number;
  zoom: number;
  focusNodeId: string | null;
  lastSeen: number;
}

export interface MindmapState {
  // Auth state
  user: AuthUser | null;
  token: string | null;

  // Map list
  maps: MapSummary[];
  currentMapId: string | null;
  currentMap: MindMap | null;

  // Node state
  nodes: Record<string, Node>;
  rootNodeId: string | null;
  selectedNodeIds: string[];
  selectedNodeId: string | null; // getter — first of selectedNodeIds
  editingNodeId: string | null;
  computed: Map<NodeId, ComputedNodeValues>;
  /** Dependency targets in another map of the product, as the server names them to this user (read on map load). */
  foreignPredecessors: ForeignPredecessor[];

  // Layout
  layoutType: 'tree-lr' | 'tree-tb' | 'radial' | 'org-chart';

  // Drill-down navigation
  focusNodeId: string | null;
  maxDepth: number;

  // Cycle / sprint state
  cycles: Cycle[];
  activeCycleFilter: string | null;

  // Version state
  versions: Version[];
  activeVersionFilter: string | null;

  // Requirements register release filter (shareable via URL, hence store
  // state rather than component state). A version id, 'none' for "no
  // release assigned", or null for all releases.
  reqVersionFilter: string | null;
  /** cumulative = "through this release", exact = "only this release". */
  reqVersionMode: 'cumulative' | 'exact';

  // Phase state (PhaseDefs live on currentMap.phases; only the filter is store state)
  activePhaseFilter: string | null;

  // Workload attribution — who last touched each node (loaded on demand)
  nodeActors: Map<string, { userId: string; userName: string }>;
  nodeActorsMapId: string | null;

  // People who can be assigned work on this map (loaded on demand)
  members: api.MapMember[];
  membersMapId: string | null;
  /** The last members fetch for `membersMapId` failed — why; loadMembers tries again. */
  membersError: string | null;

  // UI state
  activeView: ActiveView;
  /** Showcase suggestions waiting on this map's admins — the badge on the Wiki tab and its tour (App.tsx, ShowcaseView). */
  showcasePending: number;
  setShowcasePending: (n: number) => void;
  loading: boolean;
  error: string | null;
  wsConnected: boolean;
  /** Bumped on every `fleet:updated` socket message — the Fleet card refetches on change. */
  fleetRev: number;
  /** Bumped on every `asks:updated` socket message — the Questions section on the Fleet tab refetches on change. */
  asksRev: number;

  // Presence / follow mode
  presence: Record<string, RemotePresence>;
  followingUserId: string | null;

  // Actions — auth
  login: (email: string, password: string) => Promise<void>;
  register: (email: string, password: string, name: string) => Promise<void>;
  logout: () => void;
  checkAuth: () => Promise<void>;

  // Actions — map level
  loadMaps: () => Promise<void>;
  loadMap: (id: string) => Promise<void>;
  /**
   * Show the Wiki of a map whose `loadMap` is still running: the wiki needs
   * the map id only, and a big plan takes seconds. `currentMap` stays null
   * until the map is in. False when a map is open already.
   */
  openWikiAhead: (id: string, at?: Partial<Pick<MindmapState, 'wikiPage' | 'wikiAt' | 'wikiTour' | 'wikiProposal' | 'wikiChapter' | 'wikiDive'>>) => boolean;
  createMap: (name: string, aiPolicy?: 'any' | 'local' | 'none') => Promise<void>;
  closeMap: () => void;
  updateMapName: (name: string) => void;
  /**
   * Write map settings (the Leidang dispatch knobs and friends) with an
   * optimistic local update; reverts on failure and returns false. Every
   * write moves the fleet within ~2 min, so callers apply explicitly, never
   * on-change.
   */
  updateMapSettings: (fields: Partial<Pick<MindMap, 'name' | 'description' | 'maxActiveClaims' | 'dispatchGate' | 'dispatchPolicy' | 'aiPolicy' | 'aiEstimateDrafts' | 'aiBriefDrafts' | 'docDriftSweep' | 'docsFill' | 'wikiEditsNeedApproval' | 'aiSortWikiPages' | 'askWikiQuestions' | 'holdSameFiles' | 'fleetId' | 'fleetShare' | 'fleetCanEditCi' | 'mergeRisk' | 'productId' | 'githubInstallationId' | 'githubRepoOwner' | 'githubRepoName' | 'autoImportNewIssues' | 'deployProbe'>> & { archived?: boolean; setupCompleted?: boolean }) => Promise<boolean>;
  /**
   * Append a new phase (PhaseDef) to the current map's phases list and
   * persist via PUT /api/maps/:id. Returns the new phase's id (so callers
   * can immediately assign it to a node via updateNode phaseId), or null
   * when there is no current map / the name is blank. When a phase with
   * the same name already exists, returns that phase's id instead of
   * creating a duplicate.
   */
  createPhase: (name: string) => Promise<string | null>;

  // Actions — view
  setActiveView: (view: ActiveView) => void;
  /** What the map-wide search asked a tab to do; the tab takes it once it can. Another tab or map drops it. */
  searchRequest: SearchRequest | null;
  /** Open the request's tab and leave it the request. */
  requestFromSearch: (request: SearchRequest) => void;
  clearSearchRequest: () => void;
  /** The map-wide search is open: from the header, a key, or the wiki's start page. */
  mapSearchOpen: boolean;
  setMapSearchOpen: (open: boolean) => void;
  /** The Wiki tab's open page (mirrored to `?page=`); null = its home page. */
  wikiPage: string | null;
  /**
   * The signed-in person's own membership on the open map (Onboarding 1/6):
   * view-only lands on the Wiki; an invited person's first visit shows the
   * one-line welcome. Null until loaded, or when the fetch failed.
   */
  mapAccess: (api.MyMapAccess & { mapId: string }) | null;
  loadMapAccess: (mapId: string) => Promise<api.MyMapAccess | null>;
  /** Open a map from the list: view-only access lands on the Wiki (Onboarding 1/6). */
  openMap: (mapId: string) => Promise<void>;
  setWikiPage: (path: string | null) => void;
  /** The open wiki page's section (mirrored to `?at=`, a heading id); null = its top. Another page clears it. */
  wikiAt: string | null;
  setWikiAt: (headingId: string | null) => void;
  /** The Wiki tab's open tour (mirrored to `?tour=`): an audience id or TOUR_DEFAULT; null = a page shows. */
  wikiTour: string | null;
  setWikiTour: (tour: string | null) => void;
  /** The wiki's open proposal (mirrored to `?proposal=`); null = none. */
  wikiProposal: string | null;
  setWikiProposal: (nodeId: string | null) => void;
  /** The open tour's chapter (mirrored to `?chapter=`); null = the tour picks. */
  wikiChapter: string | null;
  setWikiChapter: (chapterId: string | null) => void;
  /** The chapter's open dive-in (mirrored to `?dive=`); null = none. */
  wikiDive: string | null;
  setWikiDive: (diveId: string | null) => void;
  /** Role lens (roles.ts): filters tabs/panels; never a permission. */
  viewRole: ViewRole;
  setViewRole: (role: ViewRole) => void;

  // Actions — cycle / sprint
  /** Resolves to false when the list could not be read. */
  loadCycles: () => Promise<boolean>;
  createCycle: (name: string, startDate: string, endDate: string) => Promise<void>;
  updateCycle: (id: string, fields: Partial<Cycle>) => Promise<void>;
  deleteCycle: (id: string) => Promise<void>;
  assignNodeToCycle: (nodeId: string, cycleId: string) => Promise<void>;
  unassignNodeFromCycle: (nodeId: string, cycleId: string) => Promise<void>;
  setActiveCycleFilter: (cycleId: string | null) => void;

  // Actions — version
  loadVersions: () => Promise<boolean>;
  /** The open map's sprints and versions, read once per opened map; a failed read is tried again on the next call. */
  loadScopeLists: () => Promise<void>;
  createVersion: (fields: api.CreateVersionFields) => Promise<Version | null>;
  updateVersion: (id: string, fields: Partial<api.CreateVersionFields>) => Promise<void>;
  deleteVersion: (id: string) => Promise<void>;
  setActiveVersionFilter: (versionId: string | null) => void;
  setReqVersionFilter: (versionId: string | null) => void;
  setReqVersionMode: (mode: 'cumulative' | 'exact') => void;

  // Actions — phase
  setActivePhaseFilter: (phaseId: string | null) => void;

  // Actions — workload attribution
  loadNodeActors: () => Promise<void>;

  // Actions — map members (assignee picker)
  loadMembers: () => Promise<void>;

  // Actions — layout
  setLayoutType: (layout: 'tree-lr' | 'tree-tb' | 'radial' | 'org-chart') => void;

  // Actions — node level
  selectNode: (id: string | null) => void;
  toggleSelectNode: (id: string) => void;
  selectAllNodes: () => void;
  clearSelection: () => void;
  startEditing: (id: string | null) => void;
  addNode: (parentId: string, text?: string, asSibling?: boolean, position?: { x: number; y: number }, fields?: Partial<Node>) => string;
  updateNode: (id: string, updates: Partial<Node>) => void;
  /**
   * Several node updates as ONE optimistic batch and ONE request (#115).
   * Items fail independently: a revision conflict takes the server's
   * version, any other failure reverts that node.
   */
  bulkUpdateNodes: (items: Array<{ id: string; updates: Partial<Node> }>) => void;
  /**
   * Release a parked ticket back into the pull queue (server-side rule:
   * blockedReason null, `blocked` tag off, status → todo unless done).
   * Not optimistic — the server decides the status; the returned node is
   * applied. Resolves false on failure (error is set).
   */
  unblockNode: (id: string) => Promise<boolean>;
  /**
   * Stop a ticket a fleet worker is running (#549): writes `blockedReason`,
   * which the worker sees within a minute and stops its agent on
   * (claude-fleet#92). No revision check — the worker writes progress and
   * ETA to the same node meanwhile, and a 409 would drop the Stop.
   * Resolves false on failure (error is set).
   */
  stopFleetTicket: (id: string, blockedReason: string) => Promise<boolean>;
  /**
   * Flag a blocker with a kind (the Block choices): question, a person's
   * step, external, or a wait on another ticket. Not optimistic — the
   * server routes it (tag, dependency, ask); the returned node is applied.
   * Resolves false on failure (error is set).
   */
  flagBlocker: (id: string, body: api.FlagBlockerBody) => Promise<boolean>;
  /**
   * Replace a node with what the server just returned, without writing
   * back. For sub-resource endpoints (attachments, dependencies) that have
   * already persisted the change and answered with the whole node —
   * `updateNode` would POST it a second time, and with a stale revision.
   */
  applyServerNode: (node: Node) => void;
  deleteNode: (id: string) => void;
  moveNode: (nodeId: string, newParentId: string, index: number) => void;
  reorderChildren: (parentId: string, childrenIds: string[]) => void;
  toggleCollapse: (id: string) => void;

  // Soft-delete / Trash (#107)
  listDeletedNodes: (sinceDays?: number) => Promise<api.DeletedNodeSummary[]>;
  restoreNode: (nodeId: string, opts?: { recursive?: boolean }) => Promise<void>;
  expandAll: () => void;
  collapseAll: () => void;
  recompute: () => void;

  // Drill-down actions
  setFocusNode: (nodeId: string | null) => void;
  setMaxDepth: (depth: number) => void;

  // Presence / follow mode actions
  setFollowingUser: (userId: string | null) => void;
  getVisibleNodes: (options?: VisibleNodesOptions) => VisibleNode[];
  getFocusBreadcrumb: () => Array<{ id: string; text: string }>;

  // Helpers
  getLeafNodes: () => Node[];
  getNodeBreadcrumb: (nodeId: NodeId) => string;
}

// ── WebSocket connection ───────────────────────────────────────

let wsClient: WsClient | null = null;
/** Counts `closeMap` calls: a load that began before one must not reopen its map. */
let closedMaps = 0;
/** The map asked for last: an older load that comes in after it must not replace it. */
let lastLoad: string | null = null;
/** The sprint and version lists asked for last (`loadScopeLists`). */
let scopeLists: { mapId: string; loaded: Promise<void> } | null = null;
/** Counts the views a person picked; see `viewPickCount`. */
let viewPicks = 0;
/** Goes up on every pick of a view, also of the one on screen: `useUrlState` lets a pick win over the landing view. */
export const viewPickCount = () => viewPicks;
/** The Wiki of map `id` is open, the map itself still loading (`openWikiAhead`). */
const isWikiAhead = (s: Pick<MindmapState, 'currentMapId' | 'currentMap'>, id: string) => s.currentMapId === id && s.currentMap === null;

export function getWsClient(): WsClient | null {
  return wsClient;
}

// ── Store implementation ───────────────────────────────────────

/**
 * Fold (`collapsed = true`) or open every branch below `scopeId`. The scope
 * node itself always ends up open, so a collapse-all still shows its first
 * level. Returns a new nodes record, or null when nothing changes.
 */
export function setCollapsedInSubtree(
  nodes: Record<string, Node>,
  scopeId: string,
  collapsed: boolean,
): Record<string, Node> | null {
  let next: Record<string, Node> | null = null;
  const stack = [scopeId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    const node = nodes[id];
    if (!node || node.childrenIds.length === 0) continue;
    const want = id === scopeId ? false : collapsed;
    if (!!node.collapsed !== want) {
      next ??= { ...nodes };
      next[id] = { ...node, collapsed: want };
    }
    for (const cid of node.childrenIds) stack.push(cid);
  }
  return next;
}

export const useMindmapStore = create<MindmapState>((set, get) => ({
  user: null,
  token: api.getToken(),
  maps: [],
  currentMapId: null,
  currentMap: null,
  nodes: {},
  rootNodeId: null,
  selectedNodeIds: [],
  selectedNodeId: null,
  editingNodeId: null,
  computed: new Map(),
  foreignPredecessors: [],
  layoutType: 'tree-lr' as const,
  focusNodeId: null,
  maxDepth: DEFAULT_MAX_DEPTH,
  cycles: [],
  activeCycleFilter: null,
  versions: [],
  activeVersionFilter: null,
  reqVersionFilter: null,
  reqVersionMode: 'cumulative' as const,
  activePhaseFilter: null,
  nodeActors: new Map(),
  nodeActorsMapId: null,
  members: [],
  membersMapId: null,
  membersError: null,
  activeView: defaultViewForRole(readStoredRole()),
  showcasePending: 0,
  setShowcasePending: (n) => set({ showcasePending: n }),
  loading: false,
  error: null,
  wsConnected: false,
  fleetRev: 0,
  asksRev: 0,
  presence: {},
  followingUserId: null,

  // ── Auth actions ──────────────────────────────────────────────

  login: async (email: string, password: string) => {
    set({ loading: true, error: null });
    try {
      const res = await api.login(email, password);
      api.setToken(res.token);
      set({ user: res.user, token: res.token, loading: false });
    } catch (e: any) {
      set({ loading: false, error: e.message ?? 'Login failed' });
      throw e;
    }
  },

  register: async (email: string, password: string, name: string) => {
    set({ loading: true, error: null });
    try {
      const res = await api.register(email, password, name);
      api.setToken(res.token);
      set({ user: res.user, token: res.token, loading: false });
    } catch (e: any) {
      set({ loading: false, error: e.message ?? 'Registration failed' });
      throw e;
    }
  },

  logout: () => {
    api.clearToken();
    if (wsClient) {
      wsClient.close();
      wsClient = null;
    }
    set({
      user: null,
      token: null,
      maps: [],
      currentMapId: null,
      currentMap: null,
      nodes: {},
      rootNodeId: null,
      selectedNodeIds: [],
      selectedNodeId: null,
      editingNodeId: null,
      computed: new Map(),
      foreignPredecessors: [],
      wsConnected: false,
      error: null,
      presence: {},
      followingUserId: null,
    });
  },

  checkAuth: async () => {
    const token = api.getToken();
    if (!token) {
      set({ user: null, token: null });
      return;
    }
    try {
      const user = await api.getMe();
      set({ user, token });
    } catch (e) {
      // Unreachable server with nothing cached: keep the token so the
      // session survives until the connection is back.
      if (!(e instanceof TypeError)) api.clearToken();
      set({ user: null, token: null });
    }
  },

  // ── Map actions ──────────────────────────────────────────────

  loadMaps: async () => {
    set({ loading: true, error: null });
    try {
      const maps = await api.fetchMaps();
      set({ maps, loading: false });
    } catch (e: any) {
      set({ loading: false, error: e.message ?? 'Failed to load maps' });
    }
  },

  openWikiAhead: (id, at = {}) => {
    if (get().currentMapId !== null) return false;
    set({
      currentMapId: id,
      currentMap: null,
      activeView: 'wiki',
      searchRequest: null,
      wikiPage: null,
      wikiAt: null,
      wikiTour: null,
      wikiProposal: null,
      wikiChapter: null,
      wikiDive: null,
      ...at,
    });
    wikiOpens(id, get().wikiTour);
    return true;
  },

  loadMap: async (id: string) => {
    const closed = closedMaps;
    lastLoad = id;
    if (wikiOpeningMap() !== id) wikiShown();
    set({ loading: true, error: null });

    // Disconnect previous WebSocket
    if (wsClient) {
      wsClient.close();
      wsClient = null;
    }

    try {
      const data = await api.fetchMap(id);
      // Closed while it loaded (the wiki shows before the map is in), or another map was opened: stay there.
      if (closed !== closedMaps || lastLoad !== id) return;
      const nodesMap: Record<string, Node> = {};
      for (const n of data.nodes) {
        nodesMap[n.id] = n;
      }
      const ahead = isWikiAhead(get(), id);
      // A ticket opened from the wiki before the map was in stays selected.
      const picked = ahead ? get().selectedNodeId : null;
      const selected = picked && nodesMap[picked] ? picked : null;

      set({
        currentMapId: id,
        currentMap: data.map,
        nodes: nodesMap,
        rootNodeId: data.map.rootNodeId,
        selectedNodeIds: selected ? [selected] : [],
        selectedNodeId: selected,
        editingNodeId: null,
        // Another map, another repo: its wiki opens on its own home page. One that is open already stays where the reader is.
        ...(ahead
          ? {}
          : { searchRequest: null, wikiPage: null, wikiAt: null, wikiTour: null, wikiProposal: null, wikiChapter: null, wikiDive: null }),
        computed: recomputeValues(nodesMap),
        foreignPredecessors: data.foreignPredecessors ?? [],
        focusNodeId: null,
        maxDepth: DEFAULT_MAX_DEPTH,
        loading: false,
        error: null,
        presence: {},
        followingUserId: null,
      });

      // Connect WebSocket
      wsClient = connectWs(
        id,
        (msg: any) => handleWsMessage(msg, set, get),
        (connected) => set({ wsConnected: connected }),
      );
    } catch (e: any) {
      if (closed !== closedMaps || lastLoad !== id) return;
      // Also when the wiki that is open ahead is another map's: its own load was dropped for this one.
      const { currentMapId, currentMap } = get();
      if (currentMapId !== null && currentMap === null) get().closeMap();
      set({ loading: false, error: e.message ?? 'Failed to load map' });
    }
  },

  createMap: async (name: string, aiPolicy?: 'any' | 'local' | 'none') => {
    set({ loading: true, error: null });
    try {
      const { map } = await api.createMap(name, aiPolicy ? { aiPolicy } : {});
      // Reload maps list
      const maps = await api.fetchMaps();
      set({ maps, loading: false });
      // Open the new map
      get().loadMap(map.id);
    } catch (e: any) {
      set({ loading: false, error: e.message ?? 'Failed to create map' });
    }
  },

  closeMap: () => {
    closedMaps++;
    if (wsClient) {
      wsClient.close();
      wsClient = null;
    }
    set({
      currentMapId: null,
      currentMap: null,
      nodes: {},
      rootNodeId: null,
      selectedNodeIds: [],
      selectedNodeId: null,
      editingNodeId: null,
      computed: new Map(),
      foreignPredecessors: [],
      focusNodeId: null,
      maxDepth: DEFAULT_MAX_DEPTH,
      versions: [],
      activeVersionFilter: null,
      reqVersionFilter: null,
      reqVersionMode: 'cumulative',
      activePhaseFilter: null,
      wsConnected: false,
      presence: {},
      followingUserId: null,
      loading: false,
    });
  },

  updateMapName: (name: string) => {
    const state = get();
    if (!state.currentMapId || !state.currentMap) return;

    // Optimistic update
    set({ currentMap: { ...state.currentMap, name } });

    api.updateMap(state.currentMapId, { name }).catch(() => {
      // Revert on error
      set({ currentMap: state.currentMap });
    });
  },

  updateMapSettings: async (fields) => {
    const state = get();
    const mapId = state.currentMapId;
    const before = state.currentMap;
    if (!mapId || !before) return false;

    set({ currentMap: { ...before, ...fields } });
    try {
      const saved = await api.updateMap(mapId, fields);
      // The server clamps (cap → int ≥ 0) — mirror what it kept, not what
      // was sent. Guard against a map switch during the round trip.
      const now = get();
      if (now.currentMapId === mapId && now.currentMap) {
        set({ currentMap: { ...now.currentMap, ...saved } });
      }
      return true;
    } catch (e: any) {
      const now = get();
      if (now.currentMapId === mapId) {
        set({ currentMap: before, error: e?.message ?? 'Failed to save map settings' });
      }
      return false;
    }
  },

  createPhase: async (name: string) => {
    const state = get();
    const mapId = state.currentMapId;
    const map = state.currentMap;
    if (!mapId || !map) return null;

    const trimmed = name.trim();
    if (!trimmed) return null;

    const current = map.phases ?? [];
    // Reuse an existing phase with the same name instead of duplicating.
    const existing = current.find((p) => p.name === trimmed);
    if (existing) return existing.id;

    const newPhase = {
      id: crypto.randomUUID(),
      name: trimmed,
      position: current.length > 0 ? Math.max(...current.map((p) => p.position)) + 1 : 0,
    };
    const phases = [...current, newPhase];

    // Optimistic update so the dropdown shows the phase immediately.
    set({ currentMap: { ...map, phases } });

    try {
      await api.updateMap(mapId, { phases });
      return newPhase.id;
    } catch (e: any) {
      // Revert on error
      set({ currentMap: { ...get().currentMap!, phases: current }, error: e.message ?? 'Failed to create phase' });
      return null;
    }
  },

  // ── Cycle / sprint actions ────────────────────────────────────

  loadCycles: async () => {
    const state = get();
    const mapId = state.currentMapId;
    if (!mapId) {
      set({ cycles: [] });
      return true;
    }
    try {
      const cycles = await api.fetchCycles(mapId);
      if (get().currentMapId === mapId) set({ cycles });
      return true;
    } catch (e: any) {
      set({ error: e.message ?? 'Failed to load cycles' });
      return false;
    }
  },

  createCycle: async (name, startDate, endDate) => {
    const state = get();
    const mapId = state.currentMapId;
    if (!mapId) return;
    try {
      const cycle = await api.createCycle(mapId, name, startDate, endDate);
      set({ cycles: [...state.cycles, cycle] });
    } catch (e: any) {
      set({ error: e.message ?? 'Failed to create cycle' });
    }
  },

  updateCycle: async (id, fields) => {
    const state = get();
    const prev = state.cycles;
    // Optimistic update
    set({
      cycles: state.cycles.map((c) => (c.id === id ? { ...c, ...fields } : c)),
    });
    try {
      const updated = await api.updateCycle(id, fields);
      set({
        cycles: get().cycles.map((c) => (c.id === id ? updated : c)),
      });
    } catch (e: any) {
      set({ cycles: prev, error: e.message ?? 'Failed to update cycle' });
    }
  },

  deleteCycle: async (id) => {
    const state = get();
    const prev = state.cycles;
    set({ cycles: state.cycles.filter((c) => c.id !== id) });
    if (state.activeCycleFilter === id) {
      set({ activeCycleFilter: null });
    }
    try {
      await api.deleteCycle(id);
    } catch (e: any) {
      set({ cycles: prev, error: e.message ?? 'Failed to delete cycle' });
    }
  },

  assignNodeToCycle: async (nodeId, cycleId) => {
    const state = get();
    const node = state.nodes[nodeId];
    if (!node) return;
    const prevCycleId = node.cycleId;

    // Optimistic update
    const updatedNodes = {
      ...state.nodes,
      [nodeId]: { ...node, cycleId, updatedAt: new Date().toISOString() },
    };
    set({ nodes: updatedNodes });

    try {
      await api.assignNodeToCycle(cycleId, nodeId);
    } catch (e: any) {
      // Revert
      const revertNodes = {
        ...get().nodes,
        [nodeId]: { ...get().nodes[nodeId], cycleId: prevCycleId },
      };
      set({ nodes: revertNodes, error: e.message ?? 'Failed to assign node to cycle' });
    }
  },

  unassignNodeFromCycle: async (nodeId, cycleId) => {
    const state = get();
    const node = state.nodes[nodeId];
    if (!node) return;

    // Optimistic update
    const updatedNodes = {
      ...state.nodes,
      [nodeId]: { ...node, cycleId: null, updatedAt: new Date().toISOString() },
    };
    set({ nodes: updatedNodes });

    try {
      await api.unassignNodeFromCycle(cycleId, nodeId);
    } catch (e: any) {
      // Revert
      const revertNodes = {
        ...get().nodes,
        [nodeId]: { ...get().nodes[nodeId], cycleId },
      };
      set({ nodes: revertNodes, error: e.message ?? 'Failed to unassign node from cycle' });
    }
  },

  setActiveCycleFilter: (cycleId) => set({ activeCycleFilter: cycleId }),

  // ── Version actions ──────────────────────────────────────────

  loadVersions: async () => {
    const state = get();
    const mapId = state.currentMapId;
    if (!mapId) {
      set({ versions: [] });
      return true;
    }
    try {
      const versions = await api.fetchVersions(mapId);
      if (get().currentMapId === mapId) set({ versions });
      return true;
    } catch (e: any) {
      set({ error: e.message ?? 'Failed to load versions' });
      return false;
    }
  },

  loadScopeLists: () => {
    const mapId = get().currentMapId;
    if (!mapId) return Promise.resolve();
    if (scopeLists?.mapId === mapId) return scopeLists.loaded;
    const mine: { mapId: string; loaded: Promise<void> } = {
      mapId,
      loaded: Promise.all([get().loadCycles(), get().loadVersions()]).then((ok) => {
        if (ok.includes(false) && scopeLists === mine) scopeLists = null;
      }),
    };
    scopeLists = mine;
    return mine.loaded;
  },

  /**
   * Fetch the per-node "who last touched this" map for the current map.
   *
   * Only the Workload view needs it, and it costs a query over the whole
   * change log, so it is loaded on demand when that view mounts rather
   * than as part of loadMap. Cached per map id; a failure leaves the map
   * empty, which just degrades attribution back to assignees/claims.
   */
  loadNodeActors: async () => {
    const state = get();
    const mapId = state.currentMapId;
    if (!mapId) {
      set({ nodeActors: new Map(), nodeActorsMapId: null });
      return;
    }
    if (state.nodeActorsMapId === mapId) return;
    try {
      const { actors } = await api.fetchNodeActors(mapId);
      set({
        nodeActors: new Map(actors.map((a) => [a.nodeId, { userId: a.userId, userName: a.userName }])),
        nodeActorsMapId: mapId,
      });
    } catch {
      set({ nodeActors: new Map(), nodeActorsMapId: mapId });
    }
  },

  /**
   * Fetch the assignable people for the current map. Cached per map id;
   * on failure the list stays empty, which degrades the assignee picker
   * to "show whatever ids the node already carries" rather than blocking
   * the panel.
   */
  loadMembers: async () => {
    const state = get();
    const mapId = state.currentMapId;
    if (!mapId) {
      set({ members: [], membersMapId: null, membersError: null });
      return;
    }
    // Loaded is loaded; a failed load is tried again.
    if (state.membersMapId === mapId && !state.membersError) return;
    try {
      const { members } = await api.fetchMapMembers(mapId);
      set({ members, membersMapId: mapId, membersError: null });
    } catch (e) {
      set({ members: [], membersMapId: mapId, membersError: e instanceof Error ? e.message : 'members unavailable' });
    }
  },

  createVersion: async (fields) => {
    const state = get();
    const mapId = state.currentMapId;
    if (!mapId) return null;
    try {
      // The order lint (#331) is computed client-side in ReleasesView from
      // the version list; strip it so Version objects stay clean.
      const { warnings: _warnings, ...created } = await api.createVersion(mapId, fields);
      set({ versions: [...state.versions, created] });
      return created;
    } catch (e: any) {
      set({ error: e.message ?? 'Failed to create version' });
      return null;
    }
  },

  updateVersion: async (id, fields) => {
    const state = get();
    const prev = state.versions;
    set({
      versions: state.versions.map((v) => (v.id === id ? { ...v, ...fields } as Version : v)),
    });
    try {
      const { warnings: _warnings, ...updated } = await api.updateVersion(id, fields);
      set({
        versions: get().versions.map((v) => (v.id === id ? updated : v)),
      });
    } catch (e: any) {
      set({ versions: prev, error: e.message ?? 'Failed to update version' });
    }
  },

  deleteVersion: async (id) => {
    const state = get();
    const prev = state.versions;
    set({ versions: state.versions.filter((v) => v.id !== id) });
    if (state.activeVersionFilter === id) {
      set({ activeVersionFilter: null });
    }
    if (state.reqVersionFilter === id) {
      set({ reqVersionFilter: null });
    }
    try {
      await api.deleteVersion(id);
    } catch (e: any) {
      set({ versions: prev, error: e.message ?? 'Failed to delete version' });
    }
  },

  setActiveVersionFilter: (versionId) => set({ activeVersionFilter: versionId }),

  setReqVersionFilter: (versionId) => set({ reqVersionFilter: versionId }),

  setReqVersionMode: (mode) => set({ reqVersionMode: mode }),

  // ── Phase actions ────────────────────────────────────────────

  setActivePhaseFilter: (phaseId) => set({ activePhaseFilter: phaseId }),

  // ── View actions ─────────────────────────────────────────────

  setActiveView: (view) => {
    viewPicks++;
    set((s) => ({ activeView: view, searchRequest: s.searchRequest?.view === view ? s.searchRequest : null }));
  },
  searchRequest: null,
  requestFromSearch: (request) => {
    viewPicks++;
    set({ activeView: request.view, searchRequest: request });
  },
  clearSearchRequest: () => set({ searchRequest: null }),
  mapSearchOpen: false,
  setMapSearchOpen: (open) => set({ mapSearchOpen: open }),
  wikiPage: null,
  // Another page: its section link no longer applies.
  setWikiPage: (path) => {
    if (get().wikiPage !== path) set({ wikiPage: path, wikiAt: null });
  },
  wikiAt: null,
  setWikiAt: (headingId) => set({ wikiAt: headingId }),
  mapAccess: null,
  loadMapAccess: async (mapId) => {
    try {
      const access = await api.fetchMyMapAccess(mapId);
      // Null: asked for together with the map, and in before it.
      if ((get().currentMapId ?? mapId) === mapId) set({ mapAccess: { ...access, mapId } });
      return access;
    } catch {
      return null;
    }
  },
  openMap: async (mapId) => {
    const closed = closedMaps;
    const picks = viewPicks;
    let loading = true;
    const loaded = get().loadMap(mapId).finally(() => {
      loading = false;
    });
    const access = await get().loadMapAccess(mapId);
    if (closed !== closedMaps) return;
    const view = landingView(null, access?.permission ?? null, get().viewRole, access?.ideaGiver === true);
    if (view === 'wiki' && loading && get().openWikiAhead(mapId)) return loaded;
    await loaded;
    if (get().currentMapId !== mapId) return;
    // The map can be on screen before the access is known: a tab picked there stays.
    if (picks === viewPicks && (view === 'wiki' || view === 'me')) set({ activeView: view });
  },
  wikiTour: null,
  setWikiTour: (tour) => set({ wikiTour: tour }),
  wikiProposal: null,
  setWikiProposal: (nodeId) => set({ wikiProposal: nodeId }),
  wikiChapter: null,
  setWikiChapter: (chapterId) => set({ wikiChapter: chapterId }),
  wikiDive: null,
  setWikiDive: (diveId) => set({ wikiDive: diveId }),
  viewRole: readStoredRole(),
  setViewRole: (role) => {
    writeStoredRole(role);
    viewPicks++;
    set((state) => ({ viewRole: role, activeView: reconcileView(role, state.activeView) }));
  },

  // ── Drill-down actions ──────────────────────────────────────

  setFocusNode: (nodeId) => {
    const state = get();
    // Validate node exists (or null for root)
    if (nodeId !== null && !state.nodes[nodeId]) return;
    if (nodeId === state.focusNodeId) return;
    // The drill-down trail lives in browser history — focus changes push a
    // URL entry (see useUrlState), so Back walks it natively.
    set({ focusNodeId: nodeId });
  },

  setMaxDepth: (depth) => set({ maxDepth: depth }),

  setFollowingUser: (userId) => set({ followingUserId: userId }),

  getVisibleNodes: (options) => {
    const { respectFocus = true, respectDepth = false, respectCollapsed = true } = options ?? {};
    const { nodes, rootNodeId, focusNodeId, maxDepth, activeVersionFilter, activeCycleFilter, activePhaseFilter } = get();
    if (!rootNodeId) return [];

    const effectiveRootId = (respectFocus ? focusNodeId : null) ?? rootNodeId;
    const effectiveRoot = nodes[effectiveRootId];
    if (!effectiveRoot) return [];

    // Build the visible set for the active version + sprint + phase
    // filters — see `collectScopeMatches` in scopeFilter.ts for the tag
    // inheritance / AND semantics (shared with KanbanView and GanttView).
    //
    // We walk from rootNodeId (not effectiveRootId) so inheritance picks
    // up tags on nodes above the current drill-down focus, and we expand
    // with ancestors of in-scope nodes so the mindmap stays a connected
    // tree even when scope nodes are deep.
    const scopeFilters = {
      versionId: activeVersionFilter,
      cycleId: activeCycleFilter,
      phaseId: activePhaseFilter,
    };
    let filterMatchIds: Set<string> | null = null;
    if (hasActiveScopeFilter(scopeFilters)) {
      const directMatches = collectScopeMatches(nodes, rootNodeId, scopeFilters);

      // Expand with ancestors of every in-scope node so the tree stays
      // connected back to the root.
      filterMatchIds = new Set<string>();
      for (const id of directMatches) {
        let cur: Node | undefined = nodes[id];
        while (cur && !filterMatchIds.has(cur.id)) {
          filterMatchIds.add(cur.id);
          cur = cur.parentId ? nodes[cur.parentId] : undefined;
        }
      }
    }

    const result: VisibleNode[] = [];

    // Count all descendants of a node
    function countDescendants(nodeId: string): number {
      const node = nodes[nodeId];
      if (!node) return 0;
      let count = 0;
      for (const childId of node.childrenIds) {
        if (filterMatchIds && !filterMatchIds.has(childId)) continue;
        count += 1 + countDescendants(childId);
      }
      return count;
    }

    // BFS/DFS from the focus node with depth tracking
    function walk(nodeId: string, depth: number) {
      const node = nodes[nodeId];
      if (!node) return;

      // Skip nodes not in the active filter set
      if (filterMatchIds && !filterMatchIds.has(nodeId)) return;

      const visibleChildren = filterMatchIds
        ? node.childrenIds.filter((id) => filterMatchIds!.has(id))
        : node.childrenIds;
      const atMaxDepth = respectDepth && maxDepth > 0 && depth >= maxDepth;
      const hasChildren = visibleChildren.length > 0;
      const hasHiddenChildren = atMaxDepth && hasChildren;
      const hiddenDescendantCount = hasHiddenChildren ? countDescendants(nodeId) : 0;

      result.push({
        node,
        depth,
        hasHiddenChildren,
        hiddenDescendantCount,
        isDimmed: false,
      });

      // Don't recurse past maxDepth (0 = unlimited)
      if (!atMaxDepth && (!respectCollapsed || !node.collapsed)) {
        for (const childId of visibleChildren) {
          walk(childId, depth + 1);
        }
      }
    }

    walk(effectiveRootId, 0);

    // Drilled in (focus below the root): the way back — the focus node's
    // ancestors, root first, dimmed. Not its siblings: drawn left of the
    // focus node they read as its parents, and the real parent was missing.
    if (respectFocus && focusNodeId && focusNodeId !== rootNodeId) {
      const trail: Node[] = [];
      const seen = new Set<string>([focusNodeId]);
      let cur = nodes[focusNodeId]?.parentId ? nodes[nodes[focusNodeId].parentId!] : undefined;
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        trail.unshift(cur);
        cur = cur.parentId ? nodes[cur.parentId] : undefined;
      }
      trail.forEach((node, i) => {
        result.push({
          node,
          depth: i - trail.length, // left of the focus node (depth 0)
          hasHiddenChildren: false,
          hiddenDescendantCount: 0,
          isDimmed: true,
        });
      });
    }

    return result;
  },

  getFocusBreadcrumb: () => {
    const { nodes, rootNodeId, focusNodeId } = get();
    if (!rootNodeId) return [];

    const crumbs: Array<{ id: string; text: string }> = [];
    let currentId = focusNodeId;

    // Walk up from focusNode to root
    while (currentId) {
      const node = nodes[currentId];
      if (!node) break;
      crumbs.unshift({ id: node.id, text: node.text });
      if (node.id === rootNodeId) break;
      currentId = node.parentId;
    }

    // If we didn't reach the root, prepend it
    if (crumbs.length === 0 || crumbs[0].id !== rootNodeId) {
      const root = nodes[rootNodeId];
      if (root) {
        crumbs.unshift({ id: root.id, text: root.text });
      }
    }

    return crumbs;
  },

  // ── Helpers ─────────────────────────────────────────────────

  getLeafNodes: () => {
    const { nodes } = get();
    return Object.values(nodes).filter((n) => n.childrenIds.length === 0);
  },

  getNodeBreadcrumb: (nodeId: NodeId) => {
    const { nodes } = get();
    const parts: string[] = [];
    let current = nodes[nodeId];
    // Walk up parents (skip the node itself and the root)
    while (current?.parentId) {
      const parent = nodes[current.parentId];
      if (!parent) break;
      if (parent.parentId !== null) {
        // Skip root node from breadcrumb
        parts.unshift(parent.text);
      }
      current = parent;
    }
    return parts.join(' > ');
  },

  // ── Node actions ─────────────────────────────────────────────

  // ── Layout actions ────────────────────────────────────────────

  setLayoutType: (layout) => set({ layoutType: layout }),

  // ── Selection actions ───────────────────────────────────────

  selectNode: (id) => set({
    selectedNodeIds: id ? [id] : [],
    selectedNodeId: id,
    editingNodeId: null,
  }),

  toggleSelectNode: (id) => {
    const state = get();
    const ids = state.selectedNodeIds.includes(id)
      ? state.selectedNodeIds.filter((i) => i !== id)
      : [...state.selectedNodeIds, id];
    // The most recently touched node is the anchor, not the first one
    // selected. `selectedNodeId` drives the property panel and keyboard
    // navigation: with ids[0], shift-clicking three nodes showed the first
    // one in the panel — the one you are least thinking about right now.
    // On deselect, the last remaining node takes over.
    set({
      selectedNodeIds: ids,
      selectedNodeId: ids[ids.length - 1] ?? null,
      editingNodeId: null,
    });
  },

  selectAllNodes: () => {
    const state = get();
    const allIds = Object.keys(state.nodes);
    set({ selectedNodeIds: allIds, selectedNodeId: allIds[0] ?? null });
  },

  clearSelection: () => set({ selectedNodeIds: [], selectedNodeId: null, editingNodeId: null }),

  startEditing: (id) => set({ editingNodeId: id }),

  addNode: (parentId, text = 'New node', asSibling = false, position, fields) => {
    const state = get();
    const mapId = state.currentMapId;
    let targetParentId = parentId;
    let insertIndex = -1;

    if (asSibling) {
      const parentNode = state.nodes[parentId];
      if (parentNode?.parentId) {
        const grandparent = state.nodes[parentNode.parentId];
        if (grandparent) {
          targetParentId = grandparent.id;
          insertIndex = grandparent.childrenIds.indexOf(parentId) + 1;
        }
      } else {
        targetParentId = parentId;
      }
    }

    // Generate a temporary ID for optimistic update
    const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const now = new Date().toISOString();
    const newNode: Node = {
      id: tempId,
      mapId: mapId ?? '',
      parentId: targetParentId,
      childrenIds: [],
      text,
      description: null,
      x: position?.x ?? null,
      y: position?.y ?? null,
      collapsed: false,
      effortEstimate: null,
      estimateSource: null,
      descriptionSource: null,
      ideaOutcomeNote: null,
      ideaOutcomeNoteSource: null,
      actualEffort: null,
      percentComplete: null,
      status: null,
      blockedReason: null,
      blockedAt: null,
      blockerInfo: null,
      assigneeIds: [],
      priority: null,
      dueDate: null,
      startDate: null,
      tags: [],
      customFields: {},
      dependencies: [],
      versionId: null,
      cycleId: null,
      externalLinks: [],
      attachments: [],
      autoProgress: 'off',
      parked: false,
      priorityRank: null,
    completedAt: null,
      startedAt: null,
      expectedDoneAt: null,
      leadTime: null,
      requestedAt: null,
      waitingOn: null,
      requirementId: null,
      requirementPriority: null,
      requirementText: null,
      phaseId: null,
      verificationText: null,
      verificationUrl: null,
      verificationVideoUrl: null,
      verificationVideoPosterUrl: null,
      // Orchestration substrate (#111)
      claimedBySession: null,
      claimedAt: null,
      scopes: [],
      scopesSource: null,
      createdAt: now,
      updatedAt: now,
      createdBy: state.user?.id ?? 'user-001',
      // Optimistic stub only — the server sets the real reporter (#490).
      reportedBy: state.user?.id ? { kind: 'user', userId: state.user.id } : null,
      // The server stamps it from the trust policy (#492).
      approval: null,
      revision: 1,
      deletedAt: null,
      ...(fields ?? {}),
    };

    // Optimistic local update
    const updatedNodes = { ...state.nodes };
    const parent = { ...updatedNodes[targetParentId] };
    const newChildren = [...parent.childrenIds];
    if (insertIndex >= 0 && insertIndex < newChildren.length) {
      newChildren.splice(insertIndex, 0, tempId);
    } else {
      newChildren.push(tempId);
      insertIndex = newChildren.length - 1;
    }
    parent.childrenIds = newChildren;
    updatedNodes[targetParentId] = parent;
    updatedNodes[tempId] = newNode;

    set({
      nodes: updatedNodes,
      selectedNodeIds: [tempId],
      selectedNodeId: tempId,
      editingNodeId: tempId,
      computed: recomputeValues(updatedNodes),
    });

    // Sync to API
    if (mapId) {
      api.createNode(mapId, targetParentId, text, insertIndex >= 0 ? insertIndex : undefined, position, fields)
        .then((created) => {
          // Wrong-map guard: the answer says where a misfiled ticket belongs.
          const { misfiled, versionDefault, ...serverNode } = created as Node & { misfiled?: MisfiledRepo; versionDefault?: VersionDefault };
          if (misfiled) showMisfiledToast(mapId, serverNode, misfiled);
          // The gate default: "added to V1" with a way back out.
          if (versionDefault) showVersionDefaultToast(mapId, serverNode, versionDefault);
          // Replace temp node with server node
          const current = get();
          const nodes = { ...current.nodes };

          // Remove temp node
          delete nodes[tempId];
          nodes[serverNode.id] = serverNode;

          // Update parent's childrenIds to swap temp -> real id, deduplicating
          const p = nodes[targetParentId];
          if (p) {
            const swapped = p.childrenIds.map((cid) => (cid === tempId ? serverNode.id : cid));
            nodes[targetParentId] = {
              ...p,
              childrenIds: [...new Set(swapped)],
            };
          }

          const newState: Partial<MindmapState> = {
            nodes,
            computed: recomputeValues(nodes),
          };

          // Update selection if still pointing to temp
          if (current.selectedNodeId === tempId) {
            newState.selectedNodeIds = current.selectedNodeIds.map((i) => i === tempId ? serverNode.id : i);
            newState.selectedNodeId = serverNode.id;
          }
          if (current.editingNodeId === tempId) {
            newState.editingNodeId = serverNode.id;
          }

          set(newState);
        })
        .catch(() => {
          // Revert optimistic update
          const current = get();
          const nodes = { ...current.nodes };
          delete nodes[tempId];
          const p = nodes[targetParentId];
          if (p) {
            nodes[targetParentId] = {
              ...p,
              childrenIds: p.childrenIds.filter((cid) => cid !== tempId),
            };
          }
          set({
            nodes,
            selectedNodeIds: [targetParentId],
            selectedNodeId: targetParentId,
            editingNodeId: null,
            computed: recomputeValues(nodes),
            error: 'Failed to create node',
          });
        });
    }

    return tempId;
  },

  applyServerNode: (node) => {
    const state = get();
    if (!state.nodes[node.id]) return;
    const nodes = { ...state.nodes, [node.id]: node };
    set({ nodes, computed: recomputeValues(nodes) });
  },

  unblockNode: async (id) => {
    const state = get();
    const mapId = state.currentMapId;
    if (!mapId || !state.nodes[id]) {
      set({ error: 'That ticket is no longer on this map.' });
      return false;
    }
    try {
      const { node } = await api.unblockNode(mapId, id);
      const current = get();
      if (current.currentMapId !== mapId) return true;
      const nodes = { ...current.nodes, [id]: node };
      set({ nodes, computed: recomputeValues(nodes) });
      return true;
    } catch (e: any) {
      set({ error: e?.message ?? 'Failed to release the ticket' });
      return false;
    }
  },

  flagBlocker: async (id, body) => {
    const state = get();
    const mapId = state.currentMapId;
    if (!mapId || !state.nodes[id]) {
      set({ error: 'That ticket is no longer on this map.' });
      return false;
    }
    try {
      const { node } = await api.flagBlocker(mapId, id, body);
      const current = get();
      if (current.currentMapId !== mapId) return true;
      const nodes = { ...current.nodes, [id]: node };
      set({ nodes, computed: recomputeValues(nodes) });
      return true;
    } catch (e: any) {
      set({ error: e?.message ?? 'Failed to flag the blocker' });
      return false;
    }
  },

  stopFleetTicket: async (id, blockedReason) => {
    const state = get();
    const mapId = state.currentMapId;
    if (!mapId || !state.nodes[id]) {
      set({ error: 'That ticket is no longer on this map.' });
      return false;
    }
    try {
      const node = await api.updateNode(mapId, id, { blockedReason });
      const current = get();
      if (current.currentMapId !== mapId || !current.nodes[id]) return true;
      const nodes = { ...current.nodes, [id]: node };
      set({ nodes, computed: recomputeValues(nodes) });
      return true;
    } catch (e: any) {
      set({ error: e?.message ?? 'Failed to stop the ticket' });
      return false;
    }
  },

  bulkUpdateNodes: (items) => {
    const state = get();
    const live = items.filter((i) => state.nodes[i.id]);
    if (live.length === 0) return;
    const prev = new Map(live.map((i) => [i.id, state.nodes[i.id]]));
    const now = new Date().toISOString();
    const nodes = { ...state.nodes };
    for (const i of live) nodes[i.id] = { ...nodes[i.id], ...i.updates, updatedAt: now };
    set({ nodes, computed: recomputeValues(nodes) });

    const mapId = state.currentMapId;
    const remote = live.filter((i) => !i.id.startsWith('temp-'));
    if (!mapId || remote.length === 0) return;
    const revert = (ids: Iterable<string>, error: string) => {
      const current = { ...get().nodes };
      for (const id of ids) {
        const p = prev.get(id);
        if (p && current[id]) current[id] = p;
      }
      set({ nodes: current, computed: recomputeValues(current), error });
    };
    api
      .bulkUpdateNodes(
        mapId,
        remote.map((i) => ({ id: i.id, fields: i.updates, expectedRevision: prev.get(i.id)!.revision })),
      )
      .then(({ results }) => {
        const failed = results.filter((r) => !r.ok);
        if (failed.length === 0) return;
        const current = { ...get().nodes };
        const reverted: string[] = [];
        for (const r of failed) {
          if (r.ok) continue;
          if (r.error.code === 'REVISION_CONFLICT' && r.error.current) current[r.id] = r.error.current;
          else reverted.push(r.id);
        }
        for (const id of reverted) {
          const p = prev.get(id);
          if (p && current[id]) current[id] = p;
        }
        set({
          nodes: current,
          computed: recomputeValues(current),
          error: `${failed.length} of ${results.length} updates failed${failed.some((r) => !r.ok && r.error.code === 'REVISION_CONFLICT') ? ' — some nodes were changed by someone else and now show their version' : ''}.`,
        });
      })
      .catch(() => revert(prev.keys(), 'Failed to update nodes'));
  },

  updateNode: (id, updates) => {
    const state = get();
    const node = state.nodes[id];
    if (!node) return;

    const prevNode = node;
    const updatedNode = { ...node, ...updates, updatedAt: new Date().toISOString() };
    const updatedNodes = { ...state.nodes, [id]: updatedNode };

    // Optimistic update
    set({
      nodes: updatedNodes,
      computed: recomputeValues(updatedNodes),
    });

    // Sync to API (skip for temp nodes)
    if (state.currentMapId && !id.startsWith('temp-')) {
      api
        .updateNode(state.currentMapId, id, updates, prevNode.revision)
        .catch((err: unknown) => {
          const current = get();
          // 409 → someone else wrote first. Server returned their current
          // state in error.details.current; replace ours with that and tell
          // the user we discarded their edit so they can retry.
          if (err instanceof api.ApiError && err.code === 'REVISION_CONFLICT') {
            const serverNode = (err.details?.current as Node | undefined) ?? null;
            if (serverNode) {
              const nodes = { ...current.nodes, [id]: serverNode };
              set({
                nodes,
                computed: recomputeValues(nodes),
                error: 'Someone else changed this node — your edit was discarded.',
              });
              return;
            }
          }
          // Other failures — revert to the pre-edit local state.
          const nodes = { ...current.nodes, [id]: prevNode };
          set({ nodes, computed: recomputeValues(nodes), error: 'Failed to update node' });
        });
    }
  },

  deleteNode: (id) => {
    const state = get();
    if (id === state.rootNodeId) return;

    const node = state.nodes[id];
    if (!node || !node.parentId) return;

    // Collect all descendants for snapshot (revert)
    const snapshot = { ...state.nodes };

    // Collect descendants
    const toDelete = new Set<string>();
    const queue = [id];
    while (queue.length > 0) {
      const current = queue.shift()!;
      toDelete.add(current);
      const n = state.nodes[current];
      if (n) queue.push(...n.childrenIds);
    }

    const updatedNodes = { ...state.nodes };
    const parent = { ...updatedNodes[node.parentId] };
    parent.childrenIds = parent.childrenIds.filter((cid) => cid !== id);
    updatedNodes[node.parentId] = parent;

    for (const did of toDelete) {
      delete updatedNodes[did];
    }

    // Find next selection
    let nextSelection: string | null = node.parentId;
    const siblingIdx = state.nodes[node.parentId]?.childrenIds.indexOf(id) ?? -1;
    const siblings = parent.childrenIds;
    if (siblings.length > 0) {
      nextSelection = siblings[Math.min(siblingIdx, siblings.length - 1)];
    }

    // Optimistic update
    set({
      nodes: updatedNodes,
      selectedNodeIds: nextSelection ? [nextSelection] : [],
      selectedNodeId: nextSelection,
      editingNodeId: null,
      computed: recomputeValues(updatedNodes),
    });

    // Sync to API (skip for temp nodes)
    if (state.currentMapId && !id.startsWith('temp-')) {
      api.deleteNode(state.currentMapId, id).catch(() => {
        set({
          nodes: snapshot,
          computed: recomputeValues(snapshot),
          error: 'Failed to delete node',
        });
      });
    }
  },

  // ── Soft-delete / Trash (#107) ──────────────────────────────
  listDeletedNodes: async (sinceDays) => {
    const state = get();
    if (!state.currentMapId) return [];
    const res = await api.listDeleted(state.currentMapId, { sinceDays });
    return res.deleted;
  },

  restoreNode: async (nodeId, opts) => {
    const state = get();
    if (!state.currentMapId) return;
    await api.restoreNode(state.currentMapId, nodeId, opts);
    // The route broadcasts node:restored, which triggers a loadMap on this
    // tab. We also load eagerly so the caller (Trash modal) sees the result
    // without waiting for the round-trip WS echo.
    await get().loadMap(state.currentMapId);
  },

  moveNode: (nodeId, newParentId, index) => {
    const state = get();
    const node = state.nodes[nodeId];
    if (!node || !node.parentId) return;

    const snapshot = { ...state.nodes };

    // Optimistic update
    const updatedNodes = { ...state.nodes };

    // Remove from old parent
    const oldParent = { ...updatedNodes[node.parentId] };
    oldParent.childrenIds = oldParent.childrenIds.filter((cid) => cid !== nodeId);
    updatedNodes[node.parentId] = oldParent;

    // Add to new parent
    const newParent = { ...updatedNodes[newParentId] };
    const newChildren = [...newParent.childrenIds];
    newChildren.splice(index, 0, nodeId);
    newParent.childrenIds = newChildren;
    updatedNodes[newParentId] = newParent;

    // Update node's parentId
    updatedNodes[nodeId] = { ...node, parentId: newParentId };

    set({
      nodes: updatedNodes,
      computed: recomputeValues(updatedNodes),
    });

    if (state.currentMapId && !nodeId.startsWith('temp-')) {
      api.moveNode(state.currentMapId, nodeId, newParentId, index).catch(() => {
        set({
          nodes: snapshot,
          computed: recomputeValues(snapshot),
          error: 'Failed to move node',
        });
      });
    }
  },

  reorderChildren: (parentId, childrenIds) => {
    const state = get();
    const parent = state.nodes[parentId];
    if (!parent) return;

    const snapshot = { ...state.nodes };
    const updatedNodes = { ...state.nodes };
    updatedNodes[parentId] = { ...parent, childrenIds: [...childrenIds] };

    set({
      nodes: updatedNodes,
      computed: recomputeValues(updatedNodes),
    });

    if (state.currentMapId && !parentId.startsWith('temp-')) {
      api.reorderChildren(state.currentMapId, parentId, childrenIds).catch(() => {
        set({
          nodes: snapshot,
          computed: recomputeValues(snapshot),
          error: 'Failed to reorder children',
        });
      });
    }
  },

  toggleCollapse: (id) => {
    const state = get();
    const node = state.nodes[id];
    if (!node || node.childrenIds.length === 0) return;

    const updatedNode = { ...node, collapsed: !node.collapsed };
    set({
      nodes: { ...state.nodes, [id]: updatedNode },
    });
  },

  // Both act on the visible subtree — the drill-down focus when there is
  // one, else the whole map — and land as ONE store update however many
  // nodes change (a per-node toggle re-lays-out the map once per node).
  expandAll: () => {
    const { nodes, rootNodeId, focusNodeId } = get();
    const scopeId = focusNodeId ?? rootNodeId;
    if (!scopeId) return;
    const changed = setCollapsedInSubtree(nodes, scopeId, false);
    if (changed) set({ nodes: changed });
  },

  collapseAll: () => {
    const { nodes, rootNodeId, focusNodeId } = get();
    const scopeId = focusNodeId ?? rootNodeId;
    if (!scopeId) return;
    const changed = setCollapsedInSubtree(nodes, scopeId, true);
    if (changed) set({ nodes: changed });
  },

  recompute: () => {
    const state = get();
    set({ computed: recomputeValues(state.nodes) });
  },
}));

useMindmapStore.subscribe((s, before) => {
  if (s.currentMapId === null) scopeLists = null;
  // The reader left the wiki that is opening (another tab, a tour, the map list): nothing waits for its page.
  const opening = wikiOpeningMap();
  const there = (x: MindmapState) => x.currentMapId === opening && x.activeView === 'wiki' && x.wikiTour === null;
  if (opening !== null && there(before) && !there(s)) wikiShown();
});

// ── WebSocket message handler ──────────────────────────────────

function handleWsMessage(
  msg: any,
  set: (partial: Partial<MindmapState> | ((state: MindmapState) => Partial<MindmapState>)) => void,
  get: () => MindmapState,
) {
  // Dispatch cursor events to window for CursorPresence component
  if (msg.type === 'cursor') {
    window.dispatchEvent(new CustomEvent('ws:cursor', { detail: msg }));
    return;
  }

  // Dispatch comment events to window for CommentsPanel component
  if (msg.type?.startsWith('comment:')) {
    window.dispatchEvent(new CustomEvent('ws:comment', { detail: msg }));
    return;
  }

  // Phase 3 follow-up (#102 item 7): dispatch triage events to window
  // for the TriagePanel component. Triage mutations on the server
  // (confirm/override/reclassify single + bulk) broadcast
  // `triage:updated`; the panel listens and refreshes its data without
  // a poll. Mirrors the `ws:comment` pattern above.
  if (msg.type === 'triage:updated') {
    window.dispatchEvent(new CustomEvent('ws:triage', { detail: msg }));
    return;
  }

  // A proposal was filed, discussed, +1'd or decided — the wiki's Proposals list reloads (Contributions 3/5).
  if (msg.type === 'proposals:updated') {
    window.dispatchEvent(new CustomEvent('ws:proposals', { detail: msg }));
    return;
  }

  // A prior-art run finished (Prior art 1/3) — the setup wizard's status line reads it.
  if (msg.type === 'prior-art:updated') {
    window.dispatchEvent(new CustomEvent('ws:prior-art', { detail: msg }));
    return;
  }

  // A push landed on the repo's default branch (#550) — the Docs tab re-lists.
  if (msg.type === 'docs:updated') {
    window.dispatchEvent(new CustomEvent('ws:docs', { detail: msg }));
    return;
  }

  // Questions on wiki pages: collected, asked or answered.
  if (msg.type === 'wiki-questions:updated') {
    window.dispatchEvent(new CustomEvent('ws:wiki-questions', { detail: msg }));
    return;
  }

  // A prior-art run on a node finished (done or failed) — the property panel re-reads it.
  if (msg.type === 'prior-art:updated') {
    window.dispatchEvent(new CustomEvent('ws:prior-art', { detail: msg }));
    return;
  }

  // Viewport / focus presence (follow mode)
  if (msg.type === 'presence:viewport' && msg.userId) {
    const cur = get().presence;
    set({
      presence: {
        ...cur,
        [msg.userId]: {
          userId: msg.userId,
          name: msg.name ?? 'User',
          cx: msg.cx,
          cy: msg.cy,
          zoom: msg.zoom,
          focusNodeId: msg.focusNodeId ?? null,
          lastSeen: Date.now(),
        },
      },
    });
    return;
  }

  // Track user join/leave for the presence list
  if (msg.type === 'user:leave' && msg.userId) {
    const cur = get();
    if (!(msg.userId in cur.presence) && cur.followingUserId !== msg.userId) return;
    const presence = { ...cur.presence };
    delete presence[msg.userId];
    set({
      presence,
      followingUserId: cur.followingUserId === msg.userId ? null : cur.followingUserId,
    });
    return;
  }

  if (msg.type === 'user:join') {
    // Just a hint that someone joined; we'll start tracking them once
    // they emit their first presence:viewport. Nothing to do here yet.
    return;
  }

  const state = get();

  switch (msg.type) {
    case 'node:created': {
      const serverNode = msg.node as Node;
      // Don't duplicate if we already have it (from our own optimistic update)
      if (state.nodes[serverNode.id]) return;

      // Skip if we have a pending temp node for this parent (our API callback will handle it)
      if (serverNode.parentId) {
        const parent = state.nodes[serverNode.parentId];
        if (parent?.childrenIds.some((cid) => cid.startsWith('temp-'))) return;
      }

      const nodes = { ...state.nodes };
      nodes[serverNode.id] = serverNode;

      // Add to parent's children if not already there
      if (serverNode.parentId && nodes[serverNode.parentId]) {
        const parent = { ...nodes[serverNode.parentId] };
        if (!parent.childrenIds.includes(serverNode.id)) {
          parent.childrenIds = [...parent.childrenIds, serverNode.id];
          nodes[serverNode.parentId] = parent;
        }
      }

      set({ nodes, computed: recomputeValues(nodes) });
      break;
    }

    case 'node:updated': {
      const serverNode = msg.node as Node;
      if (!state.nodes[serverNode.id]) return;

      const nodes = { ...state.nodes, [serverNode.id]: serverNode };
      set({ nodes, computed: recomputeValues(nodes) });
      break;
    }

    case 'cycle:updated': {
      // A sprint changed outside this client — the hourly sprint job
      // (#154/#192) activates and completes sprints by their dates.
      void state.loadCycles();
      break;
    }

    // Map settings changed by someone else (a PM in another tab, the
    // Leidang orchestrator's cap/policy write). Only the fleet-facing
    // settings are merged: an optimistic rename in flight (updateMapName is
    // fire-and-forget) must not be reverted by an unrelated cap broadcast.
    case 'map:updated': {
      const serverMap = msg.map as MindMap;
      if (!state.currentMap || state.currentMap.id !== serverMap.id) return;
      const patch: Partial<MindMap> = {};
      for (const key of BROADCAST_MAP_SETTINGS) {
        if (key in serverMap) (patch as Record<string, unknown>)[key] = serverMap[key];
      }
      set({ currentMap: { ...state.currentMap, ...patch } });
      break;
    }

    case 'node:deleted': {
      const deletedIds = msg.deletedIds as string[];
      const nodes = { ...state.nodes };

      // Remove from parent
      const nodeToDelete = state.nodes[msg.nodeId];
      if (nodeToDelete?.parentId && nodes[nodeToDelete.parentId]) {
        const parent = { ...nodes[nodeToDelete.parentId] };
        parent.childrenIds = parent.childrenIds.filter((cid) => !deletedIds.includes(cid));
        nodes[nodeToDelete.parentId] = parent;
      }

      for (const did of deletedIds) {
        delete nodes[did];
      }

      const newState: Partial<MindmapState> = { nodes, computed: recomputeValues(nodes) };

      // Clear selection if it was deleted
      const remainingSelected = state.selectedNodeIds.filter((id) => !deletedIds.includes(id));
      if (remainingSelected.length !== state.selectedNodeIds.length) {
        newState.selectedNodeIds = remainingSelected;
        newState.selectedNodeId = remainingSelected[0] ?? null;
        newState.editingNodeId = null;
      }

      set(newState);
      break;
    }

    case 'node:moved': {
      // Reload map to get fresh state (moves are complex)
      get().loadMap(state.currentMapId!);
      break;
    }

    case 'node:restored': {
      // A restore re-introduces nodes that aren't in our local state and
      // re-splices the root into its parent's children_order. Easiest +
      // correct reaction is a full reload — restore is rare and the round
      // trip is small relative to the alternative of replaying the splice.
      if (state.currentMapId) {
        get().loadMap(state.currentMapId);
      }
      break;
    }

    case 'node:reordered': {
      const { parentId, childrenIds } = msg as { parentId: string; childrenIds: string[] };
      if (!state.nodes[parentId]) return;

      const nodes = { ...state.nodes };
      nodes[parentId] = { ...nodes[parentId], childrenIds };
      set({ nodes, computed: recomputeValues(nodes) });
      break;
    }

    // A satellite rollup or an orchestrator tick landed — the payload is not
    // on the socket (rollups are large); the Fleet card refetches.
    case 'fleet:updated': {
      set({ fleetRev: state.fleetRev + 1 });
      break;
    }

    // The orchestrator pushed a new asks set, or someone answered one.
    case 'asks:updated': {
      set({ asksRev: state.asksRev + 1 });
      break;
    }
  }
}
