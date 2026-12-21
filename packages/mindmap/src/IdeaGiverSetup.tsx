/**
 * "Set up an idea-giver" — one checklist for the map's owner/admins, on My
 * page (one summary row) and from the Share dialog's Idea-giver checkbox
 * ("Set up guided…"). Five steps in order, each done or not from the data:
 *
 *   1. Pick the person    a person on the map (fleet agents are not on the
 *                         People list); optional: the external documents
 *                         came from them (externalDocsSource)
 *   2. Credit their ideas the People page's CreditIdeas flow; done = at
 *                         least one node credited to them, or skipped
 *   3. Review the notes   the outcome drafts for their ideas; done = none
 *                         left pending
 *   4. Preview My page    their My page, read only, from GET
 *                         …/my-page/preview/:userId (the same ideas their
 *                         own call returns); done = the owner says it looks
 *                         right
 *   5. Switch them on     sets the Idea-giver flag — the only step that
 *                         changes what they see — and shows what they get
 *
 * Only the current step is open; done steps are one line and reopen on a
 * click. With the flag on, the whole thing is one line. What is kept only
 * here, not in data: who was picked, "skip" on step 2, "looks right" on 4.
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type { PersonEntry } from '@mindblown/core';
import * as api from './api.js';
import type { MyPagePreview, ReleaseForecastResponse } from './api.js';
import { CreditIdeas } from './WikiPeople.js';
import { OutcomeDrafts, type OutcomeDraftsState } from './OutcomeDrafts.js';
import { Muted } from './DigestView.js';
import { YourIdeasList, ideasSummary } from './YourIdeas.js';
import { finishLineRelease, finishLineText } from './landing.js';
import { myPageAction, myPageHeadline } from './MyPage.js';

/** The URL parameter / event that opens the setup with a person picked (the Share dialog's link). */
export const SETUP_PARAM = 'setup';
export const SETUP_EVENT = 'mindblown:idea-giver-setup';

export type SetupStep = 'person' | 'credit' | 'notes' | 'preview' | 'switch';
export const SETUP_STEPS: readonly SetupStep[] = ['person', 'credit', 'notes', 'preview', 'switch'];

export interface SetupFacts {
  person: Pick<PersonEntry, 'userId' | 'ideaGiver'> | null;
  /** Nodes credited to them; null while loading. */
  ideas: number | null;
  /** Their outcome drafts still waiting; null while loading. */
  pendingNotes: number | null;
  skippedCredit: boolean;
  previewed: boolean;
}

/** Which steps are done — from the data, plus the owner's skip / "looks right". */
export function setupDone(f: SetupFacts): Record<SetupStep, boolean> {
  const on = f.person?.ideaGiver === true;
  return {
    person: f.person !== null,
    credit: f.person !== null && ((f.ideas ?? 0) > 0 || f.skippedCredit),
    notes: f.person !== null && f.pendingNotes === 0,
    preview: f.person !== null && (f.previewed || on),
    switch: on,
  };
}

/** The first step not done; null when all are. */
export function currentStep(done: Record<SetupStep, boolean>): SetupStep | null {
  return SETUP_STEPS.find((s) => !done[s]) ?? null;
}

/** Ask an open My page to start the setup for `userId` (the Share dialog's link). */
export function openIdeaGiverSetup(userId: string) {
  const url = new URL(window.location.href);
  url.searchParams.set(SETUP_PARAM, userId);
  url.searchParams.set('open', 'setup');
  window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
  window.dispatchEvent(new CustomEvent(SETUP_EVENT, { detail: userId }));
}

