/**
 * Approval routes (#494) — the "Waiting for approval" rows on the Fleet
 * tab and the phone, and `list_pending_approvals` for agents.
 *
 *   GET  /api/approvals                              — every map the reader can view
 *   GET  /api/maps/:id/approvals                     — one map
 *   GET  /api/fleets/:id/approvals                   — a fleet's maps the reader can view
 *        ?productId= on the two above (Products 3/7)  — only that product's maps (404 for a product the reader can't see)
 *   POST /api/maps/:id/nodes/:nodeId/approve         — { merge?, description?, expectedRevision?, askQuestions? }
 *   POST /api/maps/:id/nodes/:nodeId/reject          — { note?, closeIssue? }
 *   POST /api/maps/:id/nodes/:nodeId/ask-reporter    — { questions, expectedRevision? } → comment on the issue
 *   PUT  /api/maps/:id/nodes/:nodeId/ai-note         — { note } a note for the AI read ("" removes it), read again at once (#844)
 *
 * Reads need view; each row says whether the reader may decide. A decision
 * needs edit (or admin) on the map — the trusted list's people and every
 * editor — and is refused to a fleet key (services/approvals.ts). It also needs a web session (#606):
 * an agent must read the reporter's untrusted text to decide, and that
 * text can talk to it — so an API key or agent token gets 403
 * APPROVAL_NEEDS_SESSION before anything is read or written.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ApproveInput, AskReporterInput, RejectInput, SetAiNoteInput } from '@mindblown/core';
import { approveTicket, askReporter, listPendingApprovals, rejectTicket, setApprovalAiNote } from '../services/approvals.js';
import { reviewNow } from '../services/approvalReview.js';
import type { ApprovalError, ApprovalOutcome } from '../services/approvals.js';
import * as nodeDb from '../db/nodes.js';
import { guardMapRoutes } from '../lib/mapAccess.js';
import { isAgentRequest } from '../auth.js';
import { broadcast } from '../ws.js';

const fail = (reply: FastifyReply, e: ApprovalError) => reply.status(e.status).send({ error: { code: e.code, message: e.message } });

function unauthorized(reply: FastifyReply) {
  return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
}

function needsSession(reply: FastifyReply) {
  return reply.status(403).send({
    error: { code: 'APPROVAL_NEEDS_SESSION', message: 'Approving and rejecting need a web session, not an API key — use the Approvals page (/?approvals).' },
  });
}

/**
 * Tell open clients (and the Slack channels showing the ticket); the body both surfaces return. An edited description
 * is not pushed to the forge: the issue body is the reporter's text, and
 * the edit is the approver's brief for the fleet.
 */
export function announceApproval(out: ApprovalOutcome) {
  broadcast(out.node.mapId, { type: 'node:updated', nodeId: out.node.id, fields: out.changedFields, node: out.node });
  // The approvals list refetches on asks:updated — the row leaves it.
  broadcast(out.node.mapId, { type: 'asks:updated', kind: 'approval', nodeId: out.node.id });
  // Team channels that show the ticket with Approve / Reject (#714) say who decided. Loaded on use, like webhooks.ts.
  void import('../services/slackChannel.js').then((m) => m.slackChannelDecided(out.node)).catch(() => {});
  return { approval: out.node.approval, writes: out.writes, ok: out.writes.every((w) => w.done) };
}

function sendOutcome(reply: FastifyReply, out: ApprovalOutcome | ApprovalError) {
  return 'status' in out ? fail(reply, out) : reply.send(announceApproval(out));
}

type ProductQuery = { productId?: string };

/** `?productId=` (Products 3/7): only that product's maps the reader can view. */
function productScope(q: ProductQuery | undefined): { productId?: string } {
  const id = typeof q?.productId === 'string' ? q.productId.trim() : '';
  return id ? { productId: id } : {};
}

export async function approvalsRoutes(app: FastifyInstance): Promise<void> {
  // View on the map for the list, edit for a decision, :nodeId on that map (#403).
  guardMapRoutes(app, { nodeMapId: nodeDb.getNodeMapId });

  app.get<{ Querystring: ProductQuery }>('/api/approvals', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const out = await listPendingApprovals(req.userId, productScope(req.query));
    return 'status' in out ? fail(reply, out) : reply.send(out);
  });

  app.get<{ Params: { id: string } }>('/api/maps/:id/approvals', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const out = await listPendingApprovals(req.userId, { mapId: req.params.id });
    return 'status' in out ? fail(reply, out) : reply.send(out);
  });

  app.get<{ Params: { id: string }; Querystring: ProductQuery }>('/api/fleets/:id/approvals', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const out = await listPendingApprovals(req.userId, { fleetId: req.params.id, ...productScope(req.query) });
    return 'status' in out ? fail(reply, out) : reply.send(out);
  });

  app.post<{ Params: { id: string; nodeId: string }; Body: ApproveInput }>('/api/maps/:id/nodes/:nodeId/approve', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    if (isAgentRequest(req)) return needsSession(reply);
    const body = (req.body ?? {}) as ApproveInput;
    return sendOutcome(reply, await approveTicket(req.userId, req.params.id, req.params.nodeId, {
        merge: body.merge,
        description: body.description,
        expectedRevision: body.expectedRevision,
        askQuestions: body.askQuestions,
      }));
  });

  app.post<{ Params: { id: string; nodeId: string }; Body: AskReporterInput & { expectedRevision?: number } }>('/api/maps/:id/nodes/:nodeId/ask-reporter', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    if (isAgentRequest(req)) return needsSession(reply);
    const body = (req.body ?? {}) as AskReporterInput & { expectedRevision?: number };
    const out = await askReporter(req.userId, req.params.id, req.params.nodeId, { questions: body.questions, expectedRevision: body.expectedRevision });
    if ('status' in out) return fail(reply, out);
    // The ticket stays proposed; the cards refetch to show "asked".
    broadcast(out.node.mapId, { type: 'asks:updated', kind: 'approval', nodeId: out.node.id });
    return reply.send({ approval: out.node.approval, writes: out.writes, ok: out.writes.every((w) => w.done) });
  });

  // A note for the AI read (#844): trusted guidance, so the same rights as a decision and a web session.
  // The read runs again in the background; the cards refetch on asks:updated when it lands.
  app.put<{ Params: { id: string; nodeId: string }; Body: SetAiNoteInput }>('/api/maps/:id/nodes/:nodeId/ai-note', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    if (isAgentRequest(req)) return needsSession(reply);
    const out = await setApprovalAiNote(req.userId, req.params.id, req.params.nodeId, (req.body ?? {}) as SetAiNoteInput);
    if ('status' in out) return fail(reply, out);
    const { mapId, id: nodeId } = out.node;
    broadcast(mapId, { type: 'asks:updated', kind: 'approval', nodeId });
    void reviewNow(nodeId)
      .then((read) => {
        if (read) broadcast(mapId, { type: 'asks:updated', kind: 'approval', nodeId });
      })
      .catch(() => {});
    return reply.send({ aiNote: out.aiNote });
  });

  app.post<{ Params: { id: string; nodeId: string }; Body: RejectInput }>('/api/maps/:id/nodes/:nodeId/reject', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    if (isAgentRequest(req)) return needsSession(reply);
    const body = (req.body ?? {}) as RejectInput;
    return sendOutcome(reply, await rejectTicket(req.userId, req.params.id, req.params.nodeId, { note: body.note, closeIssue: body.closeIssue === true }));
  });
}
