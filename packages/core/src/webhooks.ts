/**
 * Outgoing webhooks: a map or a whole workspace subscribes a URL to what
 * happens on its tickets. MindBlown POSTs one JSON body per event, signed
 * with the subscription's secret (HMAC-SHA256), and retries on failure.
 * First consumer: the Tracer avatar's session hub.
 *
 * The event vocabulary and the pure "which events does this node change
 * mean" rule live here so every surface (server, MCP tools, tests) reads
 * the same list.
 */
import type { Node, NodeApproval, NodeReporter, StatusDef } from './types.js';
import { proseMirrorToPlainText } from './richtext.js';

export const WEBHOOK_EVENTS = [
  /** The node's status changed (any transition). */
  'node.status_changed',
  /** The node's status moved into a done-category status. Fires together with node.status_changed. */
  'node.done',
  /** A session claimed the node. */
  'node.claimed',
  /** The node's claim was released (released, swept as stale, or done). */
  'node.released',
  /** A session or AI asked a person something about a node (an open ask). */
  'node.question',
  /** The node got a blocker (blockedReason set). */
  'node.blocked',
  /** The node's health turned `behind` (overdue / past due with work left). */
  'node.behind',
  /** A pull found nothing claimable left on the map. Fires once per run-dry, again after a grant. */
  'queue.empty',
  /**
   * A fleet stands idle (no active claims, every worker parked or idle)
   * while decisions, steps, PR merges or approvals wait on a person. One
   * event per fleet and person, to every fleet map's webhooks: when the
   * idle stretch starts, again when the counts grow — at most once per 2 h,
   * never while the fleet works. `mapId` is a map of the fleet the
   * subscription hears; `data` is the person's summary (see FleetWaitingOnHumanData).
   */
  'fleet.waiting_on_human',
  /**
   * A ticket entered the approval gate (#492): created as proposed by the
   * map's trust policy, or sent back for approval after an untrusted edit
   * (#605). Once per ticket and proposal — approved or rejected, a later
   * proposal is news again. `data` see TicketProposedData. A Slack channel
   * target posts it with Approve / Reject buttons (#714).
   */
  'ticket.proposed',
] as const;

export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/**
 * Events a subscription hears only when it names them: an empty event list
 * ("every event") leaves them out. ticket.proposed carries the reporter's
 * text and, in a Slack channel, live Approve / Reject buttons — nothing an
 * existing all-events subscriber agreed to receive (#714).
 */
export const OPT_IN_WEBHOOK_EVENTS: readonly WebhookEvent[] = ['ticket.proposed'];

/** Does a subscription with these events hear `event`? Empty = every event except the opt-in ones. */
export function webhookHears(events: readonly WebhookEvent[], event: WebhookEvent): boolean {
  return events.length === 0 ? !OPT_IN_WEBHOOK_EVENTS.includes(event) : events.includes(event);
}

/** Sent with every delivery so a receiver can check it is wired up. */
export const WEBHOOK_PING_EVENT = 'ping';

export function isWebhookEvent(e: string): e is WebhookEvent {
  return (WEBHOOK_EVENTS as readonly string[]).includes(e);
}

/**
 * A Slack channel as a webhook target (#692): stored in the `url` column
 * as `slack:<channel id>`, so scope, events, the dedupe ledger, retries
 * and stats are the same as for a URL. Delivery posts to the channel with
 * the bot token instead of an HTTP POST.
 */
export const SLACK_TARGET_PREFIX = 'slack:';

/** The Slack channel a stored target names, or null for an http(s) URL. */
export function slackChannelOfTarget(url: string): string | null {
  return url.startsWith(SLACK_TARGET_PREFIX) ? url.slice(SLACK_TARGET_PREFIX.length) : null;
}

/** Slack channel ids: C… (public) or G… (private), upper-case letters and digits. */
export function validateSlackChannelId(id: unknown): string | null {
  return typeof id === 'string' && /^[CG][A-Z0-9]{8,20}$/.test(id.trim())
    ? null
    : 'slackChannel must be a Slack channel ID like C0123ABCD (Slack: open the channel → its name → About → Channel ID at the bottom) or a public channel name like #general';
}

