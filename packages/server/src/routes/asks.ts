/**
 * Asks inbox routes — `/leidang-asks` in the browser. Keyed by fleet since
 * #479; the map routes forward to the map's fleet and see that map's asks.
 *
 *   PUT  /api/maps/:id/asks                 — the collector's push for one map (orchestrator, every tick)
 *   GET  /api/maps/:id/asks                 — the map's inbox (?status=&hint=&answerer=&since=&limit=)
 *   POST /api/maps/:id/asks/:askId/answer   — answered | later | delegate | obsolete (writes like apply);
 *                                             a derived ask whose cause is settled: 200 { alreadyResolved: why }, nothing written
 *   POST /api/maps/:id/asks/worker-ack      — the fleet delivered the worker notes
 *   GET  /api/maps/:id/asks/for-me          — "Can you help?": open asks routed to me or open to anyone (view)
 *   GET  /api/maps/:id/asks/:askId/suggest  — members who might know, from attribution (edit)
 *   PUT  /api/maps/:id/asks/:askId/route    — { userId } | { to: id/email/name } | { anyone: true } (+ whoKnows, urgent) (edit);
 *                                             a step-* ask: the member is assigned the ticket too, the ledger says delegate
 *   DELETE /api/maps/:id/asks/:askId/route  — back to the owner; a step's assignment goes too (edit)
 *   PUT  /api/maps/:id/asks/:askId/check    — what a check found: { recommendation | moot: true, reason, evidence[], checkedAt, checkedBy } (edit)
 *   DELETE /api/maps/:id/asks/:askId/check  — take it back (edit)
 *   POST /api/maps/:id/asks/:askId/discuss  — Discuss (Questions 6): { messages } → SSE chat about this ask; whoever may
 *                                             answer it. Ends in a `proposal` the card sends to …/answer on the person's
 *                                             confirm — this route never answers (services/askDiscuss.ts)
 *
 *   PUT  /api/maps/:id/asks/:askId/step     — { step?, doneMeans? }: correct a to-do's two lines (Questions 11); they become the
 *                                             node's "Next step (a person): …" / "Done means: …"; whoever may answer it
 *
 *   PUT  /api/fleets/:id/asks               — a fleet-wide collector's push (items carry map_id)
 *   GET  /api/fleets/:id/asks               — the fleet's inbox, every map the reader can view (?productId= — only that product's maps, Products 3/7)
 *   POST /api/fleets/:id/asks/:askId/answer — ?mapId= picks the map when two share an ask id
 *   PUT  /api/fleets/:id/asks/:askId/check  — as on the map; ?mapId= as for an answer
 *   DELETE /api/fleets/:id/asks/:askId/check
 *   POST /api/fleets/:id/asks/worker-ack
 *
 * Auth: a signed-in user (session or API key). On the map routes push,
 * answer and ack need edit on the map — the answer writes nodes and
 * GitHub; the push is the orchestrator's own API key, the same one that
 * writes the knobs. A push for a map without a fleet is a 409.
 * On the fleet routes the read follows the fleet read rule (asks on maps
 * the reader can't view are left out; fleet-level asks need a reader of
 * every map). Push and ack need the fleet owner or edit on every map of the
 * fleet; an answer needs edit on the ask's map, or that for a fleet-level ask.
 * Onboarding 3/6: a reader may answer (action `answered` or `obsolete`) an ask routed
 * to them or open to anyone; a non-owner person's answer carries their name.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { parseAskDocument } from '@mindblown/core';
import type { AskAnswerInput, AskStatus } from '@mindblown/core';
import * as asksDb from '../db/asks.js';
import * as fleetEntityDb from '../db/fleets.js';
import * as permDb from '../db/permissions.js';
import { alreadyResolvedAnswer, answerAsk, AskAlreadyResolvedError, AskNotFoundError, AskValidationError, type AnswerAskOutcome } from '../services/asks.js';
import { fleetCheckBlockers, fleetInbox, mapInbox, resolveFleetAnswer } from '../services/asksInbox.js';
import { clearAskCheck, mapCheckKey, recommendAsk, resolveFleetCheck } from '../services/recommendAsk.js';
import { parseDiscussTurns, prepareDiscussion, streamDiscussion } from '../services/askDiscuss.js';
import { saveStepText, type StepTextInput } from '../services/stepText.js';
import { authorizeTickPush } from '../services/fleetTelemetry.js';
import { syncNodeToGitHub } from './nodes.js';
import { broadcast } from '../ws.js';
import { emitOpenedAsks, forgetAnswered } from '../services/webhooks.js';
import { slackChannelAnswered } from '../services/slackChannel.js';
import { slackDmsReplaced } from '../services/slack.js';
import { answerAccess, answerName, asksForMe, routeAsk, routeAskedPeople, suggestForAsk, unrouteAsk, type RouteInput, type RoutingError } from '../services/askRouting.js';

/** 135 items × ~2 kB today; room for the whole backlog, not for abuse. */
const PUSH_BODY_LIMIT = 4 * 1024 * 1024;
const STATUSES = new Set<string>(['open', 'answered', 'later', 'delegated', 'all']);

