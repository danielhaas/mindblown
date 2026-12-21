/**
 * Outgoing webhook tools — subscribe a URL to a map's (or its workspace's)
 * events: status changed / done, claimed / released, question, blocked,
 * behind, queue empty, fleet waiting on a human. Admin on the map; a workspace-wide one needs the
 * workspace owner. Deliveries are HMAC-signed (see create_webhook).
 */
import { z } from 'zod';
import { OPT_IN_WEBHOOK_EVENTS, WEBHOOK_EVENTS } from '@mindblown/core';
import type { WebhookEventStat, WebhookSubscription } from '@mindblown/core';
import { defineTool } from '../spec.js';

const eventEnum = z.enum(WEBHOOK_EVENTS);

export function renderWebhook(w: WebhookSubscription): string {
  const scope = w.mapId ? 'map' : 'workspace';
  const events = w.events.length > 0 ? w.events.join(', ') : `all events except ${OPT_IN_WEBHOOK_EVENTS.join(', ')}`;
  const last = w.lastDeliveryAt
    ? `last ${w.lastDeliveryAt.slice(0, 16).replace('T', ' ')} → ${w.lastStatus ?? 'no response'}${w.lastError ? ` (${w.lastError})` : ''}`
    : 'never delivered';
  return [
    `- ${w.id} · ${w.active ? 'active' : 'paused'} · ${scope} · ${w.slackChannel ? `Slack channel ${w.slackChannel}${w.groupByTicket ? ' (one thread per ticket)' : ''}` : w.url}`,
    `  ${events} · ${last}${w.description ? ` · ${w.description}` : ''}`,
  ].join('\n');
}

/** One line per event: what reached the subscribers, and what the dedupe ledger held back as a repeat. */
export function renderWebhookStats(stats: WebhookEventStat[]): string[] {
  if (stats.length === 0) return ['Traffic (24 h): none'];
  return [
    'Traffic (24 h):',
    ...stats.map((s) => `- ${s.event}: ${s.sentLastHour} this hour · ${s.sent24h} sent · ${s.suppressed24h} held back as repeats`),
  ];
}

const SIGNING = [
  'Each delivery is a POST with JSON { id, event, occurredAt, workspaceId, mapId, data } and headers',
  'X-MindBlown-Event, X-MindBlown-Delivery (= id, stable across retries), X-MindBlown-Timestamp (unix s),',
  'X-MindBlown-Signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>.',
  'Non-2xx / network errors (408, 429, 5xx) are retried after 10 s, 1 min, 5 min, 30 min.',
].join('\n');

export const listWebhooksTool = defineTool({
  name: 'list_webhooks',
  description:
    "Outgoing webhooks that hear this map: its own and its workspace's. Shows URL, events, last delivery, and the map's traffic per event over 24 h (sent, and repeats the dedupe held back — the same ask / blocker / empty queue goes out at most once a day until answered or reset). Never the secret.",
  schema: { mapId: z.string().describe('The map') },
  handler: async (backend, { mapId }) => {
    const list = await backend.listWebhooks(mapId);
    if (list.length === 0) return 'No webhooks on this map.';
    return [`Webhooks: ${list.length}`, ...list.map(renderWebhook), ...renderWebhookStats(await backend.webhookStats(mapId))].join('\n');
  },
});

