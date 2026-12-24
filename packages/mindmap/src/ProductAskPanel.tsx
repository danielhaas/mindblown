/**
 * "Ask about this product": the Ask box on the product wiki's start page. One
 * question, one answer from the wikis of all its maps the reader can open;
 * every source names its map and opens the page there. The look and the
 * small parts are the map's Ask (ShowcaseAskPanel.tsx); what is read, which
 * AI answers and where an answer may be added is decided on the server
 * (services/productAsk.ts), which sends the finished answer as one event.
 *
 * Says which maps an answer leaves out, of those the reader can open.
 */
import { useEffect, useRef, useState } from 'react';
import { namedProductRefs, productSourceLabel, showcaseAnswerText, type ProductAskAnswer, type ProductAskInfo, type ProductAskMap, type ProductAskSource } from '@mindblown/core';
import * as api from './api.js';
import { Markdown } from './Markdown.js';
import { productPageHref } from './mapOrder.js';
import { go } from './ProductWiki.js';
import { AddToDocs, buttonStyle, DOCS_POLL_MAX_MS, DOCS_POLL_MS, inputStyle, linkButtonStyle, linkStyle, questionStyle, Rating, unknownStyle, type AskRating, type Pending } from './ShowcaseAskPanel.js';

const INK = '#1e293b';
const MUTED = '#64748b';
const FAINT = '#94a3b8';
const GOOD = '#15803d';
const BAD = '#b91c1c';

