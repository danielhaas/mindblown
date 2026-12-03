/**
 * "Dive in more" under a chapter on the Showcase tab (Showcase 7/12).
 *
 *   - The chapter's topics (core diveTopicItems): "In the showcase" ones
 *     open at once; "New" ones — suggested by the draft, not built for this
 *     reader yet — are built when opened; the reader's own show "Yours",
 *     "Suggested" once they asked to keep one, "Not kept" when the owner
 *     said no.
 *   - "Or dive into …": a free topic, with one example question.
 *
 * Opening a topic asks the server first (POST …/dives/open): a dive on it
 * that is published, the reader's own, or another reader's (reused as a
 * private copy, not built again) opens at once and counts. Nothing yet:
 * the same chat engine as "Ask about this project" (surface 'showcase',
 * `dive`) builds it live — the steps shown as it reads — as a short
 * heading, points and sources, looking in the chapter's sources first.
 * The result is saved as the reader's private dive: they see it again
 * next time, nobody else does. "Keep this in the showcase" turns it into
 * a keep-dive suggestion for the owner.
 *
 * Building needs edit on the map and the map's AI (the chat); without
 * them the published dives still open.
 */
import { useEffect, useRef, useState } from 'react';
import { useMindmapStore } from './store.js';
import {
  diveExampleQuestion,
  diveTopicItems,
  normaliseDiveTitle,
  parseShowcaseAnswer,
  showcaseAnswerText,
  showcaseReadPaths,
  showcaseToolLabel,
  type DiveTopicItem,
  type DiveTopicMark,
  type ShowcaseChangeRequest,
  type ShowcaseChapterView,
  type ShowcaseDive,
} from '@mindblown/core';
import * as api from './api.js';
import { Markdown } from './Markdown.js';
import { sourceLabel, sourceTarget } from './showcase.js';
import { ChangeRequestBadge, ThisIsWrong } from './ShowcaseWrong.js';

const INK = '#1e293b';
const MUTED = '#64748b';
const FAINT = '#94a3b8';
const HAIRLINE = '#e2e8f0';
const ACCENT = '#4f46e5';
const ACCENT_SOFT = '#eef2ff';
const GOOD = '#15803d';
const BAD = '#b91c1c';
const WARN_SOFT = '#fffbeb';
const WARN_LINE = '#fde68a';

type RepoInfo = { docPaths: ReadonlySet<string>; fileWebUrlBase: string } | null;

interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  done: boolean;
}

/** What the box shows below the list: one topic, open or being built. */
type Open =
  | { title: string; state: 'looking' }
  | { title: string; state: 'building'; toolCalls: ToolCall[] }
  | { title: string; state: 'unanswered'; reason: string }
  | { title: string; state: 'error'; message: string }
  | { title: string; state: 'shown'; dive: ShowcaseDive; note: string | null };

const MARK_LABEL: Record<DiveTopicMark, string> = {
  'in-showcase': 'In the showcase',
  new: 'New',
  yours: 'Yours',
  suggested: 'Suggested',
  'not-kept': 'Not kept',
};

