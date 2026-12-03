/**
 * A tour: the map's guided read-through of what was built (core
 * showcase.ts, GET /api/maps/:id/showcase), read inside the Wiki tab (Wiki
 * 3/5: the Showcase tab is gone; DocsView lists the showcase under "Tours"
 * and mounts this view for the open one, `?view=wiki&tour=…`).
 *
 * Left rail: the "I'm a" audience switch (its suggested chapters marked),
 * the chapters with reading time and a ✓ once read (this browser),
 * "About this showcase" and the Freshness box (Showcase 10/12: sections a
 * merge flagged, being re-checked or with a rewrite waiting, and when it was
 * last checked; a flagged chapter carries ⚠ and a note, and an admin may mark
 * it up to date). Right: one chapter — body (markdown, Mermaid
 * drawn), "Example from the code", "Read more in the wiki" (the chapter's
 * `docs/` pages, by their wiki title, opened in the wiki), "Where this
 * lives" (any other doc in the wiki too, any other file on the forge),
 * Back / Next. At phone width the rail stacks above the chapter.
 *
 * No showcase: an admin's open builds the quick version at once (Showcase
 * 13, POST …/showcase/quick: from the README, docs and map, not the code);
 * a quick version says so, with "Draft a showcase from the code" beside it
 * (ShowcaseDraftButton: a ticket for the map's fleet, whose draft replaces
 * it). When the quick version cannot be built, "Draft a showcase" (or
 * "Start empty" without a repo or fleet). Everyone else "No tour yet". A
 * draft reaches admins only (the server holds it back from the rest),
 * with a Publish button.
 *
 * Under each chapter, "Dive in more" (ShowcaseDiveIn.tsx, Showcase 7/12):
 * its dive topics and a free "dive into …" box, built live for the reader.
 *
 * Admins switch between Read and Review (ShowcaseReview.tsx: suggestions
 * to approve / edit / reject, readers' dive topics by opens, chapter and
 * audience editing, publish / unpublish); the Review switch carries the
 * count of waiting suggestions. A reader sees what became of their own
 * suggestions under the chapter they are about.
 *
 * "This is wrong" (Showcase 8/12, ShowcaseWrong.tsx) under every paragraph
 * of the chapter text (bodyBlocks); a paragraph with an open change ticket
 * carries "Change requested · #N" for every reader.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ShowcaseChapterView, ShowcaseSuggestion, ShowcaseView as ShowcaseData, FleetJournal } from '@mindblown/core';
import { SHOWCASE_QUICK_NOTE, quickShowcaseReplaceNote } from '@mindblown/core';
import * as api from './api.js';
import { useMindmapStore } from './store.js';
import { useIsMapAdmin } from './SetupView.js';
import { queueDocOpen } from './docs.js';
import { MARKDOWN_CSS, Markdown } from './Markdown.js';
import { SHOWCASE_ASK_CSS, ShowcaseAskPanel } from './ShowcaseAskPanel.js';
import { ShowcaseReview } from './ShowcaseReview.js';
import { ShowcaseDiveIn } from './ShowcaseDiveIn.js';
import { ChangeRequestBadge, SHOWCASE_WRONG_CSS, ThisIsWrong } from './ShowcaseWrong.js';
import { ShowcaseDraftButton } from './ShowcaseDraftButton.js';
import { ChapterBody, StatusStrip } from './LiveBlocks.js';
import { LIVE_JOURNAL_DAYS, type LiveInput } from './liveBlocks.js';
import { SuggestDialog } from './SuggestProposal.js';
import {
  aboutLines,
  bodyBlocks,
  chapterReadMinutes,
  freshnessLines,
  isSuggested,
  markChapterRead,
  ownSuggestionLabel,
  pickAudience,
  readChapterIds,
  readerChapters,
  readStoredAudience,
  sourceLabel,
  sourceTarget,
  splitChapterSources,
  staleNote,
  tourAudienceId,
  wikiPageHref,
  suggestionOutcome,
  writeStoredAudience,
} from './showcase.js';

const PAPER = '#f8fafc';
const RAISED = '#ffffff';
const INK = '#1e293b';
const MUTED = '#64748b';
const FAINT = '#94a3b8';
const HAIRLINE = '#e2e8f0';
const ACCENT = '#4f46e5';
const ACCENT_SOFT = '#eef2ff';
const GOOD = '#15803d';
const WARN_SOFT = '#fffbeb';
const WARN_LINE = '#fde68a';
const WARN = '#b45309';

type RepoInfo = { docPaths: ReadonlySet<string>; fileWebUrlBase: string } | null;

export interface ShowcaseViewProps {
  /** The open `?tour=`: an audience id (its tour), or TOUR_DEFAULT / null (the reader's stored audience). */
  tour?: string | null;
  /** The reader switched audience ("I'm a"): the tour follows. */
  onAudienceChange?: (audienceId: string) => void;
  /** Open a repo doc in the wiki (the tour lives there); without it, the doc is queued for the Wiki tab. */
  onOpenDoc?: (path: string, hash: string | null) => void;
  /** A wiki page's title, for "Read more in the wiki: <title>". */
  pageTitle?: (path: string) => string | null;
  /** Every load of the showcase, so the wiki's Tours list follows a publish or a quick build. */
  onLoaded?: (data: ShowcaseData) => void;
  /** Shown under every chapter: the wiki's "Suggest an idea" (Contributions 2/5). */
  chapterFooter?: React.ReactNode;
  /** After Finish, "See what's open": the wiki's open proposals. */
  onSeeOpen?: () => void;
  /** After Finish, back to the wiki's home page. */
  onHome?: () => void;
}

