/**
 * "Suggest a change" / "Suggest an idea" (Contributions 2/5).
 *
 *   Suggest a change — under every wiki paragraph, beside "This is wrong":
 *                      the product should work differently (a `change`
 *                      proposal anchored to the paragraph, `{ docPath, quote }`).
 *   Suggest an idea  — in the wiki's page header, its sidebar and inside a
 *                      tour: something the product should also do (an
 *                      `addition`, no anchor).
 *
 * The dialog: the reader writes in their own words → the map's AI turns it
 * into a proposal (title + a few lines, at most two questions) and shows
 * what already exists (server services/proposalIntake.ts) → the reader edits
 * it and picks: file it as new, +1 an existing ticket or proposal instead
 * (with an optional comment on a proposal), or drop it. With no AI on the
 * map the draft is the reader's words as written and the matches come from
 * a plain text search — the same dialog, no questions.
 */
import { useState } from 'react';
import { decisionSummary, isJunkRequest, markdownToPlain, type ProposalAnchor, type ProposalDraftResult, type ProposalKind, type ProposalTicketMatch } from '@mindblown/core';
import * as api from './api.js';
import { EMPTY_URL_STATE, serializeUrlState } from './urlState.js';
import { wikiPageHref } from './showcase.js';

const INK = '#1e293b';
const MUTED = '#64748b';
const FAINT = '#94a3b8';
const HAIRLINE = '#e2e8f0';
const ACCENT = '#4f46e5';
const GOOD = '#15803d';
const BAD = '#b91c1c';

/** The one line that tells the two paragraph links apart. */
export const WRONG_VS_CHANGE = '“This is wrong” = the text doesn’t match the product; “Suggest a change” = the product should work differently.';
export const AFTER_FILING = 'The owner decides; you’ll see what becomes of it here.';

type Step =
  | { kind: 'write' }
  | { kind: 'drafting' }
  | { kind: 'review'; result: ProposalDraftResult }
  | { kind: 'sending'; result: ProposalDraftResult }
  | { kind: 'filed'; nodeId: string; title: string }
  | { kind: 'supported'; match: ProposalTicketMatch; supporters: number; commented: boolean };

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The proposal's (or the +1'd ticket's) place in the map — where the reader sees what becomes of it. */
export function proposalHref(mapId: string, nodeId: string): string {
  return serializeUrlState('', { ...EMPTY_URL_STATE, map: mapId, node: nodeId });
}

