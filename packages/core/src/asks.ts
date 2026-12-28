/**
 * Asks inbox — the fleet's open human questions, as MindBlown stores them.
 *
 * The truth is the collector (claude-fleet `bin/leidang-asks-collect`): it
 * reads the tick, the satellite rollups, pending-notes and GitHub, folds
 * the same question into one record keyed on its ticket, and pushes the
 * whole open set here every tick. MindBlown does NOT re-derive the list
 * from its own blocked nodes — that would be a second list that disagrees
 * with the terminal round. One exception: stalled work (core stalled.ts,
 * `buildStalledAsk`) — no worker holds it, so no collector can ask. What this module owns is the reading (counts,
 * ordering, the "no question" folds) and the write plan of an answer,
 * which mirrors `bin/leidang-asks-apply` line for line. (The digest text
 * is English here; the Python twin still prints German.)
 */

import type { AskRouteView } from './askRouting.js';
import type { AskCheck } from './askCheck.js';
import type { AskRecheck } from './askDiscuss.js';
import type { AskReview } from './review.js';
import type { AskStep } from './stepText.js';
import type { Node, StatusDef } from './types.js';

export const ASK_ANSWERERS = ['Dan', 'Rita', 'Susi', 'Dana', 'Thomas', 'Kunde'] as const;
export type AskAnswerer = (typeof ASK_ANSWERERS)[number];

export const ASK_HINTS = ['decision', 'ops-task', 'waiting-external', 'already-decided', 'parked-plan'] as const;
export type AskHint = (typeof ASK_HINTS)[number];

/**
 * `obsolete`: the question no longer applies (the fleet found the answer,
 * the plan changed, a newer question replaced it). Stored as status
 * `answered` with this action; it clears the question, never requeues.
 */
export const ASK_ACTIONS = ['answered', 'later', 'delegate', 'obsolete'] as const;
export type AskAction = (typeof ASK_ACTIONS)[number];

export const ASK_STATUSES = ['open', 'answered', 'later', 'delegated'] as const;
export type AskStatus = (typeof ASK_STATUSES)[number];

/** Hints that are not a question for the answerer — folded away in the inbox. */
export const ASK_NO_QUESTION_HINTS: readonly AskHint[] = ['already-decided', 'parked-plan'];

/** One collected question — the collector's item verbatim (the contract). */
export interface Ask {
  id: string;
  /**
   * The project this ask is about, set by a fleet-wide collector (#479)
   * pushing to /api/fleets/:id/asks. Absent = fleet-level (no project).
   * A push through /api/maps/:id/asks belongs to that map regardless.
   */
  map_id?: string;
  ticket: number | null;
  requirement: string | null;
  title: string | null;
  url: string | null;
  sources: string[];
  question: string;
  question_author: string | null;
  /** Every wording the collector folded into this record, by source (the «Mehr» view). */
  questions?: { source: string; author: string | null; text: string }[];
  options: string[];
  /**
   * What choosing an option does to the ticket, by option text: `done`
   * closes it ("I'll test it myself, close"), `mine` keeps it a person's,
   * `fleet` hands it back. An option not listed here is `fleet`. The asker
   * says it; MindBlown never reads it out of the wording.
   */
  option_next?: Record<string, StepFollowUp>;
  answerer: AskAnswerer | string;
  answerers?: string[];
  hint: AskHint | string;
  priority: string | null;
  milestone: string | null;
  needs_version: boolean;
  labels?: string[];
  idle_hours: number | null;
  unblocks: {
    node_id: string | null;
    node_title: string | null;
    node_status: string | null;
    claimed_by: string | null;
    worker: string | null;
    pr: number | string | null;
    pr_state: string | null;
  };
  moot: boolean;
  stale?: boolean;
  ticket_state?: string;
  /**
   * Who the asker (a person, the fleet, a sweep) wants the answer from
   * (Onboarding 3/6): a map member's email, user id or name. The push
   * routes the ask to them when that resolves to a member of the map.
   */
  ask_to?: string;
  /** "Who knows" hint — the ask is open to anyone on the map who can answer it, e.g. "someone who ran the billing import". */
  who_knows?: string;
  /** Context: the wiki page the question is about (repo path). */
  doc_path?: string;
  /** Context: the proposal the question is about (its node id). */
  proposal_id?: string;
  /**
   * A person's step not due yet (Delegate 2/3): the open predecessors it
   * waits for (core stepWaitingFor). Listed folded under "Not yet", outside
   * every count, and nobody is told about it until it is due.
   */
  waitingFor?: StepWait[];
  /** A step that reviews what was built (Delegate 3/3, review.ts): what its card shows. */
  review?: AskReview;
  /** A person's step (Questions 11, stepText.ts): its "Your step" and "Done means" lines. */
  step?: AskStep;
}

