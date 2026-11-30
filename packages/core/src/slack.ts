/**
 * Slack DMs for what waits on a person (#690) — the pure half.
 *
 * A person links their Slack account once (a code DM'd to that account
 * proves it is theirs). From then on a sweep sends them one DM per open
 * item that waits on them, on every map they can view: asks filed under
 * their answerer name, tickets they may approve. When an item stops
 * waiting — answered anywhere, approved or rejected, access to the map
 * lost — its DM is edited to say so. A muted map's items are not posted
 * (and an earlier DM of one stays as it is: it still waits). Pushover
 * and the daily mail keep running; this is another channel, not a
 * replacement.
 *
 * Server side: services/slack.ts (the sweep, linking), lib/slack.ts (the
 * Web API), routes/slack.ts (/api/me/slack).
 */
import type { AskRow } from './asks.js';
import { isNoQuestion } from './asks.js';
import type { PendingApproval } from './approval.js';

/** A person's Slack link as the API returns it. */
export interface SlackLinkView {
  slackUserId: string;
  /** Null while the code sent to that Slack account has not been entered. */
  verifiedAt: string | null;
  /** Maps whose items are not DM'd. */
  mutedMapIds: string[];
}

export interface SlackSettings {
  /** The server has a Slack bot token; false = Slack DMs are off on this install. */
  configured: boolean;
  link: SlackLinkView | null;
}

/** Slack member ids: U… (or W… on Enterprise Grid), upper-case letters and digits. */
export function validateSlackUserId(id: unknown): string | null {
  if (typeof id !== 'string' || !/^[UW][A-Z0-9]{6,20}$/.test(id.trim())) {
    return 'slackUserId must be a Slack member ID like U012AB3CD (Slack: your profile → ⋮ → Copy member ID)';
  }
  return null;
}

/** The link code a person types back: six digits. */
export function validateSlackCode(code: unknown): string | null {
  return typeof code === 'string' && /^\d{6}$/.test(code.trim()) ? null : 'code must be the six digits Slack sent you';
}

/** One thing that waits on the person and gets its own DM. */
export interface SlackItem {
  /** Stable across sweeps: the DM ledger's key. */
  key: string;
  kind: 'ask' | 'approval';
  /** Null for a fleet-level ask. */
  mapId: string | null;
  /** The map's name, or the fleet's for a fleet-level ask. */
  groupName: string;
  /** What is asked. */
  question: string;
  /** The ticket / node it is about, if known. */
  title: string | null;
  options: string[];
  /** Waiting since (ISO); null = unknown. */
  since: string | null;
  url: string;
}

/**
 * A URL from collector data, fit for a Slack `<url|label>` link: http(s)
 * and none of the characters that end or split the link. Else null.
 */
