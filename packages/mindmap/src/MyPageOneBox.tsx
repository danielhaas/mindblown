/**
 * My page 6/7 — one box (core myPageBox.ts).
 *
 * One input. What it is — an idea or a question — is guessed from the text
 * (guessOneBoxKind) and shown as a toggle the person flips before sending:
 *
 *   - Idea → POST …/my-page/ideas: through the ticket intake, below the root, parked (later,
 *     outside every version), credited to the person. Said in words:
 *     "Added to later, credited to you. It comes up when the owner reviews
 *     the later list."
 *   - Question → the wiki Ask (ShowcaseAskPanel, embedded, origin
 *     'my-page'): answers from the docs and the map, and links the tickets
 *     it names; "Where is X?" gets the map's matching tickets up front.
 *     Progress while it runs; on a map whose AI policy is local, how long
 *     it takes here — the median of the map's answered Asks, or that the
 *     first one is being timed now.
 *
 * Nothing from here proposes a change or writes into the wiki.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { IDEA_ADDED_TEXT, IDEA_MAX_CHARS, aboutDurationText, guessOneBoxKind, type OneBoxKind } from '@mindblown/core';
import * as api from './api.js';
import { ShowcaseAskPanel, SHOWCASE_ASK_CSS } from './ShowcaseAskPanel.js';
import { MARKDOWN_CSS } from './Markdown.js';
import { wikiPageHref } from './showcase.js';

const NO_CHAPTERS: never[] = [];

type Timing = Awaited<ReturnType<typeof api.fetchMyPageAskTiming>>;

/** What the running Ask says about time: measured on a local map, nothing otherwise. */
export function askTimingNote(timing: Timing | null): string | null {
  if (!timing || timing.policy !== 'local') return null;
  if (timing.typicalMs === null) return "This map's AI runs on a local model, which is slower — the first answer here is being timed now.";
  return `On this map's local model this takes ${aboutDurationText(timing.typicalMs)} (measured over the last ${timing.samples} answer${timing.samples === 1 ? '' : 's'}).`;
}

