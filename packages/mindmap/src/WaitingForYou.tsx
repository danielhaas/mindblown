/**
 * My page 5/7 — "Waiting for you": the decisions this map waits on from the
 * viewer, answerable right here.
 *
 *   - open asks routed to the viewer (Onboarding 3/6's route), or, with no
 *     route, filed under the viewer's answerer name — the Questions card's
 *     AskCard, the same answer_ask path;
 *   - proposals on this map waiting for a decision the viewer may make
 *     (`canDecide`) — the Approvals page's ProposalRow, the same decide path.
 *
 * Oldest first, three at a time, "N more" shows the rest. A decided item
 * leaves the list and says so in one line. Nothing waiting → says so.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { isWaitingProposal } from '@mindblown/core';
import type { AskRow, OpenProposal } from '@mindblown/core';
import { useMindmapStore } from './store.js';
import * as api from './api.js';
import { AskCard, answererName, rowKey, type AnswerResult } from './AsksView.js';
import { ProposalRow } from './ApprovalsView.js';
import { Card, Muted } from './DigestView.js';

/** How many items show before "N more". */
export const WAITING_SHOWN = 3;

export type WaitingItem = { kind: 'ask'; key: string; since: string; row: AskRow } | { kind: 'proposal'; key: string; since: string; proposal: OpenProposal };

/** An open ask is the viewer's: routed to them, or unrouted and filed under their answerer name. */
export function isAskForViewer(row: AskRow, viewer: { id: string; name?: string | null }): boolean {
  if (row.status !== 'open') return false;
  if (row.route) return row.route.userId === viewer.id;
  return row.ask.answerer.trim().toLowerCase() === answererName(viewer).toLowerCase();
}

/** The viewer's asks and decidable proposals on `mapId`, oldest first. */
export function waitingItems(asks: AskRow[], proposals: OpenProposal[], mapId: string, viewer: { id: string; name?: string | null }): WaitingItem[] {
  const items: WaitingItem[] = [
    ...asks.filter((r) => isAskForViewer(r, viewer)).map((row) => ({ kind: 'ask' as const, key: `ask|${rowKey(row)}`, since: row.firstSeenAt, row })),
    ...proposals
      .filter((p) => p.mapId === mapId && p.canDecide && isWaitingProposal(p))
      .map((proposal) => ({ kind: 'proposal' as const, key: `proposal|${proposal.nodeId}`, since: proposal.createdAt, proposal })),
  ];
  const t = (s: string) => Date.parse(s) || 0;
  return items.sort((a, b) => t(a.since) - t(b.since));
}

export interface Waiting {
  /** Still waiting (decided ones left out); null while loading. */
  items: WaitingItem[] | null;
  /** Decided here: key → the one line that says so. */
  done: Record<string, string>;
  finish: (key: string, line: string) => void;
  refresh: () => void;
}

/** The viewer's waiting items on `mapId` — My page counts them for its headline and lists them below. */
export function useWaiting(mapId: string): Waiting {
  const user = useMindmapStore((s) => s.user);
  const asksRev = useMindmapStore((s) => s.asksRev);
  const [asks, setAsks] = useState<AskRow[] | null>(null);
  const [proposals, setProposals] = useState<OpenProposal[] | null>(null);
  const [poll, setPoll] = useState(0);
  const [done, setDone] = useState<Record<string, string>>({});

  useEffect(() => {
    let live = true;
    // Either source failing leaves the other standing — an older server, no fleet, no access.
    api.fetchAsks({ mapId }, { status: 'open' }).then(
      (r) => live && setAsks(r.items),
      () => live && setAsks([]),
    );
    api.fetchOpenProposals().then(
      (r) => live && setProposals(r.items),
      () => live && setProposals([]),
    );
    return () => {
      live = false;
    };
  }, [mapId, asksRev, poll]);

  const items = !user ? [] : asks === null || proposals === null ? null : waitingItems(asks, proposals, mapId, user).filter((i) => !(i.key in done));
  return {
    items,
    done,
    finish: useCallback((key: string, line: string) => setDone((d) => ({ ...d, [key]: line })), []),
    refresh: useCallback(() => setPoll((n) => n + 1), []),
  };
}

/** The list itself, answerable in place: three at a time, "N more" shows the rest. */
export function WaitingList({ mapId, waiting }: { mapId: string; waiting: Waiting }) {
  const user = useMindmapStore((s) => s.user);
  const [expanded, setExpanded] = useState(false);
  // An answer that did not go through stays on its card, with why.
  const [failed, setFailed] = useState<Record<string, AnswerResult>>({});

  if (!user) return null;
  const { items, done, finish, refresh } = waiting;
  const list = items ?? [];
  const shown = expanded ? list : list.slice(0, WAITING_SHOWN);
  const more = list.length - shown.length;
  const by = answererName(user);

  return (
    <div data-testid="waiting-for-you">
      {items === null ? (
        <Muted>Loading…</Muted>
      ) : list.length === 0 ? (
        <Muted>Nothing waiting for you.</Muted>
      ) : (
        shown.map((i) =>
          i.kind === 'ask' ? (
            <div key={i.key} data-testid="waiting-ask">
              <AskCard
                row={i.row}
                mapId={mapId}
                scope={null}
                by={by}
                readOnly={false}
                result={failed[i.key] ?? null}
                onResult={(_id, res) =>
                  res.ok ? finish(i.key, res.resolved ? res.lines.join(' ') : `✓ Answered: ${i.row.ask.title || i.row.ask.question.split('\n')[0]}`) : setFailed((f) => ({ ...f, [i.key]: res }))
                }
              />
            </div>
          ) : (
            <div key={i.key} data-testid="waiting-proposal">
              <ProposalRow proposal={i.proposal} mobile={false} onDone={(d) => finish(i.key, d.line)} onStale={refresh} />
            </div>
          ),
        )
      )}
      {more > 0 && (
        <button type="button" data-testid="waiting-more" onClick={() => setExpanded(true)} style={moreBtn}>
          {more} more
        </button>
      )}
      {Object.entries(done).map(([key, line]) => (
        <div key={key} data-testid="waiting-done" style={{ fontSize: 13, color: '#166534', padding: '4px 0' }}>
          {line}
        </div>
      ))}
    </div>
  );
}

/** Standalone card (fetches on its own). */
export function WaitingForYou({ mapId }: { mapId: string }) {
  const user = useMindmapStore((s) => s.user);
  const waiting = useWaiting(mapId);
  if (!user) return null;
  return (
    <Card title="Waiting for you">
      <WaitingList mapId={mapId} waiting={waiting} />
    </Card>
  );
}

const moreBtn: React.CSSProperties = {
  background: 'none',
  border: '1px solid #cbd5e1',
  borderRadius: 6,
  padding: '4px 10px',
  marginTop: 4,
  color: '#334155',
  cursor: 'pointer',
  fontSize: 13,
  fontFamily: 'inherit',
};
