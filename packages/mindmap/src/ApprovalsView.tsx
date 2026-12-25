/**
 * Approvals (#494) — proposed tickets the fleet will not run until a
 * trusted person decides: Approve (stop at the PR, or full auto), Edit &
 * approve, Approve & ask (work starts, the AI's open questions go on the
 * issue), Ask the reporter, Reject with a note for the forge issue.
 *
 * MindBlown's own rows, read from the nodes' approval stamps (#492) —
 * not fleet-collected asks, so nothing here goes through the asks push.
 * Each row says whether the reader may decide (edit access to the map —
 * the trusted list and every editor — never a fleet key); everyone else
 * sees it read-only.
 *
 * They have their own page (`/?approvals`): every map the reader can see,
 * grouped by project — a gate to clear, not a question to answer, so it
 * no longer shares the Fleet tab with Questions. The Fleet tab keeps a
 * one-line pointer, the header a count, and pushes / digest mails land
 * on the page. The ticket's detail view (#610) still renders its own row.
 *
 * Proposals (Contributions 4/5) have their own section: a reader's change
 * or addition, decided by the map's owner or anyone with edit — Accept
 * (into the map's inbox, ready for the fleet), Merge into… an open ticket
 * or proposal (the supporters move along), Decline with a reason the
 * proposer sees. They never ping anyone; the header count includes them.
 *
 * Moderation: Spam (declined without a public reason, hidden from
 * everyone but editors), a row flagged "possible duplicate of X" by the
 * server's duplicate check, "Merge all similar" on X for that cluster,
 * and a batch — tick several of one project, then Merge into… / Decline / Spam.
 *
 * Docs PRs that wait for a person (services/docPrInbox) have a section
 * too: what each changes, why it waits, the PR, and Merge / Close through
 * the map's forge connection — decided by anyone with edit.
 *
 * One count everywhere: what waits for a decision the reader may make —
 * the intro's "N for you to decide" and the header's "N to approve".
 */
import React, { useEffect, useState } from 'react';
import type { ApprovalReview, OpenProposal, PendingApproval, PendingApprovalList, ProposalMergeTarget, WaitingDocPr } from '@mindblown/core';
import { useMindmapStore } from './store.js';
import * as api from './api.js';
import type { FleetTarget } from './api.js';
import { Card, Shell, Muted } from './DigestView.js';
import { scopeTarget, useFleetScope } from './fleetScope.js';
import { projectTag } from './FleetTelemetry.js';
import { ProductFilter, useProductMapIds, useProducts } from './ProductFilter.js';

const POLL_MS = 60_000;

/** The Approvals page. A plain link: it is its own page, outside any map. */
export const APPROVALS_HREF = '/?approvals';

export function isApprovalsPage(search: string): boolean {
  return new URLSearchParams(search).has('approvals');
}

const LEVEL_LABEL: Record<PendingApproval['trustLevel'], string> = {
  trusted: 'trusted',
  known: 'map member',
  external: 'outside',
};

