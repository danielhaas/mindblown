/**
 * The "Wiki" setup card (map admins; core wikiSetup.ts, server
 * services/wikiSetup.ts): which wiki steps are still open on this map —
 * repo, AI, docs filled, structure (topics and "Start here"), tour drafted, tour published, weekly docs check,
 * weekly mail, what readers see — each done, open or not possible (why),
 * with one button that finishes it. Every button is an existing action;
 * publishing the tour stays the owner's click in the tour.
 *
 * On the Wiki tab (top, collapsible) — shown whatever the map's setup
 * checklist says, so a map set up long ago gets it too — and as one line in
 * the "Set up this project" card of guided onboarding (`compact`), which
 * opens the Wiki tab.
 *
 * The owner dismisses steps they do not want (stored per map); "Wiki ready
 * ✓" once every other step is done.
 */
import { useCallback, useEffect, useState } from 'react';
import { WEEKDAY_NAMES, type WikiSetupStatus, type WikiSetupStep, type WikiSetupStepId } from '@mindblown/core';
import * as api from './api.js';
import { useIsMapAdmin } from './SetupView.js';
import { openSettings } from './settingsLink.js';
import { useMindmapStore } from './store.js';

const collapsedKey = (mapId: string) => `mindblown:wiki-setup-collapsed:${mapId}`;

function readCollapsed(mapId: string): boolean | null {
  try {
    const v = window.localStorage.getItem(collapsedKey(mapId));
    return v === null ? null : v === '1';
  } catch {
    return null;
  }
}

function writeCollapsed(mapId: string, collapsed: boolean): void {
  try {
    window.localStorage.setItem(collapsedKey(mapId), collapsed ? '1' : '0');
  } catch {
    // This session only.
  }
}

const MARK: Record<WikiSetupStep['state'], { sign: string; color: string }> = {
  done: { sign: '✓', color: '#16a34a' },
  open: { sign: '○', color: '#d97706' },
  unavailable: { sign: '–', color: '#94a3b8' },
};

const button: React.CSSProperties = { fontSize: 12, padding: '3px 10px', borderRadius: 6, border: '1px solid #3b82f6', background: '#3b82f6', color: '#fff', cursor: 'pointer', fontFamily: 'inherit', fontWeight: 600 };
const link: React.CSSProperties = { fontSize: 11, border: 'none', background: 'none', color: '#64748b', cursor: 'pointer', padding: 0, fontFamily: 'inherit', textDecoration: 'underline' };

/** The status of the open map's wiki, read again after every action. Null until read (or for non-admins). */
function useWikiSetup(mapId: string | null, enabled: boolean) {
  const [status, setStatus] = useState<WikiSetupStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    if (!mapId || !enabled) return;
    try {
      setStatus(await api.getWikiSetup(mapId));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [mapId, enabled]);
  useEffect(() => {
    setStatus(null);
    setError(null);
    void reload();
  }, [reload]);
  return { status, setStatus, error, reload };
}

