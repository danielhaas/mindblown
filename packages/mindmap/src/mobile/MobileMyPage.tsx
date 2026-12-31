import { useEffect } from 'react';
import { MyPage } from '../MyPage.js';
import { useMindmapStore } from '../store.js';

/**
 * My page on the phone: the same page as on the desktop — what waits for the
 * viewer (reviews with Confirm / Correct…), their ideas, the one box. It reads
 * the map from the shared store, as the phone's wiki does, so the map is
 * loaded there for as long as the tab is open.
 */
export function MobileMyPage({ mapId, onOpenMap }: { mapId: string; onOpenMap: () => void }) {
  const ready = useMindmapStore((s) => s.currentMapId === mapId);
  const error = useMindmapStore((s) => s.error);
  useEffect(() => {
    let mounted = true;
    const store = useMindmapStore.getState();
    void store.loadMapAccess(mapId);
    void store.loadMap(mapId).then(() => {
      // Closed while it loaded: don't leave the map (and its socket) open behind.
      if (!mounted) store.closeMap();
    });
    return () => {
      mounted = false;
      useMindmapStore.getState().closeMap();
    };
  }, [mapId]);
  return (
    <div className="mb-body" data-testid="mobile-my-page">
      {ready ? <MyPage onOpenMap={onOpenMap} /> : <div style={{ padding: 24, textAlign: 'center', color: '#64748b' }}>{error ?? 'Loading…'}</div>}
    </div>
  );
}
