/**
 * The wiki's People page (Onboarding 6/6; services/people.ts).
 *
 *   GET /api/maps/:id/people     — the map's people (role label, "knows
 *        about", contributions with links — none for someone who hid them,
 *        unless it is the viewer) and, apart, the fleets as Agents with
 *        what they built lately (view). No email addresses.
 *   PUT /api/maps/:id/people/me  — { knowsAbout?, hideContributions? }:
 *        the caller's own entry (view; people only, not a fleet).
 *
 * My page 3/7 — "Credit ideas" (admins; never an agent; services/ideaCredit.ts):
 *   POST /api/maps/:id/people/:userId/credit-ideas/propose — the AI pass:
 *        nodes that look like this person's ideas, a reason each. Writes nothing.
 *   POST /api/maps/:id/people/:userId/credit-ideas — { nodeIds }: credit the
 *        confirmed ones to them in one go.
 */
import type { FastifyInstance } from 'fastify';
import { guardMapRoutes } from '../lib/mapAccess.js';
import { peoplePage, setMyProfile } from '../services/people.js';
import { creditIdeas, proposeIdeaCredits } from '../services/ideaCredit.js';
import { AiPolicyError } from '../ai/policy.js';

const VIEW = { config: { mapAccess: 'view' as const } };
const ADMIN = { config: { mapAccess: 'admin' as const } };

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

  app.post<{ Params: { id: string; userId: string } }>('/api/maps/:id/people/:userId/credit-ideas/propose', ADMIN, async (req, reply) => {
    try {
      const r = await proposeIdeaCredits(req.params.id, req.userId, req.params.userId);
      if ('status' in r) return reply.status(r.status).send({ error: { code: r.code, message: r.message } });
      return reply.send(r);
    } catch (err) {
      if (err instanceof AiPolicyError) {
        return reply.status(503).send({ error: { code: 'AI_POLICY', policy: err.policy, message: err.message } });
      }
      req.log.error({ err }, 'credit-ideas pass failed');
      return reply.status(502).send({ error: { code: 'AI_ERROR', message: err instanceof Error ? err.message : 'The AI pass failed' } });
    }
  });

  app.post<{ Params: { id: string; userId: string } }>('/api/maps/:id/people/:userId/credit-ideas', ADMIN, async (req, reply) => {
    const body = (req.body ?? {}) as { nodeIds?: unknown };
    const r = await creditIdeas(req.params.id, req.userId, req.params.userId, body.nodeIds);
    if ('status' in r) return reply.status(r.status).send({ error: { code: r.code, message: r.message } });
    return reply.send(r);
  });
}
