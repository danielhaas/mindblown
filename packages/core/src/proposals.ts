/**
 * Proposals (Contributions 1/5): input from a reader of the map — "we
 * need to do this differently" (a change, anchored to a wiki paragraph)
 * or "we also need this" (an addition).
 *
 * A proposal is a node in the approval gate's `proposed` state (#492)
 * with the proposer as reporter: it shows on the Approvals page, sends
 * the approval notifications, and the fleet never runs it until someone
 * decides. The extra data — kind, anchor, a decline reason, the ticket it
 * was merged into, supporters (+1) — sits beside the node; comments are
 * the node's plain comments.
 *
 * The stage the proposer sees is derived, never stored: from the
 * approval stamp and the node's (or the merge target's) status.
 */
import type { NodeApproval, NodeComment, NodeReporter, StatusDef } from './types.js';
import { resolveStatusDef } from './statusWorkflow.js';

export type ProposalKind = 'change' | 'addition';
export const PROPOSAL_KINDS: readonly ProposalKind[] = ['change', 'addition'];

/**
 * Where a change proposal points: a wiki page (a markdown file of the
 * repo) and the paragraph as it stands in the file, verbatim — the
 * `{ docPath, quote }` target Wiki 4/5's "This is wrong" uses.
 */
export interface ProposalAnchor {
  docPath: string;
  quote: string;
}

/** Tag on proposal nodes and on the node they are filed under. */
export const PROPOSAL_TAG = 'proposal';
/** The node under the root proposals are filed under (made on first use). */
export const PROPOSALS_PARENT = 'Proposals';

/**
 * proposed → accepted / merged (into #N) / declined → in_progress → done.
 * Accepted and merged move on with the status of the node (merged: the
 * target's) — in_progress once work starts, done once it shipped.
 */
export type ProposalStage = 'proposed' | 'accepted' | 'merged' | 'declined' | 'in_progress' | 'done';

export interface ProposalSupporter {
  userId: string;
  userName: string | null;
  at: string;
}

export interface Proposal {
  nodeId: string;
  mapId: string;
  title: string;
  /** Plain text ('' when there is none). */
  description: string;
  kind: ProposalKind;
  /** A change's wiki paragraph; null for an addition. */
  anchor: ProposalAnchor | null;
  /** The node's reporter — the person who proposed it. */
  proposer: NodeReporter | null;
  proposerName: string | null;
  stage: ProposalStage;
  approval: NodeApproval | null;
  /** Set when declined with a reason. */
  declineReason: string | null;
  /**
   * The ticket it was merged into — `ref` its forge issue ("#42") if it has
   * one; `isProposal` when the target is another proposal (opened in the
   * proposal viewer) rather than a ticket of the plan. Null when not merged.
   */
  mergedInto: { nodeId: string; title: string; ref?: string | null; isProposal?: boolean } | null;
  /** The decider's note on a merge — what happened to the part that did not fit. Null when none. */
  mergeNote?: string | null;
  supporters: ProposalSupporter[];
  commentCount: number;
  createdAt: string;
  /**
   * Done (Contributions 5/5): what changed — the pull requests of the node
   * that shipped it (a merged one: the target's) and the wiki change that
   * credits the proposer. Absent or null until the stage is `done`.
   */
  shipped?: ProposalShipped | null;
}

/** A link to what changed once a proposal shipped. */
export interface ProposalChangeLink {
  label: string;
  url: string;
}

export interface ProposalShipped {
  /** When the ship was seen (and the proposer told); null when the sweep has not run yet. */
  at: string | null;
  changes: ProposalChangeLink[];
  /** The wiki page the docs change credits the proposer on (People page, Onboarding 6/6); null when none. */
  wikiPath?: string | null;
}

/**
 * Where an accepted proposal sits on the plan (it is the same node), or
 * the ticket a merged one went into: its place in the tree, status,
 * version / sprint, who is on it.
 */
