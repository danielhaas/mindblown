/**
 * Questions — `/leidang-asks` in the browser, a section of the Fleet tab.
 *
 * The list is what the orchestrator last pushed from claude-fleet's
 * collector (one record per ticket, deduplicated over tick / rollups /
 * pending-notes / GitHub). Nothing here is derived from the map's own
 * blocked nodes: the collector is the truth, this is the inbox. Answering
 * writes exactly what `leidang-asks-apply` writes (server side): the
 * «Decision (Dan, date): …» comment on the ticket, the decision at the
 * top of the node, blocked → todo. "Obsolete" clears a question that no
 * longer applies («Obsolete — Dan, date»), status untouched. "Later" and
 * "delegate" (to a person on the ask's map, or a name typed in) only record. No answer is written without a click.
 *
 * The comment line on the ticket is the fleet's contract: the collector
 * recognises «Decision (…)» (and the older German «Entscheid (…)») as a
 * taken decision.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ASK_ANSWERERS,
  derivedAnswerPreview,
  blockerAskNodeId,
  briefAskNodeId,
  isDerivedAsk,
  isNoQuestion,
  isNotYetAsk,
  isPersonStepAsk,
  isReplacedAnswer,
  isStepOption,
  isVersionOnly,
  planAskWrites,
  proseMirrorToPlainText,
  questionParts,
  sortAsks,
  STEP_FOLLOW_UPS,
  stepAskNodeId,
  STEP_DRAFT_PREFIX,
  STEP_UNCLEAR,
  stepParts,
} from '@mindblown/core';
import type { Ask, AskAnswerInput, AskRouteView, AskRow, AskSuggestResult, AskWritePlan, Node, StepFollowUp } from '@mindblown/core';
import { useMindmapStore } from './store.js';
import { SuggestionsList } from './SuggestionsCard.js';
import * as api from './api.js';
import { AskCheckNote } from './AskCheckNote.js';
import { AskDiscussion } from './AskDiscuss.js';
import { CORRECTION_FILED, filesCorrection, ReviewAnswer, ReviewBlocks } from './ReviewCard.js';
import { PartsText, StepLines } from './StepLines.js';
import { ProductFilter, useProducts } from './ProductFilter.js';
import type { AsksResponse } from './api.js';
import { Card, Muted } from './DigestView.js';
import { answerRoute, projectLabel, scopeTarget, useFleetScope } from './fleetScope.js';
import type { FleetScope } from './fleetScope.js';
import { isQuestion, questionsHref } from './questions.js';
import { nodeHref } from './ApprovalsView.js';
import { projectTag } from './FleetTelemetry.js';

/**
 * Who an answer is from. First name only — «Decision (Dan, …)» is what the
 * terminal round writes and what the collector recognises as an
 * already-taken decision. Dan's account says «Daniel»; he asked for «Dan»
 * (2026-09-03), same as the skill.
 */
const BY_ALIAS: Record<string, string> = { Daniel: 'Dan' };
export function answererName(user: { name?: string | null } | null | undefined): string {
  const firstName = user?.name?.trim().split(/\s+/)[0] || 'Dan';
  return BY_ALIAS[firstName] ?? firstName;
}

/** A row's key: two projects of one fleet may carry the same ask id (#480). */
export const rowKey = (r: { mapId?: string | null; ask: { id: string } }) => `${r.mapId ?? ''}|${r.ask.id}`;

/**
 * A step not due yet (Delegate 2/3): "waiting for: <ticket>", each a link to
 * that ticket; another map's the reader cannot view is only named so. A
 * review waiting for its correction says so (Delegate 3/3).
 */
export function WaitingForLine({ row, prefix = '' }: { row: { mapId?: string | null; ask: Ask }; prefix?: string }) {
  const waits = row.ask.waitingFor ?? [];
  return (
    <div data-testid="waiting-for" style={{ fontSize: 13, color: '#64748b', marginTop: 4 }}>
      {prefix}
      {waits.length > 0 && waits.every((w) => w.correction) ? 'correction in progress' : 'waiting for'}:{' '}
      {waits.map((w, i) => {
        const mapId = w.mapId ?? row.mapId;
        const name = w.title ?? 'a ticket in another map';
        return (
          <React.Fragment key={w.nodeId}>
            {i > 0 && ', '}
            {mapId && w.title !== null ? (
              <a href={nodeHref(mapId, w.nodeId)} style={{ color: '#1d4ed8' }}>
                {name}
              </a>
            ) : (
              name
            )}
          </React.Fragment>
        );
      })}
    </div>
  );
}

function ProjectTag({ scope, mapId }: { scope: FleetScope | null; mapId: string | null | undefined }) {
  const label = projectLabel(scope, mapId);
  return label ? <span style={projectTag}>{label}</span> : null;
}

const POLL_MS = 60_000;

const HINT_LABEL: Record<string, string> = {
  decision: 'decision',
  'ops-task': 'ops task',
  'waiting-external': 'waiting on external',
  'already-decided': 'already decided',
  'parked-plan': 'parked plan',
};

const STATUS_LABEL: Record<string, string> = {
  answered: 'answered',
  later: 'deferred',
  delegated: 'delegated',
};

export function ref(a: Ask): string {
  // MindBlown's own rows (stalled-<uuid>, step-<uuid>) have no reference worth printing.
  if (a.ticket == null && !a.requirement && isDerivedAsk(a)) return '';
  return a.ticket != null ? `#${a.ticket}` : (a.requirement ?? a.id);
}

export function title(a: Ask): string {
  const t = (a.title ?? '').trim();
  const r = ref(a);
  // The ref is shown in front of the title; don't print it twice.
  return r && t.startsWith(r + ' ') ? t.slice(r.length + 1) : t;
}

/** `resolved`: the ask was already settled — nothing was recorded as an answer. */
export type AnswerResult = { ok: boolean; lines: string[]; resolved?: boolean };

function fmtTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString([], { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

type Filter = { answerer: string | null; hint: string | null };

/** The Your steps card's element id — a ticket's "Needs you" scrolls to it on the Fleet tab. */
export const YOUR_STEPS_ID = 'your-steps';

/**
 * Bring Your steps into view once the Fleet tab has rendered it (the tab
 * switch and the asks fetch take a moment). Gives up after `timeoutMs`.
 */
export function scrollToYourSteps(timeoutMs = 5_000): void {
  const until = Date.now() + timeoutMs;
  const look = () => {
    const el = document.getElementById(YOUR_STEPS_ID);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    if (Date.now() < until) setTimeout(look, 100);
  };
  look();
}

/**
 * The Questions card on the Fleet tab. Renders inside the Fleet page's
 * Shell — it brings its own Card, nothing else.
 */
export function AsksSection() {
  const currentMapId = useMindmapStore((s) => s.currentMapId);
  const asksRev = useMindmapStore((s) => s.asksRev);
  const viewRole = useMindmapStore((s) => s.viewRole);
  const user = useMindmapStore((s) => s.user);
  // This project or the whole fleet (#480); without a provider, this map.
  const scope = useFleetScope();
  const target = scopeTarget(scope, currentMapId);
  // Products 3/7: all projects of the fleet, cut to one product's maps (default: all products).
  const fleetRead = !!target && typeof target === 'object' && 'fleetId' in target;
  const allProducts = useProducts(fleetRead);
  const products = useMemo(
    () => allProducts.filter((p) => p.maps.some((m) => scope?.mapNames.has(m.id))),
    [allProducts, scope?.mapNames],
  );
  const [pickedProduct, setPickedProduct] = useState<string | null>(null);
  const productId = fleetRead && products.some((p) => p.id === pickedProduct) ? pickedProduct : null;
  const targetKey = target ? JSON.stringify({ target, productId }) : '';
  const [data, setData] = useState<AsksResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [poll, setPoll] = useState(0);
  const [checking, setChecking] = useState(false);
  const [checkNote, setCheckNote] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>({ answerer: null, hint: null });
  const [showDone, setShowDone] = useState(false);
  const [showNoQuestion, setShowNoQuestion] = useState(false);
  const [showVersionOnly, setShowVersionOnly] = useState(false);
  // What each click wrote, kept per ask id: the refetch after asks:updated
  // moves an answered row out of the open set, but the report of what was
  // written (and what failed) must stay on screen where Dan clicked.
  const [results, setResults] = useState<Record<string, AnswerResult>>({});
  // Questions that were open on screen and are missing from the next push:
  // resolved elsewhere (terminal round, ticket closed, node unparked by hand).
  // Kept as a stub until dismissed, so a card never vanishes under a click
  // without a word (#5819, 2026-09-03).
  const [gone, setGone] = useState<Record<string, { ask: Ask; at: string }>>({});
  const lastOpen = useRef<Map<string, Ask> | null>(null);

  useEffect(() => {
    const p = setInterval(() => setPoll((t) => t + 1), POLL_MS);
    return () => clearInterval(p);
  }, []);

  useEffect(() => {
    if (!target) return;
    let cancelled = false;
    api
      .fetchAsks(target, { status: 'all', productId, notYet: true })
      .then((r) => {
        if (cancelled) return;
        const now = new Map(r.items.map((x) => [rowKey(x), x.ask] as const));
        const prev = lastOpen.current;
        if (prev && prev.size > 0) {
          const missing = [...prev].filter(([id]) => !now.has(id));
          if (missing.length > 0) {
            const at = r.pushedAt ?? r.now;
            setGone((g) => ({ ...g, ...Object.fromEntries(missing.map(([id, ask]) => [id, { ask, at }])) }));
          }
        }
        lastOpen.current = new Map(r.items.filter((x) => x.status === 'open').map((x) => [rowKey(x), x.ask] as const));
        setData(r);
        setError(null);
      })
      .catch((e: unknown) => !cancelled && setError(e instanceof Error ? e.message : 'unavailable'));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- targetKey is `target` by value
  }, [targetKey, asksRev, poll]);
  // A different scope is a different list: what vanished from the old one did not "go away".
  // Nor does the old list stay on screen under the new switch position until the fetch lands.
  useEffect(() => {
    lastOpen.current = null;
    setGone({});
    setData(null);
  }, [targetKey]);

  // Only the stakeholder lens is read-only; PM, developer and All answer.
  const readOnly = viewRole === 'stakeholder';
  const by = answererName(user);

  const groups = useMemo(() => {
    const rows = sortAsks(data?.items ?? []);
    const allOpen = rows.filter((r) => r.status === 'open' || results[rowKey(r)]);
    const done = rows.filter((r) => r.status !== 'open' && !results[rowKey(r)]);
    // A person's steps (needs-human tickets) get their own card below; blockers and missing briefs are questions.
    // A step whose predecessor is open (Delegate 2/3) folds under "Not yet", outside the count.
    const steps = allOpen.filter((r) => isPersonStepAsk(r.ask) && !isNotYetAsk(r.ask));
    const notYet = allOpen.filter((r) => isPersonStepAsk(r.ask) && isNotYetAsk(r.ask));
    const open = allOpen.filter((r) => !isPersonStepAsk(r.ask));
    const questions = open.filter((r) => isQuestion(r.ask));
    const noQuestion = open.filter((r) => isNoQuestion(r.ask));
    const versionOnly = open.filter((r) => isVersionOnly(r.ask) && !isNoQuestion(r.ask));
    const byAnswerer: Record<string, number> = {};
    const byHint: Record<string, number> = {};
    for (const r of questions) {
      byAnswerer[r.ask.answerer] = (byAnswerer[r.ask.answerer] ?? 0) + 1;
      byHint[r.ask.hint] = (byHint[r.ask.hint] ?? 0) + 1;
    }
    const visible = questions.filter(
      (r) => (!filter.answerer || r.ask.answerer === filter.answerer) && (!filter.hint || r.ask.hint === filter.hint),
    );
    return { questions, visible, noQuestion, versionOnly, done, steps, notYet, byAnswerer, byHint };
  }, [data, filter, results]);

  const onResult = (id: string, r: AnswerResult) => setResults((m) => ({ ...m, [id]: r }));

  const cardTitle = `Questions — what the fleet needs decided${data ? ` (${groups.questions.length})` : ''}`;

  // Your steps always has its place (and its anchor — a ticket's "Needs you" links here), whatever the Questions card shows.
  const stepsTitle = `Your steps — what only a person can do${data ? ` (${groups.steps.length})` : ''}`;
  const stepsPlaceholder = (note: string) => (
    <div id={YOUR_STEPS_ID}>
      <Card title={stepsTitle}>
        <Muted>{note}</Muted>
      </Card>
    </div>
  );
  if (!target || !data) {
    if (error) return <><Card title={cardTitle}><Muted>Questions unavailable: {error}</Muted></Card>{stepsPlaceholder(`Unavailable: ${error}`)}</>;
    return <><Card title={cardTitle}><Muted>Loading…</Muted></Card>{stepsPlaceholder('Loading…')}</>;
  }
  if (error) return <><Card title={cardTitle}><Muted>Questions unavailable: {error}</Muted></Card>{stepsPlaceholder(`Unavailable: ${error}`)}</>;

  // MindBlown's own rows (stalled work, steps) need no push — only an empty card does.
  if (!data.pushedAt && data.items.length === 0) {
    return (
      <>
        <Card title={cardTitle}>
          <Muted>
            No questions pushed yet. The orchestrator sends the list every tick (PUT /maps/:id/asks) — is the fleet off, or is the push missing?
          </Muted>
        </Card>
        {stepsPlaceholder('Nothing waiting on a person. 🎉')}
      </>
    );
  }

  const answerers = (ASK_ANSWERERS as readonly string[]).filter((a) => groups.byAnswerer[a]);
  const hints = Object.keys(groups.byHint);

  const blockerCount = groups.questions.filter((r) => blockerAskNodeId(r.ask.id) !== null).length;
  const checkAll = async () => {
    if (!scope?.fleetId) return;
    if (!window.confirm(`Hand all ${blockerCount} blocked tickets to the fleet?\n\nA worker's own PR with red CI or a conflict: the worker reworks it. Any other blocker: the fleet takes the ticket next, with the blocker in its brief — it gets past it, or writes down what you must do.`)) return;
    setChecking(true);
    try {
      const r = await api.fleetCheckBlockers(scope.fleetId, by);
      setCheckNote(`${r.sent.length} handed to the fleet${r.failed.length ? `, ${r.failed.length} failed: ${r.failed.map((f) => f.error).join('; ')}` : ''}`);
      setPoll((t) => t + 1);
    } catch (e) {
      setCheckNote(e instanceof Error ? e.message : 'failed');
    } finally {
      setChecking(false);
    }
  };

  const stepsCard = (
    <div id={YOUR_STEPS_ID}>
    <Card title={stepsTitle}>
      <Muted>
        Tickets tagged needs-human (or kira-skip …): the fleet never takes them. Done when you did it; Fleet can do it puts it back in the queue; any text
        is a decision, and Then says where the ticket goes.
      </Muted>
      <div style={{ marginTop: 12 }} data-testid="your-steps">
        {/* Your own setup suggestions (#723): a setting that would have helped you lately. */}
        {currentMapId && <SuggestionsList mapId={currentMapId} audience="person" />}
        {groups.steps.length === 0 && <Muted>Nothing waiting on a person. 🎉</Muted>}
        {groups.steps.map((r) => (
          <AskCard key={rowKey(r)} row={r} mapId={currentMapId} scope={scope} by={by} readOnly={readOnly} result={results[rowKey(r)] ?? null} onResult={onResult} />
        ))}
        {groups.notYet.length > 0 && (
          <details data-testid="steps-not-yet" style={{ marginTop: 12 }}>
            <summary style={{ cursor: 'pointer', fontSize: 13, fontWeight: 600, color: '#475569', padding: '6px 0' }}>Not yet ({groups.notYet.length})</summary>
            {groups.notYet.map((r) => {
              const mapId = r.mapId ?? currentMapId;
              const nodeId = r.ask.unblocks.node_id;
              const name = r.ask.title || r.ask.unblocks.node_title || 'A step';
              return (
                <div key={rowKey(r)} data-testid="not-yet-row" style={{ padding: '6px 0', borderTop: '1px solid #f1f5f9' }}>
                  {mapId && nodeId ? (
                    <a href={nodeHref(mapId, nodeId)} style={{ fontSize: 14, fontWeight: 600, color: '#1d4ed8' }}>
                      {name}
                    </a>
                  ) : (
                    <b style={{ fontSize: 14 }}>{name}</b>
                  )}
                  <WaitingForLine row={{ mapId, ask: r.ask }} />
                </div>
              );
            })}
          </details>
        )}
      </div>
    </Card>
    </div>
  );

  return (
    <>
    <Card title={cardTitle}>
      {products.length > 0 && (
        <div style={{ marginBottom: 8 }}>
          <ProductFilter products={products} value={productId} onChange={setPickedProduct} />
        </div>
      )}
      <Muted>
        As of {fmtTime(data.pushedAt)}
        {data.meta?.tick ? ` · tick ${data.meta.tick}` : ''}
        {readOnly ? ' · read-only (role)' : ''}
      </Muted>
      {!readOnly && groups.questions.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <a href={questionsHref(typeof target === 'string' ? { mapId: target } : target)} data-testid="questions-one-at-a-time" style={{ fontSize: 13, color: '#4f46e5', fontWeight: 600 }}>
            Answer one at a time →
          </a>
        </div>
      )}

      {scope?.fleetId && blockerCount > 0 && !readOnly && (
        <div style={{ marginTop: 8, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <button data-testid="fleet-check-all" disabled={checking} onClick={checkAll} style={btn('fleet', checking)}>
            {checking ? 'Handing over…' : `Let the fleet check all ${blockerCount} blockers`}
          </button>
          {checkNote && <span style={{ fontSize: 12, color: '#475569' }}>{checkNote}</span>}
        </div>
      )}

      {/* counters double as filters */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, margin: '12px 0 4px' }}>
        <Chip active={filter.answerer === null} onClick={() => setFilter((f) => ({ ...f, answerer: null }))}>all</Chip>
        {answerers.map((a) => (
          <Chip key={a} active={filter.answerer === a} onClick={() => setFilter((f) => ({ ...f, answerer: f.answerer === a ? null : a }))}>
            {a} {groups.byAnswerer[a]}
          </Chip>
        ))}
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, margin: '0 0 16px' }}>
        {hints.map((h) => (
          <Chip key={h} active={filter.hint === h} onClick={() => setFilter((f) => ({ ...f, hint: f.hint === h ? null : h }))} subtle>
            {HINT_LABEL[h] ?? h} {groups.byHint[h]}
          </Chip>
        ))}
      </div>

      {Object.entries(gone)
        .filter(([, g]) => (!filter.answerer || g.ask.answerer === filter.answerer) && (!filter.hint || g.ask.hint === filter.hint))
        .map(([id, g]) => (
          <GoneCard key={`gone-${id}`} ask={g.ask} at={g.at} onDismiss={() => setGone((m) => { const n = { ...m }; delete n[id]; return n; })} />
        ))}

      {groups.visible.length === 0 && <Muted>No open question{filter.answerer || filter.hint ? ' in this filter' : ''}. 🎉</Muted>}

      {groups.visible.map((r) => (
        <AskCard key={rowKey(r)} row={r} mapId={currentMapId} scope={scope} by={by} readOnly={readOnly} result={results[rowKey(r)] ?? null} onResult={onResult} />
      ))}

      {groups.versionOnly.length > 0 && (
        <Fold
          label={`Only the version is missing — NEEDS-VERSION (${groups.versionOnly.length}, the answer is a milestone)`}
          open={showVersionOnly}
          onToggle={() => setShowVersionOnly((v) => !v)}
        >
          {groups.versionOnly.map((r) => (
            <AskCard key={rowKey(r)} row={r} mapId={currentMapId} scope={scope} by={by} readOnly={readOnly} result={results[rowKey(r)] ?? null} onResult={onResult} />
          ))}
        </Fold>
      )}

      {groups.noQuestion.length > 0 && (
        <Fold
          label={`No question — parked plan items, or the text already is the decision (${groups.noQuestion.length})`}
          open={showNoQuestion}
          onToggle={() => setShowNoQuestion((v) => !v)}
        >
          {groups.noQuestion.map((r) => (
            <div key={rowKey(r)} style={{ fontSize: 13, padding: '4px 0', color: '#475569' }}>
              <ProjectTag scope={scope} mapId={r.mapId} />
              <b>{ref(r.ask)}</b> [{HINT_LABEL[r.ask.hint] ?? r.ask.hint}] {title(r.ask)}
              {r.ask.idle_hours != null ? ` · idle ${r.ask.idle_hours}h` : ''}
            </div>
          ))}
        </Fold>
      )}

      {groups.done.length > 0 && (
        <Fold label={`Answered / deferred / delegated (${groups.done.length})`} open={showDone} onToggle={() => setShowDone((v) => !v)}>
          {groups.done.map((r) => (
            <DoneRow key={rowKey(r)} row={r} scope={scope} />
          ))}
        </Fold>
      )}
    </Card>
    {stepsCard}
    </>
  );
}