const btn = {
  border: '1px solid #cbd5e1',
  background: '#fff',
  borderRadius: 6,
  padding: '5px 12px',
  fontSize: 13,
  cursor: 'pointer',
  fontFamily: 'inherit',
} as const;
const primary = { ...btn, background: '#2563eb', borderColor: '#2563eb', color: '#fff', fontWeight: 600 } as const;
const linkBtn = { background: 'none', border: 'none', padding: 0, color: '#2563eb', cursor: 'pointer', fontSize: 13, fontFamily: 'inherit' } as const;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function Step({
  n,
  title,
  done,
  line,
  open,
  onOpen,
  children,
}: {
  n: number;
  title: string;
  done: boolean;
  line: string;
  open: boolean;
  onOpen: () => void;
  children: ReactNode;
}) {
  return (
    <li data-testid={`setup-step-${n}`} data-done={done} style={{ listStyle: 'none', borderTop: '1px solid #f1f5f9', padding: '8px 0' }}>
      <button
        type="button"
        onClick={onOpen}
        aria-expanded={open}
        style={{ display: 'flex', gap: 8, alignItems: 'baseline', width: '100%', background: 'none', border: 'none', padding: 0, textAlign: 'left', cursor: 'pointer', font: 'inherit' }}
      >
        <span style={{ width: 18, color: done ? '#15803d' : '#94a3b8', fontSize: 13 }}>{done ? '✓' : `${n}.`}</span>
        <span style={{ fontSize: 14, fontWeight: 600, color: '#0f172a' }}>{title}</span>
        {line && <span style={{ fontSize: 13, color: '#64748b' }}>— {line}</span>}
      </button>
      {open && <div style={{ padding: '8px 0 4px 26px' }}>{children}</div>}
    </li>
  );
}

/**
 * The person's My page as they would see it now — the first screen
 * (headline, finish line, the one action) and the rows below — with every
 * control inert. Built from the same helpers as MyPage.tsx. On a first
 * visit every finished idea counts as new, so that is what it shows.
 */
export function MyPagePreviewView({ preview, forecast }: { preview: MyPagePreview; forecast: ReleaseForecastResponse | null }) {
  const { ideas, waiting } = preview;
  const waitingCount = waiting.asks.length + waiting.proposals.length;
  const finished = ideas.filter((i) => i.state === 'built' || i.state === 'built_differently').length;
  const action = myPageAction(waitingCount, finished);
  const release = forecast ? finishLineRelease(forecast.releases) : null;
  return (
    <div data-testid="my-page-preview" style={{ border: '2px dashed #cbd5e1', borderRadius: 10, padding: 14, background: '#f8fafc' }}>
      <div style={{ fontSize: 12, color: '#64748b', marginBottom: 8 }}>
        Preview — {preview.person.name}'s My page, read only. Nothing here can be changed, and they are not told.
      </div>
      <p data-testid="my-page-preview-headline" style={{ margin: 0, fontSize: 17, fontWeight: 600, color: '#0f172a' }}>
        {myPageHeadline(ideas, waitingCount)}
      </p>
      {release && <div style={{ marginTop: 4, fontSize: 14, color: '#334155' }}>{finishLineText(release)}</div>}
      <div style={{ marginTop: 10 }}>
        <button type="button" disabled style={{ ...primary, opacity: 0.6, cursor: 'default' }}>
          {action === 'answer' ? 'Answer' : action === 'see-built' ? 'See what was built' : 'An idea, or a question — the box'}
        </button>
      </div>
      {waitingCount > 0 && (
        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: 14, fontWeight: 600, color: '#0f172a' }}>Waiting for them — {waitingCount} to answer</div>
          <ul style={{ margin: '4px 0 0', paddingLeft: 18, fontSize: 13, color: '#334155' }}>
            {waiting.asks.map((a) => (
              <li key={`ask-${a.askId}`}>{a.title ? `${a.title}: ${a.question}` : a.question}</li>
            ))}
            {waiting.proposals.map((p) => (
              <li key={`p-${p.nodeId}`}>Proposal: {p.title}</li>
            ))}
          </ul>
        </div>
      )}
      {ideas.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: 14, fontWeight: 600, color: '#0f172a', marginBottom: 4 }}>Their ideas — {ideasSummary(ideas)}</div>
          <YourIdeasList ideas={ideas} />
        </div>
      )}
    </div>
  );
}

