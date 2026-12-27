/**
 * A person merges a fleet PR through MindBlown (pr_summary / merge_pr /
 * prs_waiting) — e.g. by voice through the Tracer avatar, after the
 * person said yes. The shapes the server returns and the rules it gates
 * a merge on, kept pure so every surface reads the same refusal.
 */

import type { LinkedPrState } from './types.js';
import type { MergeDecision, MergeRiskTier } from './mergeRisk.js';
import { holdingNotes, noteHoldMessage, pendingNote, type PendingNote } from './noteHold.js';

export type PrCheckState = 'success' | 'failure' | 'pending' | 'neutral';
/** Roll-up of a PR head's checks; `none` = no CI reported at all. */
export type PrCiResult = 'success' | 'failure' | 'pending' | 'none';

export interface PrCheck {
  name: string;
  state: PrCheckState;
  url: string | null;
}

export interface PrFileStat {
  path: string;
  additions: number;
  deletions: number;
  /** A renamed file's old path — merge risk (#740) checks it too. */
  previousPath?: string;
  /** The file's unified diff when the forge sent one — the additive database check (core additiveDb.ts) reads it. */
  patch?: string;
}

/** pr_summary: everything a person needs to decide a merge. */
export interface PrSummary {
  mapId: string;
  nodeId: string;
  ticket: string;
  forge: 'github' | 'gitea';
  repo: string;
  number: number;
  url: string;
  title: string;
  author: string | null;
  /** The fleet session holding the ticket, if any. */
  worker: string | null;
  base: string;
  head: string;
  headSha: string;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  mergeable: boolean | null;
  ci: PrCiResult;
  checks: PrCheck[];
  reviews: LinkedPrState['reviews'];
  /** Why it waits (the fleet's label: Needs a human merge / No CI / CI red …); null when it does not wait on a person. */
  waits: string | null;
  /** Top files by lines changed (at most PR_SUMMARY_FILES). */
  files: PrFileStat[];
  filesTotal: number;
  additions: number;
  deletions: number;
  /** The newest merge-risk review of this head (#740); null = not reviewed (or only an older head was). */
  risk: PrRisk | null;
  /** A person's standing "merge when CI passes" for this PR; null = none. */
  approval: PrMergeApproval | null;
  /** A note to the agent newer than the head: no merge until the fleet's new commit (NOTE_PENDING); null = none. */
  hold: MergeRefusal | null;
  readAt: string;
}

/**
 * "Merge when CI passes": a person approved this PR at `headSha` while CI
 * ran; MindBlown merges it as them once CI is green. It lapses when the
 * head moves, CI turns red, the PR conflicts or closes, or after
 * MERGE_APPROVAL_TTL_MS.
 */
export interface PrMergeApproval {
  userId: string;
  /** The approver's name, for people reading it. */
  by: string | null;
  headSha: string;
  approvedAt: string;
  expiresAt: string;
  method: 'merge' | 'squash' | 'rebase' | null;
  /**
   * Set when the PR's base moved on since its checks ran: MindBlown merged
   * the base into the PR branch (forge "update branch") and merges once the
   * checks on the new head pass. When that update was asked for.
   */
  baseUpdatedAt?: string | null;
}

/** What a PR waiting on its branch update says (merge_pr, pr_summary, prs_waiting). */
export const BASE_MOVED_NOTE = 'base moved, re-running checks';

/** A standing approval lapses this long after it was given. */
export const MERGE_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

/** A PR head's merge-risk level as surfaces show it (#740). */
export interface PrRisk {
  tier: MergeRiskTier;
  reasons: string[];
  summary: string | null;
  decision: MergeDecision;
  headSha: string;
  reviewedAt: string;
}

export const PR_SUMMARY_FILES = 20;

export type MergeRefusalCode =
  | 'NOT_A_PERSON'
  | 'FORBIDDEN'
  | 'NO_PR'
  | 'NO_FORGE'
  | 'NOT_OPEN'
  | 'DRAFT'
  | 'HEAD_MOVED'
  | 'CONFLICTS'
  | 'MERGEABLE_UNKNOWN'
  | 'CI_FAILED'
  | 'CI_RUNNING'
  | 'PROTECTED'
  /** No CI ran on the head (past NO_CI_GRACE_MS): nothing to wait for — a person merges it by hand or not. */
  | 'NO_CI'
  /** The map is archived (on hold): nothing is approved to merge by itself there. */
  | 'MAP_ARCHIVED'
  /** A note to the agent asks for changes the head can't contain yet: wait for the fleet's new commit (or withdraw the note). */
  | 'NOTE_PENDING';