export interface ProposalTicket {
  nodeId: string;
  title: string;
  /** The titles above it, below the root, outermost first. */
  path: string[];
  /** The status as the map's workflow labels it; null = none set. */
  status: string | null;
  version: string | null;
  sprint: string | null;
  /** The assignees' names. */
  assignees: string[];
}

/** One proposal with its comments, oldest first. */
export interface ProposalDetail extends Proposal {
  comments: NodeComment[];
  /** Accepted (and on): the ticket it is; merged into a ticket: that ticket. Absent otherwise. */
  ticket?: ProposalTicket | null;
  /** Waiting: who may decide — the map's owner and everyone with edit, by name. */
  deciders?: string[];
}

/** POST /api/maps/:id/proposals */
export interface ProposeInput {
  kind: ProposalKind;
  title: string;
  description?: string;
  /** Required for a change, absent for an addition. */
  anchor?: ProposalAnchor | null;
}

export type ProposalDecision = 'accept' | 'merge' | 'decline';
export const PROPOSAL_DECISIONS: readonly ProposalDecision[] = ['accept', 'merge', 'decline'];

/** POST /api/maps/:id/proposals/:nodeId/decide */
export interface DecideProposalInput {
  decision: ProposalDecision;
  /** decline: why (required). */
  reason?: string;
  /** merge: the ticket on the same map it is folded into (required). */
  mergedInto?: string;
  /** merge: optional — what happens to the part of it the target does not cover. */
  note?: string;
}

export const MAX_PROPOSAL_TITLE = 200;
export const MAX_PROPOSAL_TEXT = 20_000;
export const MAX_PROPOSAL_COMMENT = 5_000;
export const MAX_DECLINE_REASON = 2_000;
const MAX_DOC_PATH = 500;

/** Why a propose body is refused; null = fine. */
export function validateProposeInput(input: unknown): string | null {
  if (!input || typeof input !== 'object') return 'body must be an object';
  const { kind, title, description, anchor } = input as Record<string, unknown>;
  if (!PROPOSAL_KINDS.includes(kind as ProposalKind)) return 'kind must be "change" or "addition"';
  if (typeof title !== 'string' || !title.trim()) return 'title is required';
  if (title.length > MAX_PROPOSAL_TITLE) return `title is at most ${MAX_PROPOSAL_TITLE} characters`;
  if (description != null && typeof description !== 'string') return 'description must be a string';
  if (typeof description === 'string' && description.length > MAX_PROPOSAL_TEXT) return `description is at most ${MAX_PROPOSAL_TEXT} characters`;
  if (kind === 'addition') {
    if (anchor != null) return 'an addition has no anchor — only a change points at a wiki paragraph';
    return null;
  }
  if (!anchor || typeof anchor !== 'object') return 'a change needs an anchor: { docPath, quote }';
  const { docPath, quote } = anchor as Record<string, unknown>;
  if (typeof docPath !== 'string' || !docPath.trim() || docPath.length > MAX_DOC_PATH) return 'anchor.docPath is a repo path';
  if (typeof quote !== 'string' || !quote.trim()) return 'anchor.quote is the paragraph the change is about';
  if (quote.length > MAX_PROPOSAL_TEXT) return `anchor.quote is at most ${MAX_PROPOSAL_TEXT} characters`;
  return null;
}

