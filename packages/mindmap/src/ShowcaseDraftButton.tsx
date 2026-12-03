/**
 * "Draft a showcase" (map admins; server services/showcaseDraft.ts): asks
 * for the audience in one line, then puts a ticket on this map for its
 * fleet, which writes the draft from the code. When the ticket's PR merges,
 * the draft shows up as the map's draft showcase. A map without a repo or
 * a fleet gets the reason and "Start empty" instead.
 *
 * The tour in the wiki mounts it (ShowcaseView: its empty state when the
 * quick version cannot be built, and beside a quick version).
 */
import { useEffect, useState } from 'react';
import type { ShowcaseDraftReadiness } from '@mindblown/core';
import * as api from './api.js';
import { useIsMapAdmin } from './SetupView.js';
import { useMindmapStore } from './store.js';

const box: React.CSSProperties = { fontSize: 12, color: '#334155', display: 'flex', flexDirection: 'column', gap: 6 };
const button: React.CSSProperties = { fontSize: 12, padding: '3px 8px', cursor: 'pointer', alignSelf: 'flex-start' };

/** `label`: the button's text. `startEmpty`: offer "Start empty" when it cannot draft (not beside an existing showcase). */
export function ShowcaseDraftButton({
  style,
  label = 'Draft a showcase',
  startEmpty = true,
}: { style?: React.CSSProperties; label?: string; startEmpty?: boolean } = {}) {
  const boxStyle = { ...box, ...style };
  const mapId = useMindmapStore((s) => s.currentMapId);
  const isAdmin = useIsMapAdmin();
  const [ready, setReady] = useState<ShowcaseDraftReadiness | null>(null);
  const [asking, setAsking] = useState(false);
  const [audience, setAudience] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setReady(null);
    setAsking(false);
    setDone(null);
    setError(null);
    if (!mapId || !isAdmin) return;
    let live = true;
    api.getShowcaseDraftReadiness(mapId).then(
      (r) => live && setReady(r),
      () => live && setReady(null),
    );
    return () => {
      live = false;
    };
  }, [mapId, isAdmin]);

  if (!mapId || !isAdmin || !ready) return null;

  const run = async (what: () => Promise<string>) => {
    setBusy(true);
    setError(null);
    try {
      setDone(await what());
      setAsking(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (done) return <div style={boxStyle} role="status">{done}</div>;

  if (!ready.canDraft) {
    return (
      <div style={boxStyle}>
        <span>{ready.message}</span>
        {startEmpty && ready.reason !== 'published' && (
          <button
            type="button"
            style={button}
            disabled={busy}
            onClick={() => run(async () => (await api.startEmptyShowcase(mapId), 'An empty draft showcase is started — add chapters to it.'))}
          >
            Start empty
          </button>
        )}
        {error && <span style={{ color: '#b91c1c' }}>{error}</span>}
      </div>
    );
  }

  if (ready.openTicket) {
    return <div style={boxStyle}>A showcase draft is under way: “{ready.openTicket.text}”. It is imported when its PR merges.</div>;
  }

  if (!asking) {
    return (
      <div style={boxStyle}>
        <button
          type="button"
          style={button}
          onClick={() => {
            setAudience(ready.defaultAudience);
            setAsking(true);
          }}
        >
          {label}
        </button>
      </div>
    );
  }

  return (
    <form
      style={boxStyle}
      onSubmit={(e) => {
        e.preventDefault();
        void run(async () => {
          const r = await api.draftShowcase(mapId, audience.trim());
          const fill = r.docsFill?.created ? ` The docs are filled too: ${r.docsFill.gap.toWrite.length} reference page(s) in their own ticket, merged on their own when the check passes.` : '';
          return r.created
            ? `Ticket created: “${r.node.text}”. The fleet writes the draft from the code; it shows up as the draft showcase when the PR merges.${fill}`
            : `A showcase draft is already under way: “${r.node.text}”.`;
        });
      }}
    >
      <label htmlFor="mb-showcase-audience">Who is it for?</label>
      <input
        id="mb-showcase-audience"
        value={audience}
        maxLength={200}
        onChange={(e) => setAudience(e.target.value)}
        placeholder={ready.defaultAudience}
        autoFocus
        style={{ fontSize: 12, padding: '3px 6px' }}
      />
      <div style={{ display: 'flex', gap: 6 }}>
        <button type="submit" style={button} disabled={busy}>
          {busy ? 'Creating…' : 'Create the ticket'}
        </button>
        <button type="button" style={button} disabled={busy} onClick={() => setAsking(false)}>
          Cancel
        </button>
      </div>
      {error && <span style={{ color: '#b91c1c' }}>{error}</span>}
    </form>
  );
}
