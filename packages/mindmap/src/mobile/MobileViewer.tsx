import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Node, Version } from '@mindblown/core';
import * as api from '../api.js';
import type { MapDetail, MapSummary, NodeWithComputed } from '../api.js';
import { MobileListView } from './MobileListView.js';
import { MobileKanbanView } from './MobileKanbanView.js';
import { MobileGanttView } from './MobileGanttView.js';
import { MobileMindmapView } from './MobileMindmapView.js';
import { MobileRequirementsView } from './MobileRequirementsView.js';
import { MobileFleetView } from './MobileFleetView.js';
import { MobileMyPage } from './MobileMyPage.js';
import { MobileNodeDetailSheet } from './MobileNodeDetailSheet.js';
import { MobileAddNodeSheet } from './MobileAddNodeSheet.js';
import { MobileTicketIntakeSheet } from './MobileTicketIntakeSheet.js';
import { loadAiCapabilities } from '../aiCapabilities.js';
import { landingView, parseUrlState, serializeUrlState } from '../urlState.js';
import { MapSearch } from '../MapSearch.js';
import { openAttachment } from '../mediaDownload.js';
import { useMindmapStore, type SearchRequest } from '../store.js';

// Only once it is opened: the wiki brings the Markdown renderer along.
const MobileWiki = lazy(() => import('./MobileWiki.js').then((m) => ({ default: m.MobileWiki })));

type ViewKey = 'me' | 'list' | 'kanban' | 'gantt' | 'mindmap' | 'requirements' | 'fleet' | 'wiki';

const VIEW_KEY = 'mb_mobile_view';

const VIEW_LABELS: Record<ViewKey, string> = {
  // First, as on the desktop: what waits for you, and the link idea-givers get by mail.
  me: 'My page',
  list: 'List',
  // Early, so it is in sight without scrolling the strip.
  wiki: 'Wiki',
  kanban: 'Kanban',
  gantt: 'Gantt',
  mindmap: 'Mindmap',
  requirements: 'Reqs',
  fleet: 'Fleet',
};

/**
 * The URL wins over the sticky localStorage preference, so a shared link
 * opens the tab it names. `view` uses the desktop param vocabulary, of
 * which the mobile tabs are a subset — a desktop-only view (hill, workload)
 * falls through to the remembered tab rather than rendering nothing.
 * Null: the URL names no view, so the access level has a say first.
 */
function readUrlView(): ViewKey | null {
  const fromUrl = parseUrlState(window.location.search).view;
  if (!fromUrl) return null;
  return fromUrl in VIEW_LABELS ? (fromUrl as ViewKey) : readRememberedView();
}

function readRememberedView(): ViewKey {
  try {
    const v = localStorage.getItem(VIEW_KEY);
    if (v && v in VIEW_LABELS) return v as ViewKey;
  } catch {}
  return 'list';
}

/** Mirror the active tab into `?view=`, replacing so tabs don't stack up. */
function writeViewParam(view: ViewKey): void {
  const search = serializeUrlState(window.location.search, {
    ...parseUrlState(window.location.search),
    view,
  });
  if (search === window.location.search) return;
  window.history.replaceState(
    {},
    '',
    window.location.pathname + search + window.location.hash,
  );
}

interface Props {
  map: MapSummary;
}

// Heavy fields stripped from the mobile map payload — on large synced
// maps descriptions alone are >half the JSON. The detail sheet fetches
// the full node on demand.
const OMIT_FIELDS: Array<'description' | 'externalLinks'> = ['description', 'externalLinks'];

