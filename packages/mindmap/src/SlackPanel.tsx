/**
 * Slack DMs (#690) — the signed-in person's link and muted maps. Rendered
 * inside WorkspaceSettings (workspace-wide view), under the daily mail.
 * Hidden when the server has no Slack bot token.
 *
 * Link: member ID → Slack DMs a six-digit code → type it here. Then every
 * question filed under the person's answerer name and every ticket they
 * may approve arrives as a DM, on every map they can view, minus muted ones.
 */

import { useEffect, useState } from 'react';
import type { SlackSettings } from '@mindblown/core';
import { fetchMaps, getSlackSettings, setSlackDigest, setSlackMuted, startSlackLink, unlinkSlack, verifySlackLink, type MapSummary } from './api.js';

const input = { fontSize: 13, padding: '6px 10px', border: '1px solid #cbd5e1', borderRadius: 6, width: 160 } as const;
const button = { fontSize: 12, padding: '6px 12px', borderRadius: 6, border: '1px solid #cbd5e1', background: '#fff', cursor: 'pointer' } as const;
const primary = { ...button, background: '#4f46e5', borderColor: '#4f46e5', color: '#fff' } as const;
const hint = { display: 'block', fontSize: 12, color: '#64748b', marginTop: 2 } as const;

export function SlackPanel() {
  const [settings, setSettings] = useState<SlackSettings | null>(null);
  const [maps, setMaps] = useState<MapSummary[]>([]);
  const [memberId, setMemberId] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    getSlackSettings()
      .then((s) => live && setSettings(s))
      .catch(() => live && setSettings(null));
    fetchMaps()
      .then((m) => live && setMaps(m.filter((x) => !x.archivedAt)))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  const run = async (fn: () => Promise<SlackSettings>) => {
    setBusy(true);
    setError(null);
    try {
      setSettings(await fn());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed');
    } finally {
      setBusy(false);
    }
  };

  if (!settings || (!settings.configured && !settings.link)) return null;
  const link = settings.link;
  const muted = new Set(link?.mutedMapIds ?? []);

  return (
    <div style={{ marginTop: 24, paddingTop: 24, borderTop: '1px solid #f1f5f9' }} data-testid="slack-panel">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#1e293b" strokeWidth="2">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>
        <h3 style={{ margin: 0, fontSize: 14, fontWeight: 600, color: '#1e293b' }}>Slack</h3>
      </div>

      {error && (
        <div style={{ fontSize: 12, color: '#dc2626', background: '#fef2f2', padding: '8px 12px', borderRadius: 6, marginBottom: 12 }}>
          {error}
        </div>
      )}

      {!link && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => startSlackLink(memberId.trim()));
          }}
          style={{ fontSize: 13, color: '#1e293b' }}
        >
          <span>
            Get a Slack DM for each question and approval waiting on you
            <span style={hint}>
              Alongside Pushover and the daily mail. Your Slack member ID: in Slack, open your profile → ⋮ → Copy member ID.
            </span>
          </span>
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <input style={input} placeholder="U012AB3CD" value={memberId} onChange={(e) => setMemberId(e.target.value)} aria-label="Slack member ID" data-settings-focus />
            <button type="submit" style={primary} disabled={busy || !memberId.trim()}>
              Send code
            </button>
          </div>
        </form>
      )}

      {link && !link.verifiedAt && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => verifySlackLink(code.trim()));
          }}
          style={{ fontSize: 13, color: '#1e293b' }}
        >
          <span>
            Slack sent a six-digit code to {link.slackUserId}
            <span style={hint}>It is valid for 15 minutes.</span>
          </span>
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <input style={input} inputMode="numeric" placeholder="123456" value={code} onChange={(e) => setCode(e.target.value)} aria-label="Code from Slack" />
            <button type="submit" style={primary} disabled={busy || !/^\d{6}$/.test(code.trim())}>
              Link
            </button>
            <button type="button" style={button} disabled={busy} onClick={() => void run(unlinkSlack)}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {link?.verifiedAt && (
        <div style={{ fontSize: 13, color: '#1e293b' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span>
              Linked to Slack member {link.slackUserId}
              <span style={hint}>Questions filed under your answerer name and tickets you may approve arrive as DMs; a DM is marked once it no longer waits.</span>
            </span>
            <button type="button" style={{ ...button, marginLeft: 'auto' }} disabled={busy} onClick={() => void run(unlinkSlack)}>
              Unlink
            </button>
          </div>
          <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 13, marginTop: 12, cursor: 'pointer' }}>
            <input
              type="checkbox"
              style={{ marginTop: 3 }}
              checked={link.digest}
              disabled={busy}
              onChange={(e) => {
                const on = e.target.checked;
                void run(() => setSlackDigest(on));
              }}
            />
            <span>
              Daily digest in Slack
              <span style={hint}>The daily mail&apos;s content as one DM each morning — on its own or next to the mail. Muted maps are left out.</span>
            </span>
          </label>
          {maps.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <div style={{ fontSize: 12, color: '#64748b', marginBottom: 4 }}>DM me about these maps</div>
              {maps.map((m) => (
                <label key={m.id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, padding: '2px 0', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={!muted.has(m.id)}
                    disabled={busy}
                    onChange={(e) => {
                      const next = new Set(muted);
                      if (e.target.checked) next.delete(m.id);
                      else next.add(m.id);
                      void run(() => setSlackMuted([...next]));
                    }}
                  />
                  {m.name}
                </label>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