/** A Slack channel name as people write it (`#general` or `general`), without the `#`; null when it is not one. */
export function slackChannelName(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const name = v.trim().replace(/^#/, '');
  return /^[a-z0-9][a-z0-9._-]{0,79}$/.test(name) ? name : null;
}

/** A subscription as the API returns it — never the secret (only once, on create). */
export interface WebhookSubscription {
  id: string;
  workspaceId: string;
  /** null = every map of the workspace. */
  mapId: string | null;
  /** The receiving URL; `slack:<channel>` for a Slack channel target. */
  url: string;
  /** Set when the target is a Slack channel (#692): its channel id. Null for a URL. */
  slackChannel: string | null;
  /** Empty = every event except the opt-in ones (OPT_IN_WEBHOOK_EVENTS). */
  events: WebhookEvent[];
  /**
   * A Slack channel target only: one thread per ticket — a parent message
   * holding the ticket's live state, its events as replies in the thread.
   * On for connections made since; false = one top-level message per event.
   */
  groupByTicket: boolean;
  active: boolean;
  description: string | null;
  createdAt: string;
  lastDeliveryAt: string | null;
  /** HTTP status of the last attempt; null = network error / never sent. */
  lastStatus: number | null;
  lastError: string | null;
}

/**
 * One event's traffic on one map: what reached the subscribers and what
 * the dedupe ledger held back (the same ask / queue / blocker again
 * within 24 h). A loop shows as a high `suppressed24h`.
 */
export interface WebhookEventStat {
  event: WebhookEvent;
  sentLastHour: number;
  sent24h: number;
  suppressed24h: number;
}

/** The JSON body of one delivery. */
export interface WebhookPayload<D = Record<string, unknown>> {
  /** Unique per event (also X-MindBlown-Delivery); retries resend the same id. */
  id: string;
  event: WebhookEvent | typeof WEBHOOK_PING_EVENT;
  occurredAt: string;
  workspaceId: string;
  mapId: string;
  data: D;
}

/**
 * `data` of a `fleet.waiting_on_human` delivery. Counts are fleet-wide;
 * `top` lists only items on maps the subscription hears (fleet-level asks
 * and other projects' items count but are not named).
 */
export interface FleetWaitingOnHumanData {
  fleetId: string;
  fleetName: string;
  /** Who is waited on: an ask's answerer, or the map owner for PR merges and approvals. */
  person: string;
  idleSince: string | null;
  workers: { total: number; working: number; waiting: number };
  decisions: number;
  steps: number;
  prs: number;
  approvals: number;
  /** Distinct tickets these would unblock. */
  unblocks: number;
  /** The oldest three of each kind: `ref` = ask id, node id (approval) or `owner/repo#n` (PR). */
  top: Record<'decisions' | 'steps' | 'prs' | 'approvals', Array<{ ref: string; title: string; mapId: string | null; nodeId: string | null; since: string | null; url: string | null }>>;
}

/** The node fields a delivery carries — enough to act on without a refetch. */
export interface WebhookNodeRef {
  id: string;
  text: string;
  status: string | null;
  claimedBySession: string | null;
  blockedReason: string | null;
  dueDate: string | null;
  percentComplete: number | null;
  /** The node's linked PR, if any — a Slack ticket thread shows it in its state line. */
  pr?: { number: number; state: 'open' | 'closed' | 'merged'; url: string } | null;
}

export function webhookNodeRef(n: Node): WebhookNodeRef {
  return {
    id: n.id,
    text: n.text,
    status: n.status,
    claimedBySession: n.claimedBySession,
    blockedReason: n.blockedReason,
    dueDate: n.dueDate,
    percentComplete: n.percentComplete,
    pr: n.linkedPr ? { number: n.linkedPr.number, state: n.linkedPr.state, url: n.linkedPr.url } : null,
  };
}

/** `data` of a `ticket.proposed` delivery: the ticket as an approver reads it. */
export interface TicketProposedData {
  node: WebhookNodeRef;
  /** The node's revision when proposed — an approval at another revision is refused (TEXT_CHANGED). */
  revision: number;
  /** The ticket's description as plain text ('' = none). */
  description: string;
  reportedBy: NodeReporter | null;
  /** When it became proposed (the approval stamp's `at`). */
  proposedAt: string;
  /** What the fleet may do once approved. */
  merge: NodeApproval['merge'];
}

export function ticketProposedData(n: Node): TicketProposedData {
  return {
    node: webhookNodeRef(n),
    revision: n.revision,
    description: proseMirrorToPlainText(n.description),
    reportedBy: n.reportedBy ?? null,
    proposedAt: n.approval?.at ?? n.updatedAt,
    merge: n.approval?.merge ?? 'pr-only',
  };
}

/** The workflow category of a status id/name, as the map defines it. */
export function statusCategory(workflow: StatusDef[], status: string | null): StatusDef['category'] | null {
  if (status === null) return null;
  const lower = status.toLowerCase();
  const def = workflow.find((s) => s.id === status || s.name.toLowerCase() === lower);
  return def?.category ?? null;
}

/**
 * Which webhook events a node update means, from the fields the update
 * touched and the node after it. A pure read of one update: a re-sent
 * blockedReason that did not change still reads as `node.blocked` — the
 * writers only list fields they wrote.
 */
export function webhookEventsForNodeUpdate(
  fields: readonly string[],
  node: Node,
  workflow: StatusDef[],
): Array<{ event: WebhookEvent; data: Record<string, unknown> }> {
  const out: Array<{ event: WebhookEvent; data: Record<string, unknown> }> = [];
  const ref = webhookNodeRef(node);
  const touched = new Set(fields);
  if (touched.has('status')) {
    const category = statusCategory(workflow, node.status);
    out.push({ event: 'node.status_changed', data: { node: ref, status: node.status, category } });
    if (category === 'done') out.push({ event: 'node.done', data: { node: ref, status: node.status } });
  }
  if (touched.has('claimedBySession')) {
    if (node.claimedBySession) out.push({ event: 'node.claimed', data: { node: ref, sessionId: node.claimedBySession } });
    else out.push({ event: 'node.released', data: { node: ref } });
  }
  if (touched.has('blockedReason') && node.blockedReason) {
    out.push({ event: 'node.blocked', data: { node: ref, reason: node.blockedReason } });
  }
  return out;
}
