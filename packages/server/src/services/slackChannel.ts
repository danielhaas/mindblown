/**
 * Slack channel targets of outgoing webhooks (#692): a map's (or a
 * workspace's) activity posted to a team channel.
 *
 * services/webhooks.ts decides what goes out (events, scope, dedupe
 * ledger, retries, stats) exactly as for a URL; a target whose url is
 * `slack:<channel>` is handed to `slackChannelAttempt` here instead of an
 * HTTP POST.
 *
 * Slack allows about one message per second per channel: every channel
 * has its own queue, posting one message every ~1.1 s. A burst of plain
 * events (done, blocked, claimed, …) waiting in one queue goes out as a
 * single digest message. A question is always its own message — with the
 * answer buttons (#691; a click acts as the person who clicked) — and is
 * recorded in slack_channel_posts so it can be rewritten to "Dan answered:
 * …" once answered, from the web, MCP, a DM or this channel.
 *
 * Who decides who reads it: the channel's members are not MindBlown
 * users, so only an admin of the map (a workspace-wide channel: the
 * workspace owner) may point a map at a channel — the webhook rules.
 */
import { slackChannelOfTarget, slackChannelPost, slackDigestMessage, slackDoneMessage } from '@mindblown/core';
import type { AskRow, SlackChannelPost, SlackMessage, WebhookPayload } from '@mindblown/core';
import * as channelDb from '../db/slackChannel.js';
import * as fleetEntityDb from '../db/fleets.js';
import { slackCall, slackInteractive, updateMessage, type SlackResult } from '../lib/slack.js';
import type { AttemptResult } from './webhooks.js';

const FRONTEND_URL = process.env.FRONTEND_URL ?? 'http://localhost:5180';

/** A queue's digest: plain events waiting together, at least this many, go out as one message. */
export const DIGEST_MIN = 3;
const DIGEST_MAX = 20;

/** Slack errors worth another try later (the webhook retry schedule); the rest are final (not_in_channel, channel_not_found, …). */
function retryable(error: string | undefined): boolean {
  return !error || error === 'ratelimited' || error === 'not_configured' || /^http_5\d\d$/.test(error) || !/^[a-z_]+$/.test(error);
}

function toAttempt(r: SlackResult): AttemptResult {
  return r.ok
    ? { ok: true, retry: false, status: 200, error: null }
    : { ok: false, retry: retryable(r.error), status: null, error: `slack: ${r.error ?? 'unknown error'}` };
}

interface Job {
  post: SlackChannelPost;
  subscriptionId: string;
  done: (r: AttemptResult) => void;
}

const queues = new Map<string, Job[]>();
const draining = new Set<string>();
let pause = (): Promise<void> => new Promise((r) => setTimeout(r, 1100));

/** Tests: control the wait between posts; start with empty queues. */
export function setSlackChannelPauseForTests(fn: () => Promise<void>): void {
  pause = fn;
  queues.clear();
  draining.clear();
}

/** Tests: how many deliveries wait in a channel's queue. */
export function slackChannelQueueLength(channel: string): number {
  return queues.get(channel)?.length ?? 0;
}

function postToChannel(channel: string, msg: SlackMessage): Promise<SlackResult> {
  return slackCall('chat.postMessage', { channel, text: msg.text, blocks: msg.blocks, unfurl_links: false });
}

async function drain(channel: string): Promise<void> {
  if (draining.has(channel)) return;
  draining.add(channel);
  try {
    const q = queues.get(channel)!;
    while (q.length > 0) {
      const head = q.shift()!;
      let batch = [head];
      if (head.post.line !== null && q.filter((j) => j.post.line !== null).length >= DIGEST_MIN - 1) {
        // A burst: every plain event waiting goes into one message; questions keep their place.
        const plain = q.filter((j) => j.post.line !== null).slice(0, DIGEST_MAX - 1);
        for (const j of plain) q.splice(q.indexOf(j), 1);
        batch = [head, ...plain];
      }
      const msg = batch.length > 1 ? slackDigestMessage(batch.map((j) => j.post.line!)) : head.post.message;
      const res = await postToChannel(channel, msg);
      if (res.ok && res.ts && head.post.key) {
        await channelDb
          .recordPost({ subscriptionId: head.subscriptionId, itemKey: head.post.key, channel: res.channel ?? channel, ts: res.ts, summary: head.post.summary })
          .catch((err) => console.warn(`[slack-channel] ${head.post.key} posted, ledger write failed:`, err instanceof Error ? err.message : err));
      }
      const result = toAttempt(res);
      for (const j of batch) j.done(result);
      // After every post, also the last: what arrives meanwhile waits here and may join a digest.
      await pause();
    }
  } finally {
    draining.delete(channel);
    queues.delete(channel);
  }
}

/** What a message for this payload looks like in this subscription's channel. */
async function render(subscriptionId: string, payload: WebhookPayload): Promise<SlackChannelPost> {
  return slackChannelPost(payload, {
    mapName: await channelDb.mapName(payload.mapId),
    fleetId: await fleetEntityDb.getMapFleetId(payload.mapId),
    frontendUrl: FRONTEND_URL,
    interactive: slackInteractive(),
    subscriptionId,
  });
}

/**
 * One delivery to a Slack channel target, through that channel's queue.
 * Resolves once the message carrying it was posted (or refused).
 */
export async function slackChannelAttempt(target: { id: string; url: string }, payload: WebhookPayload): Promise<AttemptResult> {
  const channel = slackChannelOfTarget(target.url);
  if (!channel) return { ok: false, retry: false, status: null, error: 'not a Slack channel target' };
  const post = await render(target.id, payload);
  return new Promise<AttemptResult>((done) => {
    const q = queues.get(channel) ?? [];
    q.push({ post, subscriptionId: target.id, done });
    queues.set(channel, q);
    void drain(channel);
  });
}

/** The line an answered question's channel message is rewritten to. */
export function answeredLine(row: Pick<AskRow, 'status' | 'answeredBy' | 'answer'>): string | null {
  const by = row.answeredBy ?? 'Someone';
  if (row.status === 'answered') return `${by} answered: ${row.answer?.decision ?? ''}`.trim();
  if (row.status === 'later') return `${by}: later`;
  if (row.status === 'delegated') return `${by} handed it to ${row.answer?.delegateTo ?? 'someone else'}`;
  return null;
}

/**
 * A question was answered (any surface): rewrite its message in every
 * channel it went to. A post a click in that channel already closed is
 * left to the click. Never throws.
 */
export async function slackChannelAnswered(mapId: string | null, askId: string, row: Pick<AskRow, 'status' | 'answeredBy' | 'answer'>): Promise<void> {
  const line = answeredLine(row);
  if (!mapId || !line) return;
  try {
    for (const p of await channelDb.openPosts(`ask:${mapId}:${askId}`)) {
      if (!(await channelDb.resolvePost(p.subscriptionId, p.itemKey))) continue;
      const res = await updateMessage(p.channel, p.ts, slackDoneMessage(p.summary, line));
      if (!res.ok) console.warn(`[slack-channel] ${p.itemKey}: edit in ${p.channel} failed: ${res.error}`);
    }
  } catch (err) {
    console.warn(`[slack-channel] answered ${askId} on ${mapId}: ${err instanceof Error ? err.message : err}`);
  }
}
