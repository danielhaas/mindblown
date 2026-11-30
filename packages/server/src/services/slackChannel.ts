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
 * …" once answered, from the web, MCP, a DM or this channel. A ticket
 * waiting for approval (#714, `ticket.proposed`) likewise: its own message
 * with Approve / Reject — a click needs the clicker's approval right —
 * rewritten to "Dan approved the ticket" once decided anywhere.
 *
 * Who decides who reads it: the channel's members are not MindBlown
 * users, so only an admin of the map (a workspace-wide channel: the
 * workspace owner) may point a map at a channel — the webhook rules.
 */
import { buildIsDonePredicate, isDerivedAsk, slackChannelApprovalKey, slackChannelOfTarget, slackChannelPost, slackDigestMessage, slackDoneMessage } from '@mindblown/core';
import type { AskRow, Node as CoreNode, SlackChannelPost, SlackMessage, WebhookPayload } from '@mindblown/core';
import * as channelDb from '../db/slackChannel.js';
import * as hookDb from '../db/webhooks.js';
import * as fleetEntityDb from '../db/fleets.js';
import * as asksDb from '../db/asks.js';
import { userAnswerer } from '../db/answerer.js';
import { isChannelMember, slackCall, slackInteractive, updateMessage, type SlackResult } from '../lib/slack.js';
import { DERIVED_GONE_MS, WebhookForbiddenError, type AttemptResult } from './webhooks.js';
import * as slackDb from '../db/slack.js';
import { db } from '../db/connection.js';
import { users } from '../db/schema.js';
import { eq } from 'drizzle-orm';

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
  derivedMissingSince.clear();
}

/** Tests: how many deliveries wait in a channel's queue. */
export function slackChannelQueueLength(channel: string): number {
  return queues.get(channel)?.length ?? 0;
}

function postToChannel(channel: string, msg: SlackMessage): Promise<SlackResult> {
  return slackCall('chat.postMessage', { channel, text: msg.text, blocks: msg.blocks, unfurl_links: false });
}

async function shownOpen(subscriptionId: string, key: string, channel: string): Promise<boolean> {
  const open = await channelDb.openPosts(key).catch(() => []);
  return open.some((p) => p.subscriptionId === subscriptionId && p.channel === channel);
}

async function stillHere(subscriptionId: string, channel: string): Promise<boolean> {
  const sub = await hookDb.getSubscription(subscriptionId).catch(() => null);
  return !!sub && sub.active && slackChannelOfTarget(sub.url) === channel;
}

async function drain(channel: string): Promise<void> {
  if (draining.has(channel)) return;
  draining.add(channel);
  try {
    const q = queues.get(channel)!;
    while (q.length > 0) {
      const head = q.shift()!;
      // A question this channel shows open already (a backfill and the live event racing, a 24 h repeat) is not posted twice.
      // Checked at its turn: the queue posts one at a time, so an earlier copy is recorded by now.
      if (head.post.key && (await shownOpen(head.subscriptionId, head.post.key, channel))) {
        head.done({ ok: true, retry: false, status: 200, error: null });
        continue;
      }
      // A question queued (or retried) for a subscription that moved elsewhere or was paused / removed meanwhile:
      // posting it here would pull the (subscription, question) row back to this channel and orphan the new post.
      if (head.post.key && !(await stillHere(head.subscriptionId, channel))) {
        head.done({ ok: false, retry: false, status: null, error: 'subscription moved, paused or removed' });
        continue;
      }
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
      if (!(await channelDb.resolvePost(p.subscriptionId, p.itemKey, p.ts))) continue;
      const res = await updateMessage(p.channel, p.ts, slackDoneMessage(p.summary, line));
      if (!res.ok) console.warn(`[slack-channel] ${p.itemKey}: edit in ${p.channel} failed: ${res.error}`);
    }
  } catch (err) {
    console.warn(`[slack-channel] answered ${askId} on ${mapId}: ${err instanceof Error ? err.message : err}`);
  }
}

/** The line a decided ticket's channel message is rewritten to; null while it still waits. */
export async function decidedLine(approval: CoreNode['approval']): Promise<string | null> {
  if (!approval || approval.state === 'proposed') return null;
  const by = approval.by ? await userAnswerer(approval.by) : 'The trust policy';
  return `${by} ${approval.state === 'approved' ? 'approved' : 'rejected'} the ticket`;
}

