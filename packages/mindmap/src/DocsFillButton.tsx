/**
 * "Fill the docs" (map admins; Showcase 16, server services/docsFill.ts):
 * offered once on a map that can fill its docs (a repo and a fleet) and
 * never ran a fill. One click runs the gap check and puts one ticket on the
 * map for its fleet, which writes the missing reference pages from the
 * code; the PR merges on its own when the check passes. Shows the gap list
 * afterwards. A fill under way says so; otherwise nothing is rendered.
 *
 * Mounted in the Wiki tab when the gap check finds pages missing, and in
 * Settings → AI policy (where the Setup entry "Fill the docs" links to).
 */
import { useEffect, useState } from 'react';
import type { DocsFillReadiness, DocsFillStart } from '@mindblown/core';
import * as api from './api.js';
import { useIsMapAdmin } from './SetupView.js';
import { useMindmapStore } from './store.js';

const box: React.CSSProperties = { fontSize: 12, color: '#334155', display: 'flex', flexDirection: 'column', gap: 6, textAlign: 'left' };
const button: React.CSSProperties = { fontSize: 12, padding: '3px 8px', cursor: 'pointer', alignSelf: 'flex-start' };
const STATUS: Record<string, string> = { covered: 'covered', thin: 'thin', missing: 'missing' };

export function DocsFillButton({ style }: { style?: React.CSSProperties } = {}) {
  const mapId = useMindmapStore((s) => s.currentMapId);
  const isAdmin = useIsMapAdmin();
  const [ready, setReady] = useState<DocsFillReadiness | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<DocsFillStart | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setReady(null);
    setDone(null);
    setError(null);
    if (!mapId || !isAdmin) return;
    let live = true;
    api.getDocsFill(mapId).then(
      (r) => live && setReady(r),
      () => live && setReady(null),
    );
    return () => {
      live = false;
    };
  }, [mapId, isAdmin]);

  if (!mapId || !isAdmin || !ready) return null;
  const boxStyle = { ...box, ...style };

  if (done) {
    return (
      <div style={boxStyle} role="status" data-testid="docs-fill-result">
        <span>{done.message}</span>
        <ul style={{ margin: 0, paddingLeft: 16 }}>
          {done.gap.pages.map((p) => (
            <li key={p.kind}>
              <strong>{p.title}</strong>: {STATUS[p.status]}
              {p.status === 'covered' && p.doc ? ` by ${p.doc.path}${p.doc.heading ? ` → “${p.doc.heading}”` : ''}` : p.status !== 'covered' ? ` — ${p.target}` : ''}
            </li>
          ))}
        </ul>
      </div>
    );
  }

  if (ready.openTicket) {
    return <div style={boxStyle}>A docs fill is under way: “{ready.openTicket.text}”. Its pages merge on their own when the check passes.</div>;
  }
  if (!ready.offer) return null;

  return (
    <div style={boxStyle}>
      <span>The fleet can write the reference pages the docs are missing — architecture, API, data model, how to run and test it, a glossary — from the code.</span>
      <button
        type="button"
        style={button}
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            setDone(await api.startDocsFill(mapId));
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? 'Checking the docs…' : 'Fill the docs'}
      </button>
      {error && <span style={{ color: '#b91c1c' }}>{error}</span>}
    </div>
  );
}
