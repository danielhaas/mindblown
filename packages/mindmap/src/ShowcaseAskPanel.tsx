/**
 * "Ask about this project" — the reader's chat on the Showcase tab (right
 * panel) and at the top of every Wiki page (`placement="top"`, Wiki 2/5):
 * one component for both. Asked from a wiki page, the page's path goes
 * along (`page`): the AI reads it first, the reader's text stays the
 * question. The in-app chat engine (api.aiChat → POST /api/ai/chat) with
 * surface 'showcase': read-only tools, the answer contract of core
 * showcaseAsk.ts. Three outcomes per question:
 *
 *   - an answer, with its sources (chapters open here, docs as wiki pages —
 *     `?view=wiki&page=…` — other files on the forge) and Mermaid drawn by
 *     Markdown.tsx;
 *   - "can't answer from the sources" → one click sends the question to
 *     the map owner (a question on the Questions card); the reader is told
 *     which ticket the answer will be written on;
 *   - while it runs, what it is reading right now, from the tool calls.
 *
 * Docs first (Showcase 15): an answer a doc of the repo already covers
 * says so and links the doc's section in the Docs tab. An answer the docs
 * do not cover goes into the wiki on its own (#814): the server starts the
 * "Add this to the docs" flow after the answer (ask_saved, docs 'adding')
 * and the panel follows it (GET …/reader-asks/:askId) — the map's AI writes
 * a docs/ section from the code, a second check reads it against the code,
 * and it merges on its own when every guard holds, else its PR waits for a
 * person; the panel says which, and why. When the server skipped it (no
 * repo, the daily limit, a follow-up question) the button is offered.
 *
 * The Ask ends in an answer or a clear "couldn't finish" (#810): a run
 * that used up its steps without an answer never shows the AI's progress
 * notes as one, and offers "Ask the map owner".
 *
 * Each Ask is kept (#811) for the reader and the map's admins only. A
 * reader who may edit can suggest an answer for the showcase: a private
 * dive on the chapter the answer names first (else the open one) and a
 * keep-dive suggestion the owner decides on.
 *
 * Shown only when the map's AI policy lets the chat run (the parent asks
 * /api/ai/config?mapId=); `local` runs on the local model server-side.
 *
 * My page's one box (6/7) embeds it (`embedded`): no header and no box of
 * its own — My page's box sends the question (`askRequest`), with origin
 * 'my-page' (the answer links the tickets it names; nothing goes into the
 * wiki). While it runs, `runningNote` says how long it takes here, next to
 * the seconds so far.
 */
import { useEffect, useRef, useState } from 'react';
import {
  isToolCallText,
  parseShowcaseAnswer,
  showcaseAnswerText,
  showcaseReadPaths,
  showcaseToolLabel,
  type ShowcaseAnswerSource,
  type ShowcaseChapterView,
} from '@mindblown/core';
import * as api from './api.js';
import { Markdown } from './Markdown.js';
import { sourceLabel, sourceTarget, starterQuestions, wikiPageHref } from './showcase.js';

const INK = '#1e293b';
const MUTED = '#64748b';
const FAINT = '#94a3b8';
const HAIRLINE = '#e2e8f0';
const ACCENT = '#4f46e5';
const ACCENT_SOFT = '#eef2ff';
const WARN_SOFT = '#fffbeb';
const WARN_LINE = '#fde68a';
const GOOD = '#15803d';
const BAD = '#b91c1c';

type RepoInfo = { docPaths: ReadonlySet<string>; fileWebUrlBase: string } | null;

interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  result?: unknown;
}

export type Pending<T> ={ state: 'sending' } | { state: 'done'; value: T } | { state: 'error'; message: string };

interface Turn {
  question: string;
  answer: string;
  toolCalls: ToolCall[];
  running: boolean;
  error: string | null;
  asked?: Pending<api.ShowcaseQuestionOutcome>;
  suggested?: Pending<{ chapterTitle: string }>;
  documented?: Pending<api.DocChangeResult>;
  /** documented came from the server on its own (#814), not from the button. */
  autoDocs?: boolean;
  /** The run used up its steps without an answer (#810). */
  stepLimit?: boolean;
  /** The Ask as the server kept it (#811): what the thumbs (#819) rate. */
  askId?: string | null;
  /** When it was sent (ms): the seconds so far, shown with `runningNote`. */
  startedAt?: number;
  /** The reader's thumbs (#819): 'down-open' = the "what was wrong?" box is open. */
  rating?: AskRating;
}

