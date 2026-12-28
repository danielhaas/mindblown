/**
 * Questions one at a time (Questions 5) — `/?questions`, for one map, a
 * fleet or everything the viewer can answer (questions.ts). The inbox of
 * the Questions card as a deck: the question, the recommendation of its
 * last check with the reason, and big buttons.
 *
 *   Yes      takes the recommendation, as shown on the button
 *   Other…   another option, or free text
 *   Later    defers it
 *   Discuss  talks it through with Claude under the card (AskDiscuss.tsx); its
 *            proposed answer is recorded only on Confirm. A fleet-level
 *            question (no map) opens its ticket instead
 *
 * Every answer is an answer_ask (POST …/asks/:id/answer) in the viewer's
 * name; the next question slides in once it is recorded. Questions grouped
 * per map, in the order list_asks gives. Moot ones are not asked, only
 * listed: a check's verdict is a suggestion, they stay open on the card.
 *
 * Below the questions: "Your to-dos", the steps only a person can do, per
 * map, with Done, Later (Questions 8), Discuss (Questions 9) and Hand to…
 * (Delegate 1/3) — a handed step moves to the folded "Waiting on others"
 * until its person did it, or it is taken back. They never count as questions, but
 * the line above the counter names them — the page is not empty while they wait.
 * Each says "Your step" and "Done means" (Questions 11, StepLines.tsx), an AI
 * draft marked, with Edit.
 * A step whose predecessor ticket is open (Delegate 2/3) is not due yet: it
 * sits in the folded "Not yet (N)", "waiting for: <ticket>", outside every
 * count, and comes back to "Your to-dos" once that ticket is done.
 * "For a session (N)", folded below them: tickets whose work an agent
 * session can do and the fleet cannot (ssh to a host, a signed-in browser) —
 * nobody's to-do, listed so that they are not forgotten.
 * A review step (Delegate 3/3) shows ReviewCard.tsx instead of its text and
 * takes Confirm or Correct…; a corrected one waits under "Not yet" too.
 *
 * Above everything (Questions 10): "To merge (N)", the fleet PRs that wait on
 * a person (prs_waiting) — why it waits, CI, the newest review's risk and
 * summary, how long, a standing approval or a note hold. Merge (only for who
 * may: edit and the trusted list) is merge_pr at the head the row shows —
 * while CI runs, "merge when CI passes"; a refusal stays on the row. Open PR,
 * and Discuss: Claude on what changed and what could break, proposing Merge
 * or Leave it — Confirm on Merge is the same merge.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { answerFollowUp, BASE_MOVED_NOTE, derivedAnswerPreview } from '@mindblown/core';
import type { Ask, AskAnswerInput, AskRouteView, MergeReview, PrDiscussProposal, PrMergeApproval, PrSummary, PrWaiting, SessionTicket } from '@mindblown/core';
import { useMindmapStore } from './store.js';
import * as api from './api.js';
import { answererName, Chip, QuestionText, ref, rowKey, title, WaitingForLine } from './AsksView.js';
import { nodeHref, usePollTick } from './ApprovalsView.js';
import { Muted } from './DigestView.js';
import { formatAge } from './dispatch.js';
import { loadQuestions, questionsHref, withRoutes } from './questions.js';
import { AskDiscussion, Discussion } from './AskDiscuss.js';
import { CORRECTION_FILED, filesCorrection, ReviewAnswer, ReviewBlocks } from './ReviewCard.js';
import { StepLines } from './StepLines.js';
import type { QuestionRow, Questions, QuestionScope } from './questions.js';

/** A new card takes no tap this long: a double tap on Yes must not answer the next question. */
export const ARM_MS = 400;
/** A longer question is folded, so that the recommendation shows without scrolling. */
const LONG_QUESTION = 420;
/** A to-do is one of many rows: folded sooner. */
const LONG_STEP = 240;
/** On a map the socket announces changes; the count polls only for what no socket tells. */
const BADGE_POLL_MS = 5 * 60_000;