type ListQuery = { status?: string; hint?: string; answerer?: string; since?: string; limit?: string; productId?: string; notYet?: string };

function unauthorized(reply: FastifyReply) {
  return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
}

const fail = (reply: FastifyReply, status: number, code: string, message: string) => reply.status(status).send({ error: { code, message } });

async function requirePermission(
  req: { userId?: string },
  reply: FastifyReply,
  mapId: string,
  level: 'view' | 'edit',
): Promise<boolean> {
  if (!req.userId) {
    unauthorized(reply);
    return false;
  }
  const perm = await permDb.getPermission(mapId, req.userId);
  if (!permDb.hasPermission(perm, level)) {
    reply.status(403).send({ error: { code: 'FORBIDDEN', message: `${level === 'edit' ? 'Edit' : 'View'} access required` } });
    return false;
  }
  return true;
}

/** Same query rules for both inbox reads; null = the 400 was sent. */
function parseList(q: ListQuery, reply: FastifyReply): asksDb.AskListFilters | null {
  if (q.status !== undefined && !STATUSES.has(q.status)) {
    fail(reply, 400, 'VALIDATION_ERROR', 'status must be open | answered | later | delegated | all');
    return null;
  }
  const lim = q.limit !== undefined ? Number.parseInt(q.limit, 10) : undefined;
  return {
    status: (q.status as AskStatus | 'all' | undefined) ?? 'open',
    hint: q.hint,
    answerer: q.answerer,
    since: q.since,
    limit: lim !== undefined && Number.isFinite(lim) && lim > 0 ? lim : undefined,
    // Delegate 2/3: the steps not due yet, for a list that folds them ("Not yet").
    ...(q.notYet === '1' || q.notYet === 'true' ? { notYet: true } : {}),
  };
}

async function broadcastFleetMaps(fleetId: string, event: Record<string, unknown>): Promise<void> {
  for (const m of await fleetEntityDb.listFleetMaps(fleetId)) broadcast(m.id, event);
}

/** After an answer, from any surface (web, MCP, Slack #691): webhooks, open clients, the forge. */
export async function announceAnswer(key: asksDb.AskKey, out: AnswerAskOutcome): Promise<void> {
  // Answered: if the ask opens again, that is a new node.question.
  if (out.row.status !== 'open') void forgetAnswered(key.mapId, key.askId);
  if (out.node) {
    broadcast(out.node.mapId, { type: 'node:updated', nodeId: out.node.id, fields: out.changedFields, node: out.node });
    syncNodeToGitHub(out.node, out.changedFields, `ask ${key.askId}`).catch(() => {});
  }
  // Its message in a team's Slack channel says who answered (#692).
  if (out.row.status !== 'open') void slackChannelAnswered(key.mapId, key.askId, out.row);
  const event = { type: 'asks:updated', kind: 'answer', askId: key.askId, status: out.row.status };
  if (key.mapId) broadcast(key.mapId, event);
  else await broadcastFleetMaps(key.fleetId, event);
}