export interface AskRating {
  value: 'up' | 'down' | 'down-open';
  sending?: boolean;
  sent?: boolean;
  error?: string | null;
}

/** How often, and how long, the panel follows a doc change the server started (#814). */
export const DOCS_POLL_MS = 5_000;
export const DOCS_POLL_MAX_MS = 15 * 60_000;

export interface ShowcaseAskPanelProps {
  mapId: string;
  chapters: ShowcaseChapterView[];
  currentChapter: ShowcaseChapterView | null;
  repo: RepoInfo;
  /** May write a private dive and suggest it (edit on the map). */
  canSuggest: boolean;
  onOpenChapter: (chapterId: string) => void;
  onOpenDoc: (path: string, hash: string | null) => void;
  /** The wiki page the reader asks from: goes along as context, read first. */
  page?: string | null;
  /** 'side': the Showcase tab's right column; 'top': a box at the top of the wiki page. */
  placement?: 'side' | 'top';
  /** An "Add this to the docs" merged: the docs changed under the wiki. */
  onDocsChanged?: (change: api.DocChangeResult) => void;
  /** Embedded in another box (My page 6/7): no header, no input — questions come from `askRequest`. */
  embedded?: boolean;
  /** A question to send, from the embedding box; a new `id` sends it. */
  askRequest?: { id: number; text: string } | null;
  /** Text to put in the input, not sent (typed in the map-wide search); a new `id` puts it there. */
  prefill?: { id: number; text: string } | null;
  /** Where the question is asked from (aiChat origin). */
  origin?: 'my-page' | null;
  /** Shown while an answer runs, next to the seconds so far ("This takes about 40 s here."). */
  runningNote?: string | null;
  /** An answer finished (or failed): the embedding box re-reads what depends on it. */
  onTurnDone?: () => void;
}

