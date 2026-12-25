import { useCallback, useEffect, useRef, useState } from 'react';
import { useMindmapStore } from '../store.js';
import { AuthScreen } from '../AuthScreen.js';
import { MobileMapList } from './MobileMapList.js';
import { MobileViewer } from './MobileViewer.js';
import { FleetPage } from '../FleetView.js';
import { ApprovalsBadge, ApprovalsPage, isApprovalsPage } from '../ApprovalsView.js';
import { QuestionsBadge, QuestionsPage } from '../QuestionDeck.js';
import { questionsPageScope } from '../questions.js';
import * as api from '../api.js';
import type { MapSummary } from '../api.js';
import { EMPTY_URL_STATE, parseUrlState, serializeUrlState } from '../urlState.js';
import { useHomeWidgetSync } from '../homeWidget.js';
import { useDocumentTitle } from '../useDocumentTitle.js';
import './mobile.css';

/**
 * Mirror the picked map into `?map=`, matching the desktop param vocabulary
 * so a link works on either surface. Mobile keeps its own map selection
 * (a `MapSummary`, not the shared store's `currentMapId`), hence the local
 * wiring instead of `useUrlState`. Another map (or the map list) starts
 * clean: the tab and the wiki page in the URL belong to the map that was open.
 */
function writeMapParam(mapId: string | null, replace: boolean): void {
  const current = parseUrlState(window.location.search);
  const search = serializeUrlState(window.location.search, current.map === mapId ? current : { ...EMPTY_URL_STATE, map: mapId });
  if (search === window.location.search) return;
  const href = window.location.pathname + search + window.location.hash;
  if (replace) {
    window.history.replaceState({}, '', href);
  } else {
    window.history.pushState({}, '', href);
  }
}

export function MobileApp() {
  const user = useMindmapStore((s) => s.user);
  const checkAuth = useMindmapStore((s) => s.checkAuth);
  useHomeWidgetSync(user?.id ?? null);

  const [selectedMap, setSelectedMap] = useState<MapSummary | null>(null);
  const hydrateStarted = useRef(false);
  const openMapId = selectedMap?.id ?? null;
  useDocumentTitle(selectedMap?.name);

  useEffect(() => {
    document.body.classList.add('mobile');
    return () => {
      document.body.classList.remove('mobile');
    };
  }, []);

  useEffect(() => {
    void checkAuth();
  }, [checkAuth]);

  /** Resolve a map id from the URL against the map list. */
  const resolveMap = useCallback(async (mapId: string): Promise<MapSummary | null> => {
    try {
      const maps = await api.fetchMaps();
      return maps.find((m) => m.id === mapId) ?? null;
    } catch {
      // Fall back to the map list screen rather than an error wall — the
      // link is still recoverable by tapping through.
      return null;
    }
  }, []);

  // URL → state, once, after auth.
  useEffect(() => {
    if (!user || hydrateStarted.current) return;
    hydrateStarted.current = true;
    void (async () => {
      const { map } = parseUrlState(window.location.search);
      if (map) {
        const found = await resolveMap(map);
        if (found) setSelectedMap(found);
      }
      writeMapParam(map ?? null, true);
    })();
  }, [user, resolveMap]);

  // Opening/closing a map pushes, so Back returns to the list. The URL first:
  // the viewer reads its tab from it as it mounts.
  const pickMap = useCallback((map: MapSummary | null) => {
    writeMapParam(map?.id ?? null, false);
    setSelectedMap(map);
  }, []);

  // Browser Back / Forward. Within the open map it is the viewer's (tab, wiki page).
  useEffect(() => {
    const onPopState = () => {
      const { map } = parseUrlState(window.location.search);
      if (!map) setSelectedMap(null);
      else if (map !== openMapId) void resolveMap(map).then(setSelectedMap);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [resolveMap, openMapId]);

  if (!user) {
    return (
      <div className="mb-mobile">
        <AuthScreen />
      </div>
    );
  }

  // Open questions one at a time (?questions) — a map's, a fleet's or all.
  const questionScope = !selectedMap ? questionsPageScope(window.location.search) : undefined;
  if (questionScope !== undefined) {
    return <QuestionsPage scope={questionScope} mobile />;
  }

  // The fleet page (?fleet=, #480) — the same view as on desktop; its
  // sections are plain cards that read fine on a narrow screen.
  const fleetPageId = !selectedMap ? new URLSearchParams(window.location.search).get('fleet') : null;
  if (fleetPageId) {
    return <FleetPage fleetId={fleetPageId} />;
  }
  if (!selectedMap && isApprovalsPage(window.location.search)) {
    return <ApprovalsPage mobile />;
  }

  if (!selectedMap) {
    return (
      <div className="mb-mobile">
        <div className="mb-topbar">
          <span style={{ minWidth: 60, whiteSpace: 'nowrap' }}>
            <ApprovalsBadge mobile />{' '}
            <QuestionsBadge scope={null} mobile />
          </span>
          <div className="mb-topbar-title">MindBlown</div>
          <button
            className="mb-topbar-btn"
            onClick={() => useMindmapStore.getState().logout()}
          >
            Sign out
          </button>
        </div>
        <MobileMapList onPick={pickMap} />
      </div>
    );
  }

  return (
    <div className="mb-mobile">
      <div className="mb-topbar">
        <button
          className="mb-topbar-btn"
          onClick={() => pickMap(null)}
        >
          ← Maps
        </button>
        <div className="mb-topbar-title">{selectedMap.name}</div>
        <span style={{ minWidth: 60, textAlign: 'right', whiteSpace: 'nowrap' }}>
          <ApprovalsBadge mobile />{' '}
          <QuestionsBadge scope={{ mapId: selectedMap.id }} mobile />
        </span>
      </div>
      <MobileViewer key={selectedMap.id} map={selectedMap} />
    </div>
  );
}
