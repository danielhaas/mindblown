/**
 * Prior-art routes (ai/priorArt.ts) — behind the research_prior_art and
 * prior_art_status MCP tools.
 *
 *   POST /api/maps/:id/nodes/:nodeId/prior-art  { hint? } — start a run (edit);
 *        202 with the run. 409 with the running run, 503 AI_UNAVAILABLE
 *        (no key, Claude in an outage), 403 AI_POLICY (map is local / none).
 *   GET  /api/maps/:id/nodes/:nodeId/prior-art — the node's latest run (view);
 *        `{ run: null }` when none since the server started.
 */
import type { FastifyInstance } from 'fastify';
import { requireMapAccess } from '../lib/mapAccess.js';
import { priorArtStatus, startPriorArtRun } from '../ai/priorArt.js';

export async function priorArtRoutes(app: FastifyInstance) {
  app.post<{ Params: { id: string; nodeId: string }; Body: { hint?: unknown } }>(
    '/api/maps/:id/nodes/:nodeId/prior-art',
    async (req, reply) => {
      if (!(await requireMapAccess(req, reply, req.params.id, 'edit'))) return reply;
      const hint = (req.body as { hint?: unknown } | undefined)?.hint;
      if (hint !== undefined && hint !== null && (typeof hint !== 'string' || hint.length > 2000)) {
        return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'hint must be a string of at most 2000 characters' } });
      }
      const r = await startPriorArtRun({
        mapId: req.params.id,
        nodeId: req.params.nodeId,
        ...(typeof hint === 'string' && hint.trim() ? { hint } : {}),
        userId: req.userId ?? null,
      });
      if ('status' in r) {
        return reply.status(r.status).send({ error: { code: r.code, message: r.message }, ...(r.run ? { run: r.run } : {}) });
      }
      return reply.status(202).send({ run: r });
    },
  );

  app.get<{ Params: { id: string; nodeId: string } }>('/api/maps/:id/nodes/:nodeId/prior-art', async (req, reply) => {
    if (!(await requireMapAccess(req, reply, req.params.id, 'view'))) return reply;
    const run = priorArtStatus(req.params.nodeId);
    return reply.send({ run: run && run.mapId === req.params.id ? run : null });
  });
}
