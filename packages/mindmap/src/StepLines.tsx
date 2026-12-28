/**
 * The two lines of a person's to-do (Questions 11, core stepText.ts), wherever
 * a step is shown: "Your step", the action, and "Done means", when to press
 * Done. A line the AI drafted says so; Edit writes the person's text on the
 * ticket, and it is theirs from then on.
 */
import React, { useState } from 'react';
import { DONE_MEANS_MAX, doneMeansOf, nextStepOf, STEP_TEXT_MAX, STEP_UNCLEAR, stepAskId, stepParts } from '@mindblown/core';
import type { AskStep } from '@mindblown/core';
import * as api from './api.js';

/** A longer step is folded behind "Read all": it is one of many rows. */
const LONG_STEP = 240;

/** Lead, list and tail of a question or step split by core questionParts / stepParts. */
export function PartsText({ lead, items, tail, ordered }: { lead: React.ReactNode; items: string[]; tail: string; ordered: boolean }) {
  const List = ordered ? 'ol' : 'ul';
  return (
    <>
      <div style={{ whiteSpace: 'pre-wrap' }}>{lead}</div>
      {items.length > 0 && (
        <List style={{ margin: '6px 0 0', paddingLeft: 22 }}>
          {items.map((it, i) => (
            <li key={i} style={{ marginBottom: 4, whiteSpace: 'pre-wrap' }}>
              {it}
            </li>
          ))}
        </List>
      )}
      {tail && <div style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>{tail}</div>}
    </>
  );
}

function Fold({ text }: { text: string }) {
  const [whole, setWhole] = useState(false);
  const long = text.length > LONG_STEP && !whole;
  return (
    <>
      <div style={long ? { maxHeight: 90, overflow: 'hidden', maskImage: 'linear-gradient(#000 70%, transparent)', WebkitMaskImage: 'linear-gradient(#000 70%, transparent)' } : undefined}>
        <PartsText {...stepParts(text)} />
      </div>
      {long && (
        <button type="button" style={link} onClick={() => setWhole(true)}>
          Read all
        </button>
      )}
    </>
  );
}

/** The two lines as a person types them. */
export interface StepText {
  step: string;
  doneMeans: string;
}

/** The two fields, wherever a person writes a step: a to-do's Edit, a hold tag just added, a blocker that is a person's step. */
export function StepFields({ value: { step, doneMeans }, onChange, autoFocus = false }: { value: StepText; onChange: (v: StepText) => void; autoFocus?: boolean }) {
  return (
    <>
      <label style={label}>
        Your step
        <textarea value={step} maxLength={STEP_TEXT_MAX} rows={3} autoFocus={autoFocus} onChange={(e) => onChange({ step: e.target.value, doneMeans })} onKeyDown={(e) => e.stopPropagation()} placeholder="What is to be done, in one sentence" style={field} />
      </label>
      <label style={label}>
        Done means
        <textarea value={doneMeans} maxLength={DONE_MEANS_MAX} rows={2} onChange={(e) => onChange({ step, doneMeans: e.target.value })} onKeyDown={(e) => e.stopPropagation()} placeholder="When is it done?" style={field} />
      </label>
    </>
  );
}

/**
 * Under a Tags field where a person just added a hold tag (needs-human,
 * needs-<name>): what is that person to do? Nothing here is required — the
 * tag is saved either way, and the map's AI drafts what stays empty.
 */
export function TagStepForm({ mapId, nodeId, description, onSaved }: { mapId: string; nodeId: string; description: unknown; onSaved: () => void | Promise<void> }) {
  const [value, setValue] = useState<StepText>(() => ({ step: nextStepOf(description) ?? '', doneMeans: doneMeansOf(description) ?? '' }));
  const [state, setState] = useState<'open' | 'busy' | 'saved'>('open');
  const [error, setError] = useState<string | null>(null);
  const step = value.step.trim();
  const doneMeans = value.doneMeans.trim();

  async function save() {
    setState('busy');
    setError(null);
    try {
      await api.saveAskStep(mapId, stepAskId(nodeId), { ...(step ? { step } : {}), ...(doneMeans ? { doneMeans } : {}) });
      await onSaved();
      setState('saved');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'failed');
      setState('open');
    }
  }

  if (state === 'saved') {
    return (
      <div data-testid="tag-step-saved" style={{ marginTop: 6, fontSize: 12, color: '#166534' }}>
        Saved: the to-do says what to do.
      </div>
    );
  }
  return (
    <div data-testid="tag-step-form" style={{ marginTop: 8 }}>
      <div style={{ fontSize: 12, color: '#64748b', marginBottom: 6 }}>This tag puts the ticket on a person's to-do list. What are they to do? What you leave empty, the AI drafts.</div>
      <StepFields value={value} onChange={setValue} />
      {error && (
        <div role="alert" style={{ fontSize: 13, color: '#b91c1c', marginBottom: 6 }}>
          Not saved: {error}
        </div>
      )}
      <button type="button" disabled={state === 'busy' || (!step && !doneMeans)} style={{ ...button, opacity: state === 'busy' || (!step && !doneMeans) ? 0.5 : 1 }} onClick={() => void save()}>
        {state === 'busy' ? 'Saving…' : 'Save step'}
      </button>
    </div>
  );
}

