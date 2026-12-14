/**
 * A map's activity in a team's Slack channel (#692) — the pure half: how
 * a webhook event reads as a Slack message.
 *
 * A channel is a webhook target (webhooks.ts SLACK_TARGET_PREFIX): the
 * same events, scope and dedupe as a URL subscription. Most events are one
 * line with a link; a burst of them in one channel goes out as one digest
 * message. A `node.question` is a message of its own with the answer
 * buttons (as in a DM, #691) — a click acts as whoever clicked — and is
 * edited once the question is answered, wherever that happened. A
 * `ticket.proposed` (#714) is the same: its own message with Approve /
 * Reject (as in the approval DM), edited once the ticket is decided.
 */
import type { FleetWaitingOnHumanData, TicketProposedData, WebhookPayload } from './webhooks.js';
import { APPROVAL_DETAIL_CHARS, slackEscape, slackItemMessage, slackShorten, type SlackItem, type SlackMessage } from './slack.js';

export interface SlackChannelContext {
  mapName: string;
  /** The map's fleet — the answer buttons need it; null = a question without buttons (approvals keep theirs). */
  fleetId: string | null;
  frontendUrl: string;
  /** The server verifies Slack's clicks (signing secret): questions carry buttons. */
  interactive: boolean;
  /** The webhook subscription this channel belongs to — carried by the buttons. */
  subscriptionId: string;
  /** Slack member ids of the question's answerer in this channel (#855): @-mentioned. */
  mention?: string[];
}

/** What one event becomes in a channel. `key` = the channel ledger key of a question or approval (edited once answered / decided). */
export interface SlackChannelPost {
  message: SlackMessage;
  /** One line for a digest of several events; null = never merged (a question). */
  line: string | null;
  key: string | null;
  /** Kept in the ledger to rewrite the message once answered. */
  summary: string;
}

type NodeData = { id?: string; text?: string; status?: string | null };

const s = (x: unknown): string => (typeof x === 'string' ? x : '');

function nodeLink(n: NodeData | undefined, mapId: string, frontendUrl: string): string {
  const text = slackEscape(n?.text || 'a ticket');
  return n?.id ? `<${frontendUrl}/?map=${mapId}&node=${n.id}|${text}>` : text;
}

/** The ledger key of a channel question — the same shape as a DM's (core slack askSlackItems). */
export function slackChannelAskKey(mapId: string, askId: string): string {
  return `ask:${mapId}:${askId}`;
}

/**
 * The ledger key of a channel approval post, like a question's: the map is
 * part of it, so a post whose ticket moved to another map can be told
 * apart (and closed) — its buttons name the old map.
 */
export function slackChannelApprovalKey(mapId: string, nodeId: string): string {
  return `approval:${mapId}:${nodeId}`;
}

/** One mrkdwn line for an event that is not a question. */
export function slackEventLine(p: WebhookPayload, ctx: Pick<SlackChannelContext, 'mapName' | 'frontendUrl'>): string {
  const d = p.data as Record<string, unknown>;
  const node = d.node as NodeData | undefined;
  const link = nodeLink(node, p.mapId, ctx.frontendUrl);
  switch (p.event) {
    case 'node.done':
      return `✅ Done: ${link}`;
    case 'node.status_changed':
      return `↪️ ${link} → ${slackEscape(s(d.status) || 'no status')}`;
    case 'node.claimed':
      return `▶️ Started: ${link}${s(d.sessionId) ? ` (${slackEscape(s(d.sessionId))})` : ''}`;
    case 'node.released':
      return `⏹️ Released: ${link}`;
    case 'node.blocked':
      return `⛔ Blocked: ${link} — ${slackEscape(s(d.reason))}`;
    case 'node.behind':
      return `⚠️ Behind: ${link}${s(d.dueDate) ? ` (due ${s(d.dueDate).slice(0, 10)})` : ''}`;
    case 'queue.empty':
      return `📭 Nothing left to pick up on ${slackEscape(ctx.mapName)}`;
    case 'fleet.waiting_on_human': {
      const w = d as unknown as FleetWaitingOnHumanData;
      const parts = [
        w.decisions ? `${w.decisions} decision${w.decisions === 1 ? '' : 's'}` : '',
        w.steps ? `${w.steps} step${w.steps === 1 ? '' : 's'}` : '',
        w.prs ? `${w.prs} PR${w.prs === 1 ? '' : 's'} to merge` : '',
        w.approvals ? `${w.approvals} approval${w.approvals === 1 ? '' : 's'}` : '',
      ].filter(Boolean);
      return `⏳ Fleet ${slackEscape(w.fleetName)} stands idle, waiting on ${slackEscape(w.person)}: ${parts.join(', ') || 'something'}`;
    }
    case 'ticket.proposed':
      return `🗳️ Waiting for approval: ${link}`;
    case 'node.question':
      return `❓ ${slackEscape(s(d.question))}${node ? ` — ${link}` : ''}`;
    case 'ping':
      return `🔔 MindBlown is connected: this channel receives activity of *${slackEscape(ctx.mapName)}*.`;
    default:
      return slackEscape(String(p.event));
  }
}

const one = (line: string, head: string): SlackMessage => ({
  text: line.replace(/<([^|>]+)\|([^>]+)>/g, '$2'),
  blocks: [
    { type: 'section', text: { type: 'mrkdwn', text: slackShorten(line) } },
    { type: 'context', elements: [{ type: 'mrkdwn', text: slackShorten(slackEscape(head)) }] },
  ],
});