export function Chip({ active, subtle, onClick, children }: { active: boolean; subtle?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      style={{
        fontSize: 12,
        padding: '3px 10px',
        borderRadius: 999,
        border: `1px solid ${active ? '#2563eb' : '#e2e8f0'}`,
        background: active ? '#dbeafe' : subtle ? 'transparent' : '#fff',
        color: active ? '#1d4ed8' : '#475569',
        cursor: 'pointer',
      }}
    >
      {children}
    </button>
  );
}

function Fold({ label, open, onToggle, children }: { label: string; open: boolean; onToggle: () => void; children: React.ReactNode }) {
  return (
    <section style={{ marginTop: 20 }}>
      <button
        onClick={onToggle}
        style={{ background: 'none', border: 'none', padding: 0, fontSize: 13, color: '#475569', cursor: 'pointer', fontWeight: 600 }}
      >
        {open ? '▾' : '▸'} {label}
      </button>
      {open && <div style={{ marginTop: 8 }}>{children}</div>}
    </section>
  );
}

function DoneRow({ row, scope }: { row: AskRow; scope: FleetScope | null }) {
  const a = row.ask;
  const failed = row.writes.filter((w) => w.error);
  return (
    <div style={{ fontSize: 13, padding: '6px 0', borderBottom: '1px solid #f1f5f9', color: '#475569' }}>
      <ProjectTag scope={scope} mapId={row.mapId} />
      <b>{ref(a)}</b> {title(a)} · {isReplacedAnswer(row.answer) ? 'replaced by a newer question' : row.answer?.action === 'obsolete' ? 'obsolete' : (STATUS_LABEL[row.status] ?? row.status)}
      {row.answeredBy ? ` (${row.answeredBy}, ${fmtTime(row.answeredAt)})` : ''}
      {row.answer?.decision && row.answer.action !== 'obsolete' ? <div style={{ color: '#0f172a' }}>Decision: {row.answer.decision}</div> : null}
      {row.answer?.delegateTo ? <div>→ {row.answer.delegateTo}</div> : null}
      {row.workerPending ? <div style={{ color: '#b45309' }}>Worker note pending (next tick)</div> : null}
      {failed.length > 0 && (
        <div style={{ color: '#b91c1c' }}>
          {failed.map((w) => `${w.kind} ${w.target}: ${w.error}`).join(' · ')}
        </div>
      )}
    </div>
  );
}