const noTitle = () => null;

export function ShowcaseView({ tour = null, onAudienceChange, onOpenDoc, pageTitle = noTitle, onLoaded, chapterFooter, onSeeOpen, onHome }: ShowcaseViewProps = {}) {
  const mapId = useMindmapStore((s) => s.currentMapId);
  const members = useMindmapStore((s) => s.members);
  const user = useMindmapStore((s) => s.user);
  const currentMap = useMindmapStore((s) => s.currentMap);
  const nodes = useMindmapStore((s) => s.nodes);
  const computed = useMindmapStore((s) => s.computed);
  const versions = useMindmapStore((s) => s.versions);
  const [journal, setJournal] = useState<FleetJournal | null>(null);
  const setActiveView = useMindmapStore((s) => s.setActiveView);
  const isAdmin = useIsMapAdmin();
  const me = useMindmapStore((s) => s.user?.id ?? null);
  const pending = useMindmapStore((s) => s.showcasePending);
  const [mode, setMode] = useState<'read' | 'review'>('read');
  const [mine, setMine] = useState<ShowcaseSuggestion[]>([]);
  const [data, setData] = useState<ShowcaseData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [repo, setRepo] = useState<RepoInfo>(null);
  /** The open chapter is `?chapter=<id>` (store wikiChapter): a link to it opens it. */
  const chapterId = useMindmapStore((s) => s.wikiChapter);
  const setWikiChapter = useMindmapStore((s) => s.setWikiChapter);
  const setWikiDive = useMindmapStore((s) => s.setWikiDive);
  const setChapterId = (id: string | null) => {
    setWikiChapter(id);
    setWikiDive(null);
  };
  const chapterMap = useRef(mapId);
  const [audienceId, setAudienceId] = useState<string | null>(null);
  const [read, setRead] = useState<Set<string>>(new Set());
  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  // "Ask about this project": only where the map's AI policy lets the chat run.
  const [askOn, setAskOn] = useState(false);
  const [marking, setMarking] = useState(false);
  const [freshError, setFreshError] = useState<string | null>(null);
  // The quick version (Showcase 13): built once per map when an admin opens an empty tab.
  const [quickBuilding, setQuickBuilding] = useState(false);
  const [quickError, setQuickError] = useState<string | null>(null);
  const quickTried = useRef<string | null>(null);
  const mapRef = useRef(mapId);
  mapRef.current = mapId;
  const bodyRef = useRef<HTMLElement>(null);
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;

  const load = useCallback(async () => {
    if (!mapId) return;
    try {
      const next = await api.getShowcase(mapId);
      if (mapRef.current !== mapId) return;
      setData(next);
      setError(null);
      onLoadedRef.current?.(next);
      // The reader's own suggestions and what became of them (an admin's list holds everyone's: keep theirs).
      if (next.showcase) {
        api.listShowcaseSuggestions(mapId).then(
          (r) => mapRef.current === mapId && setMine(r.suggestions),
          () => {},
        );
      }
    } catch (err) {
      if (mapRef.current === mapId) setError(err instanceof Error ? err.message : String(err));
    }
  }, [mapId]);

  useEffect(() => {
    setData(null);
    setError(null);
    setRepo(null);
    // Another map: its tour starts where the tour picks (the first mount keeps a linked chapter).
    if (chapterMap.current !== mapId) {
      chapterMap.current = mapId;
      setChapterId(null);
    }
    setPublishError(null);
    setAskOn(false);
    setMine([]);
    setMode('read');
    setJournal(null);
    if (!mapId) return;
    api.aiConfig(mapId).then(
      (cfg) => {
        if (mapRef.current === mapId) setAskOn(cfg.capabilities.chat);
      },
      () => {},
    );
    // Live blocks: what was delivered (with its PR) and which fleet holds a claim.
    // Unreadable: those numbers show "—", the rest still comes from the map.
    api.fetchFleetJournal(mapId, { from: new Date(Date.now() - LIVE_JOURNAL_DAYS * 86_400_000).toISOString() }).then(
      (r) => {
        if (mapRef.current === mapId) setJournal(r.journal);
      },
      () => {},
    );
    setRead(readChapterIds(mapId));
    setAudienceId(readStoredAudience(mapId));
    // The repo's docs tell a doc (opens in the Docs tab) from any other file
    // (opens on the forge). No repo, or it cannot be read: paths stay text.
    api.listRepoDocs(mapId).then(
      (list) => {
        if (mapRef.current === mapId) setRepo({ docPaths: new Set(list.docs.map((d) => d.path)), fileWebUrlBase: list.repo.fileWebUrlBase });
      },
      () => {},
    );
  }, [mapId]);

  // On every map, and again once the admin status settles: the server
  // shows a draft to admins only, and the draft chapters with it.
  useEffect(() => {
    void load();
  }, [isAdmin, load]);

  useEffect(() => {
    if (!mapId || !isAdmin || !data || data.showcase || quickTried.current === mapId) return;
    quickTried.current = mapId;
    setQuickBuilding(true);
    setQuickError(null);
    api.buildQuickShowcase(mapId).then(
      () => {
        if (mapRef.current !== mapId) return;
        setQuickBuilding(false);
        void load();
      },
      (err) => {
        if (mapRef.current !== mapId) return;
        setQuickBuilding(false);
        setQuickError(err instanceof Error ? err.message : String(err));
        // Someone else's open may have built it meanwhile.
        void load();
      },
    );
  }, [mapId, isAdmin, data, load]);

  const showcase = data?.showcase ?? null;
  const chapters = useMemo(() => readerChapters(data?.chapters ?? [], isAdmin), [data, isAdmin]);
  const audience = pickAudience(showcase?.audiences ?? [], tourAudienceId(showcase?.audiences ?? [], tour, audienceId));
  const current =
    chapters.find((c) => c.id === chapterId) ?? chapters.find((c) => isSuggested(audience, c)) ?? chapters[0] ?? null;
  const index = current ? chapters.indexOf(current) : -1;
  // Computed when the reader opens the tab, and again as the map changes under them.
  const live = useMemo<LiveInput | null>(
    () =>
      currentMap && currentMap.id === mapId
        ? {
            nodes,
            computed,
            rootNodeId: currentMap.rootNodeId,
            inboxNodeId: currentMap.githubInboxNodeId ?? null,
            statusWorkflow: currentMap.statusWorkflow,
            versions,
            journal,
            now: new Date(),
          }
        : null,
    [currentMap, mapId, nodes, computed, versions, journal],
  );

  const open = (c: ShowcaseChapterView) => {
    setChapterId(c.id);
    bodyRef.current?.scrollTo?.({ top: 0 });
  };

  const markRead = (c: ShowcaseChapterView) => {
    if (mapId) setRead(markChapterRead(mapId, c.id));
  };

  const publish = async () => {
    if (!mapId || publishing) return;
    setPublishing(true);
    setPublishError(null);
    try {
      await api.setShowcaseStatus(mapId, 'published');
      await load();
    } catch (err) {
      setPublishError(err instanceof Error ? err.message : String(err));
    } finally {
      setPublishing(false);
    }
  };

  const markFresh = async (id: string) => {
    if (!mapId || marking) return;
    setMarking(true);
    try {
      setFreshError(null);
      await api.markShowcaseSectionFresh(mapId, 'chapter', id);
      await load();
    } catch (err) {
      setFreshError(err instanceof Error ? err.message : String(err));
    } finally {
      setMarking(false);
    }
  };

  const openDoc = (path: string, hash: string | null) => {
    if (onOpenDoc) return onOpenDoc(path, hash);
    if (!mapId) return;
    queueDocOpen(mapId, path, hash);
    useMindmapStore.getState().setWikiTour(null);
    setActiveView('wiki');
  };

  if (error) {
    return (
      <div style={containerStyle}>
        <Placeholder title="Could not load the showcase" body={error} />
      </div>
    );
  }
  if (!data) {
    return (
      <div style={containerStyle}>
        <Placeholder title="Loading showcase…" body="" />
      </div>
    );
  }
  if (!showcase && isAdmin && quickBuilding) {
    return (
      <div style={containerStyle}>
        <Placeholder title="Writing a quick version…" body="From the README, the docs and the map — a few seconds. The fleet's full draft from the code can replace it later." />
      </div>
    );
  }
  if (!showcase) {
    return (
      <div style={containerStyle}>
        {isAdmin ? (
          <div style={{ padding: '48px 24px', textAlign: 'center', color: MUTED }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: INK, marginBottom: 6 }}>No tour yet</div>
            <div style={{ fontSize: 13, maxWidth: 380, margin: '0 auto 14px', lineHeight: 1.6 }}>
              A tour walks a reader through what this map built, chapter by chapter, from the code in its repo.
            </div>
            {quickError && (
              <div role="alert" style={{ fontSize: 12, color: '#b91c1c', maxWidth: 380, margin: '0 auto 12px' }}>
                The quick version could not be built: {quickError}
              </div>
            )}
            {/* Drafting from the repo (Showcase 4/12): a ticket for the map's fleet, or "Start empty" without one. */}
            <div style={{ display: 'flex', justifyContent: 'center' }}>
              <ShowcaseDraftButton label="Draft a tour" />
            </div>
          </div>
        ) : (
          <Placeholder title="No tour yet" body="This map has no tour. When its owner publishes one, it shows up here." />
        )}
      </div>
    );
  }

  const nameOf = (userId: string) => members.find((m) => m.userId === userId)?.name ?? null;
  // A suggestion is a private dive first: edit on the map (the server checks again).
  const canSuggest = isAdmin || members.some((m) => m.userId === user?.id && (m.permission === 'edit' || m.permission === 'admin'));
  const myOnChapter = current ? mine.filter((s) => s.suggestedBy === me && s.chapterId === current.id) : [];
  const diveTitle = (diveId: string | null) => (current?.dives.find((d) => d.id === diveId)?.title ?? null);
  // A chapter links the wiki page that explains a thing rather than repeating it (Wiki 3/5).
  const sources = current ? splitChapterSources(current.sources, repo, pageTitle) : { wiki: [], rest: [] };

  return (
    <div style={{ ...containerStyle, display: 'flex', flexDirection: 'column' }}>
      <style>{showcaseCss}</style>
      {isAdmin && (
        <div style={modeBarStyle} role="tablist" aria-label="Showcase mode">
          {(['read', 'review'] as const).map((m) => (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={mode === m}
              onClick={() => setMode(m)}
              style={{ ...modeButtonStyle, ...(mode === m ? modeButtonActiveStyle : {}) }}
            >
              {m === 'read' ? 'Read' : 'Review'}
              {m === 'review' && pending > 0 && <span style={badgeStyle}>{pending}</span>}
            </button>
          ))}
        </div>
      )}
      {isAdmin && mode === 'review' && mapId ? (
        <div style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: '16px 24px 48px' }}>
          <ShowcaseReview mapId={mapId} showcase={showcase} chapters={chapters} nameOf={nameOf} onChanged={load} />
        </div>
      ) : (
      <div className={askOn ? 'mb-showcase-grid mb-showcase-grid-ask' : 'mb-showcase-grid'} style={{ flex: 1, minHeight: 0 }}>
        <aside className="mb-showcase-rail" aria-label="Showcase chapters">
          {showcase.audiences.length > 0 && (
            <div style={{ padding: '12px 14px 10px', borderBottom: `1px solid ${HAIRLINE}` }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: MUTED }}>
                I'm a
                <select
                  value={audience?.id ?? ''}
                  onChange={(e) => {
                    setAudienceId(e.target.value);
                    if (mapId) writeStoredAudience(mapId, e.target.value);
                    onAudienceChange?.(e.target.value);
                  }}
                  style={selectStyle}
                >
                  {showcase.audiences.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.label}
                    </option>
                  ))}
                </select>
              </label>
              {audience && audience.suggestedPath.length > 0 && (
                <div style={{ fontSize: 11, color: FAINT, marginTop: 6 }}>
                  <span style={{ color: ACCENT }}>●</span> suggested for you
                </div>
              )}
            </div>
          )}
          <nav style={{ padding: '6px 0' }}>
            {chapters.length === 0 && <div style={{ padding: '10px 14px', fontSize: 12, color: MUTED }}>No chapters yet.</div>}
            {chapters.map((c, i) => {
              const active = c.id === current?.id;
              const suggested = isSuggested(audience, c);
              return (
                <button
                  key={c.id}
                  type="button"
                  className="mb-showcase-item"
                  onClick={() => open(c)}
                  aria-current={active ? 'true' : undefined}
                  style={{
                    background: active ? ACCENT_SOFT : 'transparent',
                    color: active ? ACCENT : INK,
                    fontWeight: active ? 600 : 400,
                  }}
                >
                  <span style={{ width: 10, color: ACCENT, flex: 'none' }} title={suggested ? 'Suggested for you' : undefined}>
                    {suggested ? '●' : ''}
                  </span>
                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {i + 1}. {c.title}
                    {c.status === 'draft' && <span style={{ color: FAINT, fontWeight: 400 }}> (draft)</span>}
                  </span>
                  {c.stale && (
                    <span style={{ color: WARN, flex: 'none' }} title={staleNote(c.stale)} aria-label="May be out of date">
                      ⚠
                    </span>
                  )}
                  <span style={{ fontSize: 11, color: FAINT, flex: 'none' }}>{chapterReadMinutes(c)} min</span>
                  <span style={{ width: 14, color: GOOD, flex: 'none', textAlign: 'right' }} aria-label={read.has(c.id) ? 'Read' : undefined}>
                    {read.has(c.id) ? '✓' : ''}
                  </span>
                </button>
              );
            })}
          </nav>
          <div style={aboutStyle}>
            <div style={{ fontWeight: 600, color: INK, marginBottom: 4 }}>About this showcase</div>
            {aboutLines(showcase, nameOf).map((line) => (
              <div key={line}>{line}</div>
            ))}
          </div>
          <div style={aboutStyle} aria-label="Freshness">
            <div style={{ fontWeight: 600, color: INK, marginBottom: 4 }}>Freshness</div>
            {freshnessLines(showcase, chapters).map((line) => (
              <div key={line}>{line}</div>
            ))}
          </div>
        </aside>

        <main className="mb-showcase-body" ref={bodyRef}>
          {isAdmin && showcase.quick && (
            <div style={draftBannerStyle} role="note" aria-label="Quick version">
              <span style={{ flex: 1, minWidth: 200 }}>
                <strong>{SHOWCASE_QUICK_NOTE}.</strong> {quickShowcaseReplaceNote(showcase, chapters)}
              </span>
              <ShowcaseDraftButton label="Draft a tour from the code" startEmpty={false} />
            </div>
          )}
          {showcase.status === 'draft' && (
            <div style={draftBannerStyle}>
              <span style={{ flex: 1, minWidth: 200 }}>This showcase is a draft — only the map's admins see it.</span>
              <button type="button" onClick={publish} disabled={publishing} style={primaryButtonStyle}>
                {publishing ? 'Publishing…' : 'Publish'}
              </button>
              {publishError && <span style={{ flexBasis: '100%', color: '#b91c1c', fontSize: 12 }}>{publishError}</span>}
            </div>
          )}
          {current ? (
            <article className="mb-showcase-chapter">
              <div style={{ fontSize: 12, color: FAINT, marginBottom: 4 }}>
                Chapter {index + 1} of {chapters.length} · {chapterReadMinutes(current)} min read
              </div>
              <h1 style={{ fontSize: 24, fontWeight: 700, color: '#0f172a', margin: '0 0 18px' }}>{current.title}</h1>
              {current.stale && (
                <div style={staleBannerStyle} role="note">
                  <span style={{ flex: 1, minWidth: 200 }}>{staleNote(current.stale)}</span>
                  {isAdmin && (
                    <button type="button" onClick={() => void markFresh(current.id)} disabled={marking} style={secondaryButtonStyle}>
                      Still true — mark up to date
                    </button>
                  )}
                  {freshError && <span style={{ flexBasis: '100%', color: '#b91c1c', fontSize: 12 }}>{freshError}</span>}
                </div>
              )}
              {/* "Live from the map" once, at the top of the tour — not on every chapter. */}
              {live && index === 0 && <StatusStrip input={live} />}
              {/* Paragraph by paragraph, each with "This is wrong" and its open change tickets (Showcase 8/12). */}
              <div className="mb-md">
                {bodyBlocks(current.body).map((block, i) => (
                  <div key={`${current.id}:${i}`}>
                    <ChapterBody body={block.text} input={live} />
                    {block.paragraph !== null && mapId && (
                      <ThisIsWrong
                        mapId={mapId}
                        target={{ chapterId: current.id, paragraph: block.paragraph }}
                        quote={block.text}
                        onFiled={() => void load()}
                        badges={(data.changeRequests ?? [])
                          .filter((r) => r.chapterId === current.id && !r.diveId && r.paragraph === block.paragraph)
                          .map((r) => (
                            <ChangeRequestBadge key={r.id} request={r} />
                          ))}
                      />
                    )}
                  </div>
                ))}
              </div>
              {current.example && (
                <section style={exampleStyle} aria-label="Example from the code">
                  <div style={{ fontSize: 12, fontWeight: 600, color: MUTED, marginBottom: 8 }}>Example from the code</div>
                  <div className="mb-md">
                    <Markdown>{current.example}</Markdown>
                  </div>
                </section>
              )}
              {chapterFooter && <div style={{ margin: '14px 0 0' }}>{chapterFooter}</div>}
              {sources.wiki.length > 0 && mapId && (
                <p style={{ fontSize: 13, color: MUTED, margin: '18px 0 0', lineHeight: 1.7 }} aria-label="Read more in the wiki">
                  <span style={{ fontWeight: 600 }}>Read more in the wiki: </span>
                  {sources.wiki.map((w, i) => (
                    <span key={w.path}>
                      {i > 0 && ', '}
                      <a
                        href={wikiPageHref(mapId, w.path)}
                        title={w.path}
                        onClick={(e) => {
                          if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
                          e.preventDefault();
                          openDoc(w.path, w.hash);
                        }}
                        style={linkStyle}
                      >
                        {w.title}
                      </a>
                    </span>
                  ))}
                </p>
              )}
              {sources.rest.length > 0 && (
                <p style={{ fontSize: 13, color: MUTED, margin: '18px 0 0', lineHeight: 1.7 }}>
                  <span style={{ fontWeight: 600 }}>Where this lives: </span>
                  {sources.rest.map((s, i) => {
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
                              openDoc(target.path, target.hash);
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
                </p>
              )}
              {mapId && (
                <ShowcaseDiveIn
                  key={`${mapId}:${current.id}`}
                  mapId={mapId}
                  chapter={current}
                  userId={me}
                  canBuild={canSuggest}
                  aiOn={askOn}
                  repo={repo}
                  onOpenDoc={openDoc}
                  onChanged={() => void load()}
                  changeRequests={data.changeRequests ?? []}
                />
              )}
              {myOnChapter.length > 0 && (
                <section aria-label="Your suggestions" style={{ marginTop: 22, fontSize: 12.5, color: MUTED, lineHeight: 1.7 }}>
                  <div style={{ fontWeight: 600, color: INK }}>Your suggestions</div>
                  {myOnChapter.map((s) => (
                    <div key={s.id}>
                      {ownSuggestionLabel(s, diveTitle(s.diveId))}:{' '}
                      <span style={{ color: s.status === 'approved' ? GOOD : s.status === 'rejected' ? '#b91c1c' : INK }}>{suggestionOutcome(s)}</span>
                    </div>
                  ))}
                </section>
              )}
              <div style={{ display: 'flex', gap: 8, marginTop: 28, paddingTop: 16, borderTop: `1px solid ${HAIRLINE}` }}>
                <button type="button" disabled={index <= 0} onClick={() => open(chapters[index - 1])} style={secondaryButtonStyle}>
                  ← Back
                </button>
                <span style={{ flex: 1 }} />
                {index < chapters.length - 1 ? (
                  <button
                    type="button"
                    onClick={() => {
                      markRead(current);
                      open(chapters[index + 1]);
                    }}
                    style={primaryButtonStyle}
                  >
                    Next: {chapters[index + 1].title} →
                  </button>
                ) : (
                  <button type="button" onClick={() => markRead(current)} disabled={read.has(current.id)} style={primaryButtonStyle}>
                    {read.has(current.id) ? 'Finished ✓' : 'Finish'}
                  </button>
                )}
              </div>
              {index === chapters.length - 1 && mapId && (
                <TourEnd mapId={mapId} askOn={askOn} finished={read.has(current.id)} onSeeOpen={onSeeOpen} onHome={onHome} />
              )}
            </article>
          ) : (
            <Placeholder title="No chapters yet" body={isAdmin ? 'Add chapters through the API or an agent (update_showcase_chapter).' : ''} />
          )}
        </main>
        {askOn && mapId && (
          <ShowcaseAskPanel
            key={mapId}
            mapId={mapId}
            chapters={chapters}
            currentChapter={current}
            repo={repo}
            canSuggest={canSuggest}
            onOpenChapter={(id) => {
              const c = chapters.find((x) => x.id === id);
              if (c) open(c);
            }}
            onOpenDoc={openDoc}
          />
        )}
      </div>
      )}
    </div>
  );
}