export function IdeaGiverSetup({
  mapId,
  people,
  reloadPeople,
  drafts,
  forecast,
  initialUserId,
}: {
  mapId: string;
  /** The map's people (no agents), as the People page lists them. */
  people: PersonEntry[];
  reloadPeople: () => Promise<unknown>;
  /** My page's outcome drafts — one list, so approving here shows there too. */
  drafts: OutcomeDraftsState;
  forecast: ReleaseForecastResponse | null;
  initialUserId: string | null;
}) {
  const [userId, setUserId] = useState<string | null>(initialUserId);
  const [preview, setPreview] = useState<MyPagePreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [skippedCredit, setSkippedCredit] = useState(false);
  const [previewed, setPreviewed] = useState(false);
  const [opened, setOpened] = useState<SetupStep | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => setUserId(initialUserId), [initialUserId]);

  const person = people.find((p) => p.userId === userId) ?? null;

  const loadPreview = useCallback(async () => {
    if (!userId) return;
    try {
      setPreview(await api.fetchMyPagePreview(mapId, userId));
      setPreviewError(null);
    } catch (e) {
      setPreviewError(e instanceof Error ? e.message : 'Failed to load');
    }
  }, [mapId, userId]);

  useEffect(() => {
    setPreview(null);
    setPreviewError(null);
    setSkippedCredit(false);
    setPreviewed(false);
    setOpened(null);
    void loadPreview();
  }, [loadPreview]);

  const theirDrafts = drafts.drafts && person ? drafts.drafts.filter((d) => d.userId === person.userId) : null;
  const done = setupDone({
    person,
    ideas: preview?.person.userId === userId ? preview.ideas.length : null,
    pendingNotes: theirDrafts ? theirDrafts.length : null,
    skippedCredit,
    previewed,
  });
  const current = currentStep(done);
  const open = opened ?? current;
  const toggle = (s: SetupStep) => setOpened(open === s ? (current === s ? s : null) : s);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
    } finally {
      setBusy(false);
    }
  };

  const setOn = (on: boolean) =>
    run(async () => {
      await api.setIdeaGiver(mapId, person!.userId, on);
      await reloadPeople();
      setOpened(null);
    });

  const setupDoneFor = people.filter((p) => p.ideaGiver);
  if (current === null && person) {
    return (
      <div data-testid="idea-giver-setup-done" style={{ fontSize: 14, color: '#0f172a' }}>
        Idea-giver set up ✓ — {person.name}{' '}
        <button type="button" style={linkBtn} onClick={() => setOpened(opened === 'switch' ? null : 'switch')}>
          details
        </button>{' '}
        ·{' '}
        <button
          type="button"
          style={linkBtn}
          onClick={() => setUserId(null)}
        >
          set up another
        </button>
        {opened === 'switch' && (
          <div style={{ marginTop: 8 }}>
            <SwitchStep person={person} preview={preview} busy={busy} onSet={setOn} />
          </div>
        )}
      </div>
    );
  }

  const candidates = people.filter((p) => !p.you);
  const ideas = preview?.person.userId === userId ? preview.ideas.length : null;

  return (
    <div data-testid="idea-giver-setup">
      <p style={{ margin: '0 0 6px', fontSize: 13, color: '#64748b' }}>
        Steps 1–4 change nothing {person ? person.name : 'the person'} sees. Only the last one does.
        {setupDoneFor.length > 0 && !person && ` Already set up: ${setupDoneFor.map((p) => p.name).join(', ')}.`}
      </p>
      {error && <div style={{ fontSize: 13, color: '#b91c1c', marginBottom: 6 }}>{error}</div>}
      <ol style={{ margin: 0, padding: 0 }}>
        <Step n={1} title="Pick the person" done={done.person} line={person ? person.name : ''} open={open === 'person'} onOpen={() => toggle('person')}>
          {candidates.length === 0 ? (
            <Muted>Nobody else is on this map yet — invite them on the Share dialog first.</Muted>
          ) : (
            <div style={{ display: 'grid', gap: 8 }}>
              <label style={{ fontSize: 13, color: '#334155' }}>
                Who gives the ideas?{' '}
                <select
                  aria-label="Idea-giver"
                  value={userId ?? ''}
                  onChange={(e) => setUserId(e.target.value || null)}
                  style={{ fontSize: 13, padding: '3px 6px' }}
                >
                  <option value="">Choose…</option>
                  {candidates.map((p) => (
                    <option key={p.userId} value={p.userId}>
                      {p.name}
                      {p.ideaGiver ? ' (set up)' : ''}
                    </option>
                  ))}
                </select>
              </label>
              {person && (
                <label style={{ fontSize: 13, color: '#334155', display: 'flex', gap: 6, alignItems: 'center' }}>
                  <input
                    type="checkbox"
                    checked={person.externalDocsSource}
                    disabled={busy}
                    onChange={(e) => void run(async () => {
                      await api.setExternalDocsSource(mapId, person.userId, e.target.checked);
                      await reloadPeople();
                    })}
                  />
                  Ideas from external documents came from them (one person per map)
                </label>
              )}
              {person && (
                <div>
                  <button type="button" style={primary} onClick={() => setOpened(null)}>
                    Next
                  </button>
                </div>
              )}
            </div>
          )}
        </Step>
        <Step
          n={2}
          title="Credit their ideas"
          done={done.credit}
          line={!person ? '' : ideas === null ? '…' : ideas > 0 ? `${plural(ideas, 'idea', 'ideas')} credited` : skippedCredit ? 'skipped' : 'none yet'}
          open={open === 'credit' && !!person}
          onOpen={() => toggle('credit')}
        >
          {person && (
            <>
              <CreditIdeas
                key={person.userId}
                mapId={mapId}
                person={person}
                links={{}}
                onCredited={() => {
                  setOpened(null);
                  void loadPreview();
                }}
              />
              {!done.credit && (
                <button type="button" style={{ ...linkBtn, marginTop: 6 }} onClick={() => setSkippedCredit(true)}>
                  Skip — they will add their ideas themselves
                </button>
              )}
            </>
          )}
        </Step>
        <Step
          n={3}
          title={'Review the "built differently" notes'}
          done={done.notes}
          line={!person ? '' : theirDrafts === null ? '…' : theirDrafts.length > 0 ? `${plural(theirDrafts.length, 'draft', 'drafts')} to approve` : 'none waiting'}
          open={open === 'notes' && !!person}
          onOpen={() => toggle('notes')}
        >
          {person && <OutcomeDrafts mapId={mapId} state={drafts} userId={person.userId} />}
        </Step>
        <Step
          n={4}
          title={`Preview My page as ${person ? person.name : 'them'}`}
          done={done.preview}
          line={done.preview ? 'checked' : ''}
          open={open === 'preview' && !!person}
          onOpen={() => toggle('preview')}
        >
          {previewError ? (
            <div style={{ fontSize: 13, color: '#b91c1c' }}>{previewError}</div>
          ) : !preview || preview.person.userId !== userId ? (
            <Muted>Loading…</Muted>
          ) : (
            <>
              <MyPagePreviewView preview={preview} forecast={forecast} />
              {!done.preview && (
                <button type="button" style={{ ...primary, marginTop: 8 }} onClick={() => { setPreviewed(true); setOpened(null); }}>
                  Looks right
                </button>
              )}
            </>
          )}
        </Step>
        <Step n={5} title="Switch them on" done={done.switch} line={done.switch ? 'on' : ''} open={open === 'switch' && !!person} onOpen={() => toggle('switch')}>
          {person && <SwitchStep person={person} preview={preview?.person.userId === userId ? preview : null} busy={busy} onSet={setOn} />}
        </Step>
      </ol>
    </div>
  );
}

