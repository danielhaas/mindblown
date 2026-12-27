/**
 * "Where we need you" (Onboarding 3/6): asks routed to the team member who
 * knows, shown in the wiki as "Can you help?", answered there.
 *
 *   route    — an editor of the map (the asker, or the owner confirming a
 *              suggestion) routes an open ask to one member — view access
 *              included — or opens it to anyone on the map. The collector's
 *              item can name the person itself (`ask_to`) or give a "who
 *              knows" hint (`who_knows`); the push routes it then, once.
 *              A person's step (`step-<node>`) routed to a member is a hand-off
 *              (Delegate 1/3): they are assigned the ticket too, and the ledger
 *              says `delegate` → their name. The step stays open for them
 *              (derivedAsks openDerivedAsks); taking the route back undoes both.
 *   suggest  — when nobody is named: members who reported the related
 *              nodes, proposed or commented there, or whose "knows about"
 *              on the People page matches the ask (core suggestAnswerers).
 *              Never applied on its own.
 *   for me   — the open asks of a map routed to this user or open to anyone.
 *   answer   — answerAsk as ever (services/asks.ts: «Decision (name, date)»
 *              on the ticket and node, the worker flag); a reader may answer
 *              only asks routed to them or open to anyone; a non-owner's
 *              answer carries their own name.
 *   notify   — the routed person hears once per ask: an urgent ask (P0/P1,
 *              or routed as urgent) by mail right away, any other in their
 *              next digest (services/digestMail.ts).
 */
import { isNotYetAsk, isUrgentAsk, knowsAboutSignals, matchMember, mayAnswerRouted, stepAskNodeId, suggestAnswerers, type Ask, type AskHelpItem, type AskRow, type AskSuggestResult, type RoutingMember } from '@mindblown/core';
import { userAnswerer } from '../db/answerer.js';
import * as routesDb from '../db/askRoutes.js';
import { clearDeferral } from '../db/asks.js';
import { recordFieldChanges } from '../db/events.js';
import * as fleetEntityDb from '../db/fleets.js';
import * as permDb from '../db/permissions.js';
import * as peopleDb from '../db/people.js';
import * as nodeDb from '../db/nodes.js';
import { emailConfigured, escapeHtml, sendEmail } from '../lib/email.js';
import { syncNodeToGitHub } from '../routes/nodes.js';
import { broadcast } from '../ws.js';
import { answerAsk } from './asks.js';
import { inbox } from './asksInbox.js';

const FRONTEND_URL = process.env.FRONTEND_URL ?? 'http://localhost:5180';

export interface RoutingError {
  status: number;
  code: string;
  message: string;
}

const err = (status: number, code: string, message: string): RoutingError => ({ status, code, message });

export const WHO_KNOWS_MAX = 300;

/** The wiki of a map — where "Can you help?" lives. */
export const wikiUrl = (mapId: string) => `${FRONTEND_URL}/?map=${mapId}&view=wiki`;

/** The open ask on this map with this id (stored or derived, a step not due yet included), with its fleet. */
export async function openAskOnMap(mapId: string, askId: string): Promise<{ fleetId: string; row: AskRow } | null> {
  const fleetId = await fleetEntityDb.getMapFleetId(mapId);
  if (!fleetId) return null;
  const { items } = await inbox({ fleetId, mapId }, { status: 'open', notYet: true }, false);
  const row = items.find((r) => r.ask.id === askId);
  return row ? { fleetId, row } : null;
}

export interface RouteInput {
  /** A map member's user id; omit with `anyone`. */
  userId?: string | null;
  /** A member by user id, email or name (core matchMember) — instead of userId. */
  to?: string | null;
  /** Open to anyone on the map. */
  anyone?: boolean;
  whoKnows?: string | null;
  /** Tell them now instead of in their next digest. Default: the ask's priority is P0/P1. */
  urgent?: boolean;
}

/**
 * Route an open ask (the caller checked edit on the map). Returns the
 * route, or why not.
 */
