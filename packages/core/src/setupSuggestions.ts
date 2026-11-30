/**
 * Setup suggestions (#723): nudge a setting only when real data shows it
 * would have helped. Built on the setup catalogue (setupCatalogue.ts): each
 * trigger here is one "this is off, and it just cost you something" rule.
 *
 *   slack-link        a question waited > 24 h for a person without a
 *                     verified Slack link → Settings → Slack (that person)
 *   deploy-probe      merged work sat past the deploy-drift threshold on a
 *                     map without a deploy probe → the Deploy probe setting
 *   mark-deployed     finished outside tickets wait in `waiting-deploy`
 *                     > 3 days → Mark deployed (with a confirm)
 *   slack-approvals   tickets wait for approval > 24 h and the map has a
 *                     Slack channel that does not hear `ticket.proposed`
 *                     → tick that event on the channel
 *   parked-question   a blocker question on a parked branch (the Questions
 *                     card skips parked branches) → un-park it
 *   estimate-drafts   over half of the open leaves unestimated, a forecast
 *                     read in the last 7 days, AI estimate drafts off
 *                     → switch the drafts on
 *
 * Pure: the server gathers the inputs and keeps the per-person state
 * (services/setupSuggestions.ts). Nothing here changes anything — a
 * suggestion only says what "Set it up" would do.
 */
import { buildIsDonePredicate } from './statusWorkflow.js';
import { parkedHolders, parkedNodeIds } from './parked.js';
import { webhookHears } from './webhooks.js';
import type { WebhookEvent } from './webhooks.js';
import type { SettingsAnchor } from './setupCatalogue.js';
import type { AiPolicy, MindMap, Node } from './types.js';

export type SuggestionId = 'slack-link' | 'deploy-probe' | 'mark-deployed' | 'slack-approvals' | 'parked-question' | 'estimate-drafts';

export const SUGGESTION_IDS: readonly SuggestionId[] = ['slack-link', 'deploy-probe', 'mark-deployed', 'slack-approvals', 'parked-question', 'estimate-drafts'];

/**
 * Who it is for: `person` = the person's own (Your steps card), `admin` =
 * the map's admins (Fleet tab).
 */
export type SuggestionAudience = 'person' | 'admin';

/** What "Set it up" does. Only `mark-deployed` reaches outside MindBlown; it asks first. */
export type SuggestionAction =
  | { kind: 'open-settings'; anchor: SettingsAnchor }
  | { kind: 'mark-deployed' }
  | { kind: 'slack-approvals'; webhookId: string; channel: string }
  | { kind: 'unpark'; nodeId: string; holderIds: string[] }
  | { kind: 'estimate-drafts' };

export interface Suggestion {
  /** Unique per (person, map): the id, or `parked-question:<nodeId>`. */
  key: string;
  id: SuggestionId;
  mapId: string;
  audience: SuggestionAudience;
  /** One line: what the data showed, and the question. */
  message: string;
  /** The Set it up button's words. */
  actionLabel: string;
  action: SuggestionAction;
  /** Asked before the action runs; null = no confirm (opens Settings, or a change inside the map). */
  confirm: string | null;
}

/** An open suggestion as the reader sees it. */
export interface SuggestionView extends Suggestion {
  mapName: string;
  /** When it was first shown to this person. */
  shownAt: string | null;
}

export interface SuggestionList {
  items: SuggestionView[];
}

export type SuggestionDismissal = 'not-now' | 'never';
export const SUGGESTION_DISMISSALS: readonly SuggestionDismissal[] = ['not-now', 'never'];

/** What Set it up did, said on the card afterwards; `open` = the Settings panel to open instead. */
export interface SuggestionActResult {
  changed: string | null;
  open: SettingsAnchor | null;
}

/** "Not now" hides a suggestion this long; after it, it comes back only if its trigger still holds. */
export const SUGGESTION_NOT_NOW_DAYS = 7;
/** A question / an approval counts as having waited "over a day". */
export const SUGGESTION_WAIT_MS = 24 * 3_600_000;
/** Finished outside tickets waiting this long for a deploy. */
export const SUGGESTION_DEPLOY_WAIT_DAYS = 3;
/** A forecast read this recently means somebody relies on the estimates. */
export const SUGGESTION_FORECAST_READ_DAYS = 7;

const DAY_MS = 86_400_000;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const olderThan = (iso: string | null | undefined, ms: number, now: Date) => !!iso && now.getTime() - Date.parse(iso) > ms;

// ── 1. A question waited > 24 h for a person without a verified Slack link ──

