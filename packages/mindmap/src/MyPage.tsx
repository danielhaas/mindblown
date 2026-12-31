/**
 * My page — where an idea-giver lands on a map (roles.ts, the owner's flag
 * on the Share dialog), and anyone's one click away in the view switcher.
 *
 * It opens on one or two sentences and one action, not a wall of cards:
 *
 *   headline  how many of the viewer's ideas are built / in progress, how
 *             many decisions wait for them, and the finish line (the active
 *             version from the same release forecast the Overview reads);
 *   action    something waits for them → "Answer" (opens Waiting for you);
 *             else an idea finished since their last visit → "See what was
 *             built"; else the one box (6/7, MyPageOneBox.tsx).
 *
 * Everything else is a short summary row below, expanding in place
 * (`?open=ideas,waiting` keeps it in a link): Waiting for you (5/7,
 * WaitingForYou.tsx), Your ideas (2/7, YourIdeas.tsx), the one box, and —
 * owner/admins only, never in the headline — Outcome notes to review (4/7,
 * OutcomeDrafts.tsx) and Set up an idea-giver (IdeaGiverSetup.tsx; one line
 * "Idea-giver set up ✓" once someone is). A section with nothing in it is
 * not shown.
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type { MyIdeaRow, PersonEntry } from '@mindblown/core';
import { useMindmapStore } from './store.js';
import * as api from './api.js';
import type { ReleaseForecastResponse } from './api.js';
import { finishLineRelease, finishLineText, firstSentence } from './landing.js';
import { Shell, Muted } from './DigestView.js';
import { YourIdeasList, ideaCounts, ideasSummary } from './YourIdeas.js';
import { MyPageOneBox } from './MyPageOneBox.js';
import { WaitingList, useWaiting } from './WaitingForYou.js';
import { OutcomeDrafts, useOutcomeDrafts } from './OutcomeDrafts.js';
import { IdeaGiverSetup, SETUP_EVENT, SETUP_PARAM } from './IdeaGiverSetup.js';

export type MyPageSection = 'waiting' | 'ideas' | 'box' | 'drafts' | 'setup';
const SECTIONS: readonly MyPageSection[] = ['waiting', 'ideas', 'box', 'drafts', 'setup'];

/** The query param that keeps the expanded rows in a link. */
export const OPEN_PARAM = 'open';

export function readOpenSections(search: string): Set<MyPageSection> {
  const raw = new URLSearchParams(search).get(OPEN_PARAM) ?? '';
  return new Set(raw.split(',').filter((s): s is MyPageSection => (SECTIONS as readonly string[]).includes(s)));
}