export function WikiSetupCard({ onOpenTour, onReviewStructure, compact = false }: { onOpenTour?: () => void; /** Opens the review of the proposed structure. */ onReviewStructure?: () => void; compact?: boolean }) {
  const mapId = useMindmapStore((s) => s.currentMapId);
  const updateMapSettings = useMindmapStore((s) => s.updateMapSettings);
  const setActiveView = useMindmapStore((s) => s.setActiveView);
  const isAdmin = useIsMapAdmin();
  const { status, setStatus, error, reload } = useWikiSetup(mapId, isAdmin);
  const [collapsed, setCollapsed] = useState<boolean | null>(null);
  const [busy, setBusy] = useState<WikiSetupStepId | null>(null);
  const [note, setNote] = useState<{ step: WikiSetupStepId; text: string; error?: boolean } | null>(null);
  const [weekday, setWeekday] = useState<number | null>(null);

  useEffect(() => {
    setCollapsed(mapId ? readCollapsed(mapId) : null);
    setNote(null);
    setWeekday(null);
  }, [mapId]);

  if (!mapId || !isAdmin || (!status && !error)) return null;

  if (compact) {
    if (!status) return null;
    return (
      <div data-testid="wiki-setup-line" style={{ display: 'flex', gap: 6, alignItems: 'center', padding: '6px 0 0', borderTop: '1px solid #e2e8f0', marginBottom: 8, fontSize: 12 }}>
        <span style={{ color: status.ready ? '#16a34a' : '#94a3b8', width: 12 }}>{status.ready ? '✓' : '○'}</span>
        <span style={{ flex: 1, color: '#1e293b' }}>{status.ready ? 'Wiki ready' : `Wiki: ${status.done} of ${status.wanted} steps`}</span>
        <button type="button" onClick={() => setActiveView('wiki')} style={{ ...link, color: '#3b82f6', fontSize: 12 }}>
          Open
        </button>
      </div>
    );
  }

  const isCollapsed = collapsed ?? status?.ready ?? false;
  const toggle = () => {
    writeCollapsed(mapId, !isCollapsed);
    setCollapsed(!isCollapsed);
  };

  const run = async (step: WikiSetupStepId, action: () => Promise<string | null>) => {
    setBusy(step);
    setNote(null);
    try {
      const text = await action();
      if (text) setNote({ step, text });
      await reload();
    } catch (err) {
      setNote({ step, text: err instanceof Error ? err.message : String(err), error: true });
    } finally {
      setBusy(null);
    }
  };

  const setDismissed = (step: WikiSetupStepId, dismissed: boolean) =>
    void run(step, async () => {
      const now = status!.steps.filter((s) => s.dismissed).map((s) => s.id);
      const next = dismissed ? [...now, step] : now.filter((s) => s !== step);
      await api.setWikiSetupDismissed(mapId, next);
      // Shown at once; the reload confirms.
      setStatus((s) => (s ? { ...s, steps: s.steps.map((x) => (x.id === step ? { ...x, dismissed } : x)) } : s));
      return null;
    });

  const actionButton = (s: WikiSetupStep) => {
    const disabled = busy !== null;
    switch (s.action) {
      case 'connect-repo':
        return <button type="button" style={button} onClick={() => openSettings('repository')}>Connect a repository</button>;
      case 'ai-policy':
        return <button type="button" style={button} onClick={() => openSettings('ai-policy')}>Choose the AI</button>;
      case 'fill-docs':
        return (
          <button type="button" style={button} disabled={disabled} onClick={() => void run(s.id, async () => (await api.startDocsFill(mapId)).message)}>
            {busy === s.id ? 'Checking the docs…' : 'Fill the docs'}
          </button>
        );
      case 'propose-structure':
        return onReviewStructure ? (
          <button
            type="button"
            style={button}
            disabled={disabled}
            onClick={() => void run(s.id, async () => {
              await api.suggestWikiStructure(mapId);
              onReviewStructure();
              return null;
            })}
          >
            {busy === s.id ? 'Reading the pages…' : 'Propose a structure'}
          </button>
        ) : null;
      case 'review-structure':
        return onReviewStructure ? <button type="button" style={button} onClick={onReviewStructure}>Review the proposal</button> : null;
      case 'draft-tour':
        return (
          <button
            type="button"
            style={button}
            disabled={disabled}
            onClick={() => void run(s.id, async () => {
              const r = await api.draftShowcase(mapId, '');
              return r.created ? `Ticket created: “${r.node.text}”. The draft is imported when its PR merges.` : `A draft is under way: “${r.node.text}”.`;
            })}
          >
            {busy === s.id ? 'Filing…' : 'Draft the tour'}
          </button>
        );
      case 'import-tour':
        return (
          <button
            type="button"
            style={button}
            disabled={disabled}
            onClick={() => void run(s.id, async () => {
              const r = await api.importShowcaseDraft(mapId);
              return `Draft imported: ${r.chapters} chapter(s), ${r.openQuestions} open question(s).`;
            })}
          >
            {busy === s.id ? 'Importing…' : 'Import now'}
          </button>
        );
      case 'open-tour':
        return onOpenTour ? <button type="button" style={button} onClick={onOpenTour}>Review the tour</button> : null;
      case 'doc-check':
        return (
          <button
            type="button"
            style={button}
            disabled={disabled}
            onClick={() => void run(s.id, async () => {
              if (!(await updateMapSettings({ docDriftSweep: true }))) throw new Error('Could not switch the weekly docs check on');
              return null;
            })}
          >
            Switch on
          </button>
        );
      case 'weekly-mail': {
        const day = weekday ?? status!.weekly.weekday;
        return (
          <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
            <select aria-label="Weekday" value={day} onChange={(e) => setWeekday(Number(e.target.value))} style={{ fontSize: 12 }}>
              {WEEKDAY_NAMES.map((name, i) => (
                <option key={name} value={i}>
                  {name}
                </option>
              ))}
            </select>
            <button type="button" style={button} disabled={disabled} onClick={() => void run(s.id, async () => {
                await api.setMapWeekly(mapId, { enabled: true, weekday: day });
                return null;
              })}>
              Switch on
            </button>
          </span>
        );
      }
      case 'file-fix':
        return (
          <button type="button" style={button} disabled={disabled} onClick={() => void run(s.id, async () => (await api.fileWikiReaderFix(mapId)).message)}>
            {busy === s.id ? 'Filing…' : 'File a fix'}
          </button>
        );
      default:
        return null;
    }
  };

  const readersDetail = (s: WikiSetupStep) => {
    const r = status?.readers;
    if (s.id !== 'readers' || !r) return null;
    return (
      <div style={{ fontSize: 12, color: '#475569', marginTop: 4 }}>
        {r.byReason.length > 0 && <div>Hidden: {r.byReason.map((b) => `${b.reason} (${b.count})`).join(', ')}.</div>}
        {r.hits.length > 0 && (
          <ul data-testid="wiki-setup-hits" style={{ margin: '4px 0 0', paddingLeft: 16 }}>
            {r.hits.map((h) => (
              <li key={`${h.kind}:${h.id}`}>
                {h.kind === 'doc' ? <code>{h.id}</code> : `Tour ${h.kind} “${h.title}”`} cites {h.paths.map((p, i) => (
                  <span key={p}>
                    {i > 0 && ', '}
                    <code>{p}</code>
                  </span>
                ))}
              </li>
            ))}
          </ul>
        )}
        {r.skippedDocs > 0 && <div>{r.skippedDocs} doc(s) were not scanned (too many or too large).</div>}
      </div>
    );
  };

  const wanted = status?.steps.filter((s) => !s.dismissed) ?? [];
  const dismissed = status?.steps.filter((s) => s.dismissed) ?? [];

  return (
    <section data-testid="wiki-setup-card" aria-label="Wiki setup" style={{ border: '1px solid #e2e8f0', borderRadius: 10, padding: '10px 14px', marginBottom: 16, background: '#fff', fontSize: 13 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
        <button type="button" onClick={toggle} aria-expanded={!isCollapsed} style={{ border: 'none', background: 'none', padding: 0, cursor: 'pointer', fontFamily: 'inherit', fontSize: 14, fontWeight: 600, color: '#1e293b' }}>
          {isCollapsed ? '▸' : '▾'} Wiki setup
        </button>
        {status && (
          <span data-testid="wiki-setup-summary" style={{ color: status.ready ? '#16a34a' : '#64748b', fontSize: 12 }}>
            {status.ready ? 'Wiki ready ✓' : `${status.done} of ${status.wanted} done`}
          </span>
        )}
      </div>
      {error && !status && <div style={{ color: '#b91c1c', fontSize: 12, marginTop: 6 }}>Could not read the wiki setup: {error}</div>}
      {status && !isCollapsed && (
        <ol style={{ listStyle: 'none', padding: 0, margin: '8px 0 0' }}>
          {wanted.map((s) => (
            <li key={s.id} data-testid={`wiki-setup-step-${s.id}`} data-state={s.state} style={{ display: 'flex', gap: 8, padding: '6px 0', borderTop: '1px solid #f1f5f9' }}>
              <span style={{ color: MARK[s.state].color, width: 14, flexShrink: 0 }}>{MARK[s.state].sign}</span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'baseline' }}>
                  <strong style={{ fontWeight: 600, color: '#1e293b' }}>{s.label}</strong>
                  {s.state !== 'done' && (
                    <button type="button" style={{ ...link, marginLeft: 'auto' }} disabled={busy !== null} onClick={() => setDismissed(s.id, true)}>
                      {s.id === 'structure' ? 'Not now' : 'Not wanted'}
                    </button>
                  )}
                </div>
                <div style={{ fontSize: 12, color: '#475569' }}>{s.detail}</div>
                {s.state === 'unavailable' && s.reason && <div style={{ fontSize: 12, color: '#94a3b8' }}>Not possible: {s.reason}.</div>}
                {s.underWay && <div style={{ fontSize: 12, color: '#475569' }}>Under way: “{s.underWay.text}”.</div>}
                {readersDetail(s)}
                {s.action && <div style={{ marginTop: 6 }}>{actionButton(s)}</div>}
                {note?.step === s.id && (
                  <div role={note.error ? 'alert' : 'status'} style={{ fontSize: 12, marginTop: 4, color: note.error ? '#b91c1c' : '#334155' }}>
                    {note.text}
                  </div>
                )}
              </div>
            </li>
          ))}
          {dismissed.length > 0 && (
            <li style={{ fontSize: 12, color: '#94a3b8', paddingTop: 6, borderTop: '1px solid #f1f5f9' }}>
              Not wanted:{' '}
              {dismissed.map((s, i) => (
                <span key={s.id}>
                  {i > 0 && ', '}
                  {s.label}{' '}
                  <button type="button" style={link} disabled={busy !== null} onClick={() => setDismissed(s.id, false)}>
                    want it
                  </button>
                </span>
              ))}
            </li>
          )}
        </ol>
      )}
    </section>
  );
}
