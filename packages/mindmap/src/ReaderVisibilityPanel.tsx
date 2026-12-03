/**
 * What readers may see (Team onboarding 2/6) — the map owner's setting,
 * opened from the Wiki tab (admins only; the server asks admin too).
 *
 * Readers are the users below edit on the map. The owner sees the rules
 * (the defaults until they change them) and the docs those rules hide now,
 * with why; they remove a rule, unhide one doc, add their own paths and
 * globs, or go back to the defaults. Every change saves at once; the
 * server enforces it on the wiki, Ask, the AI repo tools and tours.
 */
import { useCallback, useEffect, useState } from 'react';
import * as api from './api.js';

const INK = '#1e293b';
const MUTED = '#64748b';
const FAINT = '#94a3b8';
const HAIRLINE = '#e2e8f0';
const ACCENT = '#4f46e5';
const DANGER = '#b91c1c';

const linkButton: React.CSSProperties = { background: 'none', border: 'none', padding: 0, color: ACCENT, cursor: 'pointer', fontSize: 12, fontWeight: 600 };
const row: React.CSSProperties = { display: 'flex', alignItems: 'baseline', gap: 10, padding: '4px 0', borderBottom: `1px solid ${HAIRLINE}`, fontSize: 13 };
const code: React.CSSProperties = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12, color: INK, wordBreak: 'break-all', flex: 1 };
const h3: React.CSSProperties = { fontSize: 13, fontWeight: 700, color: INK, margin: '18px 0 6px' };

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function ReaderVisibilityPanel({ mapId, onSaved }: { mapId: string; onSaved?: () => void }) {
  const [view, setView] = useState<api.ReaderVisibilityView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState('');

  useEffect(() => {
    let live = true;
    api
      .getReaderVisibility(mapId)
      .then((v) => live && setView(v))
      .catch((err) => live && setError(message(err)));
    return () => {
      live = false;
    };
  }, [mapId]);

  const save = useCallback(
    async (next: api.ReaderVisibility | null) => {
      setBusy(true);
      setError(null);
      try {
        setView(await api.setReaderVisibility(mapId, next));
        onSaved?.();
      } catch (err) {
        setError(message(err));
      } finally {
        setBusy(false);
      }
    },
    [mapId, onSaved],
  );

  if (!view) {
    return error ? (
      <div role="alert" style={{ color: DANGER, fontSize: 13 }}>
        {error}
      </div>
    ) : (
      <div style={{ color: MUTED, fontSize: 13 }}>Loading…</div>
    );
  }

  const { setting, defaults } = view;
  const isDefaultRule = (g: string) => defaults.hidden.includes(g);
  const add = () => {
    const g = draft.trim();
    if (!g) return;
    setDraft('');
    if (!setting.hidden.includes(g)) void save({ ...setting, hidden: [...setting.hidden, g] });
  };

  return (
    <section aria-label="What readers may see" style={{ maxWidth: 760 }}>
      <h2 style={{ fontSize: 18, margin: '0 0 4px', color: INK }}>What readers may see</h2>
      <p style={{ fontSize: 13, color: MUTED, margin: '0 0 8px' }}>
        People with view access only don't see these repo files — not in the wiki, not through Ask, not in tours (a citation reads "an internal file").
        People who can edit see everything, with the hidden pages marked.
        {view.isDefault && ' This map uses the defaults.'}
      </p>
      {error && (
        <div role="alert" style={{ color: DANGER, fontSize: 13, margin: '6px 0' }}>
          {error}
        </div>
      )}

      <h3 style={h3}>Docs hidden from readers now</h3>
      {view.hiddenDocs.length === 0 ? (
        <div style={{ fontSize: 13, color: MUTED }}>None — readers see every page of the wiki.</div>
      ) : (
        <ul aria-label="Docs hidden from readers" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {view.hiddenDocs.map((d) => (
            <li key={d.path} style={row}>
              <span style={code}>{d.path}</span>
              <span style={{ fontSize: 12, color: MUTED, flex: 1 }}>{d.reason}</span>
              <button
                type="button"
                disabled={busy}
                aria-label={`Unhide ${d.path}`}
                onClick={() => void save({ ...setting, shown: [...setting.shown, d.path] })}
                style={linkButton}
              >
                Unhide
              </button>
            </li>
          ))}
        </ul>
      )}

      <h3 style={h3}>Hidden paths and globs</h3>
      <ul aria-label="Hidden paths and globs" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {setting.hidden.map((g) => (
          <li key={g} style={row}>
            <span style={code}>{g}</span>
            {isDefaultRule(g) && <span style={{ fontSize: 11, color: FAINT }}>default</span>}
            <button
              type="button"
              disabled={busy}
              aria-label={`Remove ${g}`}
              onClick={() => void save({ ...setting, hidden: setting.hidden.filter((x) => x !== g) })}
              style={linkButton}
            >
              Remove
            </button>
          </li>
        ))}
        {setting.hidden.length === 0 && <li style={{ fontSize: 13, color: MUTED }}>None.</li>}
      </ul>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
        style={{ display: 'flex', gap: 8, marginTop: 8 }}
      >
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="deploy/**, NEXT_STEPS.md, docs/internal"
          aria-label="Path or glob to hide"
          style={{ flex: 1, fontSize: 13, padding: '4px 8px', border: `1px solid ${HAIRLINE}`, borderRadius: 4 }}
        />
        <button type="submit" disabled={busy || !draft.trim()} style={{ fontSize: 13 }}>
          Hide
        </button>
      </form>
      <div style={{ fontSize: 11, color: FAINT, marginTop: 4 }}>
        <code>*</code> stays within a folder, <code>**</code> crosses folders, <code>{'{a,b}'}</code> is either. A folder hides everything under it.
      </div>

      <h3 style={h3}>Shown although a rule hides them</h3>
      <ul aria-label="Shown although a rule hides them" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {setting.shown.map((g) => (
          <li key={g} style={row}>
            <span style={code}>{g}</span>
            {defaults.shown.includes(g) && <span style={{ fontSize: 11, color: FAINT }}>default</span>}
            <button
              type="button"
              disabled={busy}
              aria-label={`Hide ${g} again`}
              onClick={() => void save({ ...setting, shown: setting.shown.filter((x) => x !== g) })}
              style={linkButton}
            >
              Hide again
            </button>
          </li>
        ))}
        {setting.shown.length === 0 && <li style={{ fontSize: 13, color: MUTED }}>None.</li>}
      </ul>

      <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, color: INK, marginTop: 18 }}>
        <input type="checkbox" checked={setting.hideFlagged} disabled={busy} onChange={(e) => void save({ ...setting, hideFlagged: e.target.checked })} />
        Hide docs whose text looks like it holds a secret or an internal host
      </label>

      {!view.isDefault && (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            if (window.confirm('Go back to the default rules? Your changes here are dropped.')) void save(null);
          }}
          style={{ ...linkButton, display: 'block', marginTop: 18 }}
        >
          Back to the defaults
        </button>
      )}
    </section>
  );
}
