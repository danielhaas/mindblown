/**
 * Outgoing webhooks — a map or a whole workspace subscribes a URL to its
 * events; first consumer: the Tracer avatar's session hub.
 *
 * Where the events come from:
 *
 *   node.status_changed / node.done / node.claimed / node.released /
 *   node.blocked — every `node:updated` the server broadcasts to map
 *     viewers (ws.ts `onBroadcast`). Every writer — routes, MCP, pulls,
 *     the stale-claim sweeper, GitHub ingest — already broadcasts, so
 *     tapping the broadcast covers them all without touching each.
 *     node.blocked once per node until its blocker is cleared (ledger).
 *   queue.empty   — a pull that found nothing claimable (orchestration
 *     announcePull → `noteQueueState`). Edge-triggered per map: once when
 *     the queue runs dry, again only after a grant from that map.
 *   node.question — an ask that is new (or re-opened) in a collector push
 *     (routes/asks → `emitOpenedAsks`), once per ask until it is answered.
 *     Asks MindBlown derives from the nodes (a blocker question, a stalled
 *     ticket, a person's step — services/derivedAsks) are never pushed: a
 *     one-minute sweep (`runDerivedQuestionSweep`, #696) emits the open
 *     ones of every map a node.question subscription hears.
 *   ticket.proposed — the same broadcast tap: a `node:created` whose
 *     approval stamp (#492) is proposed, or a `node:updated` that wrote the
 *     stamp to proposed (sent back after an untrusted issue edit, #605).
 *     Opt-in: only a subscription that names it hears it — an empty
 *     event list ("every event") does not (core OPT_IN_WEBHOOK_EVENTS).
 *     Once per ticket until a `node:updated` writes it approved or
 *     rejected (routes/approvals announceApproval) — a later proposal is
 *     news again. A Slack channel posts it with Approve / Reject and edits
 *     it once decided (#714, services/slackChannel.ts). A proposal
 *     (Contributions 4/5) never sends it: the deciders read proposals in
 *     the daily mail, batched per map.
 *
 * The dedupe ledger (`webhook_sent`, db/webhooks claimSends): node.question
 * (key = ask id), node.blocked and ticket.proposed (node id) and
 * queue.empty (the map) go out at most once per (event, map, key) within
 * 24 h unless the state was reset in between — the ask answered
 * (routes/asks → `forgetAnswered`), the blocker cleared, the ticket
 * decided, a ticket granted. It is persisted, so neither an API
 * restart nor an ask that drops out of one push and comes back in the next
 * (two orchestrator hosts pushing one map, a collector sweep that failed
 * once) announces it again: in November 2026 that re-sent the same ~50
 * open asks ~300 times an hour. Sent and suppressed counts per hour, map
 * and event land in `webhook_event_stats` (GET …/webhooks/stats).
 *   node.behind   — health is time-driven, so a sweep (`runBehindSweep`)
 *     compares each watched map's leaves against the last sweep. The first
 *     sweep after a start only seeds — a restart does not re-announce
 *     every overdue ticket.
 *   fleet.waiting_on_human — the same sweep timer (`runWaitingOnHumanSweep`)
 *     reads every fleet a subscription hears (services/waitingOnHumans):
 *     idle (no active claims, every worker parked or idle) and something
 *     waits on a person → one event per person to the fleet maps'
 *     webhooks; again when the counts grow; at most once per 2 h per fleet
 *     and person (core waitingAlertDue). The memory lives in this process —
 *     a restart may announce an idle stretch once more.
 *
 * A Slack channel target (#692, url `slack:<channel>`) is posted to that
 * channel instead (services/slackChannel.ts) — same events, ledger and
 * retry schedule, no signature.
 *
 * Delivery: POST JSON, headers
 *   X-MindBlown-Event, X-MindBlown-Delivery (payload id, stable across
 *   retries), X-MindBlown-Timestamp (unix seconds of this attempt),
 *   X-MindBlown-Signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<body>")>.
 * 2xx = delivered. Network error, timeout, 408, 429 and 5xx are retried
 * after 10 s, 1 min, 5 min, 30 min; any other status is final. Retries
 * live in this process — a restart drops the pending ones. The outcome of
 * the latest attempt lands on the subscription (lastStatus / lastError).
 *
 * Nothing is sent until `startWebhooks()` (index.ts) — imported in tests,
 * the emitters are no-ops.
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  buildIsDonePredicate,
  isDerivedAsk,
  isWebhookEvent,
  leafHealth,
  summarizeWaiting,
  ticketProposedData,
  waitingAlertDue,
  webhookEventsForNodeUpdate,
  webhookNodeRef,
  WEBHOOK_EVENTS,
  WEBHOOK_PING_EVENT,
  webhookHears,
  SLACK_TARGET_PREFIX,
  slackChannelAskKey,
  slackChannelOfTarget,
  validateSlackChannelId,
  slackChannelName,
} from '@mindblown/core';
import type {
  Ask,
  FleetWaitingOnHumanData,
  FleetWaitingOnHumans,
  Node as CoreNode,
  PersonWaiting,
  StatusDef,
  WaitingAlertState,
  WaitingItem,
  WebhookEvent,
  WebhookEventStat,
  WebhookPayload,
  WebhookSubscription,
} from '@mindblown/core';
import * as hookDb from '../db/webhooks.js';
import * as mapDb from '../db/maps.js';
import { proposalNodeIds } from '../db/proposals.js';
import * as fleetEntityDb from '../db/fleets.js';
import { decrypt, encrypt, isEncrypted } from '../crypto.js';
import { slackConfigured } from '../lib/slack.js';

export const RETRY_DELAYS_MS = [10_000, 60_000, 5 * 60_000, 30 * 60_000];
const ATTEMPT_TIMEOUT_MS = 10_000;
const BEHIND_SWEEP_MS = 5 * 60_000;
const QUESTION_SWEEP_MS = 60_000;
/** A derived ask missing this long has closed (shorter: a blip — a failed read, a restart's first pass). Shared with slackChannel. */
export const DERIVED_GONE_MS = 10 * 60_000;

