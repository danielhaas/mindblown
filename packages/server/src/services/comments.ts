/**
 * Comment rules shared by the REST routes and the in-app chat backend —
 * mostly for the fleet note (claude-fleet#92): a person's note to the agent
 * running a ticket. The worker polls `?kind=fleet-note&since=<claim time>`,
 * hands each note to its agent and marks it delivered.
 */
import { isCommentKind, type CommentKind, type NodeComment } from '@mindblown/core';
import * as commentDb from '../db/comments.js';
import * as permDb from '../db/permissions.js';
import { recordEvent } from '../db/events.js';

export interface CommentError {
  status: 400 | 404 | 409;
  code: 'VALIDATION_ERROR' | 'COMMENT_NOT_FOUND' | 'NOT_A_FLEET_NOTE' | 'ALREADY_WITHDRAWN';
  message: string;
}

const invalid = (message: string): CommentError => ({ status: 400, code: 'VALIDATION_ERROR', message });

/** A comment kind from a request — absent means 'comment'. */
export function parseCommentKind(v: unknown): CommentKind | CommentError {
  if (v === undefined || v === null || v === '') return 'comment';
  return isCommentKind(v) ? v : invalid(`kind must be 'comment' or 'fleet-note'`);
}

function parseInstant(v: unknown, field: string): Date | CommentError {
  const d = typeof v === 'string' ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d : invalid(`${field} must be an ISO 8601 timestamp`);
}

/** The list filter from `?kind=&since=`. */
export function parseCommentFilter(q: { kind?: unknown; since?: unknown }): commentDb.ListCommentsFilter | CommentError {
  const filter: commentDb.ListCommentsFilter = {};
  if (q.kind !== undefined && q.kind !== '') {
    if (!isCommentKind(q.kind)) return invalid(`kind must be 'comment' or 'fleet-note'`);
    filter.kind = q.kind;
  }
  if (q.since !== undefined && q.since !== '') {
    const since = parseInstant(q.since, 'since');
    if ('status' in since) return since;
    filter.since = since;
  }
  return filter;
}

export function isCommentError(v: unknown): v is CommentError {
  return typeof v === 'object' && v !== null && 'status' in v && 'code' in v && 'message' in v;
}

/**
 * The worker picked a fleet note up. `deliveredAt` defaults to now, and is
 * kept between the note's writing and now: it is the acking worker's clock,
 * and the merge hold runs from it (core noteHoldsFrom). Marking an already
 * delivered note again keeps the first time — the card says when the agent
 * got it, and a retried request must not move that.
 */
export async function ackFleetNote(
  nodeId: string,
  commentId: string,
  deliveredAt?: unknown,
): Promise<NonNullable<Awaited<ReturnType<typeof commentDb.getComment>>> | CommentError> {
  let at = new Date();
  if (deliveredAt !== undefined && deliveredAt !== null && deliveredAt !== true) {
    const parsed = parseInstant(deliveredAt, 'deliveredAt');
    if ('status' in parsed) return parsed;
    at = parsed;
  }
  const existing = await commentDb.getComment(commentId);
  if (!existing || existing.nodeId !== nodeId) {
    return { status: 404, code: 'COMMENT_NOT_FOUND', message: `Comment ${commentId} not found on this node` };
  }
  if (existing.kind !== 'fleet-note') {
    return { status: 409, code: 'NOT_A_FLEET_NOTE', message: 'Only a fleet note can be marked delivered' };
  }
  if (existing.deliveredAt) return existing;
  const now = Date.now();
  const clamped = new Date(Math.min(Math.max(at.getTime(), existing.createdAt.getTime()), Math.max(now, existing.createdAt.getTime())));
  return (await commentDb.markCommentDelivered(commentId, clamped)) ?? existing;
}

/**
 * Withdraw a note to the agent (a person with edit — the route's guard): it
 * no longer holds the ticket's PR from a merge (core noteHold.ts) and is not
 * handed to the agent. Recorded in the ticket's history. Withdrawing a
 * withdrawn note again keeps the first withdrawal.
 */
