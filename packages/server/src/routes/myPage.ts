/**
 * My page 6/7 — one box (services/myPageIdea.ts).
 *
 *   POST /api/maps/:id/my-page/ideas        view  { text } → 201 { node } — an idea, parked (later), reported by the caller
 *   GET  /api/maps/:id/my-page/ask-timing   view  → { policy, typicalMs, samples } — how long a question takes here
 *
 * The question half of the box is the wiki Ask (POST /api/ai/chat, surface
 * 'showcase', origin 'my-page'). Writing an idea is what an idea-giver
 * does: view is enough (the default for a POST is edit).
 */
import type { FastifyInstance } from 'fastify';
import { guardMapRoutes } from '../lib/mapAccess.js';
import { addIdea, askTiming, MyPageIdeaError } from '../services/myPageIdea.js';

type MapParams = { Params: { id: string } };
const VIEW = { config: { mapAccess: 'view' as const } };

export async function myPageRoutes(app: FastifyInstance): Promise<void> {
  guardMapRoutes(app);

  app.post<MapParams & { Body: { text?: unknown } }>('/api/maps/:id/my-page/ideas', VIEW, async (req, reply) => {
    if (!req.userId) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
    try {
      return reply.status(201).send(await addIdea(req.params.id, req.userId, req.body ?? {}));
    } catch (err) {
      if (err instanceof MyPageIdeaError) return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
      throw err;
    }
  });

  app.get<MapParams>('/api/maps/:id/my-page/ask-timing', VIEW, async (req) => askTiming(req.params.id));
}