function writeOpenSections(open: Set<MyPageSection>) {
  const url = new URL(window.location.href);
  const value = SECTIONS.filter((s) => open.has(s)).join(',');
  if (value) url.searchParams.set(OPEN_PARAM, value);
  else url.searchParams.delete(OPEN_PARAM);
  if (!open.has('setup')) url.searchParams.delete(SETUP_PARAM);
  window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The headline's first sentence, from the viewer's ideas and what waits for them. */
export function myPageHeadline(ideas: MyIdeaRow[], waiting: number): string {
  const decisions = `${plural(waiting, 'thing needs', 'things need')} a decision from you`;
  if (ideas.length === 0) {
    return waiting > 0 ? `${decisions}.` : 'Nothing of yours is on this map yet — share an idea or ask a question.';
  }
  const c = ideaCounts(ideas);
  const built = c.built + c.built_differently;
  let s = `${built} of your ${plural(ideas.length, 'idea', 'ideas')} ${built === 1 ? 'is' : 'are'} built`;
  if (c.in_progress > 0) s += `, ${c.in_progress} in progress`;
  if (waiting > 0) s += ` — ${decisions}`;
  return `${s}.`;
}

export type MyPageAction = 'answer' | 'see-built' | 'box';

/** The one primary action: answer what waits → see a new outcome → the one box. */
export function myPageAction(waiting: number, newOutcomes: number): MyPageAction {
  if (waiting > 0) return 'answer';
  if (newOutcomes > 0) return 'see-built';
  return 'box';
}

const isFinished = (i: MyIdeaRow) => i.state === 'built' || i.state === 'built_differently';

/** Which finished ideas this browser has shown the viewer, per map. */
const seenKey = (mapId: string, userId: string) => `mb-my-page-seen:${mapId}:${userId}`;

/**
 * How many of the viewer's ideas finished since their last visit (this
 * browser). Read once when the ideas arrive and recorded then, so the next
 * visit is quiet. A first visit counts every finished idea — the payoff.
 */
function useNewOutcomes(mapId: string | null, userId: string, ideas: MyIdeaRow[] | null): number {
  const [fresh, setFresh] = useState<{ key: string; n: number } | null>(null);
  const key = mapId ? seenKey(mapId, userId) : null;
  useEffect(() => {
    if (!key || !ideas || fresh?.key === key) return;
    const finished = ideas.filter(isFinished).map((i) => i.id);
    let seen: Set<string> | null = null;
    try {
      const raw = localStorage.getItem(key);
      if (raw) seen = new Set(JSON.parse(raw) as string[]);
    } catch {
      seen = null;
    }
    setFresh({ key, n: finished.filter((id) => !seen?.has(id)).length });
    try {
      localStorage.setItem(key, JSON.stringify(finished));
    } catch {
      // Storage blocked: every visit looks like the first.
    }
  }, [key, ideas, fresh?.key]);
  return fresh?.key === key ? fresh.n : 0;
}

const primaryBtn = {
  background: '#2563eb',
  color: '#fff',
  border: 'none',
  borderRadius: 8,
  padding: '10px 18px',
  fontSize: 14,
  fontWeight: 600,
  cursor: 'pointer',
  fontFamily: 'inherit',
} as const;

function SummaryRow({
  id,
  title,
  summary,
  open,
  onToggle,
  children,
}: {
  id: MyPageSection;
  title: string;
  summary: string;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <section id={`my-page-${id}`} data-testid={`my-page-row-${id}`} style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 10 }}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        style={{
          display: 'flex',
          width: '100%',
          gap: 8,
          alignItems: 'baseline',
          background: 'none',
          border: 'none',
          padding: '12px 16px',
          textAlign: 'left',
          cursor: 'pointer',
          font: 'inherit',
        }}
      >
        <span style={{ color: '#94a3b8', fontSize: 12, width: 10 }}>{open ? '▾' : '▸'}</span>
        <span style={{ fontSize: 15, fontWeight: 600, color: '#0f172a' }}>{title}</span>
        <span data-testid="my-page-row-summary" style={{ fontSize: 14, color: '#64748b' }}>
          — {summary}
        </span>
      </button>
      {open && <div style={{ padding: '0 16px 12px' }}>{children}</div>}
    </section>
  );
}

/** `onOpenMap`: where "Open the map →" goes; the desktop's mindmap when absent (the phone passes its own tab). */
export function MyPage({ onOpenMap }: { onOpenMap?: () => void } = {}) {
  const currentMapId = useMindmapStore((s) => s.currentMapId);
  return currentMapId ? <MyPageFor key={currentMapId} mapId={currentMapId} onOpenMap={onOpenMap} /> : null;
}

