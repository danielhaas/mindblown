/**
 * A PR on hold for a note to the agent (#835's incident): a person sent the
 * fleet changes (a `fleet-note` comment on the ticket) and the PR head can't
 * contain them yet — the head was pushed before the note was picked up (or
 * written). Until a push after that (or the note is withdrawn) no person's
 * merge path merges the PR. Only the fleet's own PR (a `fleet/…`
 * branch) is held: the fleet never pushes to a person's. The rule lives
 * here; the server gives it the note and head times (services/noteHold.ts).
 *
 * A hold the fleet does not end (picked up, nothing pushed for
 * STUCK_NOTE_AFTER_MS) asks the note's author to withdraw it or send
 * another — a derived ask, `stuck-note-<commentId>`.
 *
 * And the safety net: a PR merged anyway (on the forge directly) while its
 * ticket had a note no worker picked up asks the note's author whether it
 * still needs a follow-up — a derived ask, `missed-note-<commentId>`.
 */
import type { Ask } from './asks.js';

/** An open (not withdrawn) note to the agent on the ticket. */
export interface PendingNote {
  /** The comment's id — what a withdrawal names (the Slack dialog's Withdraw note). */
  id?: string;
  /** The note's author, for people reading the hold. */
  by: string | null;
  /** When the note was written (ISO). */
  at: string;
  /** When a worker picked it up (ISO); null/absent = not yet. */
  deliveredAt?: string | null;
}

/** The waits label of a PR on hold: it waits on the fleet's new commit, not on a person. */
export const NOTE_HOLD_WAIT = "Waiting on the fleet's fixes";

/**
 * From when a note holds: its pickup (`deliveredAt`), else when it was
 * written. A push that was already under way when the worker took the note
 * can't contain its fixes — a picked-up note holds until a push after pickup.
 * Never before the writing: the pickup time is the acking worker's clock,
 * and one running behind must not open the hold early.
 */
export function noteHoldsFrom(note: Pick<PendingNote, 'at' | 'deliveredAt'>): string {
  if (!note.deliveredAt) return note.at;
  const picked = Date.parse(note.deliveredAt);
  const written = Date.parse(note.at);
  if (Number.isNaN(picked)) return note.at;
  return Number.isNaN(written) || picked > written ? note.deliveredAt : note.at;
}

/**
 * The notes that hold the PR, oldest first. A note holds while the head's
 * time (`headAt`: the head's push time, or its commit date where the push
 * time is not known) is not after the note's pickup (or writing, before a
 * pickup): the head can't contain what the note asks for. An unknown head
 * time holds too — the hold ends with a push seen after the note, or a
 * withdrawal.
 */
export function holdingNotes(notes: PendingNote[], headAt: string | null | undefined): PendingNote[] {
  const head = headAt ? Date.parse(headAt) : NaN;
  return notes.filter((n) => {
    const at = Date.parse(noteHoldsFrom(n));
    if (Number.isNaN(at)) return false;
    return Number.isNaN(head) || at > head;
  });
}

/** The note that holds the PR (the newest of holdingNotes), or null. */
export function pendingNote(notes: PendingNote[], headAt: string | null | undefined): PendingNote | null {
  let newest: PendingNote | null = null;
  for (const n of holdingNotes(notes, headAt)) {
    if (!newest || Date.parse(noteHoldsFrom(n)) > Date.parse(noteHoldsFrom(newest))) newest = n;
  }
  return newest;
}

/**
 * Whether the fleet pushes to this PR: its head branch is a worker's
 * (`fleet/<ticket>-…`). A person's PR — one that superseded the fleet's,
 * say — is never fixed by the fleet, so a note to the agent does not hold
 * it (nothing would ever end the hold). An unknown branch counts as the
 * fleet's: the hold stays the safe side.
 */
export function fleetPushesTo(headBranch: string | null | undefined): boolean {
  if (!headBranch) return true;
  return headBranch.startsWith('fleet/');
}

/** "2026-12-10 11:11 UTC" — the same on every surface. */
export function noteTime(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const s = new Date(ms).toISOString();
  return `${s.slice(0, 10)} ${s.slice(11, 16)} UTC`;
}

/** What ends a hold, on every merge path: the fleet's push, or a withdrawal. */
export const NOTE_HOLD_WAY_OUT = 'wait for its new commit, or withdraw the note (on the ticket card, or here)';

/** The refusal's words, on every merge path. */
export function noteHoldMessage(note: PendingNote): string {
  return `Changes were requested from the fleet (note by ${note.by ?? 'someone'}, ${noteTime(note.at)}) — ${NOTE_HOLD_WAY_OUT}`;
}

/**
 * A mirror's `headSince` (the head's push time) after a PR webhook: moved to
 * `now` only when the head commit changed — a new mirror, a new head sha, or
 * (on an older mirror that has no sha yet) a push event. A reopen, or a
 * redelivered `synchronize` with the same head, is no push: it must not end
 * a note's hold.
 */
export function nextHeadSince(
  prev: { number: number; headSha?: string; headSince?: string } | null | undefined,
  next: { number: number; headSha: string | null | undefined },
  action: string | null,
  now: string,
): string | undefined {
  if (!prev || prev.number !== next.number) return now;
  if (prev.headSha && next.headSha) return prev.headSha.toLowerCase() === next.headSha.toLowerCase() ? prev.headSince : now;
  return action === 'opened' || action === 'synchronize' ? now : prev.headSince;
}