/** An open predecessor of a step (Ask.waitingFor). `mapId` set = another map's ticket; `title` null = a map the reader cannot view. */
export interface StepWait {
  nodeId: string;
  title: string | null;
  mapId: string | null;
  /** The ticket a reviewer's correction became (review.ts): "correction in progress", not a predecessor. */
  correction?: true;
}

export interface AskDocumentMeta {
  generated_at?: string;
  tick?: string | null;
  sources_read?: string[];
  repo?: string;
  map_id?: string;
  counts?: { total?: number; by_answerer?: Record<string, number>; by_hint?: Record<string, number> };
}

/** What the collector pushes: `leidang-asks-collect --json-out`. */
export interface AskDocument {
  meta: AskDocumentMeta;
  items: Ask[];
}

/** The answer a human gave — same fields as `leidang-asks-apply`'s flags. */
export interface AskAnswerInput {
  action: AskAction;
  decision?: string;
  by?: string;
  milestone?: string;
  noRequeue?: boolean;
  delegateTo?: string;
  /**
   * What happens to the ticket after the answer: `fleet` hands it back,
   * `done` closes it, `mine` keeps it a person's (on a step row the text
   * is its new next step). On a step row it applies to a free-text decision
   * (#619, default `fleet`); on a collector's ask or a blocker question it
   * overrides noRequeue and the chosen option's own `option_next`.
   */
  next?: StepFollowUp;
  /** With an answer that leaves the step a person's: the new step's "Done means" line. */
  doneMeans?: string;
  /**
   * Set by MindBlown only, on an `obsolete` answer: the newer question
   * (its ask id) that replaced this one (core askObsolete.ts).
   */
  replacedBy?: string;
}

/** What an answer does to the ticket — see AskAnswerInput.next. */
export const STEP_FOLLOW_UPS = ['fleet', 'done', 'mine'] as const;
export type StepFollowUp = (typeof STEP_FOLLOW_UPS)[number];

export function isStepFollowUp(v: unknown): v is StepFollowUp {
  return (STEP_FOLLOW_UPS as readonly unknown[]).includes(v);
}

/** One planned or executed write, as the ledger records it. */
export interface AskWrite {
  kind:
    | 'gh-comment'
    | 'gh-edit'
    | 'mb-put'
    | 'mb-skip'
    | 'worker-note'
    | 'worker-skip'
    | 'moot-skip'
    | 'ledger-only';
  target: string;
  detail: string;
  done: boolean;
  error?: string;
}

/** A stored ask: the collector item plus MindBlown's answer state. */
export interface AskRow {
  ask: Ask;
  /** The project the ask is about; null = fleet-level (#479). Absent from pre-#479 servers. */
  mapId?: string | null;
  status: AskStatus;
  /** When the collector last included this question. */
  pushedAt: string;
  firstSeenAt: string;
  answer: AskAnswerInput | null;
  answeredBy: string | null;
  answeredAt: string | null;
  writes: AskWrite[];
  /** Who the ask is routed to (Onboarding 3/6); absent = nobody named, the owner's. */
  route?: AskRouteView | null;
  /**
   * What a check of this open question found (askCheck.ts): a recommendation,
   * or that it is moot — "Probably obsolete". A suggestion only — the ask stays open.
   */
  check?: AskCheck | null;
  /** The fleet's check pass was asked to look again (Discuss, askDiscuss.ts) and has not written a newer check yet. */
  recheck?: AskRecheck | null;
  /**
   * True when a PROMPT-BLOCKED worker still has to get this answer: the
   * note into the ops pane stays claudia-side (tmux), the next tick reads
   * answered rows and runs `leidang-asks-apply` for the worker path.
   */
  workerPending: boolean;
}