/** A counter that ticks every minute (or `everyMs`) while the tab is shown — and once when it is shown again. */
export function usePollTick(everyMs = POLL_MS): [number, () => void] {
  const [poll, setPoll] = useState(0);
  // Every open browser tab polls; a hidden one waits and catches up when it is shown again.
  useEffect(() => {
    const tick = () => {
      if (!document.hidden) setPoll((t) => t + 1);
    };
    const p = setInterval(tick, everyMs);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(p);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [everyMs]);
  return [poll, () => setPoll((t) => t + 1)];
}

/** `/api/approvals` (null = every map, `productId` = a product's) or one target, refetched every minute and on `asks:updated`. */
function useApprovalList(target: FleetTarget | null, productId: string | null = null): { data: PendingApprovalList | null; error: string | null; refetch: () => void } {
  const asksRev = useMindmapStore((s) => s.asksRev);
  const key = target ? JSON.stringify(target) : `all:${productId ?? ''}`;
  const [data, setData] = useState<PendingApprovalList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [poll, refetch] = usePollTick();
  useEffect(() => {
    let cancelled = false;
    (target ? api.fetchApprovals(target) : api.fetchAllApprovals(productId)).then(
      (r) => {
        if (cancelled) return;
        setData(r);
        setError(null);
      },
      (e: unknown) => !cancelled && setError(e instanceof Error ? e.message : 'unavailable'),
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- key is `target` by value
  }, [key, asksRev, poll]);
  return { data, error, refetch };
}

/** `/api/proposals`: waiting proposals on every map, refetched every minute and on `asks:updated` (a decision sends it). */
function useOpenProposals(): { items: OpenProposal[] | null; error: string | null; refetch: () => void } {
  const asksRev = useMindmapStore((s) => s.asksRev);
  const [items, setItems] = useState<OpenProposal[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [poll, refetch] = usePollTick();
  useEffect(() => {
    let cancelled = false;
    api.fetchOpenProposals().then(
      (r) => {
        if (cancelled) return;
        setItems(r.items);
        setError(null);
      },
      (e: unknown) => !cancelled && setError(e instanceof Error ? e.message : 'unavailable'),
    );
    return () => {
      cancelled = true;
    };
  }, [asksRev, poll]);
  return { items, error, refetch };
}

/** `/api/doc-prs`: docs PRs waiting for a person on every map, refetched every minute and on `asks:updated` (a decision sends it). */
function useWaitingDocPrs(): { items: WaitingDocPr[] | null; error: string | null; refetch: () => void } {
  const asksRev = useMindmapStore((s) => s.asksRev);
  const [items, setItems] = useState<WaitingDocPr[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [poll, refetch] = usePollTick();
  useEffect(() => {
    let cancelled = false;
    api.fetchWaitingDocPrs().then(
      (r) => {
        if (cancelled) return;
        setItems(r.items);
        setError(null);
      },
      (e: unknown) => !cancelled && setError(e instanceof Error ? e.message : 'unavailable'),
    );
    return () => {
      cancelled = true;
    };
  }, [asksRev, poll]);
  return { items, error, refetch };
}

/** The key of a docs PR row: a PR number is unique only within its map. */
const docPrKey = (d: Pick<WaitingDocPr, 'mapId' | 'pr'>) => `${d.mapId}#${d.pr.number}`;

/** What the reader may decide: the header badge and the page's intro count the same. */
export function countToDecide(tickets: PendingApproval[] | null | undefined, proposals: OpenProposal[] | null | undefined, docPrs: WaitingDocPr[] | null | undefined): number {
  return (tickets ?? []).filter((r) => r.canApprove).length + (proposals ?? []).filter((p) => p.canDecide).length + (docPrs ?? []).filter((d) => d.canDecide).length;
}

/** The app link to a node: its map, the node selected. */
export function nodeHref(mapId: string, nodeId: string): string {
  return `/?map=${encodeURIComponent(mapId)}&node=${encodeURIComponent(nodeId)}`;
}

/** A line of what was decided, with an optional link (Accept → the new ticket). */
type DoneLine = { line: string; link?: { label: string; href: string } };

function DoneNote({ done }: { done: DoneLine }) {
  return (
    <div style={{ fontSize: 13, color: '#166534', padding: '6px 0' }} data-testid="decided-line">
      {done.line}
      {done.link && (
        <>
          {' '}
          <a href={done.link.href} style={{ color: '#4f46e5', fontWeight: 600 }}>
            {done.link.label}
          </a>
        </>
      )}
    </div>
  );
}

/** Proposals grouped by project, projects by name, oldest first within. */
export function groupProposals(items: OpenProposal[]): { mapId: string; mapName: string; rows: OpenProposal[] }[] {
  const byMap = new Map<string, { mapId: string; mapName: string; rows: OpenProposal[] }>();
  for (const p of items) {
    const g = byMap.get(p.mapId) ?? { mapId: p.mapId, mapName: p.mapName, rows: [] };
    g.rows.push(p);
    byMap.set(p.mapId, g);
  }
  return [...byMap.values()].sort((a, b) => a.mapName.localeCompare(b.mapName));
}

/** Any rows grouped by project, projects by name, rows in order. */
function groupByMap<T extends { mapId: string; mapName: string }>(items: T[]): { mapId: string; mapName: string; rows: T[] }[] {
  const byMap = new Map<string, { mapId: string; mapName: string; rows: T[] }>();
  for (const r of items) {
    const g = byMap.get(r.mapId) ?? { mapId: r.mapId, mapName: r.mapName, rows: [] };
    g.rows.push(r);
    byMap.set(r.mapId, g);
  }
  return [...byMap.values()].sort((a, b) => a.mapName.localeCompare(b.mapName));
}

/** Rows grouped by project, projects by name. */
export function groupApprovals(items: PendingApproval[]): { mapId: string; mapName: string; rows: PendingApproval[] }[] {
  const byMap = new Map<string, { mapId: string; mapName: string; rows: PendingApproval[] }>();
  for (const r of items) {
    const g = byMap.get(r.mapId) ?? { mapId: r.mapId, mapName: r.mapName, rows: [] };
    g.rows.push(r);
    byMap.set(r.mapId, g);
  }
  return [...byMap.values()].sort((a, b) => a.mapName.localeCompare(b.mapName));
}

/**
 * The Approvals page (`/?approvals`): everything waiting on every map the
 * reader can view, one card per project. Desktop and phone.
 */
export function ApprovalsPage({ mobile = false }: { mobile?: boolean }) {
  // Products 3/7: a product owner sees only that product's maps (default: all).
  const products = useProducts();
  const [productId, setProductId] = useState<string | null>(null);
  const productMaps = useProductMapIds(products, productId);
  const inProduct = (mapId: string) => !productMaps || productMaps.has(mapId);
  const { data: fetched, error, refetch } = useApprovalList(null, productId);
  // The server filters by product; the list from before a switch must not show under the new one.
  const data = fetched && { ...fetched, items: fetched.items.filter((r) => inProduct(r.mapId)) };
  // Decided rows leave at once — the refetch must not bring back a clickable copy —
  // and what was written stays on screen under the project until a reload. A
  // ticket proposed again later (#605) comes back with a newer revision.
  const [done, setDone] = useState<Record<string, { mapId: string; mapName: string; revision: number; line: string }>>({});
  const rows = (data?.items ?? []).filter((r) => done[r.nodeId]?.revision !== r.revision);
  const groups = groupApprovals(rows);
  // A project whose last row was just decided keeps its card, to show what happened.
  for (const d of Object.values(done)) {
    if (inProduct(d.mapId) && !groups.some((g) => g.mapId === d.mapId)) groups.push({ mapId: d.mapId, mapName: d.mapName, rows: [] });
  }
  groups.sort((a, b) => a.mapName.localeCompare(b.mapName));
  const proposals = useOpenProposals();
  // Decided proposals leave at once, like decided tickets; what happened stays under the project.
  const [decidedProposals, setDecidedProposals] = useState<Record<string, { mapId: string; mapName: string } & DoneLine>>({});
  const openProposals = (proposals.items ?? []).filter((p) => !decidedProposals[p.nodeId] && inProduct(p.mapId));
  const proposalGroups = groupProposals(openProposals);
  for (const d of Object.values(decidedProposals)) {
    if (inProduct(d.mapId) && !proposalGroups.some((g) => g.mapId === d.mapId)) proposalGroups.push({ mapId: d.mapId, mapName: d.mapName, rows: [] });
  }
  proposalGroups.sort((a, b) => a.mapName.localeCompare(b.mapName));
  const docPrs = useWaitingDocPrs();
  // Decided docs PRs leave at once too; what happened stays under the project.
  const [decidedDocPrs, setDecidedDocPrs] = useState<Record<string, { mapId: string; mapName: string } & DoneLine>>({});
  const openDocPrs = (docPrs.items ?? []).filter((d) => !decidedDocPrs[docPrKey(d)] && inProduct(d.mapId));
  const docGroups = groupByMap(openDocPrs);
  for (const d of Object.values(decidedDocPrs)) {
    if (inProduct(d.mapId) && !docGroups.some((g) => g.mapId === d.mapId)) docGroups.push({ mapId: d.mapId, mapName: d.mapName, rows: [] });
  }
  docGroups.sort((a, b) => a.mapName.localeCompare(b.mapName));
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const markDecided = (decided: Array<{ p: OpenProposal } & DoneLine>) => {
    setDecidedProposals((d) => ({ ...d, ...Object.fromEntries(decided.map(({ p, ...done }) => [p.nodeId, { mapId: p.mapId, mapName: p.mapName, ...done }])) }));
    setSelected((sel) => Object.fromEntries(Object.entries(sel).filter(([id]) => !decided.some((x) => x.p.nodeId === id))));
    proposals.refetch();
  };
  const waiting = countToDecide(rows, openProposals, openDocPrs);

  const status = error && !data ? (
    <Muted>Approvals unavailable: {error} — retrying every minute.</Muted>
  ) : !data ? (
    <Muted>Loading…</Muted>
  ) : groups.length === 0 && proposalGroups.length === 0 && docGroups.length === 0 ? (
    <Muted>Nothing is waiting for approval.</Muted>
  ) : null;

  const proposalCards = proposalGroups.map((g) => {
    const decided = Object.entries(decidedProposals).filter(([, d]) => d.mapId === g.mapId);
    const body = (
      <div data-testid="proposal-group" data-map-id={g.mapId}>
        <ProposalBatchBar
          rows={g.rows.filter((p) => selected[p.nodeId])}
          mobile={mobile}
          onDone={markDecided}
          onClear={() => setSelected((sel) => Object.fromEntries(Object.entries(sel).filter(([id]) => !g.rows.some((p) => p.nodeId === id))))}
        />
        {g.rows.map((p) => (
          <ProposalRow
            key={p.nodeId}
            proposal={p}
            mobile={mobile}
            selected={!!selected[p.nodeId]}
            onSelect={(on) => setSelected((sel) => ({ ...sel, [p.nodeId]: on }))}
            similar={g.rows.filter((q) => q.possibleDuplicateOf?.nodeId === p.nodeId)}
            onDone={(done) => markDecided([{ p, ...done }])}
            onBatchDone={markDecided}
            onStale={proposals.refetch}
          />
        ))}
        {decided.map(([id, d]) => (
          <DoneNote key={id} done={d} />
        ))}
      </div>
    );
    const title = `Proposals — ${g.mapName} (${g.rows.length})`;
    if (mobile) {
      return (
        <div className="mb-card" key={`p-${g.mapId}`}>
          <div className="mb-card-title">{title}</div>
          {body}
        </div>
      );
    }
    return (
      <div key={`p-${g.mapId}`} style={{ marginBottom: 16 }}>
        <Card title={title} accent="#a5b4fc">
          {body}
        </Card>
      </div>
    );
  });
  const proposalSection =
    proposalCards.length > 0 ? (
      <div data-testid="proposals-section">
        <h2 style={{ margin: '20px 0 4px', fontSize: 16, fontWeight: 700, color: '#1e293b' }}>Proposals</h2>
        <p style={{ margin: '0 0 12px', fontSize: 13, color: '#64748b' }}>
          Changes and additions readers proposed. Accept files one in the map's inbox, ready for the fleet; merge folds it into an open ticket or proposal with its supporters (a proposal also gets its comments); a decline needs a reason the proposer sees. Spam hides junk from everyone but editors, with no public reason. Tick several to decide them at once.
        </p>
        {proposals.error && !proposals.items && <Muted>Proposals unavailable: {proposals.error}</Muted>}
        {proposalCards}
      </div>
    ) : null;

  const docCards = docGroups.map((g) => {
    const decided = Object.entries(decidedDocPrs).filter(([, d]) => d.mapId === g.mapId);
    const body = (
      <div data-testid="doc-pr-group" data-map-id={g.mapId}>
        {g.rows.map((d) => (
          <DocPrRow
            key={docPrKey(d)}
            docPr={d}
            onDone={(done) => {
              setDecidedDocPrs((x) => ({ ...x, [docPrKey(d)]: { mapId: d.mapId, mapName: d.mapName, ...done } }));
              docPrs.refetch();
            }}
            onStale={docPrs.refetch}
          />
        ))}
        {decided.map(([id, d]) => (
          <DoneNote key={id} done={d} />
        ))}
      </div>
    );
    const title = `Docs changes — ${g.mapName} (${g.rows.length})`;
    if (mobile) {
      return (
        <div className="mb-card" key={`d-${g.mapId}`}>
          <div className="mb-card-title">{title}</div>
          {body}
        </div>
      );
    }
    return (
      <div key={`d-${g.mapId}`} style={{ marginBottom: 16 }}>
        <Card title={title} accent="#86efac">
          {body}
        </Card>
      </div>
    );
  });
  const docSection =
    docCards.length > 0 ? (
      <div data-testid="doc-prs-section">
        <h2 style={{ margin: '20px 0 4px', fontSize: 16, fontWeight: 700, color: '#1e293b' }}>Docs changes</h2>
        <p style={{ margin: '0 0 12px', fontSize: 13, color: '#64748b' }}>
          Doc changes the guards would not merge on their own — "Add to the docs", "This is wrong" fixes, docs-fill pages. Read the PR, then merge it or close it; MindBlown does
          either through the map's forge connection.
        </p>
        {docPrs.error && !docPrs.items && <Muted>Docs changes unavailable: {docPrs.error}</Muted>}
        {docCards}
      </div>
    ) : null;

  const cards = groups.map((g) => {
    const decided = Object.entries(done).filter(([, d]) => d.mapId === g.mapId);
    const body = (
      <div data-testid="approval-group" data-map-id={g.mapId}>
        {g.rows.map((r) => (
          <ApprovalRow
            key={r.nodeId}
            row={r}
            project={null}
            readOnly={!r.canApprove}
            mobile={mobile}
            onDone={(line) => {
              setDone((d) => ({ ...d, [r.nodeId]: { mapId: r.mapId, mapName: r.mapName, revision: r.revision, line } }));
              refetch();
            }}
            onStale={refetch}
          />
        ))}
        {decided.map(([id, d]) => (
          <div key={id} style={{ fontSize: 13, color: '#166534', padding: '6px 0' }}>
            {d.line}
          </div>
        ))}
      </div>
    );
    const title = `${g.mapName} (${g.rows.length})`;
    const open = (
      <a href={`/?map=${encodeURIComponent(g.mapId)}&view=fleet`} style={{ fontSize: 12, color: '#4f46e5' }}>
        Open project →
      </a>
    );
    if (mobile) {
      return (
        <div className="mb-card" key={g.mapId}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
            <div className="mb-card-title">{title}</div>
            {open}
          </div>
          {body}
        </div>
      );
    }
    return (
      <div key={g.mapId} style={{ marginBottom: 16 }}>
        <Card title={title} accent="#fcd34d">
          <div style={{ marginBottom: 8 }}>{open}</div>
          {body}
        </Card>
      </div>
    );
  });

  const intro = `Proposed tickets the fleet runs only after a yes, readers' proposals, and docs changes waiting for a person${data ? ` — ${waiting} for you to decide` : ''}. Worker questions stay on each project's Fleet tab.`;

  const filter =
    products.length > 0 ? (
      <div style={{ margin: mobile ? '0 4px 8px' : '0 0 12px' }}>
        <ProductFilter products={products} value={productId} onChange={setProductId} />
      </div>
    ) : null;

  if (mobile) {
    return (
      <div className="mb-mobile">
        <div className="mb-topbar">
          <a className="mb-topbar-btn" href="/" style={{ textDecoration: 'none' }}>
            ← Maps
          </a>
          <div className="mb-topbar-title">Approvals</div>
          <span style={{ width: 60 }} />
        </div>
        <div className="mb-body" data-testid="approvals-page">
          <div style={{ fontSize: 13, color: '#64748b', padding: '0 4px 8px' }}>{intro}</div>
          {filter}
          {status}
          {cards}
          {proposalSection}
          {docSection}
        </div>
      </div>
    );
  }
  return (
    <Shell>
      <div data-testid="approvals-page" id="approvals">
        <div style={{ marginBottom: 12, fontSize: 12 }}>
          <a href="/" style={{ color: '#4f46e5' }}>
            ← All maps
          </a>
        </div>
        <h1 style={{ margin: '0 0 4px', fontSize: 20, fontWeight: 700, color: '#1e293b' }}>Approvals</h1>
        <p style={{ margin: '0 0 16px', fontSize: 13, color: '#64748b' }}>{intro}</p>
        {filter}
        {status}
        {cards}
        {proposalSection}
        {docSection}
      </div>
    </Shell>
  );
}

/**
 * Header count: tickets, proposals and docs PRs the reader may decide, on
 * every map — a link to the page. Nothing while none wait (or the server
 * doesn't answer). It never shrinks: the map header sets it at its start,
 * where an overflowing row of tabs cannot push it off screen.
 */
export function ApprovalsBadge({ mobile = false }: { mobile?: boolean }) {
  const { data } = useApprovalList(null);
  const { items: proposals } = useOpenProposals();
  const { items: docPrs } = useWaitingDocPrs();
  const n = countToDecide(data?.items, proposals, docPrs);
  if (n === 0) return null;
  const label = `${n} to approve`;
  return (
    <a
      href={APPROVALS_HREF}
      data-testid="approvals-badge"
      title="Proposed tickets, proposals and docs changes waiting for your decision — open Approvals"
      style={{
        flexShrink: 0,
        fontSize: 12,
        fontWeight: 600,
        whiteSpace: 'nowrap',
        textDecoration: 'none',
        color: '#92400e',
        background: '#fef3c7',
        border: '1px solid #fcd34d',
        borderRadius: 999,
        padding: mobile ? '2px 8px' : '3px 10px',
      }}
    >
      {label}
    </a>
  );
}

/**
 * The Fleet tab's pointer (desktop and phone): how many tickets of its
 * scope wait for approval, and the way to the page. Nothing while none do.
 */
export function ApprovalsLink({ target: given, mobile = false }: { target?: FleetTarget; mobile?: boolean }) {
  const currentMapId = useMindmapStore((s) => s.currentMapId);
  const scope = useFleetScope();
  const target = given ?? scopeTarget(scope, currentMapId);
  const { data } = useApprovalList(target);
  const n = data?.items.length ?? 0;
  if (!target || n === 0) return null;
  return (
    <div
      className={mobile ? 'mb-card' : undefined}
      data-testid="approvals-link"
      style={mobile ? { fontSize: 14 } : { marginBottom: 16, padding: '10px 14px', fontSize: 13, background: '#fffbeb', border: '1px solid #fcd34d', borderRadius: 12 }}
    >
      {n === 1 ? '1 proposed ticket waits' : `${n} proposed tickets wait`} for approval — the fleet runs them only after a yes.{' '}
      <a href={APPROVALS_HREF} style={{ color: '#4f46e5', fontWeight: 600 }}>
        Open Approvals →
      </a>
    </div>
  );
}

type Mode = 'idle' | 'edit' | 'reject' | 'ask' | 'approve-ask' | 'ai-note';

/** One waiting ticket with its Approve / Edit & approve / Reject — also the Kanban detail view's (#610). */
export function ApprovalRow({
  row: r,
  project,
  readOnly,
  mobile,
  onDone,
  onStale,
}: {
  row: PendingApproval;
  project: string | null;
  readOnly: boolean;
  mobile: boolean;
  onDone: (line: string) => void;
  /** The ticket changed since it was read: refetch, the person reads again. */
  onStale: () => void;
}) {
  const [stopAtPr, setStopAtPr] = useState(r.approval.merge === 'pr-only');
  const [mode, setMode] = useState<Mode>('idle');
  const [text, setText] = useState(r.description);
  // A refetch with newer text: the edit box starts from it next time.
  useEffect(() => {
    if (mode !== 'edit') setText(r.description);
  }, [r.description, mode]);
  const [note, setNote] = useState('');
  const [askText, setAskText] = useState('');
  const [aiNoteText, setAiNoteText] = useState('');
  const [closeIssue, setCloseIssue] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const merge = stopAtPr ? 'pr-only' : 'auto';

  async function run(action: () => Promise<api.ApprovalResponse>, line: (res: api.ApprovalResponse) => string) {
    setBusy(true);
    setError(null);
    try {
      const res = await action();
      onDone(line(res));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'failed');
      if (e instanceof api.ApiError && e.status === 409) {
        setMode('idle');
        onStale();
      }
    } finally {
      setBusy(false);
    }
  }
  const approve = (description?: string) =>
    run(
      () => api.approveTicket(r.mapId, r.nodeId, { merge, description, expectedRevision: r.revision }),
      () => `✓ Approved: ${r.title} — ${merge === 'pr-only' ? 'the fleet stops at the PR' : 'full auto'}`,
    );
  const canAsk =
    !readOnly && !!r.issue && (r.review?.verdict === 'needs-info' || r.review?.verdict === 'open-questions') && r.review.questions.length > 0;
  const askedQuestions = () => askText.split('\n').map((q) => q.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, '').trim()).filter(Boolean);
  const openAsk = (next: 'ask' | 'approve-ask') => {
    setAskText(r.review!.questions.join('\n'));
    setMode(next);
  };
  // A decision: the work starts, the questions go on the issue. The stamp stands even if the post fails.
  const approveAndAsk = () =>
    run(
      () => api.approveTicket(r.mapId, r.nodeId, { merge, expectedRevision: r.revision, askQuestions: askedQuestions() }),
      (res) => {
        const failed = res.writes.filter((w) => !w.done);
        const how = merge === 'pr-only' ? 'the fleet stops at the PR' : 'full auto';
        return failed.length
          ? `⚠ Approved: ${r.title} — ${how}; the questions were NOT posted: ${failed.map((w) => w.error).join('; ')}`
          : `✓ Approved: ${r.title} — ${how}; questions posted on ${r.issue?.ref ?? 'the issue'}`;
      },
    );
  // Not a decision: the row stays, refetched to show "asked".
  async function ask() {
    setBusy(true);
    setError(null);
    try {
      const questions = askedQuestions();
      const res = await api.askReporter(r.mapId, r.nodeId, { questions, expectedRevision: r.revision });
      const failed = res.writes.filter((w) => !w.done);
      if (failed.length > 0) setError(`Not posted: ${failed.map((w) => w.error).join('; ')}`);
      else setMode('idle');
      onStale();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'failed');
      if (e instanceof api.ApiError && e.status === 409) {
        setMode('idle');
        onStale();
      }
    } finally {
      setBusy(false);
    }
  }
  // Not a decision (#844): the note goes to the AI read, which runs again; the row refetches when it lands.
  async function saveAiNote(value: string) {
    setBusy(true);
    setError(null);
    try {
      await api.setApprovalAiNote(r.mapId, r.nodeId, value);
      setMode('idle');
      onStale();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'failed');
    } finally {
      setBusy(false);
    }
  }
  const openAiNote = () => {
    setAiNoteText(r.aiNote?.text ?? '');
    setMode('ai-note');
  };
  const reject = () =>
    run(
      () => api.rejectTicket(r.mapId, r.nodeId, { note: note.trim() || undefined, closeIssue }),
      (res) => {
        const failed = res.writes.filter((w) => !w.done);
        return `✗ Rejected: ${r.title}${failed.length ? ` — ${failed.map((w) => `${w.kind} failed: ${w.error}`).join('; ')}` : ''}`;
      },
    );

  return (
    <div style={{ borderTop: '1px solid #f1f5f9', padding: '10px 0' }} data-testid="approval-row">
      <div style={{ fontSize: 14, color: '#0f172a' }}>
        {project && <span style={projectTag}>{project}</span>}
        <b>{r.title}</b>
        {r.issue && (
          <a href={r.issue.url} target="_blank" rel="noreferrer" style={{ marginLeft: 6, fontSize: 12, color: '#4f46e5' }}>
            {r.issue.ref}
          </a>
        )}
      </div>
      <div style={{ fontSize: 12, color: '#64748b', marginTop: 2 }}>
        from {r.reporterLabel} · {LEVEL_LABEL[r.trustLevel]} · {new Date(r.createdAt).toLocaleDateString()}
      </div>
      {r.review && <ReviewNote review={r.review} />}
      {r.aiNote && mode !== 'ai-note' && (
        <div style={{ fontSize: 12, color: '#334155', background: '#f1f5f9', borderRadius: 4, padding: '4px 8px', marginTop: 6 }} data-testid="approval-ai-note">
          Note for the AI ({r.aiNote.byName}, {new Date(r.aiNote.at).toLocaleDateString()}): {r.aiNote.text}
        </div>
      )}
      {r.hints.length > 0 && (
        <div style={{ fontSize: 12, color: '#92400e', background: '#fffbeb', borderRadius: 4, padding: '4px 8px', marginTop: 6 }} data-testid="approval-hints">
          Read twice: {r.hints.join('; ')}. A hint, not a verdict.
        </div>
      )}
      {r.description && mode !== 'edit' && (
        <details style={{ marginTop: 6 }}>
          <summary style={{ fontSize: 12, color: '#475569', cursor: 'pointer' }}>Original text</summary>
          <div style={{ fontSize: 13, color: '#334155', whiteSpace: 'pre-wrap', marginTop: 4 }}>{r.description}</div>
        </details>
      )}

      {!readOnly && mode === 'edit' && (
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={mobile ? 6 : 8} style={field} aria-label="Description" />
      )}
      {!readOnly && (mode === 'ask' || mode === 'approve-ask') && (
        <textarea
          value={askText}
          onChange={(e) => setAskText(e.target.value)}
          rows={4}
          style={field}
          aria-label="Questions for the reporter, one per line"
          placeholder="One question per line — posted as a comment on the issue"
        />
      )}
      {!readOnly && mode === 'approve-ask' && (
        <div style={{ fontSize: 12, color: '#475569', marginTop: 4 }}>
          The fleet starts now; the worker gets these questions as posted, picks a default for each and names it in the PR.
        </div>
      )}
      {!readOnly && mode === 'ai-note' && (
        <div style={{ marginTop: 6 }}>
          <textarea
            value={aiNoteText}
            onChange={(e) => setAiNoteText(e.target.value)}
            rows={3}
            maxLength={2000}
            style={field}
            aria-label="Note for the AI"
            placeholder="Guidance for the AI read, e.g. “The hardware answers are in #1222” or “Ignore the pricing part”. Tickets named as #N are read too."
          />
          <div style={{ fontSize: 12, color: '#475569', marginTop: 4 }}>The AI reads the ticket again with your note. Only the read sees it — nothing is posted on the issue.</div>
        </div>
      )}
      {!readOnly && mode === 'reject' && (
        <div style={{ marginTop: 6 }}>
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={3}
            style={field}
            placeholder={r.issue ? `Why — posted on ${r.issue.ref} (optional)` : 'Why — kept in the change log (optional)'}
            aria-label="Reject note"
          />
          {r.issue && (
            <label style={{ fontSize: 12, color: '#475569', display: 'flex', gap: 6, alignItems: 'center' }}>
              <input type="checkbox" checked={closeIssue} onChange={(e) => setCloseIssue(e.target.checked)} /> Close the issue
            </label>
          )}
        </div>
      )}

      {!readOnly && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 8 }}>
          {mode !== 'reject' && mode !== 'ask' && mode !== 'ai-note' && (
            <label style={{ fontSize: 12, color: '#475569', display: 'flex', gap: 6, alignItems: 'center' }}>
              <input
                type="checkbox"
                checked={stopAtPr}
                disabled={!r.canAutoMerge && r.approval.merge === 'pr-only'}
                title={!r.canAutoMerge && r.approval.merge === 'pr-only' ? "Only the map's trusted list can let the fleet merge on its own" : undefined}
                onChange={(e) => setStopAtPr(e.target.checked)}
              />{' '}
              Stop at PR
            </label>
          )}
          {mode === 'idle' && (
            <>
              <button disabled={busy} onClick={() => approve()} style={btn('primary', busy)} data-testid="approve">
                Approve
              </button>
              <button disabled={busy} onClick={() => setMode('edit')} style={btn('plain', busy)}>
                Edit & approve
              </button>
              {canAsk && !r.review!.askedAt && (
                <button disabled={busy} onClick={() => openAsk('approve-ask')} style={btn('plain', busy)} data-testid="approve-ask">
                  Approve & ask
                </button>
              )}
              {canAsk && (
                <button disabled={busy} onClick={() => openAsk('ask')} style={btn('plain', busy)} data-testid="ask-reporter">
                  {r.review!.askedAt ? 'Ask again' : 'Ask the reporter'}
                </button>
              )}
              <button disabled={busy} onClick={openAiNote} style={btn('plain', busy)} data-testid="ai-note">
                {r.aiNote ? 'Edit note for the AI' : 'Note for the AI'}
              </button>
              <button disabled={busy} onClick={() => setMode('reject')} style={btn('danger', busy)}>
                Reject
              </button>
            </>
          )}
          {mode === 'ai-note' && (
            <>
              <button disabled={busy || aiNoteText.trim() === ''} onClick={() => saveAiNote(aiNoteText)} style={btn('primary', busy)} data-testid="confirm-ai-note">
                Save & read again
              </button>
              {r.aiNote && (
                <button disabled={busy} onClick={() => saveAiNote('')} style={btn('plain', busy)}>
                  Remove note
                </button>
              )}
              <button disabled={busy} onClick={() => setMode('idle')} style={btn('plain', busy)}>
                Cancel
              </button>
            </>
          )}
          {mode === 'approve-ask' && (
            <>
              <button disabled={busy || askedQuestions().length === 0 || !canAsk} onClick={approveAndAsk} style={btn('primary', busy)} data-testid="confirm-approve-ask">
                Approve & post on {r.issue?.ref ?? 'the issue'}
              </button>
              <button disabled={busy} onClick={() => setMode('idle')} style={btn('plain', busy)}>
                Cancel
              </button>
            </>
          )}
          {mode === 'ask' && (
            <>
              <button disabled={busy || askedQuestions().length === 0 || !canAsk} onClick={ask} style={btn('primary', busy)} data-testid="confirm-ask">
                Post on {r.issue?.ref ?? 'the issue'}
              </button>
              <button disabled={busy} onClick={() => setMode('idle')} style={btn('plain', busy)}>
                Cancel
              </button>
            </>
          )}
          {mode === 'edit' && (
            <>
              <button disabled={busy} onClick={() => approve(text)} style={btn('primary', busy)}>
                Save & approve
              </button>
              <button disabled={busy} onClick={() => setMode('idle')} style={btn('plain', busy)}>
                Cancel
              </button>
            </>
          )}
          {mode === 'reject' && (
            <>
              <button disabled={busy} onClick={reject} style={btn('danger', busy)} data-testid="confirm-reject">
                Reject
              </button>
              <button disabled={busy} onClick={() => setMode('idle')} style={btn('plain', busy)}>
                Cancel
              </button>
            </>
          )}
        </div>
      )}
      {readOnly && !r.canApprove && (
        <div style={{ fontSize: 12, color: '#94a3b8', marginTop: 4 }}>Only people with edit access to the map (or on its trusted list) can decide — ask a map admin for edit access.</div>
      )}
      {error && <div style={{ fontSize: 12, color: '#b91c1c', marginTop: 4 }}>{error}</div>}
    </div>
  );
}

