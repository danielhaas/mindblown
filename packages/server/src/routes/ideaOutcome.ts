/**
 * My page 4/7 — AI drafts of the "built differently, because …" line
 * (services/ideaOutcome.ts). The map's owner/admins:
 *
 *   GET  /api/maps/:id/outcome-drafts      → { drafts: OutcomeDraft[] }
 *        every AI draft on the map, waiting for the owner. Approve / edit /
 *        drop go through PUT …/nodes/:nodeId (ideaOutcomeNoteSource null /
 *        ideaOutcomeNote "…" / ideaOutcomeNote null).
 *   POST /api/maps/:id/outcome-drafts/run  { userId? } → OutcomeDraftRun
 *        draft now for the idea-givers' (or one person's) credited nodes
 *        that are done or being built and have no note yet.
 */
import type { FastifyInstance } from 'fastify';
import { guardMapRoutes } from '../lib/mapAccess.js';
import { AiPolicyError } from '../ai/policy.js';
import { listOutcomeDrafts, OutcomeDraftError, runOutcomeDrafts } from '../services/ideaOutcome.js';

const ADMIN = { config: { mapAccess: 'admin' as const } };

export async function ideaOutcomeRoutes(app: FastifyInstance): Promise<void> {
  guardMapRoutes(app);

  app.get<{ Params: { id: string } }>('/api/maps/:id/outcome-drafts', ADMIN, async (req, reply) => {
    try {
      return reply.send({ drafts: await listOutcomeDrafts(req.params.id) });
    } catch (err) {
      if (err instanceof OutcomeDraftError) return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
      throw err;
    }
  });

  app.post<{ Params: { id: string } }>('/api/maps/:id/outcome-drafts/run', ADMIN, async (req, reply) => {
    const body = (req.body ?? {}) as { userId?: unknown };
    if (body.userId !== undefined && (typeof body.userId !== 'string' || !body.userId.trim())) {
      return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'userId must be the user id of a person on the map' } });
    }
    try {
      return reply.send(await runOutcomeDrafts(req.params.id, body.userId ? { userId: body.userId as string } : {}));
    } catch (err) {
      if (err instanceof OutcomeDraftError) return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
      if (err instanceof AiPolicyError) {
        return reply.status(503).send({ error: { code: 'AI_POLICY', policy: err.policy, message: err.message } });
      }
      req.log.error({ err }, 'outcome drafts failed');
      return reply.status(502).send({ error: { code: 'AI_ERROR', message: err instanceof Error ? err.message : 'The AI pass failed' } });
    }
  });
}
