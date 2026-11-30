/**
 * Slack Web API, the little MindBlown needs (#690): post a DM, edit it.
 * Configured with SLACK_BOT_TOKEN (a bot token with `chat:write`); unset,
 * every call is a no-op `{ ok: false, error: 'not_configured' }`, like
 * `lib/pushover.ts` without its keys. Errors are returned, never thrown.
 */
import type { SlackMessage } from '@mindblown/core';

const SLACK_API = 'https://slack.com/api/';
const TIMEOUT_MS = 10_000;

export function slackConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.SLACK_BOT_TOKEN);
}

export interface SlackResult {
  ok: boolean;
  /** Slack's error code (`channel_not_found`, `ratelimited`, …) or a transport error. */
  error?: string;
  channel?: string;
  ts?: string;
}

export async function slackCall(method: string, body: Record<string, unknown>, fetchImpl: typeof fetch = fetch): Promise<SlackResult> {
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token) return { ok: false, error: 'not_configured' };
  try {
    const res = await fetchImpl(SLACK_API + method, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 429) return { ok: false, error: 'ratelimited' };
    if (!res.ok) return { ok: false, error: `http_${res.status}` };
    const json = (await res.json()) as { ok?: boolean; error?: string; channel?: string; ts?: string };
    return { ok: json.ok === true, error: json.error, channel: json.channel, ts: json.ts };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** DM a Slack member (the bot's IM with them). The result's channel + ts address the message for edits. */
export function postDm(slackUserId: string, msg: SlackMessage, fetchImpl?: typeof fetch): Promise<SlackResult> {
  return slackCall('chat.postMessage', { channel: slackUserId, text: msg.text, blocks: msg.blocks, unfurl_links: false }, fetchImpl);
}

export function updateMessage(channel: string, ts: string, msg: SlackMessage, fetchImpl?: typeof fetch): Promise<SlackResult> {
  return slackCall('chat.update', { channel, ts, text: msg.text, blocks: msg.blocks }, fetchImpl);
}

/**
 * Errors about that one message after which editing it will never work —
 * stop trying. Token-level errors (account_inactive, invalid_auth) are not
 * here: they say nothing about the message and must not close every row.
 */
export const SLACK_GONE_ERRORS = new Set(['message_not_found', 'channel_not_found', 'cant_update_message', 'is_archived']);
