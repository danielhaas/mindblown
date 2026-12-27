/**
 * "Can you help?" in the wiki sidebar (Onboarding 3/6): the open asks of
 * this map routed to the signed-in user, plus the ones open to anyone on the
 * map. Each one shows its context (ticket, wiki page, proposal) and an
 * answer box; the answer goes through the same route as the Questions card
 * (`answer_ask` semantics — «Decision (name, date)» on the ticket and node,
 * where the fleet picks it up), recorded with the person's own name.
 * Then the questions from wiki pages asked of this person (WikiQuestions.tsx):
 * those have a route of their own, and "I don't know" is an answer too.
 * Renders nothing when there is nothing to help with.
 */
import { useEffect, useState, type ReactNode } from 'react';
import type { AskHelpItem, WikiQuestionForMe } from '@mindblown/core';
import * as api from './api.js';
import { AskCheckNote } from './AskCheckNote.js';
import { CORRECTION_FILED, filesCorrection, ReviewAnswer, ReviewBlocks } from './ReviewCard.js';
import { StepLines } from './StepLines.js';
import { useMindmapStore } from './store.js';

const INK = '#1e293b';
const MUTED = '#64748b';
const HAIRLINE = '#e2e8f0';
const ACCENT = '#4f46e5';
const HELP = '#7c3aed';

