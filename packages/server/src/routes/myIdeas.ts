/**
 * My page 2/7 — "Your ideas".
 *
 *   GET /api/maps/:id/my-ideas   view   → { ideas: MyIdeaRow[] }
 *
 * Every node on the map credited to the caller (`reportedBy: {kind:'user',
 * userId}`), the trash included as "dropped", each with what became of it
 * (core `myIdeas`). Always the caller's own — there is no `userId` to ask
 * for someone else's (the owner's preview is GET …/my-page/preview/:userId).
 */
import type { FastifyInstance } from 'fastify';
import { guardMapRoutes } from '../lib/mapAccess.js';
import { myIdeasFor } from '../services/myPagePreview.js';

export async function myIdeasRoutes(app: FastifyInstance): Promise<void> {
  guardMapRoutes(app);

  app.get<{ Params: { id: string } }>('/api/maps/:id/my-ideas', async (req, reply) => {
    if (!req.userId) {
      return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
    }
    const ideas = await myIdeasFor(req.params.id, req.userId);
    if (!ideas) {
      return reply.status(404).send({ error: { code: 'MAP_NOT_FOUND', message: `Map ${req.params.id} not found` } });
    }
    return reply.send({ ideas });
  });
}
