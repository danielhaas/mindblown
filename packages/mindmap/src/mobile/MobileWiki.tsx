import { useEffect, useRef, useState } from 'react';
import { DocsView } from '../DocsView.js';
import { useMindmapStore, type SearchRequest } from '../store.js';

/**
 * The Wiki tab, full screen on the phone, for what the map-wide search leads
 * to: a page, a new page, the Ask box. The phone's own views keep the map
 * outside the shared store; the wiki reads it from there, so it is loaded
 * for as long as this is open. The wiki shows before the map is in.
 */
export function MobileWiki({ mapId, request, onClose, onOpenNode }: { mapId: string; request: SearchRequest; onClose: () => void; onOpenNode: (nodeId: string) => void }) {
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
    if (store.openWikiAhead(mapId)) setLoaded(true);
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
  }, [mapId]);
  // Again for every search made from the wiki's start page, without loading the map anew.
  useEffect(() => {
    if (loaded) useMindmapStore.getState().requestFromSearch(request);
  }, [loaded, request]);
  // A ticket opened from a page: the phone shows it in its own sheet.
  useEffect(() => {
    if (ready && nodeId) onOpenNode(nodeId);
  }, [ready, nodeId, onOpenNode]);

  return (
    <div role="dialog" aria-label="Wiki" className="mb-wiki">
      <div className="mb-topbar">
        <button type="button" className="mb-topbar-btn" onClick={onClose}>
          ← Back
        </button>
        <div className="mb-topbar-title">Wiki</div>
        <span style={{ minWidth: 60 }} />
      </div>
      <div style={{ flex: 1, minHeight: 0 }}>{ready ? <DocsView /> : <div style={{ padding: 24, textAlign: 'center', color: '#64748b' }}>{error ?? 'Loading the wiki…'}</div>}</div>
    </div>
  );
}