export async function routeAsk(actorId: string, mapId: string, askId: string, input: RouteInput): Promise<routesDb.StoredRoute | RoutingError> {
  const anyone = input.anyone === true;
  const named = typeof input.userId === 'string' && input.userId ? input.userId : typeof input.to === 'string' && input.to.trim() ? input.to.trim() : null;
  if (anyone === !!named || (input.userId && input.to)) return err(400, 'VALIDATION_ERROR', 'Pass exactly one of userId / to (a member of the map) or anyone: true');
  const whoKnows = typeof input.whoKnows === 'string' && input.whoKnows.trim() ? input.whoKnows.trim().slice(0, WHO_KNOWS_MAX) : null;
  const found = await openAskOnMap(mapId, askId);
  if (!found) return err(404, 'ASK_NOT_FOUND', `No open ask ${askId} on this map`);
  let userId: string | null = null;
  let name = '';
  if (named) {
    const members = await routesDb.listMapMembers(mapId);
    const m = input.userId ? members.find((x) => x.userId === input.userId) : matchMember(named, members);
    if (!m) {
      return err(400, 'NOT_A_MEMBER', `No single member of this map matches "${named}" — share the map with them first. Members: ${members.map((x) => x.name).join(', ')}`);
    }
    userId = m.userId;
    name = m.name.trim() || m.email;
  }
  const before = await routesDb.getRoute(mapId, askId);
  const route = await routesDb.setRoute({
    mapId,
    askId,
    userId,
    whoKnows,
    urgent: input.urgent ?? isUrgentAsk(found.row.ask),
    source: 'member',
    routedBy: actorId,
  });
  const nodeId = stepAskNodeId(askId);
  if (nodeId) {
    const key = { fleetId: found.fleetId, mapId, askId };
    await reassign(actorId, mapId, nodeId, before?.userId ?? null, userId);
    if (userId) await answerAsk(key, { action: 'delegate', by: await userAnswerer(actorId), delegateTo: name }, actorId);
    // Open to anyone: nobody has it, so the ledger must not say someone does.
    else await clearDeferral(key);
  }
  // A step not due yet (Delegate 2/3) can be handed already; its person hears of it once it is due — their digest (pendingRoutedAsks).
  if (route.userId && route.urgent && !route.notifiedAt && !isNotYetAsk(found.row.ask)) await notifyNow(route, found.row.ask);
  return (await routesDb.getRoute(mapId, askId)) ?? route;
}

export async function unrouteAsk(actorId: string, mapId: string, askId: string): Promise<boolean> {
  const before = await routesDb.getRoute(mapId, askId);
  const removed = await routesDb.clearRoute(mapId, askId);
  const nodeId = stepAskNodeId(askId);
  if (removed && nodeId) {
    // A `delegate` left in the ledger would hide the step from everyone, the owner included.
    const fleetId = await fleetEntityDb.getMapFleetId(mapId);
    if (fleetId) await clearDeferral({ fleetId, mapId, askId });
    await reassign(actorId, mapId, nodeId, before?.userId ?? null, null);
  }
  return removed;
}

/** A handed step's ticket goes from one person to the other: first in the list (Workload and the schedule read that one), the rest stay. */
async function reassign(actorId: string, mapId: string, nodeId: string, from: string | null, to: string | null): Promise<void> {
  const before = await nodeDb.getNode(nodeId);
  if (!before || before.mapId !== mapId) return;
  const had = before.assigneeIds ?? [];
  const assigneeIds = [...(to ? [to] : []), ...had.filter((id) => id !== from && id !== to)];
  if (assigneeIds.join() === had.join()) return;
  const updated = await nodeDb.updateNode(nodeId, { assigneeIds });
  if (!updated) return;
  await recordFieldChanges(mapId, nodeId, actorId, before, updated).catch(() => {});
  broadcast(mapId, { type: 'node:updated', nodeId, fields: ['assigneeIds'], node: updated });
  syncNodeToGitHub(updated, ['assigneeIds']).catch(() => {});
}

/** The nodes an ask is about: its node's area, its proposal, the proposals on its wiki page. */
async function relatedNodeIds(mapId: string, ask: Ask): Promise<string[]> {
  const ids = new Set<string>();
  if (ask.unblocks.node_id) for (const id of await routesDb.areaNodeIds(mapId, ask.unblocks.node_id)) ids.add(id);
  if (ask.proposal_id) for (const id of await routesDb.areaNodeIds(mapId, ask.proposal_id)) ids.add(id);
  if (ask.doc_path) for (const id of await routesDb.proposalNodesOnDoc(mapId, ask.doc_path)) ids.add(id);
  return [...ids];
}

