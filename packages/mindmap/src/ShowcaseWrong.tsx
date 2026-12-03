/**
 * "This is wrong" (Showcase 8/12) under a chapter paragraph or a dive:
 * the reader says how it should be, "Check against the code" asks the
 * map's AI which case it is (server services/showcaseWrong.ts), the reader
 * confirms or switches:
 *
 *   Change the product → a ticket on this map, reported by the reader
 *                        (title drafted by the AI, editable);
 *   Only the text      → a text fix with the AI's wording (editable) for the owner.
 *
 * With No AI on the map (or a failed check) there is no verdict: the
 * reader picks. The badge on a paragraph with an open ticket is
 * ChangeRequestBadge.
 *
 * On a wiki paragraph (Wiki 4/5, target `{ docPath, quote }`) "Only the
 * text" is a docs change (merged on its own when every guard holds, else a
 * PR), and with No AI on the map (`noAi`) there is no check at all: the
 * report is a ticket straight away. When the check finds the complaint is
 * about another part of the page (the table above the link, say), the
 * report moves there (`check.quote`) as a text fix. "Only the text" against
 * a "matches the code" verdict is the reader overriding the check: allowed,
 * said in the PR, and it never merges on its own.
 */
import { useState } from 'react';
import type { DocChange, ShowcaseChangeRequest, ShowcaseWrongCase, ShowcaseWrongCheck, ShowcaseWrongOutcome, ShowcaseWrongTarget } from '@mindblown/core';
import { changeRequestBadge, waitingDocFixLabel } from '@mindblown/core';
import * as api from './api.js';

const INK = '#1e293b';
const MUTED = '#64748b';
const FAINT = '#94a3b8';
const HAIRLINE = '#e2e8f0';
const ACCENT = '#4f46e5';
const RAISED = '#ffffff';
const GOOD = '#15803d';
const BAD = '#b91c1c';

type Step =
  | { kind: 'write' }
  | { kind: 'checking' }
  | { kind: 'decide'; check: ShowcaseWrongCheck }
  | { kind: 'sending'; check: ShowcaseWrongCheck }
  | { kind: 'done'; outcome: ShowcaseWrongOutcome };