// 'fleet': hands the ticket back to the fleet — indigo, like the board's fleet colours.
const btn = (kind: 'primary' | 'plain' | 'fleet', disabled: boolean): React.CSSProperties => ({
  fontSize: 13,
  padding: '6px 12px',
  borderRadius: 6,
  border: `1px solid ${kind === 'primary' ? '#2563eb' : kind === 'fleet' ? '#6366f1' : '#cbd5e1'}`,
  background: kind === 'primary' ? '#2563eb' : kind === 'fleet' ? '#eef2ff' : '#fff',
  color: kind === 'primary' ? '#fff' : kind === 'fleet' ? '#3730a3' : '#334155',
  cursor: disabled ? 'not-allowed' : 'pointer',
  opacity: disabled ? 0.5 : 1,
});

/** One question with its answer box — also the Kanban detail view's (#610). */
export function AskCard({
  row,
  mapId,
  scope,
  by,
  readOnly,
  result,
  onResult,
  onFiled,
}: {
  row: AskRow;
  /** The map the tab is on; null on the fleet page. */
  mapId: string | null;
  scope: FleetScope | null;
  by: string;
  readOnly: boolean;
  result: AnswerResult | null;
  onResult: (id: string, r: AnswerResult) => void;
  /** A review's correction was filed (Delegate 3/3): no result, the row leaves the open list and comes back. */
  onFiled?: (line: string) => void;
}) {
  const a = row.ask;
  // Who it is routed to (Onboarding 3/6); a route set here shows at once.
  const [askRoute, setAskRoute] = useState<AskRouteView | null>(row.route ?? null);
  useEffect(() => setAskRoute(row.route ?? null), [row.route]);
  const selectNode = useMindmapStore((s) => s.selectNode);
  const setActiveView = useMindmapStore((s) => s.setActiveView);
  const [decision, setDecision] = useState('');
  const [milestone, setMilestone] = useState('');
  const [noRequeue, setNoRequeue] = useState(false);
  // A step row's free text is a decision (#619); then the ticket goes to the fleet unless Dan says otherwise.
  const [next, setNext] = useState<StepFollowUp>('fleet');
  const [delegateTo, setDelegateTo] = useState('');
  const [delegateOther, setDelegateOther] = useState('');
  const [busy, setBusy] = useState(false);
  const [discussing, setDiscussing] = useState(false);
  const [filed, setFiled] = useState<string | null>(null);
  const setResult = (r: AnswerResult) => onResult(rowKey(row), r);
  // The ask's own map (#480): its node lives there, and an answer for another
  // project — or a fleet-level one — goes through the fleet.
  const askMapId = row.mapId === undefined ? mapId : row.mapId;
  const route = answerRoute(scope, mapId, row.mapId);
  // "More": everything the collector folded into this record plus the node
  // itself (blockedReason, description) — fetched on first open only.
  const [more, setMore] = useState(false);
  const [node, setNode] = useState<Node | null | 'loading' | 'error'>(null);
  useEffect(() => {
    if (!more || node !== null || !a.unblocks.node_id || !askMapId) return;
    setNode('loading');
    api
      .fetchNode(askMapId, a.unblocks.node_id)
      .then((n) => setNode(n))
      .catch(() => setNode('error'));
  }, [more, node, a.unblocks.node_id, askMapId]);

  // The answer that hands the ticket back to the fleet is a button next to Answer, not a chip.
  const fleetOption = a.options.find((o) => FLEET_OPTIONS.includes(o)) ?? null;
  const options = a.options.length > 0 ? a.options.filter((o) => o !== fleetOption) : ['Yes', 'No'];
  const canAnswer = !readOnly && !busy && decision.trim().length > 0 && !(a.needs_version && isVersionOnly(a) && !milestone.trim());

  const today = new Date().toISOString().slice(0, 10);
  // MindBlown's own rows write through a fix, not the collector's plan.
  const derived = isDerivedAsk(a);
  const stepDecision = stepAskNodeId(a.id) !== null && decision.trim() !== '' && !isStepOption(decision);
  const derivedPreview = derived ? derivedAnswerPreview(a, decision, next) : null;
  const preview: AskWritePlan = planAskWrites(
    a,
    { action: 'answered', decision: decision || '…', by, milestone: milestone || undefined, noRequeue },
    null,
    today,
  );

  async function submit(input: AskAnswerInput) {
    setBusy(true);
    try {
      if (!route) throw new Error('This question names no map and no fleet to answer through.');
      const r = route.kind === 'fleet' ? await api.answerFleetAsk(route.fleetId, a.id, input, route.askMapId) : await api.answerAsk(route.mapId, a.id, input);
      if (r.alreadyResolved !== undefined) {
        setResult({ ok: true, resolved: true, lines: [`Already resolved: ${r.alreadyResolved}. Nothing was written.`] });
        return;
      }
      if (filesCorrection(a, input)) {
        const failed = r.ask.writes.filter((w) => w.error).map((w) => `Not filed: ${w.error}`);
        if (!r.ok) throw new Error(failed.join(' · ') || 'Not filed');
        const line = `${title(a) || 'Review'}: ${CORRECTION_FILED}`;
        setFiled(line);
        onFiled?.(line);
        return;
      }
      const head = `${STATUS_LABEL[r.ask.status] ?? r.ask.status}${r.ask.answeredBy ? ` (${r.ask.answeredBy})` : ''}`;
      setResult({
        ok: r.ok,
        lines: [head, ...r.ask.writes.map((w) => `${w.done ? '✓' : w.error ? '✗' : '…'} ${w.kind} ${w.target} — ${w.detail}${w.error ? ` (${w.error})` : ''}`)],
      });
    } catch (e) {
      const notFound = e instanceof api.ApiError && (e.code === 'ASK_NOT_FOUND' || e.status === 404);
      setResult({
        ok: false,
        lines: [
          notFound
            ? 'This question is no longer open since the last push — answered elsewhere (terminal round), ticket closed, or node unparked by hand. Nothing written.'
            : e instanceof Error
              ? e.message
              : 'failed',
        ],
      });
    } finally {
      setBusy(false);
    }
  }

  const dim = a.moot || a.stale;
  const unb: React.ReactNode[] = [];
  if (a.unblocks.node_id && askMapId && askMapId !== mapId) {
    // Another project's node (#480): open that map at the node.
    const nid = a.unblocks.node_id;
    unb.push(
      <a key="node" href={`/?map=${encodeURIComponent(askMapId)}&node=${encodeURIComponent(nid)}`} style={{ color: '#2563eb', fontSize: 12 }}>
        Node {a.unblocks.node_title ? `“${a.unblocks.node_title.slice(0, 40)}”` : nid.slice(0, 8)}
        {a.unblocks.node_status ? ` (${a.unblocks.node_status})` : ''}
      </a>,
    );
  } else if (a.unblocks.node_id && !askMapId) {
    // A fleet-level ask names a node but no map: nowhere to select it — show it, unlinked.
    unb.push(
      <span key="node" style={{ fontSize: 12, color: '#64748b' }}>
        Node {a.unblocks.node_title ? `“${a.unblocks.node_title.slice(0, 40)}”` : a.unblocks.node_id.slice(0, 8)}
      </span>,
    );
  } else if (a.unblocks.node_id) {
    const nid = a.unblocks.node_id;
    unb.push(
      <button
        key="node"
        onClick={() => {
          selectNode(nid);
          setActiveView('mindmap');
        }}
        style={{ background: 'none', border: 'none', padding: 0, color: '#2563eb', cursor: 'pointer', fontSize: 12 }}
      >
        Node {a.unblocks.node_title ? `“${a.unblocks.node_title.slice(0, 40)}”` : nid.slice(0, 8)}
        {a.unblocks.node_status ? ` (${a.unblocks.node_status})` : ''}
      </button>,
    );
  }
  if (a.unblocks.claimed_by) unb.push(<span key="claim">claimed by {a.unblocks.claimed_by}</span>);
  if (a.unblocks.worker) unb.push(<span key="worker">worker {a.unblocks.worker}</span>);
  if (a.unblocks.pr) unb.push(<span key="pr">PR {a.unblocks.pr}{a.unblocks.pr_state ? ` ${a.unblocks.pr_state}` : ''}</span>);

  return (
    <section
      style={{
        border: `1px solid ${dim ? '#e2e8f0' : '#cbd5e1'}`,
        borderRadius: 8,
        padding: '12px 14px',
        marginBottom: 10,
        background: dim ? '#f8fafc' : '#fff',
        opacity: dim ? 0.75 : 1,
      }}
    >
      <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap', fontSize: 13 }}>
        <ProjectTag scope={scope} mapId={row.mapId} />
        {a.url ? (
          <a href={a.url} target="_blank" rel="noreferrer" style={{ fontWeight: 700, color: '#1d4ed8' }}>{ref(a)}</a>
        ) : (
          <b>{ref(a)}</b>
        )}
        <span style={{ fontWeight: 600 }}>{title(a)}</span>
        <span style={{ color: '#64748b' }}>
          {a.answerer}
          {a.priority ? ` · ${a.priority}` : ''}
          {a.idle_hours != null ? ` · idle ${a.idle_hours}h` : ''}
          {` · ${HINT_LABEL[a.hint] ?? a.hint}`}
        </span>
        {a.moot && <Tag color="#64748b">moot — PR {a.unblocks.pr_state}</Tag>}
        {a.stale && <Tag color="#64748b">ticket closed</Tag>}
        {a.needs_version && <Tag color="#b45309">NEEDS-VERSION</Tag>}
        {askRoute && <Tag color="#7c3aed">{routeText(askRoute)}</Tag>}
      </div>
      {a.step && <StepLines step={a.step} mapId={askMapId} askId={a.id} readOnly={readOnly} />}
      {a.review ? <ReviewBlocks review={a.review} /> : !a.step && <QuestionText ask={a} />}
      {row.check && <AskCheckNote check={row.check} />}
      <div style={{ marginTop: 4, fontSize: 12, color: '#64748b', display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'baseline' }}>
        {unb.length > 0 && <span>holds up:</span>}
        {unb}
        <button
          onClick={() => setMore((v) => !v)}
          style={{ background: 'none', border: '1px solid #cbd5e1', borderRadius: 4, padding: '1px 8px', color: '#334155', cursor: 'pointer', fontSize: 12 }}
        >
          {more ? 'Less' : 'More…'}
        </button>
      </div>
      {more && <AskDetails ask={a} row={row} node={node} />}

      {filed ? (
        <div role="status" style={{ marginTop: 10, fontSize: 13, color: '#047857' }}>{filed}</div>
      ) : result ? (
        <div style={{ marginTop: 10, fontSize: 12, color: result.ok ? '#047857' : '#b91c1c', whiteSpace: 'pre-wrap' }}>
          {result.lines.length ? result.lines.join('\n') : 'recorded'}
        </div>
      ) : readOnly ? null : (
        <div style={{ marginTop: 10 }}>
          {a.review ? (
            <ReviewAnswer busy={busy} onAnswer={(d) => void submit({ action: 'answered', decision: d, by })}>
              {askMapId && (
                <button type="button" aria-expanded={discussing} disabled={busy} style={btn('plain', busy)} onClick={() => setDiscussing((v) => !v)}>
                  Discuss
                </button>
              )}
            </ReviewAnswer>
          ) : (
            <>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
                {options.map((o) => (
                  <Chip key={o} active={decision === o} onClick={() => setDecision(decision === o ? '' : o)}>
                    {o}
                  </Chip>
                ))}
              </div>
              <textarea
                value={decision}
                onChange={(e) => setDecision(e.target.value)}
                placeholder={
                  briefAskNodeId(a.id)
                    ? 'Write the brief — what is to be done…'
                    : stepAskNodeId(a.id)
                      ? 'Pick an option above, or write your answer (a decision)…'
                      : blockerAskNodeId(a.id)
                        ? 'Pick an option above, or write the next step…'
                        : 'Decision (free text, or pick an option above)…'
                }
                rows={2}
                style={{ width: '100%', boxSizing: 'border-box', fontSize: 13, padding: 6, border: '1px solid #cbd5e1', borderRadius: 6 }}
              />
              {stepDecision && (
                <div data-testid="step-next" style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginTop: 6, fontSize: 12, color: '#475569' }}>
                  <span>Then:</span>
                  {STEP_FOLLOW_UPS.map((f) => (
                    <Chip key={f.id} active={next === f.id} onClick={() => setNext(f.id)}>
                      {f.label}
                    </Chip>
                  ))}
                </div>
              )}
              <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginTop: 6, fontSize: 12, color: '#475569' }}>
                {a.needs_version && (
                  <label>
                    Milestone{' '}
                    <input
                      value={milestone}
                      onChange={(e) => setMilestone(e.target.value)}
                      placeholder="V1.5"
                      style={{ fontSize: 12, padding: '2px 6px', border: '1px solid #cbd5e1', borderRadius: 4, width: 90 }}
                    />
                  </label>
                )}
                {a.unblocks.node_id && !derived && (
                  <label>
                    <input type="checkbox" checked={noRequeue} onChange={(e) => setNoRequeue(e.target.checked)} /> no requeue (status stays)
                  </label>
                )}
              </div>
              <div style={{ marginTop: 8, fontSize: 12, color: '#64748b' }}>
                <b>This answer writes:</b>
                <ul style={{ margin: '2px 0 0', paddingLeft: 18 }}>
                  {derivedPreview ? (
                    derivedPreview.map((l) => <li key={l}>{l}</li>)
                  ) : (
                    <>
                  {preview.skip && <li>{preview.skip}</li>}
                  {preview.github && (
                    <li>
                      Comment on #{preview.github.ticket}: «Decision ({by}, {today}): {decision || '…'}»
                      {preview.github.milestone ? ` · milestone ${preview.github.milestone}, NEEDS-VERSION label removed` : ''}
                    </li>
                  )}
                  {preview.node && (
                    <li>
                      Node {preview.node.nodeId.slice(0, 8)}: decision into the description, blockedReason cleared, blocked tag removed; {preview.node.why}
                    </li>
                  )}
                  {preview.worker && <li>Note to worker {preview.worker.worker} — delivered by the next tick</li>}
                  {!preview.skip && !preview.github && !preview.node && !preview.worker && <li>only the ledger row (no ticket, no node, no worker)</li>}
                    </>
                  )}
                </ul>
              </div>
            </>
          )}
          {discussing && askMapId && <AskDiscussion mapId={askMapId} askId={a.id} by={by} busy={busy} onConfirm={(input) => void submit(input)} />}
          <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap', alignItems: 'center' }}>
            {!a.review && (
              <>
                <button
                  disabled={!canAnswer}
                  style={btn('primary', !canAnswer)}
                  onClick={() =>
                    submit({ action: 'answered', decision: decision.trim(), by, milestone: milestone.trim() || undefined, noRequeue, ...(stepDecision ? { next } : {}) })
                  }
                >
                  Answer
                </button>
                {fleetOption && (
                  <button
                    data-testid="ask-fleet"
                    disabled={busy}
                    style={btn('fleet', busy)}
                    title={derivedAnswerPreview(a, fleetOption)?.join(' ') ?? undefined}
                    onClick={() => submit({ action: 'answered', decision: fleetOption, by })}
                  >
                    {fleetOption}
                  </button>
                )}
              </>
            )}
            <button disabled={busy} style={btn('plain', busy)} onClick={() => submit({ action: 'later', by })}>
              Later
            </button>
            {!a.review && (
              <button
                data-testid="ask-obsolete"
                disabled={busy}
                style={btn('plain', busy)}
                title="The question no longer applies: cleared without an answer, the ticket is not requeued"
                onClick={() => submit({ action: 'obsolete', by })}
              >
                Obsolete
              </button>
            )}
            {!a.review && askMapId && (
              <button type="button" data-testid="ask-discuss" aria-expanded={discussing} disabled={busy} style={btn('plain', busy)} onClick={() => setDiscussing((v) => !v)}>
                Discuss
              </button>
            )}
            <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
              <DelegatePicker mapId={askMapId} value={delegateTo} onChange={setDelegateTo} other={delegateOther} onOther={setDelegateOther} />
              <button
                disabled={busy || !delegateName(delegateTo, delegateOther)}
                style={btn('plain', busy || !delegateName(delegateTo, delegateOther))}
                onClick={() => submit({ action: 'delegate', by, delegateTo: delegateName(delegateTo, delegateOther) })}
              >
                Delegate
              </button>
            </span>
            {askMapId && row.status === 'open' && <RoutePicker mapId={askMapId} askId={a.id} current={askRoute} onRouted={setAskRoute} />}
          </div>
        </div>
      )}
    </section>
  );
}

