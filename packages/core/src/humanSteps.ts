/**
 * "Your steps" — tickets only a person can do, as rows on the Questions card.
 *
 * The Kanban "Needs you" badge counts every ticket held for a person
 * (`dispatchHold`), but the Questions card only listed questions: on Navy
 * (21.10.2026) the board said 15, the card said 2. The other 13 were steps
 * tagged needs-human — a phone check, a store upload, a server move — that
 * nobody is asked about because they are not questions. Listed here, the
 * card says everything waiting on a person: questions to answer, steps to do.
 *
 * Like stalled asks (stalled.ts) they are derived on read, never stored
 * while open: the tag is the truth, and answering changes the tag.
 */
import { answerFollowUp, questionParts, splitOptionAnswer, type Ask, type QuestionParts, type StepFollowUp, type StepWait } from './asks.js';
import { dispatchSkipTag, fleetFixAction, holdTagPerson, WORKER_WAIT_NOTE } from './dispatch.js';
import { proseMirrorToPlainText } from './richtext.js';
import { isForgeLink, type ExternalLink } from './types.js';
import { stalledAnswerAction, stalledAnswerNote, stalledAskNodeId } from './stalled.js';
import { DEPLOY_PROBE_NONE, deployProbeAskMapId, deployProbeFromAnswer } from './deployProbe.js';
import { showcaseQuestionAskMapId } from './showcaseDraft.js';
import { missedNoteAskCommentId, stuckNoteAskCommentId } from './noteHold.js';
import { externalAnswerAction, externalAskNodeId, questionAskNodeId } from './blockerKinds.js';
import { lintAskNodeId } from './lint.js';
import { isClaudeRefusalAskId } from './claudeRefusal.js';
import { computeProgress } from './compute.js';
import { buildAskReview, isReviewCorrection, isReviewStep, REVIEW_ASK_OPTIONS, reviewAnswer, type ReviewSections } from './review.js';
import type { Node, NodeMap } from './types.js';

export const STEP_ASK_PREFIX = 'step-';
export const STEP_ASK_OPTIONS = ['Done', 'Fleet can do it'] as const;
/**
 * What an answer does — the lint fix of the same name. Free text is a
 * decision (#619): on 12.11.2026 three decision tickets answered "yes"
 * stayed held, the answer written over the question as the next step. It
 * is recorded as "Decision (by, date): …" and the ticket then goes where
 * the follow-up says — to the fleet by default, so answering is enough;
 * "Still mine" (needs-human, the text as the next step) is the explicit choice.
 */
export type StepAnswer = 'mark-done' | 'to-fleet' | 'needs-human';

/** The follow-ups of a free-text answer, as the row offers them — the first is the default. */
export const STEP_FOLLOW_UPS: ReadonlyArray<{ id: StepFollowUp; label: string }> = [
  { id: 'fleet', label: 'Hand to fleet' },
  { id: 'done', label: 'Close as done' },
  { id: 'mine', label: 'Still mine' },
];

export function stepAskId(nodeId: string): string {
  return STEP_ASK_PREFIX + nodeId;
}

/** The node a step row is about, or null for any other ask id. */
export function stepAskNodeId(askId: string): string | null {
  return askId.startsWith(STEP_ASK_PREFIX) && askId.length > STEP_ASK_PREFIX.length ? askId.slice(STEP_ASK_PREFIX.length) : null;
}

/**
 * A manual blocker is a step too. A worker that stops on a red CI run or a
 * merge conflict writes `blockedReason` and keeps its claim (claude-fleet
 * fleet-worker note_once); without a collector nobody is asked, so on
 * Sonarpipe (22.10.2026) the Kanban showed three blocked PRs and the fleet
 * page nothing. Unblocked = the blocker goes (the worker merges once CI is
 * green); free text = a person's next step, as on a stalled row. Fleet
 * can fix it: on the worker's own red-CI / conflict note the agent goes
 * back to the PR branch (FLEET_FIX_TAG); on any other blocker the queue
 * hands the ticket out again with the blocker in the brief
 * (FLEET_CHECK_TAG) — `fleetFixAction` picks.
 */
export const BLOCKER_ASK_PREFIX = 'blocker-';
export const BLOCKER_ASK_OPTIONS = ['Fleet can fix it', 'Unblocked', 'Done'] as const;
export type BlockerAnswer = 'fleet-fix' | 'clear-blocker' | 'mark-done' | 'needs-human';
const BLOCKED_PREFIX = 'Blocked: ';

export function blockerAskId(nodeId: string): string {
  return BLOCKER_ASK_PREFIX + nodeId;
}