/** Who might know (the caller checked edit). `askerId` is left out of the suggestions. */
export async function suggestForAsk(mapId: string, askId: string, askerId: string | null): Promise<AskSuggestResult | RoutingError> {
  const found = await openAskOnMap(mapId, askId);
  if (!found) return err(404, 'ASK_NOT_FOUND', `No open ask ${askId} on this map`);
  const members = await routesDb.listMapMembers(mapId);
  const a = found.row.ask;
  const knows = knowsAboutSignals(
    [a.question, a.title, a.unblocks.node_title, a.doc_path, a.who_knows].filter(Boolean).join(' '),
    await peopleDb.listProfiles(mapId),
  );
  const signals = [...(await routesDb.attributionSignals(await relatedNodeIds(mapId, a))), ...knows];
  const suggestions = suggestAnswerers(signals, members, { exclude: askerId ? [askerId] : [] });
  return { suggestions, members: members.map((m) => ({ userId: m.userId, name: m.name, permission: m.permission })) };
}

/** The open asks of a map this user is asked to help with (the caller checked view). */
export async function asksForMe(userId: string, mapId: string): Promise<AskHelpItem[]> {
  const fleetId = await fleetEntityDb.getMapFleetId(mapId);
  if (!fleetId) return [];
  const routes = (await routesDb.listRoutes([mapId])).filter((r) => mayAnswerRouted(r, userId));
  if (routes.length === 0) return [];
  const { items } = await inbox({ fleetId, mapId }, { status: 'open' }, false);
  const open = new Map(items.map((r) => [r.ask.id, r]));
  const out: AskHelpItem[] = [];
  for (const route of routes) {
    const row = open.get(route.askId);
    if (!row) continue;
    const a = row.ask;
    const proposal = a.proposal_id ? await nodeDb.getNode(a.proposal_id) : null;
    out.push({
      askId: a.id,
      mapId,
      question: a.question,
      title: a.title ?? a.unblocks.node_title,
      options: a.options,
      askedBy: a.question_author,
      forMe: route.userId === userId,
      whoKnows: route.whoKnows,
      urgent: route.urgent,
      since: row.firstSeenAt,
      check: row.check ?? null,
      ...(a.review ? { review: a.review } : {}),
      ...(a.step ? { step: a.step } : {}),
      context: {
        ticketUrl: a.url,
        ticketLabel: a.ticket != null ? `#${a.ticket}` : a.requirement,
        nodeId: a.unblocks.node_id,
        nodeTitle: a.unblocks.node_title,
        docPath: a.doc_path ?? null,
        proposalId: proposal && proposal.mapId === mapId ? proposal.id : null,
        proposalTitle: proposal && proposal.mapId === mapId ? proposal.text : null,
      },
    });
  }
  // Mine first, then urgent, then oldest.
  return out.sort((x, y) => Number(y.forMe) - Number(x.forMe) || Number(y.urgent) - Number(x.urgent) || x.since.localeCompare(y.since));
}

/**
 * May this user answer this ask on the map? Editors may answer any; a
 * reader only one routed to them or open to anyone (and only `answered` —
 * later / delegate is the decider's triage).
 */
export async function answerAccess(userId: string, mapId: string, askId: string, action: string | undefined): Promise<{ ok: true; owner: boolean } | RoutingError> {
  const perm = await permDb.getPermission(mapId, userId);
  if (!perm) return err(403, 'FORBIDDEN', 'View access required');
  const owner = await isMapOwner(mapId, userId);
  if (permDb.hasPermission(perm, 'edit')) return { ok: true, owner };
  const route = await routesDb.getRoute(mapId, askId);
  if (!mayAnswerRouted(route, userId)) return err(403, 'FORBIDDEN', 'This ask is not routed to you — edit access required to answer it');
  // Obsolete is an answer too: the person asked may say the question no longer applies.
  if (action !== 'answered' && action !== 'obsolete') return err(403, 'FORBIDDEN', 'You can answer this ask (or mark it obsolete); later and delegate are for the map\'s editors');
  return { ok: true, owner: false };
}

async function isMapOwner(mapId: string, userId: string): Promise<boolean> {
  return (await routesDb.getMapOwner(mapId))?.ownerId === userId;
}

/** The name an answer carries: a non-owner person's own name, whatever `by` says; the owner's (and a fleet's) `by` as given. */
export async function answerName(userId: string, owner: boolean, by: string | undefined): Promise<string | undefined> {
  if (owner) return by;
  const u = await routesDb.getUserBrief(userId);
  // A fleet's service identity relays someone else's answer: its `by` stands.
  if (!u || u.kind === 'fleet') return by;
  return u.name.trim() || by;
}

