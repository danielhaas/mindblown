/**
 * The wiki's Decisions page (Onboarding 4/6): what was decided on a map,
 * by whom, when and why — collected, never written by hand:
 *
 *   proposal — a reader's proposal decided: accepted, merged into a
 *              ticket, or declined with the reason (Contributions 4/5)
 *   ask      — an answered ask: the «Decision (name, date): …» line
 *              answerAsk puts at the top of the node (the older German
 *              «Entscheid (…)» counts too), or the answered ask itself
 *   revert   — a doc change taken back, with the reason given
 *
 * Each entry links to what it came from (the proposal, the ticket, the
 * revert PR) and to the wiki page or paragraph it concerns. Shown newest
 * first; a page lists the ones about it at its bottom; "Suggest a change"
 * shows the matching earlier ones before a reader files a new proposal.
 *
 * No AI: the search is plain words (proposalIntake's ranking).
 */
import type { Proposal } from './proposals.js';
import { holdTagPerson } from './dispatch.js';
import { proseMirrorToPlainText } from './richtext.js';
import { proposalMatchScore, proposalWords } from './proposalIntake.js';

export type DecisionSource = 'proposal' | 'ask' | 'revert';
/** accepted / merged / declined: a proposal; decided: an ask; reverted: a doc change. */
export type DecisionOutcome = 'accepted' | 'merged' | 'declined' | 'decided' | 'reverted';

export interface DecisionEntry {
  /** Stable key: `proposal:<nodeId>`, `ask:<nodeId>:<n>` / `ask:<askId>`, `revert:<changeId>`. */
  id: string;
  source: DecisionSource;
  outcome: DecisionOutcome;
  /** What it was about: the proposal's or ticket's title, the reverted section. */
  title: string;
  /** What was decided, one line: "Declined", "Merged into #42", the answer of an ask. */
  decision: string;
  /** Why: a decline's or revert's reason. Null when none was given. */
  reason: string | null;
  /** Who decided (a name); null when unknown. */
  by: string | null;
  /** When (ISO 8601). */
  at: string;
  /** The proposal or ticket node it belongs to (open it on the map / in the wiki). */
  nodeId: string | null;
  /** The forge issue of the ticket (an ask's), "#42". */
  ticket: { ref: string; url: string } | null;
  /** The ask's id, when it came from (or matched) an answered ask. */
  askId: string | null;
  /** The wiki page it concerns (repo path), and the paragraph when a change proposal pointed at one. */
  docPath: string | null;
  quote: string | null;
  /** Another link: the revert PR. */
  link: { label: string; url: string } | null;
}

/** GET /api/maps/:id/decisions */
export interface DecisionList {
  items: DecisionEntry[];
}

// ── «Decision (name, date): …» lines ─────────────────────────────

/** One decision line found in a text. */
export interface DecisionLine {
  by: string;
  /** The date as written ("2026-09-03", "28.10.2026"). */
  date: string;
  /** ISO 8601, or null when the date could not be read. */
  at: string | null;
  decision: string;
}

const LINE_RE = /^[\s>*_-]*(?:Decision|Entscheid)\s*\(([^,()\n]+),\s*([^()\n]+?)\)\s*:\s*(.+)$/gim;

/** A written date as ISO: 2026-09-03, 28.10.2026, 3.9.26. Null when it is none of these. */
export function parseDecisionDate(raw: string): string | null {
  const s = raw.trim();
  let y: number, m: number, d: number;
  let hit = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (hit) [y, m, d] = [Number(hit[1]), Number(hit[2]), Number(hit[3])];
  else {
    hit = /^(\d{1,2})\.(\d{1,2})\.(\d{2}|\d{4})$/.exec(s);
    if (!hit) return null;
    [d, m, y] = [Number(hit[1]), Number(hit[2]), Number(hit[3])];
    if (y < 100) y += 2000;
  }
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCMonth() !== m - 1) return null;
  return date.toISOString();
}

/**
 * The decision lines of a text (a node's description as plain text):
 * «Decision (Dan, 2026-09-03): skip», bold or not, the older German
 * «Entscheid (Dan, 28.10.2026): …» too. In order of appearance.
 */
export function parseDecisionLines(text: string): DecisionLine[] {
  const out: DecisionLine[] = [];
  for (const m of text.matchAll(LINE_RE)) {
    const decision = m[3].replace(/[*_]+\s*$/, '').trim();
    const by = m[1].replace(/^[*_]+/, '').trim();
    if (!decision || !by) continue;
    out.push({ by, date: m[2].trim(), at: parseDecisionDate(m[2]), decision });
  }
  return out;
}

