/**
 * Setup suggestions (#723): nudge a setting only when real data shows it
 * would have helped. Built on the setup catalogue (setupCatalogue.ts): each
 * trigger here is one "this is off, and it just cost you something" rule.
 *
 *   slack-link        questions waited > 24 h for a person without a
 *                     verified Slack link → Settings → Slack. One per
 *                     person, across their maps.
 *   deploy-probe      merged work sat past the deploy-drift threshold on a
 *                     map without a deploy probe → the Deploy probe setting
 *   mark-deployed     finished outside tickets wait in `waiting-deploy`
 *                     > 3 days → Mark deployed (with a confirm); where
 *                     MindBlown knows merged commits are not live yet, only
 *                     says so (no action)
 *   slack-approvals   tickets wait for approval > 24 h, Slack is set up and
 *                     the map has a channel, and no channel (the map's or a
 *                     workspace-wide one) hears `ticket.proposed` → tick
 *                     that event on the map's channel
 *   parked-question   blocker questions on a parked branch (the Questions
 *                     card skips parked branches) → un-park it, one per
 *                     parked branch, with a confirm naming what it releases
 *   estimate-drafts   over half of the open leaves unestimated, committed
 *                     work the drafts would estimate, a forecast read in the
 *                     last 7 days, drafts off but able to run → switch them on
 *
 * Pure: the server gathers the inputs and keeps the per-person state
 * (services/setupSuggestions.ts). Nothing here changes anything — a
 * suggestion only says what "Set it up" would do.
 */
import { buildIsDonePredicate } from './statusWorkflow.js';
import { parkedHolders, parkedNodeIds } from './parked.js';
import { webhookHears } from './webhooks.js';
import type { WebhookEvent } from './webhooks.js';
import { settingsHref } from './setupCatalogue.js';
import type { SettingsAnchor } from './setupCatalogue.js';
import type { AiPolicy, MindMap, Node } from './types.js';

export type SuggestionId = 'slack-link' | 'deploy-probe' | 'mark-deployed' | 'slack-approvals' | 'parked-question' | 'estimate-drafts';

export const SUGGESTION_IDS: readonly SuggestionId[] = ['slack-link', 'deploy-probe', 'mark-deployed', 'slack-approvals', 'parked-question', 'estimate-drafts'];

/**
 * Who it is for: `person` = the person's own (Your steps card), `admin` =
 * the map's admins (Fleet tab).
 */
export type SuggestionAudience = 'person' | 'admin';

/**
 * What "Set it up" does. Only `mark-deployed` reaches outside MindBlown; it
 * and `unpark` (which hands a branch to the fleet) ask first. `none` = a
 * notice only: there is nothing to click.
 */
export type SuggestionAction =
  | { kind: 'open-settings'; anchor: SettingsAnchor; /** The deep link (map-qualified for a map panel). */ href: string }
  | { kind: 'mark-deployed' }
  | { kind: 'slack-approvals'; webhookId: string; channel: string }
  | { kind: 'unpark'; /** The parked branch it is about. */ nodeId: string; /** Every parked node holding its questions. */ holderIds: string[]; questionIds: string[] }
  | { kind: 'estimate-drafts' }
  | { kind: 'none' };

