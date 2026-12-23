/**
 * Open questions on wiki pages in the Wiki tab (server
 * services/wikiQuestions.ts):
 *
 *   The note  — at the question on its page: who was asked and since when;
 *               for editors also the answer, what it changes on the page
 *               (WikiAnswerChange.tsx), and who could not answer.
 *   The pane  — "Questions on pages" under More, for editors: every question
 *               with the person asked, who can be changed there. A map admin
 *               sends the first collection off from here.
 *
 * Answering is in "Can you help?" (CanYouHelp.tsx).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { wikiQuestionKey, type WikiQuestion, type WikiQuestionList } from '@mindblown/core';
import * as api from './api.js';
import { AnswerChange, type AnswerChangeActions } from './WikiAnswerChange.js';

const INK = '#1e293b';
const MUTED = '#64748b';
const HAIRLINE = '#e2e8f0';
const ACCENT = '#4f46e5';
const DANGER = '#b91c1c';
const WARN = '#b45309';

const ANYONE = 'anyone who can edit this map';

function formatDay(iso: string | null): string {
  const d = new Date(iso ?? '');
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

/** The map's questions, re-read when somebody answers or the pages change; null until read. */
export function useWikiQuestions(mapId: string | null, on: boolean): { list: WikiQuestionList | null; reload: () => Promise<void> } {
  const [list, setList] = useState<WikiQuestionList | null>(null);
  const mapRef = useRef(mapId);
  mapRef.current = on ? mapId : null;
  const reload = useCallback(async () => {
    if (!mapId || !on) return;
    const next = await api.listWikiQuestions(mapId).catch(() => null);
    if (next && mapRef.current === mapId) setList(next);
  }, [mapId, on]);
  useEffect(() => {
    setList(null);
    void reload();
    const onPush = () => void reload();
    window.addEventListener('ws:wiki-questions', onPush);
    return () => window.removeEventListener('ws:wiki-questions', onPush);
  }, [reload]);
  return { list, reload };
}

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

/** A list item's own words, without the points and code under it. */
function itemText(node: HastNode): string {
  if (node.type === 'text') return node.value ?? '';
  if (node.tagName === 'img') return typeof node.properties?.alt === 'string' ? node.properties.alt : '';
  return (node.children ?? []).map((c) => (['ul', 'ol', 'pre'].includes(c.tagName ?? '') ? '' : itemText(c))).join('');
}

/** The question this list item is, on the page at `docPath`. */
export function questionOfItem(questions: readonly WikiQuestion[], docPath: string, node: unknown): WikiQuestion | null {
  const here = questions.filter((q) => q.docPath === docPath);
  if (here.length === 0 || !node) return null;
  const key = wikiQuestionKey(itemText(node as HastNode));
  return (key && here.find((q) => wikiQuestionKey(q.question.split('\n')[0]) === key)) || null;
}

function statusLine(q: WikiQuestion): string {
  const who = q.person?.name ?? ANYONE;
  switch (q.state) {
    case 'held':
      return `Not sent yet. It would go to ${who}.`;
    case 'waiting':
      return `Waits for its turn: ${who} has enough questions for now.`;
    case 'asked':
      return `Asked ${who}, since ${formatDay(q.askedAt)}.`;
    case 'answered':
      return `Answered${q.answer?.by ? ` by ${q.answer.by}` : ''}, ${formatDay(q.answeredAt)}${q.answer ? ':' : '.'}`;
  }
}

function QuestionStatus({ q }: { q: WikiQuestion }) {
  return (
    <>
      <span style={{ color: MUTED }}>{statusLine(q)}</span>
      {q.answer && <span style={{ whiteSpace: 'pre-wrap', color: INK }}> {q.answer.text}</span>}
      {q.earlier?.map((e) => (
        <span key={e.at} style={{ display: 'block', color: MUTED, whiteSpace: 'pre-wrap' }}>
          Earlier answer{e.by ? ` by ${e.by}` : ''}, {formatDay(e.at)}, to “{e.question}”: {e.text}
        </span>
      ))}
      {q.state !== 'answered' &&
        q.declines?.map((d) => (
          <span key={d.userId} style={{ display: 'block', color: q.needsPerson ? WARN : MUTED }}>
            {d.name} {d.kind === 'dont_know' ? "doesn't know" : 'says to ask somebody else'}
            {d.note ? `: ${d.note}` : '.'}
          </span>
        ))}
    </>
  );
}

/** An answer whose change to the page an editor approves, or makes by hand. */
export const needsEditor = (q: WikiQuestion): boolean => q.state === 'answered' && !!q.answer && (q.change?.state === 'ready' || q.change?.state === 'by_hand');

/** Under the question on its page. */
export function QuestionNote({ question: q, onManage, actions }: { question: WikiQuestion; onManage?: () => void; actions?: AnswerChangeActions }) {
  return (
    <div role="note" aria-label="Question status" data-testid="wiki-question-note" style={{ fontSize: 12, lineHeight: 1.5, margin: '2px 0 6px', paddingLeft: 8, borderLeft: `2px solid ${q.needsPerson || needsEditor(q) ? WARN : HAIRLINE}` }}>
      <QuestionStatus q={q} />
      {onManage && (q.state !== 'answered' || q.change?.unclear) && (
        <button type="button" onClick={onManage} style={{ ...linkStyle, marginLeft: 6 }}>
          {q.state === 'held' ? 'Review' : q.state === 'answered' ? 'Ask again' : 'Change person'}
        </button>
      )}
      {actions && <AnswerChange question={q} {...actions} />}
    </div>
  );
}