export function SuggestDialog({
  mapId,
  kind,
  anchor = null,
  noAi = false,
  onOpenDoc,
  onClose,
  initialText = '',
}: {
  mapId: string;
  kind: ProposalKind;
  /** What the idea starts with (the tour's "Tell the team": "From the tour: "). */
  initialText?: string;
  /** The wiki paragraph a change is about. */
  anchor?: ProposalAnchor | null;
  /** No AI on the map: the words are filed as written. */
  noAi?: boolean;
  /** Open a wiki page in place (a page that says the product already does it). */
  onOpenDoc?: (path: string) => void;
  onClose: () => void;
}) {
  const [step, setStep] = useState<Step>({ kind: 'write' });
  const [text, setText] = useState(initialText);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [plusFor, setPlusFor] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const [error, setError] = useState<string | null>(null);
  const change = kind === 'change';

  const draft = async (withAnswers: boolean, prev?: ProposalDraftResult) => {
    if (!text.trim()) return;
    setError(null);
    setStep({ kind: 'drafting' });
    const given = withAnswers && prev ? prev.questions.flatMap((q) => (answers[q.id]?.trim() ? [{ question: q.question, answer: answers[q.id].trim() }] : [])) : [];
    try {
      const result = await api.draftProposal(mapId, { kind, text, ...(anchor ? { anchor } : {}), ...(given.length > 0 ? { answers: given } : {}) });
      setTitle(result.title);
      setDescription(result.description);
      setAnswers({});
      setStep({ kind: 'review', result });
    } catch (err) {
      setError(errorText(err));
      setStep(prev ? { kind: 'review', result: prev } : { kind: 'write' });
    }
  };

  const file = async (result: ProposalDraftResult) => {
    setError(null);
    setStep({ kind: 'sending', result });
    try {
      const p = await api.proposeOnMap(mapId, { kind, title: title.trim(), description: description.trim(), ...(anchor ? { anchor } : {}) });
      setStep({ kind: 'filed', nodeId: p.nodeId, title: p.title });
    } catch (err) {
      setError(errorText(err));
      setStep({ kind: 'review', result });
    }
  };

  const plusOne = async (result: ProposalDraftResult, match: ProposalTicketMatch) => {
    setError(null);
    setStep({ kind: 'sending', result });
    try {
      const r = await api.plusOneProposal(mapId, { nodeId: match.nodeId, ...(match.isProposal && comment.trim() ? { comment: comment.trim() } : {}) });
      setStep({ kind: 'supported', match, supporters: r.supporters, commented: r.commented });
    } catch (err) {
      setError(errorText(err));
      setStep({ kind: 'review', result });
    }
  };

  const heading = change ? 'Suggest a change' : 'Suggest an idea';
  const busy = step.kind === 'drafting' || step.kind === 'sending';

  return (
    <div role="presentation" onClick={(e) => e.target === e.currentTarget && !busy && onClose()} style={overlay}>
      <section role="dialog" aria-modal="true" aria-label={heading} style={panel}>
        <h2 style={{ fontSize: 16, margin: '0 0 4px', color: INK }}>{heading}</h2>
        {change && <p style={{ margin: '0 0 10px', fontSize: 12, color: MUTED }}>{WRONG_VS_CHANGE}</p>}
        {anchor && (
          <blockquote aria-label="The paragraph" style={quoteStyle}>
            {quoteShown(anchor.quote)}
            <div style={{ fontSize: 11, color: FAINT, marginTop: 4 }}>{anchor.docPath}</div>
          </blockquote>
        )}

        {step.kind === 'filed' ? (
          <Done>
            <div style={{ color: GOOD, fontWeight: 600 }}>
              Proposal filed:{' '}
              <a href={proposalHref(mapId, step.nodeId)} style={{ color: ACCENT }}>
                {step.title}
              </a>
            </div>
            <div style={{ color: MUTED, marginTop: 4 }}>{AFTER_FILING}</div>
          </Done>
        ) : step.kind === 'supported' ? (
          <Done>
            <div style={{ color: GOOD, fontWeight: 600 }}>
              Your +1 is on{' '}
              <a href={proposalHref(mapId, step.match.nodeId)} style={{ color: ACCENT }}>
                {step.match.title}
              </a>{' '}
              ({step.supporters} {step.supporters === 1 ? 'supporter' : 'supporters'}){step.commented ? ', with your comment' : ''}.
            </div>
            <div style={{ color: MUTED, marginTop: 4 }}>{AFTER_FILING}</div>
          </Done>
        ) : step.kind === 'write' || step.kind === 'drafting' ? (
          <>
            <label style={{ display: 'block', fontWeight: 600, color: INK, fontSize: 13 }}>
              {change ? 'How should the product work instead, and why?' : 'What should the product also do, and why?'}
              <textarea
                value={text}
                onChange={(e) => setText(e.target.value)}
                rows={5}
                autoFocus
                onFocus={(e) => e.currentTarget.setSelectionRange(e.currentTarget.value.length, e.currentTarget.value.length)}
                disabled={busy}
                placeholder="In your own words — it doesn't have to be polished."
                style={field}
              />
            </label>
            <div style={actions}>
              <button type="button" onClick={() => void draft(false)} disabled={!text.trim() || busy} style={primaryButton}>
                {step.kind === 'drafting' ? (noAi ? 'Looking for what exists…' : 'Sharpening it…') : 'Continue'}
              </button>
              <button type="button" onClick={onClose} disabled={busy} style={secondaryButton}>
                Cancel
              </button>
              <span style={{ fontSize: 12, color: FAINT }}>
                {noAi
                  ? 'This map uses no AI: your words are filed as written. First you see what already exists.'
                  : 'The AI turns it into a clear proposal and shows what already exists — you see and edit it before anything is filed.'}
              </span>
            </div>
          </>
        ) : (
          <Review
            result={step.result}
            busy={busy}
            title={title}
            setTitle={setTitle}
            description={description}
            setDescription={setDescription}
            answers={answers}
            setAnswers={setAnswers}
            plusFor={plusFor}
            setPlusFor={(id) => {
              setPlusFor(id);
              setComment('');
            }}
            comment={comment}
            setComment={setComment}
            mapId={mapId}
            onOpenDoc={onOpenDoc}
            onRedraft={() => void draft(true, step.result)}
            onFile={() => void file(step.result)}
            onPlusOne={(m) => void plusOne(step.result, m)}
            onDrop={onClose}
          />
        )}
        {(step.kind === 'filed' || step.kind === 'supported') && (
          <div style={actions}>
            <button type="button" onClick={onClose} style={secondaryButton}>
              Close
            </button>
          </div>
        )}
        {error && (
          <div role="alert" style={{ color: BAD, marginTop: 8, fontSize: 12.5 }}>
            {error}
          </div>
        )}
      </section>
    </div>
  );
}