export async function withdrawFleetNote(
  mapId: string,
  nodeId: string,
  commentId: string,
  userId: string,
): Promise<NonNullable<Awaited<ReturnType<typeof commentDb.getComment>>> | CommentError> {
  const existing = await commentDb.getComment(commentId);
  if (!existing || existing.nodeId !== nodeId) {
    return { status: 404, code: 'COMMENT_NOT_FOUND', message: `Comment ${commentId} not found on this node` };
  }
  if (existing.kind !== 'fleet-note') {
    return { status: 409, code: 'NOT_A_FLEET_NOTE', message: 'Only a note to the agent can be withdrawn' };
  }
  if (existing.withdrawnAt) return existing;
  const row = await commentDb.withdrawComment(commentId, userId);
  if (!row) return (await commentDb.getComment(commentId)) ?? existing;
  const text = existing.text.length > 200 ? `${existing.text.slice(0, 200)}…` : existing.text;
  await recordEvent({ mapId, nodeId, userId, eventType: 'node.field_changed', fieldName: 'noteToAgent', oldValue: text, newValue: 'withdrawn' });
  return row;
}

type CommentRow = {
  id: string;
  nodeId: string;
  userId: string;
  userName?: string | null;
  text: string;
  kind: string;
  deliveredAt: Date | null;
  withdrawnAt?: Date | null;
  withdrawnBy?: string | null;
  createdAt: Date;
  updatedAt: Date;
};

/** A DB row as the API shape (what JSON serialisation of the route's reply gives). */
export function toNodeComment(row: CommentRow): NodeComment {
  return {
    id: row.id,
    nodeId: row.nodeId,
    userId: row.userId,
    ...(row.userName !== undefined ? { userName: row.userName } : {}),
    text: row.text,
    kind: isCommentKind(row.kind) ? row.kind : 'comment',
    deliveredAt: row.deliveredAt ? row.deliveredAt.toISOString() : null,
    ...(row.withdrawnAt !== undefined ? { withdrawnAt: row.withdrawnAt ? row.withdrawnAt.toISOString() : null } : {}),
    ...(row.withdrawnBy !== undefined ? { withdrawnBy: row.withdrawnBy ?? null } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** The line that stands in for the comments an agent is not shown. */
export function readersHiddenLine(n: number): string {
  return `${n} comment${n === 1 ? '' : 's'} from readers ${n === 1 ? 'is' : 'are'} not shown to agents; a person with edit can quote what matters.`;
}

/** Id of the stand-in line — not a comment row, nothing to ack or edit. */
export const READERS_HIDDEN_ID = 'readers-hidden';

type ListedRow = Awaited<ReturnType<typeof commentDb.listComments>>[number];

/**
 * A node's comments as an agent may read them — the one rule for every
 * agent-facing comment read (the worker's ticket fetch, the MCP comment
 * tools, the in-app chat). Anyone with view on a map can comment on a
 * proposal, and an accepted proposal is a ticket the fleet pulls: a
 * reader's comment would steer the agent past the approval gate (#492).
 * So comments whose author is below edit on the map NOW are left out and
 * replaced by one line with their count. People see every comment (the
 * plain list). Fleet notes need edit to write; a poll for them gets no
 * stand-in line, since the worker acks every note it lists.
 */
export async function listCommentsForAgent(
  mapId: string,
  nodeId: string,
  filter: commentDb.ListCommentsFilter = {},
): Promise<ListedRow[]> {
  // A withdrawn note to the agent is not for the agent any more.
  const rows = (await commentDb.listComments(nodeId, filter)).filter((r) => !(r.kind === 'fleet-note' && r.withdrawnAt));
  const trusted = new Map<string, boolean>();
  for (const userId of new Set(rows.map((r) => r.userId))) {
    trusted.set(userId, permDb.hasPermission(await permDb.getPermission(mapId, userId), 'edit'));
  }
  const shown = rows.filter((r) => trusted.get(r.userId));
  const hidden = rows.length - shown.length;
  if (hidden === 0 || filter.kind === 'fleet-note') return shown;
  const at = rows[rows.length - 1].createdAt;
  return [
    ...shown,
    {
      id: READERS_HIDDEN_ID,
      nodeId,
      userId: '',
      text: readersHiddenLine(hidden),
      kind: 'comment',
      deliveredAt: null,
      withdrawnAt: null,
      withdrawnBy: null,
      createdAt: at,
      updatedAt: at,
      userName: 'MindBlown',
      userEmail: '',
    },
  ];
}
