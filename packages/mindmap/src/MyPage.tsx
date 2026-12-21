/**
 * My page (1/7) — where an idea-giver lands on a map (roles.ts, the owner's
 * flag on the Share dialog), and anyone's one click away in the view switcher.
 *
 * The project in one line (the map description's first sentence), its
 * finish line (the active version from the same release forecast the
 * Overview reads) and the map one click away. "Your ideas" (2/7,
 * YourIdeas.tsx) comes first. One box (6/7, MyPageOneBox.tsx): an idea
 * lands in later credited to the viewer, a question gets an answer from the
 * docs and the map. Below: what waits for the viewer (5/7, WaitingForYou.tsx).
 * The owner/admins review the AI's "built differently" drafts under "Your
 * ideas" (4/7, OutcomeDrafts.tsx).
 */
import { useEffect, useState } from 'react';
import { useMindmapStore } from './store.js';
import * as api from './api.js';
import type { ReleaseForecastResponse } from './api.js';
import { finishLineRelease, finishLineText, firstSentence } from './landing.js';
import { Shell, Card, Muted } from './DigestView.js';
import { YourIdeas } from './YourIdeas.js';
import { MyPageOneBox } from './MyPageOneBox.js';
import { WaitingForYou } from './WaitingForYou.js';
import { OutcomeDrafts } from './OutcomeDrafts.js';

export function MyPage() {
  const currentMapId = useMindmapStore((s) => s.currentMapId);
  const currentMap = useMindmapStore((s) => s.currentMap);
  const setActiveView = useMindmapStore((s) => s.setActiveView);
  const mapAccess = useMindmapStore((s) => s.mapAccess);
  // My page 4/7: the owner/admins review the AI's outcome drafts here.
  const viewerIsAdmin = mapAccess?.mapId === currentMapId && mapAccess?.permission === 'admin';

  const [forecast, setForecast] = useState<ReleaseForecastResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!currentMapId) return;
    let cancelled = false;
    setForecast(null);
    setError(null);
    api
      .fetchReleaseForecast(currentMapId)
      .then((f) => !cancelled && setForecast(f))
      .catch((e) => !cancelled && setError(e instanceof Error ? e.message : 'Failed to load'));
    return () => {
      cancelled = true;
    };
  }, [currentMapId]);

  const oneLine = firstSentence(currentMap?.description);
  const release = forecast ? finishLineRelease(forecast.releases) : null;

  return (
    <Shell>
      <header style={{ marginBottom: 20 }}>
        <h1 style={{ margin: 0, fontSize: 24, fontWeight: 700, color: '#0f172a' }}>{currentMap?.name ?? 'This map'}</h1>
        {oneLine && <p style={{ margin: '6px 0 0', fontSize: 15, color: '#334155' }}>{oneLine}</p>}
      </header>

      <div style={{ display: 'grid', gap: 16 }}>
        {currentMapId && <YourIdeas mapId={currentMapId} />}
        {currentMapId && viewerIsAdmin && <OutcomeDrafts mapId={currentMapId} />}

        <Card title="Finish line">
          {error ? (
            <div style={{ fontSize: 13, color: '#b91c1c' }}>{error}</div>
          ) : !forecast ? (
            <Muted>Loading…</Muted>
          ) : release ? (
            <div data-testid="my-page-finish-line" style={{ fontSize: 16, fontWeight: 600, color: '#0f172a' }}>
              {finishLineText(release)}
            </div>
          ) : (
            <Muted>No release planned yet.</Muted>
          )}
        </Card>

        {currentMapId && (
          <Card title="An idea, or a question">
            {/* Keyed by map: another map starts empty (a question asked here is never re-sent there). */}
            <MyPageOneBox key={currentMapId} mapId={currentMapId} />
          </Card>
        )}

        {currentMapId && <WaitingForYou mapId={currentMapId} />}

        <div>
          <button
            onClick={() => setActiveView('mindmap')}
            style={{
              background: '#2563eb',
              color: '#fff',
              border: 'none',
              borderRadius: 8,
              padding: '10px 18px',
              fontSize: 14,
              fontWeight: 600,
              cursor: 'pointer',
              fontFamily: 'inherit',
            }}
          >
            Open the map →
          </button>
        </div>
      </div>
    </Shell>
  );
}
