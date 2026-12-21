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
 * One thread per ticket (a connection with groupByTicket — on for new
 * connections): a ticket's first event posts a parent message holding its
 * state line ("▶️ Fix the refund retry — in progress"), edited whenever the
 * state changes; the event itself, and every later one of that ticket, is a
 * reply in that thread. Questions and approvals are replies too, also sent
 * to the channel (reply_broadcast) — a broadcast reply is one message with
 * one ts, shown in both places, so the ledger keeps that ts and an edit
 * (answered, decided) changes both. A burst of one ticket's plain events is
 * one reply. Events of no ticket (queue empty, fleet idle) stay top-level.
 * The thread ends when the ticket is done, deleted, or the connection
 * leaves the channel; a ticket whose thread ended, or went quiet for
 * TICKET_THREAD_STALE_MS, starts a new parent — except the rest of the
 * finish that ended it (a final event in the same state within
 * TICKET_THREAD_REJOIN_MS, its parent not known deleted). slack_ticket_threads holds
 * the threads; a reply there reaches the chat with the ticket known
 * (services/slackEvents.ts).
 *
 * Its answerer's copy (#855): a question whose answerer's linked Slack
 * account is in the channel @-mentions them, and they get no DM of it
 * (services/slackChannelCover.ts).
 *
 * Who decides who reads it: the channel's members are not MindBlown
 * users, so only an admin of the map (a workspace-wide channel: the
 * workspace owner) may point a map at a channel — the webhook rules.
 */
import {
  buildIsDonePredicate,
  isDerivedAsk,
  slackChannelApprovalKey,
  slackChannelOfTarget,
  slackChannelPost,
  slackDigestMessage,
  slackDoneMessage,
  slackTicketOf,
  slackTicketParentMessage,
  slackTicketState,
  webhookNodeRef,
  slackAnsweredLine,
  withApproverRole,
} from '@mindblown/core';
import type { AskRow, Node as CoreNode, SlackChannelPost, SlackMessage, SlackTicketState, WebhookPayload } from '@mindblown/core';
import * as channelDb from '../db/slackChannel.js';
import * as threadDb from '../db/slackTicketThreads.js';
import * as hookDb from '../db/webhooks.js';
import * as fleetEntityDb from '../db/fleets.js';
import * as asksDb from '../db/asks.js';
import { userAnswerer } from '../db/answerer.js';
import { isChannelMember, slackCall, slackInteractive, updateMessage, type SlackResult } from '../lib/slack.js';
import { channelMentions } from './slackChannelCover.js';
import { DERIVED_GONE_MS, WebhookForbiddenError, WebhookValidationError, type AttemptResult } from './webhooks.js';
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

/** A ticket thread quiet this long is not replied to any more: the ticket's next event starts a new parent. */
export const TICKET_THREAD_STALE_MS = 24 * 60 * 60 * 1000;
/**
 * A finish comes as several events (status → done, done, a progress
 * write) that need not reach the queue together: the first ends the
 * thread, and each later one opened a parent of its own (Loke-Support
 * #357, 01.12.2026: four "✅ … — done" parents). An event in the same final
 * state within this long after the end goes into the thread it ended.
 */
export const TICKET_THREAD_REJOIN_MS = 10 * 60 * 1000;
/** A claimed thread whose parent never came (its delivery died): taken over after this. */
const CLAIM_STALE_MS = 60_000;
const CLAIM_WAIT_TRIES = 8;
/** Recording a posted parent's ts: tries before giving up. */
const SET_PARENT_TRIES = 5;
/** A reply under a parent someone deleted in Slack: that thread is over. */
const PARENT_GONE = new Set(['thread_not_found', 'message_not_found', 'cannot_reply_to_message']);

/** The ticket a delivery belongs to, in a groupByTicket connection. */
interface TicketJob {
  nodeId: string;
  mapId: string;
  nodeText: string;
  mapName: string;
  state: SlackTicketState;
}