/** "From the tour: …" — what "Tell the team" starts the idea with. */
export const FROM_THE_TOUR = 'From the tour: ';

/** Focus the Ask box (the tour's, or the wiki page's): only you see what you ask there. */
export function focusAskBox(): boolean {
  const input = document.querySelector<HTMLInputElement>('input[data-mb-ask-input]');
  input?.scrollIntoView?.({ block: 'center' });
  input?.focus();
  return !!input;
}

/**
 * The tour's last word (Onboarding 1/6): "Anything unclear? Anything you'd
 * do differently?" with two ways to answer — Ask (the private Ask box;
 * without the map's AI there is none, so no button) and Tell the team
 * ("Suggest an idea", started with "From the tour: "). Once the reader
 * pressed Finish: what to do next — Ask, see what's open, suggest
 * something — and the way back to the wiki home.
 */
export function TourEnd({
  mapId,
  askOn,
  finished = false,
  onSeeOpen,
  onHome,
}: {
  mapId: string;
  askOn: boolean;
  finished?: boolean;
  onSeeOpen?: () => void;
  onHome?: () => void;
}) {
  const [suggesting, setSuggesting] = useState(false);
  const noAi = useMindmapStore((s) => s.currentMap?.aiPolicy === 'none');
  return (
    <section aria-label="End of the tour" style={{ marginTop: 20, padding: '14px 16px', borderRadius: 8, background: '#f8fafc', border: `1px solid ${HAIRLINE}` }}>
      {finished ? (
        <>
          <div style={{ fontSize: 14, fontWeight: 600, color: GOOD }}>Done ✓</div>
          <div style={{ fontSize: 13, color: INK, marginTop: 4 }}>
            Next, try {askOn ? 'Ask, ' : ''}see what's open, or suggest something.
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
            {askOn && (
              <button type="button" onClick={focusAskBox} style={primaryButtonStyle}>
                Ask
              </button>
            )}
            {onSeeOpen && (
              <button type="button" onClick={onSeeOpen} style={secondaryButtonStyle}>
                See what's open
              </button>
            )}
            <button type="button" onClick={() => setSuggesting(true)} style={secondaryButtonStyle}>
              Suggest something
            </button>
            {onHome && (
              <button type="button" onClick={onHome} style={secondaryButtonStyle}>
                Back to the wiki home
              </button>
            )}
          </div>
        </>
      ) : (
        <>
          <div style={{ fontSize: 14, fontWeight: 600, color: INK }}>Anything unclear? Anything you'd do differently?</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginTop: 10 }}>
            {askOn && (
              <button type="button" onClick={focusAskBox} title="Only you see what you ask" style={primaryButtonStyle}>
                Ask
              </button>
            )}
            <button type="button" onClick={() => setSuggesting(true)} title="Everyone on the map sees it" style={askOn ? secondaryButtonStyle : primaryButtonStyle}>
              Tell the team
            </button>
            <span style={{ fontSize: 12, color: MUTED }}>
              {askOn ? 'Ask is private, only you see it. Tell the team files an idea everyone sees.' : 'Tell the team files an idea everyone sees.'}
            </span>
          </div>
        </>
      )}
      {suggesting && (
        <SuggestDialog mapId={mapId} kind="addition" noAi={noAi} initialText={finished ? '' : FROM_THE_TOUR} onClose={() => setSuggesting(false)} />
      )}
    </section>
  );
}