/** Ctrl / ⌘ / Shift / middle click: the browser opens the wiki link in a new tab or window. */
const newTabClick = (e: React.MouseEvent) => e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0;

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function ShowcaseAskPanel({
  mapId,
  chapters,
  currentChapter,
  repo,
  canSuggest,
  onOpenChapter,
  onOpenDoc,
  page = null,
  placement = 'side',
  onDocsChanged,
  embedded = false,
  askRequest = null,
  prefill = null,
  origin = null,
  runningNote = null,
  onTurnDone,
}: ShowcaseAskPanelProps) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!prefill) return;
    setInput(prefill.text);
    inputRef.current?.focus();
  }, [prefill]);
  const abortRef = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const pollsRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  useEffect(() => {
    const polls = pollsRef.current;
    return () => {
      for (const t of polls) clearTimeout(t);
      polls.clear();
    };
  }, []);
  const running = turns.some((t) => t.running);

  // Leaving (or another map): stop the running answer. Another map gets a
  // fresh panel (ShowcaseView keys it by map), so nothing is cleared here —
  // a reset in a mount effect could run after a fast first question and
  // wipe it.
  useEffect(() => () => abortRef.current?.abort(), [mapId]);

  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: 'end' });
  }, [turns]);

  const patch = (index: number, change: Partial<Turn>) =>
    setTurns((prev) => prev.map((t, i) => (i === index ? { ...t, ...change } : t)));

  const send = async (text: string) => {
    const question = text.trim();
    if (!question || running) return;
    setInput('');
    const index = turns.length;
    const history = turns.flatMap((t) => [
      { role: 'user', content: t.question },
      { role: 'assistant', content: t.answer, toolCalls: t.toolCalls.filter((tc) => tc.result !== undefined) },
    ]);
    const turn: Turn = { question, answer: '', toolCalls: [], running: true, error: null, startedAt: Date.now() };
    setTurns((prev) => [...prev, turn]);

    const controller = new AbortController();
    abortRef.current = controller;
    // One segment per turn: the text before a tool call is progress, not the answer (showcaseAnswerText).
    const segments: string[] = [''];
    let answer = '';
    let stepLimit = false;
    let askId: string | null = null;
    let docsAdding = false;
    const toolCalls: ToolCall[] = [];
    try {
      for await (const ev of api.aiChat(mapId, [...history, { role: 'user', content: question }], {
        surface: 'showcase',
        chapterId: currentChapter?.id ?? null,
        page,
        origin,
        signal: controller.signal,
      })) {
        if (ev.type === 'delta') {
          segments[segments.length - 1] += ev.content ?? '';
          answer = showcaseAnswerText(segments);
        } else if (ev.type === 'tool_call') {
          toolCalls.push({ id: ev.id ?? '', name: ev.name ?? '', args: ev.args ?? {} });
          segments.push('');
        }
        else if (ev.type === 'tool_result') {
          const tc = toolCalls.find((t) => t.id === ev.id) ?? toolCalls.find((t) => t.name === ev.name && t.result === undefined);
          if (tc) tc.result = ev.result;
        } else if (ev.type === 'step_limit') {
          stepLimit = true;
        } else if (ev.type === 'ask_saved') {
          askId = ev.askId ?? null;
          docsAdding = ev.docs === 'adding';
        } else if (ev.type === 'error') throw new Error(ev.message ?? 'The AI stopped with an error.');
        patch(index, { answer, toolCalls: [...toolCalls] });
      }
      // Out of steps with nothing after the last lookup: the notes before it are progress, not an answer.
      const lastSegment = segments[segments.length - 1];
      if (stepLimit && (!lastSegment.trim() || isToolCallText(lastSegment))) answer = '';
      patch(index, {
        answer,
        toolCalls: [...toolCalls],
        running: false,
        stepLimit: stepLimit && !answer,
        askId,
        ...(docsAdding && askId ? { documented: { state: 'sending' as const }, autoDocs: true } : {}),
      });
      if (docsAdding && askId) followDocs(index, askId);
    } catch (err) {
      if (controller.signal.aborted) patch(index, { running: false, error: answer ? null : 'Stopped.' });
      else patch(index, { running: false, error: errorText(err) });
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      onTurnDone?.();
    }
  };

  // The embedding box sends a question: once per request id.
  const sentRequest = useRef<number | null>(null);
  useEffect(() => {
    if (!askRequest || sentRequest.current === askRequest.id) return;
    sentRequest.current = askRequest.id;
    void send(askRequest.text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [askRequest]);

  // The server is writing the answer into the wiki (#814): follow it until it is a doc change.
  const followDocs = (index: number, askId: string) => {
    const started = Date.now();
    const tick = async () => {
      try {
        const ask = await api.getReaderAsk(mapId, askId);
        if (ask.docs === 'added' && ask.docChange) {
          patch(index, { documented: { state: 'done', value: ask.docChange } });
          if (ask.docChange.status === 'merged') onDocsChanged?.(ask.docChange);
          return;
        }
        if (ask.docs === 'failed' || ask.docs === 'skipped') {
          patch(index, { documented: { state: 'error', message: `Not added to the wiki: ${(ask.docsNote ?? 'it failed').replace(/[.\s]+$/, '')}.` } });
          return;
        }
      } catch {
        // A blip: try again until the window closes.
      }
      if (Date.now() - started > DOCS_POLL_MAX_MS) {
        patch(index, { documented: undefined, autoDocs: false });
        return;
      }
      const t = setTimeout(() => {
        pollsRef.current.delete(t);
        void tick();
      }, DOCS_POLL_MS);
      pollsRef.current.add(t);
    };
    void tick();
  };

  const askOwner = async (index: number, reason: string) => {
    patch(index, { asked: { state: 'sending' } });
    try {
      patch(index, { asked: { state: 'done', value: await api.askShowcaseOwner(mapId, turns[index].question, reason) } });
    } catch (err) {
      patch(index, { asked: { state: 'error', message: errorText(err) } });
    }
  };

  const addToDocs = async (index: number) => {
    patch(index, { documented: { state: 'sending' } });
    try {
      // A follow-up ("explain more") is written on the topic the answer restated (#817).
      const topic = parseShowcaseAnswer(turns[index].answer, chapters).topic ?? turns[index].question;
      const change = await api.addAnswerToDocs(mapId, topic);
      patch(index, { documented: { state: 'done', value: change } });
      if (change.status === 'merged') onDocsChanged?.(change);
    } catch (err) {
      patch(index, { documented: { state: 'error', message: errorText(err) } });
    }
  };

  // Thumbs (#819): up is sent at once; down opens "what was wrong?" and is sent from there.
  const rate = async (index: number, value: 'up' | 'down', note?: string) => {
    const askId = turns[index].askId;
    if (!askId) return;
    patch(index, { rating: { value, sending: true } });
    try {
      await api.rateReaderAsk(mapId, askId, value, note);
      patch(index, { rating: { value, sent: true } });
    } catch (err) {
      patch(index, { rating: { value: value === 'down' ? 'down-open' : value, error: errorText(err) } });
    }
  };

  const suggest = async (index: number, body: string, sources: ShowcaseAnswerSource[]) => {
    const named = sources.find((s): s is Extract<ShowcaseAnswerSource, { kind: 'chapter' }> => s.kind === 'chapter');
    const chapter = chapters.find((c) => c.id === named?.chapterId) ?? currentChapter;
    if (!chapter) return;
    patch(index, { suggested: { state: 'sending' } });
    try {
      const files = sources.flatMap((s) => (s.kind === 'file' ? [{ path: s.path, ...(s.section ? { section: s.section } : {}) }] : []));
      const { dive } = await api.createShowcaseDive(mapId, chapter.id, { title: turns[index].question.slice(0, 200), body, sources: files });
      await api.suggestKeepShowcaseDive(mapId, dive.id);
      patch(index, { suggested: { state: 'done', value: { chapterTitle: chapter.title } } });
    } catch (err) {
      patch(index, { suggested: { state: 'error', message: errorText(err) } });
    }
  };

  const top = placement === 'top';
  const form = (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void send(input);
      }}
      style={{ display: 'flex', gap: 6, padding: 10, ...(top ? {} : { borderTop: `1px solid ${HAIRLINE}` }) }}
    >
      <input
        ref={inputRef}
        value={input}
        onChange={(e) => setInput(e.target.value)}
        placeholder={page ? 'Ask about this page or the project…' : 'Ask a question…'}
        aria-label="Your question"
        // The tour's end (Onboarding 1/6) focuses this box from its "Ask" button.
        data-mb-ask-input=""
        disabled={running}
        style={inputStyle}
      />
      {running ? (
        <button type="button" onClick={() => abortRef.current?.abort()} style={buttonStyle}>
          Stop
        </button>
      ) : (
        <button type="submit" disabled={!input.trim()} style={{ ...buttonStyle, background: ACCENT, color: '#fff', border: `1px solid ${ACCENT}` }}>
          Ask
        </button>
      )}
    </form>
  );

  return (
    <aside
      className={embedded ? 'mb-showcase-ask mb-showcase-ask--embedded' : top ? 'mb-showcase-ask mb-showcase-ask--top' : 'mb-showcase-ask'}
      aria-label="Ask about this project"
    >
      {!embedded && (
      <div style={{ padding: top ? '10px 10px 0' : '12px 14px 10px', borderBottom: top ? 'none' : `1px solid ${HAIRLINE}` }}>
        <div style={{ fontSize: 13, fontWeight: 700, color: INK }}>Ask about this project</div>
        <div style={{ fontSize: 11.5, color: MUTED, marginTop: 2, lineHeight: 1.5 }}>
          {top
            ? "Answers from the wiki, the code and the showcase — with sources. Only you and the map's admins see your questions; an answer the wiki lacks is added to it."
            : "Answers from the showcase, the repo's docs and code — with sources. Only you and the map's admins see your questions; an answer the docs lack is added to them."}
        </div>
      </div>
      )}
      {top && !embedded && form}

      {((!top && !embedded) || turns.length > 0) && (
        <div className="mb-showcase-ask-log">
          {!top && !embedded && turns.length === 0 && (
            <div>
              <div style={{ fontSize: 12, color: MUTED, marginBottom: 8 }}>Try asking:</div>
              {starterQuestions().map((q) => (
                <button key={q} type="button" className="mb-showcase-ask-starter" onClick={() => void send(q)}>
                  {q}
                </button>
              ))}
            </div>
          )}
          {turns.map((t, i) => (
            <TurnView
              key={i}
              turn={t}
              mapId={mapId}
              chapters={chapters}
              repo={repo}
              canSuggest={canSuggest && chapters.length > 0}
              onOpenChapter={onOpenChapter}
              onOpenDoc={onOpenDoc}
              runningNote={runningNote}
              canAddToDocs={!origin}
              onAskOwner={(reason) => void askOwner(i, reason)}
              onSuggest={(body, sources) => void suggest(i, body, sources)}
              onAddToDocs={() => void addToDocs(i)}
              onRate={(value, note) =>
                value === 'cancel' ? patch(i, { rating: undefined }) : value === 'down-open' ? patch(i, { rating: { value } }) : void rate(i, value, note)
              }
            />
          ))}
          <div ref={endRef} />
        </div>
      )}

      {!top && !embedded && form}
    </aside>
  );
}

