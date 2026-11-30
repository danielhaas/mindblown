/**
 * Setup suggestions (#723) — the state and the actions around core
 * setupSuggestions.ts. People don't read settings pages; they react when
 * something just cost them a day. So a suggestion appears only when the
 * data shows a setting would have helped.
 *
 *   sweepSuggestions   the timer (index.ts, with the daily-mail tick):
 *                      gathers each map's data, runs the triggers, stores
 *                      what holds per person and marks the rest not holding
 *   listSuggestions    the reader's open ones — Fleet tab (admins), Your
 *                      steps (personal), the daily digest, list_suggestions
 *   dismissSuggestion  Not now (7 days) / Never
 *   actOnSuggestion    Set it up: opens Settings, or does the one thing it
 *                      names. Never runs by itself; Mark deployed keeps its
 *                      confirm on the card.
 *
 * A Not now'd suggestion comes back after 7 days only if the sweep still
 * finds it; a Never one never does.
 */
import {
  WEBHOOK_EVENTS,
  askSlackItems,
  forgeLabel,
  webhookHears,
  deployProbeSuggestion,
  dismissSuggestionState,
  estimateDraftsSuggestion,
  markDeployedSuggestion,
  parkedQuestionSuggestions,
  slackApprovalsSuggestion,
  slackLinkSuggestion,
  suggestionOpen,
  withTicketProposed,
} from '@mindblown/core';
import type { Suggestion, SuggestionActResult, SuggestionDismissal, SuggestionId, SuggestionList, SuggestionView } from '@mindblown/core';
import * as suggestionDb from '../db/setupSuggestions.js';
import * as mapDb from '../db/maps.js';
import * as permDb from '../db/permissions.js';
import * as slackDb from '../db/slack.js';
import * as checkDb from '../db/reporterChecks.js';
import { userAnswerer } from '../db/answerer.js';
import { waitingMaps } from '../lib/waitingMaps.js';
import { slackConfigured } from '../lib/slack.js';
import { listPendingApprovals } from './approvals.js';
import { fleetInbox } from './asksInbox.js';
import { listFleetsForUser } from './fleets.js';
import { deployDriftFailed, driftAlertConfig, latestDeployDrift } from './deployDrift.js';
import { latestProbeResult } from './deployProbe.js';
import * as webhookService from './webhooks.js';
import { landedCheckFor, markDeployedLanded, type LandedCheck, type LandedDeploy } from './landedCheck.js';
import * as versionDb from '../db/versions.js';
import { pickActiveLane } from '../lib/activeLane.js';
import { draftCandidates } from '../sync/estimateDrafts.js';
import { aiEnabled } from '../ai/client.js';
import { localChatUsable } from '../ai/health.js';

const FRONTEND_URL = process.env.FRONTEND_URL ?? 'http://localhost:5180';

export interface SuggestionError {
  status: number;
  code: string;
  message: string;
}

const fail = (status: number, code: string, message: string): SuggestionError => ({ status, code, message });

// ── The sweep ──────────────────────────────────────────────────────────