const FLEET_OPTIONS = ['Fleet can fix it', 'Fleet can do it'];
const OTHER = '__other__';
const delegateName = (picked: string, other: string) => (picked === OTHER ? other.trim() : picked);

// One members request per map, shared by every card on the page.
const membersByMap = new Map<string, Promise<api.MapMember[]>>();
function mapMembers(mapId: string): Promise<api.MapMember[]> {
  let p = membersByMap.get(mapId);
  if (!p) {
    p = api.fetchMapMembers(mapId).then((r) => r.members, () => []);
    membersByMap.set(mapId, p);
  }
  return p;
}

/**
 * Who a question can be handed to: the people on the ask's map, or a name
 * typed in. It used to be Rita / Susi / Dana — Fulcrum's agents, which no
 * other project has.
 */
function DelegatePicker({ mapId, value, onChange, other, onOther }: { mapId: string | null; value: string; onChange: (v: string) => void; other: string; onOther: (v: string) => void }) {
  const me = useMindmapStore((s) => s.user?.id);
  const [members, setMembers] = useState<api.MapMember[]>([]);
  useEffect(() => {
    if (!mapId) return;
    let live = true;
    mapMembers(mapId).then((m) => live && setMembers(m.filter((x) => x.userId !== me && x.kind !== 'fleet')));
    return () => {
      live = false;
    };
  }, [mapId, me]);
  return (
    <>
      <select value={value} onChange={(e) => onChange(e.target.value)} style={{ fontSize: 12, maxWidth: 220 }} data-testid="ask-delegate-to">
        <option value="">Delegate to…</option>
        {members.map((m) => (
          <option key={m.userId} value={m.name || m.email || m.userId} title={m.email}>
            {m.name && m.email ? `${m.name} — ${m.email}` : m.name || m.email || m.userId}
          </option>
        ))}
        <option value={OTHER}>Someone else…</option>
      </select>
      {value === OTHER && (
        <input value={other} onChange={(e) => onOther(e.target.value)} placeholder="Name" style={{ fontSize: 12, width: 120 }} onKeyDown={(e) => e.stopPropagation()} />
      )}
    </>
  );
}