function Placeholder({ title, body }: { title: string; body: string }) {
  return (
    <div style={{ padding: '48px 24px', textAlign: 'center', color: MUTED }}>
      <div style={{ fontSize: 14, fontWeight: 600, color: INK, marginBottom: 6 }}>{title}</div>
      {body && <div style={{ fontSize: 13, maxWidth: 380, margin: '0 auto', lineHeight: 1.6 }}>{body}</div>}
    </div>
  );
}

// ── Styles ───────────────────────────────────────────────────────

const containerStyle: React.CSSProperties = { height: '100%', background: PAPER, overflow: 'hidden' };

const modeBarStyle: React.CSSProperties = {
  display: 'flex',
  gap: 2,
  padding: '6px 14px',
  borderBottom: `1px solid ${HAIRLINE}`,
  background: RAISED,
  flex: 'none',
};
const modeButtonStyle: React.CSSProperties = {
  padding: '3px 12px',
  fontSize: 12,
  fontWeight: 500,
  border: 'none',
  borderRadius: 4,
  background: 'transparent',
  color: MUTED,
  cursor: 'pointer',
  fontFamily: 'inherit',
};
const modeButtonActiveStyle: React.CSSProperties = { background: ACCENT_SOFT, color: ACCENT, fontWeight: 600 };
const badgeStyle: React.CSSProperties = {
  marginLeft: 5,
  padding: '0 6px',
  borderRadius: 8,
  background: ACCENT,
  color: '#fff',
  fontSize: 10.5,
  fontWeight: 600,
};