/** Why a decide body is refused; null = fine. */
export function validateDecideInput(input: unknown): string | null {
  if (!input || typeof input !== 'object') return 'body must be an object';
  const { decision, reason, mergedInto } = input as Record<string, unknown>;
  if (!PROPOSAL_DECISIONS.includes(decision as ProposalDecision)) return 'decision must be "accept", "merge" or "decline"';
  if (reason != null && typeof reason !== 'string') return 'reason must be a string';
  if (typeof reason === 'string' && reason.length > MAX_DECLINE_REASON) return `reason is at most ${MAX_DECLINE_REASON} characters`;
  if (decision === 'decline' && (typeof reason !== 'string' || !reason.trim())) return 'a decline needs a reason';
  if (decision === 'merge' && (typeof mergedInto !== 'string' || !mergedInto)) return 'a merge needs mergedInto: the ticket it is folded into';
  if (decision !== 'merge' && mergedInto != null) return 'mergedInto goes with decision "merge"';
  const { note } = input as Record<string, unknown>;
  if (note != null && typeof note !== 'string') return 'note must be a string';
  if (typeof note === 'string' && note.length > MAX_DECLINE_REASON) return `note is at most ${MAX_DECLINE_REASON} characters`;
  if (decision !== 'merge' && typeof note === 'string' && note.trim()) return 'note goes with decision "merge"';
  return null;
}

/** Why a comment is refused; null = fine. Plain text, links stay as written. */
export function validateProposalComment(text: unknown): string | null {
  if (typeof text !== 'string' || !text.trim()) return 'text is required';
  if (text.length > MAX_PROPOSAL_COMMENT) return `a comment is at most ${MAX_PROPOSAL_COMMENT} characters`;
  return null;
}

type Progress = 'todo' | 'in_progress' | 'done';

function progressOf(status: string | null, workflow: StatusDef[]): Progress {
  const category = resolveStatusDef(workflow, status)?.category;
  if (category === 'done' || status === 'done') return 'done';
  if (category === 'in_progress' || status === 'in_progress') return 'in_progress';
  return 'todo';
}

/**
 * The stage the proposer sees. `target` is the merge target (null when
 * not merged, or when it is gone — then the proposal stays "merged").
 */
export function proposalStage(
  node: { approval: NodeApproval | null; status: string | null },
  mergedInto: string | null,
  target: { status: string | null } | null,
  workflow: StatusDef[],
): ProposalStage {
  const state = node.approval?.state ?? 'proposed';
  if (state === 'proposed') return 'proposed';
  if (state === 'rejected') {
    if (!mergedInto) return 'declined';
    const p = target ? progressOf(target.status, workflow) : 'todo';
    return p === 'todo' ? 'merged' : p;
  }
  const p = progressOf(node.status, workflow);
  return p === 'todo' ? 'accepted' : p;
}

/**
 * A proposal waiting for a decision, as the Approvals page lists it across
 * maps (Contributions 4/5): which map, and whether the reader may decide —
 * the map's owner or anyone with edit, never a fleet key.
 */
export interface OpenProposal extends Proposal {
  mapName: string;
  canDecide: boolean;
}

/** GET /api/proposals */
export interface OpenProposalList {
  items: OpenProposal[];
}

/** One entry of the "Merge into…" picker: an open ticket or proposal on the map. */
export interface ProposalMergeTarget {
  nodeId: string;
  title: string;
  /** A proposal still waiting, or any other open ticket. */
  isProposal: boolean;
  status: string | null;
}

/**
 * The daily mail's one line for a map's waiting proposals (Contributions
 * 4/5): "3 new proposals on Navy, 1 with 4 supporters". New = filed within
 * `newSinceMs` before `now`; older ones still waiting are counted on.
 * The most-supported proposals are named when any has a supporter.
 * Null when nothing waits.
 */
export function proposalDigestLine(
  mapName: string,
  waiting: Array<{ createdAt: string; supporters: number }>,
  now: Date,
  newSinceMs: number = 86_400_000,
): string | null {
  if (waiting.length === 0) return null;
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const fresh = waiting.filter((p) => now.getTime() - Date.parse(p.createdAt) < newSinceMs).length;
  const older = waiting.length - fresh;
  let line =
    fresh === 0
      ? `${plural(older, 'proposal waits', 'proposals wait')} on ${mapName}`
      : `${plural(fresh, 'new proposal', 'new proposals')} on ${mapName}${older > 0 ? ` (${older} older still waiting)` : ''}`;
  const top = Math.max(...waiting.map((p) => p.supporters));
  if (top > 0) {
    const n = waiting.filter((p) => p.supporters === top).length;
    line += `, ${n} with ${plural(top, 'supporter', 'supporters')}`;
  }
  return line;
}