/**
 * Older asks a push closed as replaced by a newer question (db replaceAsks):
 * their DMs and channel posts say "Replaced by a newer question", no buttons.
 */
export async function announceReplaced(fleetId: string, replaced: asksDb.AskPushResult['replaced']): Promise<void> {
  for (const r of replaced) {
    void forgetAnswered(r.mapId, r.askId);
    await slackChannelAnswered(r.mapId, r.askId, r.row);
    await slackDmsReplaced(fleetId, r.mapId, r.askId);
  }
}

async function sendAnswer(reply: FastifyReply, key: asksDb.AskKey, body: AskAnswerInput, userId: string | null) {
  try {
    const out = await answerAsk(key, body, userId);
    await announceAnswer(key, out);
    return reply.send({ ask: out.row, plan: out.plan, ok: out.ok, node: out.node ? { id: out.node.id, status: out.node.status } : null });
  } catch (err) {
    // Before not-found, its base class: gone because it is settled is an answer, not an error.
    if (err instanceof AskAlreadyResolvedError) return reply.send(alreadyResolvedAnswer(err));
    if (err instanceof AskNotFoundError) return fail(reply, 404, 'ASK_NOT_FOUND', err.message);
    if (err instanceof AskValidationError) return fail(reply, 400, 'VALIDATION_ERROR', err.message);
    throw err;
  }
}

async function sendCheck(reply: FastifyReply, key: asksDb.AskKey | RoutingError, userId: string, body: unknown) {
  if ('status' in key) return fail(reply, key.status, key.code, key.message);
  const out = await recommendAsk(userId, key, body);
  return 'status' in out ? fail(reply, out.status, out.code, out.message) : reply.send({ check: out });
}

async function sendCheckCleared(reply: FastifyReply, key: asksDb.AskKey | RoutingError) {
  if ('status' in key) return fail(reply, key.status, key.code, key.message);
  return reply.send({ removed: await clearAskCheck(key) });
}

function askIdsOf(body: { askIds?: unknown } | undefined): string[] {
  return Array.isArray(body?.askIds) ? body.askIds.filter((x): x is string => typeof x === 'string') : [];
}

