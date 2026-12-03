/**
 * Decisions in the wiki (Onboarding 4/6; rules in core decisions.ts, the
 * list from server services/decisions.ts — generated, not a repo file).
 *
 *   The page    — "Decisions" in the wiki sidebar: decided proposals
 *                 (accepted, merged, declined with the reason), answered
 *                 asks («Decision (name, date): …»), doc changes taken back
 *                 with why — newest first, with a search box.
 *   Each entry  — what was decided, by whom, when, why, and links to the
 *                 proposal / ticket / revert PR and to the wiki page (and
 *                 paragraph) it concerns.
 *   On a page   — "Decisions about this page" at its bottom.
 *
 * The server already left out what this reader may not see.
 */
import { useState } from 'react';
import { searchDecisions, type DecisionEntry, type OpenDecision } from '@mindblown/core';

const INK = '#1e293b';
const MUTED = '#64748b';
const FAINT = '#94a3b8';
const HAIRLINE = '#e2e8f0';
const ACCENT = '#4f46e5';
const DANGER = '#b91c1c';
const GOOD = '#15803d';
const OPEN_COLOR = '#b45309';

const OUTCOME_LABEL: Record<DecisionEntry['outcome'], string> = {
  accepted: 'Accepted',
  merged: 'Merged',
  declined: 'Declined',
  decided: 'Decided',
  reverted: 'Taken back',
};
const OUTCOME_COLOR: Record<DecisionEntry['outcome'], string> = { accepted: GOOD, merged: MUTED, declined: DANGER, decided: ACCENT, reverted: DANGER };
const SOURCE_LABEL: Record<DecisionEntry['source'], string> = { proposal: 'Proposal', ask: 'Question', revert: 'Docs' };

export interface DecisionLinks {
  /** Open a proposal in the wiki's proposals pane. */
  onOpenProposal: (nodeId: string) => void;
  /** Open a wiki page. */
  onOpenDoc: (path: string) => void;
  /** Open a ticket on the map (no forge issue to link to). */
  onOpenNode?: (nodeId: string) => void;
}

