/**
 * The weekly "what changed" message (Onboarding 5/6, services/weeklyDigest.ts):
 *
 *   GET /api/me/weekly-digest               — { maps: [{ mapId, mapName, mapEnabled, weekday, enabled }] }
 *   PUT /api/me/weekly-digest/:mapId        — { enabled?: boolean, ideaMail?: boolean } — the person's opt-out for one map (view);
 *        ideaMail = the idea-giver's short mail (My page 7/7, services/ideaGiverMail.ts)
 *   GET /api/maps/:id/weekly-digest         — { enabled, weekday, members? } (view; members for admins)
 *   PUT /api/maps/:id/weekly-digest         — { enabled?, weekday? } — the owner's switch and day (admin)
 *   GET /api/maps/:id/weekly-digest/preview?userId=
 *        — the message the person would get for the past week, built now
 *          (view for yourself; admin for another member).
 *   GET /api/maps/:id/idea-mail/preview     — the idea-giver's short mail as it would go now (yourself only)
 *
 * Fleet service users get no message, so they have no switch.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { isWeekday } from '@mindblown/core';
import * as permDb from '../db/permissions.js';
import * as weeklyDb from '../db/weeklyDigests.js';
import * as ideaDb from '../db/ideaGiverMails.js';
import { isFleetUser } from '../db/fleets.js';
import { guardMapRoutes } from '../lib/mapAccess.js';
import { isWeeklyMember, myWeekly, previewWeekly, weeklyMembers } from '../services/weeklyDigest.js';
import { previewIdeaGiverMail } from '../services/ideaGiverMail.js';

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

  app.put<{ Params: { mapId: string }; Body: { enabled?: unknown; ideaMail?: unknown } }>('/api/me/weekly-digest/:mapId', async (req, reply) => {
    if (!req.userId) return fail(reply, 401, 'UNAUTHORIZED', 'Not authenticated');
    if (await isFleetUser(req.userId)) return fail(reply, 403, 'FORBIDDEN', 'Fleet users get no weekly message');
    const { enabled, ideaMail } = req.body ?? {};
    if (enabled === undefined && ideaMail === undefined) return fail(reply, 400, 'VALIDATION_ERROR', 'enabled or ideaMail is required');
    if (enabled !== undefined && typeof enabled !== 'boolean') return fail(reply, 400, 'VALIDATION_ERROR', 'enabled must be a boolean');
    if (ideaMail !== undefined && typeof ideaMail !== 'boolean') return fail(reply, 400, 'VALIDATION_ERROR', 'ideaMail must be a boolean');
    if (!(await permDb.getPermission(req.params.mapId, req.userId))) return fail(reply, 403, 'FORBIDDEN', 'View access required');
    if (enabled !== undefined) await weeklyDb.setPersonEnabled(req.userId, req.params.mapId, enabled);
    if (ideaMail !== undefined) await ideaDb.setPersonEnabled(req.userId, req.params.mapId, ideaMail);
    return reply.send({ mapId: req.params.mapId, ...(enabled !== undefined ? { enabled } : {}), ...(ideaMail !== undefined ? { ideaMail } : {}) });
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

  app.get<{ Params: { id: string } }>('/api/maps/:id/idea-mail/preview', VIEW, async (req, reply) => {
    if (!req.userId) return fail(reply, 401, 'UNAUTHORIZED', 'Not authenticated');
    if (!(await permDb.getMyAccess(req.params.id, req.userId)).ideaGiver) return fail(reply, 404, 'NOT_FOUND', 'Not an idea-giver on this map');
    const preview = await previewIdeaGiverMail(req.params.id, req.userId);
    if (!preview) return fail(reply, 404, 'NOT_FOUND', 'Map not found');
    return reply.send(preview);
  });
}