function Done({ children }: { children: React.ReactNode }) {
  return (
    <div role="status" style={{ fontSize: 13 }}>
      {children}
    </div>
  );
}

function Review(p: {
  result: ProposalDraftResult;
  busy: boolean;
  title: string;
  setTitle: (v: string) => void;
  description: string;
  setDescription: (v: string) => void;
  answers: Record<string, string>;
  setAnswers: (v: Record<string, string>) => void;
  plusFor: string | null;
  setPlusFor: (id: string | null) => void;
  comment: string;
  setComment: (v: string) => void;
  mapId: string;
  onOpenDoc?: (path: string) => void;
  onRedraft: () => void;
  onFile: () => void;
  onPlusOne: (m: ProposalTicketMatch) => void;
  onDrop: () => void;
}) {
  const { result } = p;
  const answered = result.questions.some((q) => p.answers[q.id]?.trim());
  // Junk ("asdf test 123"): filing stays disabled until the text says something.
  const saysNothing = isJunkRequest(`${p.title}\n${p.description}`);
  return (
    <div style={{ fontSize: 13 }}>
      {result.note && (
        <div role={result.unclear ? 'alert' : undefined} style={{ color: result.unclear ? '#92400e' : MUTED, fontSize: result.unclear ? 13 : 12, marginBottom: 8 }}>
          {result.note}
        </div>
      )}

      {/* Onboarding 4/6: what was decided on this before — "Declined on 12.03.2026 because …". */}
      {(result.decisions?.length ?? 0) > 0 && (
        <section aria-label="Decided before" style={box}>
          <div style={{ fontWeight: 600, color: INK, marginBottom: 4 }}>Decided before</div>
          {result.decisions!.map((d) => {
            const href = d.source === 'proposal' && d.nodeId ? proposalHref(p.mapId, d.nodeId) : (d.ticket?.url ?? d.link?.url ?? null);
            return (
              <div key={d.id} data-testid="earlier-decision" style={{ padding: '6px 0', borderTop: `1px solid ${HAIRLINE}` }}>
                <div>
                  {href ? (
                    <a href={href} target="_blank" rel="noreferrer" style={{ color: ACCENT, fontWeight: 600 }}>
                      {d.title}
                    </a>
                  ) : (
                    <strong style={{ color: INK }}>{d.title}</strong>
                  )}
                  {d.by && <span style={{ color: FAINT, fontSize: 12 }}> · {d.by}</span>}
                </div>
                <div style={{ color: d.outcome === 'declined' ? BAD : MUTED, fontSize: 12 }}>{decisionSummary(d)}</div>
              </div>
            );
          })}
        </section>
      )}

      {result.tickets.length > 0 && (
        <section aria-label="Already planned" style={box}>
          <div style={{ fontWeight: 600, color: INK, marginBottom: 4 }}>Already planned — add your +1 instead?</div>
          {result.tickets.map((t) => (
            <div key={t.nodeId} style={{ padding: '6px 0', borderTop: `1px solid ${HAIRLINE}` }}>
              <div>
                <a href={proposalHref(p.mapId, t.nodeId)} target="_blank" rel="noreferrer" style={{ color: ACCENT, fontWeight: 600 }}>
                  {t.title}
                </a>{' '}
                <span style={{ color: FAINT, fontSize: 12 }}>
                  {t.isProposal ? 'proposal' : (t.status ?? 'ticket')}
                  {t.supporters > 0 ? ` · ${t.supporters} +1` : ''}
                </span>
              </div>
              {t.reason && <div style={{ color: MUTED, fontSize: 12 }}>{t.reason}</div>}
              {p.plusFor === t.nodeId ? (
                <div style={{ marginTop: 6 }}>
                  {t.isProposal ? (
                    <textarea
                      value={p.comment}
                      onChange={(e) => p.setComment(e.target.value)}
                      rows={2}
                      disabled={p.busy}
                      aria-label="Comment (optional)"
                      placeholder="Anything to add? (optional)"
                      style={field}
                    />
                  ) : (
                    <div style={{ color: FAINT, fontSize: 12 }}>Your +1 counts on the ticket; comments go on proposals only.</div>
                  )}
                  <div style={{ ...actions, marginTop: 6 }}>
                    <button type="button" onClick={() => p.onPlusOne(t)} disabled={p.busy} style={primaryButton}>
                      {p.busy ? 'Sending…' : 'Send my +1'}
                    </button>
                    <button type="button" onClick={() => p.setPlusFor(null)} disabled={p.busy} style={secondaryButton}>
                      Back
                    </button>
                  </div>
                </div>
              ) : t.decided ? (
                <div style={{ color: FAINT, fontSize: 12, marginTop: 4 }}>Decided already — it takes no new +1s.</div>
              ) : (
                <button type="button" onClick={() => p.setPlusFor(t.nodeId)} disabled={p.busy} style={{ ...secondaryButton, marginTop: 4 }}>
                  +1 instead
                </button>
              )}
            </div>
          ))}
        </section>
      )}

      {result.pages.length > 0 && (
        <section aria-label="The wiki already says" style={box}>
          <div style={{ fontWeight: 600, color: INK, marginBottom: 4 }}>The wiki says the product may already do this</div>
          {result.pages.map((pg) => (
            <div key={pg.path} style={{ padding: '6px 0', borderTop: `1px solid ${HAIRLINE}` }}>
              See{' '}
              <a
                href={wikiPageHref(p.mapId, pg.path)}
                onClick={(e) => {
                  if (!p.onOpenDoc || e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
                  e.preventDefault();
                  p.onOpenDoc(pg.path);
                }}
                style={{ color: ACCENT, fontWeight: 600 }}
              >
                {pg.title}
                {pg.heading ? ` → ${pg.heading}` : ''}
              </a>
              {pg.reason && <div style={{ color: MUTED, fontSize: 12 }}>{pg.reason}</div>}
              <div style={{ color: FAINT, fontSize: 12 }}>{pg.excerpt}</div>
            </div>
          ))}
        </section>
      )}

      {result.questions.length > 0 && (
        <section aria-label="Questions" style={box}>
          <div style={{ fontWeight: 600, color: INK, marginBottom: 4 }}>To make it clear</div>
          {result.questions.map((q) => (
            <label key={q.id} style={{ display: 'block', marginBottom: 6, color: INK }}>
              {q.question}
              {q.options.length > 0 && (
                <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap', margin: '4px 0' }}>
                  {q.options.map((o) => (
                    <button key={o} type="button" onClick={() => p.setAnswers({ ...p.answers, [q.id]: o })} disabled={p.busy} style={secondaryButton}>
                      {o}
                    </button>
                  ))}
                </span>
              )}
              <input value={p.answers[q.id] ?? ''} onChange={(e) => p.setAnswers({ ...p.answers, [q.id]: e.target.value })} disabled={p.busy} style={field} />
            </label>
          ))}
          <button type="button" onClick={p.onRedraft} disabled={p.busy || !answered} style={secondaryButton}>
            Update the proposal
          </button>
        </section>
      )}

      <label style={{ display: 'block', color: MUTED, marginTop: 8 }}>
        Title
        <input value={p.title} onChange={(e) => p.setTitle(e.target.value)} disabled={p.busy} maxLength={200} style={field} />
      </label>
      <label style={{ display: 'block', color: MUTED, marginTop: 6 }}>
        What and why
        <textarea value={p.description} onChange={(e) => p.setDescription(e.target.value)} rows={5} disabled={p.busy} style={field} />
      </label>
      <div style={actions}>
        <button
          type="button"
          onClick={p.onFile}
          disabled={p.busy || !p.title.trim() || saysNothing}
          title={saysNothing ? "Say what should be different, or what is missing" : undefined}
          style={primaryButton}
        >
          {p.busy ? 'Sending…' : result.tickets.length > 0 ? 'File it as new anyway' : 'File the proposal'}
        </button>
        <button type="button" onClick={p.onDrop} disabled={p.busy} style={secondaryButton}>
          Drop it
        </button>
      </div>
    </div>
  );
}

/** "Suggest a change" under a wiki paragraph; opens the dialog anchored to it. */
export function SuggestChangeLink({ mapId, anchor, noAi, onOpenDoc }: { mapId: string; anchor: ProposalAnchor; noAi?: boolean; onOpenDoc?: (path: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="mb-wrong-link" onClick={() => setOpen(true)} title={WRONG_VS_CHANGE}>
        Suggest a change
      </button>
      {open && <SuggestDialog mapId={mapId} kind="change" anchor={anchor} noAi={noAi} onOpenDoc={onOpenDoc} onClose={() => setOpen(false)} />}
    </>
  );
}

/** "Suggest an idea": no anchor — the wiki header, its sidebar, a tour. */
export function SuggestIdeaButton({
  mapId,
  noAi,
  onOpenDoc,
  style,
}: {
  mapId: string;
  noAi?: boolean;
  onOpenDoc?: (path: string) => void;
  style?: React.CSSProperties;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} title="Something the product should also do" style={{ ...linkButton, ...style }}>
        Suggest an idea
      </button>
      {open && <SuggestDialog mapId={mapId} kind="addition" noAi={noAi} onOpenDoc={onOpenDoc} onClose={() => setOpen(false)} />}
    </>
  );
}

const overlay: React.CSSProperties = {
  position: 'fixed',
  inset: 0,
  background: 'rgba(15, 23, 42, 0.35)',
  display: 'flex',
  alignItems: 'flex-start',
  justifyContent: 'center',
  padding: '8vh 16px',
  zIndex: 1000,
  overflow: 'auto',
};
const panel: React.CSSProperties = {
  background: '#fff',
  borderRadius: 10,
  boxShadow: '0 12px 40px rgba(15, 23, 42, 0.25)',
  padding: '16px 18px',
  width: 'min(620px, 100%)',
  boxSizing: 'border-box',
  fontFamily: 'inherit',
};
/** The paragraph as the reader saw it on the page — words, not `**` — cut at 400 characters. */
function quoteShown(quote: string): string {
  const plain = markdownToPlain(quote).trim();
  return plain.length > 400 ? `${plain.slice(0, 400)}…` : plain;
}

const quoteStyle: React.CSSProperties = {
  margin: '0 0 10px',
  padding: '6px 10px',
  borderLeft: `3px solid ${HAIRLINE}`,
  color: MUTED,
  fontSize: 12.5,
  whiteSpace: 'pre-wrap',
};
const box: React.CSSProperties = { margin: '0 0 10px', padding: '8px 10px', border: `1px solid ${HAIRLINE}`, borderRadius: 8 };
const field: React.CSSProperties = {
  display: 'block',
  width: '100%',
  boxSizing: 'border-box',
  marginTop: 4,
  padding: '6px 8px',
  fontSize: 13,
  fontFamily: 'inherit',
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 6,
};
const actions: React.CSSProperties = { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 10 };
const primaryButton: React.CSSProperties = {
  padding: '5px 12px',
  fontSize: 12.5,
  fontWeight: 600,
  color: '#fff',
  background: ACCENT,
  border: 'none',
  borderRadius: 6,
  cursor: 'pointer',
  fontFamily: 'inherit',
};
const secondaryButton: React.CSSProperties = {
  padding: '4px 10px',
  fontSize: 12.5,
  color: INK,
  background: '#fff',
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 6,
  cursor: 'pointer',
  fontFamily: 'inherit',
};
const linkButton: React.CSSProperties = {
  border: 'none',
  background: 'none',
  padding: 0,
  fontSize: 12,
  fontWeight: 600,
  color: ACCENT,
  cursor: 'pointer',
  fontFamily: 'inherit',
};