let started = false;
let sweepTimer: ReturnType<typeof setInterval> | null = null;
let questionTimer: ReturnType<typeof setInterval> | null = null;

/** Turn delivery on (index.ts, once the server listens). */
export function startWebhooks(opts: { sweepMs?: number; questionSweepMs?: number } = {}): void {
  started = true;
  const qms = opts.questionSweepMs ?? QUESTION_SWEEP_MS;
  if (!questionTimer && qms > 0) {
    questionTimer = setInterval(() => {
      runDerivedQuestionSweep().catch((err) => console.warn('[webhooks] question sweep failed:', err instanceof Error ? err.message : err));
    }, qms);
    questionTimer.unref?.();
  }
  if (sweepTimer) return;
  const ms = opts.sweepMs ?? BEHIND_SWEEP_MS;
  if (ms > 0) {
    sweepTimer = setInterval(() => {
      hookDb.pruneLedger().catch((err) => console.warn('[webhooks] ledger prune failed:', err instanceof Error ? err.message : err));
      runBehindSweep().catch((err) => console.warn('[webhooks] behind sweep failed:', err instanceof Error ? err.message : err));
      runWaitingOnHumanSweep().catch((err) => console.warn('[webhooks] waiting-on-human sweep failed:', err instanceof Error ? err.message : err));
    }, ms);
    sweepTimer.unref?.();
  }
}

/** Tests: back to the imported state. */
export function resetWebhooksForTests(): void {
  started = false;
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
  if (questionTimer) clearInterval(questionTimer);
  questionTimer = null;
  scopeCache = null;
  emptyQueues.clear();
  behindByMap.clear();
  waitingAlerts.clear();
}

// ── Subscriptions ───────────────────────────────────────────────

export class WebhookValidationError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'WebhookValidationError';
  }
}

/** A workspace-wide subscription hears maps the caller may not see — only the workspace owner manages one. */
export class WebhookForbiddenError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'WebhookForbiddenError';
  }
}

async function requireWorkspaceOwner(workspaceId: string, userId: string | null): Promise<void> {
  if (!userId || (await hookDb.workspaceOwner(workspaceId)) !== userId) {
    throw new WebhookForbiddenError('Only the workspace owner may manage a workspace-wide webhook');
  }
}