/** The "This is wrong" link and, once opened, its form. `quote` = the text it is about (the text fix starts from it without AI). */
export function ThisIsWrong({
  mapId,
  target,
  quote,
  badges,
  noAi = false,
  onFiled,
  extra,
}: {
  mapId: string;
  target: ShowcaseWrongTarget;
  quote: string;
  /** Open change tickets on this text (ChangeRequestBadge), shown before the link. */
  badges?: React.ReactNode;
  /** No AI on the map (a wiki paragraph): no check — "Create ticket" files it straight away. */
  noAi?: boolean;
  /** A ticket or a suggestion was filed: reload the showcase (the badge, "Your suggestions"). */
  onFiled: () => void;
  /** More links on the row, after "This is wrong" (a wiki paragraph's "Suggest a change", Contributions 2/5). */
  extra?: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<Step>({ kind: 'write' });
  const [wanted, setWanted] = useState('');
  const [choice, setChoice] = useState<ShowcaseWrongCase | null>(null);
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);

  const close = () => {
    setOpen(false);
    setStep({ kind: 'write' });
    setWanted('');
    setChoice(null);
    setError(null);
  };

  const row = (
    <div className="mb-wrong-row">
      {badges}
      {!open && (
        <button type="button" className="mb-wrong-link" onClick={() => setOpen(true)} title="The text doesn’t match the product">
          This is wrong
        </button>
      )}
      {extra}
    </div>
  );
  if (!open) return row;

  const runCheck = async () => {
    if (!wanted.trim()) return;
    setError(null);
    setStep({ kind: 'checking' });
    try {
      const check = await api.checkShowcaseWrong(mapId, { ...target, wanted });
      setChoice(check.verdict);
      setTitle(check.title);
      setText(check.proposedText ?? check.quote ?? quote);
      setStep({ kind: 'decide', check });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStep({ kind: 'write' });
    }
  };

  const send = async (check: ShowcaseWrongCheck, picked: ShowcaseWrongCase | null = choice) => {
    if (!picked) return;
    setError(null);
    setStep({ kind: 'sending', check });
    try {
      // The check moved the report to another part of the wiki page: it goes there.
      const moved = target.docPath && check.quote ? { quote: check.quote } : {};
      const outcome = await api.reportShowcaseWrong(mapId, {
        ...target,
        ...moved,
        wanted,
        case: picked,
        ...(picked === 'product'
          ? { title: title || undefined, files: check.files, reason: check.reason || undefined }
          : {
              proposedText: text,
              // The PR body names what the check read and why — and, against its verdict, that the reader overrode it.
              ...(target.docPath ? { files: check.files, reason: check.reason || undefined, checkVerdict: check.verdict } : {}),
            }),
      });
      setStep({ kind: 'done', outcome });
      onFiled();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStep(noAi ? { kind: 'write' } : { kind: 'decide', check });
    }
  };

  /** No AI: no check, no verdict — a ticket straight away (title drafted by the server from the reader's words). */
  const fileTicket = () => {
    if (!wanted.trim()) return;
    void send({ verdict: null, reason: '', title: '', proposedText: null, files: [] }, 'product');
  };
  const docChange = step.kind === 'done' && 'docChange' in step.outcome ? step.outcome.docChange : null;

  return (
    <>
    {row}
    <section className="mb-wrong-form" aria-label="This is wrong">
      {step.kind === 'done' ? (
        <>
          {docChange ? (
            <DocFixOutcome change={docChange} />
          ) : (
            <>
              <div style={{ color: GOOD, fontWeight: 600 }}>
                {step.outcome.case === 'product' ? `Ticket created: ${step.outcome.node.text}` : 'Sent to the owner as a text fix.'}
              </div>
              <div style={{ color: MUTED, marginTop: 4 }}>
                {step.outcome.case === 'product'
                  ? step.outcome.waitsForApproval
                    ? 'It waits for approval by someone the map trusts before work starts. Every reader sees “Change requested” here until it is done.'
                    : 'Every reader sees “Change requested” here until it is done.'
                  : 'The owner decides on it in the Review list; you see the outcome under this chapter.'}
              </div>
            </>
          )}
          <div style={{ marginTop: 10 }}>
            <button type="button" onClick={close} style={secondaryButton}>
              Close
            </button>
          </div>
        </>
      ) : (
        <>
          <label style={{ display: 'block', fontWeight: 600, color: INK, marginBottom: 6 }}>
            How should it be?
            <textarea
              value={wanted}
              onChange={(e) => setWanted(e.target.value)}
              rows={3}
              disabled={step.kind !== 'write'}
              placeholder="Say what you expected instead."
              style={field}
            />
          </label>
          {noAi && (step.kind === 'write' || step.kind === 'sending') ? (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <button type="button" onClick={fileTicket} disabled={!wanted.trim() || step.kind === 'sending'} style={primaryButton}>
                {step.kind === 'sending' ? 'Sending…' : 'Create ticket'}
              </button>
              <button type="button" onClick={close} disabled={step.kind === 'sending'} style={secondaryButton}>
                Cancel
              </button>
              <span style={{ color: FAINT }}>This map uses no AI: nothing checks the text against the code — it becomes a ticket.</span>
            </div>
          ) : step.kind === 'write' || step.kind === 'checking' ? (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <button type="button" onClick={runCheck} disabled={!wanted.trim() || step.kind === 'checking'} style={primaryButton}>
                {step.kind === 'checking' ? 'Checking against the code…' : 'Check against the code'}
              </button>
              <button type="button" onClick={close} style={secondaryButton}>
                Cancel
              </button>
            </div>
          ) : (
            <Decide
              check={step.check}
              choice={choice}
              setChoice={setChoice}
              title={title}
              setTitle={setTitle}
              text={text}
              setText={setText}
              sending={step.kind === 'sending'}
              onSend={() => void send(step.check)}
              onCancel={close}
              wiki={!!target.docPath}
            />
          )}
        </>
      )}
      {error && <div style={{ color: BAD, marginTop: 6 }}>{error}</div>}
    </section>
    </>
  );
}