export interface MergeRefusal {
  code: MergeRefusalCode;
  message: string;
  /** NOTE_PENDING: the notes (comment ids) that hold the PR — what a withdrawal from the hold names. */
  noteIds?: string[];
}

export type MergePrResult =
  | {
      merged: true;
      approved?: false;
      repo: string;
      number: number;
      url: string;
      method: 'merge' | 'squash' | 'rebase';
      mergeCommitSha: string | null;
      /** The node after the post-merge flow (done unless the PR merged off the default branch). */
      nodeStatus: string | null;
      landedOnDefault: boolean;
    }
  | {
      /** Not merged yet: approved at `headSha`, merges by itself once CI passes ("merge when CI passes"). */
      merged: false;
      approved: true;
      repo: string;
      number: number;
      url: string;
      headSha: string;
      approvedAt: string;
      expiresAt: string;
      /**
       * The base moved since the PR's checks ran: MindBlown updated the PR
       * branch from its base instead of merging, and merges once the checks
       * on the new head pass (BASE_MOVED_NOTE). `headSha` is the head the
       * update started from.
       */
      baseUpdated?: true;
    }
  | ({ merged: false; approved?: false } & MergeRefusal);

/** prs_waiting: one open PR a person has to act on. */
export interface PrWaiting {
  mapId: string;
  mapName: string;
  /** The map is archived (on hold) — only a read naming that map lists it. */
  mapArchived?: boolean;
  nodeId: string;
  ticket: string;
  repo: string;
  number: number;
  url: string | null;
  title: string | null;
  ci: PrCiResult | 'unknown';
  waits: string;
  /** The newest merge-risk review of this PR (#740), whichever head it was for; null = none. */
  risk?: Pick<PrRisk, 'tier' | 'reasons' | 'headSha'> | null;
  /** A standing "merge when CI passes" (who, when, which head): it waits on CI, not on a person. */
  approval?: PrMergeApproval | null;
  /** On hold for a note to the agent (waits = NOTE_HOLD_WAIT): no merge until the fleet's new commit. */
  hold?: MergeRefusal | null;
  /** Since when it waits: the fleet's phase start, else the PR's last activity MindBlown saw. */
  since: string | null;
  /** The reader may merge it (a person with edit on the map, on its trusted list); absent = not known. */
  canMerge?: boolean;
}

export interface PrsWaitingList {
  items: PrWaiting[];
  now: string;
}

/** The fleet labels (core ticketPhase) that mean a person has to act on the PR. */
export const WAITS_ON_PERSON = ['Needs a human merge', 'No CI', 'CI red', 'Merge conflict'] as const;

export function waitsOnPerson(label: string | null | undefined): boolean {
  return !!label && (WAITS_ON_PERSON as readonly string[]).includes(label);
}

export function ciResult(checks: Array<{ state: PrCheckState }>): PrCiResult {
  if (checks.length === 0) return 'none';
  if (checks.some((c) => c.state === 'failure')) return 'failure';
  if (checks.some((c) => c.state === 'pending')) return 'pending';
  return 'success';
}

/** A webhook snapshot's roll-up (`checks.state`: success | failure | skipped | cancelled | null …) in the same words. */
export function snapshotCi(state: string | null | undefined): PrCiResult {
  if (state == null) return 'none';
  if (state === 'success' || state === 'neutral' || state === 'skipped') return 'success';
  if (state === 'pending' || state === 'queued' || state === 'in_progress') return 'pending';
  return 'failure';
}

/** How long after a push "no checks" still means CI has not started yet — the fleet worker's grace, too. */
export const NO_CI_GRACE_MS = 10 * 60 * 1000;

/**
 * Why a PR without a fleet phase waits — the same labels ticketPhase uses; null = it waits on CI, not a person.
 * No checks within NO_CI_GRACE_MS of `headSince` (the head's push) waits on CI too: it has not started yet (#750).
 */
export function waitLabel(
  pr: { draft?: boolean; mergeable: boolean | null; headSince?: string | null },
  ci: PrCiResult,
  now: Date = new Date(),
): string | null {
  if (pr.draft) return null;
  if (pr.mergeable === false) return 'Merge conflict';
  if (ci === 'failure') return 'CI red';
  if (ci === 'none') {
    const pushed = pr.headSince ? Date.parse(pr.headSince) : NaN;
    return !Number.isNaN(pushed) && now.getTime() - pushed < NO_CI_GRACE_MS ? null : 'No CI';
  }
  if (ci === 'pending') return null;
  return 'Needs a human merge';
}

/**
 * The ticket's open notes to the agent and when the PR's head was pushed
 * (the mirror's push time; the commit date where no push time is known) —
 * the server reads both (services/noteHold.ts). Absent = no note on the
 * ticket, or not the fleet's PR.
 */
