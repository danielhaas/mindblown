/**
 * A person merges a fleet PR through MindBlown (services/prMerge.ts).
 *
 *   GET  /api/maps/:id/nodes/:nodeId/pr        — pr_summary (view)
 *   POST /api/maps/:id/nodes/:nodeId/pr/merge  — merge_pr { expectedHeadSha, method?, whenCiPasses? } (edit; a person on the trusted list)
 *   GET  /api/prs/waiting                      — prs_waiting, every map the reader can view
 *   GET  /api/maps/:id/prs/waiting             — one map
 *   GET  /api/fleets/:id/prs/waiting           — a fleet's maps the reader can view
 *   POST /api/maps/:id/nodes/:nodeId/merge-review — the reviewer's level for a head (#740) { headSha, tier, reasons?, summary? } (edit)
 *   GET  /api/maps/:id/nodes/:nodeId/merge-review — the newest review of the ticket's PR (view)
 *   POST /api/maps/:id/nodes/:nodeId/pr/discuss — Discuss on a PR (Questions 10): { messages } → SSE chat that may
 *                                             propose Merge or Leave it (edit, like a merge). It never merges: Confirm
 *                                             on the page is the merge route (services/prDiscuss.ts)
 *
 * The merge takes a person's API key — Tracer, the voice avatar, calls it
 * with one after the person said yes. A fleet key is refused in the
 * service (users.kind), never by auth source.
 *
 * A refusal (head moved, CI red, conflicts …) is a 409 carrying
 * `{ merged: false, code, message }` so a client reads it like a result.
 * `whenCiPasses: true` while CI runs: 200 `{ merged: false, approved: true,
 * headSha, … }` — approved at that head, merged once CI is green
 * (services/prMergeApprovals.ts) — instead of the CI_RUNNING refusal.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import * as nodeDb from '../db/nodes.js';
import { guardMapRoutes } from '../lib/mapAccess.js';
import { mergePr, prSummary, prsWaiting, type PrMergeError } from '../services/prMerge.js';
import type { MergeMethod } from '@mindblown/integrations';
import { checkReviewInput, getReview, recordReview, type MergeRiskError } from '../services/mergeRisk.js';
import { parseDiscussTurns } from '../services/askDiscuss.js';
import { preparePrDiscussion, streamPrDiscussion } from '../services/prDiscuss.js';

const fail = (reply: FastifyReply, e: PrMergeError) => reply.status(e.status).send({ error: { code: e.code, message: e.message } });
const failRisk = (reply: FastifyReply, e: MergeRiskError) => reply.status(e.status).send({ error: { code: e.code, message: e.message } });
const unauthorized = (reply: FastifyReply) => reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });

export async function prMergeRoutes(app: FastifyInstance): Promise<void> {
  guardMapRoutes(app, { nodeMapId: nodeDb.getNodeMapId });

  app.get<{ Params: { id: string; nodeId: string } }>('/api/maps/:id/nodes/:nodeId/pr', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const out = await prSummary(req.params.id, req.params.nodeId);
    return 'code' in out ? fail(reply, out) : reply.send(out);
  });

  app.post<{ Params: { id: string; nodeId: string }; Body: { expectedHeadSha?: unknown; method?: unknown; whenCiPasses?: unknown } }>(
    '/api/maps/:id/nodes/:nodeId/pr/merge',
    async (req, reply) => {
      if (!req.userId) return unauthorized(reply);
      const body = req.body ?? {};
      if (body.whenCiPasses !== undefined && typeof body.whenCiPasses !== 'boolean') {
        return fail(reply, { status: 400, code: 'VALIDATION_ERROR', message: 'whenCiPasses must be true or false' });
      }
      const out = await mergePr(req.userId, req.params.id, req.params.nodeId, {
        expectedHeadSha: typeof body.expectedHeadSha === 'string' ? body.expectedHeadSha.trim() : '',
        method: typeof body.method === 'string' ? (body.method as MergeMethod) : undefined,
        ...(body.whenCiPasses === true ? { whenCiPasses: true } : {}),
      });
      if ('merged' in out) {
        if (out.approved) return reply.send(out);
        // A refusal also carries the usual `error` envelope, so a client that only reads errors sees why.
        return out.merged ? reply.send(out) : reply.status(409).send({ ...out, error: { code: out.code, message: out.message } });
      }
      return fail(reply, out);
    },
  );

  app.post<{ Params: { id: string; nodeId: string }; Body: { messages?: unknown } }>('/api/maps/:id/nodes/:nodeId/pr/discuss', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const turns = parseDiscussTurns(req.body?.messages);
    if (typeof turns === 'string') return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: turns } });
    const prepared = await preparePrDiscussion(req.userId, req.params.id, req.params.nodeId);
    if ('status' in prepared) return reply.status(prepared.status).send({ error: { code: prepared.code, message: prepared.message } });
    await streamPrDiscussion(reply, req.userId, prepared, turns);
  });

  // Merge risk (#740): the answer carries the decision the worker acts on.
  app.post<{ Params: { id: string; nodeId: string }; Body: unknown }>('/api/maps/:id/nodes/:nodeId/merge-review', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const input = checkReviewInput(req.body);
    if ('code' in input) return failRisk(reply, input);
    const out = await recordReview(req.userId, req.params.id, req.params.nodeId, input);
    return 'code' in out ? failRisk(reply, out) : reply.send(out);
  });

  app.get<{ Params: { id: string; nodeId: string } }>('/api/maps/:id/nodes/:nodeId/merge-review', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const out = await getReview(req.params.id, req.params.nodeId);
    return 'code' in out ? failRisk(reply, out) : reply.send(out);
  });

  app.get('/api/prs/waiting', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const out = await prsWaiting(req.userId, {});
    return 'code' in out ? fail(reply, out) : reply.send(out);
  });

  app.get<{ Params: { id: string } }>('/api/maps/:id/prs/waiting', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const out = await prsWaiting(req.userId, { mapId: req.params.id });
    return 'code' in out ? fail(reply, out) : reply.send(out);
  });

  app.get<{ Params: { id: string } }>('/api/fleets/:id/prs/waiting', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const out = await prsWaiting(req.userId, { fleetId: req.params.id });
    return 'code' in out ? fail(reply, out) : reply.send(out);
  });
}
