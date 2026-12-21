/**
 * My page 6/7 — one box (services/myPageIdea.ts).
 *
 *   POST /api/maps/:id/my-page/ideas        idea-giver or edit  { text } → 201 { node } — an idea, parked (later), reported by the caller; 429 after IDEA_DAILY_LIMIT a day
 *   GET  /api/maps/:id/my-page/ask-timing   view  → { policy, typicalMs, samples } — how long a question takes here
 *   GET  /api/maps/:id/my-page/preview/:userId   admin → MyPagePreview — that person's My page, read only
 *        (guided idea-giver setup, step 4; services/myPagePreview.ts); 404 for no such person
 *
 * The question half of the box is the wiki Ask (POST /api/ai/chat, surface
 * 'showcase', origin 'my-page'). Writing an idea is what an idea-giver
 * does: the guard lets view through, the handler then wants the member's
 * idea-giver flag (My page 1/7) or edit — a plain viewer gets 403.
 */
import type { FastifyInstance } from 'fastify';
import { guardMapRoutes } from '../lib/mapAccess.js';
import { getMyAccess, hasPermission } from '../db/permissions.js';
import { addIdea, askTiming, MyPageIdeaError } from '../services/myPageIdea.js';
import { myPagePreview, MyPagePreviewError } from '../services/myPagePreview.js';

type MapParams = { Params: { id: string } };
const VIEW = { config: { mapAccess: 'view' as const } };
const ADMIN = { config: { mapAccess: 'admin' as const } };

export async function myPageRoutes(app: FastifyInstance): Promise<void> {
  guardMapRoutes(app);

  app.post<MapParams & { Body: { text?: unknown } }>('/api/maps/:id/my-page/ideas', VIEW, async (req, reply) => {
    if (!req.userId) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
    const access = await getMyAccess(req.params.id, req.userId);
    if (!access.ideaGiver && !hasPermission(access.permission, 'edit')) {
      return reply.status(403).send({
        error: { code: 'FORBIDDEN', message: "Adding ideas here is for the map's idea-givers and editors. Ask the owner to mark you as an idea-giver." },
      });
    }
    try {
      return reply.status(201).send(await addIdea(req.params.id, req.userId, req.body ?? {}));
    } catch (err) {
      if (err instanceof MyPageIdeaError) return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
      throw err;
    }
  });

  app.get<MapParams>('/api/maps/:id/my-page/ask-timing', VIEW, async (req) => askTiming(req.params.id));

  app.get<{ Params: { id: string; userId: string } }>('/api/maps/:id/my-page/preview/:userId', ADMIN, async (req, reply) => {
    try {
      return reply.send(await myPagePreview(req.params.id, req.params.userId));
    } catch (err) {
      if (err instanceof MyPagePreviewError) return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
      throw err;
    }
  });
}
