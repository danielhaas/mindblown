/**
 * My page 4/7 — "Outcome notes to review" (the map's owner/admins). The AI
 * drafts the "built differently, because …" line for ideas credited to the
 * idea-givers (services/ideaOutcome.ts); nobody sees a draft on their My
 * page until the owner approves it here:
 *
 *   Approve  → ideaOutcomeNoteSource null: the idea-giver sees it as is
 *   Edit     → the owner's text (a person's note, visible)
 *   Drop     → no note
 *
 * "Draft outcome notes" runs the AI now (the map's AI policy); finished
 * credited ideas are also drafted for on their own.
 */
import React, { useCallback, useEffect, useState } from 'react';
import type { OutcomeDraft } from '@mindblown/core';
import * as api from './api.js';
import { Muted } from './DigestView.js';

const btn = {
  border: '1px solid #cbd5e1',
  background: '#fff',
  borderRadius: 6,
  padding: '4px 10px',
  fontSize: 13,
  cursor: 'pointer',
  fontFamily: 'inherit',
} as const;
const primary = { ...btn, background: '#2563eb', borderColor: '#2563eb', color: '#fff', fontWeight: 600 } as const;

function DraftRow({ mapId, draft, onDone }: { mapId: string; draft: OutcomeDraft; onDone: (nodeId: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(draft.note);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (fields: { ideaOutcomeNote?: string | null; ideaOutcomeNoteSource?: null }) => {
    setBusy(true);
    setError(null);
    try {
      await api.updateNode(mapId, draft.nodeId, fields);
      onDone(draft.nodeId);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to save');
      setBusy(false);
    }
  };

  return (
    <div data-testid="outcome-draft" style={{ borderTop: '1px solid #f1f5f9', padding: '10px 0' }}>
      <div style={{ fontSize: 15, color: '#0f172a', fontWeight: 500 }}>{draft.text}</div>
      <div style={{ fontSize: 12, color: '#64748b', margin: '2px 0 6px' }}>Idea of {draft.name}</div>
      {editing ? (
        <textarea
          aria-label="Outcome note"
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={2}
          style={{ width: '100%', boxSizing: 'border-box', fontSize: 14, fontFamily: 'inherit', padding: 6, borderRadius: 6, border: '1px solid #cbd5e1' }}
        />
      ) : (
        <div data-testid="outcome-draft-note" style={{ fontSize: 14, color: '#334155' }}>
          {draft.note} <span style={{ fontSize: 12, color: '#94a3b8' }}>· AI draft</span>
        </div>
      )}
      <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
        {editing ? (
          <>
            <button style={primary} disabled={busy || !text.trim()} onClick={() => save({ ideaOutcomeNote: text.trim() })}>
              Save
            </button>
            <button style={btn} disabled={busy} onClick={() => { setEditing(false); setText(draft.note); }}>
              Cancel
            </button>
          </>
        ) : (
          <>
            <button style={primary} disabled={busy} onClick={() => save({ ideaOutcomeNoteSource: null })}>
              Approve
            </button>
            <button style={btn} disabled={busy} onClick={() => setEditing(true)}>
              Edit
            </button>
            <button style={btn} disabled={busy} onClick={() => save({ ideaOutcomeNote: null })}>
              Drop
            </button>
          </>
        )}
      </div>
      {error && <div style={{ fontSize: 13, color: '#b91c1c', marginTop: 4 }}>{error}</div>}
    </div>
  );
}

export interface OutcomeDraftsState {
  drafts: OutcomeDraft[] | null;
  error: string | null;
  setError: (e: string | null) => void;
  setDrafts: React.Dispatch<React.SetStateAction<OutcomeDraft[] | null>>;
  load: () => Promise<unknown>;
}

/** The drafts waiting for the owner — My page counts them on its summary row. Nothing is fetched when `enabled` is false. */
export function useOutcomeDrafts(mapId: string, enabled: boolean): OutcomeDraftsState {
  const [drafts, setDrafts] = useState<OutcomeDraft[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    (cancelled: () => boolean = () => false) =>
      api
        .fetchOutcomeDrafts(mapId)
        .then((r) => !cancelled() && setDrafts(r.drafts))
        .catch((e) => !cancelled() && setError(e instanceof Error ? e.message : 'Failed to load')),
    [mapId],
  );

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    setDrafts(null);
    setError(null);
    void load(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [load, enabled]);

  return { drafts, error, setError, setDrafts, load: () => load() };
}

/** `userId`: only that person's drafts, and "Draft outcome notes" runs for them alone (the guided idea-giver setup). */
export function OutcomeDrafts({ mapId, state, userId }: { mapId: string; state: OutcomeDraftsState; userId?: string }) {
  const { error, setError, setDrafts, load } = state;
  const drafts = userId ? (state.drafts?.filter((d) => d.userId === userId) ?? null) : state.drafts;
  const [running, setRunning] = useState(false);
  const [summary, setSummary] = useState<string | null>(null);

  const run = async () => {
    setRunning(true);
    setError(null);
    setSummary(null);
    try {
      const r = await api.runOutcomeDrafts(mapId, userId);
      setSummary(
        `${r.drafted.length} drafted, ${r.sameAsAsked} built as asked${r.failed ? `, ${r.failed} could not be checked` : ''}${r.remaining ? `, ${r.remaining} left — run again` : ''}.`,
      );
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The AI pass failed');
    } finally {
      setRunning(false);
    }
  };

  return (
    <div>
      <p style={{ margin: '0 0 8px', fontSize: 13, color: '#64748b' }}>
        The AI drafts how what was built differs from an idea-giver's idea. They see it only after you approve it.
      </p>
      {error && <div style={{ fontSize: 13, color: '#b91c1c', marginBottom: 6 }}>{error}</div>}
      {!drafts ? (
        !error && <Muted>Loading…</Muted>
      ) : drafts.length === 0 ? (
        <Muted>No drafts waiting.</Muted>
      ) : (
        drafts.map((d) => (
          <DraftRow key={d.nodeId} mapId={mapId} draft={d} onDone={(id) => setDrafts((ds) => (ds ?? []).filter((x) => x.nodeId !== id))} />
        ))
      )}
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginTop: 10 }}>
        <button style={btn} disabled={running} onClick={run}>
          {running ? 'Drafting…' : 'Draft outcome notes'}
        </button>
        {summary && <span data-testid="outcome-draft-summary" style={{ fontSize: 13, color: '#475569' }}>{summary}</span>}
      </div>
    </div>
  );
}