const selectStyle: React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  padding: '4px 6px',
  fontSize: 12,
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 6,
  background: RAISED,
  color: INK,
  fontFamily: 'inherit',
};

const aboutStyle: React.CSSProperties = {
  margin: '8px 14px 14px',
  padding: '10px 12px',
  fontSize: 12,
  lineHeight: 1.6,
  color: MUTED,
  background: PAPER,
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 8,
};

const draftBannerStyle: React.CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: 10,
  padding: '8px 12px',
  marginBottom: 18,
  fontSize: 13,
  color: INK,
  background: WARN_SOFT,
  border: `1px solid ${WARN_LINE}`,
  borderRadius: 8,
  maxWidth: 860,
  boxSizing: 'border-box',
};

const staleBannerStyle: React.CSSProperties = { ...draftBannerStyle, fontSize: 12.5, color: WARN };

const exampleStyle: React.CSSProperties = {
  maxWidth: 860,
  boxSizing: 'border-box',
  margin: '8px 0 0',
  padding: '12px 14px 2px',
  background: RAISED,
  border: `1px solid ${HAIRLINE}`,
  borderLeft: `3px solid ${ACCENT}`,
  borderRadius: 8,
};

const linkStyle: React.CSSProperties = { color: ACCENT, textDecoration: 'none' };