function MyPageFor({ mapId, onOpenMap }: { mapId: string; onOpenMap?: () => void }) {
  const currentMap = useMindmapStore((s) => s.currentMap);
  const setActiveView = useMindmapStore((s) => s.setActiveView);
  const mapAccess = useMindmapStore((s) => s.mapAccess);
  const userId = useMindmapStore((s) => s.user?.id ?? '');
  // My page 4/7: the owner/admins review the AI's outcome drafts here.
  const viewerIsAdmin = mapAccess?.mapId === mapId && mapAccess?.permission === 'admin';

  const [forecast, setForecast] = useState<ReleaseForecastResponse | null>(null);
  const [forecastError, setForecastError] = useState<string | null>(null);
  const [ideas, setIdeas] = useState<MyIdeaRow[] | null>(null);
  const [ideasError, setIdeasError] = useState<string | null>(null);
  const waiting = useWaiting(mapId);
  const drafts = useOutcomeDrafts(mapId, viewerIsAdmin);
  const [open, setOpen] = useState<Set<MyPageSection>>(() => readOpenSections(window.location.search));
  // The guided idea-giver setup (admins): the map's people, and who the Share dialog's link picked.
  const [people, setPeople] = useState<PersonEntry[] | null>(null);
  const [setupFor, setSetupFor] = useState<string | null>(() => new URLSearchParams(window.location.search).get(SETUP_PARAM));
  const loadPeople = useCallback(() => api.listPeople(mapId).then((p) => setPeople(p.people), () => setPeople([])), [mapId]);
  useEffect(() => {
    if (viewerIsAdmin) void loadPeople();
  }, [viewerIsAdmin, loadPeople]);
  useEffect(() => {
    const onSetup = (e: Event) => {
      setSetupFor((e as CustomEvent<string>).detail);
      setOpen((o) => new Set(o).add('setup'));
    };
    window.addEventListener(SETUP_EVENT, onSetup);
    return () => window.removeEventListener(SETUP_EVENT, onSetup);
  }, []);

  useEffect(() => {
    let cancelled = false;
    api
      .fetchReleaseForecast(mapId)
      .then((f) => !cancelled && setForecast(f))
      .catch((e) => !cancelled && setForecastError(e instanceof Error ? e.message : 'Failed to load'));
    api
      .fetchMyIdeas(mapId)
      .then((r) => !cancelled && setIdeas(r.ideas))
      .catch((e) => {
        if (cancelled) return;
        setIdeasError(e instanceof Error ? e.message : 'Failed to load');
        setIdeas([]);
      });
    return () => {
      cancelled = true;
    };
  }, [mapId]);

  // The expanded rows live in the address; leaving My page takes them out.
  useEffect(() => {
    writeOpenSections(open);
    return () => writeOpenSections(new Set());
  }, [open]);

  const newOutcomes = useNewOutcomes(mapId, userId, ideasError ? null : ideas);

  const toggle = (s: MyPageSection) => {
    const next = new Set(open);
    if (next.has(s)) next.delete(s);
    else next.add(s);
    setOpen(next);
  };
  const reveal = (s: MyPageSection) => {
    setOpen(new Set(open).add(s));
    requestAnimationFrame(() => document.getElementById(`my-page-${s}`)?.scrollIntoView?.({ behavior: 'smooth', block: 'start' }));
  };

  const oneLine = firstSentence(currentMap?.description);
  const release = forecast ? finishLineRelease(forecast.releases) : null;
  const loading = ideas === null || waiting.items === null;
  const waitingCount = waiting.items?.length ?? 0;
  const ideaGivers = (people ?? []).filter((p) => p.ideaGiver && !p.you);
  const action = myPageAction(waitingCount, newOutcomes);

  const box = (
    <>
      <div style={{ fontSize: 13, fontWeight: 600, color: '#475569', marginBottom: 6 }}>An idea, or a question</div>
      {/* Keyed by map (MyPageFor is): another map starts empty (a question asked here is never re-sent there). */}
      <MyPageOneBox mapId={mapId} />
    </>
  );

  return (
    <Shell>
      <header style={{ marginBottom: 20 }}>
        <h1 style={{ margin: 0, fontSize: 24, fontWeight: 700, color: '#0f172a' }}>{currentMap?.name ?? 'This map'}</h1>
        {oneLine && <p style={{ margin: '6px 0 0', fontSize: 15, color: '#334155' }}>{oneLine}</p>}
      </header>

      <section data-testid="my-page-headline" style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 10, padding: '18px 20px', marginBottom: 16 }}>
        {loading ? (
          <Muted>Loading…</Muted>
        ) : (
          <>
            <p data-testid="my-page-headline-text" style={{ margin: 0, fontSize: 18, fontWeight: 600, color: '#0f172a', lineHeight: 1.4 }}>
              {myPageHeadline(ideas, waitingCount)}
            </p>
            {release && (
              <div data-testid="my-page-finish-line" style={{ marginTop: 6, fontSize: 15, color: '#334155' }}>
                {finishLineText(release)}
              </div>
            )}
            {ideasError && <div style={{ marginTop: 6, fontSize: 13, color: '#b91c1c' }}>Your ideas: {ideasError}</div>}
            {forecastError && <div style={{ marginTop: 6, fontSize: 13, color: '#b91c1c' }}>Finish line: {forecastError}</div>}
            <div style={{ marginTop: 14 }} data-testid="my-page-action">
              {action === 'answer' ? (
                <button type="button" style={primaryBtn} onClick={() => reveal('waiting')}>
                  Answer
                </button>
              ) : action === 'see-built' ? (
                <button type="button" style={primaryBtn} onClick={() => reveal('ideas')}>
                  See what was built
                </button>
              ) : (
                box
              )}
            </div>
          </>
        )}
      </section>

      {!loading && (
        <div style={{ display: 'grid', gap: 10 }}>
          {(waitingCount > 0 || Object.keys(waiting.done).length > 0) && (
            <SummaryRow
              id="waiting"
              title="Waiting for you"
              summary={waitingCount > 0 ? `${waitingCount} to answer` : 'all answered'}
              open={open.has('waiting')}
              onToggle={() => toggle('waiting')}
            >
              <WaitingList mapId={mapId} waiting={waiting} />
            </SummaryRow>
          )}
          {ideas.length > 0 && (
            <SummaryRow id="ideas" title="Your ideas" summary={ideasSummary(ideas)} open={open.has('ideas')} onToggle={() => toggle('ideas')}>
              <YourIdeasList ideas={ideas} />
            </SummaryRow>
          )}
          {action !== 'box' && (
            <SummaryRow id="box" title="An idea, or a question" summary="share one, or ask where something is" open={open.has('box')} onToggle={() => toggle('box')}>
              <MyPageOneBox mapId={mapId} />
            </SummaryRow>
          )}
          {viewerIsAdmin && people && (
            <SummaryRow
              id="setup"
              title={ideaGivers.length > 0 ? 'Idea-giver set up ✓' : 'Set up an idea-giver'}
              summary={ideaGivers.length > 0 ? ideaGivers.map((p) => p.name).join(', ') : 'pick the person, credit their ideas, preview, switch on'}
              open={open.has('setup')}
              onToggle={() => toggle('setup')}
            >
              <IdeaGiverSetup
                mapId={mapId}
                people={people}
                reloadPeople={loadPeople}
                drafts={drafts}
                forecast={forecast}
                initialUserId={setupFor ?? ideaGivers[0]?.userId ?? null}
              />
            </SummaryRow>
          )}
          {viewerIsAdmin && (
            <SummaryRow
              id="drafts"
              title="Outcome notes to review"
              summary={drafts.drafts === null ? '…' : drafts.drafts.length > 0 ? `${plural(drafts.drafts.length, 'draft', 'drafts')} to approve` : 'none waiting'}
              open={open.has('drafts')}
              onToggle={() => toggle('drafts')}
            >
              <OutcomeDrafts mapId={mapId} state={drafts} />
            </SummaryRow>
          )}
        </div>
      )}

      <div style={{ marginTop: 20 }}>
        <button onClick={() => (onOpenMap ? onOpenMap() : setActiveView('mindmap'))} style={{ ...primaryBtn, background: '#fff', color: '#2563eb', border: '1px solid #bfdbfe' }}>
          Open the map →
        </button>
      </div>
    </Shell>
  );
}