/** Step 5: what they will get, and the one switch that changes what they see. */
function SwitchStep({ person, preview, busy, onSet }: { person: PersonEntry; preview: MyPagePreview | null; busy: boolean; onSet: (on: boolean) => void }) {
  const mail = preview?.mail ?? null;
  return (
    <div data-testid="setup-switch" style={{ fontSize: 13, color: '#334155', display: 'grid', gap: 6 }}>
      <div>Once on, {person.name} gets:</div>
      <ul style={{ margin: 0, paddingLeft: 18 }}>
        <li>this map opening on My page for them (their access does not change);</li>
        <li>
          a short mail, at most once a day and only when a decision waits for them or one of their ideas is finished
          {mail?.optedOut ? ' — they have switched it off, so none goes until they turn it back on (Settings → Daily mail)' : ''}.
        </li>
      </ul>
      {mail && !mail.optedOut && (
        <div data-testid="setup-mail-preview" style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 6, padding: 8 }}>
          {mail.wouldSend ? (
            <>
              <div style={{ fontWeight: 600 }}>{mail.subject}</div>
              <div style={{ whiteSpace: 'pre-wrap', color: '#475569' }}>{mail.text.split('\n\n')[0]}</div>
            </>
          ) : (
            <Muted>Nothing new for them right now — the first mail goes when something waits for them or an idea is finished.</Muted>
          )}
        </div>
      )}
      <div>
        {person.ideaGiver ? (
          <>
            <span style={{ color: '#15803d' }}>On ✓</span>{' '}
            <button type="button" style={linkBtn} disabled={busy} onClick={() => onSet(false)}>
              Switch off
            </button>
          </>
        ) : (
          <button type="button" style={primary} disabled={busy} onClick={() => onSet(true)}>
            Switch {person.name} on
          </button>
        )}
      </div>
    </div>
  );
}