/**
 * Still open — waiting for a decision, or accepted and not done yet.
 * Declined, merged away and done ones are closed (they stay readable).
 */
export function isOpenProposal(p: Pick<Proposal, 'stage'>): boolean {
  return p.stage === 'proposed' || p.stage === 'accepted' || p.stage === 'in_progress';
}

export type ProposalSort = 'newest' | 'supported';

/**
 * The wiki's "Proposals" list (Contributions 3/5): open ones first, then
 * by the chosen order — newest, or most +1s (newest first on a tie).
 */
export function sortProposals<T extends Pick<Proposal, 'stage' | 'createdAt' | 'supporters'>>(items: readonly T[], by: ProposalSort): T[] {
  const time = (p: T) => Date.parse(p.createdAt) || 0;
  return [...items].sort((a, b) => {
    const open = Number(isOpenProposal(b)) - Number(isOpenProposal(a));
    if (open !== 0) return open;
    if (by === 'supported') {
      const s = b.supporters.length - a.supporters.length;
      if (s !== 0) return s;
    }
    return time(b) - time(a);
  });
}

/**
 * The open change proposals anchored to one paragraph of a wiki page —
 * the paragraph's marker ("2 proposals"). The quote is matched as the
 * page renders it; surrounding whitespace does not count.
 */
export function paragraphProposals<T extends Pick<Proposal, 'kind' | 'anchor' | 'stage'>>(items: readonly T[], docPath: string, quote: string): T[] {
  const q = quote.trim();
  if (!q) return [];
  return items.filter((p) => p.kind === 'change' && p.anchor?.docPath === docPath && p.anchor.quote.trim() === q && isOpenProposal(p));
}

/** The marker's text: "1 proposal", "2 proposals". */
export function proposalMarkerLabel(n: number): string {
  return `${n} ${n === 1 ? 'proposal' : 'proposals'}`;
}

// ── Closing the loop (Contributions 5/5) ─────────────────────────

/** A merge target as the reader reads it: "#42", else its title in quotes. */
function mergedName(m: NonNullable<Proposal['mergedInto']>): string {
  return m.ref ?? (m.title ? `“${m.title}”` : 'another ticket');
}

/**
 * The status line of "Your input" (the contributor's view): proposed,
 * accepted, merged into #N, declined: <reason>, in progress, shipped.
 * A merged one says where it went until that ships.
 */
export function proposalStatusLabel(p: Pick<Proposal, 'stage' | 'mergedInto' | 'declineReason'>): string {
  const base: Record<ProposalStage, string> = {
    proposed: 'proposed',
    accepted: 'accepted',
    merged: 'merged',
    declined: 'declined',
    in_progress: 'in progress',
    done: 'shipped',
  };
  if (p.stage === 'declined') return p.declineReason ? `declined: ${p.declineReason}` : 'declined';
  if (p.stage === 'done') return 'shipped';
  if (p.mergedInto) return `merged into ${mergedName(p.mergedInto)}${p.stage === 'merged' ? '' : ` · ${base[p.stage]}`}`;
  return base[p.stage];
}

/**
 * "Your input" (Contributions 5/5): the reader's own proposals, and the
 * ones they +1'd (not their own), newest first.
 */
export function yourInput<T extends Pick<Proposal, 'proposer' | 'supporters' | 'createdAt'>>(items: readonly T[], userId: string): { proposed: T[]; supported: T[] } {
  const newest = (a: T, b: T) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0);
  const mine = (p: T) => p.proposer?.kind === 'user' && p.proposer.userId === userId;
  return {
    proposed: items.filter(mine).sort(newest),
    supported: items.filter((p) => !mine(p) && p.supporters.some((s) => s.userId === userId)).sort(newest),
  };
}

