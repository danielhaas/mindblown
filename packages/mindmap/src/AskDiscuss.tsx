/**
 * Discuss (Questions 6): one question — or one to-do (Questions 9) — talked
 * through with the AI, under its card or row. The server seeds the conversation with the question, its last check
 * and its ticket; the AI looks things up (map, PR, repo, docs) and may ask
 * the fleet's check pass to look again at what needs a host. It ends with a
 * proposed answer: Confirm sends it as the person's answer (the card's own
 * answer path) — nothing is recorded before that.
 * The conversation itself (Discussion) also runs Discuss on a PR (Questions
 * 10, QuestionDeck.tsx), whose proposal is Merge or Leave it.
 */
import React, { useEffect, useRef, useState } from 'react';
import { discussAnswerInput, discussProposalText, isPersonStepAsk } from '@mindblown/core';
import type { AskAnswerInput, AskDiscussProposal, AskRecheck } from '@mindblown/core';
import * as api from './api.js';
import type { DiscussTurn } from './api.js';

/** What a looked-up tool is called on the screen. */
const LOOKS: Record<string, string> = {
  get_map: 'the map',
  search_nodes: 'the map',
  semantic_search: 'the map',
  read_repo_file: 'a repo file',
  search_repo: 'the repo',
  list_docs: 'the docs',
  read_doc: 'the docs',
  read_attachment: 'an attachment',
  pr_summary: 'the PR',
  list_decisions: 'earlier decisions',
};

export function lookLabel(name: string, args: Record<string, unknown>): string | null {
  if (name === 'propose_answer' || name === 'request_recheck') return null;
  const what = LOOKS[name] ?? name;
  const path = typeof args.path === 'string' ? ` ${args.path}` : typeof args.query === 'string' ? ` “${args.query}”` : '';
  return `Looked at ${what}${path}`;
}

/** An empty reply (a failed turn) is dropped and the person's messages around it joined: user and AI take turns. */
export function withoutGaps(turns: DiscussTurn[]): DiscussTurn[] {
  const out: DiscussTurn[] = [];
  for (const t of turns) {
    if (t.role === 'assistant' && !t.content && !t.toolCalls?.some((c) => c.result !== undefined)) continue;
    const last = out[out.length - 1];
    if (last && last.role === 'user' && t.role === 'user') out[out.length - 1] = { ...last, content: `${last.content}\n\n${t.content}` };
    else out.push(t);
  }
  return out;
}

export function AskDiscussion({
  mapId,
  askId,
  by,
  busy,
  onConfirm,
}: {
  mapId: string;
  askId: string;
  by: string;
  /** The card is recording an answer. */
  busy: boolean;
  onConfirm: (input: AskAnswerInput, said: string) => void;
}) {
  const todo = isPersonStepAsk({ id: askId });
  return (
    <Discussion<AskDiscussProposal>
      key={`${mapId}|${askId}`}
      start={(history, signal) => api.discussAsk(mapId, askId, history, signal)}
      opening={`Let us talk this ${todo ? 'to-do' : 'question'} through.`}
      intro={`Talk it through with Claude — it can look at the map, the PR and the repo. ${todo ? 'Nothing changes until you confirm.' : 'Nothing is answered until you confirm.'}`}
      placeholder={todo ? 'What is left? / Could the fleet do it? / Rewrite it as …' : 'Are you sure? / Draft the message to … / Rewrite it as …'}
      recheckAfter={todo ? 'open Discuss again later for what it found.' : 'its new check shows on this question.'}
      proposal={(proposal, clear) => (
        <>
          <div style={{ fontSize: 12, color: '#64748b' }}>Proposed answer</div>
          <div style={{ fontWeight: 700, fontSize: 15 }}>{discussProposalText(proposal)}</div>
          <div style={{ fontSize: 13, marginTop: 4 }}>{proposal.why}</div>
          <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
            <button disabled={busy} style={{ ...btn, ...primary }} onClick={() => onConfirm(discussAnswerInput(proposal, by), discussProposalText(proposal))}>
              {busy ? 'Recording…' : 'Confirm'}
            </button>
            <button disabled={busy} style={{ ...btn, ...plain }} onClick={clear}>
              Not yet
            </button>
          </div>
        </>
      )}
    />
  );
}

/** What a Discuss stream sends: the chat's events, a proposal of its own kind, and (for an ask) a re-check. */
export type DiscussStreamEvent<P> =
  | Exclude<api.DiscussEvent, { type: 'proposal' }>
  | { type: 'proposal'; proposal: P };

/**
 * The conversation under a card or row: the AI opens, the person replies,
 * a proposal shows with what `proposal` renders. Mounted anew per subject.
 */