export const createWebhookTool = defineTool({
  name: 'create_webhook',
  description: [
    'Subscribe a URL to this map\'s events (scope "map") or every map of its workspace (scope "workspace", workspace owner only).',
    `Events: ${WEBHOOK_EVENTS.join(', ')}. None given = all except ${OPT_IN_WEBHOOK_EVENTS.join(', ')}, which go only where named.`,
    'queue.empty fires once when a pull finds nothing claimable, again only after a grant.',
    'node.question = a session or AI asked a person (a new open ask). node.behind = a leaf\'s health turned behind.',
    'node.question, node.blocked and queue.empty go out once per ask / node / map — again only after it was answered,',
    'unblocked or granted, or after 24 h.',
    'fleet.waiting_on_human = the map\'s fleet stands idle (no active claims, workers parked) while decisions, steps,',
    'PR merges or approvals wait on a person: one per person, again when the counts grow, at most every 2 h, never while',
    'the fleet works. data: { fleetId, fleetName, person, idleSince, workers, decisions, steps, prs, approvals, unblocks,',
    'top: { decisions, steps, prs, approvals: [{ ref, title, mapId, nodeId, since, url }] } } (waiting_on_humans reads the same).',
    'ticket.proposed = a ticket entered the approval gate (created proposed, or sent back after an untrusted edit): once',
    'per proposal. Opt-in — sent only when events names it. data: { node, revision, description, reportedBy, proposedAt, merge }.',
    SIGNING,
    'The answer shows the signing secret ONCE — store it at the receiver.',
    'Slack channel instead of a URL: pass slackChannel (a channel id like C0123ABCD; Slack: channel name → About →',
    'Channel ID — or, as a system admin, a public channel name like #team, looked up to its id) and no url. The server posts each event to that channel with its Slack bot — invite the bot first',
    '(/invite @MindBlown); ping_webhook checks it. Questions get answer buttons, tickets waiting for approval Approve /',
    'Reject (a click acts as the clicking person, whose Slack account must be linked in MindBlown; approving needs a place',
    'on the map\'s trusted list); both are edited once answered or decided; bursts of other events arrive as one',
    'digest message. Channel members need not be MindBlown users — admin on the map decides who reads its activity.',
    'groupByTicket (Slack channel only, default true): one thread per ticket — a parent message with the ticket\'s live',
    'state (in progress, blocked, waiting on a person, PR open, done), edited as it changes; the ticket\'s events are',
    'replies in its thread, questions and approvals also sent to the channel. false = one message per event.',
  ].join('\n'),
  schema: {
    mapId: z.string().describe('The map'),
    url: z.string().optional().describe('http(s) URL that receives the POSTs — or give slackChannel instead'),
    slackChannel: z.string().optional().describe('Slack channel id (C…/G…), or a public channel name (#team, system admins), to post to instead of a URL'),
    events: z.array(eventEnum).optional().describe('Events to send; omit for all'),
    scope: z.enum(['map', 'workspace']).optional().describe("'map' (default) or 'workspace'"),
    description: z.string().optional().describe('What listens here, e.g. "Tracer session hub"'),
    secret: z.string().min(16).optional().describe('Your own signing secret (≥ 16 chars); omit to have one generated'),
    groupByTicket: z.boolean().optional().describe('Slack channel only: one thread per ticket (default true); false = one message per event'),
  },
  handler: async (backend, { mapId, url, slackChannel, events, scope, description, secret, groupByTicket }) => {
    if ((url === undefined) === (slackChannel === undefined)) throw new Error('Give either url or slackChannel');
    const w = await backend.createWebhook(mapId, { url, slackChannel, events, scope, description, secret, groupByTicket });
    if (w.slackChannel) {
      return ['Webhook created — posting to the Slack channel.', renderWebhook(w), '  Invite the bot to the channel, then ping_webhook to check.'].join('\n');
    }
    return ['Webhook created.', renderWebhook(w), `  secret: ${w.secret}  (shown once — store it at the receiver)`].join('\n');
  },
});

export const updateWebhookTool = defineTool({
  name: 'update_webhook',
  description: 'Change a webhook: URL or Slack channel (slackChannel), events (empty array = all), one thread per ticket in a Slack channel (groupByTicket), pause/resume (active), description.',
  schema: {
    mapId: z.string().describe('The map the webhook hears'),
    webhookId: z.string().describe('The webhook id'),
    url: z.string().optional(),
    slackChannel: z.string().optional().describe('Slack channel id, or a public channel name (#team, system admins) — the webhook posts there instead of a URL'),
    events: z.array(eventEnum).optional(),
    groupByTicket: z.boolean().optional().describe('Slack channel: true = one thread per ticket, false = one message per event'),
    active: z.boolean().optional().describe('false pauses deliveries'),
    description: z.string().nullable().optional(),
  },
  handler: async (backend, { mapId, webhookId, url, slackChannel, events, groupByTicket, active, description }) => {
    const w = await backend.updateWebhook(mapId, webhookId, { url, slackChannel, events, groupByTicket, active, description });
    return ['Webhook updated.', renderWebhook(w)].join('\n');
  },
});

export const deleteWebhookTool = defineTool({
  name: 'delete_webhook',
  description: 'Remove a webhook subscription; pending retries stop at their next attempt.',
  schema: { mapId: z.string().describe('The map the webhook hears'), webhookId: z.string().describe('The webhook id') },
  handler: async (backend, { mapId, webhookId }) => {
    const r = await backend.deleteWebhook(mapId, webhookId);
    return r.deleted ? `Webhook ${r.id} deleted.` : `Webhook ${webhookId} was not deleted.`;
  },
});

export const pingWebhookTool = defineTool({
  name: 'ping_webhook',
  description: 'Send one signed `ping` event to a webhook now (no retries) and report what the receiver answered. A Slack channel target gets a "MindBlown is connected" message (fails with not_in_channel until the bot is invited).',
  schema: { mapId: z.string().describe('The map the webhook hears'), webhookId: z.string().describe('The webhook id') },
  handler: async (backend, { mapId, webhookId }) => {
    const r = await backend.pingWebhook(mapId, webhookId);
    return r.delivered ? `Ping delivered (HTTP ${r.status}).` : `Ping failed: ${r.error ?? `HTTP ${r.status}`}.`;
  },
});

export const webhookTools = [listWebhooksTool, createWebhookTool, updateWebhookTool, deleteWebhookTool, pingWebhookTool];