function useQuestions(scope: QuestionScope, pollMs?: number, withPrs = true): { data: Questions | null; error: string | null; reroute: (routes: ReadonlyMap<string, AskRouteView | null>) => void; reload: () => void } {
  const userId = useMindmapStore((s) => s.user?.id ?? '');
  const asksRev = useMindmapStore((s) => s.asksRev);
  const key = JSON.stringify(scope);
  const [state, setState] = useState<{ key: string; data: Questions } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [poll, reload] = usePollTick(pollMs);
  useEffect(() => {
    let live = true;
    loadQuestions(scope, userId, { prs: withPrs }).then(
      (data) => {
        if (!live) return;
        setState({ key, data });
        setError(null);
      },
      (e: unknown) => live && setError(e instanceof Error ? e.message : 'unavailable'),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- key is `scope` by value
  }, [key, userId, asksRev, poll, withPrs]);
  const reroute = (routes: ReadonlyMap<string, AskRouteView | null>) => setState((s) => s && { ...s, data: withRoutes(s.data, routes, userId) });
  return { data: state?.key === key ? state.data : null, error, reroute, reload };
}

/** Header count: the questions the viewer can answer — a link to the page. Nothing while there are none. */
export function QuestionsBadge({ scope, mobile = false }: { scope: QuestionScope; mobile?: boolean }) {
  const { data } = useQuestions(scope, BADGE_POLL_MS, false);
  const n = data?.open.length ?? 0;
  if (n === 0) return null;
  return (
    <a
      href={questionsHref(scope)}
      data-testid="questions-badge"
      title="Open questions you can answer — one at a time"
      style={{
        flexShrink: 0,
        fontSize: 12,
        fontWeight: 600,
        whiteSpace: 'nowrap',
        textDecoration: 'none',
        color: '#3730a3',
        background: '#eef2ff',
        border: '1px solid #c7d2fe',
        borderRadius: 999,
        padding: mobile ? '2px 8px' : '3px 10px',
      }}
    >
      {n === 1 ? '1 question' : `${n} questions`}
    </a>
  );
}

/** What happened to a question of this round. `problem`: recorded, but a write failed — stays on screen. */
interface Handled {
  key: string;
  mapId: string | null;
  line: string;
  problem: string | null;
}

/** Sends an answer through the ask's map, or its fleet. Resolves to what to show; throws when nothing was recorded. */
async function record(row: QuestionRow, input: AskAnswerInput, said: string): Promise<{ line: string; problem: string | null }> {
  const a = row.ask;
  const name = ref(a) || title(a) || 'Question';
  try {
    const r = row.mapId ? await api.answerAsk(row.mapId, a.id, input) : row.fleetId ? await api.answerFleetAsk(row.fleetId, a.id, input, null) : null;
    if (!r) throw new Error('This question names no map and no fleet to answer through.');
    if (r.alreadyResolved !== undefined) return { line: `${name}: already resolved: ${r.alreadyResolved}. Nothing was written.`, problem: null };
    const failed = r.ask.writes.filter((w) => w.error).map((w) => `${w.target}: ${w.error}`);
    return { line: `${name}: ${said}`, problem: r.ok ? null : failed.join(' · ') || 'not everything was written' };
  } catch (e) {
    if (e instanceof api.ApiError && e.code === 'ASK_NOT_FOUND') return { line: `${name}: no longer open — answered elsewhere, nothing written`, problem: null };
    throw e;
  }
}

const todoCount = (n: number) => (n === 1 ? '1 to-do' : `${n} to-dos`);
const prCount = (n: number) => (n === 1 ? '1 PR to merge' : `${n} PRs to merge`);
const prKey = (p: PrWaiting) => `${p.mapId}|${p.nodeId}`;

/** The ticket is not simply handed back to the queue: say so before the tap. */
function afterAnswer(ask: Ask, decision: string): string | null {
  const derived = derivedAnswerPreview(ask, decision);
  if (derived) return derived.join(' · ');
  const next = answerFollowUp(ask, { decision });
  if (next === 'done') return 'This closes the ticket.';
  if (next === 'mine') return "The ticket stays a person's — the fleet does not take it.";
  return null;
}

export function QuestionsPage({ scope, mobile = false }: { scope: QuestionScope; mobile?: boolean }) {
  const { data, error, reroute, reload } = useQuestions(scope);
  const user = useMindmapStore((s) => s.user);
  const [handled, setHandled] = useState<Handled[]>([]);
  // The question on screen stays there when a push brings a more urgent one.
  const [pinned, setPinned] = useState<string | null>(null);
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const scopeMapId = scope && 'mapId' in scope ? scope.mapId : null;
  useEffect(() => {
    if (!scopeMapId) return;
    let live = true;
    api.fetchMaps().then(
      (maps) => live && setNames(new Map(maps.map((m) => [m.id, m.name]))),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [scopeMapId]);

  const queue = useMemo(() => {
    const done = new Set(handled.map((h) => h.key));
    return (data?.open ?? []).filter((r) => !done.has(rowKey(r)));
  }, [data, handled]);
  const current = queue.find((r) => rowKey(r) === pinned) ?? queue[0] ?? null;
  const currentKey = current ? rowKey(current) : null;
  useEffect(() => setPinned(currentKey), [currentKey]);

  const mapName = (id: string | null | undefined) => (id ? (data?.mapNames.get(id) ?? names.get(id) ?? 'This project') : 'Fleet');
  const groups: Array<{ mapId: string | null; rows: QuestionRow[] }> = [];
  for (const r of queue) {
    const g = groups.find((x) => x.mapId === (r.mapId ?? null));
    if (g) g.rows.push(r);
    else groups.push({ mapId: r.mapId ?? null, rows: [r] });
  }
  const group = current ? groups.find((g) => g.mapId === (current.mapId ?? null))! : null;
  const doneHere = group ? handled.filter((h) => h.mapId === group.mapId).length : 0;
  const total = group ? doneHere + group.rows.length : 0;
  const last = handled[handled.length - 1];
  const [doneTodos, setDoneTodos] = useState<Handled[]>([]);
  const todos = useMemo(() => {
    const done = new Set(doneTodos.map((h) => h.key));
    return (data?.todos ?? []).filter((r) => !done.has(rowKey(r)));
  }, [data, doneTodos]);
  const waiting = data?.waiting ?? [];
  // What the last hand-off or take back did — and what of it failed.
  const [moved, setMoved] = useState<Moved | null>(null);
  const onMoved = (m: Moved) => {
    reroute(m.routes);
    setMoved(m);
  };
  const todosRef = useRef<HTMLElement>(null);
  // PRs merged from this page: gone until the next read no longer lists them.
  const [merged, setMerged] = useState<Array<{ key: string; line: string }>>([]);
  const prs = useMemo(() => {
    const gone = new Set(merged.map((x) => x.key));
    return (data?.prs ?? []).filter((p) => !gone.has(prKey(p)));
  }, [data, merged]);
  const summary = [prs.length > 0 ? prCount(prs.length) : null, queue.length > 0 ? (queue.length === 1 ? '1 question' : `${queue.length} questions`) : null].filter((x): x is string => !!x);

  const body = (
    <div data-testid="questions-page" style={{ width: '100%', maxWidth: 640, margin: '0 auto', boxSizing: 'border-box', overflowWrap: 'anywhere', overflowX: 'clip' }}>
      <style>{CSS}</style>
      {error && <Muted>{data ? `Could not refresh: ${error} — showing the last good read.` : `Questions unavailable: ${error} — retrying every minute.`}</Muted>}
      {!data && !error && <Muted>Loading…</Muted>}
      {!!data?.failed && <Muted>{data.failed === 1 ? 'One fleet' : `${data.failed} fleets`} could not be read — its questions are missing here.</Muted>}
      {data?.prsFailed && <Muted>PRs could not be read — the ones waiting to merge are missing here.</Muted>}
      {handled
        .filter((h) => h.problem)
        .map((h) => (
          <div key={h.key} role="alert" style={{ fontSize: 13, color: '#b91c1c', marginBottom: 8 }}>
            {h.line} — recorded, but: {h.problem}
          </div>
        ))}
      {last && !last.problem && (
        <div data-testid="question-last" role="status" style={{ fontSize: 13, color: '#166534', marginBottom: 8 }}>
          ✓ {last.line}
        </div>
      )}
      {data && (todos.length > 0 || prs.length > 0) && (
        <div data-testid="question-summary" style={{ fontSize: 13, color: '#475569', marginBottom: 8 }}>
          {summary.join(' · ')}
          {todos.length > 0 && (
            <>
              {summary.length > 0 ? ' · ' : ''}
              <button style={linkStyle} onClick={() => todosRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>
                {todoCount(todos.length)} below
              </button>
            </>
          )}
        </div>
      )}
      {(prs.length > 0 || merged.length > 0) && <PrsToMerge prs={prs} merged={merged} onMerged={(p, line) => setMerged((x) => [...x, { key: prKey(p), line }])} />}
      {groups.length > 1 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 12 }} data-testid="question-maps">
          {groups.map((g) => (
            <Chip key={g.mapId ?? ''} active={g === group} onClick={() => setPinned(rowKey(g.rows[0]))}>
              {mapName(g.mapId)} {g.rows.length}
            </Chip>
          ))}
        </div>
      )}
      {current && group && (
        <>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 13, color: '#475569', marginBottom: 6 }}>
            <b>{mapName(current.mapId)}</b>
            <span data-testid="question-progress" style={{ whiteSpace: 'nowrap' }}>
              {doneHere + 1} of {total}
            </span>
          </div>
          <div style={{ height: 4, borderRadius: 2, background: '#e2e8f0', marginBottom: 12 }}>
            <div style={{ height: 4, borderRadius: 2, background: '#4f46e5', width: `${(doneHere / total) * 100}%`, transition: 'width .2s' }} />
          </div>
          <QuestionCard
            key={currentKey}
            row={current}
            by={answererName(user)}
            onHandled={(line, problem) => setHandled((h) => [...h, { key: rowKey(current), mapId: current.mapId ?? null, line, problem }])}
          />
        </>
      )}
      {data && !current && (
        <div data-testid="questions-done" style={{ ...cardStyle, textAlign: 'center', padding: '32px 16px' }}>
          <div style={{ fontSize: 18, fontWeight: 700, color: '#1e293b' }}>{todos.length > 0 ? 'No more questions' : handled.length > 0 ? 'All done 🎉' : prs.length > 0 ? 'No open question' : 'No open question 🎉'}</div>
          {handled.length > 0 && <Muted>{handled.length === 1 ? 'One question' : `${handled.length} questions`} handled.</Muted>}
          {todos.length > 0 && <Muted>{todoCount(todos.length)} still waiting for you below.</Muted>}
        </div>
      )}
      {(todos.length > 0 || doneTodos.length > 0) && (
        <TodoList
          sectionRef={todosRef}
          rows={todos}
          handled={doneTodos}
          mapName={mapName}
          by={answererName(user)}
          onHandled={(row, r, stays) => {
            // A corrected review is not done: it moves to "Not yet", and back here after its ticket.
            setDoneTodos((h) => [...h, { key: stays ? `${rowKey(row)}|corrected` : rowKey(row), mapId: row.mapId ?? null, ...r }]);
            if (stays) reload();
          }}
          onMoved={onMoved}
        />
      )}
      {moved?.line && (
        <div data-testid="handed-last" role="status" style={{ fontSize: 13, color: '#166534', marginTop: 12 }}>
          ✓ {moved.line}
        </div>
      )}
      {moved?.problem && (
        <div role="alert" style={{ fontSize: 13, color: '#b91c1c', marginTop: 12 }}>
          {moved.problem}
        </div>
      )}
      {waiting.length > 0 && <WaitingOnOthers rows={waiting} mapName={mapName} onMoved={onMoved} />}
      {!!data?.notYet.length && <NotYet rows={data.notYet} mapName={mapName} />}
      {!!data?.sessions.length && <ForSession rows={data.sessions} mapName={mapName} />}
      {!!data?.moot.length && (
        <details data-testid="questions-moot" style={{ marginTop: 16, fontSize: 13, color: '#64748b' }}>
          <summary style={{ cursor: 'pointer' }}>{data.moot.length} not asked: moot</summary>
          <ul style={{ margin: '6px 0', paddingLeft: 18 }}>
            {data.moot.map((r) => (
              <li key={rowKey(r)} style={{ marginBottom: 4 }}>
                {`${ref(r.ask)} ${title(r.ask) || r.ask.question.slice(0, 120)}`.trim()} — {mootReason(r)}
              </li>
            ))}
          </ul>
          They stay on the Questions card until someone closes them there.
        </details>
      )}
    </div>
  );

  const back = scopeMapId ? { href: `/?map=${encodeURIComponent(scopeMapId)}&view=fleet`, label: '← Project' } : scope ? { href: `/?fleet=${encodeURIComponent((scope as { fleetId: string }).fleetId)}`, label: '← Fleet' } : { href: '/', label: '← Maps' };
  if (mobile) {
    return (
      <div className="mb-mobile">
        <div className="mb-topbar">
          <a className="mb-topbar-btn" href={back.href} style={{ textDecoration: 'none', display: 'flex', alignItems: 'center' }}>
            {back.label}
          </a>
          <div className="mb-topbar-title">Questions</div>
          <span style={{ width: 60 }} />
        </div>
        <div className="mb-body">{body}</div>
      </div>
    );
  }
  return (
    <div style={{ height: '100%', overflow: 'auto', background: '#f8fafc', padding: '24px 16px 48px', boxSizing: 'border-box' }}>
      <div style={{ maxWidth: 640, margin: '0 auto 16px' }}>
        <a href={back.href} style={{ fontSize: 12, color: '#4f46e5' }}>
          {back.label}
        </a>
        <h1 style={{ margin: '8px 0 0', fontSize: 20, fontWeight: 700, color: '#1e293b' }}>Questions</h1>
      </div>
      {body}
    </div>
  );
}

