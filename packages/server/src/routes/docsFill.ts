/**
 * Fill the docs (Showcase 16; services/docsFill.ts).
 *
 *   GET  /api/maps/:id/showcase/docs-fill   admin  → DocsFillReadiness (can it fill, under way, offered)
 *   POST /api/maps/:id/showcase/docs-fill   admin  → 201 DocsFillStart (ticket created) | 200 (under way, or nothing to fill)
 *        the gap check, then a "Fill the docs" ticket for the map's fleet
 *
 * The fill's PR is checked and merged from the forge webhook, not here.
 */
import type { FastifyInstance } from 'fastify';
import { guardMapRoutes } from '../lib/mapAccess.js';
import { DocsFillError, docsFillReadiness, startDocsFill } from '../services/docsFill.js';

type MapParams = { Params: { id: string } };
const ADMIN = { config: { mapAccess: 'admin' as const } };

export async function docsFillRoutes(app: FastifyInstance): Promise<void> {
  guardMapRoutes(app);

  app.get<MapParams>('/api/maps/:id/showcase/docs-fill', ADMIN, async (req, reply) => {
    const ready = await docsFillReadiness(req.params.id);
    if (!ready) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: `Map ${req.params.id} not found` } });
    return reply.send(ready);
  });

  app.post<MapParams>('/api/maps/:id/showcase/docs-fill', ADMIN, async (req, reply) => {
    try {
      const out = await startDocsFill(req.params.id, (req as { userId?: string }).userId ?? null);
      return reply.status(out.created ? 201 : 200).send(out);
    } catch (err) {
      if (err instanceof DocsFillError) return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
      throw err;
    }
  });
}