const secondaryButtonStyle: React.CSSProperties = {
  padding: '6px 12px',
  fontSize: 12,
  fontWeight: 600,
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 6,
  background: RAISED,
  color: INK,
  cursor: 'pointer',
  fontFamily: 'inherit',
};

const primaryButtonStyle: React.CSSProperties = {
  ...secondaryButtonStyle,
  border: `1px solid ${ACCENT}`,
  background: ACCENT,
  color: '#fff',
  maxWidth: '100%',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};

const showcaseCss = `
  .mb-showcase-grid { display: grid; grid-template-columns: 280px minmax(0, 1fr); height: 100%; }
  .mb-showcase-rail { overflow: auto; min-height: 0; border-right: 1px solid ${HAIRLINE}; background: ${RAISED}; }
  .mb-showcase-item { display: flex; align-items: baseline; gap: 6px; width: 100%; text-align: left; border: none; padding: 6px 14px 6px 8px; font-size: 12.5px; cursor: pointer; font-family: inherit; }
  .mb-showcase-item:hover { background: ${PAPER}; }
  .mb-showcase-body { overflow: auto; padding: 24px 32px 64px; min-height: 0; }
  .mb-showcase-chapter { max-width: 860px; }
  .mb-showcase-body button:disabled { opacity: 0.5; cursor: default; }
  .mb-showcase-grid-ask { grid-template-columns: 280px minmax(0, 1fr) 360px; }
  ${MARKDOWN_CSS}
  ${SHOWCASE_ASK_CSS}
  ${SHOWCASE_WRONG_CSS}
  @media (max-width: 1100px) {
    .mb-showcase-grid-ask { grid-template-columns: 240px minmax(0, 1fr); grid-template-rows: minmax(0, 1fr) minmax(0, 45%); }
    .mb-showcase-grid-ask .mb-showcase-ask { grid-column: 1 / -1; border-left: none; border-top: 1px solid ${HAIRLINE}; }
  }
  @media (max-width: 760px) {
    .mb-showcase-grid, .mb-showcase-grid-ask { grid-template-columns: 1fr; grid-template-rows: auto minmax(0, 1fr); }
    .mb-showcase-grid-ask { grid-template-rows: auto minmax(0, 1fr) minmax(0, 45%); }
    .mb-showcase-grid-ask .mb-showcase-ask { grid-column: auto; }
    .mb-showcase-rail { border-right: none; border-bottom: 1px solid ${HAIRLINE}; max-height: 40vh; }
    .mb-showcase-body { padding: 16px; }
  }
`;