export interface Suggestion {
  /** Unique per (person, map): the id, or `parked-question:<parked branch id>`. */
  key: string;
  id: SuggestionId;
  mapId: string;
  audience: SuggestionAudience;
  /** One line: what the data showed, and the question. */
  message: string;
  /** The Set it up button's words. */
  actionLabel: string;
  action: SuggestionAction;
  /** Asked before the action runs; null = no confirm (opens Settings, or a small change inside the map). */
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

// ── 1. Questions waited > 24 h for a person without a verified Slack link ──

export interface SlackLinkInput {
  /** The map the person-wide suggestion is stored under (where most questions wait). */
  mapId: string;
  /** Slack is set up on this server. */
  slackConfigured: boolean;
  /** The person has a verified link. */
  verified: boolean;
  /** When each open question for this person started waiting, on every map. */
  questionsSince: ReadonlyArray<string | null>;
  /** The maps those questions are on, by name. */
  mapNames?: readonly string[];
}

export function slackLinkSuggestion(input: SlackLinkInput, now: Date): Suggestion | null {
  if (!input.slackConfigured || input.verified) return null;
  const n = input.questionsSince.filter((s) => olderThan(s, SUGGESTION_WAIT_MS, now)).length;
  if (n === 0) return null;
  const names = input.mapNames ?? [];
  const where = names.length > 1 ? ` (on ${names.join(', ')})` : '';
  return {
    key: 'slack-link',
    id: 'slack-link',
    mapId: input.mapId,
    audience: 'person',
    message: `${plural(n, 'question')} waited over a day for you${where}. Get them in Slack?`,
    actionLabel: 'Open Settings → Slack',
    action: { kind: 'open-settings', anchor: 'slack', href: settingsHref('slack', null) },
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
    action: { kind: 'open-settings', anchor: 'deploy-probe', href: settingsHref('deploy-probe', input.mapId) },
    confirm: null,
  };
}

// ── 3. Finished outside tickets wait for a deploy > 3 days ──

export interface MarkDeployedInput {
  mapId: string;
  /** When each finished outside ticket still waiting for a deploy was merged. */
  waitingDeploySince: ReadonlyArray<string>;
  /**
   * Merged commits MindBlown knows are not live yet (the own-checkout drift
   * of the bound repo, or the deploy probe); 0 = known all live, null = not known.
   */
  notLive: number | null;
  /** Where the reporters are asked: "GitHub", "Gitea". */
  forge?: string;
  /**
   * Mark deployed asks only about merges inside the deployed commit (the
   * running commit, or the deploy probe's). false: no deploy signal — every
   * waiting reporter is asked on the clicker's word.
   */
  landedCheck: boolean;
  /** The map is this server's own repo: its deploy asks the reporters by itself. */
  selfDeploy: boolean;
}

export function markDeployedSuggestion(input: MarkDeployedInput, now: Date): Suggestion | null {
  const n = input.waitingDeploySince.filter((s) => olderThan(s, SUGGESTION_DEPLOY_WAIT_DAYS * DAY_MS, now)).length;
  if (n === 0) return null;
  const base = { key: 'mark-deployed', id: 'mark-deployed' as const, mapId: input.mapId, audience: 'admin' as const };
  if (input.notLive !== null && input.notLive > 0) {
    // Not deployed — and MindBlown can see it: asking reporters now would ask about work that is not live.
    return {
      ...base,
      message: `${plural(input.notLive, 'merged commit')} ${input.notLive === 1 ? 'is' : 'are'} not live yet: ${plural(n, 'finished ticket')} ${n === 1 ? 'waits' : 'wait'} for that deploy.`,
      actionLabel: input.selfDeploy
        ? 'Nothing to click: deploy, and the reporters are asked then.'
        : 'Nothing to click yet: once it is deployed, Mark deployed asks the reporters.',
      action: { kind: 'none' },
      confirm: null,
    };
  }
  const reporters = input.waitingDeploySince.length;
  const forge = input.forge ?? 'GitHub';
  const whom = reporters === 1 ? 'the reporter' : plural(reporters, 'reporter');
  return {
    ...base,
    message: `${plural(n, 'finished ticket')} ${n === 1 ? 'waits' : 'wait'} for a deploy. Mark deployed?`,
    actionLabel: 'Mark deployed',
    action: { kind: 'mark-deployed' },
    confirm: input.landedCheck
      ? `Mark this map deployed?\n\nThis asks ${whom} on ${forge} to check their fix — only for work whose merge is live.`
      : `Mark this map deployed?\n\nThis asks ${reporters === 1 ? whom : `all ${whom}`} on ${forge} to check their fix — you are saying it is live.`,
  };
}

// ── 4. Approvals wait > 24 h, and a Slack channel does not hear them ──

export interface SlackApprovalsInput {
  mapId: string;
  /** Slack is set up on this server (a bot token). */
  slackConfigured: boolean;
  /** A workspace-wide Slack subscription already hears `ticket.proposed` for this map. */
  workspaceHears: boolean;
  /** When each ticket still waiting for approval was proposed. */
  approvalsSince: ReadonlyArray<string | null>;
  /** The map's own Slack channel subscriptions (not workspace-wide ones). */
  channels: ReadonlyArray<{ webhookId: string; channel: string; events: readonly WebhookEvent[]; active: boolean }>;
}

export function slackApprovalsSuggestion(input: SlackApprovalsInput, now: Date): Suggestion | null {
  if (!input.slackConfigured || input.workspaceHears) return null;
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

// ── 5. Blocker questions on a parked branch ──

type ParkedQuestionNode = Pick<Node, 'id' | 'parentId' | 'text' | 'status' | 'blockedReason'> & {
  parked?: boolean;
  blockerInfo?: Node['blockerInfo'];
};

const titleOf = (n: { text: string }) => n.text.trim() || 'Untitled';

/**
 * One per parked branch holding open questions (keyed by its outermost
 * parked node), listing them. Un-parking hands the branch to the fleet, so
 * the card and the confirm say how many tickets that releases.
 */
export function parkedQuestionSuggestions(
  input: { mapId: string; nodes: readonly ParkedQuestionNode[]; statusWorkflow: MindMap['statusWorkflow'] | null | undefined },
): Suggestion[] {
  const nodes = [...input.nodes];
  const parked = parkedNodeIds(nodes);
  if (parked.size === 0) return [];
  const isDone = buildIsDonePredicate(input.statusWorkflow ?? []);
  const open = (n: ParkedQuestionNode) => !isDone(n.status) && n.status !== 'cancelled';
  const byId = new Map(nodes.map((n) => [n.id, n]));

  // Questions, grouped by the outermost parked node that holds them.
  const groups = new Map<string, { holderIds: Set<string>; questions: ParkedQuestionNode[] }>();
  for (const n of nodes) {
    if (!parked.has(n.id) || !open(n)) continue;
    if (!n.blockedReason?.trim() || n.blockerInfo?.kind !== 'question') continue;
    const holders = parkedHolders(n, byId);
    if (holders.length === 0) continue;
    const top = holders[holders.length - 1].id;
    const g = groups.get(top) ?? { holderIds: new Set<string>(), questions: [] };
    for (const h of holders) g.holderIds.add(h.id);
    g.questions.push(n);
    groups.set(top, g);
  }

  const parents = new Set(nodes.map((n) => n.parentId).filter((p): p is string => p !== null));
  const out: Suggestion[] = [];
  for (const [topId, g] of groups) {
    const top = byId.get(topId)!;
    // What un-parking releases: open leaves in the branch that are parked now and not after.
    const after = parkedNodeIds(nodes.map((n) => (g.holderIds.has(n.id) ? { ...n, parked: false } : n)));
    const inBranch = (n: ParkedQuestionNode) => {
      const seen = new Set<string>();
      for (let c: ParkedQuestionNode | undefined = n; c && !seen.has(c.id); c = c.parentId ? byId.get(c.parentId) : undefined) {
        if (c.id === topId) return true;
        seen.add(c.id);
      }
      return false;
    };
    const released = nodes.filter((n) => !parents.has(n.id) && open(n) && parked.has(n.id) && !after.has(n.id) && inBranch(n)).length;
    const name = `«${titleOf(top)}»`;
    const nested = g.holderIds.size > 1 ? ` (and ${plural(g.holderIds.size - 1, 'parked branch', 'parked branches')} inside it)` : '';
    const qs = g.questions.map((q) => `"${titleOf(q)}"`).join(', ');
    const releases = `${plural(released, 'ticket')} become${released === 1 ? 's' : ''} pullable by the fleet`;
    out.push({
      key: `parked-question:${topId}`,
      id: 'parked-question',
      mapId: input.mapId,
      audience: 'person',
      message: `${plural(g.questions.length, 'question')} ${g.questions.length === 1 ? 'waits' : 'wait'} on the parked branch ${name} until it is un-parked: ${qs}. Un-parking it: ${releases}.`,
      actionLabel: `Un-park ${name}`,
      action: { kind: 'unpark', nodeId: topId, holderIds: [...g.holderIds], questionIds: g.questions.map((q) => q.id) },
      confirm: `Un-park ${name}${nested} — ${releases}?`,
    });
  }
  return out;
}

// ── 6. Forecasts guess blind: most open leaves unestimated, a forecast read lately ──

export interface EstimateDraftsInput {
  mapId: string;
  /** The drafts can run on this server (AI on, the local model reachable). */
  available: boolean;
  /** Leaves the drafts would estimate (server draftCandidates: committed work without an estimate). */
  candidates: number;
  map: { aiEstimateDrafts?: boolean; aiPolicy?: AiPolicy; statusWorkflow?: MindMap['statusWorkflow'] };
  nodes: ReadonlyArray<Pick<Node, 'id' | 'parentId' | 'status' | 'effortEstimate'> & { parked?: boolean }>;
  /** The last completion_forecast / remaining_work read on this map; null = none known. */
  forecastReadAt: string | null;
}

export function estimateDraftsSuggestion(input: EstimateDraftsInput, now: Date): Suggestion | null {
  const { map } = input;
  // Already drafting, or no AI allowed on the map: nothing to switch on.
  if (!input.available || map.aiEstimateDrafts !== false || map.aiPolicy === 'none' || input.candidates === 0) return null;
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
    message: `Forecasts guess blind: ${plural(input.candidates, 'committed ticket')} ${input.candidates === 1 ? 'has' : 'have'} no estimate. Draft estimates with AI?`,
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
