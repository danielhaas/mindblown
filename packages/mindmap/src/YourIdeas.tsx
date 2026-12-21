/**
 * My page 2/7 — "Your ideas": every node credited to the viewer and what
 * became of it (built, built differently, in progress, later, dropped —
 * core `myIdeas`, served by GET /api/maps/:id/my-ideas). A row opens a
 * small panel: the description, the PR(s), "Try it" and, when the idea grew
 * into an epic, its parts.
 */
import { useEffect, useState } from 'react';
import { IDEA_STATE_LABEL, type IdeaState, type MyIdeaRow } from '@mindblown/core';
import * as api from './api.js';
import { Card, Muted } from './DigestView.js';

const ORDER: IdeaState[] = ['built', 'built_differently', 'in_progress', 'later', 'dropped'];

const PILL: Record<IdeaState, { bg: string; fg: string }> = {
  built: { bg: '#dcfce7', fg: '#166534' },
  built_differently: { bg: '#e0e7ff', fg: '#3730a3' },
  in_progress: { bg: '#fef9c3', fg: '#854d0e' },
  later: { bg: '#f1f5f9', fg: '#475569' },
  dropped: { bg: '#fee2e2', fg: '#991b1b' },
};

function StatePill({ state }: { state: IdeaState }) {
  return (
    <span
      data-testid="idea-state"
      style={{
        background: PILL[state].bg,
        color: PILL[state].fg,
        borderRadius: 999,
        padding: '2px 10px',
        fontSize: 12,
        fontWeight: 600,
        whiteSpace: 'nowrap',
      }}
    >
      {IDEA_STATE_LABEL[state]}
    </span>
  );
}

const sub = { margin: '12px 0 4px', fontSize: 12, fontWeight: 700, color: '#475569' } as const;

function IdeaPanel({ idea }: { idea: MyIdeaRow }) {
  const nothing =
    !idea.description && idea.prs.length === 0 && !idea.verificationText && !idea.verificationUrl && idea.children.length === 0;
  return (
    <div data-testid="idea-panel" style={{ padding: '4px 0 12px 12px', borderLeft: '2px solid #e2e8f0', margin: '4px 0 8px' }}>
      {idea.description && <p style={{ margin: '4px 0', fontSize: 14, color: '#334155', whiteSpace: 'pre-wrap' }}>{idea.description}</p>}
      {(idea.verificationText || idea.verificationUrl) && (
        <>
          <div style={sub}>Try it</div>
          {idea.verificationText && (
            <div style={{ fontSize: 14, color: '#334155', whiteSpace: 'pre-wrap' }}>{idea.verificationText}</div>
          )}
          {idea.verificationUrl && (
            <a href={idea.verificationUrl} target="_blank" rel="noreferrer" style={{ fontSize: 14, color: '#2563eb' }}>
              Open it →
            </a>
          )}
        </>
      )}
      {idea.prs.length > 0 && (
        <>
          <div style={sub}>What was built</div>
          {idea.prs.map((pr) => (
            <div key={pr.url} style={{ fontSize: 14 }}>
              <a href={pr.url} target="_blank" rel="noreferrer" style={{ color: '#2563eb' }}>
                Change #{pr.number}
              </a>
              <span style={{ color: '#64748b' }}> · {pr.state === 'merged' ? 'in the product' : pr.state === 'open' ? 'being reviewed' : 'closed'}</span>
            </div>
          ))}
        </>
      )}
      {idea.children.length > 0 && (
        <>
          <div style={sub}>It grew into</div>
          {idea.children.map((c) => (
            <div key={c.id} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 14, color: '#0f172a', margin: '3px 0' }}>
              <StatePill state={c.state} />
              <span>{c.text}</span>
            </div>
          ))}
        </>
      )}
      {nothing && <Muted>Nothing more written down yet.</Muted>}
    </div>
  );
}

export function YourIdeas({ mapId }: { mapId: string }) {
  const [ideas, setIdeas] = useState<MyIdeaRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setIdeas(null);
    setError(null);
    api
      .fetchMyIdeas(mapId)
      .then((r) => !cancelled && setIdeas(r.ideas))
      .catch((e) => !cancelled && setError(e instanceof Error ? e.message : 'Failed to load'));
    return () => {
      cancelled = true;
    };
  }, [mapId]);

  const sorted = ideas ? [...ideas].sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state)) : null;

  return (
    <Card title="Your ideas">
      {error ? (
        <div style={{ fontSize: 13, color: '#b91c1c' }}>{error}</div>
      ) : !sorted ? (
        <Muted>Loading…</Muted>
      ) : sorted.length === 0 ? (
        <Muted>No ideas credited to you on this map yet.</Muted>
      ) : (
        <div>
          {sorted.map((idea) => (
            <div key={idea.id} data-testid="idea-row" style={{ borderTop: '1px solid #f1f5f9' }}>
              <button
                onClick={() => setOpen(open === idea.id ? null : idea.id)}
                aria-expanded={open === idea.id}
                style={{
                  display: 'flex',
                  width: '100%',
                  gap: 10,
                  alignItems: 'flex-start',
                  background: 'none',
                  border: 'none',
                  padding: '10px 0',
                  textAlign: 'left',
                  cursor: 'pointer',
                  font: 'inherit',
                }}
              >
                <StatePill state={idea.state} />
                <span style={{ flex: 1 }}>
                  <span style={{ fontSize: 15, color: '#0f172a', fontWeight: 500 }}>{idea.text}</span>
                  {idea.note && (
                    <span data-testid="idea-note" style={{ display: 'block', fontSize: 13, color: '#475569', marginTop: 2 }}>
                      {idea.note}
                    </span>
                  )}
                </span>
              </button>
              {open === idea.id && <IdeaPanel idea={idea} />}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}
