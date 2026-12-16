/**
 * "Research prior art" on a node (Prior art 2/3): starts a server-side
 * run (Claude with web search), shows it running, and links the report
 * once it is attached to the node.
 *
 * The run lives on the server, so the state is read from
 * `GET …/prior-art` on mount — closing and reopening the panel keeps
 * "Searching…" — and refreshed by the `prior-art:updated` socket event
 * (store.ts re-dispatches it as `ws:prior-art`). No polling.
 *
 * Refusals (503 AI_UNAVAILABLE, 403 AI_POLICY) are shown with the
 * server's words and disable the button, the same words as its tooltip.
 */
import { useEffect, useState } from 'react';
import type { Node } from '@mindblown/core';
import * as api from './api.js';
import type { PriorArtRun } from './api.js';
import { ApiError } from './api.js';
import { attachmentClick } from './mediaDownload.js';

const btnStyle: React.CSSProperties = {
  padding: '6px 10px',
  background: '#eff6ff',
  color: '#1d4ed8',
  border: '1px solid #bfdbfe',
  borderRadius: 6,
  fontSize: 11,
  fontWeight: 600,
  cursor: 'pointer',
  flexShrink: 0,
};

const hintStyle: React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  padding: '6px 8px',
  border: '1px solid #e2e8f0',
  borderRadius: 6,
  fontSize: 12,
};

/** Refusals that will not change by clicking again. */
const REFUSAL_CODES = new Set(['AI_UNAVAILABLE', 'AI_POLICY']);

function hhmm(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function PriorArtSection({ node }: { node: Node }) {
  const { id: nodeId, mapId } = node;
  const [run, setRun] = useState<PriorArtRun | null>(null);
  const [hint, setHint] = useState('');
  const [starting, setStarting] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .getPriorArt(mapId, nodeId)
      .then(({ run: r }) => {
        if (!cancelled) setRun(r);
      })
      .catch(() => {});
    const onUpdate = (e: Event) => {
      const msg = (e as CustomEvent<{ nodeId?: string; run?: PriorArtRun }>).detail;
      if (msg?.nodeId === nodeId && msg.run && msg.run.mapId === mapId) setRun(msg.run);
    };
    window.addEventListener('ws:prior-art', onUpdate);
    return () => {
      cancelled = true;
      window.removeEventListener('ws:prior-art', onUpdate);
    };
  }, [mapId, nodeId]);

  async function start(): Promise<void> {
    setStarting(true);
    setError(null);
    try {
      const { run: r } = await api.startPriorArt(mapId, nodeId, hint);
      setRun(r);
      setHint('');
    } catch (err) {
      if (err instanceof ApiError && err.code && REFUSAL_CODES.has(err.code)) {
        setRefused(err.message);
      } else if (err instanceof ApiError && err.code === 'ALREADY_RUNNING') {
        // Someone else started one: show theirs.
        api.getPriorArt(mapId, nodeId).then(({ run: r }) => setRun(r)).catch(() => {});
      } else {
        setError(err instanceof Error ? err.message : 'Could not start the prior-art search');
      }
    } finally {
      setStarting(false);
    }
  }

  const running = run?.state === 'running';
  const report = run?.state === 'done' && run.attachmentId
    ? (node.attachments ?? []).find((a) => a.id === run.attachmentId) ?? null
    : null;

  return (
    <div data-testid="prior-art" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {running ? (
        <div data-testid="prior-art-running" style={{ fontSize: 12, color: '#475569' }}>
          Searching the web… (started {hhmm(run.startedAt)})
        </div>
      ) : (
        <div style={{ display: 'flex', gap: 6 }}>
          <input
            data-testid="prior-art-hint"
            value={hint}
            onChange={(e) => setHint(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Enter' && !starting && !refused) void start();
            }}
            maxLength={2000}
            placeholder="Optional focus, e.g. self-hosted tools"
            disabled={!!refused}
            style={hintStyle}
          />
          <button
            type="button"
            data-testid="prior-art-start"
            onClick={() => void start()}
            disabled={starting || !!refused}
            title={refused ?? 'Search the web for existing tools, products and papers on this node; the report is attached here'}
            style={{ ...btnStyle, ...(refused ? { opacity: 0.5, cursor: 'not-allowed' } : {}) }}
          >
            {starting ? 'Starting…' : run?.state === 'failed' ? 'Retry' : run ? 'Research again' : 'Research prior art'}
          </button>
        </div>
      )}
      {refused && (
        <div data-testid="prior-art-refused" style={{ fontSize: 11, color: '#b45309' }}>{refused}</div>
      )}
      {error && <div style={{ fontSize: 11, color: '#dc2626' }}>{error}</div>}
      {run?.state === 'done' && (
        report ? (
          <a
            data-testid="prior-art-report"
            href={report.url}
            onClick={attachmentClick(report.url)}
            target="_blank"
            rel="noopener noreferrer"
            title={report.title}
            style={{ fontSize: 12, color: '#1d4ed8', textDecoration: 'none' }}
          >
            📎 Prior art report
          </a>
        ) : (
          <div style={{ fontSize: 11, color: '#64748b' }}>The report is no longer attached to this node.</div>
        )
      )}
      {run?.state === 'failed' && (
        <div data-testid="prior-art-failed" style={{ fontSize: 11, color: '#dc2626' }}>
          Prior-art search failed: {run.error ?? 'unknown error'}
        </div>
      )}
    </div>
  );
}
