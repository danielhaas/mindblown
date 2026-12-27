/**
 * A review step (Delegate 3/3, core review.ts), wherever a step is shown:
 * "Your idea / What we built / How it was tested", then Confirm or Correct….
 * The to-do list, the AskCard (My page, Questions card, a ticket's "Needs
 * you") and the wiki's "Can you help?" put these two parts in their own frame
 * and send the answer their own way.
 */
import React, { useState } from 'react';
import { correctionDecision, REVIEW_ASK_OPTIONS, REVIEW_SECTIONS, reviewAnswer } from '@mindblown/core';
import type { Ask, AskAnswerInput, AskReview } from '@mindblown/core';

/** A longer block is folded behind "Read all", as a to-do's text is. */
const LONG_BLOCK = 240;

/** Whether this answer files a correction: the step then waits for it and comes back, it is not handled. */
export function filesCorrection(ask: Pick<Ask, 'review'>, input: AskAnswerInput): boolean {
  return !!ask.review && input.action === 'answered' && reviewAnswer(input.decision ?? '')?.kind === 'correction';
}

/** What a filed correction says on the page. */
export const CORRECTION_FILED = 'your correction is a ticket now. The review comes back to you once it is done.';

function Fold({ text }: { text: string }) {
  const [whole, setWhole] = useState(false);
  const long = text.length > LONG_BLOCK && !whole;
  return (
    <>
      <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', ...(long ? { maxHeight: 90, overflow: 'hidden', maskImage: 'linear-gradient(#000 70%, transparent)', WebkitMaskImage: 'linear-gradient(#000 70%, transparent)' } : {}) }}>
        {text.replace(/\*\*/g, '')}
      </div>
      {long && (
        <button type="button" style={link} onClick={() => setWhole(true)}>
          Read all
        </button>
      )}
    </>
  );
}

export function ReviewBlocks({ review }: { review: AskReview }) {
  const blocks = REVIEW_SECTIONS.flatMap((s) => (review[s.key] ? [{ ...s, text: review[s.key]! }] : []));
  return (
    <div data-testid="review-blocks" style={{ marginTop: 8, fontSize: 14, lineHeight: 1.45, color: '#1e293b' }}>
      {review.source === 'ai' && (
        <div data-testid="review-draft" style={{ fontSize: 12, color: '#92400e', marginBottom: 6 }}>
          Draft by AI, from the description
        </div>
      )}
      {blocks.map((b) => (
        <div key={b.key} data-testid={`review-${b.key}`} style={{ marginBottom: 10 }}>
          <div style={{ fontSize: 12, fontWeight: 700, color: '#64748b' }}>{b.label}</div>
          <Fold text={b.text} />
        </div>
      ))}
      {blocks.length === 0 && (review.text ? <Fold text={review.text} /> : <div style={{ color: '#64748b' }}>The ticket has no description. Open it to see what was built.</div>)}
      {blocks.length > 0 && review.text && (
        <details style={{ fontSize: 13 }}>
          <summary style={{ cursor: 'pointer', color: '#4f46e5', padding: '4px 0' }}>The description as written</summary>
          <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{review.text}</div>
        </details>
      )}
    </div>
  );
}

/** Confirm and Correct… (with its text box). `children`: the surface's own buttons, on the same line. */
export function ReviewAnswer({ busy, onAnswer, children }: { busy: boolean; onAnswer: (decision: string) => void; children?: React.ReactNode }) {
  const [correcting, setCorrecting] = useState(false);
  const [text, setText] = useState('');
  return (
    <>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
        <button type="button" disabled={busy} style={{ ...button, ...primary }} onClick={() => onAnswer(REVIEW_ASK_OPTIONS[0])}>
          Confirm
        </button>
        <button type="button" aria-expanded={correcting} disabled={busy} style={button} onClick={() => setCorrecting((v) => !v)}>
          Correct…
        </button>
        {children}
      </div>
      {correcting && (
        <div data-testid="review-correct" style={{ marginTop: 8 }}>
          <textarea
            aria-label="What is wrong"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => e.stopPropagation()}
            placeholder="What is different from your idea?"
            rows={3}
            style={{ width: '100%', boxSizing: 'border-box', fontSize: 16, fontFamily: 'inherit', padding: 10, border: '1px solid #cbd5e1', borderRadius: 8 }}
          />
          <button type="button" disabled={busy || !text.trim()} style={{ ...button, ...primary, marginTop: 4, opacity: busy || !text.trim() ? 0.5 : 1 }} onClick={() => onAnswer(correctionDecision(text))}>
            {busy ? 'Sending…' : 'Send correction'}
          </button>
          <div style={{ marginTop: 6, fontSize: 12, color: '#64748b' }}>It becomes a ticket in your name. This review waits for it, then asks you again.</div>
        </div>
      )}
    </>
  );
}

const link: React.CSSProperties = { background: 'none', border: 'none', padding: 0, color: '#4f46e5', fontSize: 13, cursor: 'pointer' };
const button: React.CSSProperties = {
  minHeight: 44,
  minWidth: 68,
  padding: '8px 10px',
  borderRadius: 10,
  border: '1px solid #cbd5e1',
  background: '#fff',
  color: '#334155',
  fontSize: 14,
  fontWeight: 600,
  fontFamily: 'inherit',
  cursor: 'pointer',
};
const primary: React.CSSProperties = { border: '1px solid #4f46e5', background: '#4f46e5', color: '#fff' };