function mootReason(r: QuestionRow): string {
  if (r.check?.verdict === 'moot') return r.check.reason;
  return r.ask.moot ? `its PR is ${r.ask.unblocks.pr_state ?? 'closed'}` : 'its ticket is closed';
}

/** One question. Mounted anew per question, so nothing typed for one ends up on the next. */
function QuestionCard({ row, by, onHandled }: { row: QuestionRow; by: string; onHandled: (line: string, problem: string | null) => void }) {
  const a = row.ask;
  const check = row.check?.verdict === 'recommend' ? row.check : null;
  const recommendation = check?.recommendation ?? null;
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [otherOpen, setOtherOpen] = useState(false);
  const [text, setText] = useState('');
  const [milestone, setMilestone] = useState('');
  const [discussing, setDiscussing] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setArmed(true), ARM_MS);
    return () => clearTimeout(t);
  }, []);
  const off = busy || !armed;
  // Without a recommendation there is nothing to say Yes to: the options are the answer.
  const showOther = otherOpen || !recommendation;
  const options = a.options.length > 0 ? a.options.filter((o) => o !== recommendation) : recommendation ? [] : ['Yes', 'No'];
  // Without a map there is no AI policy to ask: the ticket is the place to talk.
  const discussLink = row.mapId ? null : a.url;

  async function send(input: AskAnswerInput, said: string) {
    setBusy(true);
    setError(null);
    try {
      const r = await record(row, input, said);
      onHandled(r.line, r.problem);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'failed');
      setBusy(false);
    }
  }
  const answer = (decision: string) => send({ action: 'answered', decision, by, ...(milestone.trim() ? { milestone: milestone.trim() } : {}) }, decision);

  return (
    <section className="mb-question" data-testid="question-card" style={cardStyle}>
      <div style={{ fontSize: 13, color: '#64748b' }}>
        {a.url ? (
          <a href={a.url} target="_blank" rel="noreferrer" style={{ fontWeight: 700, color: '#1d4ed8', minHeight: 0, minWidth: 0 }}>
            {ref(a) || 'Ticket'}
          </a>
        ) : (
          <b>{ref(a)}</b>
        )}{' '}
        {title(a)}
      </div>
      <FoldedText ask={a} longFrom={LONG_QUESTION} maxHeight={180} />

      {check && recommendation ? (
        <div data-testid="question-recommendation" style={{ marginTop: 12, padding: '10px 12px', borderRadius: 8, background: check.stale ? '#f1f5f9' : '#ecfdf5', color: '#0f172a', fontSize: 14, lineHeight: 1.45 }}>
          <div style={{ fontSize: 12, color: '#64748b' }}>Recommendation</div>
          <div style={{ fontWeight: 700, fontSize: 16 }}>{recommendation}</div>
          <div style={{ marginTop: 4 }}>{check.reason}</div>
          <div style={{ marginTop: 6, fontSize: 12, color: check.stale ? '#b45309' : '#64748b' }}>
            checked {formatAge(check.checkedAt, new Date()).replace(/(?=[mhd]$)/, ' ').replace(/ m$/, ' min')} ago
            {check.stale === 'changed' ? ' — out of date: the question or its ticket changed since' : check.stale ? ' — may be out of date' : ''}
          </div>
          {check.evidence.length > 0 && (
            <details style={{ marginTop: 6, fontSize: 13 }}>
              <summary style={{ cursor: 'pointer', color: '#4f46e5', padding: '4px 0' }}>Evidence ({check.evidence.length})</summary>
              <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                {check.evidence.map((e, i) => (
                  <li key={i}>{e}</li>
                ))}
              </ul>
            </details>
          )}
        </div>
      ) : (
        <div style={{ marginTop: 12, fontSize: 13, color: '#64748b' }}>No recommendation yet — pick an answer or write one.</div>
      )}

      {row.recheck && (
        <div data-testid="question-recheck" style={{ marginTop: 8, fontSize: 13, color: '#1e40af' }}>
          The fleet's check pass was asked to look again: {row.recheck.question}
        </div>
      )}

      {error && (
        <div role="alert" style={{ marginTop: 10, fontSize: 13, color: '#b91c1c' }}>
          Not recorded: {error}
        </div>
      )}

      {recommendation && (
        <>
          <button data-testid="question-yes" disabled={off} style={{ ...big, ...primary, marginTop: 14, opacity: busy ? 0.6 : 1 }} onClick={() => answer(recommendation)}>
            {busy ? 'Recording…' : 'Yes'}
          </button>
          {afterAnswer(a, recommendation) && <div style={hint}>{afterAnswer(a, recommendation)}</div>}
        </>
      )}

      {showOther && (
        <div data-testid="question-other" style={{ marginTop: 12 }}>
          {options.map((o) => (
            <button key={o} aria-pressed={text === o} style={{ ...big, ...plain, marginBottom: 6, fontSize: 15, minHeight: 44, justifyContent: 'flex-start', textAlign: 'left', ...(text === o ? { border: '1px solid #4f46e5', background: '#eef2ff' } : {}) }} onClick={() => setText(text === o ? '' : o)}>
              {o}
            </button>
          ))}
          <textarea
            aria-label="Your answer"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={options.length > 0 ? 'Pick one, or write your answer…' : 'Write your answer…'}
            rows={3}
            style={{ width: '100%', boxSizing: 'border-box', fontSize: 16, fontFamily: 'inherit', padding: 10, border: '1px solid #cbd5e1', borderRadius: 8 }}
          />
          {a.needs_version && (
            <input
              type="text"
              aria-label="Milestone"
              value={milestone}
              onChange={(e) => setMilestone(e.target.value)}
              placeholder="Milestone, e.g. V1.5 (optional)"
              style={{ width: '100%', boxSizing: 'border-box', fontSize: 16, padding: 10, marginBottom: 6, border: '1px solid #cbd5e1', borderRadius: 8 }}
            />
          )}
          <button data-testid="question-send" disabled={off || !text.trim()} style={{ ...big, ...primary, opacity: busy || !text.trim() ? 0.5 : 1 }} onClick={() => answer(text.trim())}>
            {busy ? 'Recording…' : 'Send answer'}
          </button>
          {text.trim() && afterAnswer(a, text) && <div style={hint}>{afterAnswer(a, text)}</div>}
        </div>
      )}

      <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
        {recommendation && (
          <button aria-expanded={otherOpen} disabled={off} style={{ ...big, ...plain }} onClick={() => setOtherOpen((v) => !v)}>
            Other…
          </button>
        )}
        {row.canDefer && (
          <button disabled={off} style={{ ...big, ...plain }} onClick={() => send({ action: 'later', by }, 'later')}>
            Later
          </button>
        )}
        {row.mapId ? (
          <button aria-expanded={discussing} data-testid="question-discuss-toggle" disabled={off} style={{ ...big, ...plain }} onClick={() => setDiscussing((v) => !v)}>
            Discuss
          </button>
        ) : (
          discussLink && (
            <a href={discussLink} target="_blank" rel="noreferrer" title="Opens the ticket to talk it over there; the question stays open" style={{ ...big, ...plain, textDecoration: 'none' }}>
              Discuss
            </a>
          )
        )}
      </div>
      {discussing && row.mapId && <AskDiscussion mapId={row.mapId} askId={a.id} by={by} busy={busy} onConfirm={(input, said) => void send(input, said)} />}
    </section>
  );
}