export interface ShowcaseDiveInProps {
  mapId: string;
  chapter: ShowcaseChapterView;
  userId: string | null;
  /** May build a private dive and ask to keep it (edit on the map). */
  canBuild: boolean;
  /** The map's AI may run the chat (aiPolicy). */
  aiOn: boolean;
  repo: RepoInfo;
  onOpenDoc: (path: string, hash: string | null) => void;
  /** Something changed on the server (a dive built, reused, kept): reload the showcase. */
  onChanged: () => void;
  /** Open change tickets on this showcase ("This is wrong", 8/12): a dive's are shown on it. */
  changeRequests?: ShowcaseChangeRequest[];
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function ShowcaseDiveIn({ mapId, chapter, userId, canBuild, aiOn, repo, onOpenDoc, onChanged, changeRequests = [] }: ShowcaseDiveInProps) {
  const [open, setOpen] = useState<Open | null>(null);
  const [input, setInput] = useState('');
  const [keeping, setKeeping] = useState<'idle' | 'sending' | { error: string }>('idle');
  const abortRef = useRef<AbortController | null>(null);
  const items = diveTopicItems(chapter, userId);
  const canNew = canBuild && aiOn;
  const busy = open?.state === 'looking' || open?.state === 'building';

  // Leaving: stop a running build. Another chapter gets a fresh box
  // (ShowcaseView keys it by chapter), so nothing is reset here.
  useEffect(() => () => abortRef.current?.abort(), []);

  // The open dive is `?dive=<id>` (store wikiDive): a link to it opens it
  // here; one this reader cannot see (another reader's private dive, a
  // stale id) opens none. Opening another writes it back.
  const linkedDive = useMindmapStore((s) => s.wikiDive);
  const setWikiDive = useMindmapStore((s) => s.setWikiDive);
  const shownDive = open?.state === 'shown' ? open.dive.id : null;
  const wroteDive = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (wroteDive.current === undefined) {
      // Mount: open the linked one if this chapter has it.
      const item = linkedDive ? items.find((i) => i.dive?.id === linkedDive) : undefined;
      wroteDive.current = item ? linkedDive : null;
      if (item?.dive) show(item.title, item.dive);
      else if (linkedDive) setWikiDive(null);
      return;
    }
    if (shownDive === null || shownDive === wroteDive.current) return;
    wroteDive.current = shownDive;
    // A dive's link names its chapter too — the tour may show this one by default.
    useMindmapStore.setState({ wikiChapter: chapter.id, wikiDive: shownDive });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownDive]);

  const show = (title: string, dive: ShowcaseDive, note: string | null = null) => {
    setKeeping('idle');
    setOpen({ title, state: 'shown', dive, note });
  };

  /** A topic with a dive this reader sees: show it, count the open. */
  const openDive = (item: DiveTopicItem & { dive: ShowcaseDive }) => {
    if (busy) return;
    show(item.title, item.dive);
    api.markShowcaseDiveOpened(mapId, item.dive.id).catch(() => {});
  };

  /** A "New" or typed topic: reuse what exists, else build it live and keep it as the reader's private dive. */
  const dive = async (raw: string) => {
    const title = raw.trim().replace(/\s+/g, ' ').slice(0, 200);
    if (!title || !normaliseDiveTitle(title) || busy || !canNew) return;
    const known = items.find((i) => i.dive && normaliseDiveTitle(i.title) === normaliseDiveTitle(title));
    if (known?.dive) return openDive(known as DiveTopicItem & { dive: ShowcaseDive });
    setInput('');
    setKeeping('idle');
    setOpen({ title, state: 'looking' });
    try {
      const found = await api.openShowcaseDiveTopic(mapId, chapter.id, title);
      if (found.dive) {
        show(title, found.dive, found.via === 'reused' ? 'Another reader opened this topic before — here is what was built for them, now yours too.' : null);
        onChanged();
        return;
      }
    } catch (err) {
      setOpen({ title, state: 'error', message: errorText(err) });
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    const toolCalls: ToolCall[] = [];
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    // One segment per turn: the text before a tool call is progress, not the answer (showcaseAnswerText).
    const segments: string[] = [''];
    let answer = '';
    setOpen({ title, state: 'building', toolCalls: [] });
    try {
      for await (const ev of api.aiChat(mapId, [{ role: 'user', content: `Dive into: ${title}` }], {
        surface: 'showcase',
        chapterId: chapter.id,
        dive: title,
        signal: controller.signal,
      })) {
        if (ev.type === 'delta') {
          segments[segments.length - 1] += ev.content ?? '';
          answer = showcaseAnswerText(segments);
        } else if (ev.type === 'tool_call') {
          segments.push('');
          toolCalls.push({ id: ev.id ?? '', name: ev.name ?? '', args: ev.args ?? {}, done: false });
          calls.push({ name: ev.name ?? '', args: ev.args ?? {} });
        } else if (ev.type === 'tool_result') {
          const tc = toolCalls.find((t) => t.id === ev.id && !t.done) ?? toolCalls.find((t) => t.name === ev.name && !t.done);
          if (tc) tc.done = true;
        } else if (ev.type === 'error') throw new Error(ev.message ?? 'The AI stopped with an error.');
        setOpen({ title, state: 'building', toolCalls: toolCalls.map((t) => ({ ...t })) });
      }
      const parsed = parseShowcaseAnswer(answer, [], showcaseReadPaths(calls));
      if (parsed.unanswered || !parsed.body) {
        setOpen({ title, state: 'unanswered', reason: parsed.unanswered ?? 'The AI wrote nothing for this topic.' });
        return;
      }
      const sources = parsed.sources.flatMap((s) => (s.kind === 'file' ? [{ path: s.path, ...(s.section ? { section: s.section } : {}) }] : []));
      const { dive: built } = await api.createShowcaseDive(mapId, chapter.id, { title, body: parsed.body, sources });
      api.markShowcaseDiveOpened(mapId, built.id).catch(() => {});
      show(title, built);
      onChanged();
    } catch (err) {
      setOpen({ title, state: 'error', message: controller.signal.aborted ? 'Stopped.' : errorText(err) });
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  };

  const keep = async (d: ShowcaseDive) => {
    setKeeping('sending');
    try {
      await api.suggestKeepShowcaseDive(mapId, d.id);
      setKeeping('idle');
      if (open?.state === 'shown') setOpen({ ...open, dive: { ...d, state: 'suggested' } });
      onChanged();
    } catch (err) {
      setKeeping({ error: errorText(err) });
    }
  };

  // The open dive as the latest load has it (its state moves when kept or decided).
  const shown = open?.state === 'shown' ? chapter.dives.find((d) => d.id === open.dive.id) ?? open.dive : null;
  const mine = shown != null && userId != null && shown.createdBy === userId;

  return (
    <section aria-label="Dive in more" style={boxStyle}>
      <div style={{ fontSize: 13, fontWeight: 700, color: INK, marginBottom: 8 }}>Dive in more</div>
      {items.length > 0 && (
        <ul style={{ listStyle: 'none', padding: 0, margin: '0 0 10px' }}>
          {items.map((item) => {
            const active = open != null && normaliseDiveTitle(open.title) === normaliseDiveTitle(item.title);
            const enabled = item.dive ? !busy : canNew && !busy;
            return (
              <li key={item.dive?.id ?? item.title} style={{ marginBottom: 4 }}>
                <button
                  type="button"
                  disabled={!enabled}
                  onClick={() => (item.dive ? openDive(item as DiveTopicItem & { dive: ShowcaseDive }) : void dive(item.title))}
                  aria-current={active ? 'true' : undefined}
                  title={!item.dive && !canNew ? (canBuild ? 'The map’s AI is off — new topics cannot be built.' : 'Building a topic needs edit access on this map.') : undefined}
                  style={{ ...topicStyle, ...(active ? { borderColor: ACCENT, background: ACCENT_SOFT } : {}) }}
                >
                  <span style={{ flex: 1, minWidth: 0 }}>{item.title}</span>
                  <span style={{ ...markStyle, ...(item.mark === 'new' ? newMarkStyle : item.mark === 'suggested' ? suggestedMarkStyle : {}) }}>
                    {MARK_LABEL[item.mark]}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {canNew ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void dive(input);
          }}
        >
          <div style={{ display: 'flex', gap: 6 }}>
            <input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Or dive into …"
              aria-label="Or dive into"
              maxLength={200}
              disabled={busy}
              style={inputStyle}
            />
            {busy ? (
              <button type="button" onClick={() => abortRef.current?.abort()} style={buttonStyle} disabled={open?.state !== 'building'}>
                Stop
              </button>
            ) : (
              <button type="submit" disabled={!input.trim()} style={primaryButtonStyle}>
                Dive in
              </button>
            )}
          </div>
          <div style={{ fontSize: 11.5, color: FAINT, marginTop: 4 }}>
            e.g.{' '}
            <button type="button" onClick={() => setInput(diveExampleQuestion(chapter))} disabled={busy} style={linkButtonStyle}>
              {diveExampleQuestion(chapter)}
            </button>
          </div>
        </form>
      ) : (
        items.length === 0 && <div style={{ fontSize: 12, color: MUTED }}>No dive topics for this chapter yet.</div>
      )}

      {open && (
        <div style={{ marginTop: 12 }} aria-label={`Dive: ${open.title}`}>
          {open.state === 'looking' && <div style={{ fontSize: 12, color: MUTED }}>⋯ Looking for “{open.title}”…</div>}
          {open.state === 'building' && (
            <div role="status" aria-live="polite" style={{ fontSize: 12, color: MUTED, lineHeight: 1.7 }}>
              <div style={{ color: INK, fontWeight: 600 }}>Building “{open.title}” for you…</div>
              {open.toolCalls.map((tc, i) => (
                <div key={`${tc.id}:${i}`} style={{ color: tc.done ? FAINT : INK }}>
                  {tc.done ? '✓ ' : '⋯ '}
                  {showcaseToolLabel(tc.name, tc.args)}
                </div>
              ))}
              {open.toolCalls.length === 0 && <div>⋯ Thinking…</div>}
            </div>
          )}
          {open.state === 'unanswered' && (
            <div style={warnStyle}>
              <div style={{ fontWeight: 600, color: INK, marginBottom: 4 }}>The showcase, docs and code do not cover “{open.title}”.</div>
              <div>{open.reason}</div>
            </div>
          )}
          {open.state === 'error' && <div style={{ fontSize: 12, color: BAD }}>{open.message}</div>}
          {shown && open.state === 'shown' && (
            <article style={diveStyle}>
              {open.note && <div style={{ fontSize: 11.5, color: MUTED, marginBottom: 6 }}>{open.note}</div>}
              <div className="mb-md" style={{ fontSize: 13.5 }}>
                <Markdown>{/^#{1,4}\s/.test(shown.body.trim()) ? shown.body : `### ${shown.title}\n\n${shown.body}`}</Markdown>
              </div>
              {/* A dive is judged as a whole (Showcase 8/12). */}
              <ThisIsWrong
                mapId={mapId}
                target={{ diveId: shown.id }}
                quote={shown.body}
                onFiled={onChanged}
                badges={changeRequests
                  .filter((r) => r.diveId === shown.id)
                  .map((r) => (
                    <ChangeRequestBadge key={r.id} request={r} />
                  ))}
              />
              {shown.sources.length > 0 && (
                <div style={{ fontSize: 12, color: MUTED, marginTop: 6, lineHeight: 1.7 }}>
                  <span style={{ fontWeight: 600 }}>Sources: </span>
                  {shown.sources.map((s, i) => {
                    const target = sourceTarget(s, repo);
                    const label = sourceLabel(s);
                    return (
                      <span key={`${s.path}:${i}`}>
                        {i > 0 && ', '}
                        {target.kind === 'doc' ? (
                          <a
                            href="#"
                            onClick={(e) => {
                              e.preventDefault();
                              onOpenDoc(target.path, target.hash);
                            }}
                            style={linkStyle}
                          >
                            {label}
                          </a>
                        ) : target.kind === 'forge' ? (
                          <a href={target.url} target="_blank" rel="noreferrer" style={linkStyle}>
                            {label}
                          </a>
                        ) : (
                          <code>{label}</code>
                        )}
                      </span>
                    );
                  })}
                </div>
              )}
              <div style={{ fontSize: 12, marginTop: 8 }}>
                {shown.state === 'published' && <span style={{ color: MUTED }}>Part of the showcase — every reader sees it.</span>}
                {mine && shown.state === 'private' && canBuild && (
                  <>
                    <span style={{ color: MUTED }}>Only you see this. </span>
                    <button type="button" onClick={() => void keep(shown)} disabled={keeping === 'sending'} style={linkButtonStyle}>
                      {keeping === 'sending' ? 'Suggesting…' : 'Keep this in the showcase'}
                    </button>
                    {typeof keeping === 'object' && <div style={{ color: BAD, marginTop: 4 }}>{keeping.error}</div>}
                  </>
                )}
                {mine && shown.state === 'suggested' && <span style={{ color: GOOD }}>Suggested — the map's owner decides whether every reader gets it.</span>}
                {mine && shown.state === 'rejected' && <span style={{ color: MUTED }}>Not kept in the showcase — it stays yours.</span>}
              </div>
            </article>
          )}
        </div>
      )}
    </section>
  );
}

// ── Styles ───────────────────────────────────────────────────────

const boxStyle: React.CSSProperties = {
  maxWidth: 860,
  boxSizing: 'border-box',
  marginTop: 22,
  padding: '12px 14px',
  background: '#fff',
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 8,
};

const topicStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  width: '100%',
  textAlign: 'left',
  padding: '6px 10px',
  fontSize: 13,
  color: INK,
  background: '#f8fafc',
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 6,
  cursor: 'pointer',
  fontFamily: 'inherit',
};

const markStyle: React.CSSProperties = {
  flex: 'none',
  fontSize: 10.5,
  fontWeight: 600,
  padding: '1px 7px',
  borderRadius: 8,
  color: MUTED,
  background: '#f1f5f9',
};
const newMarkStyle: React.CSSProperties = { color: ACCENT, background: ACCENT_SOFT };
const suggestedMarkStyle: React.CSSProperties = { color: GOOD, background: '#f0fdf4' };

const inputStyle: React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  padding: '6px 8px',
  fontSize: 13,
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 6,
  fontFamily: 'inherit',
  color: INK,
};

const buttonStyle: React.CSSProperties = {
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
const primaryButtonStyle: React.CSSProperties = { ...buttonStyle, background: ACCENT, color: '#fff', border: `1px solid ${ACCENT}` };

const linkButtonStyle: React.CSSProperties = {
  padding: 0,
  border: 'none',
  background: 'none',
  color: ACCENT,
  cursor: 'pointer',
  fontSize: 'inherit',
  fontFamily: 'inherit',
  textAlign: 'left',
};

const linkStyle: React.CSSProperties = { color: ACCENT, textDecoration: 'none' };

const warnStyle: React.CSSProperties = {
  fontSize: 12.5,
  color: MUTED,
  lineHeight: 1.5,
  padding: '10px 12px',
  background: WARN_SOFT,
  border: `1px solid ${WARN_LINE}`,
  borderRadius: 8,
};

const diveStyle: React.CSSProperties = {
  padding: '10px 12px',
  border: `1px solid ${HAIRLINE}`,
  borderLeft: `3px solid ${ACCENT}`,
  borderRadius: 8,
};
