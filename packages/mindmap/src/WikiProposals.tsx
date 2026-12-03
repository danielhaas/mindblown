/**
 * Proposals in the wiki (Contributions 3/5).
 *
 *   The list     — "Proposals" in the wiki sidebar: the map's proposals,
 *                  open first, newest or most supported first; each row
 *                  kind, title, proposer, +1s, comments, status.
 *   The marker   — a paragraph with open change proposals shows "2
 *                  proposals" in its badge row (beside "Change requested
 *                  · #N"); opening it lists just those.
 *   The proposal — text, the paragraph it is about (with a link to the
 *                  page), proposer, supporters, the comments, the status
 *                  with the decider's reason; "+1" and "Comment" for
 *                  anyone with view access, "Merge into…" another proposal
 *                  or ticket for someone with edit. A merged one says
 *                  "Merged into #N" and stays readable; its supporters
 *                  (and, on a proposal, its comments) went to the target
 *                  (server services/proposals.ts carryOver).
 *
 * Everyone with view access sees every proposal of the map.
 *
 * Contributions 5/5: "Your input" in the sidebar — the reader's own
 * proposals and the ones they +1'd, each with what became of it (proposed,
 * accepted, merged into #N, declined: reason, in progress, shipped with
 * links to what changed). A shipped proposal shows those links too.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  decidedSince,
  decidedSinceLine,
  isOpenProposal,
  isWaitingProposal,
  markdownToPlain,
  isProposer,
  proposalTakesComments,
  proposalTakesSupport,
  proposalMarkerLabel,
  proposalStatusLabel,
  yourInput,
  sortProposals,
  type Proposal,
  type ProposalAnchor,
  type ProposalDetail,
  type ProposalMergeTarget,
  type ProposalSort,
  type ProposalStage,
  type ProposalTicket,
} from '@mindblown/core';
import * as api from './api.js';

const INK = '#1e293b';
const MUTED = '#64748b';
const FAINT = '#94a3b8';
const HAIRLINE = '#e2e8f0';
const ACCENT = '#4f46e5';
const ACCENT_SOFT = '#eef2ff';
const DANGER = '#b91c1c';

const KIND_LABEL: Record<Proposal['kind'], string> = { change: 'Change', addition: 'Idea' };

/** What the pane shows: one proposal, or the list — all of them or one paragraph's. */
export interface ProposalsPaneState {
  nodeId: string | null;
  paragraph: ProposalAnchor | null;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "Merged into #42", or the target's title when it has no forge issue. */
export function mergedLabel(m: NonNullable<Proposal['mergedInto']>): string {
  return `Merged into ${m.ref ?? (m.title ? `“${m.title}”` : 'another ticket')}`;
}

/** "#42", else the target's title in quotes. */
function mergedTargetName(m: NonNullable<Proposal['mergedInto']>): string {
  return m.ref ?? (m.title ? `“${m.title}”` : 'the other ticket');
}

/** The status as a reader reads it. */
export function stageLabel(p: Pick<Proposal, 'stage' | 'mergedInto'> & { spam?: boolean }): string {
  if (p.spam) return 'Marked spam — only editors see it';
  const labels: Record<ProposalStage, string> = {
    proposed: 'Waiting for a decision',
    accepted: 'Accepted',
    merged: 'Merged',
    declined: 'Declined',
    in_progress: 'In progress',
    done: 'Shipped',
  };
  return p.mergedInto ? `${mergedLabel(p.mergedInto)}${p.stage === 'merged' ? '' : ` · ${labels[p.stage]}`}` : labels[p.stage];
}

/**
 * Where an accepted proposal sits on the plan — it is the same node — or
 * the ticket a merged one went into: the path above it, status, version,
 * sprint, who is on it, and a way onto the map.
 */
export function TicketCard({ ticket, onOpenNode }: { ticket: ProposalTicket; onOpenNode?: (nodeId: string) => void }) {
  const facts = [
    ticket.status && `Status: ${ticket.status}`,
    ticket.version && `Version: ${ticket.version}`,
    ticket.sprint && `Sprint: ${ticket.sprint}`,
    ticket.assignees.length > 0 ? `On it: ${ticket.assignees.join(', ')}` : 'Nobody on it yet',
  ].filter(Boolean);
  return (
    <div data-testid="proposal-ticket" style={{ marginTop: 8, padding: '6px 10px', background: '#fff', border: `1px solid ${HAIRLINE}`, borderRadius: 6, fontSize: 12.5, lineHeight: 1.5 }}>
      <div>
        <span style={{ color: MUTED }}>On the plan: </span>
        {ticket.path.length > 0 && <span style={{ color: MUTED }}>{ticket.path.join(' › ')} › </span>}
        <strong>{ticket.title}</strong>
      </div>
      <div style={{ color: MUTED }}>{facts.join(' · ')}</div>
      {onOpenNode && (
        <button type="button" onClick={() => onOpenNode(ticket.nodeId)} style={linkButton}>
          Open the ticket on the map
        </button>
      )}
    </div>
  );
}

/** "What changed" once shipped: the pull requests and the wiki change. Nothing before. */
function ShippedLinks({ proposal }: { proposal: Pick<Proposal, 'stage' | 'shipped'> }) {
  const changes = proposal.stage === 'done' ? (proposal.shipped?.changes ?? []) : [];
  if (changes.length === 0) return null;
  return (
    <span style={{ fontSize: 12, color: MUTED }}>
      {' '}— what changed:{' '}
      {changes.map((c, i) => (
        <span key={c.url}>
          {i > 0 && ', '}
          <a href={c.url} target="_blank" rel="noreferrer" style={{ color: ACCENT }}>
            {c.label}
          </a>
        </span>
      ))}
    </span>
  );
}

/** When this reader last opened the map's wiki, per browser (ISO 8601). */
const visitKey = (mapId: string, userId: string) => `mb-wiki-visit:${mapId}:${userId}`;

function readVisit(mapId: string, userId: string): string | null {
  try {
    return localStorage.getItem(visitKey(mapId, userId));
  } catch {
    return null;
  }
}

function writeVisit(mapId: string, userId: string, at: string) {
  try {
    localStorage.setItem(visitKey(mapId, userId), at);
  } catch {
    // Storage blocked: nothing is marked new next time.
  }
}

/**
 * "New since your last visit": the reader's proposals decided since they
 * last opened this map's wiki (this browser). Read once when the
 * proposals arrive — the visit is recorded then — so the next visit shows
 * the normal page. The first visit marks nothing (the welcome greets them).
 */
export function useDecidedSinceLastVisit(mapId: string | null, proposals: Proposal[] | null, userId: string | null): Set<string> {
  const [fresh, setFresh] = useState<{ key: string; ids: Set<string> } | null>(null);
  const key = mapId && userId ? `${mapId}:${userId}` : null;
  useEffect(() => {
    if (!key || !mapId || !userId || !proposals || fresh?.key === key) return;
    const last = readVisit(mapId, userId);
    writeVisit(mapId, userId, new Date().toISOString());
    setFresh({ key, ids: new Set(last ? decidedSince(proposals, userId, last).map((p) => p.nodeId) : []) });
  }, [key, mapId, userId, proposals, fresh?.key]);
  return fresh?.key === key ? fresh.ids : NONE;
}
const NONE: Set<string> = new Set();

/**
 * "Your input" (Contributions 5/5) in the wiki sidebar: what became of the
 * reader's proposals and the ones they +1'd. Nothing when there are none.
 * `fresh`: their proposals decided since their last visit — said once on
 * top ("2 of your ideas were decided") and marked "new".
 */
export function YourInput({
  proposals,
  userId,
  onOpen,
  fresh = NONE,
}: {
  proposals: Proposal[] | null;
  userId: string | null;
  onOpen: (nodeId: string) => void;
  fresh?: Set<string>;
}) {
  if (!proposals || !userId) return null;
  const { proposed, supported } = yourInput(proposals, userId);
  if (proposed.length === 0 && supported.length === 0) return null;
  const freshCount = proposed.filter((p) => fresh.has(p.nodeId)).length;
  const group = (label: string, items: Proposal[]) =>
    items.length > 0 && (
      <div role="group" aria-label={label}>
        <div style={{ padding: '6px 14px 2px', fontSize: 11, color: FAINT, textTransform: 'uppercase', letterSpacing: 0.4 }}>{label}</div>
        <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {items.map((p) => (
            <li key={p.nodeId} data-testid="your-input-row" style={{ padding: '3px 14px', fontSize: 12.5, lineHeight: 1.4 }}>
              <button type="button" onClick={() => onOpen(p.nodeId)} style={{ ...linkButton, color: INK, fontWeight: 600, textAlign: 'left' }}>
                {p.title}
              </button>
              {fresh.has(p.nodeId) && (
                <span data-testid="your-input-new" style={{ marginLeft: 6, padding: '0 5px', borderRadius: 4, fontSize: 10.5, fontWeight: 700, color: '#fff', background: ACCENT }}>
                  new
                </span>
              )}
              <span style={{ display: 'block', color: p.stage === 'declined' ? DANGER : MUTED }} data-testid="your-input-status">
                {proposalStatusLabel(p)}
                <ShippedLinks proposal={p} />
              </span>
            </li>
          ))}
        </ul>
      </div>
    );
  return (
    <nav aria-label="Your input" style={{ padding: '4px 0 6px', borderBottom: `1px solid ${HAIRLINE}` }}>
      <div style={{ padding: '6px 14px 0', fontSize: 13, fontWeight: 600, color: INK }}>Your input</div>
      {freshCount > 0 && (
        <div role="status" data-testid="your-input-since" style={{ margin: '4px 14px 2px', padding: '4px 8px', fontSize: 12, color: '#312e81', background: ACCENT_SOFT, borderRadius: 6 }}>
          New since your last visit: {decidedSinceLine(freshCount)}.
        </div>
      )}
      {group('Your proposals', proposed)}
      {group("You +1'd", supported)}
    </nav>
  );
}

/** The paragraph's marker, in the "This is wrong" badge row. */
export function ProposalMarker({ count, onOpen }: { count: number; onOpen: () => void }) {
  return (
    <button type="button" className="mb-change-badge mb-proposal-badge" onClick={onOpen} title="Readers proposed changes to this paragraph">
      {proposalMarkerLabel(count)}
    </button>
  );
}

export function ProposalsPane({
  mapId,
  proposals,
  state,
  canEdit,
  userId,
  onState,
  onBack,
  onOpenDoc,
  onOpenNode,
  onChanged,
}: {
  mapId: string;
  proposals: Proposal[] | null;
  state: ProposalsPaneState;
  canEdit: boolean;
  userId: string | null;
  onState: (s: ProposalsPaneState) => void;
  onBack: () => void;
  onOpenDoc: (path: string) => void;
  /** Opens a ticket of the plan (not a proposal) on the map. */
  onOpenNode?: (nodeId: string) => void;
  /** Something changed here (a +1, a comment, a merge): reload the list. */
  onChanged: () => void;
}) {
  return (
    <div style={{ maxWidth: 860 }}>
      {state.nodeId ? (
        <>
          <button
            type="button"
            onClick={() => onState({ ...state, nodeId: null })}
            style={{ ...linkButton, marginBottom: 12 }}
          >
            ← {state.paragraph ? 'The paragraph’s proposals' : 'All proposals'}
          </button>
          <ProposalView
            key={state.nodeId}
            mapId={mapId}
            nodeId={state.nodeId}
            canEdit={canEdit}
            userId={userId}
            onOpen={(nodeId) => onState({ nodeId, paragraph: null })}
            onOpenDoc={onOpenDoc}
            onOpenNode={onOpenNode}
            onChanged={onChanged}
          />
        </>
      ) : (
        <>
          <button type="button" onClick={onBack} style={{ ...linkButton, marginBottom: 12 }}>
            ← Back to the page
          </button>
          <ProposalList proposals={proposals} paragraph={state.paragraph} onOpen={(nodeId) => onState({ ...state, nodeId })} onShowAll={() => onState({ nodeId: null, paragraph: null })} />
        </>
      )}
    </div>
  );
}

function ProposalList({
  proposals,
  paragraph,
  onOpen,
  onShowAll,
}: {
  proposals: Proposal[] | null;
  paragraph: ProposalAnchor | null;
  onOpen: (nodeId: string) => void;
  onShowAll: () => void;
}) {
  const [sort, setSort] = useState<ProposalSort>('newest');
  if (!proposals) return <div style={{ fontSize: 13, color: MUTED }}>Loading the proposals…</div>;
  const shown = paragraph
    ? proposals.filter((p) => p.kind === 'change' && p.anchor?.docPath === paragraph.docPath && p.anchor.quote.trim() === paragraph.quote.trim())
    : proposals;
  // One definition everywhere (the sidebar, Approvals, the header badge): waiting for a decision.
  const waiting = shown.filter(isWaitingProposal).length;
  return (
    <section aria-label="Proposals">
      <h2 style={{ fontSize: 18, margin: '0 0 4px', color: INK }}>{paragraph ? 'Proposals on this paragraph' : 'Proposals'}</h2>
      <div style={{ fontSize: 12.5, color: MUTED, marginBottom: 10, lineHeight: 1.5 }}>
        {paragraph ? (
          <>
            <q style={{ fontStyle: 'italic' }}>{snippet(paragraph.quote)}</q> in {paragraph.docPath} ·{' '}
            <button type="button" onClick={onShowAll} style={linkButton}>
              All proposals
            </button>
          </>
        ) : (
          'Changes and ideas readers of this map proposed. Everyone who can read the map sees them; +1 and comment on any of them.'
        )}
      </div>
      <div style={{ display: 'flex', gap: 10, alignItems: 'baseline', fontSize: 12, color: MUTED, marginBottom: 8 }}>
        <span data-testid="proposals-count">{waiting} waiting for a decision · {plural(shown.length, 'proposal', 'proposals')}</span>
        <span style={{ marginLeft: 'auto' }}>Sort:</span>
        {(['newest', 'supported'] as const).map((s) => (
          <button
            key={s}
            type="button"
            aria-pressed={sort === s}
            onClick={() => setSort(s)}
            style={{ ...linkButton, color: sort === s ? ACCENT : MUTED, fontWeight: sort === s ? 700 : 500 }}
          >
            {s === 'newest' ? 'Newest' : 'Most supported'}
          </button>
        ))}
      </div>
      {shown.length === 0 ? (
        <div style={{ fontSize: 13, color: MUTED, padding: '12px 0' }}>No proposals yet. “Suggest a change” under a paragraph or “Suggest an idea” files one.</div>
      ) : (
        <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {sortProposals(shown, sort).map((p) => (
            <li key={p.nodeId} style={{ borderTop: `1px solid ${HAIRLINE}` }}>
              <button type="button" onClick={() => onOpen(p.nodeId)} className="mb-proposal-row" data-testid="wiki-proposal-row">
                <span style={kindTag(p.kind)}>{KIND_LABEL[p.kind]}</span>
                <span style={{ fontWeight: 600, color: isOpenProposal(p) ? INK : MUTED }}>{p.title}</span>
                <span style={{ display: 'block', fontSize: 12, color: MUTED, marginTop: 2 }}>
                  {p.proposerName ?? 'someone'} · +{p.supporters.length} · {plural(p.commentCount, 'comment', 'comments')} · {stageLabel(p)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function ProposalView({
  mapId,
  nodeId,
  canEdit,
  userId,
  onOpen,
  onOpenDoc,
  onOpenNode,
  onChanged,
}: {
  mapId: string;
  nodeId: string;
  canEdit: boolean;
  userId: string | null;
  onOpen: (nodeId: string) => void;
  onOpenDoc: (path: string) => void;
  onOpenNode?: (nodeId: string) => void;
  onChanged: () => void;
}) {
  const [p, setP] = useState<ProposalDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setP(await api.fetchProposal(mapId, nodeId));
      setError(null);
    } catch (err) {
      setError(errorText(err));
    }
  }, [mapId, nodeId]);
  useEffect(() => {
    void load();
    // Someone else +1'd, commented or decided: read it again.
    const onPush = (e: Event) => {
      const id = (e as CustomEvent<{ nodeId?: string }>).detail?.nodeId;
      if (!id || id === nodeId) void load();
    };
    window.addEventListener('ws:proposals', onPush);
    return () => window.removeEventListener('ws:proposals', onPush);
  }, [load, nodeId]);

  const act = async (run: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await run();
      await load();
      onChanged();
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (!p) return <div style={{ fontSize: 13, color: error ? DANGER : MUTED }}>{error ?? 'Loading…'}</div>;
  const supported = !!userId && p.supporters.some((s) => s.userId === userId);
  const declined = p.stage === 'declined';
  const ownText = proposalOwnText(p.description, p.anchor);
  const own = isProposer(p, userId);
  // +1: not on your own, and a decided one takes no new +1 (yours can still be taken back).
  const canSupport = !own && (proposalTakesSupport(p) || supported);
  const canComment = proposalTakesComments(p);

  return (
    <article aria-label={p.title}>
      <div style={{ marginBottom: 6 }}>
        <span style={kindTag(p.kind)}>{KIND_LABEL[p.kind]}</span>
        <span style={{ fontSize: 12, color: MUTED }}>
          from {p.proposerName ?? 'someone'} · {new Date(p.createdAt).toLocaleDateString()}
        </span>
      </div>
      <h2 style={{ fontSize: 18, margin: '0 0 8px', color: INK }}>{p.title}</h2>
      <div role="status" aria-label="Status" style={{ ...statusBox, ...(declined ? { background: '#fef2f2', borderColor: '#fecaca' } : {}) }}>
        <strong>{stageLabel(p)}</strong>
        {declined && p.declineReason && <> — {p.declineReason}</>}
        {p.mergedInto && (
          <>
            {/* A proposal target opens here; a ticket of the plan opens on the map — the proposal viewer cannot show it. */}
            {(p.mergedInto.isProposal || onOpenNode) && (
              <>
                {' '}
                <button
                  type="button"
                  onClick={() => (p.mergedInto!.isProposal ? onOpen(p.mergedInto!.nodeId) : onOpenNode!(p.mergedInto!.nodeId))}
                  style={linkButton}
                  title={p.mergedInto.title}
                >
                  Open it
                </button>
              </>
            )}
            <span style={{ color: MUTED }}> — your +1s moved to {mergedTargetName(p.mergedInto)}.</span>
            {p.mergeNote && (
              <div data-testid="proposal-merge-note" style={{ marginTop: 4 }}>
                <span style={{ color: MUTED }}>What about the rest: </span>
                <span style={{ whiteSpace: 'pre-wrap' }}>{p.mergeNote}</span>
              </div>
            )}
          </>
        )}
        <ShippedLinks proposal={p} />
        {p.stage === 'proposed' && p.deciders && (
          <div data-testid="proposal-deciders" style={{ marginTop: 4, color: MUTED, fontSize: 12.5 }}>
            {p.deciders.length > 0
              ? `Who decides: ${p.deciders.join(', ')} — the owner and everyone with edit access. ${p.proposerName ? `${p.proposerName} hears` : 'The proposer hears'} when they do.`
              : 'Who decides: the owner and everyone with edit access.'}
          </div>
        )}
        {p.ticket && <TicketCard ticket={p.ticket} onOpenNode={onOpenNode} />}
      </div>
      {p.anchor && (
        <figure style={{ margin: '12px 0' }}>
          <figcaption style={{ fontSize: 12, color: MUTED, marginBottom: 4 }}>
            About this paragraph of{' '}
            <button type="button" onClick={() => onOpenDoc(p.anchor!.docPath)} style={linkButton}>
              {p.anchor.docPath}
            </button>
          </figcaption>
          <blockquote style={quoteStyle}>{markdownToPlain(p.anchor.quote).trim()}</blockquote>
        </figure>
      )}
      {ownText && <div style={{ fontSize: 14, color: INK, whiteSpace: 'pre-wrap', lineHeight: 1.6, margin: '10px 0' }}>{ownText}</div>}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', margin: '14px 0 6px' }}>
        {canSupport && (
          <button
            type="button"
            disabled={busy}
            aria-pressed={supported}
            onClick={() => void act(() => api.supportProposal(mapId, nodeId, !supported))}
            style={supported ? primaryButton : secondaryButton}
            title={supported ? 'Take your +1 back' : 'Back this proposal'}
          >
            +1{supported ? ' ✓' : ''}
          </button>
        )}
        {!proposalTakesSupport(p) && (
          <span style={{ fontSize: 12.5, color: MUTED }} data-testid="proposal-decided">
            Decided — no new +1s{canComment ? '' : ' or comments'}.
          </span>
        )}
        <span style={{ fontSize: 12.5, color: MUTED }} data-testid="proposal-supporters">
          {p.supporters.length === 0 ? 'No supporters yet' : `${plural(p.supporters.length, 'supporter', 'supporters')}: ${p.supporters.map((s) => s.userName ?? 'someone').join(', ')}`}
        </span>
      </div>
      {canEdit && p.stage === 'proposed' && (
        <MergeInto
          mapId={mapId}
          proposal={p}
          disabled={busy}
          onMerge={(target, note) => act(() => api.decideProposal(mapId, nodeId, { decision: 'merge', mergedInto: target, ...(note ? { note } : {}) }))}
        />
      )}
      {error && <div role="alert" style={{ fontSize: 12.5, color: DANGER, margin: '6px 0' }}>{error}</div>}

      <section aria-label="Comments" style={{ marginTop: 18 }}>
        <h3 style={{ fontSize: 14, margin: '0 0 6px', color: INK }}>{plural(p.comments.length, 'comment', 'comments')}</h3>
        {p.comments.map((c) => (
          <div key={c.id} style={{ borderTop: `1px solid ${HAIRLINE}`, padding: '8px 0' }}>
            <div style={{ fontSize: 12, color: MUTED }}>
              <strong style={{ color: INK }}>{c.userName ?? 'someone'}</strong> · {new Date(c.createdAt).toLocaleString()}
            </div>
            <div style={{ fontSize: 13.5, color: INK, whiteSpace: 'pre-wrap', marginTop: 2 }}>{c.text}</div>
          </div>
        ))}
        {canComment && (
          <>
            <textarea
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              rows={3}
              placeholder="Add to the discussion"
              aria-label="Comment"
              style={field}
            />
            <button
              type="button"
              disabled={busy || !comment.trim()}
              onClick={() =>
                void act(() => api.commentOnProposal(mapId, nodeId, comment.trim())).then((ok) => {
                  if (ok) setComment('');
                })
              }
              style={{ ...secondaryButton, marginTop: 6, opacity: busy || !comment.trim() ? 0.5 : 1 }}
            >
              Comment
            </button>
          </>
        )}
      </section>
    </article>
  );
}

/** How many targets the picker lists at once; typing narrows it. */
const PICKER_MAX = 30;

/** "Merge into…" another proposal or an open ticket (edit). */
function MergeInto({ mapId, proposal, disabled, onMerge }: { mapId: string; proposal: Proposal; disabled: boolean; onMerge: (nodeId: string, note: string) => Promise<boolean> }) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const [targets, setTargets] = useState<ProposalMergeTarget[] | null>(null);
  const [filter, setFilter] = useState('');
  const [target, setTarget] = useState<ProposalMergeTarget | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!open) {
    return (
      <button
        type="button"
        disabled={disabled}
        onClick={() => {
          setOpen(true);
          api.fetchProposalMergeTargets(mapId, proposal.nodeId).then(
            (r) => setTargets(r.items),
            (err: unknown) => setError(errorText(err)),
          );
        }}
        style={{ ...linkButton, margin: '4px 0' }}
      >
        Merge into…
      </button>
    );
  }
  const q = filter.trim().toLowerCase();
  const shown = (targets ?? []).filter((t) => !q || t.title.toLowerCase().includes(q));
  return (
    <div style={{ margin: '8px 0', padding: '8px 10px', border: `1px solid ${HAIRLINE}`, borderRadius: 8 }} data-testid="wiki-merge-picker">
      <div style={{ fontSize: 12, color: MUTED }}>A duplicate: merge it into another proposal or ticket — its supporters (and on a proposal, its comments) move there.</div>
      <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Find a proposal or ticket" aria-label="Find a proposal or ticket to merge into" style={field} />
      {!targets && !error && <div style={{ fontSize: 12, color: FAINT, marginTop: 4 }}>Loading…</div>}
      {targets && shown.length === 0 && <div style={{ fontSize: 12, color: FAINT, marginTop: 4 }}>Nothing open matches.</div>}
      <div style={{ maxHeight: 220, overflowY: 'auto', marginTop: 4 }}>
        {shown.slice(0, PICKER_MAX).map((t) => (
          <label key={t.nodeId} style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13, padding: '3px 0', cursor: 'pointer' }}>
            <input type="radio" name={`wiki-merge-${proposal.nodeId}`} checked={target?.nodeId === t.nodeId} onChange={() => setTarget(t)} />
            {t.isProposal && <span style={kindTag('addition')}>proposal</span>}
            {t.title}
          </label>
        ))}
        {shown.length > PICKER_MAX && <div style={{ fontSize: 12, color: FAINT }}>…{shown.length - PICKER_MAX} more — type to narrow.</div>}
      </div>
      <textarea
        value={note}
        onChange={(e) => setNote(e.target.value)}
        rows={2}
        placeholder="Optional: what happens to the part it does not cover (the proposer reads this)"
        aria-label="Merge note (optional)"
        style={field}
      />
      {error && <div style={{ fontSize: 12, color: DANGER, marginTop: 4 }}>{error}</div>}
      <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
        <button
          type="button"
          disabled={disabled || !target}
          onClick={() =>
            target &&
            void onMerge(target.nodeId, note.trim()).then((ok) => {
              if (ok) setOpen(false);
            })
          }
          style={{ ...primaryButton, opacity: disabled || !target ? 0.5 : 1 }}
        >
          {target ? `Merge into ${target.title}` : 'Pick one'}
        </button>
        <button type="button" disabled={disabled} onClick={() => setOpen(false)} style={secondaryButton}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/**
 * The proposer's own words. A change proposal's description ends with the
 * paragraph it is about ("About this paragraph of …:" and the quote, for
 * readers of the ticket elsewhere); the figure above already shows it.
 */
export function proposalOwnText(description: string | null, anchor: Proposal['anchor']): string {
  const text = description ?? '';
  if (!anchor) return text;
  const at = text.lastIndexOf(`About this paragraph of ${anchor.docPath.trim()}:`);
  return (at >= 0 ? text.slice(0, at) : text).trim();
}

function snippet(text: string): string {
  const flat = markdownToPlain(text).replace(/\s+/g, ' ').trim();
  return flat.length > 120 ? `${flat.slice(0, 117)}…` : flat;
}

const kindTag = (kind: Proposal['kind']): React.CSSProperties => ({
  display: 'inline-block',
  marginRight: 6,
  padding: '0 6px',
  borderRadius: 4,
  fontSize: 11,
  fontWeight: 600,
  background: kind === 'change' ? '#eff6ff' : '#f0fdf4',
  color: kind === 'change' ? '#1e40af' : '#166534',
});

const linkButton: React.CSSProperties = {
  border: 'none',
  background: 'none',
  padding: 0,
  fontSize: 12,
  fontWeight: 600,
  color: ACCENT,
  cursor: 'pointer',
  fontFamily: 'inherit',
};

const secondaryButton: React.CSSProperties = {
  padding: '5px 12px',
  fontSize: 12,
  fontWeight: 600,
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 6,
  background: '#fff',
  color: INK,
  cursor: 'pointer',
  fontFamily: 'inherit',
};

const primaryButton: React.CSSProperties = { ...secondaryButton, border: `1px solid ${ACCENT}`, background: ACCENT, color: '#fff' };

const statusBox: React.CSSProperties = {
  padding: '6px 10px',
  fontSize: 13,
  color: INK,
  background: ACCENT_SOFT,
  border: '1px solid #c7d2fe',
  borderRadius: 8,
};

const quoteStyle: React.CSSProperties = {
  margin: 0,
  padding: '6px 12px',
  borderLeft: `3px solid ${HAIRLINE}`,
  color: MUTED,
  fontSize: 13.5,
  whiteSpace: 'pre-wrap',
};

const field: React.CSSProperties = {
  display: 'block',
  width: '100%',
  boxSizing: 'border-box',
  marginTop: 6,
  padding: '6px 8px',
  fontSize: 13,
  fontFamily: 'inherit',
  color: INK,
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 6,
};

export const WIKI_PROPOSALS_CSS = `
  .mb-proposal-badge { cursor: pointer; font-family: inherit; color: #3730a3; background: ${ACCENT_SOFT}; border-color: #c7d2fe; }
  .mb-proposal-row { display: block; width: 100%; text-align: left; border: none; background: none; padding: 8px 4px; font-size: 13.5px; cursor: pointer; font-family: inherit; }
  .mb-proposal-row:hover { background: #f8fafc; }
`;
