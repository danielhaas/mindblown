/**
 * Obsolete questions found automatically — the pure half.
 *
 * 1. A newer question replaces the older one (deterministic). When a new
 *    open ask appears for a ticket (same node; the same forge ticket only
 *    when one side names no node) from the same source, an older open ask
 *    of that ticket from that source is closed as replaced: an Obsolete
 *    answer by MindBlown whose decision is «Replaced by a newer question —
 *    date». Sources: the fleet worker, the same collector sources (an
 *    item's `sources`, sorted), a derived row of the same kind. A blocker
 *    question and a step on the same ticket are different questions — both
 *    stay; so do a node's blocker item and a worker's rollup item.
 *
 * 2. An AI check of a question open more than a day (suggestion only): is
 *    it still relevant? A `probably_obsolete` verdict is a badge on the
 *    card, the Slack message and list_asks — it never closes the ask.
 *
 * Server side: db/asks.ts replaceAsks + services/derivedAsks.ts (1),
 * services/askObsoleteCheck.ts (2).
 */
import type { Ask, AskAnswerInput, AskRow } from './asks.js';
import { derivedAskNodeId, gateAskMapId, isDerivedAsk } from './humanSteps.js';
import { deployProbeAskMapId } from './deployProbe.js';
import { showcaseQuestionAskMapId } from './showcaseDraft.js';

/** Who a replacement is recorded under: MindBlown, not a person. */
export const REPLACED_BY_NAME = 'MindBlown';

/** What a replaced question's Slack message and card say. */
export const REPLACED_OUTCOME = 'Replaced by a newer question';

/** `Replaced by a newer question — 2026-12-10` — the replaced ask's decision line. */
export function replacedLine(date: string): string {
  return `${REPLACED_OUTCOME} — ${date}`;
}

/** Whether a stored answer is MindBlown closing the ask because a newer question replaced it. */
export function isReplacedAnswer(answer: Pick<AskAnswerInput, 'action' | 'replacedBy'> | null | undefined): boolean {
  return answer?.action === 'obsolete' && typeof answer.replacedBy === 'string' && answer.replacedBy.length > 0;
}

/** The answer a replaced ask is closed with. */
export function replacedAnswer(newerAskId: string, date: string): AskAnswerInput {
  return { action: 'obsolete', by: REPLACED_BY_NAME, decision: replacedLine(date), replacedBy: newerAskId };
}

/**
 * Where a question sits: its source and the ticket it is about. Null = it
 * names no ticket, so nothing can replace it.
 *   derived  — kind = the id without its node / map (`blocker-`, `lint-stale-`, `gate-<map>-`)
 *   pushed   — source = the fleet worker, or the collector item's sources (sorted); ticket = node and/or forge number
 */
type Slot =
  | { derived: true; kind: string; target: string }
  | { derived: false; source: string; node: string | null; ticket: number | null };

/**
 * A pushed ask's source. The fleet worker is one source whatever else it
 * lists; a collector item is its own `sources` — the collector gives one
 * node a blocker item (`github`, `pending-notes`) and a worker's
 * PROMPT-BLOCKED item (`rollup:<host>`), different questions that must
 * not replace each other.
 */
function pushedSource(a: Ask): string {
  const sources = a.sources ?? [];
  if (sources.includes('fleet-worker')) return 'worker';
  return `collector:${[...new Set(sources)].sort().join(',')}`;
}

function slotOf(a: Ask): Slot | null {
  if (isDerivedAsk(a)) {
    const nodeId = derivedAskNodeId(a.id);
    if (nodeId) return { derived: true, kind: a.id.slice(0, a.id.length - nodeId.length), target: nodeId };
    const gateMap = gateAskMapId(a.id);
    if (gateMap) return { derived: true, kind: 'gate-', target: gateMap };
    const mapId = deployProbeAskMapId(a.id) ?? showcaseQuestionAskMapId(a.id);
    // One per map by construction, and its id holds nothing else to tell two apart.
    return mapId ? { derived: true, kind: a.id, target: mapId } : null;
  }
  const node = a.unblocks?.node_id ?? null;
  const ticket = a.ticket ?? null;
  if (!node && ticket == null) return null;
  return { derived: false, source: pushedSource(a), node, ticket };
}

/**
 * The same question slot: same map, same source (and kind), same ticket.
 * Two asks that both name a node are about the same ticket only on the
 * same node — two nodes may share a forge issue (a split-off, an epic).
 */
export function sameQuestionSlot(x: Pick<AskRow, 'ask' | 'mapId'>, y: Pick<AskRow, 'ask' | 'mapId'>): boolean {
  if ((x.mapId ?? null) !== (y.mapId ?? null) || x.ask.id === y.ask.id) return false;
  const a = slotOf(x.ask);
  const b = slotOf(y.ask);
  if (!a || !b) return false;
  if (a.derived || b.derived) return a.derived && b.derived && a.kind === b.kind && a.target === b.target;
  if (a.source !== b.source) return false;
  if (a.node !== null && b.node !== null) return a.node === b.node;
  return a.ticket !== null && a.ticket === b.ticket;
}

type Replaceable = Pick<AskRow, 'ask' | 'mapId' | 'status' | 'firstSeenAt'>;

/**
 * Which open rows a newer open row of the same slot replaces. `fresh` =
 * the rows that just appeared (a push's opened set); default every row.
 * Only a strictly newer row replaces: two questions that appear together
 * both stay. An older row matched by several takes the newest.
 */
export function replacedAsks<R extends Replaceable>(rows: R[], fresh: (r: R) => boolean = () => true): Array<{ older: R; newer: R }> {
  const open = rows.filter((r) => r.status === 'open');
  const at = (r: R) => Date.parse(r.firstSeenAt);
  const out = new Map<R, R>();
  for (const n of open) {
    if (!fresh(n)) continue;
    for (const o of open) {
      if (o === n || at(o) >= at(n) || !sameQuestionSlot(o, n)) continue;
      const prev = out.get(o);
      if (!prev || at(n) > at(prev)) out.set(o, n);
    }
  }
  return [...out].map(([older, newer]) => ({ older, newer }));
}

// ── The AI check (suggestion only) ─────────────────────────────────

/** A question open this long is read by the AI check. */
export const OBSOLETE_CHECK_AFTER_MS = 24 * 60 * 60 * 1000;

export type AskObsoleteVerdict = 'relevant' | 'probably_obsolete';

/** The badge an ask carries while the AI thinks it probably no longer applies. */
export interface AskObsoleteHint {
  reason: string;
  /** The provider that answered — `anthropic` or the local one; never relabelled. */
  provider: string;
  checkedAt: string;
}

/** "Probably obsolete: <reason>" — the badge's text on every surface. */
export function obsoleteHintText(hint: Pick<AskObsoleteHint, 'reason'>): string {
  const reason = hint.reason.trim();
  return reason ? `Probably obsolete: ${reason}` : 'Probably obsolete';
}

/** The model's reply as a clean verdict; null when it is not one. */
export function sanitizeObsoleteVerdict(value: unknown): { verdict: AskObsoleteVerdict; reason: string } | null {
  const v = value as { verdict?: unknown; reason?: unknown } | null;
  if (!v || typeof v.verdict !== 'string') return null;
  const verdict = v.verdict.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (verdict !== 'relevant' && verdict !== 'probably_obsolete') return null;
  const reason = typeof v.reason === 'string' ? v.reason.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
  return { verdict, reason };
}