function formatDay(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

/** One entry. `onPage`: shown under its own page — no link back to it. */
export function DecisionRow({ entry: e, links, onPage = false }: { entry: DecisionEntry; links: DecisionLinks; onPage?: boolean }) {
  const quote = e.quote ? e.quote.replace(/\s+/g, ' ').trim() : '';
  return (
    <li data-testid="decision-row" style={{ padding: '10px 0', borderTop: `1px solid ${HAIRLINE}`, fontSize: 13, lineHeight: 1.5, color: INK }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
        <span style={{ fontSize: 11, fontWeight: 700, color: OUTCOME_COLOR[e.outcome], textTransform: 'uppercase', letterSpacing: 0.3 }}>{OUTCOME_LABEL[e.outcome]}</span>
        <strong>{e.title}</strong>
      </div>
      <div style={{ color: MUTED, fontSize: 12.5 }}>
        {e.outcome === 'decided' || e.outcome === 'merged' ? `${e.decision} · ` : ''}
        {e.by ? `by ${e.by} · ` : ''}
        {formatDay(e.at)}
        <span style={{ color: FAINT }}> · {SOURCE_LABEL[e.source]}</span>
      </div>
      {e.reason && (
        <div data-testid="decision-reason" style={{ marginTop: 2 }}>
          <span style={{ color: MUTED }}>Why: </span>
          {e.reason}
        </div>
      )}
      {quote && (
        <blockquote style={{ margin: '4px 0 0', padding: '2px 8px', borderLeft: `3px solid ${HAIRLINE}`, color: MUTED, fontSize: 12.5 }}>
          {quote.length > 240 ? `${quote.slice(0, 240)}…` : quote}
        </blockquote>
      )}
      <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', marginTop: 4, fontSize: 12 }}>
        {e.source === 'proposal' && e.nodeId && (
          <button type="button" onClick={() => links.onOpenProposal(e.nodeId!)} style={linkButton}>
            The proposal
          </button>
        )}
        {e.ticket ? (
          <a href={e.ticket.url} target="_blank" rel="noreferrer" style={{ color: ACCENT, textDecoration: 'none' }}>
            Ticket {e.ticket.ref} ↗
          </a>
        ) : (
          e.source === 'ask' &&
          e.nodeId &&
          links.onOpenNode && (
            <button type="button" onClick={() => links.onOpenNode!(e.nodeId!)} style={linkButton}>
              The ticket
            </button>
          )
        )}
        {e.askId && <span style={{ color: FAINT }}>Ask {e.askId}</span>}
        {e.link && (
          <a href={e.link.url} target="_blank" rel="noreferrer" style={{ color: ACCENT, textDecoration: 'none' }}>
            {e.link.label} ↗
          </a>
        )}
        {!onPage && e.docPath && (
          <button type="button" onClick={() => links.onOpenDoc(e.docPath!)} style={linkButton} title={e.docPath}>
            {e.docPath}
          </button>
        )}
      </div>
    </li>
  );
}

function formatDue(iso: string): string {
  const d = new Date(iso.length === 10 ? `${iso}T00:00:00` : iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

/** One decision still to make (core openDecisions): owner, due date, the options. */
function OpenDecisionRow({ d, links }: { d: OpenDecision; links: DecisionLinks }) {
  return (
    <li data-testid="open-decision-row" style={{ padding: '10px 0', borderTop: `1px solid ${HAIRLINE}`, fontSize: 13, lineHeight: 1.5, color: INK }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
        <span style={{ fontSize: 11, fontWeight: 700, color: OPEN_COLOR, textTransform: 'uppercase', letterSpacing: 0.3 }}>Open</span>
        {links.onOpenNode ? (
          <button type="button" onClick={() => links.onOpenNode!(d.nodeId)} style={{ ...linkButton, fontSize: 13, color: INK, textAlign: 'left' }}>
            {d.title}
          </button>
        ) : (
          <strong>{d.title}</strong>
        )}
      </div>
      <div style={{ color: MUTED, fontSize: 12.5 }}>
        {d.owner ? `Owner: ${d.owner}` : 'No owner yet'}
        {' · '}
        {d.due ? `due ${formatDue(d.due)}` : 'no due date'}
      </div>
      {d.options.length > 0 && (
        <div style={{ marginTop: 2 }}>
          <span style={{ color: MUTED }}>Options: </span>
          {d.options.join(' · ')}
        </div>
      )}
    </li>
  );
}

const matchesOpen = (d: OpenDecision, query: string): boolean => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hay = [d.title, d.owner ?? '', ...d.options].join(' ').toLowerCase();
  return words.every((w) => hay.includes(w));
};

/**
 * The Decisions page: the open ones first (PM round, 03.12.2026 — the
 * brand, legal-entity and pricing decisions were nowhere to find), then
 * what was decided, newest first. Both searchable.
 */
export function DecisionsPane({
  items,
  open = [],
  onBack,
  links,
}: {
  items: DecisionEntry[] | null;
  /** Decisions still to make (core openDecisions), from the map's tickets. */
  open?: OpenDecision[];
  onBack: () => void;
  links: DecisionLinks;
}) {
  const [query, setQuery] = useState('');
  const hits = items ? searchDecisions(items, query) : null;
  const openHits = query.trim() ? open.filter((d) => matchesOpen(d, query)) : open;
  return (
    <section aria-label="Decisions" style={{ maxWidth: 860 }}>
      <button type="button" onClick={onBack} style={{ ...linkButton, marginBottom: 12 }}>
        ← Back to the page
      </button>
      <h1 style={{ fontSize: 22, margin: '0 0 4px', color: INK }}>Decisions</h1>
      <p style={{ margin: '0 0 10px', fontSize: 13, color: MUTED }}>
        What is still to decide on this project, and what was decided — by whom, when and why — from proposals, answered questions and doc changes taken back. Newest first.
      </p>
      <input
        type="search"
        value={query}
        onChange={(ev) => setQuery(ev.target.value)}
        placeholder="Search the decisions…"
        aria-label="Search the decisions"
        style={{ width: '100%', maxWidth: 420, padding: '6px 10px', fontSize: 13, border: `1px solid ${HAIRLINE}`, borderRadius: 6, marginBottom: 6 }}
      />
      <section aria-label="Open decisions" style={{ marginBottom: 14 }}>
        <h2 style={{ fontSize: 14, margin: '8px 0 2px', color: INK }}>
          Open decisions{open.length > 0 ? ` (${open.length})` : ''}
        </h2>
        {openHits.length === 0 ? (
          <div style={{ color: MUTED, fontSize: 13, padding: '4px 0 8px' }}>
            {open.length > 0 ? 'Nothing open matches.' : 'Nothing open — no ticket titled “Decide …” or tagged decision.'}
          </div>
        ) : (
          <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {openHits.map((d) => (
              <OpenDecisionRow key={d.nodeId} d={d} links={links} />
            ))}
          </ul>
        )}
      </section>
      <h2 style={{ fontSize: 14, margin: '8px 0 2px', color: INK }}>Decided</h2>
      {!hits ? (
        <div style={{ color: MUTED, fontSize: 13 }}>Loading…</div>
      ) : hits.length === 0 ? (
        <div style={{ color: MUTED, fontSize: 13, padding: '10px 0' }}>{query.trim() ? 'Nothing matches.' : 'No decisions yet.'}</div>
      ) : (
        <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {hits.map((e) => (
            <DecisionRow key={e.id} entry={e} links={links} />
          ))}
        </ul>
      )}
    </section>
  );
}

/** "Decisions about this page" under a wiki page; nothing when there are none. */
export function PageDecisions({ items, links }: { items: DecisionEntry[]; links: DecisionLinks }) {
  if (items.length === 0) return null;
  return (
    <section aria-label="Decisions about this page" style={{ marginTop: 28, paddingTop: 10, borderTop: `1px solid ${HAIRLINE}` }}>
      <h2 style={{ fontSize: 14, margin: '0 0 4px', color: INK }}>Decisions about this page</h2>
      <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {items.map((e) => (
          <DecisionRow key={e.id} entry={e} links={links} onPage />
        ))}
      </ul>
    </section>
  );
}

const linkButton: React.CSSProperties = {
  border: 'none',
  background: 'none',
  padding: 0,
  color: ACCENT,
  cursor: 'pointer',
  fontSize: 12,
  fontWeight: 600,
  fontFamily: 'inherit',
};