// ── Entries from each source ─────────────────────────────────────

/**
 * A decided proposal's entry; null while it waits. Merged and declined
 * are rejections of the approval gate; accepted stays accepted however
 * far the work got. `deciderName` is the name of `approval.by`.
 */
export function proposalDecisionEntry(
  p: Pick<Proposal, 'nodeId' | 'title' | 'stage' | 'approval' | 'declineReason' | 'mergedInto' | 'anchor' | 'createdAt'>,
  deciderName: string | null,
): DecisionEntry | null {
  if (p.stage === 'proposed' || !p.approval || p.approval.state === 'proposed') return null;
  const merged = p.mergedInto;
  const declined = p.approval.state === 'rejected' && !merged;
  const outcome: DecisionOutcome = merged ? 'merged' : declined ? 'declined' : 'accepted';
  const into = merged ? (merged.ref ?? (merged.title ? `“${merged.title}”` : 'another ticket')) : '';
  return {
    id: `proposal:${p.nodeId}`,
    source: 'proposal',
    outcome,
    title: p.title,
    decision: outcome === 'merged' ? `Merged into ${into}` : outcome === 'declined' ? 'Declined' : 'Accepted',
    reason: declined ? p.declineReason?.trim() || null : null,
    by: deciderName,
    at: p.approval.at || p.createdAt,
    nodeId: p.nodeId,
    ticket: null,
    askId: null,
    docPath: p.anchor?.docPath ?? null,
    quote: p.anchor?.quote ?? null,
    link: null,
  };
}

/** A node as the ask source reads it. */
export interface DecisionNode {
  id: string;
  title: string;
  /** The description as plain text. */
  text: string;
  updatedAt: string;
  ticket: { ref: string; url: string } | null;
}

/** The entries of a node's «Decision (…)» lines. A line whose date can't be read takes the node's last change. */
export function nodeDecisionEntries(n: DecisionNode): DecisionEntry[] {
  return parseDecisionLines(n.text).map((l, i) => ({
    id: `ask:${n.id}:${i}`,
    source: 'ask' as const,
    outcome: 'decided' as const,
    title: n.title,
    decision: l.decision,
    reason: null,
    by: l.by,
    at: l.at ?? n.updatedAt,
    nodeId: n.id,
    ticket: n.ticket,
    askId: null,
    docPath: null,
    quote: null,
    link: null,
  }));
}

/** An answered ask as the ask source reads it. */
export interface AnsweredAsk {
  askId: string;
  /** The ticket's title, else the question. */
  title: string;
  decision: string;
  by: string | null;
  at: string;
  nodeId: string | null;
  ticket: { ref: string; url: string } | null;
  /** The wiki page the question was about (Onboarding 3/6). */
  docPath: string | null;
}

const same = (a: string, b: string) => a.replace(/\s+/g, ' ').trim().toLowerCase() === b.replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * Fold answered asks into the node lines: an ask whose node already
 * carries its decision line adds its id and page to that entry; any
 * other becomes an entry of its own. Returns the entries of both.
 */
export function mergeAskDecisions(fromNodes: readonly DecisionEntry[], asks: readonly AnsweredAsk[]): DecisionEntry[] {
  const out = fromNodes.map((e) => ({ ...e }));
  for (const a of asks) {
    if (!a.decision.trim()) continue;
    const hit = out.find((e) => e.source === 'ask' && e.askId === null && e.nodeId !== null && e.nodeId === a.nodeId && same(e.decision, a.decision));
    if (hit) {
      hit.askId = a.askId;
      hit.docPath = hit.docPath ?? a.docPath;
      continue;
    }
    out.push({
      id: `ask:${a.askId}`,
      source: 'ask',
      outcome: 'decided',
      title: a.title,
      decision: a.decision.trim(),
      reason: null,
      by: a.by,
      at: a.at,
      nodeId: a.nodeId,
      ticket: a.ticket,
      askId: a.askId,
      docPath: a.docPath,
      quote: null,
      link: null,
    });
  }
  return out;
}

/** A reverted doc change as the revert source reads it. */
export interface RevertedDocChange {
  id: string;
  path: string;
  heading: string;
  /** True: the change was a fixed paragraph (Wiki 4/5) — the revert put the old one back. */
  fixedParagraph: boolean;
  created: boolean;
  reason: string | null;
  by: string | null;
  at: string;
  revertPr: { number: number; url: string };
}