// ── parsing ────────────────────────────────────────────────────────

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function strList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/** The follow-ups of offered options; entries for other texts or with an unknown value are dropped, null when none is left. */
export function parseOptionNext(raw: unknown, options: readonly string[]): Record<string, StepFollowUp> | null {
  if (!raw || typeof raw !== 'object') return null;
  const kept = Object.entries(raw).filter((e): e is [string, StepFollowUp] => options.includes(e[0]) && isStepFollowUp(e[1]));
  return kept.length > 0 ? Object.fromEntries(kept) : null;
}

/** Minimal shape check on one collector item; returns null when it is not one. */
export function parseAsk(raw: unknown): Ask | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.id !== 'string' || o.id.length === 0 || o.id.length > 200) return null;
  if (typeof o.question !== 'string') return null;
  const u = (o.unblocks && typeof o.unblocks === 'object' ? o.unblocks : {}) as Record<string, unknown>;
  const ticket = typeof o.ticket === 'number' && Number.isInteger(o.ticket) ? o.ticket : null;
  const optionNext = parseOptionNext(o.option_next, strList(o.options));
  return {
    id: o.id,
    ticket,
    requirement: str(o.requirement),
    title: str(o.title),
    url: str(o.url),
    sources: strList(o.sources),
    questions: Array.isArray(o.questions)
      ? o.questions
          .filter((q): q is Record<string, unknown> => !!q && typeof q === 'object' && typeof (q as Record<string, unknown>).text === 'string')
          .map((q) => ({ source: str(q.source) ?? '?', author: str(q.author), text: q.text as string }))
      : [],
    question: o.question,
    question_author: str(o.question_author),
    options: strList(o.options),
    ...(optionNext ? { option_next: optionNext } : {}),
    answerer: str(o.answerer) ?? 'Dan',
    answerers: strList(o.answerers),
    hint: str(o.hint) ?? 'decision',
    priority: str(o.priority),
    milestone: str(o.milestone),
    needs_version: o.needs_version === true,
    labels: strList(o.labels),
    idle_hours: typeof o.idle_hours === 'number' ? o.idle_hours : null,
    unblocks: {
      node_id: str(u.node_id),
      node_title: str(u.node_title),
      node_status: str(u.node_status),
      claimed_by: str(u.claimed_by),
      worker: str(u.worker),
      pr: typeof u.pr === 'number' || typeof u.pr === 'string' ? u.pr : null,
      pr_state: str(u.pr_state),
    },
    moot: o.moot === true,
    ...(o.stale === true ? { stale: true } : {}),
    ...(typeof o.ticket_state === 'string' ? { ticket_state: o.ticket_state } : {}),
    ...(typeof o.map_id === 'string' && o.map_id !== '' ? { map_id: o.map_id } : {}),
    ...optText('ask_to', o.ask_to, 320),
    ...optText('who_knows', o.who_knows, 300),
    ...optText('doc_path', o.doc_path, 500),
    ...optText('proposal_id', o.proposal_id, 100),
  };
}

function optText<K extends string>(key: K, v: unknown, max: number): { [P in K]?: string } {
  if (typeof v !== 'string' || !v.trim()) return {};
  return { [key]: v.trim().slice(0, max) } as { [P in K]?: string };
}

/** The whole push. Items that fail the shape check are dropped, not the document. */
export function parseAskDocument(raw: unknown): AskDocument | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (!Array.isArray(o.items)) return null;
  const items: Ask[] = [];
  const seen = new Set<string>();
  for (const it of o.items) {
    const a = parseAsk(it);
    // Unique per (id, map): a fleet-wide collector may carry `#12` of two projects (#479).
    const key = `${a?.id}\u0000${a?.map_id ?? ''}`;
    if (!a || seen.has(key)) continue;
    seen.add(key);
    items.push(a);
  }
  const meta = (o.meta && typeof o.meta === 'object' ? o.meta : {}) as AskDocumentMeta;
  return { meta, items };
}

// ── the answer, as text ────────────────────────────────────────────

/** What may follow an option at the start of an answer: " — ", " - ", ":", "," or ".". */
const OPTION_SEPARATOR = /^(?:\s*[—–]|\s+-(?=\s|$)|\s*[:,.])\s*/;

/**
 * The option an answer starts with, and the rest — its note. Case-insensitive;
 * the option is the whole answer or is followed by " — ", " - ", ":", "," or
 * "." ("Fleet can fix it — rebase on main" is Fleet can fix it, note "rebase
 * on main"). The longest option wins; null when the answer starts with none.
 */