interface Turn {
  question: string;
  /** Names the maps in the text that streams in. */
  maps: ProductAskMap[];
  /** The text so far, split at each lookup. */
  segments: string[];
  lookups: Array<{ id: string; label: string; done: boolean }>;
  running: boolean;
  error: string | null;
  answer: ProductAskAnswer | null;
  documented?: Pending<api.DocChangeResult>;
  /** The map it is added to. */
  docsMapId?: string;
  rating?: AskRating;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function ProductAskPanel({ productId, onDocsChanged }: { productId: string; onDocsChanged?: () => void }) {
  const [info, setInfo] = useState<ProductAskInfo | null>(null);
  /** Whether Ask is available could not be read: said, not left out. */
  const [infoFailed, setInfoFailed] = useState(false);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState('');
  const abortRef = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const live = useRef(true);
  const running = turns.some((t) => t.running);

  const loadInfo = () => {
    setInfoFailed(false);
    api.getProductAskInfo(productId).then(
      (i) => live.current && setInfo(i),
      () => live.current && setInfoFailed(true),
    );
  };
  useEffect(() => {
    live.current = true;
    loadInfo();
    return () => {
      live.current = false;
      abortRef.current?.abort();
    };
  }, [productId]);

  useEffect(() => {
    if (turns.length > 0) endRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [turns]);

  const patch = (index: number, change: Partial<Turn>) => setTurns((prev) => prev.map((t, i) => (i === index ? { ...t, ...change } : t)));

  const send = async () => {
    const question = input.trim();
    if (!question || running) return;
    setInput('');
    const index = turns.length;
    const after = turns.flatMap((t) => (t.answer?.askId ? [t.answer.askId] : []));
    const turn: Turn = { question, maps: [], segments: [''], lookups: [], running: true, error: null, answer: null };
    setTurns((prev) => [...prev, turn]);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      for await (const ev of api.askProductWiki(productId, question, after, controller.signal)) {
        if (ev.type === 'maps') turn.maps = ev.maps;
        else if (ev.type === 'delta') turn.segments = [...turn.segments.slice(0, -1), turn.segments[turn.segments.length - 1] + ev.content];
        else if (ev.type === 'tool_call') {
          turn.lookups = [...turn.lookups, { id: ev.id, label: ev.label, done: false }];
          turn.segments = [...turn.segments, ''];
        } else if (ev.type === 'tool_result') turn.lookups = turn.lookups.map((l) => (l.id === ev.id ? { ...l, done: true } : l));
        else if (ev.type === 'answer') turn.answer = ev;
        else if (ev.type === 'error') throw new Error(ev.message);
        patch(index, { ...turn });
      }
      const { askId, docs } = turn.answer ?? {};
      const adding = !!askId && docs?.state === 'adding';
      patch(index, { ...turn, running: false, ...(adding ? { documented: { state: 'sending' }, docsMapId: docs.mapId! } : {}) });
      if (adding) followDocs(index, askId);
    } catch (err) {
      patch(index, { ...turn, running: false, error: controller.signal.aborted ? 'Stopped.' : errorText(err) });
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  };

  const documented = (index: number, change: api.DocChangeResult) => {
    patch(index, { documented: { state: 'done', value: change } });
    if (change.status === 'merged') onDocsChanged?.();
  };

  /** The server is writing the answer into a map's docs: follow it until it is a doc change. */
  const followDocs = async (index: number, askId: string) => {
    for (const until = Date.now() + DOCS_POLL_MAX_MS; live.current && Date.now() < until; ) {
      const ask = await api.getProductAsk(productId, askId).catch(() => null);
      if (!live.current) return;
      if (ask?.docs === 'added' && ask.docChange) return documented(index, ask.docChange);
      if (ask?.docs === 'failed' || ask?.docs === 'skipped') {
        return patch(index, { documented: { state: 'error', message: `Not added to the docs: ${(ask.docsNote ?? 'it failed').replace(/[.\s]+$/, '')}.` } });
      }
      await new Promise((r) => setTimeout(r, DOCS_POLL_MS));
    }
    if (live.current) patch(index, { documented: undefined });
  };

  const addToDocs = async (index: number, mapId: string) => {
    patch(index, { documented: { state: 'sending' }, docsMapId: mapId });
    try {
      documented(index, await api.addProductAskToDocs(productId, turns[index].answer!.askId!, mapId));
    } catch (err) {
      patch(index, { documented: { state: 'error', message: errorText(err) } });
    }
  };

  const rate = async (index: number, value: 'up' | 'down' | 'down-open' | 'cancel', note?: string) => {
    if (value === 'cancel') return patch(index, { rating: undefined });
    if (value === 'down-open') return patch(index, { rating: { value } });
    patch(index, { rating: { value, sending: true } });
    try {
      await api.rateProductAsk(productId, turns[index].answer!.askId!, value, note);
      patch(index, { rating: { value, sent: true } });
    } catch (err) {
      patch(index, { rating: { value: value === 'down' ? 'down-open' : value, error: errorText(err) } });
    }
  };

  if (!info && infoFailed) {
    return (
      <p role="alert" style={{ margin: '0 0 18px', fontSize: 13, color: MUTED }}>
        “Ask about this product” could not be loaded.{' '}
        <button type="button" onClick={loadInfo} style={linkButtonStyle}>
          Try again
        </button>
      </p>
    );
  }
  if (!info || (!info.available && turns.length === 0)) return null;
  return (
    <section className="mb-showcase-ask mb-showcase-ask--top" aria-label="Ask about this product">
      <div style={{ padding: '10px 10px 0' }}>
        <div style={{ fontSize: 13, fontWeight: 700, color: INK }}>Ask about this product</div>
        <div style={{ fontSize: 11.5, color: MUTED, marginTop: 2, lineHeight: 1.5 }}>
          Answers from the wikis, code and tickets of all its maps you can open, with sources. You see your questions, and so do admins who can open every map the answer used.
          {info.localOnly && ' A map here allows only the local AI model, so that one answers.'}
        </div>
        <NotCovered maps={info.notCovered} />
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
        style={{ display: 'flex', gap: 6, padding: 10 }}
      >
        <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="Ask a question…" aria-label="Your question" disabled={running} style={inputStyle} />
        {running ? (
          <button type="button" onClick={() => abortRef.current?.abort()} style={buttonStyle}>
            Stop
          </button>
        ) : (
          <button type="submit" disabled={!input.trim()} style={{ ...buttonStyle, background: '#4f46e5', color: '#fff', border: '1px solid #4f46e5' }}>
            Ask
          </button>
        )}
      </form>
      {turns.length > 0 && (
        <div className="mb-showcase-ask-log">
          {turns.map((t, i) => (
            <TurnView key={i} turn={t} productId={productId} onAdd={(mapId) => void addToDocs(i, mapId)} onRate={(value, note) => void rate(i, value, note)} />
          ))}
          <div ref={endRef} />
        </div>
      )}
    </section>
  );
}

/** Only maps this reader can open are named; the server sends no others. */
function NotCovered({ maps }: { maps: ProductAskInfo['notCovered'] }) {
  if (maps.length === 0) return null;
  const list = (reason: 'no-ai' | 'unreadable') => maps.filter((m) => m.reason === reason).map((m) => m.name).join(', ');
  return (
    <div role="note" style={{ fontSize: 11.5, color: MUTED, marginTop: 4, lineHeight: 1.5 }}>
      Some of the product is not covered.
      {list('no-ai') && ` No AI may read: ${list('no-ai')}.`}
      {list('unreadable') && ` The wiki could not be read just now: ${list('unreadable')}.`}
    </div>
  );
}

function TurnView({ turn, productId, onAdd, onRate }: { turn: Turn; productId: string; onAdd: (mapId: string) => void; onRate: (value: 'up' | 'down' | 'down-open' | 'cancel', note?: string) => void }) {
  const a = turn.answer;
  // Until the answer is there: what has streamed in, without the lines meant for the server.
  const body = a ? a.body : namedProductRefs(showcaseAnswerText(turn.segments).replace(/^[ \t*_]*(Sources?|Covered by the docs|Topic|UNANSWERED)[*_]*:.*$/gim, ''), turn.maps).trim();
  return (
    <div style={{ marginBottom: 16 }}>
      <div style={questionStyle}>{turn.question}</div>
      {turn.running && (
        <div role="status" aria-live="polite" style={{ fontSize: 12, color: MUTED, margin: '4px 0 6px', lineHeight: 1.7 }}>
          {turn.lookups.map((l, i) => (
            <div key={`${l.id}:${i}`} style={{ color: l.done ? FAINT : INK }}>
              {l.done ? '✓ ' : '⋯ '}
              {l.label}
            </div>
          ))}
          {turn.lookups.length === 0 && !body && <div>⋯ Thinking…</div>}
        </div>
      )}
      {body && (
        <div className="mb-md mb-showcase-ask-answer">
          <Markdown>{body}</Markdown>
        </div>
      )}
      {a?.unanswered && (
        <div style={unknownStyle}>
          <div style={{ fontWeight: 600, color: INK, marginBottom: 4 }}>I can't answer this from the wikis, the code or the tickets.</div>
          {a.unanswered}
        </div>
      )}
      {a?.stepLimit && !body && (
        <div style={unknownStyle}>
          <div style={{ fontWeight: 600, color: INK, marginBottom: 4 }}>I couldn't finish looking this up.</div>
          It took more lookups than one question may use. Try asking it more narrowly.
        </div>
      )}
      {a && a.sources.length > 0 && (
        <div style={{ fontSize: 12, color: MUTED, marginTop: 6, lineHeight: 1.7 }}>
          <span style={{ fontWeight: 600 }}>Sources: </span>
          {a.sources.map((s, i) => (
            <span key={`${s.kind}:${s.url}`}>
              {i > 0 && ', '}
              <SourceLink source={s} />
            </span>
          ))}
        </div>
      )}
      {a && body && !a.unanswered && a.sources.length === 0 && <div style={{ fontSize: 12, color: FAINT, marginTop: 6 }}>This answer names no source.</div>}
      {a && <NotCovered maps={a.notCovered} />}
      {a?.docs && <Docs docs={a.docs} turn={turn} productId={productId} onAdd={onAdd} />}
      {turn.error && <div style={{ fontSize: 12, color: BAD, marginTop: 6 }}>{turn.error}</div>}
      {!turn.running && a?.askId && <Rating state={turn.rating} onRate={onRate} />}
    </div>
  );
}

function SourceLink({ source }: { source: ProductAskSource }) {
  return (
    <a href={source.url} style={linkStyle} {...(source.kind === 'file' ? { target: '_blank', rel: 'noreferrer' } : {})}>
      {productSourceLabel(source)}
    </a>
  );
}

/** The answer into the docs of one map: on its own, by a click, or after the reader chose the map. */
function Docs({ docs, turn, productId, onAdd }: { docs: NonNullable<ProductAskAnswer['docs']>; turn: Turn; productId: string; onAdd: (mapId: string) => void }) {
  const target = turn.docsMapId ?? docs.mapId;
  const state = turn.documented;
  const name = docs.options.find((o) => o.id === target)?.name;
  if (target && (state || docs.mapId)) {
    return (
      <>
        {name && <div style={{ marginTop: 8, fontSize: 12, color: state?.state === 'done' ? GOOD : MUTED }}>Docs of the map “{name}”:</div>}
        <AddToDocs state={state} auto={docs.state === 'adding'} mapId={target} onAdd={() => onAdd(target)} onOpenDoc={(path, hash) => go.to(productPageHref(productId, target, path, hash))} />
        {!state && docs.note && <div style={{ fontSize: 12, color: FAINT, marginTop: 2 }}>Not added on its own: {docs.note}.</div>}
      </>
    );
  }
  if (docs.options.length === 0) return <div style={{ marginTop: 8, fontSize: 12, color: MUTED }}>Not added to any docs: {docs.note}.</div>;
  return (
    <div role="group" aria-label="Add this to the docs" style={{ marginTop: 8, fontSize: 12, color: MUTED }}>
      Add this to the docs. Which map does it belong to?{' '}
      {docs.options.map((o) => (
        <button key={o.id} type="button" onClick={() => onAdd(o.id)} style={{ ...linkButtonStyle, marginLeft: 8 }}>
          {o.name}
        </button>
      ))}
    </div>
  );
}
