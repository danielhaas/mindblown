/**
 * Setup catalogue (core setupCatalogue.ts, services/setupCatalogue.ts):
 *
 *   GET /api/maps/:id/setup — the map's capabilities, on or off (map admins)
 *   GET /api/me/setup       — the signed-in person's own
 *
 * Each entry: { id, scope, label, why, state (on / off / unavailable),
 * unavailableReason, detail, how, settingsAnchor, href } — `href` is the
 * deep link into Settings, `/?map=<id>&settings=<anchor>` for a map entry.
 * A map the caller has no admin on — missing ones included — is a 403.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import * as permDb from '../db/permissions.js';
import * as setupService from '../services/setupCatalogue.js';

const fail = (reply: FastifyReply, status: number, code: string, message: string) => reply.status(status).send({ error: { code, message } });

export async function setupCatalogueRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Params: { id: string } }>('/api/maps/:id/setup', async (req, reply) => {
    if (!req.userId) return fail(reply, 401, 'UNAUTHORIZED', 'Not authenticated');
    const perm = await permDb.getPermission(req.params.id, req.userId);
    if (!permDb.hasPermission(perm, 'admin')) return fail(reply, 403, 'FORBIDDEN', "Only map admins can see the map's setup");
    const view = await setupService.mapSetup(req.params.id);
    return view ? reply.send(view) : fail(reply, 404, 'MAP_NOT_FOUND', `Map ${req.params.id} not found`);
  });

  app.get('/api/me/setup', async (req, reply) => {
    if (!req.userId) return fail(reply, 401, 'UNAUTHORIZED', 'Not authenticated');
    const view = await setupService.personSetup(req.userId);
    return 'status' in view ? fail(reply, view.status, view.code, view.message) : reply.send(view);
  });
}