interface Job {
  post: SlackChannelPost;
  subscriptionId: string;
  /** Set: a reply in the ticket's thread; null: a top-level message. */
  ticket: TicketJob | null;
  done: (r: AttemptResult) => void;
}

const queues = new Map<string, Job[]>();
const draining = new Set<string>();
let pause = (): Promise<void> => new Promise((r) => setTimeout(r, 1100));
let claimWait = (): Promise<void> => new Promise((r) => setTimeout(r, 250));

/** Tests: control the wait between posts (and for another delivery's thread parent); start with empty queues. */
export function setSlackChannelPauseForTests(fn: () => Promise<void>): void {
  pause = fn;
  claimWait = fn;
  queues.clear();
  draining.clear();
  missingSince.clear();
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
      const sameTicket = (j: Job) => !!j.ticket && j.subscriptionId === head.subscriptionId && j.ticket.nodeId === head.ticket!.nodeId;
      if (head.post.line !== null && head.ticket) {
        // A burst of one ticket: its plain events waiting go into one thread reply — those before its next question
        // only, so the thread keeps the events' order.
        const plain: Job[] = [];
        for (const j of q) {
          if (!sameTicket(j)) continue;
          if (j.post.line === null || plain.length >= DIGEST_MAX - 1) break;
          plain.push(j);
        }
        for (const j of plain) q.splice(q.indexOf(j), 1);
        batch = [head, ...plain];
      } else if (head.post.line !== null && q.filter((j) => j.post.line !== null && !j.ticket).length >= DIGEST_MIN - 1) {
        // A burst: every plain top-level event waiting goes into one message; questions and ticket threads keep their place.
        const plain = q.filter((j) => j.post.line !== null && !j.ticket).slice(0, DIGEST_MAX - 1);
        for (const j of plain) q.splice(q.indexOf(j), 1);
        batch = [head, ...plain];
      }
      const msg = batch.length > 1 ? slackDigestMessage(batch.map((j) => j.post.line!)) : head.post.message;
      const res = head.ticket ? await postInTicketThread(channel, batch, msg) : await postToChannel(channel, msg);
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

/**
 * The ticket's open thread in this channel, its parent posted first if
 * there is none (claimed before posting: one parent however many first
 * events race). A failed parent post comes back as its Slack result; null
 * = another delivery holds the claim and its parent did not come — this
 * one goes top-level.
 */
async function ticketThread(
  channel: string,
  subscriptionId: string,
  t: TicketJob,
  stateLine: string,
  rejoin: boolean,
): Promise<threadDb.TicketThread | SlackResult | null> {
  // Only the rest of a finish rejoins (`rejoin`: a final batch whose thread's parent is not known gone): a day-quiet
  // thread or a deleted parent must start a new one.
  const rejoinable = async (): Promise<threadDb.TicketThread | null> => {
    if (!rejoin) return null;
    const ended = await threadDb.lastClosedThread(subscriptionId, t.nodeId);
    const fresh =
      ended?.parentTs &&
      ended.closedAt &&
      ended.channel === channel &&
      ended.stateLine === stateLine &&
      Date.now() - ended.closedAt.getTime() < TICKET_THREAD_REJOIN_MS;
    return fresh ? ended : null;
  };
  let open = await threadDb.openThread(subscriptionId, t.nodeId);
  const unrecorded = open && !open.parentTs ? open.pendingParentTs : null;
  if (open && unrecorded) {
    // A parent posted (by any process, before a restart too) whose parent_ts write failed: record it now —
    // replies go under it either way.
    await threadDb
      .setParent(open.id, unrecorded)
      .catch((err) => console.warn(`[slack-channel] ticket ${t.nodeId}: parent ${unrecorded} still not recorded: ${err instanceof Error ? err.message : err}`));
    open = { ...open, parentTs: unrecorded };
  }
  if (open?.parentTs && (open.channel !== channel || Date.now() - open.lastPostAt.getTime() > TICKET_THREAD_STALE_MS)) {
    // Quiet for a day (or left in another channel): that thread is over, a new parent starts.
    await threadDb.closeThread(open.id);
    open = null;
  }
  if (open?.parentTs) return open;
  if (!open) {
    // The same finish again, just after it ended the thread: a reply there, not a new parent. A reopen differs in state.
    const ended = await rejoinable();
    if (ended) return ended;
    const claimed = await threadDb.claimThread({ subscriptionId, mapId: t.mapId, nodeId: t.nodeId, nodeText: t.nodeText, channel, stateLine });
    if (claimed) {
      const res = await postToChannel(channel, slackTicketParentMessage(stateLine, t.mapName));
      if (!res.ok || !res.ts) {
        await threadDb.dropClaim(claimed.id);
        return res;
      }
      // The parent is out: its ts must reach the claim, or the claim goes stale and a second parent follows.
      // First on the claim as pending (a stale claim with it is not dropped; the ticket's next delivery, in
      // any process, records it), then as the parent. Only when both writes fail all their tries is it lost.
      const parentTs = res.ts;
      const tries = async (write: () => Promise<void>): Promise<unknown> => {
        for (let i = 1; ; i++) {
          try {
            await write();
            return null;
          } catch (err) {
            if (i >= SET_PARENT_TRIES) return err;
            await claimWait();
          }
        }
      };
      const pendingErr = await tries(() => threadDb.setPendingParent(claimed.id, parentTs));
      const parentErr = await tries(() => threadDb.setParent(claimed.id, parentTs));
      if (parentErr) {
        const why = (e: unknown) => (e instanceof Error ? e.message : String(e));
        console.warn(
          pendingErr
            ? `[slack-channel] ticket ${t.nodeId}: parent ${parentTs} posted, not recorded: ${why(parentErr)} — the next event may post a second parent`
            : `[slack-channel] ticket ${t.nodeId}: parent ${parentTs} posted, kept as pending: ${why(parentErr)} — the next event records it`,
        );
      }
      return { ...claimed, parentTs: res.ts };
    }
  }
  // Another delivery (another server process) claimed it and is posting the parent.
  for (let i = 0; i < CLAIM_WAIT_TRIES; i++) {
    await claimWait();
    const now = (await threadDb.openThread(subscriptionId, t.nodeId)) ?? (await rejoinable());
    if (now?.parentTs) return now;
    // Posted there, its parent_ts not written (yet): reply under it; that delivery or the next records it.
    if (now?.pendingParentTs) return { ...now, parentTs: now.pendingParentTs };
  }
  await threadDb.dropStaleClaim(subscriptionId, t.nodeId, new Date(Date.now() - CLAIM_STALE_MS));
  return null;
}

/**
 * One ticket's deliveries as a reply in its thread; the parent's line
 * edited to the ticket's new state, the thread ended when the ticket is
 * done. A question or approval is also sent to the channel. Resolves to
 * the reply's result (its ts goes to the question ledger).
 */
async function postInTicketThread(channel: string, batch: Job[], msg: SlackMessage): Promise<SlackResult> {
  const head = batch[0];
  const t = head.ticket!;
  const finalJob = batch.find((j) => j.ticket!.state.final);
  const stateLine = (finalJob ?? batch[batch.length - 1]).ticket!.state.line;
  const lookup = (rejoin: boolean) =>
    ticketThread(channel, head.subscriptionId, t, stateLine, rejoin).catch((err) => {
      console.warn(`[slack-channel] ticket ${t.nodeId}: thread lookup failed, posting top-level: ${err instanceof Error ? err.message : err}`);
      return null;
    });
  let thread = await lookup(finalJob !== undefined);
  if (thread === null) return postToChannel(channel, msg);
  if (!('id' in thread)) return thread;
  const replyIn = (parentTs: string) =>
    slackCall('chat.postMessage', {
      channel,
      thread_ts: parentTs,
      text: msg.text,
      blocks: msg.blocks,
      unfurl_links: false,
      ...(head.post.line === null ? { reply_broadcast: true } : {}),
    });
  let res = await replyIn(thread.parentTs!);
  if (!res.ok && PARENT_GONE.has(res.error ?? '')) {
    // Someone deleted the parent in Slack: that thread is over — a new parent, this event its first reply.
    await threadDb.closeThread(thread.id).catch(() => false);
    thread = await lookup(false);
    if (thread === null) return postToChannel(channel, msg);
    if (!('id' in thread)) return thread;
    res = await replyIn(thread.parentTs!);
  }
  if (!res.ok) return res;
  try {
    await threadDb.noteReply(thread.id);
    if (stateLine !== thread.stateLine) {
      const edit = await updateMessage(thread.channel, thread.parentTs!, slackTicketParentMessage(stateLine, t.mapName));
      if (!edit.ok) console.warn(`[slack-channel] ticket ${t.nodeId}: parent edit in ${channel} failed: ${edit.error}`);
      await threadDb.setStateLine(thread.id, stateLine);
    }
    if (finalJob) await threadDb.closeThread(thread.id, stateLine);
  } catch (err) {
    console.warn(`[slack-channel] ticket ${t.nodeId}: thread bookkeeping failed: ${err instanceof Error ? err.message : err}`);
  }
  return res;
}

/**
 * One delivery to a Slack channel target, through that channel's queue.
 * Resolves once the message carrying it was posted (or refused).
 */
export async function slackChannelAttempt(target: { id: string; url: string; groupByTicket?: boolean }, payload: WebhookPayload): Promise<AttemptResult> {
  const channel = slackChannelOfTarget(target.url);
  if (!channel) return { ok: false, retry: false, status: null, error: 'not a Slack channel target' };
  const mapName = await channelDb.mapName(payload.mapId);
  // A question's answerer in this channel is @-mentioned (#855): the DM sweep leaves it to this post.
  const answerer = payload.event === 'node.question' ? (payload.data as { answerer?: unknown }).answerer : null;
  const mention = typeof answerer === 'string' ? await channelMentions(channel, answerer) : [];
  const post = slackChannelPost(payload, {
    mention,
    mapName,
    fleetId: await fleetEntityDb.getMapFleetId(payload.mapId),
    frontendUrl: FRONTEND_URL,
    interactive: slackInteractive(),
    subscriptionId: target.id,
  });
  const of = target.groupByTicket ? slackTicketOf(payload) : null;
  const ticket: TicketJob | null = of
    ? {
        nodeId: of.nodeId,
        mapId: payload.mapId,
        nodeText: (payload.data as { node?: { text?: string } }).node?.text || 'a ticket',
        mapName,
        state: slackTicketState(payload.event, payload.data, payload.mapId, { frontendUrl: FRONTEND_URL }),
      }
    : null;
  return enqueue(channel, { post, subscriptionId: target.id, ticket });
}

function enqueue(channel: string, job: Omit<Job, 'done'>): Promise<AttemptResult> {
  return new Promise<AttemptResult>((done) => {
    const q = queues.get(channel) ?? [];
    q.push({ ...job, done });
    queues.set(channel, q);
    void drain(channel);
  });
}

/** The body of a state line ("▶️ <link> — in progress" → "<link>"). */
function ticketLabel(stateLine: string): string {
  const cut = stateLine.lastIndexOf(' — ');
  return stateLine.slice(stateLine.indexOf(' ') + 1, cut > 0 ? cut : undefined);
}

/** End a ticket thread and edit its parent to `line`. Never throws. */
async function endTicketThread(t: threadDb.TicketThread, line: string): Promise<void> {
  try {
    if (!t.parentTs) {
      await threadDb.dropClaim(t.id);
      return;
    }
    if (!(await threadDb.closeThread(t.id, line))) return;
    const res = await updateMessage(t.channel, t.parentTs, slackTicketParentMessage(line, await channelDb.mapName(t.mapId)));
    if (!res.ok) console.warn(`[slack-channel] ticket ${t.nodeId}: closing edit in ${t.channel} failed: ${res.error}`);
  } catch (err) {
    console.warn(`[slack-channel] ticket ${t.nodeId}: ending its thread failed: ${err instanceof Error ? err.message : err}`);
  }
}

/** Tickets deleted (or moved off their map): their threads end, the parent says so. Never throws. */
export async function slackTicketsGone(nodeIds: string[]): Promise<void> {
  try {
    for (const t of await threadDb.openThreadsOfNodes(nodeIds)) await endTicketThread(t, `🗑️ ${ticketLabel(t.stateLine)} — deleted or moved off the map`);
  } catch (err) {
    console.warn(`[slack-channel] ending threads of deleted tickets failed: ${err instanceof Error ? err.message : err}`);
  }
}

/**
 * A ticket changed without an event of its own (its PR opened or merged):
 * where it has an open thread whose state line now reads differently, a
 * reply with the new line and the parent edited, through the channel's
 * queue. Never throws.
 */
export async function slackTicketRefresh(node: CoreNode): Promise<void> {
  try {
    for (const t of await threadDb.openThreadsOfNodes([node.id])) {
      if (!t.parentTs || t.mapId !== node.mapId) continue;
      const state = slackTicketState('refresh', { node: webhookNodeRef(node), status: node.status }, node.mapId, { frontendUrl: FRONTEND_URL });
      if (state.line === t.stateLine) continue;
      const sub = await hookDb.getSubscription(t.subscriptionId);
      if (!sub?.active || !sub.groupByTicket || slackChannelOfTarget(sub.url) !== t.channel) continue;
      const mapName = await channelDb.mapName(t.mapId);
      const post: SlackChannelPost = { message: slackTicketParentMessage(state.line, mapName), line: state.line, key: null, summary: `${mapName}: ${state.line}` };
      void enqueue(t.channel, { post, subscriptionId: t.subscriptionId, ticket: { nodeId: node.id, mapId: node.mapId, nodeText: node.text, mapName, state } });
    }
  } catch (err) {
    console.warn(`[slack-channel] refreshing ticket ${node.id} failed: ${err instanceof Error ? err.message : err}`);
  }
}

/** The line an answered question's channel message is rewritten to (core slackAnsweredLine). */
export const answeredLine = slackAnsweredLine;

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
  const by = approval.by ? withApproverRole(await userAnswerer(approval.by), approval.role) : 'The trust policy';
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

/** subscription|itemKey → when a question's post was first seen no longer waiting. A restart only delays a close. */
const missingSince = new Map<string, number>();

/**
 * A subscription leaves a channel (moved to another, or removed): its open
 * questions there are rewritten to `line`, without buttons, and their rows
 * closed — a button left behind would act on a row that now follows the
 * new channel's post, or on none. Its ticket threads there end, their
 * parents edited to say why. Returns how many questions. Never throws.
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
    // Its ticket threads there end too: the next event of those tickets starts a parent where the connection is now.
    for (const t of await threadDb.openThreadsOf(subscriptionId, channel)) await endTicketThread(t, `${t.stateLine} · ${line}`);
  } catch (err) {
    console.warn(`[slack-channel] closing ${channel} for ${subscriptionId} failed: ${err instanceof Error ? err.message : err}`);
  }
  return closed;
}

/**
 * Close channel questions that no longer wait, however that happened
 * without an answer passing through announceAnswer: answered by a path
 * that writes the row directly, deferred, moot — at once; gone from the
 * collector's push — once it stays gone for DERIVED_GONE_MS (a blip is not
 * a close), as the DMs do; its ledger entry is forgotten then, so one that
 * comes back is posted again. Runs with the Slack DM sweep.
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
        missingSince.delete(missingKey);
        continue;
      }
      const row = fleetId ? await asksDb.getAsk({ fleetId, mapId, askId }) : null;
      // An answer from before this post belongs to an earlier time the ask was open.
      const answeredNow = row && row.status !== 'open' && (!row.answeredAt || new Date(row.answeredAt).getTime() >= p.postedAt.getTime());
      let line: string | null;
      const pushedOpen = !derived && row?.status === 'open';
      if (answeredNow) line = answeredLine(row);
      else if (pushedOpen) {
        missingSince.delete(missingKey);
        line = row.ask.moot ? 'No longer open' : null;
      } else {
        // Gone from the derived set or the push: one pass may be a blip (a failed read, a collector's partial
        // push) — closed once it stays gone (webhooks.ts DERIVED_GONE_MS), as the DM sweep closes its DM.
        const since = missingSince.get(missingKey) ?? now.getTime();
        missingSince.set(missingKey, since);
        line = now.getTime() - since >= DERIVED_GONE_MS ? 'No longer open' : null;
      }
      if (!line || !(await channelDb.resolvePost(p.subscriptionId, p.itemKey, p.ts))) continue;
      missingSince.delete(missingKey);
      // A pushed ask that comes back is news again: without this the dedupe ledger would hold it for 24 h.
      if (!derived && !answeredNow) {
        await hookDb.forgetSends('node.question', mapId, [askId]).catch((e) => {
          console.warn(`[slack-channel] ${p.itemKey}: ledger reset failed: ${e instanceof Error ? e.message : e}`);
        });
      }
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
 * A channel name (`mb_team`, no `#`) → its ID, so a person or an agent can
 * connect a channel without digging the ID out of Slack. The bot lacks
 * channels:read, so the name goes through chat.scheduleMessage — which
 * takes a name and answers with the ID — and the scheduled message is
 * deleted at once: nothing ever shows in the channel. Slack resolves only
 * public channel names that way; a private channel needs its ID. System
 * admins only: anyone else is checked for channel membership by ID
 * (requireSlackChannelRight), so they give the ID.
 */
export async function resolveSlackChannelName(name: string, userId: string | null): Promise<string> {
  const viaId = 'give its channel ID instead (Slack: open the channel → its name → About → Channel ID at the bottom)';
  if (!userId) throw new WebhookForbiddenError('Sign in to connect a Slack channel');
  const [u] = await db.select({ isAdmin: users.isAdmin }).from(users).where(eq(users.id, userId));
  if (!u?.isAdmin) throw new WebhookValidationError(`Connecting by channel name needs a system admin — ${viaId}`);
  const postAt = Math.floor(Date.now() / 1000) + 3600;
  const r = await slackCall('chat.scheduleMessage', { channel: name, post_at: postAt, text: 'MindBlown channel check' });
  const id = r.channel;
  const scheduled = typeof r.data?.scheduled_message_id === 'string' ? r.data.scheduled_message_id : null;
  if (id && scheduled) {
    const del = await slackCall('chat.deleteScheduledMessage', { channel: id, scheduled_message_id: scheduled });
    if (!del.ok) console.warn(`[slack-channel] could not delete the name check in ${id}: ${del.error}`);
  }
  if (r.ok && id && /^[CG][A-Z0-9]{8,20}$/.test(id)) return id;
  if (r.error === 'not_in_channel') throw new WebhookValidationError(`Invite the bot to #${name} first (/invite @MindBlown in the channel)`);
  if (r.error === 'channel_not_found') {
    throw new WebhookValidationError(`Slack knows no public channel #${name} — check the name; for a private channel ${viaId}, and invite the bot (/invite @MindBlown)`);
  }
  throw new WebhookValidationError(`Slack could not look up #${name} (${r.error ?? 'no channel in its answer'}) — ${viaId}`);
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