function TurnView({
  turn,
  mapId,
  chapters,
  repo,
  canSuggest,
  onOpenChapter,
  onOpenDoc,
  runningNote = null,
  canAddToDocs = true,
  onAskOwner,
  onSuggest,
  onAddToDocs,
  onRate,
}: {
  turn: Turn;
  runningNote?: string | null;
  /** "Add this to the docs" — never from My page (6/7: no wiki writes from there). */
  canAddToDocs?: boolean;
  mapId: string;
  chapters: ShowcaseChapterView[];
  repo: RepoInfo;
  canSuggest: boolean;
  onOpenChapter: (chapterId: string) => void;
  onOpenDoc: (path: string, hash: string | null) => void;
  onAskOwner: (reason: string) => void;
  onSuggest: (body: string, sources: ShowcaseAnswerSource[]) => void;
  onAddToDocs: () => void;
  onRate: (value: 'up' | 'down' | 'down-open' | 'cancel', note?: string) => void;
}) {
  const parsed = parseShowcaseAnswer(turn.answer, chapters, showcaseReadPaths(turn.toolCalls));
  const done = !turn.running && !turn.error;
  return (
    <div style={{ marginBottom: 16 }}>
      <div style={questionStyle}>{turn.question}</div>

      {turn.running && (
        <div role="status" aria-live="polite" style={{ fontSize: 12, color: MUTED, margin: '4px 0 6px', lineHeight: 1.7 }}>
          {turn.toolCalls.map((tc, i) => (
            <div key={`${tc.id}:${i}`} style={{ color: tc.result === undefined ? INK : FAINT }}>
              {tc.result === undefined ? '⋯ ' : '✓ '}
              {showcaseToolLabel(tc.name, tc.args)}
            </div>
          ))}
          {turn.toolCalls.length === 0 && !turn.answer && <div>⋯ Thinking…</div>}
          {runningNote && turn.startedAt !== undefined && (
            <div data-testid="ask-running-note" style={{ color: FAINT }}>
              <Elapsed since={turn.startedAt} /> so far. {runningNote}
            </div>
          )}
        </div>
      )}

      {parsed.body && !parsed.unanswered && (
        <div className="mb-md mb-showcase-ask-answer">
          <Markdown>{parsed.body}</Markdown>
        </div>
      )}

      {done && turn.stepLimit && !parsed.body && (
        <div style={unknownStyle}>
          <div style={{ fontWeight: 600, color: INK, marginBottom: 4 }}>I couldn't finish looking this up.</div>
          <div style={{ marginBottom: 8 }}>It took more lookups than one question may use. Try asking it more narrowly, or send it to the map owner.</div>
          {!turn.asked || turn.asked.state === 'error' ? (
            <>
              <button type="button" onClick={() => onAskOwner('The AI ran out of lookups before it found the answer.')} style={buttonStyle}>
                Ask the map owner
              </button>
              {turn.asked?.state === 'error' && <div style={{ color: BAD, marginTop: 6 }}>{turn.asked.message}</div>}
            </>
          ) : turn.asked.state === 'sending' ? (
            <div>Sending…</div>
          ) : (
            <div style={{ color: GOOD }}>
              Sent to {turn.asked.value.answerer}
              {turn.asked.value.onQuestionsCard ? ' on the Questions card' : ''}. The answer will be written on the ticket “
              {turn.asked.value.node.text}” on this map.
            </div>
          )}
        </div>
      )}

      {done && parsed.unanswered && (
        <div style={unknownStyle}>
          <div style={{ fontWeight: 600, color: INK, marginBottom: 4 }}>I can't answer this from the showcase, the docs or the code.</div>
          <div style={{ marginBottom: 8 }}>{parsed.unanswered}</div>
          {!turn.asked || turn.asked.state === 'error' ? (
            <>
              <button type="button" onClick={() => onAskOwner(parsed.unanswered!)} style={buttonStyle}>
                Ask the map owner
              </button>
              {turn.asked?.state === 'error' && <div style={{ color: BAD, marginTop: 6 }}>{turn.asked.message}</div>}
            </>
          ) : turn.asked.state === 'sending' ? (
            <div>Sending…</div>
          ) : (
            <div style={{ color: GOOD }}>
              Sent to {turn.asked.value.answerer}
              {turn.asked.value.onQuestionsCard ? ' on the Questions card' : ''}. The answer will be written on the ticket “
              {turn.asked.value.node.text}” on this map.
            </div>
          )}
        </div>
      )}

      {done && parsed.coveredBy && (
        <div style={{ fontSize: 12, color: GOOD, marginTop: 6 }}>
          From the docs:{' '}
          <SourceLink source={{ kind: 'file', ...parsed.coveredBy }} mapId={mapId} repo={repo} onOpenChapter={() => {}} onOpenDoc={onOpenDoc} />
        </div>
      )}

      {done && !parsed.unanswered && parsed.sources.length > 0 && (
        <div style={{ fontSize: 12, color: MUTED, marginTop: 6, lineHeight: 1.7 }}>
          <span style={{ fontWeight: 600 }}>Sources: </span>
          {parsed.sources.map((s, i) => (
            <span key={s.kind === 'chapter' ? s.chapterId : s.kind === 'map' ? 'map' : s.path}>
              {i > 0 && ', '}
              <SourceLink source={s} mapId={mapId} repo={repo} onOpenChapter={onOpenChapter} onOpenDoc={onOpenDoc} />
            </span>
          ))}
        </div>
      )}
      {done && !parsed.unanswered && parsed.body && parsed.sources.length === 0 && (
        <div style={{ fontSize: 12, color: FAINT, marginTop: 6 }}>This answer names no source.</div>
      )}

      {done && !parsed.unanswered && parsed.body && canSuggest && (
        <div style={{ marginTop: 8, fontSize: 12 }}>
          {!turn.suggested || turn.suggested.state === 'error' ? (
            <>
              <button type="button" onClick={() => onSuggest(parsed.body, parsed.sources)} style={linkButtonStyle}>
                Suggest adding this to the showcase
              </button>
              {turn.suggested?.state === 'error' && <div style={{ color: BAD, marginTop: 4 }}>{turn.suggested.message}</div>}
            </>
          ) : turn.suggested.state === 'sending' ? (
            <span style={{ color: MUTED }}>Suggesting…</span>
          ) : (
            <span style={{ color: GOOD }}>
              Suggested for the chapter “{turn.suggested.value.chapterTitle}”. The map's owner decides.
            </span>
          )}
        </div>
      )}

      {/* A status answer (#817) offers the button only for the lasting topic it named — never the status itself. */}
      {done && canAddToDocs && !parsed.unanswered && parsed.body && !parsed.coveredBy && repo && (parsed.topic || !parsed.sources.some((s) => s.kind === 'map')) && (
        <AddToDocs state={turn.documented} auto={!!turn.autoDocs} mapId={mapId} onAdd={onAddToDocs} onOpenDoc={onOpenDoc} />
      )}

      {turn.error && <div style={{ fontSize: 12, color: BAD, marginTop: 6 }}>{turn.error}</div>}

      {!turn.running && turn.askId && <Rating state={turn.rating} onRate={onRate} />}
    </div>
  );
}