/**
 * A ticket was approved or rejected (any surface — routes/approvals
 * announceApproval): rewrite its approval message in every channel it went
 * to, without buttons. A post a click in that channel already closed is
 * left to the click. Never throws.
 */
export async function slackChannelDecided(node: Pick<CoreNode, 'id' | 'mapId' | 'approval'>): Promise<void> {
  try {
    const line = await decidedLine(node.approval);
    if (!line) return;
    for (const p of await channelDb.openPosts(slackChannelApprovalKey(node.mapId, node.id))) {
      if (!(await channelDb.resolvePost(p.subscriptionId, p.itemKey, p.ts))) continue;
      const res = await updateMessage(p.channel, p.ts, slackDoneMessage(p.summary, line));
      if (!res.ok) console.warn(`[slack-channel] ${p.itemKey}: edit in ${p.channel} failed: ${res.error}`);
    }
  } catch (err) {
    console.warn(`[slack-channel] decided ${node.id}: ${err instanceof Error ? err.message : err}`);
  }
}

/**
 * Why an approval post no longer waits, or null while its ticket is still
 * proposed and open on the post's map: decided past announceApproval,
 * deleted, finished, moved to another map (its buttons name this one).
 */
async function approvalPostClosing(mapId: string, nodeId: string): Promise<string | null> {
  const gone = 'No longer waiting for approval';
  // Lazy, like derivedAsks below: the node and map stores sit in an import cycle with the webhook services (#714).
  const [nodeDb, mapDb] = await Promise.all([import('../db/nodes.js'), import('../db/maps.js')]);
  const node = await nodeDb.getNode(nodeId);
  if (!node) return gone;
  if (node.mapId !== mapId) return 'Moved to another map';
  if (node.approval?.state !== 'proposed') return (await decidedLine(node.approval)) ?? gone;
  const isDone = buildIsDonePredicate((await mapDb.getStatusWorkflow(node.mapId)) ?? []);
  return node.status === 'done' || node.status === 'cancelled' || isDone(node.status) ? gone : null;
}

/** A question gone from the inbox may come back with the next push; the dedupe ledger would not post it again within 24 h. */
export const GONE_AFTER_MS = 24 * 60 * 60 * 1000;

/** subscription|itemKey → when a derived question's post was first seen no longer waiting. A restart only delays a close. */
const derivedMissingSince = new Map<string, number>();

/**
 * A subscription leaves a channel (moved to another, or removed): its open
 * questions there are rewritten to `line`, without buttons, and their rows
 * closed — a button left behind would act on a row that now follows the
 * new channel's post, or on none. Returns how many. Never throws.
 */
export async function closeChannelPosts(subscriptionId: string, channel: string, line: string): Promise<number> {
  let closed = 0;
  try {
    for (const p of await channelDb.listOpenPosts()) {
      if (p.subscriptionId !== subscriptionId || p.channel !== channel) continue;
      if (!(await channelDb.resolvePost(p.subscriptionId, p.itemKey, p.ts))) continue;
      const res = await updateMessage(p.channel, p.ts, slackDoneMessage(p.summary, line));
      if (!res.ok) console.warn(`[slack-channel] ${p.itemKey}: closing edit in ${p.channel} failed: ${res.error}`);
      closed++;
    }
  } catch (err) {
    console.warn(`[slack-channel] closing ${channel} for ${subscriptionId} failed: ${err instanceof Error ? err.message : err}`);
  }
  return closed;
}

/**
 * Close channel questions that no longer wait, however that happened
 * without an answer passing through announceAnswer: answered by a path
 * that writes the row directly, deferred, moot — at once; gone from the
 * collector's push — after GONE_AFTER_MS. Runs with the Slack DM sweep.
 * An approval post (#714) closes once its ticket is no longer proposed
 * (decided, deleted), is finished, or moved to another map.
 *
 * A derived ask (a blocker question, a step — services/derivedAsks, #696)
 * has no row while open and keeps its id when it opens again: it waits
 * while the live derived set holds it, whatever an older answer's row
 * says; out of that set it is closed at once.
 * Returns how many were closed. Never throws.
 */
