/**
 * Setup suggestions (#723): a setting nudged only when real data showed it
 * would have helped — "3 questions waited over a day. Get them in Slack?".
 * The Fleet tab shows the map admins' ones (`audience="admin"`, a card of
 * its own), the Your steps card the person's own (`audience="person"`,
 * inline). Nothing open, nothing shown.
 *
 * Set it up opens the Settings panel, or makes the one change it names and
 * says what changed; Mark deployed (it writes on the reporters' issues) and
 * Un-park (it hands a branch to the fleet) ask first. A notice ("merged
 * commits are not live yet") has no Set it up. Not now hides it 7 days,
 * Never for good.
 */
import { useEffect, useState } from 'react';
import type { SuggestionAudience, SuggestionView } from '@mindblown/core';
import * as api from './api.js';
import { Card } from './DigestView.js';
import { openSettings } from './settingsLink.js';

const btn: React.CSSProperties = { fontSize: 12, padding: '3px 10px', border: '1px solid #cbd5e1', borderRadius: 6, background: '#fff', color: '#334155', cursor: 'pointer', fontFamily: 'inherit' };
const btnPrimary: React.CSSProperties = { ...btn, background: '#4f46e5', border: '1px solid #4f46e5', color: '#fff' };

/** What happened to a row after a click: a line in place of its buttons. */
type Outcome = { kind: 'done' | 'error'; text: string };

function SuggestionRow({ s, onGone }: { s: SuggestionView; onGone: (key: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  async function setItUp() {
    if (s.confirm && !window.confirm(s.confirm)) return;
    setBusy(true);
    try {
      const r = await api.actOnSuggestion(s.mapId, s.key);
      if (r.open) openSettings(r.open);
      else setOutcome({ kind: 'done', text: r.changed ?? 'Done.' });
    } catch (e) {
      setOutcome({ kind: 'error', text: e instanceof Error ? e.message : 'failed' });
    } finally {
      setBusy(false);
    }
  }

  async function dismiss(choice: 'not-now' | 'never') {
    setBusy(true);
    try {
      await api.dismissSuggestion(s.mapId, s.key, choice);
      onGone(s.key);
    } catch (e) {
      setOutcome({ kind: 'error', text: e instanceof Error ? e.message : 'failed' });
      setBusy(false);
    }
  }

  return (
    <div style={{ borderTop: '1px solid #f1f5f9', padding: '10px 0' }} data-testid="suggestion" data-suggestion={s.key}>
      <div style={{ fontSize: 14, color: '#0f172a' }}>{s.message}</div>
      {outcome?.kind === 'done' ? (
        <div style={{ fontSize: 12, color: '#15803d', marginTop: 6 }} data-testid="suggestion-done">✓ {outcome.text}</div>
      ) : (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 8, flexWrap: 'wrap' }}>
          {s.action.kind !== 'none' && (
            <button disabled={busy} onClick={setItUp} style={btnPrimary} title={s.actionLabel} data-testid="suggestion-set-up">
              Set it up
            </button>
          )}
          <button disabled={busy} onClick={() => dismiss('not-now')} style={btn} title="Hide it for 7 days">
            Not now
          </button>
          <button disabled={busy} onClick={() => dismiss('never')} style={btn} title="Never suggest this again">
            Never
          </button>
          <span style={{ fontSize: 12, color: '#64748b' }}>{s.actionLabel}</span>
          {outcome?.kind === 'error' && <span style={{ fontSize: 12, color: '#b91c1c' }}>{outcome.text}</span>}
        </div>
      )}
    </div>
  );
}

/** The open suggestions of this map for this audience; null while loading or when none. */
function useSuggestions(mapId: string, audience: SuggestionAudience): [SuggestionView[] | null, (key: string) => void] {
  const [items, setItems] = useState<SuggestionView[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    api
      .fetchSuggestions(mapId)
      .then((r) => !cancelled && setItems(r.items.filter((s) => s.audience === audience)))
      // Suggestions are a nudge: a failed read shows nothing rather than an error card.
      .catch(() => !cancelled && setItems([]));
    return () => {
      cancelled = true;
    };
  }, [mapId, audience]);
  const gone = (key: string) => setItems((list) => (list ?? []).filter((s) => s.key !== key));
  return [items, gone];
}

export function SuggestionsList({ mapId, audience }: { mapId: string; audience: SuggestionAudience }) {
  const [items, gone] = useSuggestions(mapId, audience);
  if (!items || items.length === 0) return null;
  return (
    <div data-testid={`suggestions-${audience}`}>
      {items.map((s) => (
        <SuggestionRow key={s.key} s={s} onGone={gone} />
      ))}
    </div>
  );
}

/** The Fleet tab's card: the map admins' suggestions. */
export function SuggestionsCard({ mapId }: { mapId: string }) {
  const [items, gone] = useSuggestions(mapId, 'admin');
  if (!items || items.length === 0) return null;
  return (
    <div style={{ marginBottom: 16 }}>
      <Card title={`Suggestions (${items.length})`} accent="#c7d2fe">
        <div style={{ fontSize: 12, color: '#64748b' }}>Settings that would have helped here lately. Nothing changes until you click Set it up.</div>
        <div data-testid="suggestions-admin">
          {items.map((s) => (
            <SuggestionRow key={s.key} s={s} onGone={gone} />
          ))}
        </div>
      </Card>
    </div>
  );
}