/** `mapId` null: nowhere to save, so no Edit. */
export function StepLines({ step: given, mapId, askId, readOnly = false }: { step: AskStep; mapId: string | null; askId: string; readOnly?: boolean }) {
  // What was saved here shows at once; the next read of the row replaces it.
  const [saved, setSaved] = useState<{ over: string; step: AskStep } | null>(null);
  const over = JSON.stringify(given);
  const step = saved?.over === over ? saved.step : given;
  const [draft, setDraft] = useState<StepText | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    if (!draft || !mapId) return;
    setBusy(true);
    setError(null);
    try {
      const next = await api.saveAskStep(mapId, askId, { step: draft.step.trim(), doneMeans: draft.doneMeans.trim() });
      setSaved({ over, step: next });
      setDraft(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'failed');
    }
    setBusy(false);
  }

  if (draft) {
    return (
      <div data-testid="step-edit" style={{ marginTop: 8 }}>
        <StepFields value={draft} onChange={setDraft} autoFocus />
        {error && (
          <div role="alert" style={{ fontSize: 13, color: '#b91c1c', marginBottom: 6 }}>
            Not saved: {error}
          </div>
        )}
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" disabled={busy || !draft.step.trim()} style={{ ...button, border: '1px solid #4f46e5', background: '#4f46e5', color: '#fff', opacity: busy || !draft.step.trim() ? 0.5 : 1 }} onClick={() => void save()}>
            {busy ? 'Saving…' : 'Save'}
          </button>
          <button type="button" disabled={busy} style={button} onClick={() => (setDraft(null), setError(null))}>
            Cancel
          </button>
        </div>
      </div>
    );
  }

  return (
    <div data-testid="step-lines" style={{ marginTop: 6, fontSize: 14, lineHeight: 1.45, color: '#1e293b', overflowWrap: 'anywhere' }}>
      <div data-testid="your-step">
        <div style={head}>Your step:</div>
        {step.yourStep ? <Fold text={step.yourStep} /> : <div style={{ color: '#92400e' }}>{STEP_UNCLEAR}</div>}
      </div>
      {step.yourStep || step.doneMeans ? (
        <div data-testid="done-means" style={{ marginTop: 6 }}>
          <div style={head}>Done means:</div>
          {step.doneMeans ?? <span style={{ color: '#64748b' }}>not written yet</span>}
        </div>
      ) : null}
      {step.about && (
        <details data-testid="step-about" style={{ marginTop: 6, fontSize: 13 }}>
          <summary style={{ cursor: 'pointer', color: '#4f46e5', padding: '4px 0' }}>What the ticket says</summary>
          <PartsText {...stepParts(step.about)} />
        </details>
      )}
      {(step.draft.yourStep || step.draft.doneMeans || (mapId && !readOnly)) && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12, color: '#92400e' }}>
          {(step.draft.yourStep || step.draft.doneMeans) && (
            <span data-testid="step-draft">{step.draft.yourStep && step.draft.doneMeans ? 'drafted by AI' : step.draft.yourStep ? 'Your step drafted by AI' : '“Done means” drafted by AI'}</span>
          )}
          {mapId && !readOnly && (
            <button type="button" aria-label="Edit your step" style={{ ...link, minHeight: 32, minWidth: 0 }} onClick={() => setDraft({ step: step.yourStep ?? '', doneMeans: step.doneMeans ?? '' })}>
              Edit
            </button>
          )}
        </div>
      )}
    </div>
  );
}

const head: React.CSSProperties = { fontSize: 12, fontWeight: 700, color: '#64748b' };
const label: React.CSSProperties = { display: 'block', fontSize: 12, fontWeight: 700, color: '#64748b' };
const field: React.CSSProperties = { display: 'block', width: '100%', boxSizing: 'border-box', margin: '2px 0 8px', fontSize: 16, fontWeight: 400, fontFamily: 'inherit', padding: 10, border: '1px solid #cbd5e1', borderRadius: 8 };
const link: React.CSSProperties = { background: 'none', border: 'none', padding: 0, color: '#4f46e5', fontSize: 13, cursor: 'pointer' };
const button: React.CSSProperties = { minHeight: 44, minWidth: 68, padding: '8px 10px', borderRadius: 10, border: '1px solid #cbd5e1', background: '#fff', color: '#334155', fontSize: 14, fontWeight: 600, fontFamily: 'inherit', cursor: 'pointer' };
