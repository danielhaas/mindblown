/**
 * A PR on hold for a note to the agent (#835's incident): a person sent the
 * fleet changes (a `fleet-note` comment on the ticket) and the PR head can't
 * contain them yet — the note is newer than the head commit. Until a commit
 * is pushed after the note (or the note is withdrawn) no person's merge path
 * merges the PR. The rule lives here; the server gives it the note and head
 * times (services/noteHold.ts).
 *
 * And the safety net: a PR merged anyway (on the forge directly) while its
 * ticket had a note no worker picked up asks the note's author whether it
 * still needs a follow-up — a derived ask, `missed-note-<commentId>`.
 */
import type { Ask } from './asks.js';

/** An open (not withdrawn) note to the agent on the ticket. */
export interface PendingNote {
  /** The note's author, for people reading the hold. */
  by: string | null;
  /** When the note was written (ISO). */
  at: string;
}

/** The waits label of a PR on hold: it waits on the fleet's new commit, not on a person. */
export const NOTE_HOLD_WAIT = "Waiting on the fleet's fixes";

/**
 * The note that holds the PR, or null. A note holds while it is newer than
 * the head (`headAt`: the head's commit date or push time, the later one):
 * the head can't contain what the note asks for. An unknown head time holds
 * too — the hold ends with a commit seen after the note, or a withdrawal.
 */
export function pendingNote(notes: PendingNote[], headAt: string | null | undefined): PendingNote | null {
  const head = headAt ? Date.parse(headAt) : NaN;
  let newest: PendingNote | null = null;
  for (const n of notes) {
    const at = Date.parse(n.at);
    if (Number.isNaN(at)) continue;
    if (!Number.isNaN(head) && at <= head) continue;
    if (!newest || at > Date.parse(newest.at)) newest = n;
  }
  return newest;
}

/** "2026-12-10 11:11 UTC" — the same on every surface. */
export function noteTime(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const s = new Date(ms).toISOString();
  return `${s.slice(0, 10)} ${s.slice(11, 16)} UTC`;
}

/** The refusal's words, on every merge path. */
export function noteHoldMessage(note: PendingNote): string {
  return `Changes were requested from the fleet (note by ${note.by ?? 'someone'}, ${noteTime(note.at)}) — wait for its new commit`;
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
