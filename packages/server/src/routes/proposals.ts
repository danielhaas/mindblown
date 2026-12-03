/**
 * Proposal routes (Contributions 1/5; services/proposals.ts).
 *
 *   GET    /api/proposals                            — waiting proposals on every map the reader can view, with canDecide
 *   GET    /api/maps/:id/proposals                   — every proposal on the map        (view)
 *   GET    /api/maps/:id/proposals/:nodeId           — one, with its comments           (view)
 *   POST   /api/maps/:id/proposals                   — { kind, title, description?, anchor? } (view)
 *   POST   /api/maps/:id/proposals/draft             — { kind, text, anchor?, answers? } → AI draft + what exists (view)
 *   POST   /api/maps/:id/proposals/plus-one          — { nodeId, comment? } +1 an open ticket or proposal (view)
 *   POST   /api/maps/:id/proposals/:nodeId/comments  — { text }                         (view)
 *   POST   /api/maps/:id/proposals/:nodeId/support   — +1                               (view)
 *   DELETE /api/maps/:id/proposals/:nodeId/support   — take the +1 back                 (view)
 *   GET    /api/maps/:id/proposals/:nodeId/merge-targets — the "Merge into…" picker     (edit)
 *   POST   /api/maps/:id/proposals/:nodeId/decide    — { decision, reason?, mergedInto? } (edit)
 *   POST   /api/maps/:id/proposals/decide-batch      — { nodeIds, decision: merge|decline|spam, reason?, mergedInto? } (edit)
 *
 * Abuse controls live in the service, so every path gets them: 429 over
 * the per-person rate limit, 409 SELF_SUPPORT / DECIDED / DUPLICATE_PROPOSAL,
 * 400 UNCLEAR_REQUEST for junk; spam is 404 to everyone but editors and the proposer.
 *
 * View on the map is enough to take part; deciding needs edit. Accepting
 * lets the proposer's text through to the fleet, so — like approving a
 * ticket (#606) — it needs a web session: an API key or agent token gets
 * 403 APPROVAL_NEEDS_SESSION. Merging into a ticket and declining let
 * nothing run, so an agent with edit may do those.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { DecideProposalInput, DecideProposalsInput, ProposalDraftInput, ProposalPlusOneInput, ProposeInput } from '@mindblown/core';
import { draftProposal } from '../services/proposalIntake.js';
import * as nodeDb from '../db/nodes.js';
import { guardMapRoutes } from '../lib/mapAccess.js';
import { isAgentRequest } from '../auth.js';
import {
  commentOnProposal,
  decideProposal,
  decideProposals,
  getProposal,
  listOpenProposals,
  listProposals,
  mergeTargets,
  plusOne,
  propose,
  supportProposal,
  type ProposalError,
} from '../services/proposals.js';

const VIEW = { config: { mapAccess: 'view' as const } };
const EDIT = { config: { mapAccess: 'edit' as const } };

type MapParams = { Params: { id: string } };
type ProposalParams = { Params: { id: string; nodeId: string } };

const fail = (reply: FastifyReply, e: ProposalError) => reply.status(e.status).send({ error: { code: e.code, message: e.message } });

function unauthorized(reply: FastifyReply) {
  return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
}

export async function proposalRoutes(app: FastifyInstance): Promise<void> {
  guardMapRoutes(app, { nodeMapId: nodeDb.getNodeMapId });

  // The decider's inbox (Contributions 4/5): across maps, each map's own view check inside.
  app.get('/api/proposals', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    return reply.send({ items: await listOpenProposals(req.userId) });
  });

  app.get<ProposalParams>('/api/maps/:id/proposals/:nodeId/merge-targets', EDIT, async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const out = await mergeTargets(req.params.id, req.params.nodeId);
    return 'code' in out ? fail(reply, out) : reply.send({ items: out });
  });

  app.get<MapParams>('/api/maps/:id/proposals', VIEW, async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    return reply.send({ items: await listProposals(req.params.id, req.userId) });
  });

  app.get<ProposalParams>('/api/maps/:id/proposals/:nodeId', VIEW, async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const out = await getProposal(req.params.id, req.params.nodeId, req.userId);
    return 'code' in out ? fail(reply, out) : reply.send(out);
  });

  app.post<MapParams & { Body: ProposeInput }>('/api/maps/:id/proposals', VIEW, async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const out = await propose(req.params.id, req.userId, (req.body ?? {}) as ProposeInput);
    return 'code' in out ? fail(reply, out) : reply.status(201).send(out);
  });

  // "Suggest a change" / "Suggest an idea" (Contributions 2/5): the AI step — nothing is written.
  app.post<MapParams & { Body: ProposalDraftInput }>('/api/maps/:id/proposals/draft', VIEW, async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const out = await draftProposal(req.params.id, req.userId, (req.body ?? {}) as ProposalDraftInput);
    return 'code' in out ? fail(reply, out) : reply.send(out);
  });

  // "+1 instead": back an existing open ticket or proposal rather than file a duplicate.
  app.post<MapParams & { Body: ProposalPlusOneInput }>('/api/maps/:id/proposals/plus-one', VIEW, async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const out = await plusOne(req.params.id, req.userId, (req.body ?? {}) as ProposalPlusOneInput);
    return 'code' in out ? fail(reply, out) : reply.send(out);
  });

  app.post<ProposalParams & { Body: { text?: unknown } }>('/api/maps/:id/proposals/:nodeId/comments', VIEW, async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const out = await commentOnProposal(req.params.id, req.params.nodeId, req.userId, (req.body ?? {}).text);
    return 'code' in out ? fail(reply, out) : reply.status(201).send(out);
  });

  app.post<ProposalParams>('/api/maps/:id/proposals/:nodeId/support', VIEW, async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const out = await supportProposal(req.params.id, req.params.nodeId, req.userId, true);
    return 'code' in out ? fail(reply, out) : reply.send(out);
  });

  app.delete<ProposalParams>('/api/maps/:id/proposals/:nodeId/support', VIEW, async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const out = await supportProposal(req.params.id, req.params.nodeId, req.userId, false);
    return 'code' in out ? fail(reply, out) : reply.send(out);
  });

  // Batch (Approvals: select several; "Merge all similar"): merge, decline or spam — accept goes one by one.
  app.post<MapParams & { Body: DecideProposalsInput }>('/api/maps/:id/proposals/decide-batch', EDIT, async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const out = await decideProposals(req.params.id, req.userId, (req.body ?? {}) as DecideProposalsInput);
    return 'code' in out ? fail(reply, out) : reply.send(out);
  });

  app.post<ProposalParams & { Body: DecideProposalInput }>('/api/maps/:id/proposals/:nodeId/decide', EDIT, async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const input = (req.body ?? {}) as DecideProposalInput;
    if (input.decision === 'accept' && isAgentRequest(req)) {
      return reply.status(403).send({
        error: { code: 'APPROVAL_NEEDS_SESSION', message: 'Accepting a proposal needs a web session, not an API key — use the Approvals page (/?approvals).' },
      });
    }
    const out = await decideProposal(req.params.id, req.params.nodeId, req.userId, {
      decision: input.decision,
      reason: input.reason,
      mergedInto: input.mergedInto,
      note: input.note,
    });
    return 'code' in out ? fail(reply, out) : reply.send(out.proposal);
  });
}
