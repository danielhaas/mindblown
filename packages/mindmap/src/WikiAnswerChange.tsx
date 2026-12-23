/**
 * What an answer changes on its wiki page (core wikiAnswers.ts), at the
 * question on the page and under "Questions on pages": a short before/after
 * an editor approves, edits or drops. Without a draft the question and the
 * answer stand side by side, with "Edit page". The person who answered sees
 * the change too, without the buttons.
 */
import { useState } from 'react';
import type { WikiQuestion } from '@mindblown/core';
import * as api from './api.js';
import { restoreLineEndings } from './docs.js';
import { hideLineBreaks, withLineBreaks } from './lineBreaks.js';

const INK = '#1e293b';
const MUTED = '#64748b';
const HAIRLINE = '#e2e8f0';
const ACCENT = '#4f46e5';
const DANGER = '#b91c1c';

export interface AnswerChangeActions {
  mapId: string;
  /** This map uses no AI: there is nothing to draft with. */
  noAi: boolean;
  pageTitle: (path: string) => string;
  onOpenDoc: (path: string) => void;
  onEditPage: (path: string) => void;
  onChanged: () => Promise<void>;
}

export function AnswerChange({ question: q, mapId, noAi, pageTitle, onOpenDoc, onEditPage, onChanged }: AnswerChangeActions & { question: WikiQuestion }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** What the editor writes, on the draft it was begun from. */
  const [edit, setEdit] = useState<{ changeId: string; source: string; draft: string } | null>(null);
  const change = q.change ?? null;
  const editor = !!q.answer;
  if (q.state !== 'answered' || (!change && !editor)) return null;

  const decide = async (input: Parameters<typeof api.decideWikiAnswer>[2]) => {
    setBusy(true);
    setError(null);
    try {
      await api.decideWikiAnswer(mapId, q.id, input);
      setEdit(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    await onChanged();
    setBusy(false);
  };
  const button = (label: string, onClick: () => void, main = false, off = busy) => (
    <button
      type="button"
      disabled={off}
      onClick={onClick}
      style={{ padding: '3px 12px', fontSize: 12, fontWeight: 600, fontFamily: 'inherit', borderRadius: 6, border: `1px solid ${main ? ACCENT : HAIRLINE}`, background: main ? ACCENT : '#fff', color: main ? '#fff' : INK, cursor: off ? 'default' : 'pointer', opacity: off ? 0.6 : 1 }}
    >
      {label}
    </button>
  );
  const row = (children: React.ReactNode) => <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 6 }}>{children}</div>;
  const byHand = editor && (
    <>
      {button('Edit page', () => onEditPage(q.docPath), change?.state === 'by_hand')}
      {!noAi && button(change ? 'Draft again' : 'Draft the change', () => void decide({ action: 'redraft' }))}
    </>
  );

  /** The page moved on while the editor was writing: their text is not lost, and not saved over the new one. */
  const outdatedEdit = edit !== null && edit.changeId !== change?.id;

  const body = () => {
    if (!change) return row(byHand);
    switch (change.state) {
      case 'drafting':
        return <div role="status">The change to the page is being drafted…</div>;
      case 'saving':
        return <div role="status">The change is being saved…</div>;
      case 'saved':
        return (
          <div role="status">
            {change.reason ? `The change is approved, not live yet: ${change.reason}.` : 'The change is live.'}{' '}
            {change.pr && change.reason && (
              <a href={change.pr.url} target="_blank" rel="noreferrer" style={{ color: ACCENT }}>
                View change
              </a>
            )}
          </div>
        );
      case 'dropped':
        return (
          <>
            <div>The change was dropped, the page is as it was. {change.reason}</div>
            {row(byHand)}
          </>
        );
      case 'by_hand':
        return (
          <>
            <div>{change.reason}</div>
            {q.answer && (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10, marginTop: 6 }}>
                <Side title="Question" text={q.question} />
                <Side title={`Answer${q.answer.by ? ` by ${q.answer.by}` : ''}`} text={q.answer.text} />
              </div>
            )}
            {row(byHand)}
          </>
        );
      case 'ready':
        return (
          <>
            <div style={{ color: MUTED }}>{editor ? 'This changes on the page:' : 'This changes on the page once an editor approves it:'}</div>
            <Lines lines={change.lines} />
            {change.already && <div>The page says it already: “{change.already}”. Only the question goes.</div>}
            {!!change.elsewhere?.length && (
              <div role="note">
                The old value also stands on{' '}
                {change.elsewhere.map((path, i) => (
                  <span key={path}>
                    {i > 0 && ', '}
                    <button type="button" title={path} onClick={() => onOpenDoc(path)} style={linkStyle}>
                      {pageTitle(path)}
                    </button>
                  </span>
                ))}
                . That is not changed.
              </div>
            )}
            {editor &&
              !edit &&
              row(
                <>
                  {button('Approve', () => void decide({ action: 'approve', changeId: change.id }), true)}
                  {change.text !== undefined && button('Edit', () => setEdit({ changeId: change.id, source: change.text!, draft: hideLineBreaks(change.text!.replace(/\r\n/g, '\n')) }))}
                  {button('Drop', () => void decide({ action: 'drop', changeId: change.id }))}
                </>,
              )}
          </>
        );
    }
  };

  return (
    <div role="group" aria-label="Change to the page" data-testid="wiki-answer-change" onKeyDown={(e) => e.stopPropagation()} style={{ margin: '6px 0', padding: '8px 10px', border: `1px solid ${HAIRLINE}`, borderRadius: 8, background: '#fff', color: INK, fontSize: 12, lineHeight: 1.5 }}>
      {body()}
      {edit && (
        <div style={{ marginTop: 6 }}>
          {outdatedEdit && <div role="alert" style={{ color: DANGER }}>The page changed while you were writing. Copy what you need from your text, then edit the new draft.</div>}
          <textarea
            aria-label="New text of the page"
            value={edit.draft}
            readOnly={outdatedEdit}
            disabled={busy}
            onChange={(e) => setEdit({ ...edit, draft: e.target.value })}
            rows={14}
            style={{ display: 'block', width: '100%', boxSizing: 'border-box', padding: 8, border: `1px solid ${HAIRLINE}`, borderRadius: 6, fontFamily: 'Menlo, Monaco, monospace', fontSize: 12, lineHeight: 1.5, color: INK, resize: 'vertical' }}
          />
          {row(
            <>
              {!outdatedEdit &&
                button(
                  'Approve',
                  () => void decide({ action: 'approve', changeId: edit.changeId, text: restoreLineEndings(edit.source, withLineBreaks(edit.source.replace(/\r\n/g, '\n'), edit.draft)) }),
                  true,
                  busy || !edit.draft.trim(),
                )}
              {button(outdatedEdit ? 'Close my text' : 'Cancel', () => setEdit(null))}
            </>,
          )}
        </div>
      )}
      {error && (
        <div role="alert" style={{ marginTop: 6, color: DANGER }}>
          {error}
        </div>
      )}
    </div>
  );
}

function Side({ title, text }: { title: string; text: string }) {
  return (
    <div>
      <div style={{ color: MUTED, fontWeight: 600 }}>{title}</div>
      <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</div>
    </div>
  );
}

const lineStyle: React.CSSProperties = { display: 'block', padding: '1px 6px', textDecoration: 'none', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' };

function Lines({ lines }: { lines: NonNullable<WikiQuestion['change']>['lines'] }) {
  return (
    <div style={{ margin: '4px 0', fontFamily: 'Menlo, Monaco, monospace', fontSize: 11.5 }}>
      {lines.map((l, i) => (
        <div key={i} style={{ marginBottom: 2 }}>
          {l.before !== null && <del style={{ ...lineStyle, background: '#fef2f2', color: '#991b1b' }}>− {l.before}</del>}
          {l.after !== null && <ins style={{ ...lineStyle, background: '#f0fdf4', color: '#166534' }}>+ {l.after}</ins>}
        </div>
      ))}
    </div>
  );
}

const linkStyle: React.CSSProperties = { border: 'none', background: 'none', padding: 0, fontSize: 12, color: ACCENT, cursor: 'pointer', fontFamily: 'inherit' };