export function MyPageOneBox({ mapId }: { mapId: string }) {
  const [text, setText] = useState('');
  const [picked, setPicked] = useState<OneBoxKind | null>(null);
  const [sending, setSending] = useState(false);
  const [added, setAdded] = useState<{ title: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [askRequest, setAskRequest] = useState<{ id: number; text: string } | null>(null);
  const [canAsk, setCanAsk] = useState<boolean | null>(null);
  const [timing, setTiming] = useState<Timing | null>(null);
  const [repo, setRepo] = useState<{ docPaths: ReadonlySet<string>; fileWebUrlBase: string } | null>(null);

  const loadTiming = useCallback(() => {
    api
      .fetchMyPageAskTiming(mapId)
      .then(setTiming)
      .catch(() => setTiming(null));
  }, [mapId]);

  useEffect(() => {
    let cancelled = false;
    setCanAsk(null);
    api
      .aiConfig(mapId)
      .then((c) => !cancelled && setCanAsk(!!c.capabilities?.chat))
      .catch(() => !cancelled && setCanAsk(false));
    // The repo's docs: an answer's doc sources open in the wiki. No repo: they stay plain paths.
    api
      .listRepoDocs(mapId)
      .then((l) => !cancelled && setRepo({ docPaths: new Set(l.docs.map((d) => d.path)), fileWebUrlBase: l.repo.fileWebUrlBase }))
      .catch(() => !cancelled && setRepo(null));
    loadTiming();
    return () => {
      cancelled = true;
    };
  }, [mapId, loadTiming]);

  const guessed = useMemo(() => guessOneBoxKind(text), [text]);
  // Questions need the map's AI; without it everything typed here is an idea.
  const kind: OneBoxKind = canAsk === false ? 'idea' : (picked ?? guessed);
  const trimmed = text.trim();

  const submit = async () => {
    if (!trimmed || sending) return;
    setError(null);
    setAdded(null);
    if (kind === 'question') {
      setAskRequest((prev) => ({ id: (prev?.id ?? 0) + 1, text: trimmed }));
      setText('');
      setPicked(null);
      return;
    }
    setSending(true);
    try {
      const r = await api.addMyPageIdea(mapId, trimmed);
      setAdded({ title: r.node.text });
      setText('');
      setPicked(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The idea could not be added.');
    } finally {
      setSending(false);
    }
  };

  const toggle = (k: OneBoxKind, label: string) => {
    const on = kind === k;
    const disabled = k === 'question' && canAsk === false;
    return (
      <button
        type="button"
        role="radio"
        aria-checked={on}
        disabled={disabled}
        onClick={() => setPicked(k)}
        title={disabled ? "Questions need the map's AI, which this map's AI policy turns off." : undefined}
        style={{
          padding: '4px 12px',
          fontSize: 12,
          fontWeight: 600,
          border: `1px solid ${on ? '#2563eb' : '#cbd5e1'}`,
          background: on ? '#2563eb' : '#fff',
          color: on ? '#fff' : disabled ? '#cbd5e1' : '#334155',
          borderRadius: 999,
          cursor: disabled ? 'default' : 'pointer',
          fontFamily: 'inherit',
        }}
      >
        {label}
      </button>
    );
  };

  return (
    <div data-testid="my-page-one-box">
      <style>{`${MARKDOWN_CSS}\n${SHOWCASE_ASK_CSS}`}</style>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <textarea
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            if (!e.target.value.trim()) setPicked(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void submit();
            }
          }}
          maxLength={IDEA_MAX_CHARS}
          rows={2}
          aria-label="An idea or a question"
          placeholder={canAsk === false ? 'I have an idea…' : 'I have an idea… — or ask: Where is the export?'}
          style={{
            width: '100%',
            boxSizing: 'border-box',
            padding: '10px 12px',
            fontSize: 15,
            border: '1px solid #cbd5e1',
            borderRadius: 8,
            fontFamily: 'inherit',
            resize: 'vertical',
          }}
        />
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
          <div role="radiogroup" aria-label="This is" style={{ display: 'flex', gap: 6 }}>
            {toggle('idea', 'Idea')}
            {toggle('question', 'Question')}
          </div>
          <span data-testid="my-page-kind-note" style={{ fontSize: 12, color: '#64748b' }}>
            {canAsk === false
              ? "Questions are off: this map's AI policy turns the AI off."
              : trimmed && picked === null
                ? `Looks like ${guessed === 'idea' ? 'an idea' : 'a question'} — click the other one if not.`
                : ''}
          </span>
          <div style={{ flex: 1 }} />
          <button
            type="submit"
            disabled={!trimmed || sending}
            style={{
              background: '#2563eb',
              color: '#fff',
              border: 'none',
              borderRadius: 8,
              padding: '8px 16px',
              fontSize: 14,
              fontWeight: 600,
              cursor: !trimmed || sending ? 'default' : 'pointer',
              opacity: !trimmed || sending ? 0.5 : 1,
              fontFamily: 'inherit',
            }}
          >
            {kind === 'idea' ? (sending ? 'Adding…' : 'Add idea') : 'Ask'}
          </button>
        </div>
      </form>

      {added && (
        <div role="status" data-testid="my-page-idea-added" style={{ marginTop: 10, fontSize: 13, color: '#15803d' }}>
          «{added.title}» — {IDEA_ADDED_TEXT}
        </div>
      )}
      {error && <div style={{ marginTop: 10, fontSize: 13, color: '#b91c1c' }}>{error}</div>}

      {canAsk && (
        <ShowcaseAskPanel
          key={mapId}
          embedded
          origin="my-page"
          askRequest={askRequest}
          mapId={mapId}
          chapters={NO_CHAPTERS}
          currentChapter={null}
          repo={repo}
          canSuggest={false}
          runningNote={askTimingNote(timing)}
          onTurnDone={loadTiming}
          onOpenChapter={() => {}}
          onOpenDoc={(path, hash) => window.location.assign(`${wikiPageHref(mapId, path)}${hash ? `#${hash}` : ''}`)}
        />
      )}
    </div>
  );
}
