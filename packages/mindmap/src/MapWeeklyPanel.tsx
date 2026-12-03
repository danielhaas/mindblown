/**
 * The weekly "what changed" message of one map (Onboarding 5/6) — map
 * Settings. Admins switch it off for the map and pick its weekday, and
 * preview the message any member would get for the past week (a view-only
 * one too: what they see is what readers may see). Everyone else sees the
 * day and previews their own; their opt-out is in their own Settings.
 */
import { useEffect, useState } from 'react';
import { WEEKDAY_NAMES } from '@mindblown/core';
import { getMapWeekly, previewMapWeekly, setMapWeekly, type MapWeekly, type WeeklyPreview } from './api.js';
import { useMindmapStore } from './store.js';

const button = { fontSize: 12, padding: '4px 10px', borderRadius: 6, border: '1px solid #cbd5e1', background: '#fff', cursor: 'pointer' } as const;
const hint = { fontSize: 12, color: '#64748b' } as const;
const message = (err: unknown) => (err instanceof Error ? err.message : 'Failed');

export function MapWeeklyPanel() {
  const mapId = useMindmapStore((s) => s.currentMapId);
  const [view, setView] = useState<MapWeekly | null>(null);
  const [who, setWho] = useState('');
  const [preview, setPreview] = useState<WeeklyPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!mapId) return;
    let live = true;
    setView(null);
    setPreview(null);
    getMapWeekly(mapId)
      .then((v) => live && setView(v))
      .catch((err) => live && setError(message(err)));
    return () => {
      live = false;
    };
  }, [mapId]);

  if (!mapId || !view) return error ? <div style={{ ...hint, color: '#dc2626' }}>{error}</div> : null;

  const save = async (patch: { enabled?: boolean; weekday?: number }) => {
    setBusy(true);
    setError(null);
    try {
      const next = await setMapWeekly(mapId, patch);
      setView((v) => (v ? { ...v, ...next } : next));
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  const showPreview = async () => {
    setBusy(true);
    setError(null);
    try {
      setPreview(await previewMapWeekly(mapId, who || undefined));
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ marginTop: 24, paddingTop: 24, borderTop: '1px solid #f1f5f9' }} data-testid="map-weekly-panel">
      <h3 style={{ margin: '0 0 6px', fontSize: 14, fontWeight: 600, color: '#1e293b' }}>Weekly “what changed”</h3>
      <div style={{ ...hint, marginBottom: 10 }}>
        Every member — view-only too — gets one message a week: what shipped, wiki pages that changed, their proposals, asks waiting on them,
        new decisions. Only what they may see, linked into the wiki. Nothing in a quiet week; each person can switch it off for this map.
      </div>
      {error && <div style={{ fontSize: 12, color: '#dc2626', marginBottom: 8 }}>{error}</div>}

      {view.canManage ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', fontSize: 13 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <input type="checkbox" data-testid="weekly-map-enabled" checked={view.enabled} disabled={busy} onChange={(e) => save({ enabled: e.target.checked })} />
            Send it on this map
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            on
            <select
              data-testid="weekly-map-weekday"
              value={view.weekday}
              disabled={busy || !view.enabled}
              onChange={(e) => save({ weekday: Number(e.target.value) })}
              style={{ fontSize: 13 }}
            >
              {WEEKDAY_NAMES.map((d, i) => (
                <option key={d} value={i}>
                  {d}s
                </option>
              ))}
            </select>
          </label>
        </div>
      ) : (
        <div style={{ fontSize: 13 }}>{view.enabled ? `Sent on ${WEEKDAY_NAMES[view.weekday]}s.` : 'Switched off for this map by its owner.'}</div>
      )}

      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
        {view.members && view.members.length > 0 && (
          <select data-testid="weekly-preview-who" value={who} onChange={(e) => setWho(e.target.value)} style={{ fontSize: 13 }}>
            <option value="">Me</option>
            {view.members.map((m) => (
              <option key={m.userId} value={m.userId}>
                {m.name} ({m.permission === 'view' ? 'view only' : m.permission}){m.optedOut ? ' — switched off' : ''}
              </option>
            ))}
          </select>
        )}
        <button type="button" style={button} disabled={busy} onClick={showPreview} data-testid="weekly-preview">
          Preview this week’s message
        </button>
      </div>

      {preview && (
        <div style={{ marginTop: 10 }} data-testid="weekly-preview-result">
          <div style={hint}>
            {!preview.mapEnabled
              ? 'Switched off for this map — nothing would be sent.'
              : preview.optedOut
                ? 'This person switched it off — nothing would be sent.'
                : !preview.wouldSend
                  ? 'A quiet week — nothing would be sent.'
                  : `Would go ${preview.channel === 'slack' ? 'as a Slack DM' : preview.channel === 'mail' ? 'by mail' : 'nowhere (no mail or Slack set up on the server)'}.`}
          </div>
          {preview.wouldSend || !preview.mapEnabled || preview.optedOut ? (
            <pre style={{ fontSize: 12, whiteSpace: 'pre-wrap', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 6, padding: 10, marginTop: 6, maxHeight: 360, overflow: 'auto' }}>
              {preview.text}
            </pre>
          ) : null}
        </div>
      )}
    </div>
  );
}