export interface Findings {
  found: Array<{ userId: string; suggestion: Suggestion }>;
  /** Triggers whose data could not be read: their stored rows are left as they are. */
  failed: Set<SuggestionId>;
  /** One map's trigger that could not be read (`<mapId>|<suggestion id>`): its stored row is left as it is. */
  held?: Set<string>;
  errors: string[];
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Map admins who are people: the creator (when a person) and every admin grant to a person. */
async function mapAdmins(map: { id: string; createdBy: string }): Promise<string[]> {
  const grants = await permDb.listPermissions(map.id);
  const ids = new Set<string>();
  if (await suggestionDb.isPerson(map.createdBy)) ids.add(map.createdBy);
  for (const g of grants) if (g.permission === 'admin' && g.userKind === 'person') ids.add(g.userId);
  return [...ids];
}

/**
 * Merged commits MindBlown knows are not live on this map: its deploy
 * probe's drift, else the own-checkout drift when the map is bound to the
 * repo this server runs from. null = not known.
 */
function notLiveOn(mapId: string, repo: string | null): number | null {
  const probe = latestProbeResult(mapId);
  if (probe?.drift) return probe.drift.undeployed.length;
  const own = latestDeployDrift();
  if (own?.repo && repo && own.repo.toLowerCase() === repo) return own.undeployed.length;
  return null;
}

/** The open questions on each live map waiting on this person, as their start times. */
async function questionsWaitingOn(userId: string): Promise<Map<string, Array<string | null>>> {
  const live = new Map(waitingMaps(await mapDb.listMapsForUser(userId)).map((m) => [m.id, m.name]));
  const answerer = await userAnswerer(userId);
  const out = new Map<string, Array<string | null>>();
  const seen = new Set<string>();
  for (const fleet of await listFleetsForUser(userId)) {
    const inbox = await fleetInbox(userId, fleet.id, { status: 'open' });
    if ('status' in inbox) throw new Error(`fleet ${fleet.id} inbox: ${inbox.status} ${inbox.message}`);
    for (const item of askSlackItems(inbox.items, live, fleet, answerer, FRONTEND_URL)) {
      if (!item.mapId || seen.has(item.key)) continue;
      seen.add(item.key);
      out.set(item.mapId, [...(out.get(item.mapId) ?? []), item.since]);
    }
  }
  return out;
}

/** Everything the triggers read, for every live map and person. */
export async function gatherFindings(now: Date = new Date()): Promise<Findings> {
  const out: Findings = { found: [], failed: new Set(), held: new Set(), errors: [] };
  const push = (userIds: string[], s: Suggestion | null) => {
    if (s) for (const userId of userIds) out.found.push({ userId, suggestion: s });
  };
  const failed = (id: SuggestionId, where: string, e: unknown) => {
    out.failed.add(id);
    out.errors.push(`${id} ${where}: ${errText(e)}`);
  };

  const live = waitingMaps(await mapDb.listMaps());
  const ids = live.map((m) => m.id);
  const waitingDeploy = new Map<string, string[]>();
  try {
    for (const row of await checkDb.listOpenChecks(ids)) {
      if (row.state === 'waiting-deploy') waitingDeploy.set(row.mapId, [...(waitingDeploy.get(row.mapId) ?? []), row.createdAt.toISOString()]);
    }
  } catch (e) {
    failed('deploy-probe', 'reporter checks', e);
    failed('mark-deployed', 'reporter checks', e);
  }
  const reads = await suggestionDb.forecastReadsOf(ids).catch((e) => {
    failed('estimate-drafts', 'forecast reads', e);
    return new Map<string, string>();
  });
  const thresholdMs = driftAlertConfig().afterMs;
  // A failed own-drift check is "unknown", not "no drift": which maps run from this checkout, and whether their merges are live, is not known.
  const ownUnknown = deployDriftFailed();
  if (ownUnknown) {
    failed('deploy-probe', 'own deploy drift', 'the last check failed');
  }
  const own = latestDeployDrift()?.repo?.toLowerCase() ?? null;
  const slackOn = slackConfigured();
  const draftsAvailable = aiEnabled && localChatUsable();

  for (const m of live) {
    const data = await mapDb.getMap(m.id).catch(() => null);
    if (!data) continue;
    const { map, nodes } = data;
    const admins = await mapAdmins(map);
    const repo = map.githubRepoOwner && map.githubRepoName ? `${map.githubRepoOwner}/${map.githubRepoName}`.toLowerCase() : null;
    const since = waitingDeploy.get(map.id) ?? [];
    const notLive = notLiveOn(map.id, repo);

    if (!ownUnknown) {
      push(admins, deployProbeSuggestion({ mapId: map.id, deployProbe: map.deployProbe, selfDrift: !!repo && repo === own, waitingDeploySince: since, thresholdMs }, now));
    }
    // What is live decides Mark deployed (#731): unknown (a failed probe) offers nothing — it is not "deployed".
    // Only maps with tickets waiting for a deploy can get it: the others spend no forge read.
    // A check that throws (the forge binding unreadable) is transient: the stored suggestion holds.
    const landed: LandedCheck | null =
      since.length === 0
        ? null
        : await landedCheckFor(map.id, {
            githubRepoOwner: map.githubRepoOwner ?? null,
            githubRepoName: map.githubRepoName ?? null,
            deployProbe: map.deployProbe ?? null,
          }).catch((e) => {
            out.held!.add(`${map.id}|mark-deployed`);
            out.errors.push(`mark-deployed map ${map.id}: ${errText(e)}`);
            return null;
          });
    if (landed && landed.kind !== 'unknown') {
      const check = landed.kind === 'deployed-commit' ? landed : null;
      push(
        admins,
        markDeployedSuggestion(
          { mapId: map.id, waitingDeploySince: since, notLive, forge: forgeLabel(map.forgeKind), landedCheck: !!check, selfDeploy: check?.source === 'running' },
          now,
        ),
      );
    }

    if (slackOn) {
      try {
        const hooks = (await webhookService.listWebhooks(map.id)).filter((h) => h.slackChannel && h.active);
        const mapHooks = hooks.filter((h) => h.mapId === map.id);
        const workspaceHears = hooks.some((h) => h.mapId === null && webhookHears(h.events, 'ticket.proposed'));
        if (mapHooks.length > 0 && !workspaceHears) {
          const approvals = await listPendingApprovals(map.createdBy, { mapId: map.id });
          if ('status' in approvals) throw new Error(approvals.message);
          push(
            admins,
            slackApprovalsSuggestion(
              {
                mapId: map.id,
                slackConfigured: true,
                workspaceHears,
                approvalsSince: approvals.items.map((p) => p.approval.at ?? null),
                channels: mapHooks.map((h) => ({ webhookId: h.id, channel: h.slackChannel!, events: h.events, active: h.active })),
              },
              now,
            ),
          );
        }
      } catch (e) {
        failed('slack-approvals', `map ${map.id}`, e);
      }
    }

    // Nobody records who asked a question: the map owner (a person) is asked to un-park.
    const owner = (await suggestionDb.isPerson(map.createdBy)) ? [map.createdBy] : [];
    for (const s of parkedQuestionSuggestions({ mapId: map.id, nodes, statusWorkflow: map.statusWorkflow })) push(owner, s);

    try {
      const lane = pickActiveLane(await versionDb.listVersions(map.id));
      const candidates = draftCandidates(nodes, map.statusWorkflow, lane?.id ?? null, now.getTime()).length;
      push(admins, estimateDraftsSuggestion({ mapId: map.id, available: draftsAvailable, candidates, map, nodes, forecastReadAt: reads.get(map.id) ?? null }, now));
    } catch (e) {
      failed('estimate-drafts', `map ${map.id}`, e);
    }
  }

  // Questions waited for a person whom Slack could have reached: one suggestion per person, across maps.
  if (slackOn) {
    const mapNames = new Map(live.map((m) => [m.id, m.name]));
    for (const userId of await suggestionDb.listPersonIds()) {
      try {
        const link = await slackDb.getLink(userId);
        if (link?.verifiedAt) continue;
        const waiting = await questionsWaitingOn(userId);
        if (waiting.size === 0) continue;
        // Stored under one map: where it already is (its Not now / Never stay), else the map with the most questions.
        const existing = (await suggestionDb.listForUser(userId)).find((r) => r.key === 'slack-link');
        const home = existing?.mapId ?? [...waiting].sort((a, b) => b[1].length - a[1].length)[0][0];
        push(
          [userId],
          slackLinkSuggestion(
            {
              mapId: home,
              slackConfigured: true,
              verified: false,
              questionsSince: [...waiting.values()].flat(),
              mapNames: [...waiting.keys()].map((id) => mapNames.get(id) ?? id),
            },
            now,
          ),
        );
      } catch (e) {
        failed('slack-link', `user ${userId}`, e);
      }
    }
  }
  return out;
}

export interface SweepResult {
  found: number;
  gone: number;
  errors: string[];
}

/** One sweep: store what holds, mark what stopped holding. */
export async function sweepSuggestions(now: Date = new Date(), gather: (now: Date) => Promise<Findings> = gatherFindings): Promise<SweepResult> {
  const f = await gather(now);
  const found = new Set<string>();
  for (const { userId, suggestion } of f.found) {
    await suggestionDb.upsertFound(userId, suggestion);
    found.add(`${userId}|${suggestion.mapId}|${suggestion.key}`);
  }
  let gone = 0;
  for (const r of await suggestionDb.listHolding()) {
    if (found.has(`${r.userId}|${r.mapId}|${r.key}`) || f.failed.has(r.id as SuggestionId) || f.held?.has(`${r.mapId}|${r.id}`)) continue;
    await suggestionDb.setHolds(r.userId, r.mapId, r.key, false);
    gone++;
  }
  return { found: f.found.length, gone, errors: f.errors };
}

// ── The reader ─────────────────────────────────────────────────────────

/** May this person still see it — admin for the map's admins' ones, view for their own. */
async function mayStillSee(userId: string, s: Suggestion): Promise<boolean> {
  const perm = await permDb.getPermission(s.mapId, userId);
  return permDb.hasPermission(perm, s.audience === 'admin' ? 'admin' : 'view');
}

/** Person-wide suggestions: stored under one map, shown on every map. */
const PERSON_WIDE: ReadonlySet<string> = new Set<SuggestionId>(['slack-link']);

/** The reader's open suggestions (one map — plus the person-wide ones — or all), first shown now if never before. */
export async function listSuggestions(userId: string, scope: { mapId?: string } = {}, now: Date = new Date()): Promise<SuggestionList> {
  const rows = (await suggestionDb.listForUser(userId)).filter(
    (r) => !scope.mapId || r.mapId === scope.mapId || PERSON_WIDE.has(r.suggestion.id),
  );
  const items: SuggestionView[] = [];
  for (const r of rows) {
    if (!suggestionOpen({ holds: r.holds, notNowUntil: r.notNowUntil?.toISOString() ?? null, never: r.never }, now)) continue;
    if (!(await mayStillSee(userId, r.suggestion))) continue;
    items.push({ ...r.suggestion, mapName: r.mapName, shownAt: (r.shownAt ?? now).toISOString() });
  }
  await suggestionDb.markShown(userId, rows.filter((r) => !r.shownAt && items.some((i) => i.mapId === r.mapId && i.key === r.key)), now);
  items.sort((a, b) => a.mapName.localeCompare(b.mapName) || a.key.localeCompare(b.key));
  return { items };
}

async function openRow(userId: string, mapId: string, key: string, now: Date): Promise<suggestionDb.SuggestionRow | SuggestionError> {
  const row = (await suggestionDb.listForUser(userId, mapId)).find((r) => r.key === key);
  if (!row || !(await mayStillSee(userId, row.suggestion))) return fail(404, 'SUGGESTION_NOT_FOUND', `No suggestion ${key} on map ${mapId}`);
  if (!suggestionOpen({ holds: row.holds, notNowUntil: row.notNowUntil?.toISOString() ?? null, never: row.never }, now)) {
    return fail(409, 'SUGGESTION_CLOSED', 'This suggestion is not open any more');
  }
  return row;
}

/** Not now (7 days) / Never. */
export async function dismissSuggestion(
  userId: string,
  mapId: string,
  key: string,
  choice: SuggestionDismissal,
  now: Date = new Date(),
): Promise<{ ok: true; choice: SuggestionDismissal; until: string | null } | SuggestionError> {
  const row = (await suggestionDb.listForUser(userId, mapId)).find((r) => r.key === key);
  if (!row) return fail(404, 'SUGGESTION_NOT_FOUND', `No suggestion ${key} on map ${mapId}`);
  const next = dismissSuggestionState({ holds: row.holds, notNowUntil: row.notNowUntil?.toISOString() ?? null, never: row.never }, choice, now);
  await suggestionDb.setDismissal(userId, mapId, key, choice === 'never' ? { never: true } : { notNowUntil: new Date(next.notNowUntil!) });
  return { ok: true, choice, until: choice === 'never' ? null : next.notNowUntil };
}

/** The writes Set it up makes, as the person who clicked (the chat backend: attributed and broadcast). */
export interface ActDeps {
  /** Mark deployed through the one landed check (services/landedCheck.ts). */
  markDeployed: (mapId: string) => Promise<LandedDeploy>;
  updateMap: (userId: string, mapId: string, fields: { aiEstimateDrafts: boolean }) => Promise<unknown>;
  updateNode: (userId: string, mapId: string, nodeId: string, fields: { parked: boolean }) => Promise<unknown>;
  /** The drafts can run now (AI on, local model reachable). */
  draftsAvailable: () => boolean;
}

const realActDeps: ActDeps = {
  markDeployed: (mapId) => markDeployedLanded(mapId),
  updateMap: async (userId, mapId, fields) => (await import('../ai/backend.js')).createChatBackend(userId).updateMap(mapId, fields),
  updateNode: async (userId, mapId, nodeId, fields) => (await import('../ai/backend.js')).createChatBackend(userId).updateNode(mapId, nodeId, fields),
  draftsAvailable: () => aiEnabled && localChatUsable(),
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Set it up. Opening Settings changes nothing (`open` says where); every
 * other action makes exactly the one change its button names and says
 * what changed. The suggestion then stops holding until the sweep finds
 * its trigger again. A notice (`none`) has nothing to set up.
 */
export async function actOnSuggestion(
  userId: string,
  mapId: string,
  key: string,
  now: Date = new Date(),
  deps: ActDeps = realActDeps,
): Promise<SuggestionActResult | SuggestionError> {
  const row = await openRow(userId, mapId, key, now);
  if ('status' in row) return row;
  const a = row.suggestion.action;
  if (a.kind === 'open-settings') return { changed: null, open: a.anchor };
  if (a.kind === 'none') return fail(409, 'NOTHING_TO_SET_UP', 'This one is a notice: there is nothing to set up.');

  // Every change here is a map change: edit on the map at least (admin for the admins' ones, checked above).
  if (!permDb.hasPermission(await permDb.getPermission(mapId, userId), 'edit')) return fail(403, 'FORBIDDEN', 'You need edit permission on this map');

  let changed: string;
  if (a.kind === 'mark-deployed') {
    // Only work whose merge is live; refused while what is live is unknown.
    const out = await deps.markDeployed(mapId);
    if ('unknown' in out) return fail(409, 'DEPLOY_UNKNOWN', out.unknown);
    if ('failed' in out) return fail(503, 'DEPLOY_FAILED', out.failed);
    const r = out.result;
    changed = `Marked deployed: ${plural(r.asked.length, 'reporter')} asked to check their fix` +
      (r.notLanded.length ? `, ${r.notLanded.length} not asked (not merged or not live yet)` : '') +
      (r.failed.length ? `, ${r.failed.length} failed (${r.failed.map((f) => f.error).join('; ')})` : '') + '.';
  } else if (a.kind === 'slack-approvals') {
    const sub = await webhookService.getWebhookForMap(mapId, a.webhookId);
    if (!sub) return fail(404, 'WEBHOOK_NOT_FOUND', `The channel subscription for ${a.channel} is gone`);
    try {
      await webhookService.updateWebhook(sub, { events: withTicketProposed(sub.events, WEBHOOK_EVENTS) }, userId);
    } catch (e) {
      return fail(400, 'WEBHOOK_UPDATE_FAILED', errText(e));
    }
    changed = `${a.channel} now hears ticket.proposed: tickets waiting for approval post there with Approve / Reject.`;
  } else if (a.kind === 'unpark') {
    for (const id of a.holderIds) await deps.updateNode(userId, mapId, id, { parked: false });
    const questions = a.questionIds?.length ?? 1;
    changed = `Un-parked ${plural(a.holderIds.length, 'branch', 'branches')}: ${plural(questions, 'question')} on the Questions card now, and the branch's tickets are pullable by the fleet.`;
  } else {
    await deps.updateMap(userId, mapId, { aiEstimateDrafts: true });
    changed = deps.draftsAvailable()
      ? 'AI estimate drafts are on for this map: committed tickets without an estimate get a draft over the next runs (5 per run, every 10 minutes), marked as drafts until someone sets the estimate.'
      : 'AI estimate drafts are on for this map, but no local model is reachable right now: nothing is drafted until it is.';
  }
  await suggestionDb.setHolds(userId, mapId, key, false);
  return { changed, open: null };
}

/** A completion_forecast / remaining_work read (best effort: a failed note never fails the read). */
export function noteForecastRead(mapId: string, at: Date = new Date()): void {
  suggestionDb.noteForecastRead(mapId, at).catch(() => {});
}
