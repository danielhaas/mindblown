/**
 * The wiki's Decisions page (Onboarding 4/6; services/decisions.ts).
 *
 *   GET /api/maps/:id/decisions?q=&docPath=  — decided proposals, answered asks,
 *        reverted doc changes, newest first (view). `q` searches them, `docPath`
 *        keeps the ones about one wiki page. A reader gets only what they may see.
 */
import type { FastifyInstance } from 'fastify';
import { pageDecisions, searchDecisions } from '@mindblown/core';
import { guardMapRoutes } from '../lib/mapAccess.js';
import { listDecisions } from '../services/decisions.js';

const VIEW = { config: { mapAccess: 'view' as const } };

export async function decisionRoutes(app: FastifyInstance): Promise<void> {
  guardMapRoutes(app);

  app.get<{ Params: { id: string }; Querystring: { q?: string; docPath?: string } }>('/api/maps/:id/decisions', VIEW, async (req, reply) => {
    if (!req.userId) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
    let items = await listDecisions(req.params.id, req.userId);
    const { q, docPath } = req.query ?? {};
    if (typeof docPath === 'string' && docPath) items = pageDecisions(items, docPath);
    if (typeof q === 'string' && q.trim()) items = searchDecisions(items, q);
    return reply.send({ items });
  });
}