/** Whole seconds since `since`, ticking once a second. */
function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return <>{Math.max(0, Math.floor((now - since) / 1000))} s</>;
}

/** Thumbs on an answer (#819): a thumbs down asks what was wrong (optional) and files a ticket to look into it. */
export function Rating({ state, onRate }: { state: AskRating | undefined; onRate: (value: 'up' | 'down' | 'down-open' | 'cancel', note?: string) => void }) {
  const [note, setNote] = useState('');
  if (state?.sent) {
    return (
      <div role="status" style={{ marginTop: 8, fontSize: 12, color: MUTED }}>
        {state.value === 'up' ? 'Thanks — glad it helped.' : 'Thanks — sent to the team to look into. Your question stays private.'}
      </div>
    );
  }
  if (state?.value === 'down-open' || (state?.value === 'down' && state.sending)) {
    return (
      <form
        style={{ marginTop: 8, fontSize: 12 }}
        onSubmit={(e) => {
          e.preventDefault();
          onRate('down', note);
        }}
      >
        <label style={{ display: 'block', color: MUTED, marginBottom: 4 }}>
          What was wrong? (optional)
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={2}
            maxLength={2000}
            style={{ display: 'block', width: '100%', marginTop: 4, fontSize: 12, boxSizing: 'border-box' }}
          />
        </label>
        <button type="submit" disabled={!!state?.sending} style={linkButtonStyle}>
          {state?.sending ? 'Sending…' : 'Send'}
        </button>
        {!state?.sending && (
          <button type="button" onClick={() => onRate('cancel')} style={{ ...linkButtonStyle, marginLeft: 8, color: MUTED }}>
            Cancel
          </button>
        )}
        {state?.error && <span style={{ color: BAD, marginLeft: 8 }}>{state.error}</span>}
      </form>
    );
  }
  return (
    <div style={{ marginTop: 8, fontSize: 12, color: MUTED, display: 'flex', gap: 8, alignItems: 'center' }}>
      <span>Was this helpful?</span>
      <button type="button" aria-label="Helpful" title="Helpful" disabled={!!state?.sending} onClick={() => onRate('up')} style={linkButtonStyle}>
        👍
      </button>
      <button type="button" aria-label="Not helpful" title="Not helpful — tell us what was wrong" disabled={!!state?.sending} onClick={() => onRate('down-open')} style={linkButtonStyle}>
        👎
      </button>
      {state?.error && <span style={{ color: BAD }}>{state.error}</span>}
    </div>
  );
}