const KIND_LABEL: Record<OpenProposal['kind'], string> = { change: 'Change', addition: 'Addition' };

/** How many merge targets the picker lists at once; typing narrows it. */
const MERGE_PICKER_MAX = 30;

/**
 * One waiting proposal (Contributions 4/5): kind, title, proposer, +1s —
 * and for a decider Accept, Merge into…, Decline (reason required).
 */
export function ProposalRow({
  proposal: p,
  mobile,
  onDone,
  onStale,
  selected = false,
  onSelect,
  similar = [],
  onBatchDone,
}: {
  proposal: OpenProposal;
  mobile: boolean;
  onDone: (done: DoneLine) => void;
  /** Decided elsewhere in the meantime: refetch. */
  onStale: () => void;
  /** Ticked for the batch. */
  selected?: boolean;
  onSelect?: (on: boolean) => void;
  /** The waiting proposals the duplicate check flagged as copies of this one. */
  similar?: OpenProposal[];
  onBatchDone?: (decided: Array<{ p: OpenProposal; line: string }>) => void;
}) {
  const [mode, setMode] = useState<'idle' | 'merge' | 'decline'>('idle');
  const [reason, setReason] = useState('');
  const [targets, setTargets] = useState<ProposalMergeTarget[] | null>(null);
  const [filter, setFilter] = useState('');
  const [target, setTarget] = useState<ProposalMergeTarget | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function decide(input: Parameters<typeof api.decideProposal>[2], line: DoneLine) {
    setBusy(true);
    setError(null);
    try {
      await api.decideProposal(p.mapId, p.nodeId, input);
      onDone(line);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'failed');
      if (e instanceof api.ApiError && e.status === 409) {
        setMode('idle');
        onStale();
      }
    } finally {
      setBusy(false);
    }
  }
  function openMerge() {
    setMode('merge');
    setTarget(targets?.find((t) => t.match) ?? null);
    setFilter('');
    if (targets) return;
    api.fetchProposalMergeTargets(p.mapId, p.nodeId).then(
      (r) => {
        setTargets(r.items);
        // Pre-filled with the duplicate check's best match: one click to confirm, or pick another.
        const best = r.items.find((t) => t.match);
        if (best) setTarget((t) => t ?? best);
      },
      (e: unknown) => setError(e instanceof Error ? e.message : 'could not load the tickets'),
    );
  }
  async function mergeSimilar() {
    setBusy(true);
    setError(null);
    try {
      const r = await api.decideProposals(p.mapId, { nodeIds: similar.map((x) => x.nodeId), decision: 'merge', mergedInto: p.nodeId });
      onBatchDone?.(r.decided.map((d) => ({ p: similar.find((x) => x.nodeId === d.nodeId)!, line: `↪ Merged: ${d.title} into ${p.title}` })));
      if (r.failed.length > 0) setError(r.failed.map((f) => f.message).join(' · '));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'failed');
    } finally {
      setBusy(false);
    }
  }
  const q = filter.trim().toLowerCase();
  const shown = (targets ?? []).filter((t) => !q || t.title.toLowerCase().includes(q));
  const matches = shown.filter((t) => t.match);
  const rest = shown.filter((t) => !t.match);
  const option = (t: ProposalMergeTarget) => (
    <label key={t.nodeId} style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13, padding: '3px 0', cursor: 'pointer' }} data-testid="merge-target">
      <input type="radio" name={`merge-${p.nodeId}`} checked={target?.nodeId === t.nodeId} onChange={() => setTarget(t)} />
      {t.isProposal && <span style={projectTag}>proposal</span>}
      {t.title}
      {t.match && <span style={{ fontSize: 11, color: '#64748b' }}>— {t.match}</span>}
    </label>
  );
  const supporters = p.supporters.length;

  return (
    <div style={{ borderTop: '1px solid #f1f5f9', padding: '10px 0' }} data-testid="proposal-row">
      <div style={{ fontSize: 14, color: '#0f172a' }}>
        {p.canDecide && onSelect && (
          <input
            type="checkbox"
            checked={selected}
            onChange={(e) => onSelect(e.target.checked)}
            aria-label={`Select ${p.title}`}
            style={{ marginRight: 6 }}
            data-testid="proposal-select"
          />
        )}
        <span style={{ ...projectTag, background: p.kind === 'change' ? '#eff6ff' : '#f0fdf4', color: p.kind === 'change' ? '#1e40af' : '#166534' }}>{KIND_LABEL[p.kind]}</span>
        <b>{p.title}</b>
      </div>
      <div style={{ fontSize: 12, color: '#64748b', marginTop: 2 }} data-testid="proposal-meta">
        from {p.proposerName ?? 'unknown'} · +{supporters} {supporters === 1 ? 'supporter' : 'supporters'}
        {p.commentCount > 0 && ` · ${p.commentCount} ${p.commentCount === 1 ? 'comment' : 'comments'}`} · {new Date(p.createdAt).toLocaleDateString()}
      </div>
      {p.possibleDuplicateOf && (
        <div style={{ fontSize: 12, color: '#92400e', marginTop: 2 }} data-testid="proposal-duplicate">
          Possible duplicate of «{p.possibleDuplicateOf.title}»
        </div>
      )}
      {p.description && (
        <details style={{ marginTop: 6 }}>
          <summary style={{ fontSize: 12, color: '#475569', cursor: 'pointer' }}>{p.anchor ? `About a paragraph of ${p.anchor.docPath}` : 'The proposal'}</summary>
          <div style={{ fontSize: 13, color: '#334155', whiteSpace: 'pre-wrap', marginTop: 4 }}>{p.description}</div>
        </details>
      )}

      {p.canDecide && mode === 'decline' && (
        <textarea
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          rows={3}
          style={field}
          placeholder="Why not — the proposer sees this (required)"
          aria-label="Decline reason"
        />
      )}
      {p.canDecide && mode === 'merge' && (
        <div style={{ marginTop: 6 }} data-testid="merge-picker">
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Find an open ticket or proposal"
            aria-label="Find a ticket to merge into"
            style={field}
          />
          {!targets && !error && <div style={{ fontSize: 12, color: '#94a3b8', marginTop: 4 }}>Loading…</div>}
          {targets && shown.length === 0 && <div style={{ fontSize: 12, color: '#94a3b8', marginTop: 4 }}>No open ticket matches.</div>}
          <div style={{ maxHeight: mobile ? 200 : 240, overflowY: 'auto', marginTop: 4 }}>
            {matches.length > 0 && (
              <div data-testid="merge-matches" style={{ marginBottom: 6 }}>
                <div style={{ fontSize: 12, fontWeight: 600, color: '#475569' }}>Looks like the same</div>
                {matches.map(option)}
                {rest.length > 0 && <div style={{ fontSize: 12, fontWeight: 600, color: '#475569', marginTop: 6 }}>Everything else open</div>}
              </div>
            )}
            {rest.slice(0, MERGE_PICKER_MAX).map(option)}
            {rest.length > MERGE_PICKER_MAX && (
              <div style={{ fontSize: 12, color: '#94a3b8' }}>…{rest.length - MERGE_PICKER_MAX} more — type to narrow.</div>
            )}
          </div>
        </div>
      )}

      {p.canDecide && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 8 }}>
          {mode === 'idle' && (
            <>
              <button
                disabled={busy}
                onClick={() =>
                  decide(
                    { decision: 'accept' },
                    { line: `✓ Created: ${p.title} — in the map's inbox, ready for the fleet.`, link: { label: 'Open →', href: nodeHref(p.mapId, p.nodeId) } },
                  )
                }
                style={btn('primary', busy)}
                data-testid="proposal-accept"
              >
                Accept
              </button>
              <button disabled={busy} onClick={openMerge} style={btn('plain', busy)} data-testid="proposal-merge">
                Merge into…
              </button>
              <button disabled={busy} onClick={() => setMode('decline')} style={btn('danger', busy)} data-testid="proposal-decline">
                Decline
              </button>
              <button
                disabled={busy}
                onClick={() => decide({ decision: 'spam' }, { line: `⊘ Spam: ${p.title} — hidden, no public reason` })}
                style={btn('plain', busy)}
                title="Junk or abuse: declined without a reason, hidden from everyone but editors"
                data-testid="proposal-spam"
              >
                Spam
              </button>
              {similar.length > 0 && (
                <button disabled={busy} onClick={() => void mergeSimilar()} style={btn('plain', busy)} data-testid="proposal-merge-similar">
                  Merge all similar ({similar.length}) into this
                </button>
              )}
            </>
          )}
          {mode === 'merge' && (
            <>
              <button
                disabled={busy || !target}
                onClick={() =>
                  target &&
                  decide(
                    { decision: 'merge', mergedInto: target.nodeId },
                    { line: `↪ Merged: ${p.title} into ${target.title} — its supporters moved along.`, link: { label: 'Open →', href: nodeHref(p.mapId, target.nodeId) } },
                  )
                }
                style={btn('primary', busy || !target)}
                data-testid="confirm-merge"
              >
                {target ? `Merge into ${target.title}` : 'Pick a ticket'}
              </button>
              <button disabled={busy} onClick={() => setMode('idle')} style={btn('plain', busy)}>
                Cancel
              </button>
            </>
          )}
          {mode === 'decline' && (
            <>
              <button
                disabled={busy || !reason.trim()}
                onClick={() => decide({ decision: 'decline', reason: reason.trim() }, { line: `✗ Declined: ${p.title} — the proposer sees why` })}
                style={btn('danger', busy || !reason.trim())}
                data-testid="confirm-decline"
              >
                Decline
              </button>
              <button disabled={busy} onClick={() => setMode('idle')} style={btn('plain', busy)}>
                Cancel
              </button>
            </>
          )}
        </div>
      )}
      {!p.canDecide && <div style={{ fontSize: 12, color: '#94a3b8', marginTop: 4 }}>Only the map's owner and editors can decide.</div>}
      {error && <div style={{ fontSize: 12, color: '#b91c1c', marginTop: 4 }}>{error}</div>}
    </div>
  );
}

