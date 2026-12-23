import { useEffect, useRef, useState } from 'react';
import { useMindmapStore, viewPickCount, type ActiveView } from './store.js';
import {
  EMPTY_URL_STATE,
  isNavChange,
  landingView,
  parseUrlState,
  resolveDepth,
  resolveView,
  serializeUrlState,
  validateUrlState,
  type UrlState,
  type UrlStateContext,
} from './urlState.js';

/**
 * Keeps the browser URL and the view state in sync, both directions, so a
 * copied link or a reload puts you back where you were.
 *
 * Owns three flows:
 *
 * 1. **Hydrate** — once, after auth: read the URL, load the map it names,
 *    then apply the rest the moment the load resolves. Ordering matters:
 *    `loadMap` resets focus, depth and selection, so applying first would
 *    be silently undone; applying later would undo what the person did on
 *    the map meanwhile. What is known only later (the access level's view,
 *    which filter ids exist) never replaces something they picked.
 *    The Wiki needs the map id only, so it opens before the map is in
 *    (`openWikiAhead`); what the reader did there wins as well.
 * 2. **Mirror** — subscribe to the store and write changes back to the URL.
 *    Navigation (map / view / focus / node) pushes a history entry; lens
 *    adjustments (depth, filters) replace, so the back stack doesn't fill
 *    with slider noise.
 * 3. **Restore** — on `popstate`, apply the URL back onto the store.
 *
 * Because focus changes push history entries, browser Back now walks the
 * drill-down trail natively. That replaced an in-store `focusHistory` stack
 * driven by a mousedown handler on XButton1; two competing back-stacks
 * fought each other, and the mouse-button approach never worked on mobile.
 *
 * Also owns opening the map when the URL doesn't name one (single-map
 * auto-open), so that all "which map am I on" logic sits in one place
 * rather than racing an effect in App.tsx.
 */

/** Debounce for non-navigation writes (filters, depth, selection churn). */
const MIRROR_DEBOUNCE_MS = 300;

function buildContext(): UrlStateContext {
  const s = useMindmapStore.getState();
  return {
    nodeIds: new Set(Object.keys(s.nodes)),
    versionIds: new Set(s.versions.map((v) => v.id)),
    sprintIds: new Set(s.cycles.map((c) => c.id)),
    phaseIds: new Set((s.currentMap?.phases ?? []).map((p) => p.id)),
  };
}

/** The store's current view state, in URL terms. */
export function readStoreUrlState(): UrlState {
  const s = useMindmapStore.getState();
  return {
    map: s.currentMapId,
    view: s.activeView,
    focus: s.focusNodeId,
    node: s.selectedNodeId,
    depth: s.maxDepth,
    version: s.activeVersionFilter,
    sprint: s.activeCycleFilter,
    phase: s.activePhaseFilter,
    reqVersion: s.reqVersionFilter,
    reqVersionMode: s.reqVersionMode === 'exact' ? 'exact' : null,
    page: s.activeView === 'wiki' ? s.wikiPage : null,
    tour: s.activeView === 'wiki' ? s.wikiTour : null,
    proposal: s.activeView === 'wiki' ? s.wikiProposal : null,
    chapter: s.activeView === 'wiki' && s.wikiTour ? s.wikiChapter : null,
    dive: s.activeView === 'wiki' && s.wikiTour && s.wikiChapter ? s.wikiDive : null,
    at: s.activeView === 'wiki' && !s.wikiTour ? s.wikiAt : null,
  };
}

/**
 * Push a parsed URL state onto the store. Every key is written — absent
 * params resolve to their default — so going back from `?view=list` to a
 * bare URL actually returns you to the mindmap.
 */
function applyToStore(state: UrlState): void {
  const s = useMindmapStore.getState();
  // A bare URL lands on the role's default view; an explicit ?view= wins
  // even when the role hides that tab (shared links must keep working).
  s.setActiveView(resolveView(state.view, s.viewRole));
  s.setWikiPage(state.page);
  // After the page: a page change clears the section.
  s.setWikiAt(state.at ?? null);
  s.setWikiTour(state.tour);
  s.setWikiProposal(state.proposal ?? null);
  s.setWikiChapter(state.chapter ?? null);
  s.setWikiDive(state.dive ?? null);
  applyFilters(state);
  applyPlace(state);
}