/** The node a blocker row is about, or null for any other ask id. */
export function blockerAskNodeId(askId: string): string | null {
  return askId.startsWith(BLOCKER_ASK_PREFIX) && askId.length > BLOCKER_ASK_PREFIX.length ? askId.slice(BLOCKER_ASK_PREFIX.length) : null;
}

/**
 * A ticket the pull queue refuses for want of a brief (core hasBrief) is a
 * step too. Only the Kanban badge and a count on the Dispatch card showed
 * it, so a ticket typed in the app as a bare title sat unnoticed
 * (28.10.2026). Any text is the brief and becomes the description.
 */
export const BRIEF_ASK_PREFIX = 'brief-';
export const BRIEF_ASK_OPTIONS = ['Done'] as const;
export type BriefAnswer = 'mark-done' | 'write-brief';
const BRIEF_PREFIX = 'Needs a brief: ';

export function briefAskId(nodeId: string): string {
  return BRIEF_ASK_PREFIX + nodeId;
}

/** The node a brief row is about, or null for any other ask id. */
export function briefAskNodeId(askId: string): string | null {
  return askId.startsWith(BRIEF_ASK_PREFIX) && askId.length > BRIEF_ASK_PREFIX.length ? askId.slice(BRIEF_ASK_PREFIX.length) : null;
}

/** The node behind any derived row (stalled, step, blocker, brief, blocker question, external re-check, daily-check finding), or null for a collector's ask. */
export function derivedAskNodeId(askId: string): string | null {
  return (
    stalledAskNodeId(askId) ??
    stepAskNodeId(askId) ??
    blockerAskNodeId(askId) ??
    briefAskNodeId(askId) ??
    questionAskNodeId(askId) ??
    externalAskNodeId(askId) ??
    lintAskNodeId(askId)
  );
}

/** Rows MindBlown derives itself (stalled work, a person's steps, blockers, briefs, gated-out work) — not the collector's. */
export function isDerivedAsk(a: Pick<Ask, 'id'>): boolean {
  return (
    derivedAskNodeId(a.id) !== null ||
    gateAskMapId(a.id) !== null ||
    deployProbeAskMapId(a.id) !== null ||
    showcaseQuestionAskMapId(a.id) !== null ||
    missedNoteAskCommentId(a.id) !== null ||
    stuckNoteAskCommentId(a.id) !== null ||
    isClaudeRefusalAskId(a.id)
  );
}

/**
 * A person's to-do ("Your steps", the Questions page's "Your to-dos"), not a
 * question. A blocker and a missing brief each need an answer: they are
 * questions (25.12.2026 — two blockers and a brief sat unseen behind "1 of 1").
 */
export function isPersonStepAsk(a: Pick<Ask, 'id'>): boolean {
  return stepAskNodeId(a.id) !== null;
}

/** The step a needs-human node carries: "Next step (a person): …" at the top of its description. */
export function nextStepOf(description: unknown): string | null {
  const text = typeof description === 'string' ? description : description ? proseMirrorToPlainText(description) : '';
  const m = /Next step \(a person\):\s*([^\n*]+)/.exec(text ?? '');
  return m ? m[1].trim() : null;
}

const SUMMARY_MAX = 1000;

/**
 * What the step row says when no "Next step (a person):" line is there: the
 * description's first paragraph, headings skipped. Most needs-human nodes
 * (audit findings, ops tickets) say what is left in it, and the bare
 * "Tagged needs-human" sent the reader into the node for every row.
 */
