/**
 * Setup catalogue — the read side (core setupCatalogue.ts): gathers what
 * each entry's "counts as on" rule reads from the services that own it.
 *
 *   mapSetup(mapId)      — map scope (callers check admin on the map)
 *   personSetup(userId)  — person scope, the caller's own settings
 *
 * The REST routes (routes/setupCatalogue.ts) and the chat backend both call
 * these, so the `setup_status` tool reads what GET /api/…/setup reads.
 */
import { DOCS_FILL_TAG, mapSetupCatalogue, personSetupCatalogue } from '@mindblown/core';
import type { MapSetupView, PersonSetupView } from '@mindblown/core';
import * as mapDb from '../db/maps.js';
import * as fleetDb from '../db/fleets.js';
import * as versionDb from '../db/versions.js';
import * as digestDb from '../db/digestMails.js';
import * as answererDb from '../db/answerer.js';
import * as docDriftDb from '../db/docDriftRuns.js';
import { getMapForgeKind } from '../lib/githubContext.js';
import { forgeProblemForMap } from '../lib/forgeProblem.js';
import { slackConfigured } from '../lib/slack.js';
import * as trustService from './trustPolicy.js';
import * as webhookService from './webhooks.js';
import * as slackService from './slack.js';
import { claudeRefusals } from '../ai/providers/fallback.js';

/** The map's catalogue; null when the map does not exist. */
export async function mapSetup(mapId: string): Promise<MapSetupView | null> {
  const data = await mapDb.getMap(mapId);
  if (!data) return null;
  const { map, nodes } = data;
  const [forgeKind, forgeProblem, fleet, trust, versions, hooks, docDriftRuns] = await Promise.all([
    getMapForgeKind(mapId),
    // A failed reachability check must not fail the catalogue: "no problem known".
    forgeProblemForMap(map).catch(() => null),
    map.fleetId ? fleetDb.getFleet(map.fleetId) : Promise.resolve(null),
    trustService.getTrustPolicy(mapId),
    versionDb.listVersions(mapId),
    webhookService.listWebhooks(mapId),
    docDriftDb.listRuns(mapId, 1),
  ]);
  const entries = mapSetupCatalogue({
    map: { ...map, forgeKind, forgeProblem },
    fleet: fleet ? { name: fleet.name, autoCheckBlockers: fleet.autoCheckBlockers, maxActiveClaims: fleet.maxActiveClaims } : null,
    trust: {
      trustedUserIds: trust?.policy.trustedUserIds ?? [],
      trustedForgeLogins: trust?.policy.trustedForgeLogins ?? [],
      levels: trust?.policy.levels,
      isDefault: trust?.isDefault ?? true,
    },
    versions,
    nodes,
    slackChannels: hooks
      .filter((h) => h.slackChannel)
      .map((h) => ({ channel: h.slackChannel!, events: h.events, active: h.active })),
    slackConfigured: slackConfigured(),
    lastDocDrift: docDriftRuns[0] ?? null,
    docsFillStarted: nodes.some((n) => !n.deletedAt && (n.tags ?? []).includes(DOCS_FILL_TAG)),
  });
  return { mapId, mapName: map.name, entries, claudeRefusals: claudeRefusals() };
}

export interface SetupError {
  status: number;
  code: string;
  message: string;
}

/** The person's catalogue. A fleet service user has no person settings (no mail, no Slack DMs). */
export async function personSetup(userId: string): Promise<PersonSetupView | SetupError> {
  if (await fleetDb.isFleetUser(userId)) {
    return { status: 403, code: 'FORBIDDEN', message: 'Fleet service users have no personal settings' };
  }
  const [slack, digestMail, answerer, maps] = await Promise.all([
    slackService.getSlackSettings(userId),
    digestDb.getDigestMailEnabled(userId),
    answererDb.getAnswerer(userId),
    mapDb.listMapsForUser(userId),
  ]);
  if ('status' in slack) return slack;
  if (!answerer) return { status: 404, code: 'USER_NOT_FOUND', message: 'User not found' };
  const entries = personSetupCatalogue({
    slack,
    digestMail,
    answerer,
    mapNames: Object.fromEntries(maps.map((m) => [m.id, m.name])),
  });
  return { entries, claudeRefusals: claudeRefusals() };
}