export async function sweepChannelPosts(now = new Date()): Promise<number> {
  let closed = 0;
  try {
    const posts = await channelDb.listOpenPosts();
    const derivedOpen = new Map<string, Set<string>>();
    const openDerived = async (fleetId: string, mapId: string): Promise<Set<string>> => {
      let ids = derivedOpen.get(mapId);
      if (!ids) {
        // Lazy, like webhooks.ts: derivedAsks pulls in the node and ask stores.
        const { openDerivedAsks } = await import('./derivedAsks.js');
        ids = new Set((await openDerivedAsks({ fleetId, mapId }, [mapId], now)).filter((r) => !r.ask.moot).map((r) => r.ask.id));
        derivedOpen.set(mapId, ids);
      }
      return ids;
    };
    for (const p of posts) {
      const approval = /^approval:([^:]+):(.+)$/.exec(p.itemKey);
      if (approval) {
        const line = await approvalPostClosing(approval[1], approval[2]);
        if (!line || !(await channelDb.resolvePost(p.subscriptionId, p.itemKey, p.ts))) continue;
        const res = await updateMessage(p.channel, p.ts, slackDoneMessage(p.summary, line));
        if (!res.ok) console.warn(`[slack-channel] ${p.itemKey}: closing edit in ${p.channel} failed: ${res.error}`);
        closed++;
        continue;
      }
      const m = /^ask:([^:]+):(.+)$/.exec(p.itemKey);
      if (!m) continue;
      const [, mapId, askId] = m;
      const fleetId = await fleetEntityDb.getMapFleetId(mapId);
      const derived = isDerivedAsk({ id: askId });
      const missingKey = `${p.subscriptionId}|${p.itemKey}`;
      if (derived && fleetId && (await openDerived(fleetId, mapId)).has(askId)) {
        derivedMissingSince.delete(missingKey);
        continue;
      }
      const row = fleetId ? await asksDb.getAsk({ fleetId, mapId, askId }) : null;
      // An answer from before this post belongs to an earlier time the ask was open.
      const answeredNow = row && row.status !== 'open' && (!row.answeredAt || new Date(row.answeredAt).getTime() >= p.postedAt.getTime());
      let line: string | null;
      if (answeredNow) line = answeredLine(row);
      else if (derived) {
        // Gone for one pass may be a blip (a failed read): closed once it stays gone (webhooks.ts DERIVED_GONE_MS).
        const since = derivedMissingSince.get(missingKey) ?? now.getTime();
        derivedMissingSince.set(missingKey, since);
        line = now.getTime() - since >= DERIVED_GONE_MS ? 'No longer open' : null;
      }
      else if (row && row.status === 'open') line = row.ask.moot ? 'No longer open' : null;
      else line = now.getTime() - p.postedAt.getTime() > GONE_AFTER_MS ? 'No longer open' : null;
      if (!line || !(await channelDb.resolvePost(p.subscriptionId, p.itemKey, p.ts))) continue;
      derivedMissingSince.delete(missingKey);
      const res = await updateMessage(p.channel, p.ts, slackDoneMessage(p.summary, line));
      if (!res.ok) console.warn(`[slack-channel] ${p.itemKey}: closing edit in ${p.channel} failed: ${res.error}`);
      closed++;
    }
  } catch (err) {
    console.warn(`[slack-channel] sweep failed: ${err instanceof Error ? err.message : err}`);
  }
  return closed;
}

/**
 * Who may send a map's activity into a Slack channel (#692): a system
 * admin, or someone whose linked Slack account is a member of that
 * channel. Admin on the map alone is not enough — anyone can make a map,
 * and the bot may sit in other teams' channels on a shared server.
 */
export async function requireSlackChannelRight(url: string, userId: string | null): Promise<void> {
  const channel = slackChannelOfTarget(url);
  if (!channel) return;
  if (!userId) throw new WebhookForbiddenError('Sign in to connect a Slack channel');
  const [u] = await db.select({ isAdmin: users.isAdmin }).from(users).where(eq(users.id, userId));
  if (u?.isAdmin) return;
  const link = await slackDb.getLink(userId);
  if (!link?.verifiedAt) {
    throw new WebhookForbiddenError('Link your Slack account first (Settings → Slack): only a member of the channel may connect it');
  }
  const check = await isChannelMember(channel, link.slackUserId);
  if (check.member) return;
  throw new WebhookForbiddenError(
    check.error
      ? `Could not check that you are in channel ${channel} (Slack: ${check.error}) — invite the bot to it; the app needs channels:read / groups:read`
      : `Your linked Slack account is not a member of channel ${channel} — only its members may connect it`,
  );
}