/**
 * The head's push time from the ticket's mirror (`headSince`), or null when
 * it is not known: the mirror is of another PR, or — `headSha` given, the
 * PR's current head on the forge — the mirror points at another commit (a
 * late webhook for an older push) or at none (an older mirror). A push time
 * of some other commit must not end a hold.
 */
export function mirrorPushTime(
  mirror: { number: number; headSha?: string; headSince?: string } | null | undefined,
  number: number,
  headSha?: string | null,
): string | null {
  if (!mirror || mirror.number !== number) return null;
  if (headSha && (!mirror.headSha || mirror.headSha.toLowerCase() !== headSha.toLowerCase())) return null;
  return mirror.headSince ?? null;
}

// ── The safety net: a merge the note came too late for ─────────────

export const MISSED_NOTE_ASK_PREFIX = 'missed-note-';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function missedNoteAskId(commentId: string): string {
  return MISSED_NOTE_ASK_PREFIX + commentId;
}

/** The note (comment id) a missed-note row is about, or null for any other ask id. */
export function missedNoteAskCommentId(askId: string): string | null {
  if (!askId.startsWith(MISSED_NOTE_ASK_PREFIX)) return null;
  const id = askId.slice(MISSED_NOTE_ASK_PREFIX.length);
  return UUID.test(id) ? id : null;
}

/** "PR #N merged before the fleet saw your note" — to the note's author, no blocker on anything. */
export function buildMissedNoteAsk(
  note: { commentId: string; mapId: string; nodeId: string; ticket: string; text: string; at: string; prNumber: number },
  answerer: string,
): Ask {
  const quoted = note.text.length > 600 ? `${note.text.slice(0, 600)}…` : note.text;
  return {
    id: missedNoteAskId(note.commentId),
    map_id: note.mapId,
    ticket: null,
    requirement: null,
    title: `PR #${note.prNumber} merged before the fleet saw your note`,
    url: null,
    sources: ['mindblown-note-hold'],
    question:
      `PR #${note.prNumber} merged before the fleet saw your note — check whether it still needs a follow-up.\n\n` +
      `Your note to the agent on "${note.ticket}" (${noteTime(note.at)}):\n> ${quoted.replace(/\n/g, '\n> ')}`,
    question_author: 'MindBlown',
    options: [],
    answerer,
    hint: 'decision',
    priority: null,
    milestone: null,
    needs_version: false,
    idle_hours: null,
    unblocks: { node_id: note.nodeId, node_title: note.ticket, node_status: null, claimed_by: null, worker: null, pr: note.prNumber, pr_state: 'merged' },
    moot: false,
  };
}

// ── A hold the fleet does not end: picked up, nothing pushed ───────

/**
 * How long after its pickup a note may hold the PR without a push before
 * its author is asked: a fix run that decided nothing needs to change,
 * failed, or lost its claim never pushes, and the hold would stay for good.
 */
export const STUCK_NOTE_AFTER_MS = 6 * 60 * 60 * 1000;

export const STUCK_NOTE_ASK_PREFIX = 'stuck-note-';

export function stuckNoteAskId(commentId: string): string {
  return STUCK_NOTE_ASK_PREFIX + commentId;
}

/** The note (comment id) a stuck-note row is about, or null for any other ask id. */
export function stuckNoteAskCommentId(askId: string): string | null {
  if (!askId.startsWith(STUCK_NOTE_ASK_PREFIX)) return null;
  const id = askId.slice(STUCK_NOTE_ASK_PREFIX.length);
  return UUID.test(id) ? id : null;
}

/** "The fleet took your note on PR #N but pushed nothing" — to the note's author, no blocker on anything. */
export function buildStuckNoteAsk(
  note: { commentId: string; mapId: string; nodeId: string; ticket: string; text: string; at: string; deliveredAt: string; prNumber: number },
  answerer: string,
): Ask {
  const quoted = note.text.length > 600 ? `${note.text.slice(0, 600)}…` : note.text;
  return {
    id: stuckNoteAskId(note.commentId),
    map_id: note.mapId,
    ticket: null,
    requirement: null,
    title: `The fleet took your note on PR #${note.prNumber} but pushed nothing`,
    url: null,
    sources: ['mindblown-note-hold'],
    question:
      `The fleet took your note on PR #${note.prNumber} but pushed nothing — withdraw it to merge, or send another note.\n\n` +
      `It holds the PR from a merge until a push after its pickup (${noteTime(note.deliveredAt)}). Withdraw it on the ticket card, or in the PR's Slack dialog.\n\n` +
      `Your note to the agent on "${note.ticket}" (${noteTime(note.at)}):\n> ${quoted.replace(/\n/g, '\n> ')}`,
    question_author: 'MindBlown',
    options: [],
    answerer,
    hint: 'decision',
    priority: null,
    milestone: null,
    needs_version: false,
    idle_hours: null,
    unblocks: { node_id: note.nodeId, node_title: note.ticket, node_status: null, claimed_by: null, worker: null, pr: note.prNumber, pr_state: 'open' },
    moot: false,
  };
}