function applyFilters(state: UrlState): void {
  const s = useMindmapStore.getState();
  s.setActiveVersionFilter(state.version);
  s.setActiveCycleFilter(state.sprint);
  s.setActivePhaseFilter(state.phase);
  s.setReqVersionFilter(state.reqVersion);
  s.setReqVersionMode(state.reqVersionMode === 'exact' ? 'exact' : 'cumulative');
}

/** Where on the map: what `loadMap` resets. */
function applyPlace(state: UrlState): void {
  const s = useMindmapStore.getState();
  s.setMaxDepth(resolveDepth(state.depth));
  s.setFocusNode(state.focus);
  s.selectNode(state.node);
}

/** Load the sprint/version lists a filter id has to be validated against. */
async function loadScopeLists(): Promise<void> {
  const s = useMindmapStore.getState();
  await Promise.all([s.loadCycles(), s.loadVersions()]);
}

export function useUrlState(): boolean {
  const user = useMindmapStore((s) => s.user);
  const maps = useMindmapStore((s) => s.maps);
  const currentMapId = useMindmapStore((s) => s.currentMapId);
  const loading = useMindmapStore((s) => s.loading);

  /** Blocks store → URL writes while we're driving the store ourselves. */
  const suspended = useRef(true);
  /** Last state we wrote, to classify the next change as nav vs lens. */
  const lastWritten = useRef<UrlState>(EMPTY_URL_STATE);
  /** The landing URL is replaced, not pushed — no duplicate history entry. */
  const firstWrite = useRef(true);
  const hydrateStarted = useRef(false);
  /** The landing URL is still being applied; Back/Forward meanwhile ends that. */
  const hydrating = useRef(false);
  /** Set once a map has been opened, so auto-open doesn't fight hydration. */
  const mapClaimed = useRef(false);
  /** True while the map named in the landing URL is still loading, so the
   *  app can hold a spinner instead of flashing the map list on reload. */
  const [restoring, setRestoring] = useState(
    () => parseUrlState(window.location.search).map !== null,
  );

  const writeUrl = useRef((): void => {
    const current = readStoreUrlState();
    const search = serializeUrlState(window.location.search, current);
    // Landing on an already-correct URL still counts as the first write:
    // clear the flag here too, or the next real navigation replaces the
    // landing entry instead of pushing and Back skips straight out of the app.
    const isFirst = firstWrite.current;
    firstWrite.current = false;
    if (search === window.location.search) {
      lastWritten.current = current;
      return;
    }
    const href = window.location.pathname + search + window.location.hash;
    const replace = isFirst || !isNavChange(current, lastWritten.current);
    if (replace) {
      window.history.replaceState({}, '', href);
    } else {
      window.history.pushState({}, '', href);
    }
    lastWritten.current = current;
  }).current;

  // ── 1. Hydrate: URL → store, once, after auth ────────────────
  useEffect(() => {
    if (!user || hydrateStarted.current) return;
    hydrateStarted.current = true;

    void (async () => {
      const target = parseUrlState(window.location.search);

      if (target.map) {
        mapClaimed.current = true;
        hydrating.current = true;
        const picks = viewPickCount();
        // The person left the map, or opened another one: the landing URL no longer applies.
        let left = false;
        const unwatch = useMindmapStore.subscribe((s, before) => {
          if (before.currentMapId === target.map && s.currentMapId !== target.map) left = true;
        });
        const stillHere = () => hydrating.current && !left && useMindmapStore.getState().currentMapId === target.map;
        try {
          const store = useMindmapStore.getState();
          let loading = true;
          const loaded = store.loadMap(target.map).finally(() => {
            loading = false;
          });
          // No ?view=: the access level picks it — view-only opens on the Wiki (Onboarding 1/6),
          // an idea-giver on My page (My page 1/7).
          const landing = async () => {
            const access = target.view ? null : await store.loadMapAccess(target.map!);
            return landingView(target.view, access?.permission ?? null, useMindmapStore.getState().viewRole, access?.ideaGiver === true);
          };
          let ahead = false;
          const openAhead = (view: ActiveView): void => {
            if (view !== 'wiki' || !loading || !hydrating.current) return;
            const { page, at, tour, proposal, chapter, dive } = target;
            ahead = store.openWikiAhead(target.map!, { wikiPage: page, wikiAt: at ?? null, wikiTour: tour, wikiProposal: proposal ?? null, wikiChapter: chapter ?? null, wikiDive: dive ?? null });
            if (!ahead) return;
            // The header is there from now on, and `loadMap` leaves the filters alone.
            applyFilters(target);
            setRestoring(false);
          };
          const landed = landing().then((view) => {
            openAhead(view);
            return view;
          });
          await loaded;
          // A dead map id leaves currentMapId unset and an error on the
          // store — surface that rather than applying view state onto
          // nothing.
          if (stillHere()) {
            // At once, before the person can do anything on the map. The
            // version and sprint ids are checked below, once their lists are in.
            const { version, sprint, reqVersion } = target;
            const state = { ...validateUrlState(target, buildContext()), version, sprint, reqVersion };
            if (ahead) {
              applyPlace({ ...state, node: useMindmapStore.getState().selectedNodeId ?? state.node });
            } else if (target.view) {
              applyToStore(state);
            } else {
              applyFilters(state);
              applyPlace(state);
              const view = await landed;
              if (stillHere() && viewPickCount() === picks) useMindmapStore.getState().setActiveView(view);
            }
          }
          if (stillHere()) {
            await loadScopeLists();
            // A filter on something the map doesn't have would hide every node.
            if (stillHere()) applyFilters(validateUrlState(readStoreUrlState(), buildContext()));
          }
        } finally {
          unwatch();
          setRestoring(false);
        }
        // Back/Forward took over: the URL is already the one it went to.
        if (!hydrating.current) {
          firstWrite.current = false;
          return;
        }
        hydrating.current = false;
      }

      suspended.current = false;
      writeUrl();
    })();
  }, [user, writeUrl]);

  // ── Auto-open the only map, when the URL didn't name one ─────
  useEffect(() => {
    if (mapClaimed.current || currentMapId || loading) return;
    if (maps.length !== 1) return;
    // The fleet page (?fleet=, #480) and the Approvals page have no map — don't open one over them.
    const params = new URLSearchParams(window.location.search);
    if (params.has('fleet') || params.has('approvals')) return;
    mapClaimed.current = true;
    void useMindmapStore.getState().openMap(maps[0].id);
  }, [maps, currentMapId, loading]);

  // ── 2. Mirror: store → URL ───────────────────────────────────
  useEffect(() => {
    let timer: number | undefined;

    const unsubscribe = useMindmapStore.subscribe(() => {
      if (suspended.current) return;
      const next = readStoreUrlState();
      // Navigation lands immediately so a link copied right after a click
      // is already correct; lens changes coalesce.
      if (isNavChange(next, lastWritten.current)) {
        window.clearTimeout(timer);
        writeUrl();
        return;
      }
      window.clearTimeout(timer);
      timer = window.setTimeout(writeUrl, MIRROR_DEBOUNCE_MS);
    });

    return () => {
      unsubscribe();
      window.clearTimeout(timer);
    };
  }, [writeUrl]);

  // ── 3. Restore: popstate → store ─────────────────────────────
  useEffect(() => {
    const onPopState = () => {
      const target = parseUrlState(window.location.search);
      suspended.current = true;
      const landing = hydrating.current;
      hydrating.current = false;

      void (async () => {
        try {
          const store = useMindmapStore.getState();
          // `!currentMap`: only its wiki is open, the map itself still loading.
          if (target.map && (target.map !== store.currentMapId || !store.currentMap)) {
            mapClaimed.current = true;
            await store.loadMap(target.map);
            if (useMindmapStore.getState().currentMapId !== target.map) return;
            await loadScopeLists();
          } else if (!target.map && (store.currentMapId || landing)) {
            store.closeMap();
          }
          applyToStore(validateUrlState(target, buildContext()));
        } finally {
          lastWritten.current = readStoreUrlState();
          suspended.current = false;
        }
      })();
    };

    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  return restoring;
}