export function splitOptionAnswer(decision: string, options: readonly string[]): { option: string; rest: string } | null {
  const text = decision.trim();
  const lower = text.toLowerCase();
  for (const option of [...options].sort((a, b) => b.length - a.length)) {
    const o = option.toLowerCase();
    if (!lower.startsWith(o)) continue;
    const after = text.slice(o.length);
    if (after.trim() === '') return { option, rest: '' };
    const sep = OPTION_SEPARATOR.exec(after);
    if (sep) return { option, rest: after.slice(sep[0].length).trim() };
  }
  return null;
}

/**
 * What an answer to a collector's ask or a blocker question does to the
 * ticket: `next` when the answer says it, else `stay` for noRequeue, else
 * what the chosen option carries, else `fleet` — back to the queue.
 */
export function answerFollowUp(
  ask: Partial<Pick<Ask, 'options' | 'option_next'>>,
  input: Pick<AskAnswerInput, 'decision' | 'next' | 'noRequeue'>,
): StepFollowUp | 'stay' {
  if (isStepFollowUp(input.next)) return input.next;
  if (input.noRequeue) return 'stay';
  const hit = splitOptionAnswer(input.decision ?? '', ask.options ?? []);
  const own = hit ? ask.option_next?.[hit.option] : undefined;
  return isStepFollowUp(own) ? own : 'fleet';
}

/** The node fields a `done` or `mine` follow-up writes, on top of the blocker coming off. */
export interface FollowUpPatch {
  status?: string;
  percentComplete?: number;
  tagsAppend?: string[];
  claimedBySession?: null;
}

/**
 * done: the workflow's done status, a leaf at 100 %. mine: tagged
 * needs-human and the claim released — the status alone would not hold the
 * ticket back, a question's node is often still in todo.
 */
export function followUpPatch(node: Pick<Node, 'childrenIds'>, workflow: StatusDef[], next: 'done' | 'mine'): FollowUpPatch {
  if (next === 'mine') return { tagsAppend: ['needs-human'], claimedBySession: null };
  return {
    status: workflow.find((s) => s.category === 'done')?.id ?? 'done',
    ...((node.childrenIds?.length ?? 0) === 0 ? { percentComplete: 100 } : {}),
  };
}

/** `Obsolete — Dan, 2026-12-10` — what an obsolete answer writes where a decision would go. */
export function obsoleteLine(by: string, date: string): string {
  return `Obsolete — ${by}, ${date}`;
}

/** The note a PROMPT-BLOCKED worker gets for an obsolete question — the stored answer's decision. */
export const OBSOLETE_WORKER_NOTE = 'This question is obsolete — it no longer applies. Carry on without an answer.';

/** Whether a stored answer marked its ask obsolete. */
export function isObsoleteAnswer(answer: Pick<AskAnswerInput, 'action'> | null | undefined): boolean {
  return answer?.action === 'obsolete';
}

/** `Decision (Dan, 2026-09-03): …` — the same line on the issue and in the node. */
export function decisionLine(by: string, decision: string, date: string): string {
  return `Decision (${by}, ${date}): ${decision}`;
}

/** Body of the forge comment an obsolete answer posts, as a decision is posted. */
export function obsoleteCommentBody(by: string, date: string): string {
  return `**${obsoleteLine(by, date)}**\n\n_via /leidang-asks_`;
}

/** Body of the GitHub comment `leidang-asks-apply` posts. */
export function decisionCommentBody(by: string, decision: string, date: string): string {
  return `**${decisionLine(by, decision, date)}**\n\n_via /leidang-asks_`;
}

function pmParagraph(text: string, bold: boolean): unknown {
  return { type: 'paragraph', content: [{ type: 'text', text, ...(bold ? { marks: [{ type: 'bold' }] } : {}) }] };
}

/**
 * Put the decision at the top of a node description. Descriptions are a
 * plain string (the property panel's textarea, every MCP write) or a
 * ProseMirror doc (older rich-text nodes); the apply script only knew the
 * string case and would have corrupted a doc.
 */
export function prependDecision(description: unknown, line: string, bold = true): unknown {
  const text = bold ? `**${line}**` : line;
  if (description == null || description === '') return text;
  if (typeof description === 'string') return `${text}\n\n${description}`.trimEnd();
  if (typeof description === 'object') {
    const doc = description as { type?: string; content?: unknown[] };
    if (doc.type === 'doc' && Array.isArray(doc.content)) {
      return { ...doc, content: [pmParagraph(line, bold), ...doc.content] };
    }
  }
  return text;
}

