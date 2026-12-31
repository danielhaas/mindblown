/**
 * Slack Web API, the little MindBlown needs (#690): post a DM, edit it.
 * Configured with SLACK_BOT_TOKEN (a bot token with `chat:write`); unset,
 * every call is a no-op `{ ok: false, error: 'not_configured' }`, like
 * `lib/pushover.ts` without its keys. Errors are returned, never thrown.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { SlackMessage } from '@mindblown/core';

const SLACK_API = 'https://slack.com/api/';
const TIMEOUT_MS = 10_000;

export function slackConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.SLACK_BOT_TOKEN);
}

/**
 * Buttons in the DMs (#691) need both: the token to answer, the signing
 * secret (Slack app → Basic Information) to know a click came from Slack.
 */
export function slackInteractive(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.SLACK_BOT_TOKEN && env.SLACK_SIGNING_SECRET);
}

/** Slack's own limit: a request older than five minutes may be a replay. */
export const SLACK_MAX_SKEW_S = 5 * 60;

/**
 * Is this request from Slack? `v0=` HMAC-SHA256 of `v0:<timestamp>:<raw
 * body>` with the signing secret, and a timestamp within five minutes.
 */
export function verifySlackSignature(
  rawBody: string,
  timestamp: string | undefined,
  signature: string | undefined,
  secret: string,
  nowS: number = Math.floor(Date.now() / 1000),
): 'ok' | 'stale' | 'bad' {
  if (!timestamp || !signature || !/^\d+$/.test(timestamp)) return 'bad';
  if (Math.abs(nowS - Number(timestamp)) > SLACK_MAX_SKEW_S) return 'stale';
  const want = Buffer.from(`v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${rawBody}`).digest('hex')}`);
  const got = Buffer.from(signature);
  return got.length === want.length && timingSafeEqual(got, want) ? 'ok' : 'bad';
}

export interface SlackResult {
  ok: boolean;
  /** Slack's error code (`channel_not_found`, `ratelimited`, …) or a transport error. */
  error?: string;
  channel?: string;
  ts?: string;
  /** The whole answer, for methods that return more than a message address. */
  data?: Record<string, unknown>;
}

export async function slackCall(
  method: string,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
  /** Read methods (conversations.*) take form fields, not JSON. */
  form = false,
): Promise<SlackResult> {
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token) return { ok: false, error: 'not_configured' };
  try {
    const res = await fetchImpl(SLACK_API + method, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json; charset=utf-8',
      },
      body: form ? new URLSearchParams(Object.entries(body).map(([k, v]): [string, string] => [k, String(v)])).toString() : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 429) return { ok: false, error: 'ratelimited' };
    if (!res.ok) return { ok: false, error: `http_${res.status}` };
    const json = (await res.json()) as { ok?: boolean; error?: string; channel?: string; ts?: string };
    return { ok: json.ok === true, error: json.error, channel: typeof json.channel === 'string' ? json.channel : undefined, ts: json.ts, data: json as Record<string, unknown> };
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

/** A reply only `slackUserId` sees, in `channel` — why a click wrote nothing. */
export async function postEphemeral(channel: string, slackUserId: string, text: string, fetchImpl?: typeof fetch): Promise<SlackResult> {
  const res = await slackCall('chat.postEphemeral', { channel, user: slackUserId, text }, fetchImpl);
  // Unsaid, the click looks as if nothing happened.
  if (!res.ok) console.warn(`[slack] reply to a click in ${channel} not delivered: ${res.error}`);
  return res;
}

/**
 * The members of a channel. Needs the bot in the channel and the
 * `channels:read` (public) / `groups:read` (private) scopes. Pages through
 * the member list; `error` when Slack would not say.
 */
export async function channelMembers(channel: string, fetchImpl?: typeof fetch): Promise<{ members: string[]; error?: string }> {
  const all: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const res = await slackCall('conversations.members', { channel, limit: 1000, ...(cursor ? { cursor } : {}) }, fetchImpl, true);
    if (!res.ok) return { members: [], error: res.error };
    const members = Array.isArray(res.data?.members) ? (res.data.members as unknown[]) : [];
    all.push(...members.filter((m): m is string => typeof m === 'string'));
    cursor = (res.data?.response_metadata as { next_cursor?: string } | undefined)?.next_cursor || undefined;
    if (!cursor) return { members: all };
  }
  return { members: [], error: 'too many members to check' };
}

/** Is this Slack member in this channel? (channelMembers, read fresh.) */
export async function isChannelMember(channel: string, slackUserId: string, fetchImpl?: typeof fetch): Promise<{ member: boolean; error?: string }> {
  const r = await channelMembers(channel, fetchImpl);
  return r.error ? { member: false, error: r.error } : { member: r.members.includes(slackUserId) };
}

/** Open a modal; `triggerId` comes with the click and lasts three seconds. */
export function openView(triggerId: string, view: Record<string, unknown>, fetchImpl?: typeof fetch): Promise<SlackResult> {
  return slackCall('views.open', { trigger_id: triggerId, view }, fetchImpl);
}

/** Replace an open modal's content (#711: the merge dialog opens at once, then shows the PR once the forge answered). */
export function updateView(viewId: string, view: Record<string, unknown>, fetchImpl?: typeof fetch): Promise<SlackResult> {
  return slackCall('views.update', { view_id: viewId, view }, fetchImpl);
}

/**
 * Errors about that one message after which editing it will never work —
 * stop trying. Token-level errors (account_inactive, invalid_auth) are not
 * here: they say nothing about the message and must not close every row.
 */
export const SLACK_GONE_ERRORS = new Set(['message_not_found', 'channel_not_found', 'cant_update_message', 'is_archived']);
