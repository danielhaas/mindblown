/**
 * The weekly "what changed" message (Onboarding 5/6), the member's half:
 * their own switch for one map, saying the day and where it goes
 * ("Fridays, by mail to you@…"), and the preview as the rendered mail.
 * Lives in "Your notifications" (user menu) and on the People page next to
 * "you" — not in the map's admin Settings, where nobody looked for it.
 *
 * An idea-giver (My page 1/7) also gets a short mail at most once a day
 * when a decision waits for them or one of their ideas is finished
 * (My page 7/7) — its switch and preview sit right below.
 */
import { useEffect, useState } from 'react';
import { WEEKDAY_NAMES } from '@mindblown/core';
import {
  getMyWeekly,
  previewMapWeekly,
  previewMyIdeaMail,
  setMyIdeaMail,
  setMyWeekly,
  type IdeaMailPreview,
  type MyWeeklyMap,
  type WeeklyPreview,
} from './api.js';

/** "Fridays, by mail to you@example.com" — when and where the person's weekly message goes. */
export function weeklyWhere(m: Pick<MyWeeklyMap, 'mapEnabled' | 'weekday' | 'channel'>, email: string | null | undefined): string {
  if (!m.mapEnabled) return 'switched off for this map by its owner';
  const day = `${WEEKDAY_NAMES[m.weekday] ?? ''}s`;
  if (m.channel === 'slack') return `${day}, as a Slack DM to you`;
  if (m.channel === 'mail') return email ? `${day}, by mail to ${email}` : `${day}, by mail`;
  return `${day} — but no mail or Slack is set up to reach you`;
}

/** The message as the mail looks — its HTML in a sandboxed frame (no scripts; a link opens in a new tab). */
export function WeeklyPreviewFrame({ preview, height = 360 }: { preview: Pick<WeeklyPreview, 'subject' | 'html' | 'text'>; height?: number }) {
  return (
    <div data-testid="weekly-preview-mail" style={{ border: '1px solid #e2e8f0', borderRadius: 6, marginTop: 6, overflow: 'hidden' }}>
      <div style={{ fontSize: 12, fontWeight: 600, color: '#1e293b', padding: '6px 10px', background: '#f8fafc', borderBottom: '1px solid #e2e8f0' }}>
        {preview.subject}
      </div>
      {preview.html ? (
        <iframe title="Weekly message preview" sandbox="allow-popups allow-popups-to-escape-sandbox" srcDoc={preview.html} style={{ width: '100%', height, border: 'none', background: '#fff' }} />
      ) : (
        <div style={{ fontSize: 12, whiteSpace: 'pre-wrap', padding: 10 }}>{preview.text}</div>
      )}
    </div>
  );
}

/** One map's switch for the signed-in person, with a preview of their own message. */
export function MyWeeklySwitch({ mapId, email }: { mapId: string; email: string | null | undefined }) {
  const [entry, setEntry] = useState<MyWeeklyMap | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<WeeklyPreview | null>(null);

  useEffect(() => {
    let live = true;
    setEntry(null);
    setPreview(null);
    getMyWeekly()
      .then((r) => live && setEntry(r.maps.find((m) => m.mapId === mapId) ?? null))
      .catch((err) => live && setError(err instanceof Error ? err.message : 'Failed to load'));
    return () => {
      live = false;
    };
  }, [mapId]);

  if (!entry) return error ? <div style={{ fontSize: 12, color: '#dc2626' }}>{error}</div> : null;

  const toggle = async (next: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const r = await setMyWeekly(mapId, next);
      setEntry((e) => (e ? { ...e, enabled: r.enabled } : e));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save');
    } finally {
      setBusy(false);
    }
  };
  const showPreview = async () => {
    setBusy(true);
    setError(null);
    try {
      setPreview(await previewMapWeekly(mapId));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load the preview');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-testid="my-weekly-switch" style={{ fontSize: 12, color: '#475569' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
          <input
            type="checkbox"
            data-testid={`my-weekly-${mapId}`}
            checked={entry.enabled && entry.mapEnabled}
            disabled={!entry.mapEnabled || busy}
            onChange={(e) => void toggle(e.target.checked)}
          />
          Weekly “what changed” — {weeklyWhere(entry, email)}
        </label>
        <button
          type="button"
          disabled={busy}
          onClick={() => (preview ? setPreview(null) : void showPreview())}
          style={{ fontSize: 12, padding: '2px 8px', borderRadius: 6, border: '1px solid #cbd5e1', background: '#fff', cursor: 'pointer' }}
        >
          {preview ? 'Hide preview' : 'Preview this week’s'}
        </button>
      </div>
      {error && <div style={{ color: '#dc2626', marginTop: 4 }}>{error}</div>}
      {preview && (
        <div style={{ marginTop: 4 }}>
          {!preview.wouldSend && <div style={{ color: '#64748b' }}>{preview.optedOut ? 'Switched off — nothing would be sent.' : 'A quiet week so far — nothing would be sent.'}</div>}
          {(preview.wouldSend || preview.optedOut) && <WeeklyPreviewFrame preview={preview} />}
        </div>
      )}
      {entry.ideaGiver && <IdeaMailSwitch mapId={mapId} on={entry.ideaMail ?? true} email={email} />}
    </div>
  );
}

/** "by mail to you@example.com" — the idea-giver's short mail goes by mail only. */
export function ideaMailWhere(email: string | null | undefined): string {
  return email ? `by mail to ${email}` : 'by mail';
}

/** My page 7/7: the idea-giver's own switch for the short mail on one map, with its preview. */
export function IdeaMailSwitch({ mapId, on, email }: { mapId: string; on: boolean; email: string | null | undefined }) {
  const [enabled, setEnabled] = useState(on);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<IdeaMailPreview | null>(null);

  useEffect(() => setEnabled(on), [on]);

  const toggle = async (next: boolean) => {
    setBusy(true);
    setError(null);
    try {
      setEnabled((await setMyIdeaMail(mapId, next)).ideaMail);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save');
    } finally {
      setBusy(false);
    }
  };
  const showPreview = async () => {
    setBusy(true);
    setError(null);
    try {
      setPreview(await previewMyIdeaMail(mapId));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load the preview');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-testid="my-idea-mail-switch" style={{ marginTop: 6 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
          <input type="checkbox" data-testid={`my-idea-mail-${mapId}`} checked={enabled} disabled={busy} onChange={(e) => void toggle(e.target.checked)} />
          A short mail when a decision waits for you or one of your ideas is finished — at most once a day, {ideaMailWhere(email)}
        </label>
        <button
          type="button"
          disabled={busy}
          onClick={() => (preview ? setPreview(null) : void showPreview())}
          style={{ fontSize: 12, padding: '2px 8px', borderRadius: 6, border: '1px solid #cbd5e1', background: '#fff', cursor: 'pointer' }}
        >
          {preview ? 'Hide preview' : 'Preview'}
        </button>
      </div>
      {error && <div style={{ color: '#dc2626', marginTop: 4 }}>{error}</div>}
      {preview && (
        <div style={{ marginTop: 4 }}>
          {!preview.wouldSend && <div style={{ color: '#64748b' }}>{preview.optedOut ? 'Switched off — nothing would be sent.' : 'Nothing new since the last mail — nothing would be sent.'}</div>}
          {(preview.wouldSend || preview.optedOut) && <WeeklyPreviewFrame preview={preview} height={200} />}
        </div>
      )}
    </div>
  );
}