const NEXT_STEP_LINE = /^\*\*Next step \(a person\):[^\n]*\*\*[ \t]*(?:\n[ \t]*)*/;
/** With its "Done means" line (stepText.ts), which goes with the step. */
const STEP_LINE = /^\*\*(?:Next step \(a person\)|Done means):[^\n]*\*\*[ \t]*(?:\n[ \t]*)*/;

export function pmText(node: unknown): string {
  const n = node as { text?: unknown; content?: unknown[] };
  return typeof n?.text === 'string' ? n.text : Array.isArray(n?.content) ? n.content.map(pmText).join('') : '';
}

/**
 * Put a decision where the step's "Next step (a person): …" lines were
 * (#619): the step is answered, so its lines at the top go and the
 * decision takes their place. Lines further down are the node's text.
 */
export function replaceNextStep(description: unknown, line: string): unknown {
  if (typeof description === 'string') {
    let rest = description;
    if (NEXT_STEP_LINE.test(rest)) while (STEP_LINE.test(rest)) rest = rest.replace(STEP_LINE, '');
    return prependDecision(rest, line);
  }
  if (description && typeof description === 'object') {
    const doc = description as { type?: string; content?: unknown[] };
    if (doc.type === 'doc' && Array.isArray(doc.content)) {
      let i = 0;
      if (/^\s*Next step \(a person\):/.test(pmText(doc.content[0]))) {
        while (i < doc.content.length && /^\s*(?:Next step \(a person\)|Done means):/.test(pmText(doc.content[i]))) i++;
      }
      return prependDecision({ ...doc, content: doc.content.slice(i) }, line);
    }
  }
  return prependDecision(description, line);
}

// ── the write plan ─────────────────────────────────────────────────

/** A ticket that waits for a session (flag_blocker's kind `session`): "For a session (N)" below the to-dos. */
export interface SessionTicket {
  mapId: string;
  nodeId: string;
  title: string;
  /** What the session has to do. */
  step: string;
  /** Set while somebody works on it. */
  claimedBy: string | null;
}

export interface AskNodeState {
  status: string | null;
  claimedBySession: string | null;
  /** Status category as the map's workflow reads it — done nodes are never re-opened. */
  isDone: boolean;
}

export interface AskWritePlan {
  /** Comment to post on the ticket, when it has one and the question is not moot. */
  github: { ticket: number; body: string; milestone: string | null } | null;
  /** Node update, when the question hangs on a node. */
  node: {
    nodeId: string;
    requeue: boolean;
    why: string;
    /** The answer ends the fleet's part instead (followUpPatch): closed, or a person's. */
    next?: 'done' | 'mine';
  } | null;
  /** A PROMPT-BLOCKED worker still has to receive the answer (claudia side). */
  worker: { worker: string } | null;
  /** Nothing is written and why (moot, later, delegate). */
  skip: string | null;
}

/**
 * What answering this ask writes — the decision table of `leidang-asks-apply`:
 *   moot        → nothing (the PR behind the worker's dialog is merged/closed)
 *   ticket      → gh comment (+ milestone/label edit when NEEDS-VERSION and a milestone came)
 *   node        → decision into description, blockedReason null, tag off; status → todo
 *                 unless done, claimed, or --no-requeue; an option that
 *                 closes the ticket or keeps it a person's (option_next)
 *                 does that instead and never requeues
 *   worker      → note for the fleet, delivered claudia-side
 * `later` and `delegate` are ledger-only. `obsolete` writes like an answer
 * with «Obsolete — by, date» as the line, but never requeues (status stays,
 * a claim stays); on a moot ask it is the dismiss.
 * Pure so the panel can show "this answer writes" before the click.
 */