/** "→ Rita Muster" / "→ anyone (who knows …)" — the route tag on a card. */
export function routeText(r: Pick<AskRouteView, 'anyone' | 'userName' | 'whoKnows' | 'urgent'>): string {
  return `→ ${r.anyone ? 'anyone on the map' : (r.userName ?? 'a member')}${r.whoKnows ? ` (who knows: ${r.whoKnows})` : ''}${r.urgent ? ' · urgent' : ''}`;
}

/**
 * "Who knows?" (Onboarding 3/6): route the ask to a member of its map —
 * view access included — or open it to anyone there. The suggestions come
 * from attribution (who reported, proposed or commented in its area); a
 * click confirms, nothing is routed on its own.
 */
export function RoutePicker({ mapId, askId, current, onRouted }: { mapId: string; askId: string; current: AskRouteView | null; onRouted: (r: AskRouteView | null) => void }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<AskSuggestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pick, setPick] = useState('');
  const [whoKnows, setWhoKnows] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open || data) return;
    let live = true;
    api
      .suggestAskAnswerers(mapId, askId)
      .then((d) => live && setData(d))
      .catch((e) => live && setError(e instanceof Error ? e.message : 'failed'));
    return () => {
      live = false;
    };
  }, [open, data, mapId, askId]);
  async function route(input: { userId?: string; anyone?: boolean }) {
    setBusy(true);
    setError(null);
    try {
      onRouted(await api.routeAsk(mapId, askId, { ...input, whoKnows: whoKnows.trim() || null }));
      setOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'failed');
    } finally {
      setBusy(false);
    }
  }
  async function clear() {
    setBusy(true);
    try {
      await api.unrouteAsk(mapId, askId);
      onRouted(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'failed');
    } finally {
      setBusy(false);
    }
  }
  if (!open) {
    return (
      <span style={{ display: 'inline-flex', gap: 4 }}>
        <button data-testid="ask-route" disabled={busy} style={btn('plain', busy)} onClick={() => setOpen(true)}>
          {current ? 'Route elsewhere…' : 'Who knows?'}
        </button>
        {current && (
          <button data-testid="ask-unroute" disabled={busy} style={btn('plain', busy)} onClick={clear}>
            Take back
          </button>
        )}
      </span>
    );
  }
  return (
    <div data-testid="ask-route-panel" style={{ flexBasis: '100%', marginTop: 6, padding: 8, border: '1px solid #ddd6fe', borderRadius: 6, background: '#faf5ff', fontSize: 12 }}>
      {error && <div style={{ color: '#b91c1c', marginBottom: 4 }}>{error}</div>}
      {!data && !error && <div style={{ color: '#64748b' }}>Looking for who knows…</div>}
      {data && (
        <>
          {data.suggestions.length > 0 ? (
            <div style={{ marginBottom: 6 }}>
              <div style={{ color: '#475569', marginBottom: 2 }}>Might know:</div>
              {data.suggestions.map((g) => (
                <div key={g.userId} style={{ display: 'flex', gap: 6, alignItems: 'baseline', marginBottom: 2 }}>
                  <button disabled={busy} style={btn('plain', busy)} onClick={() => route({ userId: g.userId })}>
                    Ask {g.name}
                  </button>
                  <span style={{ color: '#64748b' }}>
                    {g.why}
                    {g.permission === 'view' ? ' · view access' : ''}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <div style={{ color: '#64748b', marginBottom: 6 }}>Nobody on the map reported, proposed or commented in its area — pick someone.</div>
          )}
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            <select value={pick} onChange={(e) => setPick(e.target.value)} style={{ fontSize: 12, maxWidth: 220 }} aria-label="Route to a member">
              <option value="">Any member…</option>
              {data.members.map((m) => (
                <option key={m.userId} value={m.userId}>
                  {m.name} ({m.permission})
                </option>
              ))}
            </select>
            <button disabled={busy || !pick} style={btn('plain', busy || !pick)} onClick={() => route({ userId: pick })}>
              Ask them
            </button>
            <input
              value={whoKnows}
              onChange={(e) => setWhoKnows(e.target.value)}
              onKeyDown={(e) => e.stopPropagation()}
              placeholder="Who knows… (hint, optional)"
              style={{ fontSize: 12, width: 200 }}
            />
            <button disabled={busy} style={btn('plain', busy)} onClick={() => route({ anyone: true })}>
              Open to anyone
            </button>
            <button style={btn('plain', false)} onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** The step's own label: its "Next step" line, the description's gist, or none for the bare tag note. */
function stepLabel(question: string): { label: string | null; text: string } {
  if (question.startsWith(NEXT_STEP)) return { label: 'Next step', text: question.slice(NEXT_STEP.length) };
  if (question.startsWith(STEP_DRAFT_PREFIX)) return { label: 'Next step (AI draft)', text: question.slice(STEP_DRAFT_PREFIX.length) };
  if (question.startsWith(BLOCKED)) return { label: 'Blocked', text: question.slice(BLOCKED.length) };
  if (question.startsWith(NEEDS_BRIEF)) return { label: 'Needs a brief', text: question.slice(NEEDS_BRIEF.length) };
  if (question === STEP_UNCLEAR || question.startsWith('Tagged ')) return { label: null, text: question };
  return { label: "What's left", text: question };
}
const NEXT_STEP = 'Next step: ';
const BLOCKED = 'Blocked: ';
const NEEDS_BRIEF = 'Needs a brief: ';

/**
 * The question as lead + numbered sub-questions + tail (core questionParts), not one block.
 * A person's step splits by core stepParts — runs numbered, a finding's points bulleted.
 */
export function QuestionText({ ask: a }: { ask: Ask }) {
  const brief = briefAskNodeId(a.id) !== null;
  // Blockers and briefs read like steps: "Blocked: …", not "Question (MindBlown): Blocked: …".
  const step = isPersonStepAsk(a) || blockerAskNodeId(a.id) !== null || brief;
  // A brief the AI asks about says so itself.
  const s = !step ? null : brief && !a.question.startsWith(NEEDS_BRIEF) ? { label: null, text: a.question } : stepLabel(a.question);
  const { lead, items, tail, ordered } = s ? stepParts(s.text) : { ...questionParts(a.question), ordered: true };
  const labelText = s ? (s.label ? `${s.label}: ` : '') : `Question (${a.question_author ?? '?'}): `;
  const label = labelText && <span style={{ color: '#64748b', fontSize: 12 }}>{labelText}</span>;
  return (
    <div style={{ marginTop: 6, fontSize: 14, lineHeight: 1.45 }} data-testid={step ? 'step-text' : 'ask-question'}>
      <PartsText lead={<>{label}{lead}</>} items={items} tail={tail} ordered={ordered} />
    </div>
  );
}

function GoneCard({ ask: a, at, onDismiss }: { ask: Ask; at: string; onDismiss: () => void }) {
  return (
    <section style={{ border: '1px dashed #cbd5e1', borderRadius: 8, padding: '8px 14px', marginBottom: 10, background: '#f8fafc', fontSize: 13, color: '#475569' }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
        {a.url ? (
          <a href={a.url} target="_blank" rel="noreferrer" style={{ fontWeight: 700, color: '#1d4ed8' }}>{ref(a)}</a>
        ) : (
          <b>{ref(a)}</b>
        )}
        <span style={{ fontWeight: 600 }}>{title(a)}</span>
        <span>· no longer open since the push at {fmtTime(at)} — answered elsewhere (terminal round), ticket closed, or node unparked by hand. Nothing left to do here.</span>
        <button onClick={onDismiss} style={{ marginLeft: 'auto', fontSize: 12, padding: '1px 8px', border: '1px solid #cbd5e1', borderRadius: 4, background: '#fff', color: '#334155', cursor: 'pointer' }}>
          Dismiss
        </button>
      </div>
    </section>
  );
}

const SOURCE_LABEL: Record<string, string> = {
  'tick:decision': 'Orchestrator (tick)',
  'tick:map': 'Node (blockedReason)',
  'mindblown:live': 'Node (blockedReason)',
  'rollup:prompt': 'Worker dialog (PROMPT-BLOCKED)',
  'pending-notes': 'Heartbeat backlog',
  // Tickets whose «Warum nicht jetzt gefixt» section (the CRM ticket-gate's
  // literal heading) names a human — the collector's GitHub sweep.
  'github:human': 'GitHub ticket (needs a human)',
  'github:needs-version': 'GitHub NEEDS-VERSION',
};

function AskDetails({ ask: a, row, node }: { ask: Ask; row: AskRow; node: Node | null | 'loading' | 'error' }) {
  const dl: [string, React.ReactNode][] = [];
  if (a.url) dl.push(['Ticket', <a key="u" href={a.url} target="_blank" rel="noreferrer" style={{ color: '#1d4ed8' }}>{a.url}</a>]);
  if (a.requirement) dl.push(['Requirement', a.requirement]);
  if (a.labels && a.labels.length > 0) dl.push(['Labels', a.labels.join(', ')]);
  if (a.milestone) dl.push(['Milestone', a.milestone]);
  if (a.answerers && a.answerers.length > 1) dl.push(['Involved', a.answerers.join(', ')]);
  dl.push(['Sources', a.sources.map((s) => SOURCE_LABEL[s] ?? s).join(' · ')]);
  dl.push(['Seen', `since ${fmtTime(row.firstSeenAt)}, last pushed ${fmtTime(row.pushedAt)}`]);
  if (a.unblocks.pr) dl.push(['PR', `${a.unblocks.pr}${a.unblocks.pr_state ? ` (${a.unblocks.pr_state})` : ''}`]);
  const qs = (a.questions ?? []).filter((q) => q.text.trim() !== a.question.trim());
  return (
    <div style={{ marginTop: 8, padding: '8px 10px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 6, fontSize: 12 }}>
      <dl style={{ margin: 0, display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '2px 10px' }}>
        {dl.map(([k, v]) => (
          <React.Fragment key={k}>
            <dt style={{ color: '#64748b' }}>{k}</dt>
            <dd style={{ margin: 0, overflowWrap: 'anywhere' }}>{v}</dd>
          </React.Fragment>
        ))}
      </dl>
      {qs.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <div style={{ color: '#64748b' }}>Same question, other wordings:</div>
          {qs.map((q, i) => (
            <div key={i} style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>
              <span style={{ color: '#64748b' }}>{SOURCE_LABEL[q.source] ?? q.source}{q.author ? ` (${q.author})` : ''}: </span>
              {q.text}
            </div>
          ))}
        </div>
      )}
      {a.unblocks.node_id && (
        <div style={{ marginTop: 8 }}>
          <div style={{ color: '#64748b' }}>Node</div>
          {node === 'loading' && <Muted>loading…</Muted>}
          {node === 'error' && <Muted>Node unavailable (deleted, or no permission)</Muted>}
          {node && node !== 'loading' && node !== 'error' && (
            <div style={{ marginTop: 2 }}>
              <div><b>{node.text}</b> · status {node.status ?? '—'}{node.claimedBySession ? ` · claimed by ${node.claimedBySession}` : ''}{node.tags.length ? ` · tags ${node.tags.join(', ')}` : ''}</div>
              {node.blockedReason && <div style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}><span style={{ color: '#64748b' }}>blockedReason: </span>{node.blockedReason}</div>}
              {proseMirrorToPlainText(node.description) && (
                <div style={{ marginTop: 4, whiteSpace: 'pre-wrap', maxHeight: 240, overflow: 'auto' }}>
                  <span style={{ color: '#64748b' }}>Description: </span>
                  {proseMirrorToPlainText(node.description)}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Tag({ color, children }: { color: string; children: React.ReactNode }) {
  return (
    <span style={{ fontSize: 11, padding: '1px 6px', borderRadius: 4, border: `1px solid ${color}`, color }}>{children}</span>
  );
}