export function stepSummaryOf(description: unknown): string | null {
  const text = typeof description === 'string' ? description : description ? proseMirrorToPlainText(description) : '';
  for (const para of (text ?? '').split(/\n\s*\n/)) {
    const body = para
      .split('\n')
      .filter((l) => !/^\s*#/.test(l))
      .join(' ')
      .replace(/\*\*/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (body) return body.length > SUMMARY_MAX ? `${body.slice(0, SUMMARY_MAX - 1).trimEnd()}…` : body;
  }
  return null;
}

/** A step split for reading — `ordered` false when the items are separate points, not a sequence. */
export interface StepParts extends QuestionParts {
  ordered: boolean;
}

// An audit finding opens with its severity: "MEDIUM (needs prior RCE …)." or "LOW / policy.".
const SEVERITY = /^((?:CRITICAL|HIGH|MEDIUM|LOW)\b(?:[^.(]|\([^)]*\))*\.)\s+/;
const ABBREV = /\b(?:e\.g|i\.e|etc|vs|ca|approx)\.$/i;

function sentences(text: string): string[] {
  const out: string[] = [];
  for (const piece of text.split(/(?<=\.)\s+(?=\S)/)) {
    if (out.length > 0 && ABBREV.test(out[out.length - 1])) out[out.length - 1] += ` ${piece}`;
    else out.push(piece);
  }
  return out;
}

/**
 * A run of ≥3 items joined by `sep` — "Left: a; b; c" or "needs: a → b → c" —
 * as lead (up to the colon, or the sentence start), items and what follows.
 */
function runOf(t: string, sep: string): QuestionParts | null {
  const first = t.indexOf(sep);
  const last = t.lastIndexOf(sep);
  if (first < 0 || t.split(sep).length < 3) return null;
  const sentenceStart = Math.max(0, t.lastIndexOf('. ', first) + 2);
  const colon = t.lastIndexOf(': ', first);
  const start = colon >= sentenceStart ? colon + 2 : sentenceStart;
  const endMatch = /\.\s+(?=[A-Z])/.exec(t.slice(last));
  const end = endMatch ? last + endMatch.index + 1 : t.length;
  const items = t
    .slice(start, end)
    .split(sep)
    .map((s) => s.trim().replace(/\.$/, ''))
    .filter(Boolean);
  return { lead: t.slice(0, start).trim(), items, tail: t.slice(end).trim() };
}

/**
 * Steps are written as one paragraph like questions, but list differently:
 * "Left: a; b; c" and "a → b → c" are a sequence (numbered); an audit
 * finding — "LOW. Sentence. Sentence." — is separate points under its
 * severity (bullets). Numbered lines go through questionParts.
 */
export function stepParts(text: string): StepParts {
  const t = (text ?? '').trim();
  const q = questionParts(t);
  if (q.items.length > 0) return { ...q, ordered: true };
  const sev = SEVERITY.exec(t);
  if (sev) {
    const points = sentences(t.slice(sev[0].length));
    if (points.length >= 2) return { lead: sev[1], items: points, tail: '', ordered: false };
  }
  for (const sep of ['; ', ' → ']) {
    const run = runOf(t, sep);
    if (run) return { ...run, ordered: true };
  }
  return { lead: t, items: [], tail: '', ordered: false };
}

/**
 * A predecessor in another map, as the caller read it (server db/foreignDeps):
 * undefined = gone (counts as done). `title`/`mapId` null when the caller
 * may not see that map.
 */
export type ForeignStepPredecessor = (nodeId: string) => { title: string | null; mapId: string | null; done: boolean } | undefined;

/**
 * The unfinished predecessors a person's step waits for (Delegate 2/3):
 * every dependency — FS, SS, FF or SF, the ready-check reads them alike
 * ("is the predecessor done?") — whose target is open. A target is done by
 * its status (a custom done column) or at 100 %; a deleted one counts as
 * done. A target outside `nodeMap` is another map's: `foreign` says, and
 * without it such a predecessor is skipped. `isDone` is the map's done
 * predicate (buildIsDonePredicate). A review step also waits for the
 * corrections filed under it (Delegate 3/3) — not for a rejected one.
 */
export function stepWaitingFor(
  node: Pick<Node, 'dependencies'> & Partial<Pick<Node, 'tags' | 'childrenIds'>>,
  nodeMap: NodeMap,
  isDone: (status: string | null) => boolean = () => false,
  foreign?: ForeignStepPredecessor,
): StepWait[] {
  const out: StepWait[] = [];
  const isOpen = (n: Node) => !isDone(n.status ?? null) && computeProgress(n, nodeMap) < 100;
  // `?? []`: optimistic stubs and fixtures may come without dependencies.
  for (const dep of node.dependencies ?? []) {
    if (out.some((w) => w.nodeId === dep.targetNodeId)) continue;
    const target = nodeMap.get(dep.targetNodeId);
    if (target) {
      if (isOpen(target)) out.push({ nodeId: target.id, title: target.text ?? null, mapId: null });
      continue;
    }
    const f = foreign?.(dep.targetNodeId);
    if (f && !f.done) out.push({ nodeId: dep.targetNodeId, title: f.title, mapId: f.mapId });
  }
  if (isReviewStep(node)) {
    for (const id of node.childrenIds ?? []) {
      const c = nodeMap.get(id);
      if (c && isReviewCorrection(c) && !c.deletedAt && c.approval?.state !== 'rejected' && isOpen(c)) out.push({ nodeId: id, title: c.text ?? null, mapId: null, correction: true });
    }
  }
  return out;
}

/**
 * Whether a person's step cannot be done yet, so nobody is asked about it now.
 * On Loke-Support (01.12.2026) "Review M4" asked Dan every day while M4 was
 * not built: the step is planned, not due. It is due once every
 * predecessor is done (stepWaitingFor) and its start date (if any) has come.
 * The tag stays and the ticket stays in the plan with its dates — only the
 * question waits. Parking is for work with no date at all.
 */
export function stepNotYetDue(
  node: Pick<Node, 'dependencies' | 'startDate'> & Partial<Pick<Node, 'tags' | 'childrenIds'>>,
  nodeMap: NodeMap,
  now: Date,
  isDone: (status: string | null) => boolean = () => false,
  foreign?: ForeignStepPredecessor,
): boolean {
  if (stepStartAhead(node, now)) return true;
  return stepWaitingFor(node, nodeMap, isDone, foreign).length > 0;
}

/** The step's start date has not come yet: planned, asked about nowhere until then. */
export function stepStartAhead(node: Pick<Node, 'startDate'>, now: Date): boolean {
  return !!node.startDate && Date.parse(node.startDate) > now.getTime();
}

/**
 * A step not due yet because a predecessor is open (Delegate 2/3): it is
 * listed folded under "Not yet", outside every count, until it is due.
 */
export function isNotYetAsk(a: Pick<Ask, 'waitingFor'>): boolean {
  return (a.waitingFor?.length ?? 0) > 0;
}

export function buildStepAsk(
  node: { id: string; text: string; tags: string[]; description?: unknown; priority?: string | null; externalLinks?: ExternalLink[]; percentComplete?: number | null },
  mapId: string,
  waitingFor: StepWait[] = [],
  /** The AI's draft of a review's sections (server reviewDrafts). */
  reviewDraft: ReviewSections | null = null,
): Ask {
  const issue = (node.externalLinks ?? []).find((l) => isForgeLink(l) && !l.isPullRequest);
  const tag = dispatchSkipTag(node) ?? 'needs-human';
  const step = nextStepOf(node.description);
  const summary = step ? null : stepSummaryOf(node.description);
  const review = isReviewStep(node);
  return {
    id: stepAskId(node.id),
    map_id: mapId,
    ticket: null,
    requirement: null,
    title: node.text,
    url: issue?.url ?? null,
    sources: ['mindblown-step'],
    question: step
      ? `Next step: ${step}`
      : summary
        ? summary
        : `Tagged ${tag} — the fleet leaves it to a person. Open the node for what is left.`,
    question_author: 'MindBlown',
    options: review ? [...REVIEW_ASK_OPTIONS] : [...STEP_ASK_OPTIONS],
    // `needs-<name>` holds the ticket for that person (needs-dan → Dan).
    answerer: holdTagPerson(tag) ?? 'Dan',
    hint: 'ops-task',
    priority: node.priority ?? null,
    milestone: null,
    needs_version: false,
    idle_hours: null,
    unblocks: {
      node_id: node.id,
      node_title: node.text,
      node_status: `${tag}${node.percentComplete ? ` · ${node.percentComplete} %` : ''}`,
      claimed_by: null,
      worker: null,
      pr: null,
      pr_state: null,
    },
    moot: false,
    ...(waitingFor.length > 0 ? { waitingFor } : {}),
    ...(review ? { review: buildAskReview(node.description, reviewDraft) } : {}),
  };
}

/** The blocker row of a node with a manual `blockedReason`. */
export function buildBlockerAsk(
  node: { id: string; text: string; blockedReason?: string | null; priority?: string | null; externalLinks?: ExternalLink[]; percentComplete?: number | null; claimedBySession?: string | null },
  mapId: string,
): Ask {
  const links = node.externalLinks ?? [];
  const issue = links.find((l) => isForgeLink(l) && !l.isPullRequest);
  const pr = links.find((l) => isForgeLink(l) && l.isPullRequest);
  // The worker's notes name their PR ("CI failed on PR #995"); with no PR link, that names the row.
  const prNum = /\bPR #(\d+)/.exec(node.blockedReason ?? '')?.[1];
  const prRef = pr?.url ?? (prNum ? `#${prNum}` : null);
  return {
    ...buildStepAsk({ ...node, tags: [], description: null }, mapId),
    id: blockerAskId(node.id),
    url: issue?.url ?? pr?.url ?? null,
    sources: ['mindblown-blocker'],
    question: BLOCKED_PREFIX + (node.blockedReason?.trim() || '(no reason given)'),
    options: [...BLOCKER_ASK_OPTIONS],
    unblocks: {
      node_id: node.id,
      node_title: node.text,
      node_status: `blocked${node.percentComplete ? ` · ${node.percentComplete} %` : ''}`,
      claimed_by: node.claimedBySession ?? null,
      worker: null,
      pr: prRef,
      pr_state: pr?.state ?? null,
    },
  };
}

/** Which fix "Fleet can fix it" runs for this blocker row (core fleetFixAction): from its reason and whether a worker holds it. */
export function blockerFleetAction(a: Pick<Ask, 'question'>): 'fleet-fix' | 'fleet-check' {
  const reason = a.question.startsWith(BLOCKED_PREFIX) ? a.question.slice(BLOCKED_PREFIX.length) : a.question;
  return fleetFixAction(reason);
}

/** Who the automatic check answers as — on the answered row, and the loop guard's marker. */
export const AUTO_CHECK_BY = 'Auto-check';

/** How long a blocker sits before the automatic check takes it — a person can answer it first. */
export const AUTO_CHECK_GRACE_MINUTES = 30;

/**
 * A blocker row the automatic check may hand to the fleet: only a fleet
 * worker's give-up (claude-fleet fleet-worker give_up — the agent timed out,
 * failed, changed nothing, could not push; the claim is released). Never:
 *   - a person's blocker (no "Fleet worker …:" prefix) — flag_blocker, the
 *     Stop button, a deliberate hold;
 *   - a note on the worker's PR (it names "PR #N": red CI, a conflict, a
 *     merge by hand, a closed PR) — red CI / a conflict is the worker's own
 *     auto-fix, and a check run would start over beside the PR;
 *   - the agent's question ("needs a decision: …") — a person answers it;
 *   - an operator's `fleet-worker stop` on the host ("<their reason>. …
 *     Clear the blocker to requeue it.") — a restart's "interrupted — …"
 *     ends the same way and is a give-up;
 *   - a ticket still claimed — a worker holds it.
 */
export function autoCheckable(a: Pick<Ask, 'question' | 'unblocks'>): boolean {
  const reason = (a.question.startsWith(BLOCKED_PREFIX) ? a.question.slice(BLOCKED_PREFIX.length) : a.question).trim();
  const m = WORKER_WAIT_NOTE.exec(reason);
  if (!m || a.unblocks?.claimed_by) return false;
  const what = reason.slice(m[0].length);
  const stopped = /Clear the blocker to requeue it\.$/.test(what) && !/^interrupted\b/.test(what);
  return !/\bPR #\d+/.test(what) && !/^needs a decision\b/i.test(what) && !stopped;
}

/**
 * A fleet worker's blocker that can go stale: a give-up the automatic check
 * may take, or its agent's question ("needs a decision: …", which names the
 * ticket it waits for). Same exclusions otherwise: never a person's blocker,
 * a note on the worker's PR or a claimed ticket.
 */
export function staleCheckable(a: Pick<Ask, 'question' | 'unblocks'>): boolean {
  if (autoCheckable(a)) return true;
  const reason = (a.question.startsWith(BLOCKED_PREFIX) ? a.question.slice(BLOCKED_PREFIX.length) : a.question).trim();
  const m = WORKER_WAIT_NOTE.exec(reason);
  return !!m && !a.unblocks?.claimed_by && /^needs a decision\b/i.test(reason.slice(m[0].length));
}

/**
 * The tickets a blocker names ("#494"), in order, once each — not its PRs
 * ("PR #590", "PRs #590") and not another repo's ("claude-fleet#95").
 */
export function namedTickets(a: Pick<Ask, 'question'>): number[] {
  const out: number[] = [];
  for (const m of a.question.matchAll(/(?<![\w/.-])(?<!PRs? )#(\d+)\b/g)) {
    const n = Number(m[1]);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

const DONE_WORDS = ['done', 'mark done', 'mark-done'];
const STEP_FLEET_WORDS = ['fleet can do it', 'to-fleet', 'fleet'];
const BLOCKER_FIX_WORDS = ['fleet can fix it', 'fleet-fix'];
const UNBLOCK_WORDS = ['unblocked', 'unblock', 'clear-blocker'];

/** Which write an answer to a blocker means: Fleet can fix it, Unblocked, Done (each may lead the answer), else the text is a person's next step. */
export function blockerAnswerAction(decision: string): BlockerAnswer {
  const hit = splitOptionAnswer(decision, [...BLOCKER_FIX_WORDS, ...UNBLOCK_WORDS, ...DONE_WORDS]);
  if (!hit) return 'needs-human';
  if (BLOCKER_FIX_WORDS.includes(hit.option)) return 'fleet-fix';
  if (UNBLOCK_WORDS.includes(hit.option)) return 'clear-blocker';
  return 'mark-done';
}

/**
 * The text an answer to a blocker row carries: the note after a leading
 * option, the whole answer when it names none, '' for a bare option.
 */
export function blockerAnswerText(decision: string): string {
  const hit = splitOptionAnswer(decision, [...BLOCKER_FIX_WORDS, ...UNBLOCK_WORDS, ...DONE_WORDS]);
  return hit ? hit.rest : decision.trim();
}

/** True for a step row's own options (Done, Fleet can do it), alone — anything else carries a decision. */
export function isStepOption(decision: string): boolean {
  return stepAnswerText(decision) === '' && decision.trim() !== '';
}

/**
 * The decision an answer to a step row carries: the note after a leading
 * option ("Fleet can do it: use the v2 API" → "use the v2 API"), the whole
 * answer when it names none, '' for a bare option.
 */
export function stepAnswerText(decision: string): string {
  const hit = splitOptionAnswer(decision, [...DONE_WORDS, ...STEP_FLEET_WORDS]);
  return hit ? hit.rest : decision.trim();
}

/**
 * Which write an answer to a step means: Done, Fleet can do it (each may
 * lead the answer, the rest its decision); other free text is a decision
 * and `next` says what follows — fleet (default), done, or still a
 * person's step (the text the new next step).
 */
export function stepAnswerAction(decision: string, next: StepFollowUp = 'fleet'): StepAnswer {
  const hit = splitOptionAnswer(decision, [...DONE_WORDS, ...STEP_FLEET_WORDS]);
  if (hit) return DONE_WORDS.includes(hit.option) ? 'mark-done' : 'to-fleet';
  return next === 'done' ? 'mark-done' : next === 'mine' ? 'needs-human' : 'to-fleet';
}

/** How a brief row reads when the AI could not draft one and asked instead. */
const BRIEF_AI_PREFIX = 'The AI could not write the brief and asks: ';
const BRIEF_AI_SUFFIX = ' — your answer becomes the description.';

/**
 * The row of a ticket the pull queue refuses for want of a brief. With
 * `aiQuestion` (server briefDrafts: the AI answered with a question instead
 * of a brief) the row asks that question, not a generic "write a brief".
 */
export function buildBriefAsk(
  node: { id: string; text: string; priority?: string | null; externalLinks?: ExternalLink[]; percentComplete?: number | null },
  mapId: string,
  aiQuestion?: string | null,
): Ask {
  const step = buildStepAsk({ ...node, tags: [], description: null }, mapId);
  return {
    ...step,
    id: briefAskId(node.id),
    sources: ['mindblown-brief'],
    question: aiQuestion?.trim()
      ? `${BRIEF_AI_PREFIX}${aiQuestion.trim()}${BRIEF_AI_SUFFIX}`
      : `${BRIEF_PREFIX}the fleet will not take it until it says what is to be done. Your text becomes the description.`,
    options: [...BRIEF_ASK_OPTIONS],
    unblocks: { ...step.unblocks, node_status: 'needs a brief' },
  };
}

/** The AI's question a brief row asks, or null for the generic row. */
export function briefAskAiQuestion(a: Pick<Ask, 'question'>): string | null {
  if (!a.question.startsWith(BRIEF_AI_PREFIX)) return null;
  const q = a.question.slice(BRIEF_AI_PREFIX.length);
  return (q.endsWith(BRIEF_AI_SUFFIX) ? q.slice(0, -BRIEF_AI_SUFFIX.length) : q).trim() || null;
}

/**
 * The description an answer to a brief row writes: the text itself, or —
 * when the row asked the AI's question — question and answer together, so
 * the worker reads what the answer is about.
 */
export function briefFromAnswer(a: Pick<Ask, 'question'>, decision: string): string {
  const q = briefAskAiQuestion(a);
  const text = decision.trim();
  return q ? `${q}\n${text}` : text;
}

/** Which write an answer to a brief row means: Done, else the text is the brief. */
export function briefAnswerAction(decision: string): BriefAnswer {
  const d = decision.trim().toLowerCase();
  if (d === 'done' || d === 'mark done' || d === 'mark-done') return 'mark-done';
  return 'write-brief';
}

/**
 * What answering a derived row writes, for the card's preview — the
 * collector's rows preview through planAskWrites instead.
 */
export function derivedAnswerPreview(
  a: Pick<Ask, 'id'> & Partial<Pick<Ask, 'question' | 'unblocks' | 'options' | 'option_next' | 'review'>>,
  decision: string,
  next: StepFollowUp = 'fleet',
): string[] | null {
  const d = decision.trim();
  if (stalledAskNodeId(a.id)) {
    switch (stalledAnswerAction(d)) {
      case 'mark-done':
        return ['Node: done, 100 % (the linked issue closes via sync)'];
      case 'requeue':
        return ['Node: back to the queue — todo, progress kept, the fleet can take it'];
      default: {
        const note = stalledAnswerNote(d);
        return [
          !note
            ? 'Node: tagged needs-human — the fleet leaves it; it moves to Your steps'
            : `Node: tagged needs-human, "Next step (a person): ${note}" at the top of the description`,
        ];
      }
    }
  }
  const review = a.review ? reviewAnswer(d) : null;
  if (review?.kind === 'confirm') return ['Node: "Confirmed (…)" at the top of the description, done, 100 % (the linked issue closes via sync)'];
  if (review) return ['A ticket under this step with your text, credited to you — the step waits for it, then asks again'];
  if (stepAskNodeId(a.id)) {
    const action = stepAnswerAction(d, next);
    const text = stepAnswerText(d);
    const decided = text && action !== 'needs-human' ? [`Node: "Decision (…): ${text}" in place of the next step, and as a comment on the linked issue`] : [];
    switch (action) {
      case 'mark-done':
        return [...decided, 'Node: done, 100 % (the linked issue closes via sync)'];
      case 'to-fleet':
        return [...decided, 'Node: needs-human (and other skip tags) and blocked removed, labels too, back to the queue as todo — the fleet takes it'];
      default:
        return [`Node: "Next step (a person): ${d || '…'}" at the top of the description — the step stays yours`];
    }
  }
  if (blockerAskNodeId(a.id)) {
    const action = blockerAnswerAction(d);
    const text = blockerAnswerText(d);
    const noted =
      text && action !== 'needs-human'
        ? [`Node: "Decision (…): ${text}" as a comment on the linked issue${action === 'clear-blocker' ? '' : ', and at the top of the description'}`]
        : [];
    switch (action) {
      case 'fleet-fix':
        return a.question && blockerFleetAction({ question: a.question }) === 'fleet-check'
          ? [...noted, 'Node: tagged fleet-check — the fleet takes it next, the blocker in its brief: it gets past it, or writes down what a person must do']
          : [...noted, 'Node: blocker cleared, tagged fleet-fix — the worker holding the PR runs its agent on the branch again (CI log in the prompt) and pushes'];
      case 'clear-blocker':
        return [...noted, 'Node: blocker cleared — a worker holding it carries on (an open PR merges once CI is green)'];
      case 'mark-done':
        return [...noted, 'Node: done, 100 % (the linked issue closes via sync)'];
      default:
        return [`Node: blocker becomes "Next step (a person): …" plus your note "${d || '…'}", tagged needs-human`];
    }
  }
  if (gateAskMapId(a.id)) {
    switch (gateAnswerAction(d)) {
      case 'version-them':
        return ['Nodes: the unversioned ready tickets get the active version — inside the gate, the fleet takes them'];
      case 'widen-gate':
        return ["Map: the gate's version entry also lets in the versions of the gated-out tickets (unversioned ones stay out)"];
      default:
        return ['Nothing written — not asked again until the ready tickets outside the gate change'];
    }
  }
  if (questionAskNodeId(a.id)) {
    const follow = answerFollowUp(a, { decision: d });
    const then =
      follow === 'done'
        ? 'done, 100 % (the linked issue closes via sync)'
        : follow === 'mine'
          ? "tagged needs-human — it stays a person's"
          : 'back to the queue unless done or claimed';
    return [`Node: "Decision (…): ${d || '…'}" at the top of the description, blocker cleared, ${then}`];
  }
  if (externalAskNodeId(a.id)) {
    switch (externalAnswerAction(d)) {
      case 'still-waiting':
        return ['Node: still blocked — asked again in 7 days'];
      case 'clear-blocker':
        return ['Node: blocker cleared, back to the queue unless done or claimed'];
      default:
        return [`Node: "Decision (…): ${d || '…'}" at the top of the description, blocker cleared, back to the queue unless done or claimed`];
    }
  }
  if (briefAskNodeId(a.id)) {
    // A linked issue would be a brief, so there is none to close here.
    return briefAnswerAction(d) === 'mark-done'
      ? ['Node: done, 100 %']
      : a.question && briefAskAiQuestion({ question: a.question })
        ? [`Node: the question and "${d || '…'}" become the description — the fleet takes it on its next pull`]
        : [`Node: "${d || '…'}" becomes the description — the fleet takes it on its next pull`];
  }
  if (showcaseQuestionAskMapId(a.id)) return ['Recorded with the showcase draft — nothing else is written'];
  if (missedNoteAskCommentId(a.id)) return ['Recorded — nothing else is written; file a follow-up ticket if the note still applies'];
  if (stuckNoteAskCommentId(a.id)) return ['Recorded — nothing else is written; withdraw the note on the ticket card (or in the PR\'s Slack dialog), or send another'];
  if (deployProbeAskMapId(a.id)) {
    const probe = deployProbeFromAnswer(d);
    if (probe === DEPLOY_PROBE_NONE) return ['Map: deploy probe "none" — not deployed, never asked again'];
    if (probe) return [`Map: deploy probe ${probe} — the Fleet tab shows what is merged and not live`];
    return ['Answer with the probe URL (returns the deployed commit) or "none"'];
  }
  return null;
}

/**
 * Ready work outside the dispatch gate (core gatedOutReady), one row per
 * map: the fleet is idle on the map — nothing grantable inside the gate —
 * while ready tickets sit outside it. "empty" looked like "nothing to do"
 * on Navy (19.11.2026) with 10 ready tickets gated out.
 *
 * The id carries a fingerprint of the gated-out set: an answered row
 * (Leave it, Version them, Widen the gate) stays answered while the set is
 * the same, and a changed set is a new row — asked once, not again until
 * it changes.
 */
export const GATE_ASK_PREFIX = 'gate-';
export const GATE_ASK_OPTIONS = ['Version them', 'Widen the gate', 'Leave it'] as const;
export type GateAnswer = 'version-them' | 'widen-gate' | 'leave-it';
const UUID_LEN = 36;

/** FNV-1a over the sorted ids, 8 hex digits — stable for the same set. */
function setFingerprint(ids: string[]): string {
  let h = 0x811c9dc5;
  for (const ch of [...ids].sort().join(',')) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function gateAskId(mapId: string, gatedOutIds: string[]): string {
  return `${GATE_ASK_PREFIX}${mapId}-${setFingerprint(gatedOutIds)}`;
}

/** The map a gate row is about, or null for any other ask id. */
export function gateAskMapId(askId: string): string | null {
  if (!askId.startsWith(GATE_ASK_PREFIX)) return null;
  const rest = askId.slice(GATE_ASK_PREFIX.length);
  return rest.length > UUID_LEN + 1 && rest[UUID_LEN] === '-' ? rest.slice(0, UUID_LEN) : null;
}

/** "4 unversioned, 6 in V3/V4" — the split of the gated-out tickets. */
export function gatedOutSplit(g: { unversioned: number; byVersion: Record<string, number> }, versionName: (id: string) => string): string {
  const versioned = Object.values(g.byVersion).reduce((a, b) => a + b, 0);
  const names = Object.keys(g.byVersion).map(versionName).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return [g.unversioned > 0 ? `${g.unversioned} unversioned` : null, versioned > 0 ? `${versioned} in ${names.join('/')}` : null]
    .filter(Boolean)
    .join(', ');
}

/** The gate row of a map whose fleet is idle while ready tickets are outside the gate. */
export function buildGateAsk(
  map: { id: string; name: string },
  gated: { ids: string[]; unversioned: number; byVersion: Record<string, number> },
  opts: { versionName: (id: string) => string; activeVersion: string | null; answerer: string },
): Ask {
  const n = gated.ids.length;
  const versionHint =
    gated.unversioned > 0
      ? opts.activeVersion
        ? ` Version them puts the ${gated.unversioned} unversioned into ${opts.activeVersion}, the active version.`
        : ' Version them needs an active version — the map has none.'
      : '';
  return {
    id: gateAskId(map.id, gated.ids),
    map_id: map.id,
    ticket: null,
    requirement: null,
    title: `${map.name}: ready work outside the dispatch gate`,
    url: null,
    sources: ['mindblown-gate'],
    question:
      `${map.name}: the fleet is idle, ${n} ready ticket${n === 1 ? ' is' : 's are'} outside the gate (${gatedOutSplit(gated, opts.versionName)}). ` +
      `Version them / widen the gate / leave it.${versionHint}`,
    question_author: 'MindBlown',
    options: [...GATE_ASK_OPTIONS],
    answerer: opts.answerer,
    hint: 'decision',
    priority: null,
    milestone: null,
    needs_version: false,
    idle_hours: null,
    unblocks: {
      node_id: null,
      node_title: null,
      node_status: `${n} ready outside the gate`,
      claimed_by: null,
      worker: null,
      pr: null,
      pr_state: null,
    },
    moot: false,
  };
}

/** Which write an answer to a gate row means: Version them, Widen the gate, else leave it. */
export function gateAnswerAction(decision: string): GateAnswer {
  const d = decision.trim().toLowerCase();
  if (d === 'version them' || d === 'version-them') return 'version-them';
  if (d === 'widen the gate' || d === 'widen-gate' || d === 'widen') return 'widen-gate';
  return 'leave-it';
}