/** "Add this to the docs" and what came of it: merged (a link to the section), merging, waiting with the reasons, refused. */
export function AddToDocs({
  state,
  auto,
  mapId,
  onAdd,
  onOpenDoc,
}: {
  state: Pending<api.DocChangeResult> | undefined;
  /** Started by the server on its own (#814). */
  auto: boolean;
  mapId: string;
  onAdd: () => void;
  onOpenDoc: (path: string, hash: string | null) => void;
}) {
  if (!state || state.state === 'error') {
    return (
      <div style={{ marginTop: 8, fontSize: 12 }}>
        <button type="button" onClick={onAdd} style={linkButtonStyle} title="The docs do not cover this yet: write it into the repo's docs/ from the code">
          Add this to the docs
        </button>
        {state?.state === 'error' && <div style={{ color: BAD, marginTop: 4 }}>{state.message}</div>}
      </div>
    );
  }
  if (state.state === 'sending') {
    return (
      <div role="status" style={{ marginTop: 8, fontSize: 12, color: MUTED }}>
        {auto
          ? "The wiki doesn't cover this yet — adding it: writing it from the code and checking it against the code. This takes a few minutes…"
          : 'Writing it from the code and checking it against the code — this takes a minute…'}
      </div>
    );
  }
  const c = state.value;
  const pr = c.pr ? (
    <a href={c.pr.url} target="_blank" rel="noreferrer" style={linkStyle}>
      PR #{c.pr.number}
    </a>
  ) : null;
  const where = c.created ? c.path : `“${c.heading}” in ${c.path}`;
  return (
    <div style={{ marginTop: 8, fontSize: 12, lineHeight: 1.5 }}>
      {c.status === 'merged' && (
        <div style={{ color: GOOD }}>
          Added to the docs:{' '}
          <a
            href={wikiPageHref(mapId, c.path)}
            onClick={(e) => {
              if (newTabClick(e)) return;
              e.preventDefault();
              onOpenDoc(c.path, c.anchor);
            }}
            style={linkStyle}
          >
            {where}
          </a>{' '}
          — checked against the code and merged ({pr}). The next question on this finds it.
        </div>
      )}
      {c.status === 'merging' && <div style={{ color: GOOD }}>Written and checked: {where} merges as soon as the repo's checks finish ({pr}).</div>}
      {c.status === 'waiting' && (
        <div style={{ color: MUTED }}>
          Written as {pr} for {where} — it waits for a person:
          <ul style={{ margin: '4px 0 0 16px', padding: 0 }}>
            {c.reasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        </div>
      )}
      {c.status === 'refused' && (
        <div style={{ color: BAD }}>
          Not added to the docs: {c.reasons.join('; ')}.
        </div>
      )}
    </div>
  );
}

function SourceLink({
  source,
  mapId,
  repo,
  onOpenChapter,
  onOpenDoc,
}: {
  source: ShowcaseAnswerSource;
  mapId: string;
  repo: RepoInfo;
  onOpenChapter: (chapterId: string) => void;
  onOpenDoc: (path: string, hash: string | null) => void;
}) {
  if (source.kind === 'map') {
    // A status answer (#817): its tickets are linked in the answer; this opens the map.
    return (
      <a href={`/?map=${mapId}`} style={linkStyle}>
        the map
      </a>
    );
  }
  if (source.kind === 'chapter') {
    return (
      <a
        href="#"
        onClick={(e) => {
          e.preventDefault();
          onOpenChapter(source.chapterId);
        }}
        style={linkStyle}
      >
        Chapter “{source.title}”
      </a>
    );
  }
  const s = { path: source.path, section: source.section };
  const target = sourceTarget(s, repo);
  const label = sourceLabel(s);
  if (target.kind === 'doc') {
    // A wiki page: links into the wiki, opened in place on a plain click.
    return (
      <a
        href={wikiPageHref(mapId, target.path)}
        onClick={(e) => {
          if (newTabClick(e)) return;
          e.preventDefault();
          onOpenDoc(target.path, target.hash);
        }}
        style={linkStyle}
      >
        {label}
      </a>
    );
  }
  if (target.kind === 'forge') {
    return (
      <a href={target.url} target="_blank" rel="noreferrer" style={linkStyle}>
        {label}
      </a>
    );
  }
  return <code>{label}</code>;
}

// ── Styles ───────────────────────────────────────────────────────

export const questionStyle:React.CSSProperties = {
  marginLeft: 'auto',
  width: 'fit-content',
  maxWidth: '90%',
  padding: '6px 10px',
  fontSize: 13,
  color: INK,
  background: ACCENT_SOFT,
  borderRadius: 10,
  marginBottom: 6,
  whiteSpace: 'pre-wrap',
};

export const unknownStyle:React.CSSProperties = {
  fontSize: 12.5,
  color: MUTED,
  lineHeight: 1.5,
  padding: '10px 12px',
  background: WARN_SOFT,
  border: `1px solid ${WARN_LINE}`,
  borderRadius: 8,
};

export const inputStyle:React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  padding: '6px 8px',
  fontSize: 13,
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 6,
  fontFamily: 'inherit',
  color: INK,
};

export const buttonStyle:React.CSSProperties = {
  padding: '6px 12px',
  fontSize: 12,
  fontWeight: 600,
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 6,
  background: '#fff',
  color: INK,
  cursor: 'pointer',
  fontFamily: 'inherit',
};

export const linkButtonStyle:React.CSSProperties = {
  padding: 0,
  border: 'none',
  background: 'none',
  color: ACCENT,
  cursor: 'pointer',
  fontSize: 12,
  fontFamily: 'inherit',
};

export const linkStyle:React.CSSProperties = { color: ACCENT, textDecoration: 'none' };

export const SHOWCASE_ASK_CSS = `
  .mb-showcase-ask { display: flex; flex-direction: column; min-height: 0; border-left: 1px solid ${HAIRLINE}; background: #fff; }
  .mb-showcase-ask-log { flex: 1; overflow: auto; padding: 12px 14px; min-height: 0; }
  .mb-showcase-ask-starter { display: block; width: 100%; text-align: left; margin-bottom: 6px; padding: 7px 10px; font-size: 12.5px; color: ${INK}; background: #f8fafc; border: 1px solid ${HAIRLINE}; border-radius: 8px; cursor: pointer; font-family: inherit; }
  .mb-showcase-ask-starter:hover { border-color: ${ACCENT}; }
  .mb-showcase-ask-answer { font-size: 13px; }
  .mb-showcase-ask button:disabled { opacity: 0.5; cursor: default; }
  .mb-showcase-ask--top { border-left: none; border: 1px solid ${HAIRLINE}; border-radius: 10px; margin: 0 0 18px; max-width: 860px; }
  .mb-showcase-ask--embedded { border-left: none; }
  .mb-showcase-ask--embedded .mb-showcase-ask-log { padding: 12px 0 0; }
  .mb-showcase-ask--top .mb-showcase-ask-log { max-height: 45vh; border-top: 1px solid ${HAIRLINE}; }
`;
