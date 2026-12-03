/**
 * The wiki's People page (Onboarding 6/6; services/people.ts).
 *
 *   GET /api/maps/:id/people     — the map's people (role label, "knows
 *        about", contributions with links — none for someone who hid them,
 *        unless it is the viewer) and, apart, the fleets as Agents with
 *        what they built lately (view). No email addresses.
 *   PUT /api/maps/:id/people/me  — { knowsAbout?, hideContributions? }:
 *        the caller's own entry (view; people only, not a fleet).
 */
import type { FastifyInstance } from 'fastify';
import { guardMapRoutes } from '../lib/mapAccess.js';
import { peoplePage, setMyProfile } from '../services/people.js';

const VIEW = { config: { mapAccess: 'view' as const } };

export async function peopleRoutes(app: FastifyInstance): Promise<void> {
  guardMapRoutes(app);

  app.get<{ Params: { id: string } }>('/api/maps/:id/people', VIEW, async (req, reply) => {
    if (!req.userId) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
    return reply.send(await peoplePage(req.params.id, req.userId));
  });

  app.put<{ Params: { id: string }; Body: unknown }>('/api/maps/:id/people/me', VIEW, async (req, reply) => {
    if (!req.userId) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
    const r = await setMyProfile(req.params.id, req.userId, req.body);
    if ('status' in r) return reply.status(r.status).send({ error: { code: r.code, message: r.message } });
    return reply.send(r);
  });
}
