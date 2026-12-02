/**
 * Doc-drift sweep routes (services/docDrift.ts) — behind the doc_drift_runs
 * MCP tool.
 *
 *   GET  /api/maps/:id/doc-drift/runs  — the map's runs, newest first (view)
 *   POST /api/maps/:id/doc-drift/runs  — start a run now (edit); 202, the
 *                                        result lands in the runs list.
 *                                        Only on a map that opted in.
 */
import type { FastifyInstance } from 'fastify';
import { requireMapAccess } from '../lib/mapAccess.js';
import * as runsDb from '../db/docDriftRuns.js';
import { docDriftRunning, startDocDriftRun } from '../services/docDrift.js';

export async function docDriftRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>('/api/maps/:id/doc-drift/runs', async (req, reply) => {
    if (!(await requireMapAccess(req, reply, req.params.id, 'view'))) return reply;
    const limit = req.query.limit === undefined ? 10 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'limit must be an integer from 1 to 100' } });
    }
    return reply.send({ runs: await runsDb.listRuns(req.params.id, limit), running: docDriftRunning(req.params.id) });
  });

  app.post<{ Params: { id: string } }>('/api/maps/:id/doc-drift/runs', async (req, reply) => {
    if (!(await requireMapAccess(req, reply, req.params.id, 'edit'))) return reply;
    const r = await startDocDriftRun(req.params.id);
    if ('status' in r) return reply.status(r.status).send({ error: { code: r.code, message: r.message } });
    return reply.status(202).send({ started: true, mapId: req.params.id });
  });
}