/**
 * The asker named someone (`ask_to`) or gave a "who knows" hint: route the
 * newly opened asks of a push — only where no route exists yet, so a
 * member's routing is never undone by the next push. A name that matches
 * no member (or several) routes nothing; the owner picks from suggestions.
 */
export async function routeAskedPeople(opened: Array<{ mapId: string | null; ask: Ask }>): Promise<number> {
  let routed = 0;
  const members = new Map<string, RoutingMember[]>();
  for (const { mapId, ask } of opened) {
    if (!mapId || (!ask.ask_to && !ask.who_knows)) continue;
    try {
      if (!members.has(mapId)) members.set(mapId, await routesDb.listMapMembers(mapId));
      const person = ask.ask_to ? matchMember(ask.ask_to, members.get(mapId)!) : null;
      if (ask.ask_to && !person && !ask.who_knows) continue;
      const route = await routesDb.setRouteIfAbsent({
        mapId,
        askId: ask.id,
        userId: person?.userId ?? null,
        whoKnows: ask.who_knows ?? null,
        urgent: isUrgentAsk(ask),
        source: 'asker',
        routedBy: null,
      });
      if (!route) continue;
      routed++;
      if (route.userId && route.urgent) await notifyNow(route, ask);
    } catch (e) {
      console.error('[asks] routing an asked person failed', e);
    }
  }
  return routed;
}

/** An urgent routed ask: one mail to the person, now. A failed send gives the claim back (their digest carries it). */
async function notifyNow(route: routesDb.StoredRoute, ask: Ask): Promise<void> {
  if (!route.userId || !emailConfigured()) return;
  const u = await routesDb.getUserBrief(route.userId);
  const m = await routesDb.getMapOwner(route.mapId);
  if (!u || !m) return;
  if (!(await routesDb.markNotified(route.mapId, route.askId))) return;
  const mail = routedAskMail({ mapName: m.name, mapId: route.mapId, question: ask.question, title: ask.title, askedBy: ask.question_author });
  const res = await sendEmail({ to: u.email, ...mail }).catch((e) => ({ ok: false, error: String(e) }));
  if (!res.ok) await routesDb.unmarkNotified(route.mapId, route.askId);
}

export function routedAskMail(x: { mapName: string; mapId: string; question: string; title: string | null; askedBy: string | null }): {
  subject: string;
  html: string;
  text: string;
} {
  const who = x.askedBy ?? 'The team';
  const url = wikiUrl(x.mapId);
  const subject = `${x.mapName}: can you help? ${x.title ? `— ${x.title}` : ''}`.trim().slice(0, 200);
  const text = [`${who} asks you on ${x.mapName}:`, '', x.question, '', `Answer in the wiki under "Can you help?": ${url}`].join('\n');
  const html = `<p>${escapeHtml(who)} asks you on <b>${escapeHtml(x.mapName)}</b>:</p><blockquote>${escapeHtml(x.question).replace(/\n/g, '<br>')}</blockquote><p><a href="${escapeHtml(url)}">Answer in the wiki under "Can you help?"</a></p>`;
  return { subject, html, text };
}

/** The asks routed to this person they have not heard about yet — for their next digest. */
export async function pendingRoutedAsks(userId: string): Promise<Array<{ route: routesDb.StoredRoute; row: AskRow; mapName: string }>> {
  const routes = await routesDb.listUnnotified(userId);
  const out: Array<{ route: routesDb.StoredRoute; row: AskRow; mapName: string }> = [];
  for (const mapId of new Set(routes.map((r) => r.mapId))) {
    if (!(await permDb.getPermission(mapId, userId))) continue;
    const fleetId = await fleetEntityDb.getMapFleetId(mapId);
    if (!fleetId) continue;
    const m = await routesDb.getMapOwner(mapId);
    const { items } = await inbox({ fleetId, mapId }, { status: 'open' }, false);
    const open = new Map(items.map((r) => [r.ask.id, r]));
    for (const route of routes.filter((r) => r.mapId === mapId)) {
      const row = open.get(route.askId);
      if (row) out.push({ route, row, mapName: m?.name ?? mapId });
    }
  }
  return out;
}

export const markRoutedNotified = (mapId: string, askId: string) => routesDb.markNotified(mapId, askId);