/** The question or step, a long one folded behind "Read all". */
function FoldedText({ ask, longFrom, maxHeight }: { ask: Ask; longFrom: number; maxHeight: number }) {
  const [whole, setWhole] = useState(false);
  const long = ask.question.length > longFrom && !whole;
  return (
    <>
      <div style={long ? { maxHeight, overflow: 'hidden', maskImage: 'linear-gradient(#000 70%, transparent)', WebkitMaskImage: 'linear-gradient(#000 70%, transparent)' } : undefined}>
        <QuestionText ask={ask} />
      </div>
      {long && (
        <button style={linkStyle} onClick={() => setWhole(true)}>
          Read all
        </button>
      )}
    </>
  );
}

/** "Your to-dos": the steps only a person can do, per map. No recommendation — they are work, not decisions. */
function TodoList({
  sectionRef,
  rows,
  handled,
  mapName,
  by,
  onHandled,
  onMoved,
}: {
  sectionRef: React.Ref<HTMLElement>;
  rows: QuestionRow[];
  handled: Handled[];
  mapName: (id: string | null | undefined) => string;
  by: string;
  onHandled: (row: QuestionRow, r: { line: string; problem: string | null }, stays: boolean) => void;
  onMoved: (m: Moved) => void;
}) {
  // A row that goes moves the next one under the finger: like a new card, the list takes no tap for a moment.
  const listed = rows.map(rowKey).join();
  const [armedFor, setArmedFor] = useState<string | null>(null);
  useEffect(() => {
    const t = setTimeout(() => setArmedFor(listed), ARM_MS);
    return () => clearTimeout(t);
  }, [listed]);
  const last = handled[handled.length - 1];
  // Quick select: one chip per project; a tap shows only that project's to-dos, All shows them all again.
  const [only, setOnly] = useState<string | null>(null);
  const groups: { key: string; mapId: string | null; n: number }[] = [];
  for (const r of rows) {
    const key = r.mapId ?? '';
    const g = groups.find((x) => x.key === key);
    if (g) g.n++;
    else groups.push({ key, mapId: r.mapId ?? null, n: 1 });
  }
  const picked = only !== null && groups.some((g) => g.key === only) ? only : null;
  const shown = picked === null ? rows : rows.filter((r) => (r.mapId ?? '') === picked);
  return (
    <section ref={sectionRef} data-testid="todos" style={{ marginTop: 28 }}>
      <h2 style={{ margin: 0, fontSize: 17, fontWeight: 700, color: '#1e293b' }}>Your to-dos ({rows.length})</h2>
      <Muted>Steps only you can do. Done closes the ticket.</Muted>
      {handled
        .filter((h) => h.problem)
        .map((h) => (
          <div key={h.key} role="alert" style={{ fontSize: 13, color: '#b91c1c', marginTop: 8 }}>
            {h.line} — recorded, but: {h.problem}
          </div>
        ))}
      {last && !last.problem && (
        <div data-testid="todo-last" role="status" style={{ fontSize: 13, color: '#166534', marginTop: 8 }}>
          ✓ {last.line}
        </div>
      )}
      {groups.length > 1 && (
        <div data-testid="todo-chips" role="group" aria-label="Show to-dos of" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 10 }}>
          {[{ key: null as string | null, label: `All ${rows.length}` }, ...groups.map((g) => ({ key: g.key as string | null, label: `${mapName(g.mapId)} ${g.n}` }))].map((c) => (
            <button
              key={c.key ?? '*'}
              aria-pressed={picked === c.key}
              onClick={() => setOnly(c.key)}
              style={{ ...chip, ...(picked === c.key ? chipOn : null) }}
            >
              {c.label}
            </button>
          ))}
        </div>
      )}
      {shown.map((r, i) => (
        <React.Fragment key={rowKey(r)}>
          {(i === 0 || shown[i - 1].mapId !== r.mapId) && (
            <TodoGroupHead name={mapName(r.mapId)} rows={rows.filter((x) => x.mapId === r.mapId)} armed={armedFor === listed} onMoved={onMoved} />
          )}
          <TodoRow row={r} by={by} armed={armedFor === listed} onHandled={(res, stays) => onHandled(r, res, stays)} onMoved={onMoved} />
        </React.Fragment>
      ))}
    </section>
  );
}

