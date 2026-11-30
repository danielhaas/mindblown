/**
 * POST /api/slack/interactions — Slack's Interactivity Request URL (#691).
 *
 * No MindBlown session: Slack signs each request with the app's signing
 * secret (SLACK_SIGNING_SECRET), checked over the raw body before anything
 * is parsed — bad signature or a timestamp more than five minutes off is a
 * 401. Without the secret (or the bot token) the route is a 404: buttons
 * are off on this install.
 *
 * Slack posts `application/x-www-form-urlencoded` with one field,
 * `payload` (JSON). The ack goes back at once; the write runs after it
 * (services/slackInteractions.ts).
 */
import type { FastifyInstance } from 'fastify';
import { handleSlackInteraction } from '../services/slackInteractions.js';
import { slackInteractive, verifySlackSignature } from '../lib/slack.js';
import { announceAnswer } from './asks.js';
import { announceApproval } from './approvals.js';
import { broadcast } from '../ws.js';
import type { DeployedResult } from '@mindblown/core';

/** As the web "Deployed" button's route does (#713): the map's open views refresh their asks. */
function announceDeployed(mapId: string, out: DeployedResult): void {
  if (out.asked.length > 0) broadcast(mapId, { type: 'asks:updated', kind: 'reporter-check' });
}

const fail = (code: string, message: string) => ({ error: { code, message } });

export async function slackInteractionRoutes(app: FastifyInstance): Promise<void> {
  // Scoped to this plugin: the signature covers the exact bytes Slack sent.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 1024 * 1024 }, (_req, body, done) => done(null, body));

  app.post('/api/slack/interactions', async (req, reply) => {
    const secret = process.env.SLACK_SIGNING_SECRET;
    if (!slackInteractive() || !secret) return reply.status(404).send(fail('NOT_FOUND', 'Slack buttons are not configured on this server'));
    const raw = typeof req.body === 'string' ? req.body : '';
    const header = (name: string) => {
      const v = req.headers[name];
      return Array.isArray(v) ? v[0] : v;
    };
    const check = verifySlackSignature(raw, header('x-slack-request-timestamp'), header('x-slack-signature'), secret);
    if (check !== 'ok') {
      return reply.status(401).send(fail('BAD_SIGNATURE', check === 'stale' ? 'Request timestamp too old' : 'Signature does not match'));
    }
    let payload: unknown;
    try {
      payload = JSON.parse(new URLSearchParams(raw).get('payload') ?? '');
    } catch {
      return reply.status(400).send(fail('VALIDATION_ERROR', 'payload must be JSON'));
    }
    const { ack, after } = handleSlackInteraction(payload, { announceAnswer, announceApproval, announceDeployed });
    if (after) {
      // After the reply is on its way: Slack gives up on an ack after three seconds.
      // 'close' fires after the response is sent, and also when Slack hung up early.
      reply.raw.once('close', () => {
        after().catch((err) => req.log.error({ err }, '[slack] interaction failed'));
      });
    }
    return reply.status(200).send(ack);
  });
}