export function validateUrl(url: unknown): string {
  if (typeof url !== 'string' || !url.trim()) throw new WebhookValidationError('url is required');
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new WebhookValidationError(`url is not a URL: ${url}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new WebhookValidationError('url must be http(s)');
  if (parsed.username || parsed.password) throw new WebhookValidationError('url must not carry credentials — the signature authenticates');
  return parsed.toString();
}

/** The stored target: an http(s) URL, or `slack:<channel>` for a Slack channel (#692). Exactly one of the two. */
export function validateTarget(url: unknown, slackChannel: unknown): string {
  if (slackChannel === undefined || slackChannel === null) return validateUrl(url);
  if (url !== undefined && url !== null) throw new WebhookValidationError('Give either url or slackChannel, not both');
  const bad = validateSlackChannelId(slackChannel);
  if (bad) throw new WebhookValidationError(bad);
  if (!slackConfigured()) throw new WebhookValidationError('Slack is not configured on this server (SLACK_BOT_TOKEN) — a Slack channel target cannot deliver');
  return `${SLACK_TARGET_PREFIX}${(slackChannel as string).trim()}`;
}

/** validateTarget, with a public channel name (`#mb_team`) looked up to its ID first (system admins only). */
async function resolveTarget(url: unknown, slackChannel: unknown, userId: string | null): Promise<string> {
  const name = slackChannel !== undefined && slackChannel !== null && validateSlackChannelId(slackChannel) ? slackChannelName(slackChannel) : null;
  if (!name) return validateTarget(url, slackChannel);
  if (url !== undefined && url !== null) throw new WebhookValidationError('Give either url or slackChannel, not both');
  if (!slackConfigured()) throw new WebhookValidationError('Slack is not configured on this server (SLACK_BOT_TOKEN) — a Slack channel target cannot deliver');
  const id = await (await import('./slackChannel.js')).resolveSlackChannelName(name, userId);
  return validateTarget(undefined, id);
}

export function validateEvents(events: unknown): WebhookEvent[] {
  if (events === undefined || events === null) return [];
  if (!Array.isArray(events)) throw new WebhookValidationError('events must be an array');
  const bad = events.filter((e) => typeof e !== 'string' || !isWebhookEvent(e));
  if (bad.length > 0) throw new WebhookValidationError(`Unknown event(s): ${bad.join(', ')}. Known: ${WEBHOOK_EVENTS.join(', ')}`);
  return [...new Set(events as WebhookEvent[])];
}

function sealSecret(secret: string): string {
  return process.env.ENCRYPTION_KEY ? encrypt(secret) : secret;
}

function openSecret(stored: string): string {
  return isEncrypted(stored) ? decrypt(stored) : stored;
}

export interface CreateWebhookInput {
  /** An http(s) URL — or, instead, `slackChannel`. */
  url?: unknown;
  /** A Slack channel id (#692): post to that channel with the bot token instead of a URL. */
  slackChannel?: unknown;
  events?: unknown;
  /** A Slack channel: one thread per ticket. Default true for a channel (false for a URL, where it means nothing). */
  groupByTicket?: unknown;
  /** 'workspace' = every map of the map's workspace. Default 'map'. */
  scope?: unknown;
  description?: unknown;
  /** Bring your own; else generated. Min 16 chars. */
  secret?: unknown;
}

/** The new subscription plus its secret — the only time the secret is shown. */
export async function createWebhook(
  mapId: string,
  input: CreateWebhookInput,
  userId: string | null,
): Promise<WebhookSubscription & { secret: string }> {
  const url = await resolveTarget(input.url, input.slackChannel, userId);
  if (slackChannelOfTarget(url)) await (await import('./slackChannel.js')).requireSlackChannelRight(url, userId);
  const events = validateEvents(input.events);
  if (input.groupByTicket !== undefined) validateGroupByTicket(input.groupByTicket);
  const scope = input.scope ?? 'map';
  if (scope !== 'map' && scope !== 'workspace') throw new WebhookValidationError("scope must be 'map' or 'workspace'");
  if (input.secret !== undefined && (typeof input.secret !== 'string' || input.secret.length < 16)) {
    throw new WebhookValidationError('secret must be a string of at least 16 characters');
  }
  const workspaceId = await hookDb.workspaceOfMap(mapId);
  if (!workspaceId) throw new WebhookValidationError(`Map ${mapId} not found`);
  if (scope === 'workspace') await requireWorkspaceOwner(workspaceId, userId);
  const secret = (input.secret as string | undefined) ?? randomBytes(32).toString('hex');
  const sub = await hookDb.createSubscription({
    workspaceId,
    mapId: scope === 'map' ? mapId : null,
    url,
    secret: sealSecret(secret),
    events,
    groupByTicket: input.groupByTicket === undefined ? !!slackChannelOfTarget(url) : validateGroupByTicket(input.groupByTicket),
    description: typeof input.description === 'string' && input.description.trim() ? input.description.trim().slice(0, 500) : null,
    createdBy: userId,
  });
  scopeCache = null;
  if (sub.mapId && hearsChannelQuestions(sub)) void backfillOpenQuestions(sub.id, sub.mapId).catch(() => {});
  return { ...sub, secret };
}

function validateGroupByTicket(v: unknown): boolean {
  if (typeof v !== 'boolean') throw new WebhookValidationError('groupByTicket must be a boolean');
  return v;
}

/** A subscription seen through a map: its own, or one of its workspace. Null = not visible there. */
export async function getWebhookForMap(mapId: string, id: string): Promise<WebhookSubscription | null> {
  const sub = await hookDb.getSubscription(id);
  if (!sub) return null;
  if (sub.mapId === mapId) return sub;
  if (sub.mapId === null && sub.workspaceId === (await hookDb.workspaceOfMap(mapId))) return sub;
  return null;
}

export async function listWebhooks(mapId: string): Promise<WebhookSubscription[]> {
  const workspaceId = await hookDb.workspaceOfMap(mapId);
  return workspaceId ? hookDb.listForMap(mapId, workspaceId) : [];
}

export async function updateWebhook(
  sub: WebhookSubscription,
  patch: { url?: unknown; slackChannel?: unknown; events?: unknown; groupByTicket?: unknown; active?: unknown; description?: unknown },
  userId: string | null,
): Promise<WebhookSubscription | null> {
  if (sub.mapId === null) await requireWorkspaceOwner(sub.workspaceId, userId);
  const out: hookDb.UpdateSubscriptionPatch = {};
  if (patch.url !== undefined || patch.slackChannel !== undefined) {
    out.url = await resolveTarget(patch.url, patch.slackChannel, userId);
    if (slackChannelOfTarget(out.url)) await (await import('./slackChannel.js')).requireSlackChannelRight(out.url, userId);
  }
  if (patch.events !== undefined) out.events = validateEvents(patch.events);
  if (patch.groupByTicket !== undefined) out.groupByTicket = validateGroupByTicket(patch.groupByTicket);
  if (patch.active !== undefined) {
    if (typeof patch.active !== 'boolean') throw new WebhookValidationError('active must be a boolean');
    out.active = patch.active;
  }
  if (patch.description !== undefined) {
    out.description = typeof patch.description === 'string' && patch.description.trim() ? patch.description.trim().slice(0, 500) : null;
  }
  if (Object.keys(out).length === 0) throw new WebhookValidationError('Nothing to update (url or slackChannel, events, groupByTicket, active, description)');
  const updated = await hookDb.updateSubscription(sub.id, out);
  scopeCache = null;
  if (!updated) return updated;
  const oldChannel = slackChannelOfTarget(sub.url);
  const moved = oldChannel !== null && sub.url !== updated.url;
  const backfill = !!updated.mapId && hearsChannelQuestions(updated) && (!hearsChannelQuestions(sub) || sub.url !== updated.url);
  if (moved || backfill) {
    void (async () => {
      // Moved: the old channel's questions say so and lose their buttons — one (subscription, question) row follows the new post.
      if (moved) await (await import('./slackChannel.js')).closeChannelPosts(sub.id, oldChannel, 'Moved to another channel');
      // Moved to another channel, resumed, or newly hearing questions: the open ones go there now.
      // A move closed every open question in the old channel, so all of them move — no cap.
      if (backfill) await backfillOpenQuestions(updated.id, updated.mapId!, moved ? Infinity : BACKFILL_MAX);
    })().catch(() => {});
  }
  return updated;
}

const hearsChannelQuestions = (s: WebhookSubscription) => s.active && !!slackChannelOfTarget(s.url) && wantsEvent(s.events, 'node.question');

/** At most this many open questions go to a channel when it starts hearing a map (the Questions card has the rest). */
export const BACKFILL_MAX = 25;

/**
 * A Slack channel that starts hearing a map's questions (connected, moved,
 * resumed, node.question ticked) gets the ones already open: the dedupe
 * ledger is per map, so without this a new channel would only see
 * questions asked after it joined — those already open went to the map's
 * other subscribers. Questions the channel already shows are skipped.
 * Most pressing first (the inbox order), capped at BACKFILL_MAX.
 * Returns how many were posted. Exported for tests.
 */
export async function backfillOpenQuestions(subId: string, mapId: string, max = BACKFILL_MAX): Promise<number> {
  if (!started) return 0;
  const target = await hookDb.getDeliveryTarget(subId);
  const channel = target ? slackChannelOfTarget(target.url) : null;
  if (!target || !channel || !wantsEvent(target.events, 'node.question')) return 0;
  const [fleetId, workspaceId] = await Promise.all([fleetEntityDb.getMapFleetId(mapId), hookDb.workspaceOfMap(mapId)]);
  // A map without a fleet has no inbox (asksInbox.mapInbox).
  // An archived map waits on no one (asksInbox.fleetInbox leaves it out too).
  if (!fleetId || !workspaceId || (await hookDb.mapArchived(mapId))) return 0;
  const [{ inbox }, channelDb] = await Promise.all([import('./asksInbox.js'), import('../db/slackChannel.js')]);
  const open = (await inbox({ fleetId, mapId }, { status: 'open' }, true)).items.filter((r) => r.status === 'open' && !r.ask.moot);
  let sent = 0;
  for (const r of open) {
    if (sent >= max) break;
    // Each post waits its turn (~1 s): paused, moved or removed meanwhile → stop.
    const now = await hookDb.getSubscription(subId);
    if (!now || !hearsChannelQuestions(now) || now.url !== target.url) break;
    const posts = await channelDb.openPosts(slackChannelAskKey(mapId, r.ask.id));
    if (posts.some((p) => p.subscriptionId === subId && p.channel === channel)) continue;
    const payload: WebhookPayload = { id: randomUUID(), event: 'node.question', occurredAt: new Date().toISOString(), workspaceId, mapId, data: questionItem(r.ask).data };
    await deliver(target, payload);
    sent++;
  }
  return sent;
}

export async function deleteWebhook(sub: WebhookSubscription, userId: string | null): Promise<boolean> {
  if (sub.mapId === null) await requireWorkspaceOwner(sub.workspaceId, userId);
  // Its open questions in the channel lose their buttons first — the rows go with the subscription.
  const channel = slackChannelOfTarget(sub.url);
  if (channel) await (await import('./slackChannel.js')).closeChannelPosts(sub.id, channel, 'Channel disconnected from MindBlown');
  const ok = await hookDb.deleteSubscription(sub.id);
  scopeCache = null;
  return ok;
}

// ── Delivery ────────────────────────────────────────────────────

export function signWebhook(secret: string, timestamp: number, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

export interface AttemptResult {
  ok: boolean;
  /** Worth another try (network error, timeout, 408, 429, 5xx). */
  retry: boolean;
  status: number | null;
  error: string | null;
}

async function attempt(target: hookDb.DeliveryTarget, payload: WebhookPayload, body: string): Promise<AttemptResult> {
  const timestamp = Math.floor(Date.now() / 1000);
  let result: AttemptResult;
  if (slackChannelOfTarget(target.url)) {
    // A Slack channel (#692): through that channel's queue, with the bot token — no signature.
    // Loaded on use: URL-only installs (and their tests) never touch the Slack modules.
    const { slackChannelAttempt } = await import('./slackChannel.js');
    result = await slackChannelAttempt(target, payload).catch((err) => ({
      ok: false,
      retry: true,
      status: null,
      error: err instanceof Error ? err.message : String(err),
    }));
    await hookDb.recordDelivery(target.id, result.status, result.error).catch(() => {});
    return result;
  }
  try {
    const res = await fetch(target.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'MindBlown-Webhooks/1',
        'x-mindblown-event': payload.event,
        'x-mindblown-delivery': payload.id,
        'x-mindblown-timestamp': String(timestamp),
        'x-mindblown-signature': signWebhook(openSecret(target.secret), timestamp, body),
      },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
    });
    const ok = res.status >= 200 && res.status < 300;
    result = {
      ok,
      retry: !ok && (res.status === 408 || res.status === 429 || res.status >= 500),
      status: res.status,
      error: ok ? null : `HTTP ${res.status}`,
    };
  } catch (err) {
    result = { ok: false, retry: true, status: null, error: err instanceof Error ? err.message : String(err) };
  }
  await hookDb.recordDelivery(target.id, result.status, result.error).catch(() => {});
  return result;
}

/** One target, with the retry schedule. Resolves after the first attempt; retries run on timers. */
function deliver(target: hookDb.DeliveryTarget, payload: WebhookPayload, tryNo = 0): Promise<AttemptResult> {
  const body = JSON.stringify(payload);
  return attempt(target, payload, body).then((r) => {
    if (!r.ok && r.retry && tryNo < RETRY_DELAYS_MS.length) {
      const t = setTimeout(() => {
        if (started) void deliver(target, payload, tryNo + 1);
      }, RETRY_DELAYS_MS[tryNo]);
      t.unref?.();
    } else if (!r.ok) {
      console.warn(`[webhooks] ${payload.event} ${payload.id} → ${target.url} failed for good: ${r.error}`);
    }
    return r;
  });
}

/** A `ping` to one subscription, now, no retries — the "is it wired up" button. */
export async function pingWebhook(id: string, mapId: string): Promise<AttemptResult | null> {
  const target = await hookDb.getDeliveryTarget(id);
  const workspaceId = await hookDb.workspaceOfMap(mapId);
  if (!target || !workspaceId) return null;
  const payload: WebhookPayload = {
    id: randomUUID(),
    event: WEBHOOK_PING_EVENT,
    occurredAt: new Date().toISOString(),
    workspaceId,
    mapId,
    data: { subscriptionId: id },
  };
  return attempt(target, payload, JSON.stringify(payload));
}

// "Is anyone listening on this map?" — answered from memory so the hot
// path (every node:updated) costs no query when nobody subscribed.
// Dropped on every subscription write in this process.
let scopeCache: { maps: Set<string>; workspaces: Set<string> } | null = null;
const workspaceByMap = new Map<string, string>();

async function listened(mapId: string): Promise<string | null> {
  if (!scopeCache) {
    const rows = await hookDb.activeScopes();
    scopeCache = {
      maps: new Set(rows.filter((r) => r.mapId).map((r) => r.mapId!)),
      workspaces: new Set(rows.filter((r) => !r.mapId).map((r) => r.workspaceId)),
    };
  }
  if (scopeCache.maps.size === 0 && scopeCache.workspaces.size === 0) return null;
  let ws = workspaceByMap.get(mapId);
  if (!ws) {
    ws = (await hookDb.workspaceOfMap(mapId)) ?? undefined;
    if (!ws) return null;
    workspaceByMap.set(mapId, ws);
  }
  return scopeCache.maps.has(mapId) || scopeCache.workspaces.has(ws) ? ws : null;
}

/** One event to emit; with a `dedupeKey` it goes through the ledger (at most once per 24 h until reset). */
export interface EmitItem {
  event: WebhookEvent;
  data: Record<string, unknown>;
  dedupeKey?: string;
}

/**
 * Send these events of one map to every subscription that wants them,
 * minus the keyed ones the ledger already sent; count both per event.
 * Never throws — an event source must not fail because a receiver did.
 */
export async function emitWebhookEvents(mapId: string, items: EmitItem[]): Promise<void> {
  if (!started || items.length === 0) return;
  try {
    const workspaceId = await listened(mapId);
    if (!workspaceId) return;
    const targets = await hookDb.getDeliveryTargets(mapId, workspaceId);
    const heard = items.filter((i) => targets.some((t) => wantsEvent(t.events, i.event)));
    const out: EmitItem[] = [];
    const counts = new Map<WebhookEvent, { sent: number; suppressed: number }>();
    for (const event of new Set(heard.map((i) => i.event))) {
      const mine = heard.filter((i) => i.event === event);
      const keys = mine.filter((i) => i.dedupeKey !== undefined).map((i) => i.dedupeKey!);
      const fresh = keys.length > 0 ? await hookDb.claimSends(event, mapId, keys) : new Set<string>();
      for (const i of mine) {
        const go = i.dedupeKey === undefined || fresh.delete(i.dedupeKey); // delete: a key twice in one batch goes once
        const c = counts.get(event) ?? { sent: 0, suppressed: 0 };
        if (go) c.sent++;
        else c.suppressed++;
        counts.set(event, c);
        if (go) out.push(i);
      }
    }
    for (const [event, c] of counts) await hookDb.countEvent(mapId, event, c.sent, c.suppressed).catch(() => {});
    const occurredAt = new Date().toISOString();
    for (const { event, data } of out) {
      const payload: WebhookPayload = { id: randomUUID(), event, occurredAt, workspaceId, mapId, data };
      for (const t of targets) {
        if (wantsEvent(t.events, event)) void deliver(t, payload).catch(() => {});
      }
    }
  } catch (err) {
    console.warn(`[webhooks] emit on map ${mapId} failed:`, err instanceof Error ? err.message : err);
  }
}

/** The state behind these keys was reset — the next event for them is news. Never throws. */
async function forgetSent(event: WebhookEvent, mapId: string, keys: string[]): Promise<void> {
  if (!started || keys.length === 0) return;
  try {
    if (!(await listened(mapId))) return;
    await hookDb.forgetSends(event, mapId, keys);
  } catch (err) {
    console.warn(`[webhooks] ledger reset on map ${mapId} failed:`, err instanceof Error ? err.message : err);
  }
}

/** An ask was answered (or deferred / delegated): a re-opened one announces again. */
export function forgetAnswered(mapId: string | null, askId: string): Promise<void> {
  return mapId ? forgetSent('node.question', mapId, [askId]) : Promise.resolve();
}

/** The map's traffic per event over the last 24 h (the webhook settings / Fleet tab). */
export function webhookStats(mapId: string): Promise<WebhookEventStat[]> {
  return hookDb.eventStats(mapId);
}

// ── Event sources ───────────────────────────────────────────────

/**
 * ticket.proposed for a node a broadcast carries, if it waits for approval
 * now (proposed, not done) — keyed by the node: once per proposal.
 */
function proposedItems(node: CoreNode, workflow: StatusDef[]): EmitItem[] {
  if (node.approval?.state !== 'proposed') return [];
  if (node.status === 'done' || node.status === 'cancelled' || buildIsDonePredicate(workflow)(node.status)) return [];
  return [{ event: 'ticket.proposed', data: ticketProposedData(node) as unknown as Record<string, unknown>, dedupeKey: node.id }];
}

/** ws.ts broadcast tap: node:updated → status / claim / blocker / approval events; node:created → approval. */
export async function handleBroadcast(mapId: string, message: unknown): Promise<void> {
  if (!started) return;
  const m = message as { type?: unknown; fields?: unknown; node?: unknown };
  if (m?.type === 'node:created' && m.node) {
    const node = m.node as CoreNode;
    if (node.approval?.state !== 'proposed') return;
    try {
      if (!(await listened(mapId))) return;
      // A proposal (Contributions 4/5) is no ping: the deciders get it in the daily mail.
      if ((await proposalNodeIds([node.id])).size > 0) return;
      await emitWebhookEvents(mapId, proposedItems(node, (await mapDb.getStatusWorkflow(mapId)) ?? []));
    } catch (err) {
      console.warn(`[webhooks] node:created on map ${mapId} failed:`, err instanceof Error ? err.message : err);
    }
    return;
  }
  if (m?.type === 'node:deleted') {
    // Deleted (or moved off the map): a Slack ticket thread of it ends.
    const d = message as { nodeId?: unknown; deletedIds?: unknown };
    const ids = (Array.isArray(d.deletedIds) ? d.deletedIds : [d.nodeId]).filter((x): x is string => typeof x === 'string');
    try {
      if (ids.length === 0 || !(await listened(mapId))) return;
      await (await import('./slackChannel.js')).slackTicketsGone(ids);
    } catch (err) {
      console.warn(`[webhooks] node:deleted on map ${mapId} failed:`, err instanceof Error ? err.message : err);
    }
    return;
  }
  if (m?.type !== 'node:updated' || !Array.isArray(m.fields) || !m.node) return;
  try {
    if (!(await listened(mapId))) return;
    const fields = m.fields as string[];
    const node = m.node as CoreNode;
    // A PR opened / merged is no event; a Slack ticket thread shows it in its state line.
    if (fields.includes('linkedPr')) await (await import('./slackChannel.js')).slackTicketRefresh(node);
    const approval = fields.includes('approval');
    const workflow = fields.includes('status') || approval ? ((await mapDb.getStatusWorkflow(mapId)) ?? []) : [];
    // A blocker announces once; clearing it makes the next one news.
    if (fields.includes('blockedReason') && !node.blockedReason) await forgetSent('node.blocked', mapId, [node.id]);
    // A proposal announces once; a decision (approved, rejected) makes the next proposal news.
    if (approval && node.approval?.state !== 'proposed') await forgetSent('ticket.proposed', mapId, [node.id]);
    await emitWebhookEvents(mapId, [
      ...webhookEventsForNodeUpdate(fields, node, workflow).map((e) => (e.event === 'node.blocked' ? { ...e, dedupeKey: node.id } : e)),
      ...(approval && node.approval?.state === 'proposed' && (await proposalNodeIds([node.id])).size === 0 ? proposedItems(node, workflow) : []),
    ]);
  } catch (err) {
    console.warn(`[webhooks] node:updated on map ${mapId} failed:`, err instanceof Error ? err.message : err);
  }
}

/**
 * Maps whose queue last read empty — queue.empty fires on the edge into
 * this set. It only spares the ledger a query per dry pull; the ledger
 * (key = the map) is what holds across a restart.
 */
const emptyQueues = new Set<string>();
const QUEUE_KEY = 'queue';

/** A pull's verdict for one map: empty (nothing claimable) or not (a ticket was granted). Resolves once the ledger is written. */
export async function noteQueueState(mapId: string, empty: boolean, data: Record<string, unknown> = {}): Promise<void> {
  if (!empty) {
    emptyQueues.delete(mapId);
    await forgetSent('queue.empty', mapId, [QUEUE_KEY]);
    return;
  }
  if (emptyQueues.has(mapId)) return;
  emptyQueues.add(mapId);
  await emitWebhookEvents(mapId, [{ event: 'queue.empty', data, dedupeKey: QUEUE_KEY }]);
}

/**
 * New or re-opened asks of a collector push → node.question, one per ask
 * on a map — through the ledger, so an ask a push "opens" again without
 * an answer in between (it dropped out of the last push) stays quiet.
 */
function questionItem(ask: Ask): EmitItem {
  return {
    event: 'node.question',
    dedupeKey: ask.id,
    data: {
      askId: ask.id,
      question: ask.question,
      author: ask.question_author,
      options: ask.options ?? [],
      answerer: ask.answerer,
      hint: ask.hint,
      title: ask.title,
      url: ask.url,
      ticket: ask.ticket,
      sources: ask.sources ?? [],
      node: ask.unblocks?.node_id ? { id: ask.unblocks.node_id, text: ask.unblocks.node_title, claimedBySession: ask.unblocks.claimed_by } : null,
    },
  };
}

export async function emitOpenedAsks(opened: Array<{ mapId: string | null; ask: Ask }>): Promise<void> {
  if (!started) return;
  const byMap = new Map<string, EmitItem[]>();
  for (const { mapId, ask } of opened) {
    if (!mapId || ask.moot) continue;
    const list = byMap.get(mapId) ?? [];
    list.push(questionItem(ask));
    byMap.set(mapId, list);
  }
  for (const [mapId, items] of byMap) await emitWebhookEvents(mapId, items);
}

/** Unarchived maps a subscription hears this event on. */
async function watchedMaps(event: WebhookEvent): Promise<Set<string>> {
  const scopes = (await hookDb.activeScopes()).filter((s) => wantsEvent(s.events, event));
  const mapIds = new Set(scopes.filter((s) => s.mapId).map((s) => s.mapId!));
  for (const id of await hookDb.mapsOfWorkspaces([...new Set(scopes.filter((s) => !s.mapId).map((s) => s.workspaceId))])) mapIds.add(id);
  return mapIds;
}

/**
 * One pass: the open derived asks of every map heard for node.question →
 * node.question (#696). Exported for tests.
 *
 * A derived ask has no row while open and keeps its id when it opens
 * again, so the ledger itself tracks it, restart-proof: a key still open
 * is touched (it never ages past the 24 h window into a repeat), a key
 * not seen open for DERIVED_GONE_MS is forgotten (closed by an answer or
 * not, its next opening is news — a one-pass blip, a read that failed,
 * is not), only a key not in the ledger is sent.
 */
export async function runDerivedQuestionSweep(now = new Date()): Promise<number> {
  if (!started) return 0;
  const mapIds = await watchedMaps('node.question');
  if (mapIds.size === 0) return 0;
  // Lazy: derivedAsks pulls in the node / ask stores, which webhook-only importers (and their test mocks) don't need.
  const { openDerivedAsks } = await import('./derivedAsks.js');
  let sent = 0;
  for (const mapId of mapIds) {
    try {
      const fleetId = await fleetEntityDb.getMapFleetId(mapId);
      // A map without a fleet has no inbox (asksInbox.mapInbox): nothing to ask from.
      if (!fleetId) continue;
      const open = (await openDerivedAsks({ fleetId, mapId }, [mapId], now)).map((r) => r.ask).filter((a) => !a.moot);
      const openIds = new Set(open.map((a) => a.id));
      const known = (await hookDb.sentKeys('node.question', mapId)).filter((k) => isDerivedAsk({ id: k.key }));
      const gone = known.filter((k) => !openIds.has(k.key) && now.getTime() - k.sentAt.getTime() >= DERIVED_GONE_MS);
      await hookDb.forgetSends('node.question', mapId, gone.map((k) => k.key));
      await hookDb.touchSends('node.question', mapId, known.filter((k) => openIds.has(k.key)).map((k) => k.key), now);
      const knownSet = new Set(known.map((k) => k.key));
      const fresh = open.filter((a) => !knownSet.has(a.id));
      if (fresh.length === 0) continue;
      await emitWebhookEvents(mapId, fresh.map(questionItem));
      sent += fresh.length;
    } catch (err) {
      console.warn(`[webhooks] question sweep on map ${mapId} failed:`, err instanceof Error ? err.message : err);
    }
  }
  return sent;
}

/** Per watched map: the leaves that read `behind` at the last sweep. */
const behindByMap = new Map<string, Set<string>>();

/** Leaves (not done) whose health is `behind` now. */
export function behindLeaves(nodes: CoreNode[], workflow: StatusDef[], threshold: number, now = new Date()): CoreNode[] {
  const isDone = buildIsDonePredicate(workflow);
  return nodes.filter(
    (n) => n.childrenIds.length === 0 && !isDone(n.status) && (n.percentComplete ?? 0) < 100 && leafHealth(n, threshold, now) === 'behind',
  );
}

/** One pass over every map someone watches for node.behind. Exported for tests. */
export async function runBehindSweep(now = new Date()): Promise<number> {
  if (!started) return 0;
  const scopes = (await hookDb.activeScopes()).filter((s) => s.events.length === 0 || s.events.includes('node.behind'));
  const mapIds = new Set(scopes.filter((s) => s.mapId).map((s) => s.mapId!));
  for (const id of await hookDb.mapsOfWorkspaces([...new Set(scopes.filter((s) => !s.mapId).map((s) => s.workspaceId))])) mapIds.add(id);
  for (const id of [...behindByMap.keys()]) if (!mapIds.has(id)) behindByMap.delete(id);

  let sent = 0;
  for (const mapId of mapIds) {
    const got = await mapDb.getMap(mapId);
    if (!got || got.map.archivedAt) continue;
    const behind = behindLeaves(got.nodes, got.map.statusWorkflow ?? [], got.map.healthThreshold ?? 0.2, now);
    const prev = behindByMap.get(mapId);
    behindByMap.set(mapId, new Set(behind.map((n) => n.id)));
    if (!prev) continue; // first look at this map seeds only
    const fresh = behind.filter((n) => !prev.has(n.id));
    sent += fresh.length;
    await emitWebhookEvents(
      mapId,
      fresh.map((n) => ({ event: 'node.behind' as const, data: { node: webhookNodeRef(n), dueDate: n.dueDate } })),
    );
  }
  return sent;
}

// ── fleet.waiting_on_human ──────────────────────────────────────

/** Per `fleetId|person`: what the last alert sent, and whether this idle stretch was announced. */
const waitingAlerts = new Map<string, WaitingAlertState>();

/** Empty = every event but the opt-in ones (core webhookHears: ticket.proposed only when named). */
const wantsEvent = (events: WebhookEvent[], e: WebhookEvent) => webhookHears(events, e);

/** The fleets whose maps a subscription for fleet.waiting_on_human hears. */
async function watchedFleets(): Promise<string[]> {
  const scopes = (await hookDb.activeScopes()).filter((s) => wantsEvent(s.events, 'fleet.waiting_on_human'));
  const mapIds = new Set(scopes.filter((s) => s.mapId).map((s) => s.mapId!));
  for (const id of await hookDb.mapsOfWorkspaces([...new Set(scopes.filter((s) => !s.mapId).map((s) => s.workspaceId))])) mapIds.add(id);
  const fleets = new Set<string>();
  for (const id of mapIds) {
    const f = await fleetEntityDb.getMapFleetId(id);
    if (f) fleets.add(f);
  }
  return [...fleets];
}

function waitingData(fleet: FleetWaitingOnHumans, p: PersonWaiting, top: PersonWaiting['top']): FleetWaitingOnHumanData {
  const strip = (list: WaitingItem[]) => list.map(({ ref, title, mapId, nodeId, since, url }) => ({ ref, title, mapId, nodeId, since, url }));
  return {
    fleetId: fleet.fleetId,
    fleetName: fleet.fleetName,
    person: p.person,
    idleSince: fleet.idleSince,
    workers: fleet.workers,
    decisions: p.decisions,
    steps: p.steps,
    prs: p.prs,
    approvals: p.approvals,
    unblocks: p.unblocks,
    top: { decisions: strip(top.decisions), steps: strip(top.steps), prs: strip(top.prs), approvals: strip(top.approvals) },
  };
}

/**
 * One person's alert to every subscription that hears a map of the fleet,
 * once per subscription (a workspace-wide one hears several). The counts
 * are the fleet's; `top` names only items on maps that subscription hears.
 */
async function emitWaitingOnHuman(fleet: FleetWaitingOnHumans, mapIds: string[], p: PersonWaiting, items: WaitingItem[]): Promise<number> {
  const targets = new Map<string, { target: hookDb.DeliveryTarget; workspaceId: string; mapId: string; hears: Set<string> }>();
  for (const mapId of mapIds) {
    const workspaceId = await listened(mapId);
    if (!workspaceId) continue;
    for (const t of await hookDb.getDeliveryTargets(mapId, workspaceId)) {
      if (!wantsEvent(t.events, 'fleet.waiting_on_human')) continue;
      const seen = targets.get(t.id);
      if (seen) seen.hears.add(mapId);
      else targets.set(t.id, { target: t, workspaceId, mapId, hears: new Set([mapId]) });
    }
  }
  const occurredAt = new Date().toISOString();
  for (const { target, workspaceId, mapId, hears } of targets.values()) {
    const mine = items.filter((i) => i.person === p.person && i.mapId !== null && hears.has(i.mapId));
    const top = summarizeWaiting(mine).people[0]?.top ?? { decisions: [], steps: [], prs: [], approvals: [] };
    const payload: WebhookPayload = {
      id: randomUUID(),
      event: 'fleet.waiting_on_human',
      occurredAt,
      workspaceId,
      mapId,
      data: waitingData(fleet, p, top) as unknown as Record<string, unknown>,
    };
    void deliver(target, payload).catch(() => {});
  }
  return targets.size;
}

/**
 * One pass over every fleet someone listens to for fleet.waiting_on_human.
 * Returns the number of (person, subscription) deliveries started. Exported for tests.
 */
export async function runWaitingOnHumanSweep(now = new Date()): Promise<number> {
  if (!started) return 0;
  const { readFleetWaiting } = await import('./waitingOnHumans.js');
  let sent = 0;
  for (const fleetId of await watchedFleets()) {
    const fleet = await fleetEntityDb.getFleet(fleetId);
    if (!fleet) continue;
    const mapIds = (await fleetEntityDb.listFleetMaps(fleetId)).filter((m) => !m.archivedAt).map((m) => m.id);
    const { summary, items } = await readFleetWaiting({ fleetId, fleetName: fleet.name, mapIds, fleetLevel: true }, now);
    if (!summary.idle) {
      // The fleet works again: the next idle stretch is news.
      for (const [key, st] of waitingAlerts) if (key.startsWith(`${fleetId}|`)) waitingAlerts.set(key, { ...st, notifiedThisIdle: false });
      continue;
    }
    for (const p of summary.people) {
      const key = `${fleetId}|${p.person}`;
      const counts = { decisions: p.decisions, steps: p.steps, prs: p.prs, approvals: p.approvals };
      if (!waitingAlertDue(waitingAlerts.get(key), summary.idle, counts, now)) continue;
      waitingAlerts.set(key, { sentAt: now.toISOString(), counts, notifiedThisIdle: true });
      sent += await emitWaitingOnHuman(summary, mapIds, p, items);
    }
  }
  return sent;
}