/** What a hand-off or take back did: the new routes, a line for the page, and what failed. */
interface Moved {
  /** By rowKey. */
  routes: Map<string, AskRouteView | null>;
  line: string | null;
  problem: string | null;
}

const stepName = (r: QuestionRow) => title(r.ask) || ref(r.ask) || 'Open the ticket';

/** A map's heading in the to-do list; from two steps on they can go to one person together. */
function TodoGroupHead({ name, rows, armed, onMoved }: { name: string; rows: QuestionRow[]; armed: boolean; onMoved: (m: Moved) => void }) {
  const [handing, setHanding] = useState(false);
  const canHand = rows.length > 1 && !!rows[0].mapId && rows[0].canDefer;
  return (
    <div style={{ margin: '16px 0 6px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <h3 data-testid="todo-map" style={{ margin: 0, fontSize: 13, fontWeight: 700, color: '#475569' }}>
          {name} ({rows.length})
        </h3>
        {canHand && (
          <button aria-expanded={handing} disabled={!armed} style={{ ...small, ...plain }} onClick={() => setHanding((v) => !v)}>
            Hand all {rows.length} to…
          </button>
        )}
      </div>
      {canHand && handing && <HandPicker mapId={rows[0].mapId!} rows={rows} onMoved={onMoved} onClose={() => setHanding(false)} />}
    </div>
  );
}

/** Pick a member of the map, confirm once: every row is routed to them, one after the other. */
function HandPicker({ mapId, rows, onMoved, onClose }: { mapId: string; rows: QuestionRow[]; onMoved: (m: Moved) => void; onClose: () => void }) {
  const me = useMindmapStore((s) => s.user?.id);
  const [members, setMembers] = useState<api.MapMember[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pick, setPick] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    api.fetchMapMembers(mapId).then(
      (r) => live && setMembers(r.members.filter((m) => m.userId !== me && m.kind !== 'fleet')),
      (e: unknown) => live && setError(`Members unavailable: ${e instanceof Error ? e.message : 'failed'}`),
    );
    return () => {
      live = false;
    };
  }, [mapId, me]);
  const nameOf = (m: api.MapMember) => m.name || m.email || 'a member';
  const picked = members?.find((m) => m.userId === pick);

  async function hand(to: api.MapMember) {
    setBusy(true);
    setError(null);
    const routes: Moved['routes'] = new Map();
    const failed: string[] = [];
    for (const row of rows) {
      try {
        routes.set(rowKey(row), await api.routeAsk(mapId, row.ask.id, { userId: to.userId }));
      } catch (e) {
        failed.push(`${stepName(row)}: ${e instanceof Error ? e.message : 'failed'}`);
      }
    }
    const what = rows.length === 1 ? stepName(rows[0]) : todoCount(routes.size);
    onMoved({ routes, line: routes.size > 0 ? `${what} → ${nameOf(to)}` : null, problem: failed.length > 0 ? `Not handed over — ${failed.join(' · ')}` : null });
    setBusy(false);
    onClose();
  }

  return (
    <div data-testid="hand-picker" style={{ marginTop: 8, padding: 10, borderRadius: 8, background: '#f1f5f9' }}>
      {error && (
        <div role="alert" style={{ fontSize: 13, color: '#b91c1c' }}>
          {error}
        </div>
      )}
      {!members && !error && <Muted>Loading…</Muted>}
      {members?.length === 0 && <Muted>Nobody else is on this map — share it first.</Muted>}
      {!!members?.length && (
        <>
          <select aria-label="Hand to" value={pick} disabled={busy} onChange={(e) => setPick(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', minHeight: 44, fontSize: 16, fontFamily: 'inherit', border: '1px solid #cbd5e1', borderRadius: 8, background: '#fff' }}>
            <option value="">Pick a person…</option>
            {members.map((m) => (
              <option key={m.userId} value={m.userId}>
                {nameOf(m)}
                {m.permission === 'view' ? ' (view access)' : ''}
              </option>
            ))}
          </select>
          <button disabled={busy || !picked} style={{ ...big, ...primary, minHeight: 44, fontSize: 14, marginTop: 8, opacity: busy || !picked ? 0.5 : 1 }} onClick={() => picked && void hand(picked)}>
            {busy ? 'Handing over…' : `Hand ${rows.length === 1 ? 'it' : `all ${rows.length}`} to ${picked ? nameOf(picked) : '…'}`}
          </button>
        </>
      )}
    </div>
  );
}

/** Steps handed to others, folded, per person. Each can be taken back. */
function WaitingOnOthers({ rows, mapName, onMoved }: { rows: QuestionRow[]; mapName: (id: string | null | undefined) => string; onMoved: (m: Moved) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const people = new Map<string, QuestionRow[]>();
  for (const r of rows) people.set(r.route!.userId!, [...(people.get(r.route!.userId!) ?? []), r]);
  const severalMaps = new Set(rows.map((r) => r.mapId)).size > 1;

  async function takeBack(row: QuestionRow) {
    setBusy(rowKey(row));
    try {
      await api.unrouteAsk(row.mapId!, row.ask.id);
      onMoved({ routes: new Map([[rowKey(row), null]]), line: `${stepName(row)}: yours again`, problem: null });
    } catch (e) {
      onMoved({ routes: new Map(), line: null, problem: `Not taken back — ${stepName(row)}: ${e instanceof Error ? e.message : 'failed'}` });
    }
    setBusy(null);
  }

  return (
    <details data-testid="todos-waiting" style={{ marginTop: 20 }}>
      <summary style={{ cursor: 'pointer', fontSize: 15, fontWeight: 700, color: '#475569', padding: '8px 0' }}>Waiting on others ({rows.length})</summary>
      {[...people].map(([userId, theirs]) => (
        <div key={userId} data-testid="waiting-person">
          <h3 style={{ margin: '10px 0 6px', fontSize: 13, fontWeight: 700, color: '#475569' }}>
            {theirs[0].route!.userName || 'A member'} ({theirs.length})
          </h3>
          {theirs.map((r) => (
            <div key={rowKey(r)} data-testid="waiting-row" style={{ ...cardStyle, padding: 12, marginBottom: 8, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <div style={{ minWidth: 0 }}>
                <StepLink row={r} />
                <Muted>
                  {severalMaps ? `${mapName(r.mapId)} · ` : ''}handed over {formatAge(r.route!.routedAt, new Date())} ago
                </Muted>
              </div>
              <button disabled={busy !== null} style={{ ...small, ...plain }} onClick={() => void takeBack(r)}>
                {busy === rowKey(r) ? 'Taking back…' : 'Take back'}
              </button>
            </div>
          ))}
        </div>
      ))}
    </details>
  );
}

/** The viewer's steps not due yet, folded: each names the open ticket it waits for, a link to it. */
function NotYet({ rows, mapName }: { rows: QuestionRow[]; mapName: (id: string | null | undefined) => string }) {
  const severalMaps = new Set(rows.map((r) => r.mapId)).size > 1;
  return (
    <details data-testid="todos-not-yet" style={{ marginTop: 20 }}>
      <summary style={{ cursor: 'pointer', fontSize: 15, fontWeight: 700, color: '#475569', padding: '8px 0' }}>Not yet ({rows.length})</summary>
      {rows.map((r) => (
        <div key={rowKey(r)} data-testid="not-yet-row" style={{ ...cardStyle, padding: 12, marginBottom: 8 }}>
          <StepLink row={r} />
          <WaitingForLine row={r} prefix={severalMaps ? `${mapName(r.mapId)} · ` : ''} />
        </div>
      ))}
    </details>
  );
}

function ForSession({ rows, mapName }: { rows: SessionTicket[]; mapName: (id: string | null | undefined) => string }) {
  const severalMaps = new Set(rows.map((r) => r.mapId)).size > 1;
  return (
    <details data-testid="for-session" style={{ marginTop: 20 }}>
      <summary style={{ cursor: 'pointer', fontSize: 15, fontWeight: 700, color: '#475569', padding: '8px 0' }}>For a session ({rows.length})</summary>
      <Muted>A Claude session with the right access (ssh, a signed-in browser) does these — nothing for you to do.</Muted>
      {rows.map((r) => (
        <div key={r.nodeId} data-testid="for-session-row" style={{ ...cardStyle, padding: 12, marginBottom: 8 }}>
          <a href={nodeHref(r.mapId, r.nodeId)} style={{ display: 'inline-block', minHeight: 0, minWidth: 0, fontSize: 14, fontWeight: 700, color: '#1d4ed8' }}>
            {r.title}
          </a>
          <div style={{ fontSize: 13, color: '#475569', marginTop: 4 }}>
            {severalMaps ? `${mapName(r.mapId)} · ` : ''}
            {r.claimedBy ? 'in work · ' : ''}
            {r.step}
          </div>
        </div>
      ))}
    </details>
  );
}

function StepLink({ row }: { row: QuestionRow }) {
  const nodeId = row.ask.unblocks.node_id;
  if (!row.mapId || !nodeId) return <b style={{ fontSize: 14 }}>{stepName(row)}</b>;
  return (
    <a href={nodeHref(row.mapId, nodeId)} style={{ display: 'inline-block', minHeight: 0, minWidth: 0, fontSize: 14, fontWeight: 700, color: '#1d4ed8' }}>
      {stepName(row)}
    </a>
  );
}

function TodoRow({ row, by, armed, onHandled, onMoved }: { row: QuestionRow; by: string; armed: boolean; onHandled: (r: { line: string; problem: string | null }, stays: boolean) => void; onMoved: (m: Moved) => void }) {
  const a = row.ask;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [discussing, setDiscussing] = useState(false);
  const [handing, setHanding] = useState(false);
  const off = busy || !armed;
  async function send(input: AskAnswerInput, said: string) {
    setBusy(true);
    setError(null);
    try {
      const stays = filesCorrection(a, input);
      const r = await record(row, input, stays ? CORRECTION_FILED : said);
      // A correction that was not filed keeps the row, with what was typed.
      if (stays && r.problem) throw new Error(r.problem);
      onHandled(r, stays);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'failed');
      setBusy(false);
    }
  }
  const more = (
    <>
      {row.canDefer && (
        <button disabled={off} style={{ ...small, ...plain }} onClick={() => void send({ action: 'later', by }, 'later')}>
          Later
        </button>
      )}
      {row.mapId && (
        <button aria-expanded={discussing} disabled={off} style={{ ...small, ...plain }} onClick={() => setDiscussing((v) => !v)}>
          Discuss
        </button>
      )}
      {row.mapId && row.canDefer && (
        <button aria-expanded={handing} disabled={off} style={{ ...small, ...plain }} onClick={() => setHanding((v) => !v)}>
          Hand to…
        </button>
      )}
    </>
  );
  return (
    <div data-testid="todo-row" style={{ ...cardStyle, padding: 12, marginBottom: 8 }}>
      <StepLink row={row} />
      {a.step && <StepLines step={a.step} mapId={row.mapId ?? null} askId={a.id} />}
      {a.review ? <ReviewBlocks review={a.review} /> : !a.step && <FoldedText ask={a} longFrom={LONG_STEP} maxHeight={90} />}
      {error && (
        <div role="alert" style={{ marginTop: 8, fontSize: 13, color: '#b91c1c' }}>
          Not recorded: {error}
        </div>
      )}
      {a.review ? (
        <ReviewAnswer busy={off} onAnswer={(decision) => void send({ action: 'answered', decision, by }, 'confirmed')}>
          {more}
        </ReviewAnswer>
      ) : (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
          <button disabled={off} style={{ ...small, ...primary }} onClick={() => void send({ action: 'answered', decision: 'Done', by }, 'Done')}>
            {busy ? 'Recording…' : 'Done'}
          </button>
          {more}
        </div>
      )}
      {handing && row.mapId && <HandPicker mapId={row.mapId} rows={[row]} onMoved={onMoved} onClose={() => setHanding(false)} />}
      {discussing && row.mapId && <AskDiscussion mapId={row.mapId} askId={a.id} by={by} busy={busy} onConfirm={(input, said) => void send(input, said)} />}
    </div>
  );
}

/** "3 h ago" in the words the card uses. */
const ago = (iso: string) => formatAge(iso, new Date()).replace(/(?=[mhd]$)/, ' ').replace(/ m$/, ' min');

/** "To merge (N)": the fleet PRs that wait on a person, oldest first. */
function PrsToMerge({ prs, merged, onMerged }: { prs: PrWaiting[]; merged: Array<{ key: string; line: string }>; onMerged: (p: PrWaiting, line: string) => void }) {
  const last = merged[merged.length - 1];
  return (
    <section data-testid="prs-to-merge" style={{ marginBottom: 20 }}>
      <h2 style={{ margin: 0, fontSize: 17, fontWeight: 700, color: '#1e293b' }}>To merge ({prs.length})</h2>
      <Muted>Fleet PRs that wait on a person.</Muted>
      {last && (
        <div data-testid="pr-last" role="status" style={{ fontSize: 13, color: '#166534', marginTop: 8 }}>
          ✓ {last.line}
        </div>
      )}
      {prs.map((p) => (
        <PrRow key={prKey(p)} pr={p} onMerged={(line) => onMerged(p, line)} />
      ))}
    </section>
  );
}

const CI_WORDS: Record<string, string> = { success: 'CI green', failure: 'CI red', pending: 'CI running', none: 'No CI', unknown: 'CI not known' };
const RISK_COLOR: Record<string, string> = { safe: '#166534', low: '#92400e', high: '#b91c1c' };

/**
 * One waiting PR. Its head, CI and newest review come from pr_summary and
 * merge-review on mount; Merge waits for the head, so it merges what is shown.
 */
function PrRow({ pr, onMerged }: { pr: PrWaiting; onMerged: (line: string) => void }) {
  const by = answererName(useMindmapStore((s) => s.user));
  const [summary, setSummary] = useState<PrSummary | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [review, setReview] = useState<MergeReview | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [approved, setApproved] = useState<Pick<PrMergeApproval, 'headSha'> & { baseUpdated?: boolean } | null>(null);
  const [discussing, setDiscussing] = useState(false);
  // Bumped after a "head moved" refusal: the row reads the PR again and shows the new head.
  const [reads, setReads] = useState(0);
  useEffect(() => {
    let live = true;
    api.fetchPrSummary(pr.mapId, pr.nodeId).then(
      (s) => {
        if (!live) return;
        setSummary(s);
        setSummaryError(null);
      },
      (e: unknown) => live && setSummaryError(e instanceof Error ? e.message : 'failed'),
    );
    if (pr.risk) {
      api.fetchMergeReview(pr.mapId, pr.nodeId).then(
        (r) => live && setReview(r),
        () => {},
      );
    }
    return () => {
      live = false;
    };
  }, [pr.mapId, pr.nodeId, pr.risk, reads]);

  const ci = summary?.ci ?? pr.ci;
  const risk = review ?? summary?.risk ?? pr.risk ?? null;
  const riskSummary = review?.summary ?? summary?.risk?.summary ?? null;
  const olderHead = !!(summary && risk && risk.headSha.toLowerCase() !== summary.headSha.toLowerCase());
  const approval = approved ?? summary?.approval ?? pr.approval ?? null;
  const hold = summary?.hold ?? pr.hold ?? null;
  const url = summary?.url ?? pr.url;
  const name = summary?.title || pr.title || pr.ticket;
  const whenGreen = ci === 'pending';
  const mayMerge = !!pr.canMerge && !hold && !approval;

  async function merge() {
    if (!summary) return;
    setBusy(true);
    setRefusal(null);
    try {
      const r = await api.mergePr(pr.mapId, pr.nodeId, { expectedHeadSha: summary.headSha, ...(whenGreen ? { whenCiPasses: true } : {}) });
      if (r.merged) {
        onMerged(`#${pr.number} ${name}: merged`);
        return;
      }
      if (r.approved) setApproved({ headSha: r.headSha, ...(r.baseUpdated ? { baseUpdated: true } : {}) });
      else setRefusal(r.message);
    } catch (e) {
      // A refusal (409: head moved, CI red, conflicts, not trusted …) says why; the row stays.
      setRefusal(e instanceof Error ? e.message : 'failed');
      if (e instanceof api.ApiError && e.code === 'HEAD_MOVED') setReads((n) => n + 1);
    }
    setBusy(false);
  }

  return (
    <div data-testid="pr-row" style={{ ...cardStyle, padding: 12, marginTop: 8 }}>
      <div style={{ fontSize: 14, fontWeight: 700, color: '#1e293b' }}>{name}</div>
      <Muted>
        {pr.mapName} · #{pr.number}
        {summary ? ` · head ${summary.headSha.slice(0, 7)}` : ''}
        {pr.since ? ` · waiting ${ago(pr.since)}` : ''}
      </Muted>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6, fontSize: 12 }}>
        <span data-testid="pr-waits" style={{ ...tag, color: '#9a3412', background: '#fff7ed', borderColor: '#fed7aa' }}>
          {pr.waits}
        </span>
        <span data-testid="pr-ci" style={tag}>
          {CI_WORDS[ci] ?? ci}
        </span>
        {risk && (
          <span data-testid="pr-risk" style={{ ...tag, color: RISK_COLOR[risk.tier] ?? '#334155' }}>
            Risk: {risk.tier}
            {olderHead ? ' (older head)' : ''}
          </span>
        )}
      </div>
      {riskSummary && <div style={{ marginTop: 6, fontSize: 13, color: '#334155' }}>{riskSummary}</div>}
      {risk && risk.reasons.length > 0 && (
        <details style={{ marginTop: 4, fontSize: 13, color: '#475569' }}>
          <summary style={{ cursor: 'pointer', color: '#4f46e5', padding: '4px 0' }}>Why {risk.tier} ({risk.reasons.length})</summary>
          <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
            {risk.reasons.map((r, i) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
        </details>
      )}
      {approval && (
        <div data-testid="pr-approval" style={{ marginTop: 6, fontSize: 13, color: '#1e40af' }}>
          {('baseUpdatedAt' in approval && approval.baseUpdatedAt) || ('baseUpdated' in approval && approval.baseUpdated) ? `Merges when CI is green — ${BASE_MOVED_NOTE}` : 'Merges when CI is green'}
          {'by' in approval && approval.by ? ` · approved by ${approval.by}` : ''}
        </div>
      )}
      {hold && (
        <div data-testid="pr-hold" style={{ marginTop: 6, fontSize: 13, color: '#92400e' }}>
          On hold: {hold.message}
        </div>
      )}
      {summaryError && <Muted>PR details could not be read: {summaryError}</Muted>}
      {refusal && (
        <div role="alert" data-testid="pr-refusal" style={{ marginTop: 8, fontSize: 13, color: '#b91c1c' }}>
          Not merged: {refusal}
        </div>
      )}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
        {mayMerge && (
          <button data-testid="pr-merge" disabled={busy || !summary} style={{ ...small, ...primary, opacity: busy || !summary ? 0.6 : 1 }} onClick={() => void merge()}>
            {busy ? 'Merging…' : whenGreen ? 'Merge when green' : 'Merge'}
          </button>
        )}
        {url && (
          <a href={url} target="_blank" rel="noreferrer" style={{ ...small, ...plain, textDecoration: 'none' }}>
            Open PR
          </a>
        )}
        {pr.canMerge && (
          <button aria-expanded={discussing} style={{ ...small, ...plain }} onClick={() => setDiscussing((v) => !v)}>
            Discuss
          </button>
        )}
      </div>
      {mayMerge && whenGreen && summary && <div style={hint}>CI is still running: Merge approves this head, and it merges once CI is green.</div>}
      {discussing && (
        <Discussion<PrDiscussProposal>
          start={(history, signal) => api.discussPr(pr.mapId, pr.nodeId, history, signal)}
          opening="Let us talk this PR through."
          intro={`Talk it through with Claude — what changed and what could break. Nothing is merged until you confirm${by ? `, ${by}` : ''}.`}
          placeholder="What could break? / Is the test enough? / What did the review say?"
          proposal={(p, clear) => (
            <>
              <div style={{ fontSize: 12, color: '#64748b' }}>Proposed</div>
              <div style={{ fontWeight: 700, fontSize: 15 }}>{p.decision === 'Merge' && whenGreen ? 'Merge — once CI is green' : p.decision}</div>
              <div style={{ fontSize: 13, marginTop: 4 }}>{p.why}</div>
              <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                {p.decision === 'Merge' ? (
                  <button disabled={busy || !mayMerge || !summary} style={{ ...small, ...primary, flex: 1 }} onClick={() => void merge()}>
                    {busy ? 'Merging…' : 'Confirm'}
                  </button>
                ) : (
                  <button style={{ ...small, ...primary, flex: 1 }} onClick={() => setDiscussing(false)}>
                    Leave it
                  </button>
                )}
                <button disabled={busy} style={{ ...small, ...plain, flex: 1 }} onClick={clear}>
                  Not yet
                </button>
              </div>
            </>
          )}
        />
      )}
    </div>
  );
}

const CSS = `
@keyframes mb-question-in { from { transform: translateX(32px); opacity: 0; } }
.mb-question { animation: mb-question-in .22s ease-out; }
@media (prefers-reduced-motion: reduce) { .mb-question { animation: none; } }
`;
const cardStyle: React.CSSProperties = { background: '#fff', border: '1px solid #e2e8f0', borderRadius: 12, padding: 16 };
const linkStyle: React.CSSProperties = { background: 'none', border: 'none', padding: 0, color: '#4f46e5', fontSize: 13, cursor: 'pointer' };
const hint: React.CSSProperties = { marginTop: 6, fontSize: 12, color: '#64748b' };
const tag: React.CSSProperties = { border: '1px solid #e2e8f0', borderRadius: 999, padding: '2px 8px', background: '#f8fafc', color: '#334155', fontWeight: 600 };
const big: React.CSSProperties = {
  flex: 1,
  width: '100%',
  minHeight: 48,
  minWidth: 0,
  boxSizing: 'border-box',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: '8px 12px',
  borderRadius: 10,
  fontSize: 16,
  fontWeight: 600,
  fontFamily: 'inherit',
  cursor: 'pointer',
};
const small: React.CSSProperties = { ...big, flex: '0 0 auto', width: 'auto', minWidth: 68, minHeight: 44, padding: '8px 10px', fontSize: 14 };
const primary: React.CSSProperties = { border: '1px solid #4f46e5', background: '#4f46e5', color: '#fff' };
const plain: React.CSSProperties = { border: '1px solid #cbd5e1', background: '#fff', color: '#334155' };
const chip: React.CSSProperties = { minHeight: 36, padding: '6px 12px', borderRadius: 18, borderWidth: 1, borderStyle: 'solid', borderColor: '#cbd5e1', background: '#fff', color: '#334155', fontSize: 13, fontWeight: 600, cursor: 'pointer' };
const chipOn: React.CSSProperties = { background: '#1e293b', borderColor: '#1e293b', color: '#fff' };
