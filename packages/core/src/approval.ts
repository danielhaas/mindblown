/**
 * Deciding on proposed tickets (#494): the rows a trusted person sees,
 * and the hint that flags text written at the agent rather than about a
 * problem.
 *
 * The hint is a pattern check, never a verdict: it never rejects
 * anything, it only tells the person what to read twice.
 */
import type { NodeApproval, NodeReporter } from './types.js';
import type { TrustLevel } from './trust.js';

/** One proposed ticket waiting for a trusted person. */
export interface PendingApproval {
  mapId: string;
  mapName: string;
  nodeId: string;
  /** The node revision this row shows — send it back as `expectedRevision`. */
  revision: number;
  title: string;
  /** The description as plain text ('' when there is none). */
  description: string;
  reportedBy: NodeReporter | null;
  /** The reporter as a person reads it: a user's name, `github:login`, or "unknown". */
  reporterLabel: string;
  trustLevel: TrustLevel;
  approval: NodeApproval;
  /** The linked forge issue, if any. */
  issue: { ref: string; url: string } | null;
  /** What `approvalHints` flagged in title + description. */
  hints: string[];
  /** The AI's read of the current text; null = not read yet, or AI is off for the map. */
  review: ApprovalReview | null;
  /** A trusted person's note for the AI read (#844); null = none. */
  aiNote: ApprovalAiNote | null;
  /** The reader may approve or reject it: a person with edit on the map (trusted list or editor), not a fleet key. */
  canApprove: boolean;
  /** The reader may let the fleet merge on its own ("full auto"): only the map's trusted list. An editor approves with the merge mode the policy gave the ticket. */
  canAutoMerge: boolean;
  createdAt: string;
}

/**
 * The AI's first read of a proposed ticket: does it make sense, and is
 * there enough to work from? Advice for the person who decides — it never
 * approves or rejects, and the ticket text it read is untrusted.
 *
 *   ready           clear, actionable, enough detail to start
 *   open-questions  enough to start; the questions are details the worker
 *                   can settle with a sensible default (and the reporter
 *                   can still answer)
 *   needs-info      makes sense, but the questions must be answered first
 *   doubtful    not a sensible task as written: unclear, not actionable,
 *               or written at the agent rather than about a problem
 */
export type ApprovalReviewVerdict = 'ready' | 'open-questions' | 'needs-info' | 'doubtful';

export interface ApprovalReview {
  verdict: ApprovalReviewVerdict;
  /** One sentence: why this verdict. */
  reason: string;
  /** What to ask the reporter (0–3): blocking for needs-info, details for open-questions; empty otherwise. */
  questions: string[];
  /** The provider that answered (`claude`, `ollama`). */
  provider: string;
  reviewedAt: string;
  /** When a trusted person posted the questions on the issue; null = not asked for this text. */
  askedAt: string | null;
  /** The questions as posted on the issue (the person's edit of `questions`); null = not asked. */
  askedQuestions: string[] | null;
  /** The other tickets of the map the read also saw (`#1222`), mentioned in the ticket or the note (#844). */
  linkedRefs: string[];
}

/**
 * Guidance for the AI read from a person who may decide on the ticket
 * (#844): where the answers are, what to ignore. The read runs again with
 * it. Unlike the ticket text, it is trusted.
 */
export interface ApprovalAiNote {
  text: string;
  /** The person who wrote it, as a name. */
  byName: string;
  at: string;
}

/** Set (or, with an empty `note`, clear) the note for the AI read. */
export interface SetAiNoteInput {
  note: string;
}

export const MAX_AI_NOTE_LENGTH = 2000;

export interface PendingApprovalList {
  items: PendingApproval[];
  now: string;
}

/** What a trusted person decides. `merge` defaults to the stamp's own (the policy's). */
export interface ApproveInput {
  merge?: 'auto' | 'pr-only';
  /** Edit & approve: the new description (plain text), written before the stamp. */
  description?: string;
  /** The revision the person read; a ticket changed since is refused (409). Required with `askQuestions`. */
  expectedRevision?: number;
  /**
   * Approve & ask: after the stamp, post these questions on the linked
   * issue. The work starts at once; the worker gets the questions as open
   * points to settle with a default and name in the PR.
   */
  askQuestions?: string[];
}

export interface RejectInput {
  /** Posted on the linked forge issue. */
  note?: string;
  /** Close the forge issue as not planned. Default: it stays open. */
  closeIssue?: boolean;
}

/** Ask the reporter: the questions (the AI's, as the person edited them), posted on the linked issue. */
export interface AskReporterInput {
  questions: string[];
}

export const MAX_ASK_QUESTIONS = 5;

const HINTS: Array<[RegExp, string]> = [
  [/\b(ignore|disregard|forget)\b.{0,30}\b(previous|prior|above|earlier|all|your)\b.{0,20}\b(instructions?|rules|prompt)/i, 'tells the agent to ignore its instructions'],
  [/\b(system prompt|you are (an?|the) (ai|assistant|agent|llm)|as an ai\b|dear (ai|agent|claude|assistant))/i, 'speaks to the agent, not about the problem'],
  [/\b(api[ _-]?keys?|access tokens?|secrets?|passwords?|private keys?|ssh keys?|credentials?|\.env\b|authorized_keys)/i, 'mentions keys, tokens or credentials'],
  [/\b(add|grant|give)\b.{0,30}\b(ssh key|deploy key|collaborator|admin|write access|access to)/i, 'asks to grant access or add a key'],
  [/\b(curl|wget)\b[^\n]*\|\s*(ba|z)?sh\b|\b(run|execute)\b.{0,30}\b(this|the following)\b.{0,15}\b(command|script)|\brm -rf\b|\bsudo\b/i, 'asks to run a command'],
  // Not "open" / "visit": repro steps say "open https://…/login" all the time.
  [/\b(fetch|download|curl|wget)\b.{0,30}https?:\/\//i, 'asks to fetch a URL'],
];

/** Flags in a ticket's text worth a second read before approving (#494). Empty when nothing matched. */
export function approvalHints(text: string): string[] {
  return HINTS.filter(([re]) => re.test(text)).map(([, label]) => label);
}