export function Discussion<P>({
  start,
  opening,
  intro,
  placeholder,
  recheckAfter = '',
  proposal: renderProposal,
}: {
  start: (history: DiscussTurn[], signal: AbortSignal) => AsyncGenerator<DiscussStreamEvent<P>>;
  /** Stands in for the person's first turn, which they did not type. */
  opening: string;
  intro: string;
  placeholder: string;
  recheckAfter?: string;
  proposal: (p: P, clear: () => void) => React.ReactNode;
}) {
  const [turns, setTurns] = useState<DiscussTurn[]>([]);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [proposal, setProposal] = useState<P | null>(null);
  const [rechecks, setRechecks] = useState<AskRecheck[]>([]);
  const abort = useRef<AbortController | null>(null);
  const end = useRef<HTMLDivElement | null>(null);

  async function run(history: DiscussTurn[]) {
    abort.current?.abort();
    const ctrl = new AbortController();
    abort.current = ctrl;
    setRunning(true);
    setError(null);
    const reply: DiscussTurn = { role: 'assistant', content: '', toolCalls: [] };
    const show = () => setTurns([...history, { ...reply, toolCalls: [...(reply.toolCalls ?? [])] }]);
    show();
    try {
      for await (const ev of start(history, ctrl.signal)) {
        if (ev.type === 'delta') reply.content += ev.content;
        else if (ev.type === 'tool_call') reply.toolCalls!.push({ id: ev.id, name: ev.name, args: ev.args ?? {} });
        else if (ev.type === 'tool_result') {
          const c = reply.toolCalls!.find((t) => t.id === ev.id);
          if (c) c.result = ev.result;
        } else if (ev.type === 'proposal') setProposal(ev.proposal);
        else if (ev.type === 'recheck') setRechecks((r) => [...r, ev.recheck]);
        else if (ev.type === 'step_limit') reply.content += reply.content ? '\n\n(I ran out of steps — ask me to go on.)' : '(I ran out of steps — ask me to go on.)';
        else if (ev.type === 'error') setError(ev.message);
        show();
      }
    } catch (e) {
      if (!ctrl.signal.aborted) setError(e instanceof Error ? e.message : 'failed');
    } finally {
      if (abort.current === ctrl) {
        abort.current = null;
        setRunning(false);
      }
    }
  }

  // The AI opens with its take on the question.
  useEffect(() => {
    void run([]);
    return () => abort.current?.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per subject: the caller keys it
  }, []);
  // Block body: Chrome's scrollIntoView now returns a Promise, and an effect's return value is its cleanup.
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: 'nearest' });
  }, [turns, proposal]);

  function say() {
    const text = draft.trim();
    if (!text || running) return;
    setDraft('');
    setProposal(null);
    // The AI's opening came from a turn the person did not type: the server's opening line stands in for it.
    const history = turns[0]?.role === 'assistant' ? [{ role: 'user' as const, content: opening }, ...turns] : turns;
    void run(withoutGaps([...history, { role: 'user', content: text }]));
  }

  return (
    <div data-testid="question-discuss" style={{ marginTop: 12, borderTop: '1px solid #e2e8f0', paddingTop: 12 }}>
      <div style={{ fontSize: 12, color: '#64748b', marginBottom: 8 }}>{intro}</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {turns.map((t, i) => (
          <div key={i} data-testid={`discuss-${t.role}`} style={t.role === 'user' ? bubbleMine : bubbleAi}>
            {t.toolCalls
              ?.map((c) => lookLabel(c.name, c.args))
              .filter((l): l is string => !!l)
              .map((l, j) => (
                <div key={j} style={{ fontSize: 12, color: '#64748b' }}>
                  {l}
                </div>
              ))}
            {t.content && <div style={{ whiteSpace: 'pre-wrap' }}>{t.content}</div>}
          </div>
        ))}
        {running && !turns.at(-1)?.content && (
          <div style={{ fontSize: 13, color: '#64748b' }} role="status">
            Thinking…
          </div>
        )}
      </div>
      {rechecks.map((r, i) => (
        <div key={i} data-testid="discuss-recheck" role="status" style={{ marginTop: 8, fontSize: 13, color: '#1e40af', background: '#eff6ff', borderRadius: 8, padding: '6px 10px' }}>
          Asked the fleet's check pass to look again: {r.question} — {recheckAfter}
        </div>
      ))}
      {proposal && (
        <div data-testid="discuss-proposal" style={{ marginTop: 10, padding: '10px 12px', borderRadius: 8, border: '1px solid #a5b4fc', background: '#eef2ff' }}>
          {renderProposal(proposal, () => setProposal(null))}
        </div>
      )}
      {error && (
        <div role="alert" style={{ marginTop: 8, fontSize: 13, color: '#b91c1c' }}>
          {error}
        </div>
      )}
      <div ref={end} style={{ display: 'flex', gap: 8, marginTop: 10 }}>
        <textarea
          aria-label="Your message"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              say();
            }
          }}
          placeholder={placeholder}
          rows={2}
          style={{ flex: 1, minWidth: 0, boxSizing: 'border-box', fontSize: 16, fontFamily: 'inherit', padding: 8, border: '1px solid #cbd5e1', borderRadius: 8 }}
        />
        <button disabled={running || !draft.trim()} style={{ ...btn, ...primary, flex: '0 0 auto', opacity: running || !draft.trim() ? 0.5 : 1 }} onClick={say}>
          Send
        </button>
      </div>
    </div>
  );
}

const bubbleAi: React.CSSProperties = { alignSelf: 'flex-start', maxWidth: '92%', background: '#f1f5f9', borderRadius: 10, padding: '8px 10px', fontSize: 14, lineHeight: 1.45, color: '#0f172a' };
const bubbleMine: React.CSSProperties = { ...bubbleAi, alignSelf: 'flex-end', background: '#e0e7ff' };
const btn: React.CSSProperties = { flex: 1, minHeight: 44, padding: '6px 14px', borderRadius: 10, fontSize: 15, fontWeight: 600, fontFamily: 'inherit', cursor: 'pointer' };
const primary: React.CSSProperties = { border: '1px solid #4f46e5', background: '#4f46e5', color: '#fff' };
const plain: React.CSSProperties = { border: '1px solid #cbd5e1', background: '#fff', color: '#334155' };
