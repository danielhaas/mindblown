import { useEffect, useRef, useState } from 'react';
import { DocsView } from '../DocsView.js';
import { useMindmapStore, type SearchRequest } from '../store.js';
import { isNavChange, parseUrlState, serializeUrlState } from '../urlState.js';
import { readStoreUrlState } from '../useUrlState.js';

/** What the URL names in the wiki, as the store holds it. */
function wikiFromUrl() {
  const { page, at, tour, proposal, chapter, dive } = parseUrlState(window.location.search);
  return { wikiPage: page, wikiAt: at ?? null, wikiTour: tour, wikiProposal: proposal ?? null, wikiChapter: chapter ?? null, wikiDive: dive ?? null };
}

/** The place in the wiki goes to the URL: another page is a history entry, a section is not. */
function writeWikiUrl(): void {
  const { view, page, at, tour, proposal, chapter, dive } = readStoreUrlState();
  const current = parseUrlState(window.location.search);
  const next = { ...current, view, page, at, tour, proposal, chapter, dive };
  const search = serializeUrlState(window.location.search, next);
  if (search === window.location.search) return;
  const href = window.location.pathname + search + window.location.hash;
  if (isNavChange(next, current)) window.history.pushState({}, '', href);
  else window.history.replaceState({}, '', href);
}

/**
 * The wiki on the phone. Without `onClose` it is the Wiki tab: it opens where
 * the URL says and keeps the URL at the open page, so reload, share and Back
 * work. With `onClose` it lies full screen over another tab, for what the
 * map-wide search leads to: a page, a new page, the Ask box.
 *
 * The phone's own views keep the map outside the shared store; the wiki reads
 * it from there, so it is loaded for as long as this is open. The wiki shows
 * before the map is in.
 */
export function MobileWiki({ mapId, request, onClose, onOpenNode }: { mapId: string; request: SearchRequest | null; onClose?: () => void; onOpenNode: (nodeId: string) => void }) {
  const isTab = !onClose;
  const ready = useMindmapStore((s) => s.currentMapId === mapId);
  const error = useMindmapStore((s) => s.error);
  const nodeId = useMindmapStore((s) => s.selectedNodeId);
  const mounted = useRef(false);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    let live = true;
    mounted.current = true;
    const store = useMindmapStore.getState();
    const loading = store.loadMap(mapId);
    if (store.openWikiAhead(mapId, isTab ? wikiFromUrl() : {})) setLoaded(true);
    void loading.then(() => {
      // Closed while it loaded: don't leave the map (and its socket) open behind.
      if (!mounted.current) return store.closeMap();
      if (live && useMindmapStore.getState().currentMapId === mapId) setLoaded(true);
    });
    return () => {
      live = false;
      mounted.current = false;
      setLoaded(false);
      useMindmapStore.getState().closeMap();
    };
  }, [mapId, isTab]);
  // Again for every search made from the wiki's start page, without loading the map anew.
  useEffect(() => {
    if (loaded && request) useMindmapStore.getState().requestFromSearch(request);
  }, [loaded, request]);
  // A ticket opened from a page: the phone shows it in its own sheet. The tab
  // stays open below it, so the store goes back to the wiki.
  useEffect(() => {
    if (!ready || !nodeId) return;
    onOpenNode(nodeId);
    useMindmapStore.getState().selectNode(null);
    useMindmapStore.getState().setActiveView('wiki');
  }, [ready, nodeId, onOpenNode]);
  // The tab: store → URL, and Back / Forward the other way.
  useEffect(() => {
    if (!isTab || !loaded) return;
    const unsubscribe = useMindmapStore.subscribe((s) => {
      // `activeView`: a ticket was just opened (above).
      if (s.currentMapId === mapId && s.activeView === 'wiki') writeWikiUrl();
    });
    const onPopState = () => {
      const { map, view } = parseUrlState(window.location.search);
      // In one go: the URL already says it, so nothing is written back.
      if (map === mapId && view === 'wiki') useMindmapStore.setState(wikiFromUrl());
    };
    window.addEventListener('popstate', onPopState);
    return () => {
      unsubscribe();
      window.removeEventListener('popstate', onPopState);
    };
  }, [isTab, loaded, mapId]);

  const wiki = ready ? <DocsView /> : <div style={{ padding: 24, textAlign: 'center', color: '#64748b' }}>{error ?? 'Loading the wiki…'}</div>;
  if (isTab) {
    return (
      <div className="mb-wiki-tab">
        <div>{wiki}</div>
      </div>
    );
  }
  return (
    <div role="dialog" aria-label="Wiki" className="mb-wiki">
      <div className="mb-topbar">
        <button type="button" className="mb-topbar-btn" onClick={onClose}>
          ← Back
        </button>
        <div className="mb-topbar-title">Wiki</div>
        <span style={{ minWidth: 60 }} />
      </div>
      <div style={{ flex: 1, minHeight: 0 }}>{wiki}</div>
    </div>
  );
}