export function revertDecisionEntry(c: RevertedDocChange): DecisionEntry {
  const what = c.fixedParagraph ? `The fix of a paragraph in ${c.path}` : c.created ? c.path : `“${c.heading}” in ${c.path}`;
  return {
    id: `revert:${c.id}`,
    source: 'revert',
    outcome: 'reverted',
    title: what,
    decision: 'Taken back out of the docs',
    reason: c.reason?.trim() || null,
    by: c.by,
    at: c.at,
    nodeId: null,
    ticket: null,
    askId: null,
    docPath: c.path,
    quote: null,
    link: { label: `Revert PR #${c.revertPr.number}`, url: c.revertPr.url },
  };
}

// ── Reading them ─────────────────────────────────────────────────

/** Newest first; the same moment keeps the id order. */
export function sortDecisions<T extends Pick<DecisionEntry, 'at' | 'id'>>(items: readonly T[]): T[] {
  const t = (e: T) => Date.parse(e.at) || 0;
  return [...items].sort((a, b) => t(b) - t(a) || a.id.localeCompare(b.id));
}

/**
 * What a reader below edit may see (Onboarding 2/6): no entry about a page
 * hidden from readers (`hidden(path)` true), and no answered ask that is
 * not on a ticket of the map — the ask list itself is the deciders'.
 * Editors get everything.
 */
export function visibleDecisions(items: readonly DecisionEntry[], reader: boolean, hidden: ReadonlySet<string>): DecisionEntry[] {
  if (!reader) return [...items];
  return items
    .filter((e) => !(e.docPath && hidden.has(e.docPath)))
    .filter((e) => !(e.source === 'ask' && e.nodeId === null))
    .map((e) => (e.source === 'ask' ? { ...e, askId: null } : e));
}

/** The text a search reads of an entry. */
function entryText(e: DecisionEntry): string {
  return [e.title, e.decision, e.reason ?? '', e.by ?? '', e.docPath ?? '', e.quote ?? '', e.ticket?.ref ?? ''].join('\n');
}

/**
 * The Decisions page's search: every word of the query (case-insensitive)
 * somewhere in the entry — title, decision, reason, who, the page, the
 * paragraph. An empty query keeps all.
 */