const SOURCE_LABEL: Record<WaitingDocPr['changes'][number]['source'], string> = {
  ask: 'Add to the docs',
  wrong: 'This is wrong',
  fill: 'Docs fill',
  proposal: 'Shipped proposal',
  edit: 'Wiki edit',
};

/** One docs PR waiting for a person: what it changes, why it waits, the PR — and for a decider Merge / Close. */
export function DocPrRow({ docPr: d, onDone, onStale }: { docPr: WaitingDocPr; onDone: (done: DoneLine) => void; onStale: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function decide(decision: 'merge' | 'close') {
    if (decision === 'close' && !window.confirm(`Close PR #${d.pr.number} without merging?`)) return;
    setBusy(true);
    setError(null);
    try {
      await api.decideDocPr(d.mapId, d.pr.number, decision);
      onDone({
        line: decision === 'merge' ? `✓ Merged: docs PR #${d.pr.number}` : `✗ Closed: docs PR #${d.pr.number} — not merged`,
        link: { label: 'PR →', href: d.pr.url },
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'failed');
      if (e instanceof api.ApiError && e.status === 409) onStale();
    } finally {
      setBusy(false);
    }
  }
  const sources = [...new Set(d.changes.map((c) => SOURCE_LABEL[c.source]))];
  return (
    <div style={{ borderTop: '1px solid #f1f5f9', padding: '10px 0' }} data-testid="doc-pr-row">
      <div style={{ fontSize: 14, color: '#0f172a' }}>
        {sources.map((s) => (
          <span key={s} style={{ ...projectTag, background: '#f0fdf4', color: '#166534' }}>
            {s}
          </span>
        ))}
        <a href={d.pr.url} target="_blank" rel="noreferrer" style={{ fontWeight: 700, color: '#4f46e5' }}>
          PR #{d.pr.number}
        </a>
        <span style={{ fontSize: 12, color: '#64748b' }}> · {new Date(d.createdAt).toLocaleDateString()}</span>
      </div>
      <ul style={{ margin: '4px 0 0', paddingLeft: 18, fontSize: 13, color: '#334155' }}>
        {d.changes.map((c) => (
          <li key={c.id}>{c.label}</li>
        ))}
      </ul>
      {d.reasons.length > 0 && (
        <div style={{ fontSize: 12, color: '#92400e', background: '#fffbeb', borderRadius: 4, padding: '4px 8px', marginTop: 6 }} data-testid="doc-pr-reasons">
          Waits because: {d.reasons.join('; ')}
        </div>
      )}
      {d.canDecide ? (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 8 }}>
          <button disabled={busy} onClick={() => decide('merge')} style={btn('primary', busy)} data-testid="doc-pr-merge">
            Merge
          </button>
          <button disabled={busy} onClick={() => decide('close')} style={btn('danger', busy)} data-testid="doc-pr-close">
            Close
          </button>
        </div>
      ) : (
        <div style={{ fontSize: 12, color: '#94a3b8', marginTop: 4 }}>Only the map's owner and editors can merge or close it.</div>
      )}
      {error && <div style={{ fontSize: 12, color: '#b91c1c', marginTop: 4 }}>{error}</div>}
    </div>
  );
}

