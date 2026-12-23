/**
 * Docs PRs waiting for a person (services/docPrInbox.ts) — the Approvals
 * page's "Docs changes" and the wiki's "a fix is waiting" marker.
 *
 *   GET  /api/doc-prs                              — every map the reader can view, with canDecide
 *   GET  /api/maps/:id/docs/waiting-changes        — one map's waiting doc changes (view; wiki edits not live yet: only to editors)
 *   GET  /api/maps/:id/docs/waiting-changes/:changeId — the page's text in a waiting wiki edit (edit)
 *   POST /api/maps/:id/doc-prs/:prNumber/merge     — merge as the map's automation (edit, web session)
 *   POST /api/maps/:id/doc-prs/:prNumber/close     — close unmerged (edit)
 *
 * Merging lets text a reader asked for into the repo's docs — which agents
 * read — so, like accepting a proposal (#606), it needs a web session: an
 * API key or agent token gets 403 APPROVAL_NEEDS_SESSION. Closing lets
 * nothing in.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { guardMapRoutes } from '../lib/mapAccess.js';
import { isAgentRequest } from '../auth.js';
import { closeDocPr, listWaitingDocChanges, listWaitingDocPrs, mergeDocPr, readWaitingDocText, type DocPrError } from '../services/docPrInbox.js';

const VIEW = { config: { mapAccess: 'view' as const } };
const EDIT = { config: { mapAccess: 'edit' as const } };

type PrParams = { Params: { id: string; prNumber: string } };

const fail = (reply: FastifyReply, e: DocPrError) => reply.status(e.status).send({ error: { code: e.code, message: e.message } });
const unauthorized = (reply: FastifyReply) => reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });

export async function docPrRoutes(app: FastifyInstance): Promise<void> {
  guardMapRoutes(app);

  app.get('/api/doc-prs', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    return reply.send({ items: await listWaitingDocPrs(req.userId) });
  });

  app.get<{ Params: { id: string } }>('/api/maps/:id/docs/waiting-changes', VIEW, async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    return reply.send({ items: await listWaitingDocChanges(req.params.id, req.userId) });
  });

  app.get<{ Params: { id: string; changeId: string } }>('/api/maps/:id/docs/waiting-changes/:changeId', EDIT, async (req, reply) => {
    const out = await readWaitingDocText(req.params.id, req.params.changeId);
    return 'code' in out ? fail(reply, out) : reply.send(out);
  });

  app.post<PrParams>('/api/maps/:id/doc-prs/:prNumber/merge', EDIT, async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    if (isAgentRequest(req)) {
      return reply.status(403).send({
        error: { code: 'APPROVAL_NEEDS_SESSION', message: 'Merging a docs PR needs a web session, not an API key — use the Approvals page (/?approvals).' },
      });
    }
    const out = await mergeDocPr(req.params.id, req.userId, Number(req.params.prNumber));
    return 'code' in out ? fail(reply, out) : reply.send(out);
  });

  app.post<PrParams>('/api/maps/:id/doc-prs/:prNumber/close', EDIT, async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const out = await closeDocPr(req.params.id, req.userId, Number(req.params.prNumber));
    return 'code' in out ? fail(reply, out) : reply.send(out);
  });
}
