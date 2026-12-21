/**
 * My page 2/7 — "Your ideas".
 *
 *   GET /api/maps/:id/my-ideas   view   → { ideas: MyIdeaRow[] }
 *
 * Every node on the map credited to the caller (`reportedBy: {kind:'user',
 * userId}`), the trash included as "dropped", each with what became of it
 * (core `myIdeas`). Always the caller's own — there is no `userId` to ask
 * for someone else's.
 */
import type { FastifyInstance } from 'fastify';
import { myIdeas } from '@mindblown/core';
import { guardMapRoutes } from '../lib/mapAccess.js';
import * as mapDb from '../db/maps.js';
import * as versionDb from '../db/versions.js';

export async function myIdeasRoutes(app: FastifyInstance): Promise<void> {
  guardMapRoutes(app);

  app.get<{ Params: { id: string } }>('/api/maps/:id/my-ideas', async (req, reply) => {
    if (!req.userId) {
      return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
    }
    const data = await mapDb.getMapIncludingTrash(req.params.id);
    if (!data) {
      return reply.status(404).send({ error: { code: 'MAP_NOT_FOUND', message: `Map ${req.params.id} not found` } });
    }
    const versions = await versionDb.listVersions(data.map.id);
    const ideas = myIdeas(data.nodes, req.userId, { statusWorkflow: data.map.statusWorkflow, versions });
    return reply.send({ ideas });
  });
}