/**
 * The batch for one project's ticked proposals: Merge into… one target,
 * Decline with one reason, or Spam. Accept stays one by one.
 */
function ProposalBatchBar({
  rows,
  mobile,
  onDone,
  onClear,
}: {
  rows: OpenProposal[];
  mobile: boolean;
  onDone: (decided: Array<{ p: OpenProposal; line: string }>) => void;
  onClear: () => void;
}) {
  const [mode, setMode] = useState<'idle' | 'merge' | 'decline'>('idle');
  const [reason, setReason] = useState('');
  const [targets, setTargets] = useState<ProposalMergeTarget[] | null>(null);
  const [filter, setFilter] = useState('');
  const [target, setTarget] = useState<ProposalMergeTarget | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (rows.length === 0) return null;
  const mapId = rows[0].mapId;
  const ids = new Set(rows.map((r) => r.nodeId));

  async function run(input: { decision: 'merge' | 'decline' | 'spam'; reason?: string; mergedInto?: string }, line: (p: OpenProposal) => string) {
    setBusy(true);
    setError(null);
    try {
      const r = await api.decideProposals(mapId, { nodeIds: [...ids], ...input });
      onDone(r.decided.map((d) => ({ p: rows.find((x) => x.nodeId === d.nodeId)!, line: line(rows.find((x) => x.nodeId === d.nodeId)!) })));
      setMode('idle');
      setReason('');
      if (r.failed.length > 0) setError(r.failed.map((f) => f.message).join(' · '));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'failed');
    } finally {
      setBusy(false);
    }
  }
  function openMerge() {
    setMode('merge');
    setTarget(null);
    setFilter('');
    api.fetchProposalMergeTargets(mapId, rows[0].nodeId).then(
      (r) => setTargets(r.items),
      (e: unknown) => setError(e instanceof Error ? e.message : 'could not load the tickets'),
    );
  }
  const q = filter.trim().toLowerCase();
  const shown = (targets ?? []).filter((t) => !ids.has(t.nodeId) && (!q || t.title.toLowerCase().includes(q)));

  return (
    <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 6, padding: 8, margin: '4px 0 8px' }} data-testid="proposal-batch">
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <b style={{ fontSize: 13 }}>{rows.length} selected</b>
        {mode === 'idle' && (
          <>
            <button disabled={busy} onClick={openMerge} style={btn('plain', busy)} data-testid="batch-merge">
              Merge into…
            </button>
            <button disabled={busy} onClick={() => setMode('decline')} style={btn('danger', busy)} data-testid="batch-decline">
              Decline
            </button>
            <button disabled={busy} onClick={() => void run({ decision: 'spam' }, (p) => `⊘ Spam: ${p.title} — hidden, no public reason`)} style={btn('plain', busy)} data-testid="batch-spam">
              Spam
            </button>
            <button disabled={busy} onClick={onClear} style={btn('plain', busy)}>
              Clear
            </button>
          </>
        )}
      </div>
      {mode === 'decline' && (
        <>
          <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} style={field} placeholder="Why not — each proposer sees this (required)" aria-label="Batch decline reason" />
          <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
            <button
              disabled={busy || !reason.trim()}
              onClick={() => void run({ decision: 'decline', reason: reason.trim() }, (p) => `✗ Declined: ${p.title} — the proposer sees why`)}
              style={btn('danger', busy || !reason.trim())}
              data-testid="batch-confirm-decline"
            >
              Decline {rows.length}
            </button>
            <button disabled={busy} onClick={() => setMode('idle')} style={btn('plain', busy)}>
              Cancel
            </button>
          </div>
        </>
      )}
      {mode === 'merge' && (
        <>
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Find an open ticket or proposal" aria-label="Find a ticket to merge the selected into" style={field} />
          {!targets && !error && <div style={{ fontSize: 12, color: '#94a3b8', marginTop: 4 }}>Loading…</div>}
          <div style={{ maxHeight: mobile ? 200 : 240, overflowY: 'auto', marginTop: 4 }}>
            {shown.slice(0, MERGE_PICKER_MAX).map((t) => (
              <label key={t.nodeId} style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13, padding: '3px 0', cursor: 'pointer' }} data-testid="batch-merge-target">
                <input type="radio" name={`batch-merge-${mapId}`} checked={target?.nodeId === t.nodeId} onChange={() => setTarget(t)} />
                {t.isProposal && <span style={projectTag}>proposal</span>}
                {t.title}
              </label>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
            <button
              disabled={busy || !target}
              onClick={() => target && void run({ decision: 'merge', mergedInto: target.nodeId }, (p) => `↪ Merged: ${p.title} into ${target.title}`)}
              style={btn('primary', busy || !target)}
              data-testid="batch-confirm-merge"
            >
              {target ? `Merge ${rows.length} into ${target.title}` : 'Pick a ticket'}
            </button>
            <button disabled={busy} onClick={() => setMode('idle')} style={btn('plain', busy)}>
              Cancel
            </button>
          </div>
        </>
      )}
      {error && <div style={{ fontSize: 12, color: '#b91c1c', marginTop: 4 }}>{error}</div>}
    </div>
  );
}