export function searchDecisions<T extends DecisionEntry>(items: readonly T[], query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...items];
  return items.filter((e) => {
    const text = entryText(e).toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

/** "Decisions about this page": the entries that concern this wiki page. */
export function pageDecisions<T extends Pick<DecisionEntry, 'docPath'>>(items: readonly T[], path: string): T[] {
  return items.filter((e) => e.docPath === path);
}

export const MAX_DECISION_MATCHES = 3;
/** Plain-word score from which an earlier decision is shown to a new suggestion. */
export const DECISION_MATCH_THRESHOLD = 0.5;

/**
 * The earlier decisions a new suggestion runs into (Contributions 2/5's
 * "what already exists" step): those about the same paragraph first, then
 * the best plain-word matches on title, decision and reason. Newest first
 * among equals.
 */
export function matchingDecisions(
  items: readonly DecisionEntry[],
  text: string,
  anchor: { docPath: string; quote: string } | null,
  limit: number = MAX_DECISION_MATCHES,
): DecisionEntry[] {
  const q = proposalWords(text);
  const scored = items.map((e) => {
    const sameParagraph = !!anchor && e.docPath === anchor.docPath && !!e.quote && e.quote.trim() === anchor.quote.trim();
    const score = sameParagraph
      ? 2
      : Math.max(proposalMatchScore(q, proposalWords(e.title)), proposalMatchScore(q, proposalWords(`${e.title}\n${e.decision}\n${e.reason ?? ''}`)) * 0.8);
    return { e, score };
  });
  const t = (e: DecisionEntry) => Date.parse(e.at) || 0;
  return scored
    .filter((s) => s.score >= DECISION_MATCH_THRESHOLD)
    .sort((a, b) => b.score - a.score || t(b.e) - t(a.e))
    .slice(0, limit)
    .map((s) => s.e);
}

/** The one line a suggestion shows: "Declined on 12.03 because …", "Accepted on 12.03". */
export function decisionSummary(e: Pick<DecisionEntry, 'outcome' | 'decision' | 'reason' | 'at'>): string {
  const d = new Date(e.at);
  const day = Number.isNaN(d.getTime()) ? '' : ` on ${String(d.getUTCDate()).padStart(2, '0')}.${String(d.getUTCMonth() + 1).padStart(2, '0')}.${d.getUTCFullYear()}`;
  const head = e.outcome === 'decided' ? `Decided${day}: ${e.decision}` : e.outcome === 'reverted' ? `Taken back${day}` : `${e.decision}${day}`;
  return e.reason ? `${head} because ${e.reason}` : head;
}

// ── Open decisions ────────────────────────────────────────────

/**
 * Decisions still to make (PM round, 03.12.2026): the page listed only what
 * was decided, so the brand, legal-entity and pricing decisions were
 * nowhere to find. An open decision is a ticket titled "Decide …" or tagged
 * `decision`, not done and without a «Decision (…)» line yet — with who
 * owns it, when it is due, and the options when the description lists them.
 */
export interface OpenDecision {
  nodeId: string;
  title: string;
  /** An assignee's name, else the person a `needs-<name>` tag names; null when nobody is. */
  owner: string | null;
  /** ISO 8601 date; null when none is set. */
  due: string | null;
  /** The options the description lists; [] when it lists none. */
  options: string[];
}

export const DECISION_TAG = 'decision';
const DECIDE_TITLE = /^[^\p{L}\p{N}]*decide\b/iu;
const MAX_OPTIONS = 8;

/** A node's description as plain lines — stored as ProseMirror JSON, or as an HTML / plain string. */
function descriptionLines(description: unknown): string[] {
  let text = proseMirrorToPlainText(description);
  if (typeof description === 'string' && /<[a-z][^>]*>/i.test(text)) {
    text = text
      .replace(/<li[^>]*>/gi, '\n- ')
      .replace(/<(br|\/p|\/li|\/h\d|\/div)[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&');
  }
  return text.split('\n').map((l) => l.trim());
}

const LIST_ITEM = /^(?:[-*•]|\d+[.)]|[A-Za-z][.)])\s+(.+)$/;
const NAMED_OPTION = /^option\s+([A-Za-z0-9]+)\s*[:.)\-–—]\s*(.+)$/i;
const OPTIONS_HEADING = /^(?:#+\s*)?(?:the\s+)?(?:options?|choices|alternatives)\b[^:]*:?\s*$/i;

/**
 * The options a description lists: lines "Option A: …", or the list items
 * under a line "Options:" (also "Choices", "Alternatives"). [] when none.
 */
export function decisionOptions(description: unknown): string[] {
  const out: string[] = [];
  let underHeading = false;
  for (const line of descriptionLines(description)) {
    const named = NAMED_OPTION.exec(line);
    if (named) {
      out.push(`${named[1]}: ${named[2].trim()}`);
      continue;
    }
    if (OPTIONS_HEADING.test(line)) {
      underHeading = true;
      continue;
    }
    if (underHeading) {
      const item = LIST_ITEM.exec(line);
      if (item) out.push(item[1].trim());
      else if (line !== '') underHeading = false;
    }
  }
  return out.slice(0, MAX_OPTIONS);
}

export interface OpenDecisionNode {
  id: string;
  text: string;
  tags: string[];
  description: unknown;
  dueDate: string | null;
  assigneeIds: string[];
  status: string | null;
  parentId: string | null;
}

/**
 * The map's open decisions, due first (no date last), then by title.
 * `isDone`: the map's done rule; `nameOf`: a user id's name, null if unknown.
 */
export function openDecisions(
  nodes: Iterable<OpenDecisionNode>,
  isDone: (n: OpenDecisionNode) => boolean,
  nameOf: (userId: string) => string | null,
): OpenDecision[] {
  const out: OpenDecision[] = [];
  for (const n of nodes) {
    if (n.parentId === null) continue;
    const tags = (n.tags ?? []).map((t) => t.toLowerCase());
    if (!DECIDE_TITLE.test(n.text) && !tags.includes(DECISION_TAG)) continue;
    if (isDone(n) || (n.status && /^cancel+ed$/i.test(n.status))) continue;
    if (parseDecisionLines(proseMirrorToPlainText(n.description)).length > 0) continue;
    const assignee = n.assigneeIds.map(nameOf).find((name): name is string => !!name) ?? null;
    const tagged = (n.tags ?? []).map(holdTagPerson).find((p): p is string => p !== null) ?? null;
    out.push({ nodeId: n.id, title: n.text, owner: assignee ?? tagged, due: n.dueDate, options: decisionOptions(n.description) });
  }
  return out.sort((a, b) => {
    if (a.due !== b.due) {
      if (a.due === null) return 1;
      if (b.due === null) return -1;
      return a.due < b.due ? -1 : 1;
    }
    return a.title.localeCompare(b.title);
  });
}
