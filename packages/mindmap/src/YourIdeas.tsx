/**
 * My page 2/7 — "Your ideas": every node credited to the viewer and what
 * became of it (built, built differently, in progress, later, dropped —
 * core `myIdeas`, served by GET /api/maps/:id/my-ideas; My page fetches
 * them, its headline counts them). Grouped by state, newest first. A row opens a
 * small panel: the description, the PR(s), "Try it" and, when the idea grew
 * into an epic, its parts.
 */
import { useState } from 'react';
import { IDEA_STATE_LABEL, type IdeaState, type MyIdeaRow } from '@mindblown/core';
import { Muted } from './DigestView.js';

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

/** How many ideas of one state show before "show all N". */
export const IDEAS_SHOWN = 5;

/** Per-state counts, in the list's order. */
export function ideaCounts(ideas: MyIdeaRow[]): Record<IdeaState, number> {
  const c: Record<IdeaState, number> = { built: 0, built_differently: 0, in_progress: 0, later: 0, dropped: 0 };
  for (const i of ideas) c[i.state]++;
  return c;
}

/** "12 · 8 built, 2 built differently, 2 later" — the collapsed row's line. */
export function ideasSummary(ideas: MyIdeaRow[]): string {
  const c = ideaCounts(ideas);
  const parts = ORDER.filter((s) => c[s] > 0).map((s) => `${c[s]} ${IDEA_STATE_LABEL[s].toLowerCase()}`);
  return `${ideas.length} · ${parts.join(', ')}`;
}

const newestFirst = (a: MyIdeaRow, b: MyIdeaRow) => (Date.parse(b.createdAt ?? '') || 0) - (Date.parse(a.createdAt ?? '') || 0);

function IdeaRow({ idea, open, onToggle }: { idea: MyIdeaRow; open: boolean; onToggle: () => void }) {
  return (
    <div data-testid="idea-row" style={{ borderTop: '1px solid #f1f5f9' }}>
      <button
        onClick={onToggle}
        aria-expanded={open}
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
      {open && <IdeaPanel idea={idea} />}
    </div>
  );
}

/**
 * The viewer's ideas grouped by state (built first), newest first within a
 * group, IDEAS_SHOWN per group until "show all N". Data comes from My page.
 */
export function YourIdeasList({ ideas }: { ideas: MyIdeaRow[] }) {
  const [open, setOpen] = useState<string | null>(null);
  const [all, setAll] = useState<Set<IdeaState>>(new Set());
  return (
    <div>
      {ORDER.map((state) => {
        const group = ideas.filter((i) => i.state === state).sort(newestFirst);
        if (group.length === 0) return null;
        const shown = all.has(state) ? group : group.slice(0, IDEAS_SHOWN);
        return (
          <div key={state} data-testid="idea-group" style={{ marginBottom: 8 }}>
            <div style={sub}>
              {IDEA_STATE_LABEL[state]} · {group.length}
            </div>
            {shown.map((idea) => (
              <IdeaRow key={idea.id} idea={idea} open={open === idea.id} onToggle={() => setOpen(open === idea.id ? null : idea.id)} />
            ))}
            {shown.length < group.length && (
              <button
                type="button"
                data-testid="ideas-show-all"
                onClick={() => setAll((s) => new Set(s).add(state))}
                style={{
                  background: 'none',
                  border: '1px solid #cbd5e1',
                  borderRadius: 6,
                  padding: '4px 10px',
                  marginTop: 4,
                  color: '#334155',
                  cursor: 'pointer',
                  fontSize: 13,
                  fontFamily: 'inherit',
                }}
              >
                Show all {group.length}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
