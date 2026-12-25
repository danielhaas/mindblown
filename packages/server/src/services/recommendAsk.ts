/**
 * Writing what a check of an open ask found (Questions 3): the fleet's check
 * pass records a recommendation or a moot verdict through recommend_ask / PUT
 * …/asks/:askId/check. Shared by the REST routes and the in-app chat backend.
 * It never answers or closes the ask.
 */
import { askCheckFingerprint, parseAskCheckInput, parseRecheckQuestion } from '@mindblown/core';
import type { AskCheck, AskRecheck, AskRow } from '@mindblown/core';
import type { AskKey } from '../db/asks.js';
import * as checksDb from '../db/askChecks.js';
import * as routesDb from '../db/askRoutes.js';
import * as fleetEntityDb from '../db/fleets.js';
import * as permDb from '../db/permissions.js';
import { broadcast } from '../ws.js';
import { inbox, resolveFleetAnswer } from './asksInbox.js';
import { answerName, type RoutingError } from './askRouting.js';
import { slackAskRefresh } from './slack.js';

/** The ask a fleet route means — and may this user check it? Edit on its map (a routed reader may answer, not recommend); fleet-level = as an answer. */
export async function resolveFleetCheck(userId: string, fleetId: string, askId: string, mapId?: string): Promise<AskKey | RoutingError> {
  const key = await resolveFleetAnswer(userId, fleetId, askId, mapId);
  if ('status' in key) return key;
  if (key.mapId && !permDb.hasPermission(await permDb.getPermission(key.mapId, userId), 'edit')) {
    return { status: 403, code: 'FORBIDDEN', message: "Edit access to the ask's map required" };
  }
  return key;
}

const notFound = (askId: string): RoutingError => ({ status: 404, code: 'ASK_NOT_FOUND', message: `No open ask ${askId}` });

/** The map's ask as a key; the caller checked edit on the map. */
export async function mapCheckKey(mapId: string, askId: string): Promise<AskKey | RoutingError> {
  const fleetId = await fleetEntityDb.getMapFleetId(mapId);
  return fleetId ? { fleetId, mapId, askId } : notFound(askId);
}

export async function openRow(k: AskKey): Promise<AskRow | null> {
  const scope = k.mapId ? { fleetId: k.fleetId, mapId: k.mapId } : { fleetId: k.fleetId, visibleMapIds: [], fleetLevel: true };
  const { items } = await inbox(scope, { status: 'open' }, false);
  return items.find((r) => r.ask.id === k.askId && (r.mapId ?? null) === k.mapId) ?? null;
}

/** Record a check (the caller resolved the key). Returns the check the ask shows now, or why it was refused. */
export async function recommendAsk(userId: string, k: AskKey, input: unknown): Promise<AskCheck | RoutingError> {
  const row = await openRow(k);
  if (!row) return notFound(k.askId);
  const values = parseAskCheckInput(input, row.ask.options ?? []);
  if (typeof values === 'string') return { status: 400, code: 'VALIDATION_ERROR', message: values };
  // A person's check carries their own name, as an answer does; the owner and a fleet name the checker.
  const owner = k.mapId ? (await routesDb.getMapOwner(k.mapId))?.ownerId === userId : true;
  const checkedBy = (await answerName(userId, owner, values.checkedBy ?? undefined)) ?? (await routesDb.getUserBrief(userId))?.name ?? 'MindBlown';
  await checksDb.saveAskCheck({ ...k, ...values, checkedBy, checkedAt: new Date(values.checkedAt), fingerprint: askCheckFingerprint(row.ask) });
  return (await announce(k, row))!;
}

/**
 * Ask the fleet's check pass to look again (Questions 6, Discuss): the ask
 * shows the request (list_asks "RE-CHECK ASKED") until a newer check is
 * written. Edit on the ask's map, as for a check (the caller checked it).
 */
export async function requestRecheck(userId: string, k: AskKey, question: unknown): Promise<AskRecheck | RoutingError> {
  const q = parseRecheckQuestion(question);
  if (typeof q !== 'string') return { status: 400, code: 'VALIDATION_ERROR', message: q.error };
  const row = await openRow(k);
  if (!row) return notFound(k.askId);
  const requestedBy = (await routesDb.getUserBrief(userId))?.name.trim() || 'MindBlown';
  const requestedAt = new Date();
  await checksDb.saveAskRecheck({ ...k, question: q, requestedBy, requestedAt });
  await announce(k, row);
  return { question: q, requestedBy, requestedAt: requestedAt.toISOString() };
}

/** Take the written check back. The daily AI check's verdict, if any, shows again. */
export async function clearAskCheck(k: AskKey): Promise<boolean> {
  const row = await openRow(k);
  const removed = await checksDb.deleteAskCheck(k);
  if (removed && row) await announce(k, row);
  return removed;
}

/** Open clients reload; the ask's Slack messages gain or lose the "Probably obsolete" line. */
async function announce(k: AskKey, before: AskRow): Promise<AskCheck | null> {
  const after = await openRow(k);
  const maps = await fleetEntityDb.listFleetMaps(k.fleetId);
  const event = { type: 'asks:updated', kind: 'check', askId: k.askId };
  if (k.mapId) broadcast(k.mapId, event);
  else for (const m of maps) broadcast(m.id, event);
  if (after && k.mapId && (before.check?.verdict === 'moot' || after.check?.verdict === 'moot')) {
    // Slow and never throws: the writer does not wait for Slack.
    void slackAskRefresh({ id: k.fleetId, name: '' }, after, maps.find((m) => m.id === k.mapId)?.name ?? '');
  }
  return after?.check ?? null;
}