export interface SlackLinkInput {
  mapId: string;
  /** Slack is set up on this server. */
  slackConfigured: boolean;
  /** The person has a verified link. */
  verified: boolean;
  /** When each open question for this person on this map started waiting. */
  questionsSince: ReadonlyArray<string | null>;
}

export function slackLinkSuggestion(input: SlackLinkInput, now: Date): Suggestion | null {
  if (!input.slackConfigured || input.verified) return null;
  const n = input.questionsSince.filter((s) => olderThan(s, SUGGESTION_WAIT_MS, now)).length;
  if (n === 0) return null;
  return {
    key: 'slack-link',
    id: 'slack-link',
    mapId: input.mapId,
    audience: 'person',
    message: `${plural(n, 'question')} waited over a day for you. Get them in Slack?`,
    actionLabel: 'Open Settings → Slack',
    action: { kind: 'open-settings', anchor: 'slack' },
    confirm: null,
  };
}

// ── 2. Merged work not live past the threshold, and no deploy probe ──

export interface DeployProbeInput {
  mapId: string;
  deployProbe: MindMap['deployProbe'] | null | undefined;
  /** The map's drift is known without a probe (bound to the repo this server runs from). */
  selfDrift: boolean;
  /** When each finished ticket still waiting for a deploy was merged. */
  waitingDeploySince: ReadonlyArray<string>;
  /** The deploy-drift alert threshold (DEPLOY_DRIFT_ALERT_HOURS). */
  thresholdMs: number;
}

export function deployProbeSuggestion(input: DeployProbeInput, now: Date): Suggestion | null {
  if (input.deployProbe || input.selfDrift) return null;
  const late = input.waitingDeploySince.filter((s) => olderThan(s, input.thresholdMs, now));
  if (late.length === 0) return null;
  const oldest = Math.min(...late.map((s) => Date.parse(s)));
  const hours = Math.floor((now.getTime() - oldest) / 3_600_000);
  return {
    key: 'deploy-probe',
    id: 'deploy-probe',
    mapId: input.mapId,
    audience: 'admin',
    message: `Merged work sat ${hours} h undeployed. Let MindBlown see what's live?`,
    actionLabel: 'Open the deploy probe setting',
    action: { kind: 'open-settings', anchor: 'deploy-probe' },
    confirm: null,
  };
}

// ── 3. Finished outside tickets wait for a deploy > 3 days ──

export function markDeployedSuggestion(input: { mapId: string; waitingDeploySince: ReadonlyArray<string> }, now: Date): Suggestion | null {
  const n = input.waitingDeploySince.filter((s) => olderThan(s, SUGGESTION_DEPLOY_WAIT_DAYS * DAY_MS, now)).length;
  if (n === 0) return null;
  return {
    key: 'mark-deployed',
    id: 'mark-deployed',
    mapId: input.mapId,
    audience: 'admin',
    message: `${plural(n, 'finished ticket')} ${n === 1 ? 'waits' : 'wait'} for a deploy. Mark deployed?`,
    actionLabel: 'Mark deployed',
    action: { kind: 'mark-deployed' },
    confirm: 'Mark this map deployed?\n\nMindBlown asks the reporter of every finished outside ticket, on its issue, whether the fix works.',
  };
}

// ── 4. Approvals wait > 24 h, and a Slack channel does not hear them ──

export interface SlackApprovalsInput {
  mapId: string;
  /** When each ticket still waiting for approval was proposed. */
  approvalsSince: ReadonlyArray<string | null>;
  /** The map's own Slack channel subscriptions (not workspace-wide ones). */
  channels: ReadonlyArray<{ webhookId: string; channel: string; events: readonly WebhookEvent[]; active: boolean }>;
}

export function slackApprovalsSuggestion(input: SlackApprovalsInput, now: Date): Suggestion | null {
  const active = input.channels.filter((c) => c.active);
  if (active.length === 0 || active.some((c) => webhookHears(c.events, 'ticket.proposed'))) return null;
  if (!input.approvalsSince.some((s) => olderThan(s, SUGGESTION_WAIT_MS, now))) return null;
  const c = active[0];
  return {
    key: 'slack-approvals',
    id: 'slack-approvals',
    mapId: input.mapId,
    audience: 'admin',
    message: `Tickets wait for approval. Post them to the team channel ${c.channel}?`,
    actionLabel: `Post approvals to ${c.channel}`,
    action: { kind: 'slack-approvals', webhookId: c.webhookId, channel: c.channel },
    confirm: null,
  };
}

/** The channel's events with `ticket.proposed` ticked. Empty = "every default event", so those are kept. */
export function withTicketProposed(events: readonly WebhookEvent[], all: readonly WebhookEvent[]): WebhookEvent[] {
  if (events.includes('ticket.proposed')) return [...events];
  const base = events.length === 0 ? all.filter((e) => webhookHears([], e)) : [...events];
  return [...base, 'ticket.proposed'];
}

