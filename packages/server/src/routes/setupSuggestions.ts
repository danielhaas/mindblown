/**
 * Setup suggestions (#723, services/setupSuggestions.ts) — always the
 * caller's own:
 *
 *   GET  /api/me/suggestions                         — open ones on every map
 *   GET  /api/maps/:id/suggestions                   — open ones on this map
 *   POST /api/maps/:id/suggestions/:key/dismiss      — { choice: 'not-now' | 'never' }
 *   POST /api/maps/:id/suggestions/:key/act          — Set it up
 *   POST /api/maps/:id/forecast-read                 — a forecast was read (the MCP
 *                                                       server computes forecasts itself)
 *
 * View on the map is enough to reach them: a viewer has personal ones too.
 * The service checks admin for the map admins' ones and edit before a change.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { isSuggestionDismissal } from '@mindblown/core';
import { guardMapRoutes } from '../lib/mapAccess.js';
import { broadcast } from '../ws.js';
import * as service from '../services/setupSuggestions.js';

const fail = (reply: FastifyReply, e: { status: number; code: string; message: string }) =>
  reply.status(e.status).send({ error: { code: e.code, message: e.message } });
const unauthorized = (reply: FastifyReply) => fail(reply, { status: 401, code: 'UNAUTHORIZED', message: 'Not authenticated' });

export async function setupSuggestionRoutes(app: FastifyInstance): Promise<void> {
  guardMapRoutes(app);
  const view = { config: { mapAccess: 'view' as const } };

  app.get('/api/me/suggestions', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    return reply.send(await service.listSuggestions(req.userId));
  });

  app.get<{ Params: { id: string } }>('/api/maps/:id/suggestions', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    return reply.send(await service.listSuggestions(req.userId, { mapId: req.params.id }));
  });

  app.post<{ Params: { id: string; key: string }; Body: { choice?: unknown } }>('/api/maps/:id/suggestions/:key/dismiss', view, async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const choice = (req.body ?? {}).choice;
    if (!isSuggestionDismissal(choice)) return fail(reply, { status: 400, code: 'VALIDATION_ERROR', message: "choice must be 'not-now' or 'never'" });
    const out = await service.dismissSuggestion(req.userId, req.params.id, req.params.key, choice);
    return 'status' in out ? fail(reply, out) : reply.send(out);
  });

  app.post<{ Params: { id: string; key: string } }>('/api/maps/:id/suggestions/:key/act', view, async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const out = await service.actOnSuggestion(req.userId, req.params.id, req.params.key);
    if ('status' in out) return fail(reply, out);
    // Mark deployed asks reporters: the Fleet tab's reporter checks move.
    if (out.changed && req.params.key === 'mark-deployed') broadcast(req.params.id, { type: 'asks:updated', kind: 'reporter-check' });
    return reply.send(out);
  });

  app.post<{ Params: { id: string } }>('/api/maps/:id/forecast-read', view, async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    service.noteForecastRead(req.params.id);
    return reply.send({ ok: true });
  });
}
