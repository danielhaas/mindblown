/**
 * The weekly "what changed" message (Onboarding 5/6, services/weeklyDigest.ts):
 *
 *   GET /api/me/weekly-digest               — { maps: [{ mapId, mapName, mapEnabled, weekday, enabled }] }
 *   PUT /api/me/weekly-digest/:mapId        — { enabled: boolean } — the person's opt-out for one map (view)
 *   GET /api/maps/:id/weekly-digest         — { enabled, weekday, members? } (view; members for admins)
 *   PUT /api/maps/:id/weekly-digest         — { enabled?, weekday? } — the owner's switch and day (admin)
 *   GET /api/maps/:id/weekly-digest/preview?userId=
 *        — the message the person would get for the past week, built now
 *          (view for yourself; admin for another member).
 *
 * Fleet service users get no message, so they have no switch.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { isWeekday } from '@mindblown/core';
import * as permDb from '../db/permissions.js';
import * as weeklyDb from '../db/weeklyDigests.js';
import { isFleetUser } from '../db/fleets.js';
import { guardMapRoutes } from '../lib/mapAccess.js';
import { isWeeklyMember, myWeekly, previewWeekly, weeklyMembers } from '../services/weeklyDigest.js';

const VIEW = { config: { mapAccess: 'view' as const } };
const ADMIN = { config: { mapAccess: 'admin' as const } };

const fail = (reply: FastifyReply, status: number, code: string, message: string) => reply.status(status).send({ error: { code, message } });

export async function weeklyDigestRoutes(app: FastifyInstance): Promise<void> {
  guardMapRoutes(app);

  app.get('/api/me/weekly-digest', async (req, reply) => {
    if (!req.userId) return fail(reply, 401, 'UNAUTHORIZED', 'Not authenticated');
    if (await isFleetUser(req.userId)) return fail(reply, 403, 'FORBIDDEN', 'Fleet users get no weekly message');
    return reply.send({ maps: await myWeekly(req.userId) });
  });

  app.put<{ Params: { mapId: string }; Body: { enabled?: unknown } }>('/api/me/weekly-digest/:mapId', async (req, reply) => {
    if (!req.userId) return fail(reply, 401, 'UNAUTHORIZED', 'Not authenticated');
    if (await isFleetUser(req.userId)) return fail(reply, 403, 'FORBIDDEN', 'Fleet users get no weekly message');
    const enabled = req.body?.enabled;
    if (typeof enabled !== 'boolean') return fail(reply, 400, 'VALIDATION_ERROR', 'enabled must be a boolean');
    if (!(await permDb.getPermission(req.params.mapId, req.userId))) return fail(reply, 403, 'FORBIDDEN', 'View access required');
    await weeklyDb.setPersonEnabled(req.userId, req.params.mapId, enabled);
    return reply.send({ mapId: req.params.mapId, enabled });
  });

  app.get<{ Params: { id: string } }>('/api/maps/:id/weekly-digest', VIEW, async (req, reply) => {
    if (!req.userId) return fail(reply, 401, 'UNAUTHORIZED', 'Not authenticated');
    const s = await weeklyDb.getMapWeekly(req.params.id);
    if (!s) return fail(reply, 404, 'NOT_FOUND', 'Map not found');
    const admin = permDb.hasPermission(await permDb.getPermission(req.params.id, req.userId), 'admin');
    return reply.send({ ...s, canManage: admin, ...(admin ? { members: await weeklyMembers(req.params.id) } : {}) });
  });

  app.put<{ Params: { id: string }; Body: { enabled?: unknown; weekday?: unknown } }>('/api/maps/:id/weekly-digest', ADMIN, async (req, reply) => {
    const { enabled, weekday } = req.body ?? {};
    if (enabled !== undefined && typeof enabled !== 'boolean') return fail(reply, 400, 'VALIDATION_ERROR', 'enabled must be a boolean');
    if (weekday !== undefined && !isWeekday(weekday)) return fail(reply, 400, 'VALIDATION_ERROR', 'weekday must be 0 (Sunday) … 6 (Saturday)');
    const s = await weeklyDb.setMapWeekly(req.params.id, { enabled: enabled as boolean | undefined, weekday: weekday as number | undefined });
    if (!s) return fail(reply, 404, 'NOT_FOUND', 'Map not found');
    return reply.send(s);
  });

  app.get<{ Params: { id: string }; Querystring: { userId?: string } }>('/api/maps/:id/weekly-digest/preview', VIEW, async (req, reply) => {
    if (!req.userId) return fail(reply, 401, 'UNAUTHORIZED', 'Not authenticated');
    const target = req.query?.userId?.trim() || req.userId;
    if (target !== req.userId) {
      if (!permDb.hasPermission(await permDb.getPermission(req.params.id, req.userId), 'admin')) {
        return fail(reply, 403, 'FORBIDDEN', "Only the map's admins preview another member's message");
      }
      if (!(await isWeeklyMember(req.params.id, target))) return fail(reply, 404, 'NOT_FOUND', 'Not a member of this map');
    }
    const preview = await previewWeekly(req.params.id, target);
    if (!preview) return fail(reply, 404, 'NOT_FOUND', 'Map or user not found');
    return reply.send(preview);
  });
}