export function MobileViewer({ map }: Props) {
  const [detail, setDetail] = useState<MapDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<ViewKey | null>(readUrlView);
  // `?node=` (a home-screen widget row, #589) opens that card's sheet once;
  // the param is dropped so a reload doesn't reopen it.
  const [selectedId, setSelectedId] = useState<string | null>(() => parseUrlState(window.location.search).node);
  useEffect(() => {
    const state = parseUrlState(window.location.search);
    if (!state.node) return;
    const search = serializeUrlState(window.location.search, { ...state, node: null });
    window.history.replaceState({}, '', window.location.pathname + search + window.location.hash);
  }, []);
  const [adding, setAdding] = useState(false);
  // Ticket intake (#387): a mode of the add sheet, shown only when the
  // map's AI policy leaves a chat-capable backend (same gate as desktop).
  const [intaking, setIntaking] = useState(false);
  const [aiChat, setAiChat] = useState(false);
  useEffect(() => {
    let alive = true;
    loadAiCapabilities(map.id).then((c) => {
      if (alive) setAiChat(c.chat);
    });
    return () => {
      alive = false;
    };
  }, [map.id]);
  // The map-wide search, and what it opened in the wiki: over the tab on
  // screen, or in the Wiki tab when that is the one.
  const searching = useMindmapStore((s) => s.mapSearchOpen);
  const setSearching = useMindmapStore((s) => s.setMapSearchOpen);
  const [wiki, setWiki] = useState<SearchRequest | null>(null);
  const openFromWiki = useCallback((nodeId: string) => {
    setWiki(null);
    setSelectedId(nodeId);
  }, []);
  const [canEdit, setCanEdit] = useState(false);
  useEffect(() => {
    let alive = true;
    setCanEdit(false);
    api.fetchMyMapAccess(map.id).then(
      (a) => {
        if (!alive) return;
        setCanEdit(a.permission === 'edit' || a.permission === 'admin');
        // Who lands on the wiki or My page on the desktop does so here; everyone else on the remembered tab.
        const landing = landingView(null, a.permission, useMindmapStore.getState().viewRole, a.ideaGiver === true);
        setView((v) => v ?? (landing === 'wiki' || landing === 'me' ? landing : readRememberedView()));
      },
      () => {
        if (alive) setView((v) => v ?? readRememberedView());
      },
    );
    return () => {
      alive = false;
    };
  }, [map.id]);
  // Names for the Requirements release chips. Small payload, and versions
  // don't change under an editing session — fetched once per map, not with
  // the debounced node reload.
  const [versions, setVersions] = useState<Version[]>([]);
  // Sign-off verdicts, for the Requirements tab's derived stage. Same
  // deal as versions: one small fetch per map, not per node reload.
  const [acceptances, setAcceptances] = useState<api.AcceptanceRow[]>([]);

  useEffect(() => {
    let cancelled = false;
    setDetail(null);
    setError(null);
    setVersions([]);
    setAcceptances([]);
    api
      .fetchVersions(map.id)
      .then((v) => {
        if (!cancelled) setVersions(v);
      })
      .catch(() => {
        // Release chips just stay empty — not worth failing the map load over.
      });
    api
      .fetchAcceptances(map.id)
      .then((r) => {
        if (!cancelled) setAcceptances(r.acceptances);
      })
      .catch(() => {
        // Without verdicts the register degrades to "Built" at 100 % —
        // under-claiming, which is the safe direction to fail in.
      });
    api
      .fetchMap(map.id, { omit: OMIT_FIELDS })
      .then((d) => {
        if (!cancelled) setDetail(d);
      })
      .catch((e: Error) => {
        if (!cancelled) setError(e.message ?? 'Failed to load map');
      });
    return () => {
      cancelled = true;
    };
  }, [map.id]);

  // Re-fetch without dropping the current detail, so edits made from the
  // node sheet update rollups in place instead of flashing "Loading map…".
  const silentReload = useCallback(() => {
    api
      .fetchMap(map.id, { omit: OMIT_FIELDS })
      .then(setDetail)
      .catch(() => {
        // Keep showing the stale tree; the next manual refresh surfaces errors.
      });
  }, [map.id]);

  // Edits patch the returned node into local state immediately; the full
  // re-fetch that refreshes ancestor rollups is debounced so a burst of
  // edits (slider drags, rapid-add) costs one download, not one each.
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleReload = useCallback(() => {
    if (reloadTimer.current) clearTimeout(reloadTimer.current);
    reloadTimer.current = setTimeout(silentReload, 1500);
  }, [silentReload]);
  useEffect(
    () => () => {
      if (reloadTimer.current) clearTimeout(reloadTimer.current);
    },
    [],
  );

  const patchNode = useCallback(
    (updated: Node) => {
      setDetail((d) =>
        d
          ? { ...d, nodes: d.nodes.map((n) => (n.id === updated.id ? { ...n, ...updated } : n)) }
          : d,
      );
      scheduleReload();
    },
    [scheduleReload],
  );

  const insertNode = useCallback(
    (created: Node) => {
      setDetail((d) => {
        if (!d) return d;
        const asComputed: NodeWithComputed = {
          ...created,
          computedEffort: created.effortEstimate ?? 0,
          computedProgress: created.percentComplete ?? 0,
          healthSignal: 'on_track',
        };
        return {
          ...d,
          nodes: d.nodes
            .map((n) =>
              n.id === created.parentId && !n.childrenIds.includes(created.id)
                ? { ...n, childrenIds: [...n.childrenIds, created.id] }
                : n,
            )
            .concat(asComputed),
        };
      });
      scheduleReload();
    },
    [scheduleReload],
  );

  const setViewPersist = (v: ViewKey) => {
    setWiki(null);
    // Tapped while it is open: back to its start page.
    if (v === 'wiki' && view === 'wiki') {
      useMindmapStore.setState({ wikiPage: null, wikiAt: null, wikiTour: null, wikiProposal: null, wikiChapter: null, wikiDive: null });
    }
    setView(v);
    writeViewParam(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {}
  };

  // Reflect the initial tab (URL, landing or remembered) into the URL, so the
  // link in the address bar is copy-ready without touching a tab first.
  useEffect(() => {
    if (view) writeViewParam(view);
  }, [view]);

  // Browser Back / Forward: wiki pages are history entries, so it can lead to
  // the Wiki tab from another one. Which page is up to MobileWiki.
  useEffect(() => {
    const onPopState = () => {
      if (parseUrlState(window.location.search).map !== map.id) return;
      setWiki(null);
      setView((v) => readUrlView() ?? v);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [map.id]);

  const nodes: NodeWithComputed[] = detail?.nodes ?? [];
  const nodesById = useMemo(() => Object.fromEntries((detail?.nodes ?? []).map((n) => [n.id, n])), [detail]);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const selectedNode = selectedId ? byId.get(selectedId) ?? null : null;

  return (
    <>
      <div className="mb-view-tabs" role="tablist">
        {(Object.keys(VIEW_LABELS) as ViewKey[]).map((k) => (
          <button
            key={k}
            role="tab"
            aria-selected={view === k}
            onClick={() => setViewPersist(k)}
            className="mb-view-tab"
          >
            {VIEW_LABELS[k]}
          </button>
        ))}
        <button
          className="mb-view-refresh"
          onClick={silentReload}
          aria-label="Refresh"
          title="Refresh"
        >
          ↻
        </button>
        <button className="mb-view-refresh mb-view-search" onClick={() => setSearching(true)} disabled={!detail} aria-label="Search this map" title="Search this map">
          <svg width="18" height="18" viewBox="0 0 16 16" fill="none" aria-hidden>
            <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.5" />
            <path d="M10.5 10.5l3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </button>
      </div>

      {/* The wiki needs none of the tickets: it doesn't wait for them. */}
      {view === 'wiki' && (
        <Suspense fallback={null}>
          <MobileWiki mapId={map.id} request={wiki} onOpenNode={openFromWiki} />
        </Suspense>
      )}
      {/* My page reads the map from the shared store, like the wiki. */}
      {view === 'me' && <MobileMyPage mapId={map.id} onOpenMap={() => setViewPersist('list')} />}
      {view !== 'wiki' && view !== 'me' && error && (
        <div className="mb-body">
          <div className="mb-error">{error}</div>
        </div>
      )}
      {view !== 'wiki' && view !== 'me' && !error && (!detail || !view) && (
        <div className="mb-body">
          <div style={{ color: '#64748b', textAlign: 'center', padding: 24 }}>
            Loading map…
          </div>
        </div>
      )}
      {detail && view && view !== 'wiki' && view !== 'me' && (
        <>
          {view === 'list' && (
            <MobileListView
              nodes={nodes}
              map={detail.map}
              onSelect={setSelectedId}
            />
          )}
          {view === 'kanban' && (
            <MobileKanbanView
              nodes={nodes}
              map={detail.map}
              onSelect={setSelectedId}
            />
          )}
          {view === 'gantt' && (
            <MobileGanttView
              nodes={nodes}
              map={detail.map}
              onSelect={setSelectedId}
            />
          )}
          {view === 'mindmap' && (
            <MobileMindmapView
              nodes={nodes}
              map={detail.map}
              onSelect={setSelectedId}
            />
          )}
          {view === 'requirements' && (
            <MobileRequirementsView
              nodes={nodes}
              map={detail.map}
              versions={versions}
              acceptances={acceptances}
              onSelect={setSelectedId}
            />
          )}
          {view === 'fleet' && (
            <MobileFleetView
              mapId={map.id}
              map={detail.map}
              versions={versions}
              onChanged={silentReload}
            />
          )}

          {/* "Add node" isn't the Fleet tab's job, and it floats over the
              Apply row there. */}
          {view !== 'fleet' && (
            <button
              className="mb-fab"
              aria-label="Add node"
              onClick={() => setAdding(true)}
            >
              +
            </button>
          )}
        </>
      )}

      {selectedNode && detail && (
        <MobileNodeDetailSheet
          node={selectedNode}
          map={detail.map}
          byId={byId}
          onClose={() => setSelectedId(null)}
          onChanged={patchNode}
          onOpenNode={setSelectedId}
          onOpenFleet={() => {
            setSelectedId(null);
            setViewPersist('fleet');
          }}
        />
      )}

      {/* The phone has no Files tab and no search box in its list: "Show all" lists the rest right here. */}
      <MapSearch
        mobile
        open={searching && !!detail}
        onClose={() => setSearching(false)}
        mapId={map.id}
        nodes={nodesById}
        rootNodeId={detail?.map.rootNodeId ?? null}
        onOpenPage={(path, hash) => setWiki({ view: 'wiki', action: 'page', path, hash })}
        onOpenFile={(row) => openAttachment(row.attachment.url)}
        onOpenTicket={openFromWiki}
        onCreatePage={canEdit ? (title) => setWiki({ view: 'wiki', action: 'new-page', title }) : undefined}
        onOpenWaitingPage={(id) => setWiki({ view: 'wiki', action: 'waiting-page', id })}
        onAsk={aiChat ? (text) => setWiki({ view: 'wiki', action: 'ask', text }) : undefined}
      />
      {wiki && view !== 'wiki' && (
        <Suspense fallback={null}>
          <MobileWiki mapId={map.id} request={wiki} onClose={() => setWiki(null)} onOpenNode={openFromWiki} />
        </Suspense>
      )}

      {adding && detail && (
        <MobileAddNodeSheet
          nodes={nodes}
          map={detail.map}
          onClose={() => setAdding(false)}
          onCreated={insertNode}
          onIntake={
            aiChat
              ? () => {
                  setAdding(false);
                  setIntaking(true);
                }
              : undefined
          }
        />
      )}

      {intaking && detail && (
        <MobileTicketIntakeSheet
          map={detail.map}
          nodes={nodes}
          versions={versions}
          onClose={() => setIntaking(false)}
          onCreated={insertNode}
        />
      )}
    </>
  );
}