/** One event as it goes to the channel. */
export function slackChannelPost(p: WebhookPayload, ctx: SlackChannelContext): SlackChannelPost {
  const d = p.data as Record<string, unknown>;
  if (p.event === 'node.question' && s(d.askId)) {
    const node = d.node as NodeData | null;
    const askId = s(d.askId);
    const key = slackChannelAskKey(p.mapId, askId);
    const title = s(d.title) || node?.text || null;
    const item: SlackItem = {
      key,
      kind: 'ask',
      ref: { kind: 'ask', fleetId: ctx.fleetId ?? '', mapId: p.mapId, askId },
      mapId: p.mapId,
      groupName: ctx.mapName,
      question: s(d.question),
      title,
      options: Array.isArray(d.options) ? d.options.filter((o): o is string => typeof o === 'string') : [],
      since: p.occurredAt,
      url: node?.id ? `${ctx.frontendUrl}/?map=${p.mapId}&node=${node.id}` : `${ctx.frontendUrl}/?map=${p.mapId}&view=fleet`,
    };
    const message = slackItemMessage(item, {
      // Without the map's fleet the click could not name the ask: no buttons.
      interactive: ctx.interactive && ctx.fleetId !== null,
      channel: { sub: ctx.subscriptionId, answerer: s(d.answerer) || null, mention: ctx.mention },
    });
    return { message, line: null, key, summary: `${ctx.mapName}: ${title ?? s(d.question)}` };
  }
  if (p.event === 'ticket.proposed' && (d as { node?: NodeData }).node?.id) {
    const t = d as unknown as TicketProposedData;
    const description = (t.description ?? '').trim();
    const key = slackChannelApprovalKey(p.mapId, t.node.id);
    const item: SlackItem = {
      key,
      kind: 'approval',
      ref: { kind: 'approval', mapId: p.mapId, nodeId: t.node.id, revision: t.revision },
      detail: description ? slackShorten(description, APPROVAL_DETAIL_CHARS) : null,
      detailCut: description.length > APPROVAL_DETAIL_CHARS,
      mapId: p.mapId,
      groupName: ctx.mapName,
      question: 'Approve this ticket?',
      title: t.node.text,
      options: [],
      since: t.proposedAt ?? p.occurredAt,
      url: `${ctx.frontendUrl}/?approvals`,
    };
    const message = slackItemMessage(item, { interactive: ctx.interactive, channel: { sub: ctx.subscriptionId, answerer: null } });
    return { message, line: null, key, summary: `${ctx.mapName}: ${t.node.text}` };
  }
  // One line, but node text or a blocker reason can be long: a digest of 20 still has to fit.
  const line = slackShorten(slackEventLine(p, ctx), 600);
  return { message: one(line, ctx.mapName), line, key: null, summary: `${ctx.mapName}: ${line}` };
}

/** Several events of one channel at once (a burst): one message, one line each. */
export function slackDigestMessage(lines: string[]): SlackMessage {
  const text = lines.join('\n');
  return {
    text: `${lines.length} updates from MindBlown`,
    blocks: [
      { type: 'context', elements: [{ type: 'mrkdwn', text: `${lines.length} updates` }] },
      { type: 'section', text: { type: 'mrkdwn', text: slackShorten(text) } },
    ],
  };
}

// ── One thread per ticket ────────────────────────────────────────
// A connection with groupByTicket: each ticket gets one parent message in
// the channel holding its live state ("▶️ Fix the refund retry — in
// progress"), edited as the state changes; the ticket's events are replies
// in that thread (services/slackChannel.ts keeps the threads).

/** The ticket an event belongs to, or null (queue.empty, fleet idle, ping — they stay top-level). */
export function slackTicketOf(p: WebhookPayload): { nodeId: string } | null {
  if (p.event !== 'ticket.proposed' && !String(p.event).startsWith('node.')) return null;
  const node = (p.data as { node?: NodeData | null }).node;
  return node?.id ? { nodeId: node.id } : null;
}

export interface SlackTicketState {
  /** The parent message's one line. */
  line: string;
  /** The ticket is finished: its thread ends with this. */
  final: boolean;
}

type StateNode = NodeData & {
  claimedBySession?: string | null;
  blockedReason?: string | null;
  pr?: { number: number; state: string; url: string } | null;
};

/**
 * A ticket's state line after this event: in progress → blocked or waiting
 * on a person → PR #N open → merged → done. `event` may be any string:
 * 'refresh' reads the node alone (a PR change that is no event).
 */
export function slackTicketState(
  event: string,
  data: Record<string, unknown>,
  mapId: string,
  ctx: Pick<SlackChannelContext, 'frontendUrl'>,
): SlackTicketState {
  const node = (data.node ?? undefined) as StateNode | undefined;
  const link = nodeLink(node, mapId, ctx.frontendUrl);
  const at = (icon: string, state: string, final = false): SlackTicketState => ({ line: `${icon} ${link} — ${state}`, final });
  if (event === 'node.done' || (event === 'node.status_changed' && data.category === 'done')) return at('✅', 'done', true);
  if (event === 'node.question') return at('❓', 'waiting on a person');
  if (event === 'ticket.proposed') return at('🗳️', 'waiting for approval');
  if (event === 'node.blocked' || node?.blockedReason) return at('⛔', 'blocked');
  if (node?.pr?.state === 'merged') return at('🔀', `PR #${node.pr.number} merged`);
  if (node?.pr?.state === 'open') return at('🔀', `PR #${node.pr.number} open`);
  if (event === 'node.released') return at('⏹️', 'released');
  if (event === 'node.claimed' || node?.claimedBySession) return at('▶️', 'in progress');
  if (event === 'node.behind') return at('⚠️', 'behind');
  return at('•', slackEscape(s(data.status) || node?.status || 'open'));
}

/** A ticket thread's parent message: its state line, the map name underneath. */
export function slackTicketParentMessage(line: string, mapName: string): SlackMessage {
  return one(slackShorten(line, 600), mapName);
}