/**
 * "New since your last visit": the reader's own proposals decided
 * (accepted, merged, declined — and on from there) after `since`, by the
 * decision's stamp. Newest decision first.
 */
export function decidedSince<T extends Pick<Proposal, 'proposer' | 'stage' | 'approval'>>(items: readonly T[], userId: string, since: string): T[] {
  const from = Date.parse(since);
  if (!Number.isFinite(from)) return [];
  const at = (p: T) => Date.parse(p.approval?.at ?? '') || 0;
  return items
    .filter((p) => p.proposer?.kind === 'user' && p.proposer.userId === userId && p.stage !== 'proposed' && at(p) > from)
    .sort((a, b) => at(b) - at(a));
}

/** "1 of your ideas was decided", "2 of your ideas were decided". */
export function decidedSinceLine(n: number): string {
  return n === 1 ? '1 of your ideas was decided' : `${n} of your ideas were decided`;
}

/** The wiki link that opens one proposal (`?proposal=` is read by the Wiki tab). */
export function proposalUrl(base: string, mapId: string, nodeId: string): string {
  return `${base.replace(/\/+$/, '')}/?map=${mapId}&view=wiki&proposal=${nodeId}`;
}

/** The credit line a shipped proposal leaves on the wiki page its docs update touches. */
export function proposalCreditLine(name: string, url: string): string {
  const who = name.replace(/[\[\]*_`\n\r]/g, ' ').replace(/\s+/g, ' ').trim() || 'a reader';
  return `_Changed after a suggestion by ${who} — [the proposal](${url})._`;
}

export interface ProposalNotice {
  subject: string;
  /** Plain text; a link on its own line. */
  text: string;
}

/**
 * The proposer's one message on a decision: accepted, merged into #N
 * (their +1 went with it), or declined with the reason.
 */
export function proposalDecisionNotice(p: Pick<Proposal, 'title' | 'stage' | 'mergedInto' | 'declineReason'> & { mergeNote?: string | null }, mapName: string, url: string): ProposalNotice {
  const t = `“${p.title}”`;
  if (p.mergedInto) {
    const note = p.mergeNote?.trim() ? `\n\nWhat about the rest: ${p.mergeNote.trim()}` : '';
    return {
      subject: `${mapName}: your proposal was merged into ${mergedName(p.mergedInto)}`,
      text: `Your proposal ${t} on ${mapName} duplicates ${mergedName(p.mergedInto)} and was merged into it — you count as its supporter there. You'll hear once it ships.${note}\n\n${url}`,
    };
  }
  if (p.stage === 'declined') {
    return {
      subject: `${mapName}: your proposal was declined`,
      text: `Your proposal ${t} on ${mapName} was declined${p.declineReason ? `: ${p.declineReason}` : '.'}\n\n${url}`,
    };
  }
  return {
    subject: `${mapName}: your proposal was accepted`,
    text: `Your proposal ${t} on ${mapName} was accepted — it is on the plan now. You'll hear once it ships.\n\n${url}`,
  };
}

/** The one message on ship — to the proposer, or to someone who +1'd it. */
export function proposalShippedNotice(p: Pick<Proposal, 'title'> & { shipped?: ProposalShipped | null }, mapName: string, url: string, role: 'proposer' | 'supporter'): ProposalNotice {
  const t = `“${p.title}”`;
  const changes = p.shipped?.changes ?? [];
  return {
    subject: `${mapName}: ${role === 'proposer' ? 'your proposal' : 'a proposal you +1’d'} shipped`,
    text: [
      role === 'proposer' ? `Your proposal ${t} on ${mapName} shipped. Thank you!` : `${t} on ${mapName}, which you +1'd, shipped.`,
      ...(changes.length > 0 ? ['', 'What changed:', ...changes.map((c) => `- ${c.label}: ${c.url}`)] : []),
      '',
      url,
    ].join('\n'),
  };
}