export interface NoteHoldInput {
  notes: PendingNote[];
  headAt: string | null;
}

/** NOTE_PENDING when a note's pickup (or writing) is after the head's push (core noteHold.ts pendingNote), else null. */
export function noteRefusal(hold: NoteHoldInput | null | undefined): MergeRefusal | null {
  const note = hold ? pendingNote(hold.notes, hold.headAt) : null;
  if (!note || !hold) return null;
  const ids = holdingNotes(hold.notes, hold.headAt).flatMap((n) => (n.id ? [n.id] : []));
  return { code: 'NOTE_PENDING', message: noteHoldMessage(note), ...(ids.length ? { noteIds: ids } : {}) };
}

/**
 * Why this PR must not merge now, or null. No force: every refusal names
 * what has to change first. No CI at all is not a refusal — that is the
 * "No CI, merge it by hand" case a person is asked to decide. A note to the
 * agent newer than the head holds it (NOTE_PENDING) until a commit is
 * pushed after the note.
 */
export function mergeRefusal(
  pr: { state: 'open' | 'closed'; merged: boolean; draft: boolean; headSha: string; mergeable: boolean | null; number: number },
  checks: PrCheck[],
  expectedHeadSha: string,
  hold?: NoteHoldInput | null,
): MergeRefusal | null {
  if (pr.merged) return { code: 'NOT_OPEN', message: `PR #${pr.number} is already merged.` };
  if (pr.state !== 'open') return { code: 'NOT_OPEN', message: `PR #${pr.number} is closed.` };
  if (pr.draft) return { code: 'DRAFT', message: `PR #${pr.number} is a draft — mark it ready first.` };
  if (!expectedHeadSha || !pr.headSha.toLowerCase().startsWith(expectedHeadSha.toLowerCase()) || expectedHeadSha.length < 7) {
    return {
      code: 'HEAD_MOVED',
      message: `PR #${pr.number}'s head is now ${pr.headSha.slice(0, 10)}, not ${expectedHeadSha.slice(0, 10) || '(none given)'} — someone pushed since you read it. Read pr_summary again and decide on what is there now.`,
    };
  }
  const held = noteRefusal(hold);
  if (held) return held;
  if (pr.mergeable === false) return { code: 'CONFLICTS', message: `PR #${pr.number} has merge conflicts with its base — they must be resolved first.` };
  if (pr.mergeable === null) return { code: 'MERGEABLE_UNKNOWN', message: `The forge is still working out whether PR #${pr.number} merges cleanly — try again in a minute.` };
  const failed = checks.filter((c) => c.state === 'failure');
  if (failed.length > 0) return { code: 'CI_FAILED', message: `CI failed on PR #${pr.number}: ${failed.map((c) => c.name).join(', ')}.` };
  const running = checks.filter((c) => c.state === 'pending');
  if (running.length > 0) return { code: 'CI_RUNNING', message: `CI is still running on PR #${pr.number}: ${running.map((c) => c.name).join(', ')}. Wait for it to finish.` };
  return null;
}

/**
 * Why a PR must not be approved to merge when CI passes, or null. The
 * refusals of a merge, except CI still running and the forge not yet knowing
 * whether it merges cleanly — those are what the approval waits for. A
 * conflict refuses: its fix changes the code, so the person must look again.
 * No checks at all on a head pushed more than NO_CI_GRACE_MS ago refuses too:
 * that is the "No CI, merge it by hand" case, decided with a normal merge.
 * Within the grace (or when the push time is not known) it is approvable — CI
 * may not have started yet; the approval itself never merges without CI.
 */
export function approvalRefusal(
  pr: { state: 'open' | 'closed'; merged: boolean; draft: boolean; headSha: string; mergeable: boolean | null; number: number },
  checks: PrCheck[],
  expectedHeadSha: string,
  headSince?: string | null,
  now: Date = new Date(),
  hold?: NoteHoldInput | null,
): MergeRefusal | null {
  const no = mergeRefusal({ ...pr, mergeable: pr.mergeable ?? true }, checks.filter((c) => c.state !== 'pending'), expectedHeadSha, hold);
  if (no) return no;
  const pushed = headSince ? Date.parse(headSince) : NaN;
  if (checks.length === 0 && !Number.isNaN(pushed) && now.getTime() - pushed >= NO_CI_GRACE_MS) {
    return {
      code: 'NO_CI',
      message: `No CI ran on PR #${pr.number}'s head — there is nothing to wait for. If it should merge without CI, merge it by hand.`,
    };
  }
  return null;
}