/** "Questions on pages": what is asked, of whom, and what came back. */
export function WikiQuestionsPane({
  mapId,
  list,
  isAdmin,
  pageTitle,
  onOpenDoc,
  onEditPage,
  noAi = false,
  onChanged,
  onBack,
}: {
  mapId: string;
  list: WikiQuestionList | null;
  isAdmin: boolean;
  pageTitle: (path: string) => string;
  onOpenDoc: (path: string) => void;
  onEditPage: (path: string) => void;
  noAi?: boolean;
  onChanged: () => Promise<void>;
  onBack: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    await onChanged();
    setBusy(false);
  };
  const items = list?.items ?? [];
  const toSend = items.filter((q) => q.state === 'held').length;
  const paths = [...new Set(items.map((q) => q.docPath))];
  return (
    <div style={{ maxWidth: 860, color: INK, fontSize: 13, lineHeight: 1.5 }}>
      <button type="button" onClick={onBack} style={{ ...linkStyle, marginBottom: 12 }}>
        ← Back to the page
      </button>
      <h1 style={{ fontSize: 22, margin: '0 0 8px' }}>Questions on pages</h1>
      <p style={{ color: MUTED, margin: '0 0 14px' }}>
        The list items under “To confirm”, “Open questions” or “Offene Fragen”. One person gets at most 3 at a time, in “Can you help?” and in their daily digest. The rest wait. An answer goes into its page once an editor approves the change.
      </p>
      {list && !list.sentAt && isAdmin && (
        <div role="status" style={{ padding: '10px 12px', marginBottom: 14, border: '1px solid #fde68a', borderRadius: 8, background: '#fffbeb' }}>
          {toSend > 0 ? (
            <>
              <strong>Nobody has been asked yet.</strong> Look through the questions and who would get them, then send them off. Later questions go out by themselves.
              <div style={{ marginTop: 8 }}>
                <button type="button" disabled={busy} onClick={() => void run(() => api.sendWikiQuestions(mapId))} style={{ padding: '5px 14px', fontSize: 12, fontWeight: 600, borderRadius: 6, border: 'none', background: ACCENT, color: '#fff', cursor: busy ? 'default' : 'pointer', opacity: busy ? 0.6 : 1 }}>
                  Send {toSend === 1 ? '1 question' : `${toSend} questions`}
                </button>
              </div>
            </>
          ) : (
            'No open question found on the pages yet. They are read again after every change and once a day.'
          )}
        </div>
      )}
      {error && (
        <div role="alert" style={{ color: DANGER, marginBottom: 10 }}>
          {error}
        </div>
      )}
      {list === null && <div style={{ color: MUTED }}>Loading…</div>}
      {list?.sentAt && items.length === 0 && <div style={{ color: MUTED }}>No open question on the pages.</div>}
      {paths.map((path) => (
        <section key={path} aria-label={pageTitle(path)} style={{ marginBottom: 18 }}>
          <button type="button" onClick={() => onOpenDoc(path)} title={path} style={{ ...linkStyle, fontSize: 14 }}>
            {pageTitle(path)}
          </button>
          <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {items
              .filter((q) => q.docPath === path)
              .map((q) => (
                <li key={q.id} data-testid="wiki-question-row" style={{ padding: '8px 0', borderTop: `1px solid ${HAIRLINE}` }}>
                  <div style={{ whiteSpace: 'pre-wrap' }}>{q.question}</div>
                  <div style={{ fontSize: 12 }}>
                    <QuestionStatus q={q} />
                    {q.why && q.person && q.state !== 'answered' && (
                      <span style={{ display: 'block', color: MUTED }}>
                        Suggested: {q.person.name} {q.why}.
                      </span>
                    )}
                  </div>
                  <AnswerChange question={q} mapId={mapId} pageTitle={pageTitle} onOpenDoc={onOpenDoc} onEditPage={onEditPage} noAi={noAi} onChanged={onChanged} />
                  {(q.state !== 'answered' || q.change?.unclear) && (
                    <label style={{ fontSize: 12, color: MUTED }}>
                      {q.state === 'answered' ? 'Ask again:' : 'Ask'}{' '}
                      <select
                        aria-label={`Who is asked: ${q.question.slice(0, 60)}`}
                        disabled={busy}
                        value={q.state === 'answered' ? 'choose' : (q.person?.userId ?? '')}
                        onChange={(e) => void run(() => api.setWikiQuestionPerson(mapId, q.id, e.target.value ? { to: e.target.value } : { anyone: true }))}
                        style={{ fontSize: 12, padding: '2px 4px', maxWidth: 260 }}
                      >
                        {q.state === 'answered' && (
                          <option value="choose" disabled>
                            Choose who
                          </option>
                        )}
                        <option value="">Anyone who can edit this map</option>
                        {list!.people
                          .filter((p) => p.userId === q.person?.userId || (!(q.hiddenFromReaders && p.permission === 'view') && !q.declines?.some((d) => d.userId === p.userId)))
                          .map((p) => (
                            <option key={p.userId} value={p.userId}>
                              {p.name}
                            </option>
                          ))}
                      </select>
                    </label>
                  )}
                </li>
              ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

const linkStyle: React.CSSProperties = { border: 'none', background: 'none', padding: 0, fontSize: 12, fontWeight: 600, color: ACCENT, cursor: 'pointer', fontFamily: 'inherit' };