export function slackSafeUrl(url: string | null | undefined): string | null {
  return url && /^https?:\/\/[^\s|<>]+$/.test(url) ? url : null;
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The open asks of one fleet inbox filed under `answerer` — the same rows the
 * daily mail lists (open, a real question, on a live map in `maps` or
 * fleet-level), narrowed to the person they wait on: a DM per question for
 * everyone who can see the map would be noise.
 */
export function askSlackItems(
  rows: AskRow[],
  maps: Map<string, string>,
  fleet: { id: string; name: string },
  answerer: string,
  frontendUrl: string,
): SlackItem[] {
  const out: SlackItem[] = [];
  for (const r of rows) {
    if (r.status !== 'open' || isNoQuestion(r.ask) || !sameName(String(r.ask.answerer ?? ''), answerer)) continue;
    const mapId = r.mapId ?? null;
    if (mapId && !maps.has(mapId)) continue;
    out.push({
      key: `ask:${mapId ?? `fleet:${fleet.id}`}:${r.ask.id}`,
      kind: 'ask',
      mapId,
      groupName: mapId ? maps.get(mapId)! : fleet.name,
      question: r.ask.question,
      title: r.ask.title ?? r.ask.unblocks.node_title,
      options: r.ask.options ?? [],
      since: r.firstSeenAt ?? null,
      url: mapId ? `${frontendUrl}/?map=${mapId}&view=fleet` : slackSafeUrl(r.ask.url) ?? `${frontendUrl}/`,
    });
  }
  return out;
}

/** Tickets waiting for approval on a live map in `maps` that this person may approve. */
export function approvalSlackItems(list: PendingApproval[], maps: Map<string, string>, frontendUrl: string): SlackItem[] {
  return list
    .filter((p) => p.canApprove && maps.has(p.mapId))
    .map((p) => ({
      key: `approval:${p.nodeId}`,
      kind: 'approval' as const,
      mapId: p.mapId,
      groupName: maps.get(p.mapId)!,
      question: 'Approve this ticket?',
      title: p.title,
      options: [],
      since: p.approval.at ?? null,
      url: `${frontendUrl}/?approvals`,
    }));
}

/** A DM already sent (or an item seen at link time), from the ledger. */
export interface SlackSentRow {
  key: string;
  /** Null = recorded without a message (seeded at link time). */
  channel: string | null;
  ts: string | null;
  summary: string;
  resolvedAt: string | null;
}

export interface SlackRoundPlan {
  /** New items to DM, oldest first, at most `cap`. */
  post: SlackItem[];
  /** Open items left for the next sweep because of the cap. */
  deferred: number;
  /** Sent rows whose item no longer waits — edit the DM, close the row. */
  resolve: SlackSentRow[];
}

/** New DMs per person and sweep; the rest follow a minute later (Slack: ~1 message/s per channel). */
export const SLACK_POSTS_PER_ROUND = 10;

/**
 * What one sweep does for one person. `open` is everything that waits on
 * them now, muted maps included: an item on a muted map is not posted,
 * but its earlier DM is not marked resolved either — it still waits.
 */
export function planSlackRound(
  open: SlackItem[],
  sent: SlackSentRow[],
  mutedMapIds: string[],
  cap: number = SLACK_POSTS_PER_ROUND,
): SlackRoundPlan {
  const openKeys = new Set(open.map((i) => i.key));
  const live = new Set(sent.filter((r) => !r.resolvedAt).map((r) => r.key));
  const muted = new Set(mutedMapIds);
  const at = (i: SlackItem) => (i.since ? Date.parse(i.since) : Number.POSITIVE_INFINITY);
  const fresh = open
    .filter((i) => !live.has(i.key) && !(i.mapId && muted.has(i.mapId)))
    .sort((a, b) => at(a) - at(b) || a.key.localeCompare(b.key));
  return {
    post: fresh.slice(0, cap),
    deferred: Math.max(0, fresh.length - cap),
    resolve: sent.filter((r) => !r.resolvedAt && !openKeys.has(r.key)),
  };
}

/** Slack mrkdwn: &, < and > are markup and must be escaped in text. */
export function slackEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** One line naming the item — kept in the ledger to rewrite the DM once it is resolved. */
export function slackItemSummary(item: SlackItem): string {
  return `${item.groupName}: ${item.title ?? item.question}`;
}

export interface SlackMessage {
  /** Fallback text (notifications, clients without blocks). */
  text: string;
  blocks: unknown[];
}

/** The DM for one waiting item. Plain links, no buttons — answering in Slack is #691. */
export function slackItemMessage(item: SlackItem): SlackMessage {
  const head = item.kind === 'approval' ? 'Ticket waiting for your approval' : 'Question for you';
  const lines = [`*${slackEscape(head)}* · ${slackEscape(item.groupName)}`];
  if (item.title) lines.push(`*${slackEscape(item.title)}*`);
  if (item.kind === 'ask') lines.push(slackEscape(item.question));
  if (item.options.length > 0) lines.push(`Options: ${item.options.map(slackEscape).join(' · ')}`);
  lines.push(`<${item.url}|Open in MindBlown>`);
  return {
    text: `${head}: ${slackItemSummary(item)}`,
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } }],
  };
}

/** The DM rewritten once its item no longer waits on the person. */
export function slackResolvedMessage(summary: string): SlackMessage {
  return {
    text: `No longer waiting on you: ${summary}`,
    blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: `✓ No longer waiting on you — ~${slackEscape(summary)}~` }] }],
  };
}

/** The one DM after linking: what is already open stays where it is; new items come here. */
export function slackLinkedMessage(openCount: number, frontendUrl: string): SlackMessage {
  const text =
    openCount > 0
      ? `MindBlown is linked. ${openCount} ${openCount === 1 ? 'item already waits' : 'items already wait'} for you — see <${frontendUrl}/?approvals|MindBlown>. New questions and approvals will arrive here.`
      : 'MindBlown is linked. New questions and tickets waiting for your approval will arrive here.';
  return { text: text.replace(/<([^|>]+)\|([^>]+)>/g, '$2'), blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }] };
}