const VERDICT_STYLE: Record<ApprovalReview['verdict'], { label: string; color: string; background: string }> = {
  ready: { label: 'Looks ready', color: '#166534', background: '#f0fdf4' },
  'open-questions': { label: 'Ready to start — open questions', color: '#1e40af', background: '#eff6ff' },
  'needs-info': { label: 'Needs more information', color: '#92400e', background: '#fffbeb' },
  doubtful: { label: 'Doubtful', color: '#991b1b', background: '#fef2f2' },
};

/** The AI's read of the ticket (verdict, why, what to ask the reporter) — advice beside the text. */
function ReviewNote({ review }: { review: ApprovalReview }) {
  const s = VERDICT_STYLE[review.verdict];
  return (
    <div style={{ fontSize: 12, color: s.color, background: s.background, borderRadius: 4, padding: '4px 8px', marginTop: 6 }} data-testid="approval-review">
      <b>AI: {s.label}</b>
      {review.reason && <> — {review.reason}</>}
      {review.linkedRefs.length > 0 && <span style={{ color: '#64748b' }}> (read together with {review.linkedRefs.join(', ')})</span>}
      {review.questions.length > 0 && (
        <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
          {review.questions.map((q) => (
            <li key={q}>{q}</li>
          ))}
        </ul>
      )}
      {review.askedAt && (
        <div style={{ marginTop: 4 }} data-testid="reporter-asked">
          Asked the reporter on {new Date(review.askedAt).toLocaleDateString()} — waiting for an answer on the issue.
        </div>
      )}
    </div>
  );
}

const field: React.CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  marginTop: 6,
  fontSize: 13,
  padding: 6,
  border: '1px solid #cbd5e1',
  borderRadius: 6,
  fontFamily: 'inherit',
};

const btn = (kind: 'primary' | 'plain' | 'danger', disabled: boolean): React.CSSProperties => ({
  fontSize: 13,
  padding: '6px 12px',
  borderRadius: 6,
  border: `1px solid ${kind === 'primary' ? '#2563eb' : kind === 'danger' ? '#fca5a5' : '#cbd5e1'}`,
  background: kind === 'primary' ? '#2563eb' : kind === 'danger' ? '#fef2f2' : '#fff',
  color: kind === 'primary' ? '#fff' : kind === 'danger' ? '#991b1b' : '#334155',
  cursor: disabled ? 'not-allowed' : 'pointer',
  opacity: disabled ? 0.5 : 1,
});