export function planAskWrites(ask: Ask, input: AskAnswerInput, node: AskNodeState | null, date: string): AskWritePlan {
  const none: AskWritePlan = { github: null, node: null, worker: null, skip: null };
  if (input.action !== 'answered' && input.action !== 'obsolete') {
    return { ...none, skip: input.action === 'delegate' ? `delegated to ${input.delegateTo ?? '?'}` : 'deferred — nothing written' };
  }
  if (ask.moot) {
    return { ...none, skip: `PR ${ask.unblocks.pr_state ?? '?'} — the question is moot, only the dialog needs dismissing` };
  }
  const by = input.by?.trim() || 'Dan';
  const decision = (input.decision ?? '').trim();
  const plan: AskWritePlan = { ...none };
  const obsolete = input.action === 'obsolete';
  if (ask.ticket != null) {
    plan.github = {
      ticket: ask.ticket,
      body: obsolete ? obsoleteCommentBody(by, date) : decisionCommentBody(by, decision, date),
      milestone: !obsolete && ask.needs_version && input.milestone ? input.milestone : null,
    };
  }
  const nid = ask.unblocks.node_id;
  if (nid && obsolete) {
    const st = node?.status ?? ask.unblocks.node_status;
    plan.node = node?.isDone || st === 'done' || st === 'cancelled'
      ? { nodeId: nid, requeue: false, why: `node is ${st} — finished work is never reopened` }
      : { nodeId: nid, requeue: false, why: 'obsolete: blocker cleared, status stays (nothing handed to the fleet)' };
  } else if (nid) {
    const st = node?.status ?? ask.unblocks.node_status;
    const claimed = node ? node.claimedBySession : ask.unblocks.claimed_by;
    const next = answerFollowUp(ask, input);
    if (node?.isDone || st === 'done' || st === 'cancelled') {
      plan.node = { nodeId: nid, requeue: false, why: `node is ${st} — finished work is never reopened` };
    } else if (next === 'done') {
      plan.node = { nodeId: nid, requeue: false, next, why: 'closed: status → done (the linked issue closes via sync)' };
    } else if (next === 'mine') {
      plan.node = { nodeId: nid, requeue: false, next, why: "stays a person's: tagged needs-human, status stays" };
    } else if (next === 'stay') {
      plan.node = { nodeId: nid, requeue: false, why: 'no requeue: answer recorded, status stays' };
    } else if (claimed) {
      plan.node = { nodeId: nid, requeue: false, why: `claimed by ${claimed}: status stays (the claim owner carries on)` };
    } else {
      plan.node = { nodeId: nid, requeue: true, why: 'status → todo (pullable on the next tick)' };
    }
  }
  if (ask.unblocks.worker) plan.worker = { worker: ask.unblocks.worker };
  return plan;
}

// ── reading ────────────────────────────────────────────────────────

const PRIO_RANK: Record<string, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };

function prioRank(p: string | null): number {
  return p != null && p in PRIO_RANK ? PRIO_RANK[p] : 4;
}

/** Answerer → priority → idle age, as the terminal round orders them. */
export function sortAsks<T extends { ask: Ask }>(rows: T[]): T[] {
  const idx = (a: string) => {
    const i = (ASK_ANSWERERS as readonly string[]).indexOf(a);
    return i === -1 ? 9 : i;
  };
  return [...rows].sort(
    (x, y) =>
      idx(x.ask.answerer) - idx(y.ask.answerer) ||
      prioRank(x.ask.priority) - prioRank(y.ask.priority) ||
      (y.ask.idle_hours ?? 0) - (x.ask.idle_hours ?? 0),
  );
}

/** A question split for reading: the lead, the numbered sub-questions, and what follows them. */
export interface QuestionParts {
  lead: string;
  items: string[];
  tail: string;
}

const ITEM_LINE = /^(?:\(\d{1,2}\)|\d{1,2}[.)]|[-*•])\s+/;
const INLINE_MARKER = /\((\d{1,2})\)\s+/g;

/**
 * Agents write several sub-questions into one paragraph — "…needs your call
 * on four things. (1) The path … (2) Android … (3) iOS … (4) Keycloak …" —
 * which the card printed as one block (21.10.2026). Numbered or bulleted
 * lines, or inline "(1) … (2) …" counting up from 1, become items; anything
 * else stays one paragraph.
 */