export function CanYouHelp({
  mapId,
  onOpenDoc,
  onCount,
}: {
  mapId: string;
  onOpenDoc: (path: string) => void;
  /** How many still wait for an answer (the sidebar's closed "More" line shows it). */
  onCount?: (n: number) => void;
}) {
  const asksRev = useMindmapStore((s) => s.asksRev);
  const [items, setItems] = useState<AskHelpItem[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  /** What an answer did, per ask id — the item leaves the list on the next read. */
  const [done, setDone] = useState<Record<string, ReactNode>>({});
  useEffect(() => {
    let live = true;
    api
      .fetchAsksForMe(mapId)
      .then((r) => live && setItems(r.items))
      // A side panel: a failed read shows nothing rather than an error over the wiki.
      .catch(() => live && setItems([]));
    return () => {
      live = false;
    };
  }, [mapId, asksRev]);

  const [questions, setQuestions] = useState<WikiQuestionForMe[]>([]);
  useEffect(() => {
    let live = true;
    const load = () =>
      void api
        .listWikiQuestionsForMe(mapId)
        .then((r) => live && setQuestions(r.items))
        .catch(() => live && setQuestions([]));
    load();
    window.addEventListener('ws:wiki-questions', load);
    return () => {
      live = false;
      window.removeEventListener('ws:wiki-questions', load);
    };
  }, [mapId]);

  const waiting = items.filter((i) => !done[i.askId]).length + questions.filter((q) => !done[q.id]).length;
  useEffect(() => {
    onCount?.(waiting);
  }, [onCount, waiting]);

  const answered = Object.keys(done);
  if (items.length === 0 && questions.length === 0 && answered.length === 0) return null;
  return (
    <nav aria-label="Can you help?" data-testid="can-you-help" style={{ padding: '6px 0 8px', borderBottom: `1px solid ${HAIRLINE}` }}>
      <div style={{ padding: '8px 14px 2px', fontSize: 11, fontWeight: 600, color: HELP }}>
        Can you help?{waiting > 0 ? ` (${waiting})` : ''}
      </div>
      {items.map((i) =>
        done[i.askId] ? null : (
          <HelpEntry
            key={i.askId}
            item={i}
            mapId={mapId}
            open={open === i.askId}
            onToggle={() => setOpen(open === i.askId ? null : i.askId)}
            onOpenDoc={onOpenDoc}
            onDone={(msg) => setDone((d) => ({ ...d, [i.askId]: msg }))}
            onFiled={(msg) => {
              // A corrected review comes back once its ticket is done: closed, not done.
              setDone((d) => ({ ...d, [`${i.askId}|corrected`]: msg }));
              setOpen(null);
            }}
          />
        ),
      )}
      {questions.map((q) =>
        done[q.id] ? null : (
          <QuestionEntry
            key={q.id}
            question={q}
            open={open === q.id}
            onToggle={() => setOpen(open === q.id ? null : q.id)}
            onOpenDoc={onOpenDoc}
            onDone={(msg) => setDone((d) => ({ ...d, [q.id]: msg }))}
          />
        ),
      )}
      {answered.map((id) => (
        <div key={id} role="status" style={{ padding: '4px 14px', fontSize: 12, color: '#047857' }}>
          {done[id]}
        </div>
      ))}
    </nav>
  );
}

function HelpEntry({
  item: i,
  mapId,
  open,
  onToggle,
  onOpenDoc,
  onDone,
  onFiled,
}: {
  item: AskHelpItem;
  mapId: string;
  open: boolean;
  onToggle: () => void;
  onOpenDoc: (path: string) => void;
  onDone: (msg: string) => void;
  /** A review's correction was filed (Delegate 3/3). */
  onFiled: (msg: string) => void;
}) {
  const selectNode = useMindmapStore((s) => s.selectNode);
  const setActiveView = useMindmapStore((s) => s.setActiveView);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = i.title?.trim() || i.question.slice(0, 80);
  const showNode = (id: string) => {
    selectNode(id);
    setActiveView('mindmap');
  };

  async function send(answer = text) {
    const decision = answer.trim();
    if (!decision) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.answerAsk(mapId, i.askId, { action: 'answered', decision });
      if (r.alreadyResolved !== undefined) {
        onDone(`Already resolved: ${r.alreadyResolved}. Nothing was written.`);
        return;
      }
      if (filesCorrection(i, { action: 'answered', decision })) {
        if (!r.ok) throw new Error(r.ask.writes.find((w) => w.error)?.error ?? 'The correction was not filed');
        onFiled(`${label.slice(0, 50)}: ${CORRECTION_FILED}`);
        return;
      }
      onDone(`Thanks — answered${r.ask.answeredBy ? ` as ${r.ask.answeredBy}` : ''}: “${label.slice(0, 50)}”`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not send the answer');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ padding: '2px 14px 4px' }}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        style={{ display: 'block', width: '100%', textAlign: 'left', border: 'none', background: 'none', padding: '3px 0', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13, color: INK }}
      >
        <span style={{ fontSize: 11, color: i.forMe ? HELP : MUTED, fontWeight: 600, marginRight: 6 }}>{i.forMe ? 'For you' : 'Anyone'}</span>
        {label}
        {i.urgent && <span style={{ marginLeft: 6, fontSize: 11, color: '#b91c1c' }}>urgent</span>}
      </button>
      {open && (
        <div style={{ fontSize: 12, color: INK, lineHeight: 1.5, padding: '4px 0 6px' }}>
          <div style={{ color: MUTED }}>{i.askedBy ? `${i.askedBy} asks:` : 'The team asks:'}</div>
          {i.step && <StepLines step={i.step} mapId={mapId} askId={i.askId} />}
          {i.review ? <ReviewBlocks review={i.review} /> : !i.step && <div style={{ whiteSpace: 'pre-wrap', margin: '2px 0 4px' }}>{i.question}</div>}
          {i.check && <AskCheckNote check={i.check} />}
          {!i.forMe && i.whoKnows && <div style={{ color: MUTED }}>Who knows: {i.whoKnows}</div>}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', margin: '2px 0 6px' }}>
            {i.context.ticketUrl && (
              <a href={i.context.ticketUrl} target="_blank" rel="noreferrer" style={{ color: ACCENT }}>
                Ticket {i.context.ticketLabel ?? ''}
              </a>
            )}
            {!i.context.ticketUrl && i.context.nodeId && (
              <button type="button" onClick={() => showNode(i.context.nodeId!)} style={linkStyle}>
                Ticket {i.context.nodeTitle ? `“${i.context.nodeTitle.slice(0, 40)}”` : ''}
              </button>
            )}
            {i.context.docPath && (
              <button type="button" onClick={() => onOpenDoc(i.context.docPath!)} style={linkStyle}>
                Page {i.context.docPath}
              </button>
            )}
            {i.context.proposalId && (
              <button type="button" onClick={() => showNode(i.context.proposalId!)} style={linkStyle}>
                Proposal {i.context.proposalTitle ? `“${i.context.proposalTitle.slice(0, 40)}”` : ''}
              </button>
            )}
          </div>
          {error && <div style={{ color: '#b91c1c' }}>{error}</div>}
          {i.review ? (
            <ReviewAnswer busy={busy} onAnswer={(d) => void send(d)} />
          ) : (
            <>
              {i.options.length > 0 && (
                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginBottom: 4 }}>
                  {i.options.map((o) => (
                    <button
                      key={o}
                      type="button"
                      onClick={() => setText(o)}
                      aria-pressed={text === o}
                      style={{ fontSize: 11, padding: '1px 8px', borderRadius: 10, border: `1px solid ${text === o ? ACCENT : HAIRLINE}`, background: '#fff', color: INK, cursor: 'pointer' }}
                    >
                      {o}
                    </button>
                  ))}
                </div>
              )}
              <textarea
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => e.stopPropagation()}
                aria-label="Your answer"
                placeholder="Your answer…"
                rows={3}
                style={{ width: '100%', boxSizing: 'border-box', fontSize: 12, padding: 6, border: `1px solid ${HAIRLINE}`, borderRadius: 6, fontFamily: 'inherit' }}
              />
              <button
                type="button"
                disabled={busy || !text.trim()}
                onClick={() => void send()}
                style={{ marginTop: 4, padding: '4px 12px', fontSize: 12, fontWeight: 600, borderRadius: 6, border: `1px solid ${ACCENT}`, background: ACCENT, color: '#fff', cursor: busy || !text.trim() ? 'default' : 'pointer', opacity: busy || !text.trim() ? 0.6 : 1 }}
              >
                {busy ? 'Sending…' : 'Answer'}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** A question from a wiki page. */
function QuestionEntry({
  question: q,
  open,
  onToggle,
  onOpenDoc,
  onDone,
}: {
  question: WikiQuestionForMe;
  open: boolean;
  onToggle: () => void;
  onOpenDoc: (path: string) => void;
  onDone: (msg: ReactNode) => void;
}) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = q.question.split('\n')[0].slice(0, 80);

  async function send(action: 'answered' | 'dont_know' | 'ask_else') {
    setBusy(true);
    setError(null);
    try {
      await api.answerWikiQuestion(q.mapId, q.id, { action, text: text.trim() || undefined, question: q.question });
      onDone(
        action === 'answered' ? (
          <>
            Thanks, answered: “{label.slice(0, 50)}”. The page changes once an editor approves it.{' '}
            <button type="button" onClick={() => onOpenDoc(q.docPath)} style={linkStyle}>
              See the change on the page
            </button>
          </>
        ) : (
          'Thanks. The editors of this map will ask somebody else.'
        ),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not send the answer');
      setBusy(false);
    }
  }

  return (
    <div style={{ padding: '2px 14px 4px' }} data-testid="wiki-question-entry">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        style={{ display: 'block', width: '100%', textAlign: 'left', border: 'none', background: 'none', padding: '3px 0', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13, color: INK }}
      >
        <span style={{ fontSize: 11, color: q.forMe ? HELP : MUTED, fontWeight: 600, marginRight: 6 }}>{q.forMe ? 'For you' : 'Anyone'}</span>
        {label}
      </button>
      {open && (
        <div style={{ fontSize: 12, color: INK, lineHeight: 1.5, padding: '4px 0 6px' }}>
          <div style={{ whiteSpace: 'pre-wrap', margin: '2px 0 4px' }}>{q.question}</div>
          <div style={{ color: MUTED, marginBottom: 6 }}>
            <button type="button" onClick={() => onOpenDoc(q.docPath)} style={linkStyle}>
              Page {q.docPath}
            </button>
            , section “{q.section}”
          </div>
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => e.stopPropagation()}
            aria-label="Your answer"
            placeholder="Your answer, or whom to ask instead…"
            rows={3}
            maxLength={4000}
            style={{ width: '100%', boxSizing: 'border-box', fontSize: 12, padding: 6, border: `1px solid ${HAIRLINE}`, borderRadius: 6, fontFamily: 'inherit' }}
          />
          {error && <div style={{ color: '#b91c1c' }}>{error}</div>}
          <div style={{ display: 'flex', gap: 10, alignItems: 'baseline', flexWrap: 'wrap', marginTop: 4 }}>
            <button
              type="button"
              disabled={busy || !text.trim()}
              onClick={() => void send('answered')}
              style={{ padding: '4px 12px', fontSize: 12, fontWeight: 600, borderRadius: 6, border: `1px solid ${ACCENT}`, background: ACCENT, color: '#fff', cursor: busy || !text.trim() ? 'default' : 'pointer', opacity: busy || !text.trim() ? 0.6 : 1 }}
            >
              {busy ? 'Sending…' : 'Answer'}
            </button>
            <button type="button" disabled={busy} onClick={() => void send('dont_know')} style={linkStyle}>
              I don’t know
            </button>
            <button type="button" disabled={busy} onClick={() => void send('ask_else')} style={linkStyle}>
              Ask somebody else
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

const linkStyle: React.CSSProperties = { border: 'none', background: 'none', padding: 0, color: ACCENT, cursor: 'pointer', fontSize: 12, fontFamily: 'inherit' };
