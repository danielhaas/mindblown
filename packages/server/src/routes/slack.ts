/**
 * The signed-in person's Slack DMs (#690, services/slack.ts):
 *
 *   GET    /api/me/slack         — { configured, link: { slackUserId, verifiedAt, mutedMapIds, digest } | null }
 *   POST   /api/me/slack/link    — { slackUserId } → DMs that account a code; link pending
 *   POST   /api/me/slack/verify  — { code } → link verified, DMs start
 *   PUT    /api/me/slack/muted   — { mutedMapIds: string[] } → those maps' items are not DM'd
 *   PUT    /api/me/slack/digest  — { digest: boolean } → the daily digest also as one DM (#712)
 *   DELETE /api/me/slack         — unlink
 *
 * Always the caller's own link. Fleet service users get none (403).
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { SlackSettings } from '@mindblown/core';
import { getSlackSettings, setSlackDigest, setSlackMuted, startSlackLink, unlinkSlack, verifySlackLink, type SlackError } from '../services/slack.js';

const fail = (reply: FastifyReply, status: number, code: string, message: string) => reply.status(status).send({ error: { code, message } });

const send = (reply: FastifyReply, r: SlackSettings | SlackError) => ('status' in r ? fail(reply, r.status, r.code, r.message) : reply.send(r));

export async function slackRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/me/slack', async (req, reply) => {
    if (!req.userId) return fail(reply, 401, 'UNAUTHORIZED', 'Not authenticated');
    return send(reply, await getSlackSettings(req.userId));
  });

  app.post<{ Body: { slackUserId?: unknown } }>('/api/me/slack/link', async (req, reply) => {
    if (!req.userId) return fail(reply, 401, 'UNAUTHORIZED', 'Not authenticated');
    return send(reply, await startSlackLink(req.userId, req.body?.slackUserId));
  });

  app.post<{ Body: { code?: unknown } }>('/api/me/slack/verify', async (req, reply) => {
    if (!req.userId) return fail(reply, 401, 'UNAUTHORIZED', 'Not authenticated');
    return send(reply, await verifySlackLink(req.userId, req.body?.code));
  });

  app.put<{ Body: { mutedMapIds?: unknown } }>('/api/me/slack/muted', async (req, reply) => {
    if (!req.userId) return fail(reply, 401, 'UNAUTHORIZED', 'Not authenticated');
    return send(reply, await setSlackMuted(req.userId, req.body?.mutedMapIds));
  });

  app.put<{ Body: { digest?: unknown } }>('/api/me/slack/digest', async (req, reply) => {
    if (!req.userId) return fail(reply, 401, 'UNAUTHORIZED', 'Not authenticated');
    return send(reply, await setSlackDigest(req.userId, req.body?.digest));
  });

  app.delete('/api/me/slack', async (req, reply) => {
    if (!req.userId) return fail(reply, 401, 'UNAUTHORIZED', 'Not authenticated');
    return send(reply, await unlinkSlack(req.userId));
  });
}
