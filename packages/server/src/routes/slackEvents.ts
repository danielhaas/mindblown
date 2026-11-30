/**
 * POST /api/slack/events — Slack's Events API Request URL (#705).
 *
 * Signed like the interactions route (SLACK_SIGNING_SECRET over the raw
 * body, five-minute skew); 404 when Slack is not set up on this install.
 * Answers Slack's url_verification challenge; acks every event at once and
 * runs the chat after (services/slackEvents.ts). A Slack retry goes
 * through like the first delivery: the event id dedupe answers it once,
 * and a first delivery lost to a restart is answered by the retry.
 *
 * The chat itself is the in-app one: POST /api/ai/chat injected in-process
 * with a token for the person, so their map rights, the map's AI policy
 * and the provider fallback all apply exactly as in the browser.
 */
import type { FastifyInstance } from 'fastify';
import { slackInteractive, verifySlackSignature } from '../lib/slack.js';
import { handleSlackEvent, type ChatReply, type SlackChatRunner } from '../services/slackEvents.js';
import { signToken } from '../auth.js';
import { userEmail } from '../db/slack.js';

const fail = (code: string, message: string) => ({ error: { code, message } });

/** The assistant's text and tool calls (with results) out of the chat route's SSE stream; an `error` event throws. */
export function chatFromSse(body: string): ChatReply {
  let text = '';
  const calls = new Map<string, { id: string; name: string; args: Record<string, unknown>; result?: string }>();
  for (const block of body.split('\n\n')) {
    const event = /^event: (.+)$/m.exec(block)?.[1];
    const data = /^data: (.*)$/m.exec(block)?.[1];
    if (!event || data === undefined) continue;
    let parsed: { content?: string; message?: string; id?: string; name?: string; args?: Record<string, unknown>; result?: unknown } = {};
    try {
      parsed = JSON.parse(data);
    } catch {
      continue;
    }
    if (event === 'delta' && typeof parsed.content === 'string') text += parsed.content;
    if (event === 'error') throw new Error(parsed.message ?? 'the AI chat failed');
    if (event === 'tool_call' && parsed.id && parsed.name) calls.set(parsed.id, { id: parsed.id, name: parsed.name, args: parsed.args ?? {} });
    if (event === 'tool_result' && parsed.id && calls.has(parsed.id)) {
      calls.get(parsed.id)!.result = typeof parsed.result === 'string' ? parsed.result : JSON.stringify(parsed.result);
    }
  }
  const toolCalls = [...calls.values()].filter((c): c is { id: string; name: string; args: Record<string, unknown>; result: string } => c.result !== undefined);
  return { text, toolCalls };
}

export async function slackEventRoutes(app: FastifyInstance): Promise<void> {
  // Scoped to this plugin: the signature covers the exact bytes Slack sent.
  app.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 1024 * 1024 }, (_req, body, done) => done(null, body));

  const chat: SlackChatRunner = async (userId, mapId, messages) => {
    const email = await userEmail(userId);
    if (!email) throw new Error('your MindBlown account was not found');
    const res = await app.inject({
      method: 'POST',
      url: '/api/ai/chat',
      headers: { authorization: `Bearer ${signToken({ userId, email })}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ mapId, messages, surface: 'slack' }),
    });
    if (res.statusCode !== 200) {
      let message = `HTTP ${res.statusCode}`;
      try {
        message = (JSON.parse(res.body) as { error?: { message?: string } }).error?.message ?? message;
      } catch {
        /* keep the status */
      }
      throw new Error(message);
    }
    return chatFromSse(res.body);
  };

  app.post('/api/slack/events', async (req, reply) => {
    const secret = process.env.SLACK_SIGNING_SECRET;
    if (!slackInteractive() || !secret) return reply.status(404).send(fail('NOT_FOUND', 'Slack is not configured on this server'));
    const raw = typeof req.body === 'string' ? req.body : '';
    const header = (name: string) => {
      const v = req.headers[name];
      return Array.isArray(v) ? v[0] : v;
    };
    const check = verifySlackSignature(raw, header('x-slack-request-timestamp'), header('x-slack-signature'), secret);
    if (check !== 'ok') {
      return reply.status(401).send(fail('BAD_SIGNATURE', check === 'stale' ? 'Request timestamp too old' : 'Signature does not match'));
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return reply.status(400).send(fail('VALIDATION_ERROR', 'body must be JSON'));
    }
    const { ack, after } = handleSlackEvent(body, chat);
    if (after) {
      // 'close' fires after the response went out (or Slack hung up early).
      reply.raw.once('close', () => {
        after().catch((err) => req.log.error({ err }, '[slack] event failed'));
      });
    }
    return reply.status(200).send(ack);
  });
}