export function questionParts(text: string): QuestionParts {
  const t = (text ?? '').trim();
  const lines = t.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const itemIdx = lines.flatMap((l, i) => (ITEM_LINE.test(l) ? [i] : []));
  if (itemIdx.length >= 2) {
    const first = itemIdx[0];
    const last = itemIdx[itemIdx.length - 1];
    const items: string[] = [];
    for (let i = first; i <= last; i++) {
      if (ITEM_LINE.test(lines[i])) items.push(lines[i].replace(ITEM_LINE, ''));
      else items[items.length - 1] += ` ${lines[i]}`; // a wrapped item line
    }
    return { lead: lines.slice(0, first).join('\n'), items, tail: lines.slice(last + 1).join('\n') };
  }
  // Inline "(1) … (2) …": only markers counting up from 1, so "(3 tickets)" or a stray "(2)" stay text.
  const seq: RegExpExecArray[] = [];
  for (const m of t.matchAll(INLINE_MARKER)) {
    if (Number(m[1]) === seq.length + 1) seq.push(m as RegExpExecArray);
  }
  if (seq.length >= 2) {
    const items = seq.map((m, i) => t.slice(m.index! + m[0].length, i + 1 < seq.length ? seq[i + 1].index : undefined).trim());
    return { lead: t.slice(0, seq[0].index).trim(), items, tail: '' };
  }
  return { lead: t, items: [], tail: '' };
}

/** Not a question for the answerer: the text already is the decision, or Dan parked it himself. */
export function isNoQuestion(ask: Ask): boolean {
  return (ASK_NO_QUESTION_HINTS as readonly string[]).includes(ask.hint);
}

/** Only the NEEDS-VERSION label is open — the answer is a milestone, not a decision. */
export function isVersionOnly(ask: Ask): boolean {
  return ask.sources.length === 1 && ask.sources[0] === 'github:needs-version';
}

export interface AskCounts {
  /** Without the steps not due yet (Ask.waitingFor) — those are `notYet`. */
  total: number;
  notYet: number;
  byAnswerer: Record<string, number>;
  byHint: Record<string, number>;
  byStatus: Record<string, number>;
}

export function countAsks(rows: { ask: Ask; status: AskStatus }[]): AskCounts {
  const c: AskCounts = { total: 0, notYet: 0, byAnswerer: {}, byHint: {}, byStatus: {} };
  for (const r of rows) {
    if ((r.ask.waitingFor?.length ?? 0) > 0) {
      c.notYet++;
      continue;
    }
    c.total++;
    c.byAnswerer[r.ask.answerer] = (c.byAnswerer[r.ask.answerer] ?? 0) + 1;
    c.byHint[r.ask.hint] = (c.byHint[r.ask.hint] ?? 0) + 1;
    c.byStatus[r.status] = (c.byStatus[r.status] ?? 0) + 1;
  }
  return c;
}

export interface AskDigest {
  answered: number;
  later: number;
  delegated: number;
  tickets: string[];
  requeued: string[];
  delegated_to: string[];
  workerPending: string[];
}

/** `leidang-asks-apply --digest` over stored rows: what a run wrote. */
export function digestAsks(rows: AskRow[], since?: string | null): AskDigest {
  const sinceMs = since ? Date.parse(since) : NaN;
  const d: AskDigest = { answered: 0, later: 0, delegated: 0, tickets: [], requeued: [], delegated_to: [], workerPending: [] };
  for (const r of rows) {
    if (r.status === 'open' || !r.answeredAt) continue;
    if (!Number.isNaN(sinceMs) && Date.parse(r.answeredAt) < sinceMs) continue;
    if (r.status === 'answered') {
      d.answered++;
      if (r.ask.ticket != null) d.tickets.push(`#${r.ask.ticket}`);
      for (const w of r.writes) {
        if (w.kind === 'mb-put' && w.done && w.detail.includes('todo')) d.requeued.push(w.target);
      }
      if (r.workerPending) d.workerPending.push(r.ask.unblocks.worker ?? r.ask.id);
    } else if (r.status === 'later') {
      d.later++;
    } else if (r.status === 'delegated') {
      d.delegated++;
      d.delegated_to.push(`${r.ask.id}→${r.answer?.delegateTo ?? '?'}`);
    }
  }
  d.tickets = [...new Set(d.tickets)];
  d.requeued = [...new Set(d.requeued)];
  return d;
}

/** One line, as the Pushover digest reads it. */
export function formatAskDigest(d: AskDigest, runLabel: string): string {
  return (
    `/leidang-asks ${runLabel}: ${d.answered} answered, ${d.later} deferred, ${d.delegated} delegated` +
    (d.tickets.length ? ` · tickets ${d.tickets.join(', ')}` : '') +
    (d.requeued.length ? ` · requeued: ${d.requeued.join(', ')}` : ' · requeued: none') +
    (d.delegated_to.length ? ` · delegated: ${d.delegated_to.join(', ')}` : '') +
    (d.workerPending.length ? ` · worker note pending: ${d.workerPending.join(', ')}` : '')
  );
}