// ── 5. A blocker question on a parked branch ──

type ParkedQuestionNode = Pick<Node, 'id' | 'parentId' | 'text' | 'status' | 'blockedReason'> & {
  parked?: boolean;
  blockerInfo?: Node['blockerInfo'];
};

export function parkedQuestionSuggestions(
  input: { mapId: string; nodes: readonly ParkedQuestionNode[]; statusWorkflow: MindMap['statusWorkflow'] | null | undefined },
): Suggestion[] {
  const nodes = [...input.nodes];
  const parked = parkedNodeIds(nodes);
  if (parked.size === 0) return [];
  const isDone = buildIsDonePredicate(input.statusWorkflow ?? []);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out: Suggestion[] = [];
  for (const n of nodes) {
    if (!parked.has(n.id) || isDone(n.status) || n.status === 'cancelled') continue;
    if (!n.blockedReason?.trim() || n.blockerInfo?.kind !== 'question') continue;
    const holders = parkedHolders(n, byId);
    const title = n.text.trim() || 'Untitled';
    out.push({
      key: `parked-question:${n.id}`,
      id: 'parked-question',
      mapId: input.mapId,
      audience: 'person',
      message: `"${title}": this question waits until the branch is un-parked.`,
      actionLabel: holders.length === 1 && holders[0].id === n.id ? 'Un-park it' : 'Un-park the branch',
      action: { kind: 'unpark', nodeId: n.id, holderIds: holders.map((h) => h.id) },
      confirm: null,
    });
  }
  return out;
}

// ── 6. Forecasts guess blind: most open leaves unestimated, a forecast read lately ──

export interface EstimateDraftsInput {
  mapId: string;
  map: { aiEstimateDrafts?: boolean; aiPolicy?: AiPolicy; statusWorkflow?: MindMap['statusWorkflow'] };
  nodes: ReadonlyArray<Pick<Node, 'id' | 'parentId' | 'status' | 'effortEstimate'> & { parked?: boolean }>;
  /** The last completion_forecast / remaining_work read on this map; null = none known. */
  forecastReadAt: string | null;
}

export function estimateDraftsSuggestion(input: EstimateDraftsInput, now: Date): Suggestion | null {
  const { map } = input;
  // Already drafting, or no AI allowed on the map: nothing to switch on.
  if (map.aiEstimateDrafts !== false || map.aiPolicy === 'none') return null;
  if (!input.forecastReadAt || olderThan(input.forecastReadAt, SUGGESTION_FORECAST_READ_DAYS * DAY_MS, now)) return null;
  const nodes = [...input.nodes];
  const isDone = buildIsDonePredicate(map.statusWorkflow ?? []);
  const parents = new Set(nodes.map((n) => n.parentId).filter((p): p is string => p !== null));
  const parked = parkedNodeIds(nodes);
  const open = nodes.filter(
    (n) => n.parentId !== null && !parents.has(n.id) && !parked.has(n.id) && !isDone(n.status) && n.status !== 'cancelled',
  );
  const blind = open.filter((n) => n.effortEstimate === null).length;
  if (open.length === 0 || blind / open.length <= 0.5) return null;
  return {
    key: 'estimate-drafts',
    id: 'estimate-drafts',
    mapId: input.mapId,
    audience: 'admin',
    message: `Forecasts guess blind on ${plural(blind, 'ticket')}. Draft estimates with AI?`,
    actionLabel: 'Draft estimates with AI',
    action: { kind: 'estimate-drafts' },
    confirm: null,
  };
}

// ── State ──

export interface SuggestionState {
  /** The trigger held on the last sweep. */
  holds: boolean;
  notNowUntil: string | null;
  never: boolean;
}

/** Open = its trigger holds, never "Never", and any "Not now" is over. */
export function suggestionOpen(s: SuggestionState, now: Date): boolean {
  if (!s.holds || s.never) return false;
  return !s.notNowUntil || Date.parse(s.notNowUntil) <= now.getTime();
}

/** The state after a Not now / Never click. */
export function dismissSuggestionState(s: SuggestionState, choice: SuggestionDismissal, now: Date): SuggestionState {
  if (choice === 'never') return { ...s, never: true };
  return { ...s, notNowUntil: new Date(now.getTime() + SUGGESTION_NOT_NOW_DAYS * DAY_MS).toISOString() };
}

export function isSuggestionDismissal(v: unknown): v is SuggestionDismissal {
  return v === 'not-now' || v === 'never';
}