function Decide(p: {
  check: ShowcaseWrongCheck;
  choice: ShowcaseWrongCase | null;
  setChoice: (c: ShowcaseWrongCase) => void;
  title: string;
  setTitle: (t: string) => void;
  text: string;
  setText: (t: string) => void;
  sending: boolean;
  onSend: () => void;
  onCancel: () => void;
  /** A wiki paragraph: the text case is a docs change, not a suggestion. */
  wiki?: boolean;
}) {
  const { check, choice } = p;
  const verdictLine =
    check.verdict === 'product'
      ? 'The text matches the code — what you want is a change to the product.'
      : check.verdict === 'text'
        ? 'The text does not match the code — the text needs fixing.'
        : null;
  return (
    <div>
      <div role="status" style={{ margin: '4px 0 8px', color: INK }}>
        {verdictLine && <div style={{ fontWeight: 600 }}>{verdictLine}</div>}
        {check.quote && (
          <blockquote aria-label="The part this is about" style={{ margin: '4px 0', padding: '2px 8px', borderLeft: `3px solid ${HAIRLINE}`, color: MUTED, whiteSpace: 'pre-wrap', maxHeight: 120, overflow: 'auto' }}>
            {check.quote}
          </blockquote>
        )}
        {check.reason && <div style={{ color: MUTED }}>{check.reason}</div>}
        {check.files.length > 0 && (
          <div style={{ color: FAINT, fontSize: 11.5, marginTop: 2 }}>
            Checked: {check.files.map((f, i) => (
              <span key={f}>
                {i > 0 && ', '}
                <code>{f}</code>
              </span>
            ))}
          </div>
        )}
      </div>
      <div role="radiogroup" aria-label="What should happen" style={{ display: 'flex', gap: 14, flexWrap: 'wrap', marginBottom: 8 }}>
        {(
          [
            ['product', 'Change the product'],
            ['text', 'Only the text'],
          ] as const
        ).map(([value, label]) => (
          <label key={value} style={{ display: 'flex', gap: 5, alignItems: 'center', cursor: 'pointer' }}>
            <input type="radio" name="mb-wrong-case" checked={choice === value} onChange={() => p.setChoice(value)} disabled={p.sending} />
            {label}
            {check.verdict === value && <span style={{ color: FAINT }}>(suggested)</span>}
          </label>
        ))}
      </div>
      {choice === 'product' && (
        <label style={{ display: 'block', color: MUTED, marginBottom: 8 }}>
          Ticket title
          <input value={p.title} onChange={(e) => p.setTitle(e.target.value)} disabled={p.sending} style={field} maxLength={200} />
        </label>
      )}
      {p.wiki && choice === 'text' && check.verdict === 'product' && (
        <div role="note" style={{ color: MUTED, marginBottom: 8 }}>
          You disagree with the check: your wording goes to the docs as a pull request that says so, and a person decides — it never merges on its own.
        </div>
      )}
      {choice === 'text' && (
        <label style={{ display: 'block', color: MUTED, marginBottom: 8 }}>
          New wording
          <textarea value={p.text} onChange={(e) => p.setText(e.target.value)} rows={4} disabled={p.sending} style={field} />
        </label>
      )}
      <div style={{ display: 'flex', gap: 8 }}>
        <button
          type="button"
          onClick={p.onSend}
          disabled={!choice || p.sending || (choice === 'product' ? !p.title.trim() : !p.text.trim())}
          style={primaryButton}
        >
          {p.sending ? 'Sending…' : choice === 'text' ? (p.wiki ? 'Fix the docs' : 'Suggest this wording') : 'Create ticket'}
        </button>
        <button type="button" onClick={p.onCancel} disabled={p.sending} style={secondaryButton}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** What became of a wiki text fix: merged, merging, a PR waiting (with why), or refused. */
function DocFixOutcome({ change }: { change: DocChange }) {
  const pr = change.pr ? (
    <a href={change.pr.url} target="_blank" rel="noreferrer" style={{ color: ACCENT }}>
      PR #{change.pr.number}
    </a>
  ) : null;
  const [color, head] =
    change.status === 'merged'
      ? [GOOD, 'Fixed in the docs — merged on its own.']
      : change.status === 'merging'
        ? [GOOD, 'Every check held — it merges once the repo lets it.']
        : change.status === 'refused'
          ? [BAD, 'Not proposed: the new wording holds something that may not go into the repo.']
          : [INK, 'Proposed as a pull request — it waits for a person.'];
  return (
    <>
      <div style={{ color, fontWeight: 600 }}>
        {head} {pr}
      </div>
      {change.reasons.length > 0 && (
        <ul style={{ color: MUTED, margin: '4px 0 0', paddingLeft: 18 }}>
          {change.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      )}
    </>
  );
}

/** "Change requested · #N" on a paragraph with an open ticket — every reader sees it until the ticket is done. */
export function ChangeRequestBadge({ request }: { request: ShowcaseChangeRequest }) {
  const label = changeRequestBadge(request);
  const title = `A reader asked for this change: ${request.ticket.text}`;
  return request.ticket.url ? (
    <a className="mb-change-badge" href={request.ticket.url} target="_blank" rel="noreferrer" title={title}>
      {label}
    </a>
  ) : (
    <span className="mb-change-badge" title={title}>
      {label}
    </span>
  );
}

/** "A fix is waiting · PR #N" on a wiki paragraph whose docs fix waits for a person — the PR, a link. */
export function WaitingFixBadge({ pr }: { pr: { number: number; url: string } }) {
  return (
    <a className="mb-change-badge" href={pr.url} target="_blank" rel="noreferrer" title="A docs fix of this paragraph waits for a person to merge it" data-testid="waiting-fix-badge">
      {waitingDocFixLabel(pr)}
    </a>
  );
}

export const SHOWCASE_WRONG_CSS = `
  .mb-wrong-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: -6px 0 12px; }
  .mb-wrong-link { border: none; background: none; padding: 0; font-size: 11.5px; color: ${FAINT}; cursor: pointer; font-family: inherit; }
  .mb-wrong-link:hover { color: ${ACCENT}; text-decoration: underline; }
  .mb-wrong-form { margin: 0 0 14px; padding: 10px 12px; font-size: 12.5px; background: ${RAISED}; border: 1px solid ${HAIRLINE}; border-left: 3px solid ${ACCENT}; border-radius: 8px; max-width: 860px; box-sizing: border-box; }
  .mb-change-badge { display: inline-block; padding: 1px 8px; font-size: 11.5px; font-weight: 600; color: #92400e; background: #fffbeb; border: 1px solid #fde68a; border-radius: 10px; text-decoration: none; }
`;

const field: React.CSSProperties = {
  display: 'block',
  width: '100%',
  boxSizing: 'border-box',
  marginTop: 4,
  padding: '6px 8px',
  fontSize: 12.5,
  fontFamily: 'inherit',
  fontWeight: 400,
  color: INK,
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 6,
  resize: 'vertical',
};

const secondaryButton: React.CSSProperties = {
  padding: '5px 12px',
  fontSize: 12,
  fontWeight: 600,
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 6,
  background: RAISED,
  color: INK,
  cursor: 'pointer',
  fontFamily: 'inherit',
};

const primaryButton: React.CSSProperties = { ...secondaryButton, border: `1px solid ${ACCENT}`, background: ACCENT, color: '#fff' };