export async function asksRoutes(app: FastifyInstance): Promise<void> {
  app.put<{ Params: { id: string } }>('/api/maps/:id/asks', { bodyLimit: PUSH_BODY_LIMIT }, async (req, reply) => {
    if (!(await requirePermission(req, reply, req.params.id, 'edit'))) return;
    const doc = parseAskDocument(req.body);
    if (!doc) {
      return fail(reply, 400, 'VALIDATION_ERROR', 'Body must be a leidang-asks-collect document: { meta, items[] } with id + question per item');
    }
    if (doc.meta.map_id && doc.meta.map_id !== req.params.id) {
      return fail(reply, 400, 'VALIDATION_ERROR', `Document is for map ${doc.meta.map_id}, not ${req.params.id}`);
    }
    const fleetId = await fleetEntityDb.getMapFleetId(req.params.id);
    if (!fleetId) {
      return fail(reply, 409, 'NO_FLEET', `Map ${req.params.id} is not connected to a fleet. Connect it first (map Settings → Fleet, or update_map fleetId), then push again.`);
    }
    // Through a map route every item belongs to that map.
    const { opened, replaced, ...result } = await asksDb.replaceAsks(fleetId, req.params.id, doc.items.map((ask) => ({ ask, mapId: req.params.id })), doc.meta);
    void emitOpenedAsks(opened);
    await routeAskedPeople(opened);
    void announceReplaced(fleetId, replaced);
    broadcast(req.params.id, { type: 'asks:updated', kind: 'push', pushedAt: result.pushedAt });
    return reply.send({ ...result, replaced: replaced.map((r) => r.askId), fleetId });
  });

  app.get<{ Params: { id: string }; Querystring: ListQuery }>('/api/maps/:id/asks', async (req, reply) => {
    if (!(await requirePermission(req, reply, req.params.id, 'view'))) return;
    const filters = parseList(req.query, reply);
    if (!filters) return;
    return reply.send(await mapInbox(req.userId!, req.params.id, filters));
  });

  app.post<{ Params: { id: string; askId: string }; Body: AskAnswerInput }>('/api/maps/:id/asks/:askId/answer', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const body = (req.body ?? {}) as AskAnswerInput;
    // Edit, or a reader the ask is routed to (Onboarding 3/6).
    const access = await answerAccess(req.userId, req.params.id, req.params.askId, body.action);
    if ('status' in access) return fail(reply, access.status, access.code, access.message);
    const fleetId = await fleetEntityDb.getMapFleetId(req.params.id);
    if (!fleetId) return fail(reply, 404, 'ASK_NOT_FOUND', `Ask ${req.params.askId} not found`);
    const by = await answerName(req.userId, access.owner, body.by);
    return sendAnswer(reply, { fleetId, mapId: req.params.id, askId: req.params.askId }, { ...body, by }, req.userId);
  });

  // ── Routing (Onboarding 3/6) ────────────────────────────────────

  app.get<{ Params: { id: string } }>('/api/maps/:id/asks/for-me', async (req, reply) => {
    if (!(await requirePermission(req, reply, req.params.id, 'view'))) return;
    return reply.send({ items: await asksForMe(req.userId!, req.params.id) });
  });

  app.get<{ Params: { id: string; askId: string } }>('/api/maps/:id/asks/:askId/suggest', async (req, reply) => {
    if (!(await requirePermission(req, reply, req.params.id, 'edit'))) return;
    const out = await suggestForAsk(req.params.id, req.params.askId, req.userId!);
    return 'status' in out ? fail(reply, out.status, out.code, out.message) : reply.send(out);
  });

  app.put<{ Params: { id: string; askId: string }; Body: RouteInput }>('/api/maps/:id/asks/:askId/route', async (req, reply) => {
    if (!(await requirePermission(req, reply, req.params.id, 'edit'))) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (b.userId !== undefined && b.userId !== null && typeof b.userId !== 'string') return fail(reply, 400, 'VALIDATION_ERROR', 'userId must be a string');
    if (b.to !== undefined && b.to !== null && typeof b.to !== 'string') return fail(reply, 400, 'VALIDATION_ERROR', 'to must be a string');
    if (b.whoKnows !== undefined && b.whoKnows !== null && typeof b.whoKnows !== 'string') return fail(reply, 400, 'VALIDATION_ERROR', 'whoKnows must be a string');
    if (b.urgent !== undefined && typeof b.urgent !== 'boolean') return fail(reply, 400, 'VALIDATION_ERROR', 'urgent must be a boolean');
    const out = await routeAsk(req.userId!, req.params.id, req.params.askId, {
      userId: b.userId as string | null | undefined,
      to: b.to as string | null | undefined,
      anyone: b.anyone === true,
      whoKnows: b.whoKnows as string | null | undefined,
      urgent: b.urgent as boolean | undefined,
    });
    if ('status' in out) return fail(reply, out.status, out.code, out.message);
    broadcast(req.params.id, { type: 'asks:updated', kind: 'route', askId: req.params.askId });
    return reply.send({ route: out });
  });

  app.delete<{ Params: { id: string; askId: string } }>('/api/maps/:id/asks/:askId/route', async (req, reply) => {
    if (!(await requirePermission(req, reply, req.params.id, 'edit'))) return;
    const removed = await unrouteAsk(req.userId!, req.params.id, req.params.askId);
    if (removed) broadcast(req.params.id, { type: 'asks:updated', kind: 'route', askId: req.params.askId });
    return reply.send({ removed });
  });

  // ── What a check found (Questions 3) ────────────────────────────

  app.put<{ Params: { id: string; askId: string } }>('/api/maps/:id/asks/:askId/check', async (req, reply) => {
    if (!(await requirePermission(req, reply, req.params.id, 'edit'))) return;
    return sendCheck(reply, await mapCheckKey(req.params.id, req.params.askId), req.userId!, req.body);
  });

  app.delete<{ Params: { id: string; askId: string } }>('/api/maps/:id/asks/:askId/check', async (req, reply) => {
    if (!(await requirePermission(req, reply, req.params.id, 'edit'))) return;
    return sendCheckCleared(reply, await mapCheckKey(req.params.id, req.params.askId));
  });

  app.put<{ Params: { id: string; askId: string }; Querystring: { mapId?: string } }>('/api/fleets/:id/asks/:askId/check', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    return sendCheck(reply, await resolveFleetCheck(req.userId, req.params.id, req.params.askId, req.query.mapId), req.userId, req.body);
  });

  app.delete<{ Params: { id: string; askId: string }; Querystring: { mapId?: string } }>('/api/fleets/:id/asks/:askId/check', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    return sendCheckCleared(reply, await resolveFleetCheck(req.userId, req.params.id, req.params.askId, req.query.mapId));
  });

  // ── Discuss (Questions 6) ───────────────────────────────────────

  app.post<{ Params: { id: string; askId: string }; Body: { messages?: unknown } }>('/api/maps/:id/asks/:askId/discuss', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const turns = parseDiscussTurns(req.body?.messages);
    if (typeof turns === 'string') return fail(reply, 400, 'VALIDATION_ERROR', turns);
    const prepared = await prepareDiscussion(req.userId, req.params.id, req.params.askId);
    if ('status' in prepared) return fail(reply, prepared.status, prepared.code, prepared.message);
    await streamDiscussion(reply, req.userId, prepared, turns);
  });

  app.put<{ Params: { id: string; askId: string }; Body: StepTextInput }>('/api/maps/:id/asks/:askId/step', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const access = await answerAccess(req.userId, req.params.id, req.params.askId, 'answered');
    if ('status' in access) return fail(reply, access.status, access.code, access.message);
    try {
      return reply.send({ step: await saveStepText(req.params.id, req.params.askId, req.body ?? {}, req.userId) });
    } catch (err) {
      if (err instanceof AskNotFoundError) return fail(reply, 404, 'ASK_NOT_FOUND', err.message);
      if (err instanceof AskValidationError) return fail(reply, 400, 'VALIDATION_ERROR', err.message);
      throw err;
    }
  });

  app.post<{ Params: { id: string }; Body: { askIds?: unknown } }>('/api/maps/:id/asks/worker-ack', async (req, reply) => {
    if (!(await requirePermission(req, reply, req.params.id, 'edit'))) return;
    const ids = askIdsOf(req.body);
    if (ids.length === 0) return fail(reply, 400, 'VALIDATION_ERROR', 'askIds[] required');
    const fleetId = await fleetEntityDb.getMapFleetId(req.params.id);
    const cleared = fleetId ? await asksDb.clearWorkerPending(fleetId, req.params.id, ids) : 0;
    if (cleared > 0) broadcast(req.params.id, { type: 'asks:updated', kind: 'worker-ack', cleared });
    return reply.send({ cleared });
  });

  // ── Fleet routes (#479) ─────────────────────────────────────────

  app.put<{ Params: { id: string } }>('/api/fleets/:id/asks', { bodyLimit: PUSH_BODY_LIMIT }, async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    // The orchestrator writes every project's inbox: owner, or edit on all of them.
    const denied = await authorizeTickPush(req.userId, req.params.id);
    if (denied) return fail(reply, denied.status, denied.code, denied.message);
    const doc = parseAskDocument(req.body);
    if (!doc) {
      return fail(reply, 400, 'VALIDATION_ERROR', 'Body must be a leidang-asks-collect document: { meta, items[] } with id + question per item (map_id per item, none for a fleet-level ask)');
    }
    const connected = new Set((await fleetEntityDb.listFleetMaps(req.params.id)).map((m) => m.id));
    const stray = [...new Set(doc.items.map((a) => a.map_id).filter((m): m is string => !!m && !connected.has(m)))];
    if (stray.length > 0) return fail(reply, 400, 'VALIDATION_ERROR', `Items name maps not connected to this fleet: ${stray.join(', ')}`);
    const { opened, replaced, ...result } = await asksDb.replaceAsks(req.params.id, null, doc.items.map((ask) => ({ ask, mapId: ask.map_id ?? null })), doc.meta);
    void emitOpenedAsks(opened);
    await routeAskedPeople(opened);
    void announceReplaced(req.params.id, replaced);
    await broadcastFleetMaps(req.params.id, { type: 'asks:updated', kind: 'push', pushedAt: result.pushedAt });
    return reply.send({ ...result, replaced: replaced.map((r) => r.askId), fleetId: req.params.id });
  });

  app.get<{ Params: { id: string }; Querystring: ListQuery }>('/api/fleets/:id/asks', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const filters = parseList(req.query, reply);
    if (!filters) return;
    // ?productId= (Products 3/7): only the product's maps of the fleet.
    const productId = typeof req.query.productId === 'string' && req.query.productId.trim() ? req.query.productId.trim() : undefined;
    const out = productId ? await fleetInbox(req.userId, req.params.id, filters, productId) : await fleetInbox(req.userId, req.params.id, filters);
    return 'status' in out ? fail(reply, out.status, out.code, out.message) : reply.send(out);
  });

  app.post<{ Params: { id: string; askId: string }; Querystring: { mapId?: string }; Body: AskAnswerInput }>(
    '/api/fleets/:id/asks/:askId/answer',
    async (req, reply) => {
      if (!req.userId) return unauthorized(reply);
      const key = await resolveFleetAnswer(req.userId, req.params.id, req.params.askId, req.query.mapId);
      if ('status' in key) return fail(reply, key.status, key.code, key.message);
      const body = (req.body ?? {}) as AskAnswerInput;
      if (!key.mapId) return sendAnswer(reply, key, body, req.userId);
      const access = await answerAccess(req.userId, key.mapId, key.askId, body.action);
      if ('status' in access) return fail(reply, access.status, access.code, access.message);
      return sendAnswer(reply, key, { ...body, by: await answerName(req.userId, access.owner, body.by) }, req.userId);
    },
  );

  // "Let the fleet check all blockers": every blocker row → Fleet can fix it.
  app.post<{ Params: { id: string }; Body: { by?: unknown } }>('/api/fleets/:id/asks/fleet-check', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const by = typeof req.body?.by === 'string' && req.body.by.trim() ? req.body.by.trim().slice(0, 100) : 'Dan';
    const out = await fleetCheckBlockers(req.userId, req.params.id, by);
    if ('status' in out) return fail(reply, out.status, out.code, out.message);
    await broadcastFleetMaps(req.params.id, { type: 'asks:updated', kind: 'answer', askId: 'fleet-check', status: 'answered' });
    return reply.send(out);
  });

  app.post<{ Params: { id: string }; Body: { askIds?: unknown } }>('/api/fleets/:id/asks/worker-ack', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const denied = await authorizeTickPush(req.userId, req.params.id);
    if (denied) return fail(reply, denied.status, denied.code, denied.message);
    const ids = askIdsOf(req.body);
    if (ids.length === 0) return fail(reply, 400, 'VALIDATION_ERROR', 'askIds[] required');
    const cleared = await asksDb.clearWorkerPending(req.params.id, null, ids);
    if (cleared > 0) await broadcastFleetMaps(req.params.id, { type: 'asks:updated', kind: 'worker-ack', cleared });
    return reply.send({ cleared });
  });
}
