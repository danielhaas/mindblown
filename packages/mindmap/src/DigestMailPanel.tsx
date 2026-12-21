/**
 * The daily mail with open questions (#597) — the signed-in person's
 * on/off switch. Rendered inside WorkspaceSettings (workspace-wide view);
 * the mail's footer links here (?settings=account).
 *
 * Below it, the weekly "what changed" message (Onboarding 5/6): one switch
 * per map the person is on — the weekly message's footer links here
 * (?settings=daily-mail).
 */

import { useEffect, useState } from 'react';
import { getDigestMail, getMyWeekly, setDigestMail, setMyWeekly, type MyWeeklyMap } from './api.js';
import { useMindmapStore } from './store.js';
import { IdeaMailSwitch, weeklyWhere } from './WeeklyMail.js';

export function DigestMailPanel() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    getDigestMail()
      .then((r) => live && setEnabled(r.enabled))
      .catch((err) => live && setError(err instanceof Error ? err.message : 'Failed to load'));
    return () => {
      live = false;
    };
  }, []);

  const onToggle = async (next: boolean) => {
    setSaving(true);
    setError(null);
    try {
      setEnabled((await setDigestMail(next)).enabled);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ marginTop: 24, paddingTop: 24, borderTop: '1px solid #f1f5f9' }} data-testid="digest-mail-panel">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#1e293b" strokeWidth="2">
          <rect x="2" y="4" width="20" height="16" rx="2" />
          <path d="M22 6l-10 7L2 6" />
        </svg>
        <h3 style={{ margin: 0, fontSize: 14, fontWeight: 600, color: '#1e293b' }}>Daily mail</h3>
      </div>

      {error && (
        <div style={{ fontSize: 12, color: '#dc2626', background: '#fef2f2', padding: '8px 12px', borderRadius: 6, marginBottom: 12 }}>
          {error}
        </div>
      )}

      <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 13, color: '#1e293b', cursor: 'pointer' }}>
        <input
          type="checkbox"
          checked={enabled ?? false}
          disabled={enabled === null || saving}
          onChange={(e) => onToggle(e.target.checked)}
          style={{ marginTop: 2 }}
        />
        <span>
          Mail me once a day when questions wait for me
          <span style={{ display: 'block', fontSize: 12, color: '#64748b', marginTop: 2 }}>
            Open questions and tickets waiting for approval on your maps, every morning. No mail on a day nothing is open.
          </span>
        </span>
      </label>
      <WeeklySwitches />
    </div>
  );
}

/** The weekly message, per map: the person's own opt-out. */
export function WeeklySwitches() {
  const email = useMindmapStore((s) => s.user?.email);
  const [maps, setMaps] = useState<MyWeeklyMap[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    getMyWeekly()
      .then((r) => live && setMaps(r.maps))
      .catch((err) => live && setError(err instanceof Error ? err.message : 'Failed to load'));
    return () => {
      live = false;
    };
  }, []);

  const onToggle = async (mapId: string, next: boolean) => {
    setBusy(mapId);
    setError(null);
    try {
      const r = await setMyWeekly(mapId, next);
      setMaps((ms) => ms?.map((m) => (m.mapId === mapId ? { ...m, enabled: r.enabled } : m)) ?? ms);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save');
    } finally {
      setBusy(null);
    }
  };

  if (!maps || maps.length === 0) return error ? <div style={{ fontSize: 12, color: '#dc2626', marginTop: 12 }}>{error}</div> : null;
  return (
    <div style={{ marginTop: 16 }} data-testid="weekly-switches">
      <div style={{ fontSize: 13, fontWeight: 600, color: '#1e293b' }}>Weekly “what changed”</div>
      <div style={{ fontSize: 12, color: '#64748b', margin: '2px 0 8px' }}>
        Once a week per map: what shipped, wiki pages that changed, your proposals, what waits on you, new decisions. By mail, or as a Slack DM when
        your Slack is linked. Nothing in a quiet week.
      </div>
      {error && <div style={{ fontSize: 12, color: '#dc2626', marginBottom: 8 }}>{error}</div>}
      {maps.map((m) => (
        <label key={m.mapId} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: '#1e293b', padding: '3px 0', cursor: 'pointer' }}>
          <input
            type="checkbox"
            data-testid={`weekly-${m.mapId}`}
            checked={m.enabled && m.mapEnabled}
            disabled={!m.mapEnabled || busy === m.mapId}
            onChange={(e) => onToggle(m.mapId, e.target.checked)}
          />
          <span>
            {m.mapName}
            <span style={{ fontSize: 12, color: '#64748b' }}>
              {` — ${weeklyWhere(m, email)}`}
            </span>
          </span>
        </label>
      ))}
      {maps.some((m) => m.ideaGiver) && (
        <div style={{ marginTop: 16 }} data-testid="idea-mail-switches">
          <div style={{ fontSize: 13, fontWeight: 600, color: '#1e293b' }}>Your ideas and decisions</div>
          {maps
            .filter((m) => m.ideaGiver)
            .map((m) => (
              <div key={m.mapId} style={{ fontSize: 12, color: '#475569' }}>
                <div style={{ fontSize: 13, color: '#1e293b', marginTop: 6 }}>{m.mapName}</div>
                <IdeaMailSwitch mapId={m.mapId} on={m.ideaMail ?? true} email={email} />
              </div>
            ))}
        </div>
      )}
    </div>
  );
}
