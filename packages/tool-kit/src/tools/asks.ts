/**
 * Asks inbox tools — `/leidang-asks` for agents: list the fleet's open
 * human questions as the collector pushed them, record an answer the way
 * `leidang-asks-apply` writes it, and sum a round up.
 */
import { z } from 'zod';
import { ASK_CHECK_BY_MAX, ASK_CHECK_EVIDENCE_LINE_MAX, ASK_CHECK_EVIDENCE_MAX, ASK_CHECK_REASON_MAX, ASK_CHECK_STALE_HOURS, ASK_CHECK_TEXT_MAX, askCheckLines, askRecheckLine, countAsks, digestAsks, formatAskDigest, isNoQuestion, isNotYetAsk, isReplacedAnswer, isVersionOnly, planAskWrites, REVIEW_SECTIONS, sortAsks, stepAskNodeId, STEP_UNCLEAR, DONE_MEANS_MAX } from '@mindblown/core';
import type { AskHelpItem, AskReview, AskRouteView, AskRow, AskStep, SessionTicket, StepFollowUp, StepWait } from '@mindblown/core';
import { defineTool } from '../spec.js';
import type { AskListOptions, AskListResult, ToolBackend } from '../backend.js';
import { productIdSchema, productMaps } from './productScope.js';

const HINTS = ['decision', 'ops-task', 'waiting-external', 'already-decided', 'parked-plan'] as const;
const STATUSES = ['open', 'answered', 'later', 'delegated', 'all'] as const;

function ref(r: AskRow): string {
  const a = r.ask;
  return a.ticket != null ? `#${a.ticket}` : (a.requirement ?? a.id);
}

/** The ask id, then its ticket/requirement ref when that differs (a step or node ask's ref is its id). */
function ids(r: AskRow): string {
  const x = ref(r);
  return x === r.ask.id ? x : `${r.ask.id} · ${x}`;
}

function title(r: AskRow): string {
  const t = (r.ask.title ?? '').trim();
  const x = ref(r);
  // The ref is printed in front of the title; don't print it twice.
  return t.startsWith(x + ' ') ? t.slice(x.length + 1) : t;
}

/** `[Map] ` in front of a row when the list spans a fleet's maps (#479); fleet-level rows say so. */
function projectOf(r: AskRow, names: Map<string, string> | null): string {
  if (!names) return '';
  if (!r.mapId) return '[fleet] ';
  return `[${names.get(r.mapId) ?? r.mapId.slice(0, 8)}] `;
}

/** "→ Rita Muster" / "→ anyone (who knows: the billing import)" — who an ask is routed to (Onboarding 3/6). */
export function routeLabel(r: Pick<AskRouteView, 'userId' | 'userName' | 'anyone' | 'whoKnows' | 'urgent'>): string {
  const who = r.anyone ? 'anyone on the map' : (r.userName ?? r.userId ?? '?');
  return `→ ${who}${r.whoKnows ? ` (who knows: ${r.whoKnows})` : ''}${r.urgent ? ' · urgent' : ''}`;
}

const NEXT_LABEL: Record<StepFollowUp, string> = { fleet: '', done: ' (→ closes the ticket)', mine: " (→ stays a person's)" };

/** The options on one line, each that does not requeue the ticket saying what it does. */
export function optionsText(options: string[], next?: Record<string, StepFollowUp>): string {
  return options.map((o) => `${o}${NEXT_LABEL[next?.[o] ?? 'fleet'] ?? ''}`).join(' | ');
}

/** A review step's three parts (core review.ts), one line each. */
function reviewLines(review: AskReview | undefined): string[] {
  if (!review) return [];
  const parts = REVIEW_SECTIONS.flatMap((s) => (review[s.key] ? [`  ${s.label}: ${review[s.key]!.replace(/\s+/g, ' ').slice(0, 600)}`] : []));
  return review.source === 'ai' ? ["  (drafted by AI from the description)", ...parts] : parts;
}

/** A person's step (core stepText.ts): its two lines, an AI draft marked. */
function stepLines(step: AskStep | undefined): string[] {
  if (!step) return [];
  const by = (ai: boolean) => (ai ? ' (drafted by AI)' : '');
  return [
    `  Your step${by(step.draft.yourStep)}: ${step.yourStep ?? STEP_UNCLEAR}`,
    `  Done means${by(step.draft.doneMeans)}: ${step.doneMeans ?? 'not written yet'}`,
    ...(step.about ? [`  The ticket says: ${step.about.slice(0, 400)}`] : []),
  ];
}

export function renderAskList(res: AskListResult, scopeLabel: string): string {
  const rows = sortAsks(res.items);
  const lines: string[] = [];
  const names = res.maps ? new Map(res.maps.map((m) => [m.id, m.name])) : null;
  if (!res.pushedAt) {
    lines.push(`No asks pushed yet for ${scopeLabel} — the orchestrator's asks push is not wired, or the fleet is off.`, ...sessionLines(res.sessions, names));
    return lines.join('\n');
  }
  const c = res.counts;
  const byA = Object.entries(c.byAnswerer).sort((x, y) => y[1] - x[1]).map(([k, v]) => `${k} ${v}`).join(', ');
  const byH = Object.entries(c.byHint).sort((x, y) => y[1] - x[1]).map(([k, v]) => `${k} ${v}`).join(', ');
  const notYet = rows.filter((r) => isNotYetAsk(r.ask));
  lines.push(`Asks: ${c.total}${notYet.length > 0 ? ` + ${notYet.length} not yet due` : ''} (pushed ${res.pushedAt}${res.meta?.tick ? `, tick ${res.meta.tick}` : ''})`);
  if (c.total > 0) lines.push(`  by answerer: ${byA}`, `  by hint: ${byH}`);
  const questions = rows.filter((r) => !isNotYetAsk(r.ask) && !isNoQuestion(r.ask) && !isVersionOnly(r.ask));
  const noQuestion = rows.filter((r) => isNoQuestion(r.ask));
  const versionOnly = rows.filter((r) => isVersionOnly(r.ask) && !isNoQuestion(r.ask));
  let who = '';
  for (const r of questions) {
    const a = r.ask;
    if (a.answerer !== who) {
      who = a.answerer;
      lines.push('', `## ${who}`);
    }
    const bits: string[] = [];
    if (a.priority) bits.push(a.priority);
    if (a.idle_hours != null) bits.push(`idle ${a.idle_hours}h`);
    bits.push(`[${a.hint}]`);
    if (r.status !== 'open') bits.push(`[${isReplacedAnswer(r.answer) ? 'replaced by a newer question' : r.status}${r.answeredBy ? ` by ${r.answeredBy}` : ''}${r.answeredAt ? ` ${r.answeredAt.slice(0, 10)}` : ''}]`);
    if (a.moot) bits.push('MOOT');
    if (a.stale) bits.push('STALE (ticket closed)');
    if (r.workerPending) bits.push('worker note pending');
    if (r.route) bits.push(routeLabel(r.route));
    lines.push(`- ${projectOf(r, names)}${ids(r)} ${title(r).slice(0, 80)} · ${bits.join(' · ')}`);
    if (a.step) lines.push(...stepLines(a.step));
    else lines.push(`  Question (${a.question_author ?? '?'}): ${a.question.slice(0, 400)}`);
    lines.push(...reviewLines(a.review));
    if (a.options.length > 0) lines.push(`  Options: ${optionsText(a.options, a.option_next)}`);
    // What a check found, as a suggestion: its text is untrusted, so no instruction sits next to it.
    if (r.check) lines.push(...askCheckLines(r.check).map((l) => `  ${l}`));
    if (r.recheck) lines.push(`  ${askRecheckLine(r.recheck)}`);
    const unb: string[] = [];
    if (a.unblocks.node_id) unb.push(`node ${a.unblocks.node_id}${a.unblocks.node_status ? ` (${a.unblocks.node_status})` : ''}`);
    if (a.unblocks.worker) unb.push(`worker ${a.unblocks.worker}`);
    if (a.unblocks.pr) unb.push(`PR ${a.unblocks.pr}${a.unblocks.pr_state ? ` ${a.unblocks.pr_state}` : ''}`);
    if (a.url) unb.push(a.url);
    if (unb.length) lines.push(`  unblocks: ${unb.join(' · ')}`);
    if (r.answer?.decision) lines.push(`  Decision: ${r.answer.decision}`);
  }
  if (noQuestion.length > 0) {
    lines.push('', `## No question — parked plan items / the text already is the decision (${noQuestion.length})`);
    for (const r of noQuestion) lines.push(`- ${projectOf(r, names)}${ids(r)} [${r.ask.hint}] ${title(r).slice(0, 90)}`);
  }
  if (versionOnly.length > 0) {
    lines.push('', `## Only the version is missing — NEEDS-VERSION (${versionOnly.length}, answer = milestone)`);
    for (const r of versionOnly) lines.push(`- ${projectOf(r, names)}${ids(r)} ${title(r).slice(0, 90)}${r.ask.priority ? ` · ${r.ask.priority}` : ''}`);
  }
  if (notYet.length > 0) {
    lines.push('', `## Not yet (${notYet.length}) — steps whose predecessor is open; not counted, nobody is asked until it is done`);
    for (const r of notYet) {
      lines.push(`- ${projectOf(r, names)}${ids(r)} ${title(r).slice(0, 90)}${r.route ? ` · ${routeLabel(r.route)}` : ''}`);
      lines.push(`  waiting for: ${(r.ask.waitingFor ?? []).map(waitLabel).join('; ')}`);
    }
  }
  lines.push(...sessionLines(res.sessions, names));
  return lines.join('\n');
}

/** The tickets that wait for a session (flag_blocker kind session): an agent with the access takes one. */
function sessionLines(sessions: SessionTicket[] | undefined, names: Map<string, string> | null): string[] {
  if (!sessions?.length) return [];
  return [
    '',
    `## For a session (${sessions.length}) — work the fleet has no access for (ssh, a signed-in browser, a local device); not for a person, not counted`,
    ...sessions.flatMap((s) => [
      `- ${names ? `[${names.get(s.mapId) ?? s.mapId.slice(0, 8)}] ` : ''}${s.title.slice(0, 90)} (node ${s.nodeId})${s.claimedBy ? ` · claimed by ${s.claimedBy}` : ''}`,
      `  Next step: ${s.step.slice(0, 400)}`,
    ]),
  ];
}

/** "Lab check (node …)" — another map's ticket names its map; one the reader cannot view is only "a ticket in another map". */
function waitLabel(w: StepWait): string {
  const name = w.title ?? 'a ticket in another map';
  return `${w.correction ? 'correction in progress: ' : ''}${name} (node ${w.nodeId}${w.mapId ? `, map ${w.mapId}` : ''})`;
}

/**
 * Products 3/7: the asks of a product — one map read per map of the product
 * (they may sit in different fleets), merged; every row names its map.
 */
export async function productAsks(backend: ToolBackend, productId: string, opts: AskListOptions): Promise<AskListResult> {
  const { maps } = await productMaps(backend, productId);
  const { limit, ...perMap } = opts;
  const reads = await Promise.all(maps.map(async (m) => ({ m, res: await backend.listAsks(m.id, perMap) })));
  const sorted = sortAsks(reads.flatMap(({ m, res }) => res.items.map((r) => ({ ...r, mapId: r.mapId ?? m.id }))));
  const items = limit ? sorted.slice(0, limit) : sorted;
  const pushes = reads.map(({ res }) => res.pushedAt).filter((p): p is string => !!p).sort();
  return {
    items,
    counts: countAsks(items),
    pushedAt: pushes.at(-1) ?? null,
    meta: null,
    now: new Date().toISOString(),
    maps,
    sessions: reads.flatMap(({ res }) => res.sessions ?? []),
  };
}

/** One read for list_asks / asks_digest: a map, a fleet (optionally cut to a product), or a product. */
async function readAsks(
  backend: ToolBackend,
  scope: { mapId?: string; fleetId?: string; productId?: string },
  opts: AskListOptions,
): Promise<{ res: AskListResult; label: string }> {
  const { mapId, fleetId, productId } = scope;
  if (mapId ? fleetId || productId : !fleetId && !productId) throw new Error('Pass mapId, or fleetId and/or productId');
  if (fleetId) {
    const res = await backend.listAsksForFleet(fleetId, productId ? { ...opts, productId } : opts);
    return { res, label: `fleet ${fleetId}${productId ? ` (product ${productId})` : ''}` };
  }
  if (productId) return { res: await productAsks(backend, productId, opts), label: `product ${productId}` };
  return { res: await backend.listAsks(mapId!, opts), label: `map ${mapId}` };
}

export const listAsksTool = defineTool({
  name: 'list_asks',
  description: [
    'The fleet\'s open human questions (/leidang-asks), as the orchestrator',
    'pushed them from claude-fleet leidang-asks-collect: one record per ticket,',
    'deduplicated across the tick, the satellite rollups, pending-notes and',
    'the issue tracker; grouped by who has to answer (Dan, Rita, … — a map owner by their answerer_name),',
    'ordered answerer → priority → idle age. `hint` says what kind of thing it',
    'is: decision (someone must choose), ops-task (a session with the right key',
    'can just do it), waiting-external, already-decided / parked-plan (folded',
    'as "no question"). MindBlown never invents an ask — wording, options and',
    'answerer come from the collector. Read-only; answer with answer_ask.',
    'An ask that was checked (recommend_ask) shows the recommendation or',
    '"Probably obsolete", the reason, the evidence and when it was checked;',
    'STALE = the ask changed since, or the check is old. A suggestion for the',
    'human, never their decision. RE-CHECK ASKED = someone discussing the ask',
    'in the app asked the fleet\'s check pass to verify that (host access);',
    'it shows until a newer recommend_ask is written.',
    'Pass `mapId` for one project, or `fleetId` for every project of a fleet',
    '(each row then names its map; [fleet] = a fleet-level ask), or `productId`',
    'for every map of a product you can view, across fleets (with `fleetId`:',
    'that fleet\'s maps of the product; no fleet-level asks).',
    'A person\'s step whose predecessor ticket is not done yet is listed apart',
    'under "Not yet", with a "waiting for:" line naming that ticket — not in the',
    'counts and not to be put to the person until it is due.',
    '"For a session (N)" lists tickets an agent session with the right access (ssh to a',
    'host, a signed-in browser, a local device) can do and the fleet cannot: take one if you have it.',
    'A person\'s step prints "Your step" (the action) and "Done means" (when it is done)',
    'instead of a question; "drafted by AI" = the ticket has no such line, the map\'s AI wrote it.',
    'To write them on the ticket: answer_ask with next mine and doneMeans.',
    'A step tagged review (or parts-plan) is a review: the row carries Your idea /',
    'What we built / How it was tested, for the person to compare. After a',
    'correction it waits under "Not yet" ("correction in progress") and is asked again.',
  ].join('\n'),
  schema: {
    mapId: z.string().optional().describe('The map ID the fleet pulls from — or fleetId / productId'),
    fleetId: z.string().optional().describe('A fleet ID (list_fleets): the asks of all its maps you can view'),
    productId: productIdSchema,
    status: z.enum(STATUSES).optional().describe('Default open. all = including answered/later/delegated rows'),
    hint: z.enum(HINTS).optional().describe('Only one kind of ask'),
    answerer: z.string().min(1).max(100).optional().describe('Only questions whose primary answerer is this person — any answerer name on the card (e.g. "Dan", "Rita"; case-insensitive)'),
    limit: z.number().int().min(1).max(500).optional(),
  },
  handler: async (backend, { mapId, fleetId, productId, status, hint, answerer, limit }) => {
    const { res, label } = await readAsks(backend, { mapId, fleetId, productId }, { status, hint, answerer, limit, notYet: true });
    return renderAskList(res, label);
  },
});

export const answerAskTool = defineTool({
  name: 'answer_ask',
  description: [
    'Record a human\'s answer to one ask and write it where the fleet picks it',
    'up — exactly what claude-fleet leidang-asks-apply does: issue comment',
    '«Decision (by, date): …» on the ticket (+ milestone and NEEDS-VERSION off',
    'when that was the question and a milestone is given); decision at the top',
    'of the node description, blockedReason cleared, `blocked` tag removed,',
    'status → todo unless the node is done, claimed, or noRequeue — or the',
    'chosen option ends the fleet\'s part (list_asks marks it "→ closes the',
    'ticket" / "→ stays a person\'s"): then done, or needs-human, never todo.',
    'When the human\'s answer means "close it" or "I do it myself" and the',
    'option carries no such mark, pass `next`: done or mine; a',
    'PROMPT-BLOCKED worker\'s note is flagged for the next orchestrator tick.',
    '`later` and `delegate` only record. `obsolete`: the question no longer',
    'applies (the fleet found the answer, the plan changed, a newer question',
    'replaced it) — «Obsolete — by, date» on the ticket and atop the node,',
    'blockedReason and `blocked` tag off, status NEVER changed (no requeue,',
    'a claim stays), a waiting worker is told to carry on without an answer;',
    'a derived row (stalled, step, lint, brief, gate) stays closed until its',
    'state changes. A moot ask (PR behind the dialog merged/closed) writes',
    'nothing (obsolete there = the dismiss). An ask of MindBlown\'s own (blocker-,',
    'step-, stalled- …) whose cause is settled meanwhile (its PR closed, the',
    'ticket done) replies "already resolved: <why>" and writes nothing. NEVER call this without an explicit',
    'decision from the human — the tool records decisions, it does not make them.',
    'Pass `mapId`, or `fleetId` for an ask from a fleet-wide list_asks (add',
    '`askMapId` when two maps share the ask id; "" for a fleet-level ask).',
    'A step row (id "step-<nodeId>", Your steps): "Done" / "Fleet can do it",',
    'or free text = a decision — «Decision (by, date): …» in place of the next',
    'step and as a comment on the linked issue, then `next`: fleet (default —',
    'skip tags and blocked off, labels too, status todo), done, or mine (the',
    'step stays a person\'s, the text its new next step; add `doneMeans`).',
    'A review step (list_asks shows Your idea / What we built / How it was',
    'tested) takes "Confirm" — done, «Confirmed (by, date)» on the node — or',
    '"Correction: <what is wrong>" — a ticket under the step, tagged correction,',
    'credited to the person the API key belongs to; the step stays open, waits for that ticket, then',
    'asks again. Other text is refused there unless `next` is set.',
    'An answer that starts with one of the ask\'s options (case-insensitive,',
    'followed by the end, " — ", " - ", ":", "," or ".") IS that option; the',
    'rest is its note — "Fleet can fix it — rebase on main" on a blocker runs',
    'Fleet can fix it with "rebase on main" as the decision (issue comment,',
    'description). Only text that starts with no option is free text.',
    'A map member with view access may answer (action answered or obsolete) an ask routed',
    'to them or open to anyone (list_my_asks); an answer from anyone but the',
    'map owner is recorded with their own name, whatever `by` says.',
  ].join('\n'),
  schema: {
    mapId: z.string().optional().describe('The ask\'s map — one of mapId / fleetId'),
    fleetId: z.string().optional().describe('The fleet the ask belongs to (list_asks fleetId=)'),
    askMapId: z.string().optional().describe('With fleetId: which map\'s ask, when the id is not unique in the fleet ("" = fleet-level)'),
    askId: z.string().describe('The ask id from list_asks (e.g. "#6823", "REQ-12", a node id)'),
    action: z.enum(['answered', 'later', 'delegate', 'obsolete']).describe('obsolete = the question no longer applies: cleared, the ticket is not requeued'),
    decision: z.string().optional().describe('The decision text (required for answered). Options from the ask, or free text'),
    by: z.string().optional().describe('Who decided — default Dan'),
    milestone: z.string().optional().describe('Milestone title to set on the ticket when it carried NEEDS-VERSION'),
    noRequeue: z.boolean().optional().describe('Record the answer but keep the node status — a human step still precedes the fleet'),
    delegateTo: z.string().trim().min(1).max(100).optional().describe('For delegate: who takes it — a person on the map (name) or any name'),
    next: z.enum(['fleet', 'done', 'mine']).optional().describe('What happens to the ticket: fleet = back to the queue, done = close it, mine = it stays a person\'s. Collector asks and blocker questions: overrides the option\'s own mark (default: that mark, else fleet). Step rows: for a free-text decision (default fleet)'),
    doneMeans: z.string().max(DONE_MEANS_MAX).optional().describe('Step rows with next mine and free text: when the new step is done, one short line ("Done means" on the to-do)'),
  },
  handler: async (backend, { mapId, fleetId, askMapId, askId, action, decision, by, milestone, noRequeue, delegateTo, next, doneMeans }) => {
    if (!mapId === !fleetId) throw new Error('Pass exactly one of mapId or fleetId');
    const input = { action, decision, by, milestone, noRequeue, delegateTo, ...(next ? { next } : {}), ...(doneMeans ? { doneMeans } : {}) };
    const r = fleetId ? await backend.answerAskForFleet(fleetId, askId, input, askMapId) : await backend.answerAsk(mapId!, askId, input);
    if (r.alreadyResolved !== undefined) return `${askId}: already resolved: ${r.alreadyResolved}. Nothing was written.`;
    const lines: string[] = [];
    lines.push(`${askId}: ${r.ask.status}${r.ask.answeredBy ? ` by ${r.ask.answeredBy}` : ''}${r.ok ? '' : ' — SOME WRITES FAILED'}`);
    for (const w of r.ask.writes) {
      lines.push(`  ${w.done ? 'wrote' : w.error ? 'FAILED' : 'pending'}: ${w.kind} ${w.target} — ${w.detail}${w.error ? ` (${w.error})` : ''}`);
    }
    if (r.node) lines.push(`  node ${r.node.id.slice(0, 8)} status now ${r.node.status ?? 'null'}`);
    return lines.join('\n');
  },
});

export const fleetCheckBlockersTool = defineTool({
  name: 'fleet_check_blockers',
  description: [
    'Hand every blocked ticket on the fleet\'s maps back to the fleet ("Fleet',
    'can fix it" on each blocker row on the Questions card). A worker\'s own PR with red',
    'CI or a merge conflict: the worker reworks the branch (fleet-fix). Any',
    'other blocker: the queue hands the ticket out first, the blocker in the',
    'brief — the agent gets past it or writes down what a person must do',
    '(fleet-check). Rows a question to a person already covers, and',
    'needs-human steps, are left alone. Only on maps you may edit. Only on a',
    'human\'s request — it starts agent runs.',
  ].join('\n'),
  schema: {
    fleetId: z.string().describe('The fleet (list_fleets)'),
    by: z.string().optional().describe('Who asked — default Dan'),
  },
  handler: async (backend, { fleetId, by }) => {
    const r = await backend.fleetCheckBlockers(fleetId, by);
    const lines = [`${r.sent.length} blocker(s) handed to the fleet${r.failed.length ? `, ${r.failed.length} failed` : ''}`];
    for (const s of r.sent) lines.push(`  ${s.action === 'fleet-fix' ? 'fix its PR' : 'check run'}: ${s.askId}`);
    for (const f of r.failed) lines.push(`  FAILED ${f.askId}: ${f.error}`);
    return lines.join('\n');
  },
});

export const asksDigestTool = defineTool({
  name: 'asks_digest',
  description: [
    'Sum up a /leidang-asks round: how many answered / deferred / delegated',
    'since a timestamp, which tickets got a decision, which nodes are pullable',
    'again, which worker notes still wait for the next tick. Read-only.',
    'Scope: `mapId`, `fleetId`, or `productId` (every map of a product you can view).',
  ].join('\n'),
  schema: {
    mapId: z.string().optional().describe('One project — or fleetId / productId'),
    fleetId: z.string().optional().describe('Every project of the fleet you can view'),
    productId: productIdSchema,
    since: z.string().optional().describe('ISO 8601 — default: today 00:00 UTC'),
  },
  handler: async (backend, { mapId, fleetId, productId, since }) => {
    const from = since ?? `${new Date().toISOString().slice(0, 10)}T00:00:00Z`;
    const { res } = await readAsks(backend, { mapId, fleetId, productId }, { status: 'all', since: from });
    const d = digestAsks(res.items, from);
    return formatAskDigest(d, from.slice(0, 10));
  },
});

export const routeAskTool = defineTool({
  name: 'route_ask',
  description: [
    'Route an open ask on a map to the team member who knows (Onboarding 3/6):',
    '`to` = one member of the map — view access included — by user id, email or',
    'name; or `anyone: true` to open it to everyone on the map, with `whoKnows`',
    'as the hint ("someone who ran the billing import"). The person sees it in',
    'the wiki under "Can you help?" and answers there (answer_ask semantics,',
    'recorded with their name); they hear about it once — urgent (P0/P1 or',
    '`urgent`) by mail now, otherwise in their next digest.',
    'Without `to` / `anyone` nothing is routed: the tool lists who might know',
    '(who reported the related tickets, proposed or commented there) and every',
    'member — suggestions are never applied on their own; route only who the',
    'asker or the owner confirmed. `clear: true` takes the route back.',
    'A person\'s step (id "step-<nodeId>") with `to` is handed over: the member',
    'is also assigned the ticket and the ledger records delegate → their name.',
    'It stays open on their to-do list and My page until they answer it;',
    '`clear` removes the assignment too.',
    'Needs edit on the map.',
  ].join('\n'),
  schema: {
    mapId: z.string().describe('The ask\'s map'),
    askId: z.string().describe('The ask id from list_asks'),
    to: z.string().trim().min(1).max(320).optional().describe('The member: user id, email or name'),
    anyone: z.boolean().optional().describe('Open to anyone on the map instead of one person'),
    whoKnows: z.string().trim().min(1).max(300).optional().describe('"Who knows" hint shown with the ask'),
    urgent: z.boolean().optional().describe('Tell the person now by mail (default: the ask is P0/P1)'),
    clear: z.boolean().optional().describe('Take the route back — the ask is the owner\'s again'),
  },
  handler: async (backend, { mapId, askId, to, anyone, whoKnows, urgent, clear }) => {
    if (clear) {
      const r = await backend.unrouteAsk(mapId, askId);
      return r.removed ? `${askId}: route taken back — the owner's again` : `${askId} had no route`;
    }
    if (to && anyone) throw new Error('Pass either `to` or `anyone`, not both');
    if (!to && !anyone) {
      const s = await backend.suggestAskAnswerers(mapId, askId);
      const lines = [`${askId}: not routed. Confirm one and call route_ask again with \`to\` (or \`anyone: true\`).`];
      if (s.suggestions.length === 0) lines.push('No suggestion — nobody on the map reported, proposed or commented in its area.');
      else {
        lines.push('Who might know:');
        for (const g of s.suggestions) lines.push(`  - ${g.name} (${g.permission}, ${g.userId}): ${g.why}`);
      }
      lines.push(`Members: ${s.members.map((m) => `${m.name} (${m.permission})`).join(', ')}`);
      return lines.join('\n');
    }
    const r = await backend.routeAsk(mapId, askId, { ...(to ? { to } : { anyone: true }), whoKnows: whoKnows ?? null, ...(urgent !== undefined ? { urgent } : {}) });
    return `${askId}: routed ${routeLabel(r)}${r.notifiedAt ? ' — told by mail' : r.userId ? ' — they hear in their next digest' : ''}${r.userId && stepAskNodeId(askId) ? '; the ticket is assigned to them' : ''}`;
  },
});

export const recommendAskTool = defineTool({
  name: 'recommend_ask',
  description: [
    'Record what a check of an open ask found, so the human can decide fast:',
    'a `recommendation` — one of the ask\'s options, or free text — or',
    '`moot: true` when the ask no longer applies (shown as "Probably',
    'obsolete"). Always with the `reason` (1–3 sentences in plain words; for',
    'moot: why) and the `evidence`: what was checked and what it showed, one',
    'line each ("support1: ZENDESK_CLIENT_ID set, health lokeApi live"). Never',
    'put a secret\'s value in it. Check first, then write: only what you looked',
    'at yourself. It never answers, closes or requeues anything; a new check',
    'replaces the one before, and answers an open RE-CHECK ASKED request.',
    'list_asks and list_my_asks show it — as STALE',
    `once the question or its ticket changes, or after ${ASK_CHECK_STALE_HOURS} h.`,
    '`clear: true` takes it back. Pass `mapId`, or `fleetId` for an ask from a',
    'fleet-wide list_asks (add `askMapId` when two maps share the ask id; ""',
    'for a fleet-level ask). Needs edit on the ask\'s map.',
  ].join('\n'),
  schema: {
    mapId: z.string().optional().describe('The ask\'s map — one of mapId / fleetId'),
    fleetId: z.string().optional().describe('The fleet the ask belongs to (list_asks fleetId=)'),
    askMapId: z.string().optional().describe('With fleetId: which map\'s ask, when the id is not unique in the fleet ("" = fleet-level)'),
    askId: z.string().describe('The ask id from list_asks'),
    recommendation: z.string().trim().min(1).max(ASK_CHECK_TEXT_MAX).optional().describe('An option of the ask, or free text. Not with moot'),
    moot: z.boolean().optional().describe('The ask no longer applies; `reason` says why'),
    reason: z.string().trim().min(1).max(ASK_CHECK_REASON_MAX).optional().describe('1–3 sentences in plain words. Required unless clear'),
    evidence: z.array(z.string().trim().min(1).max(ASK_CHECK_EVIDENCE_LINE_MAX)).max(ASK_CHECK_EVIDENCE_MAX).optional().describe('What was checked and what it showed, one line each'),
    checkedAt: z.string().optional().describe('ISO 8601 — when you looked at the evidence; default now'),
    checkedBy: z.string().trim().min(1).max(ASK_CHECK_BY_MAX).optional().describe('Who checked, e.g. "fleet check pass"; default the key\'s user. A person who does not own the map is recorded with their own name'),
    clear: z.boolean().optional().describe('Take the check back'),
  },
  handler: async (backend, { mapId, fleetId, askMapId, askId, recommendation, moot, reason, evidence, checkedAt, checkedBy, clear }) => {
    if (!mapId === !fleetId) throw new Error('Pass exactly one of mapId or fleetId');
    if (clear) {
      const r = fleetId ? await backend.clearAskCheckForFleet(fleetId, askId, askMapId) : await backend.clearAskCheck(mapId!, askId);
      return r.removed ? `${askId}: check taken back` : `${askId} had no check`;
    }
    if (!recommendation === !moot) throw new Error('Pass either `recommendation` or `moot: true`');
    if (!reason) throw new Error('`reason` is required');
    const input = {
      ...(moot ? { moot } : { recommendation }),
      reason,
      ...(evidence ? { evidence } : {}),
      ...(checkedAt ? { checkedAt } : {}),
      ...(checkedBy ? { checkedBy } : {}),
    };
    const check = fleetId ? await backend.recommendAskForFleet(fleetId, askId, input, askMapId) : await backend.recommendAsk(mapId!, askId, input);
    return [`${askId}: check recorded. The ask shows:`, ...askCheckLines(check).map((l) => `  ${l}`)].join('\n');
  },
});

export function renderHelpItems(items: AskHelpItem[]): string {
  if (items.length === 0) return 'Nothing routed to you on this map — no open ask needs your help.';
  const lines = [`Can you help? ${items.length} open ask(s):`];
  for (const i of items) {
    const bits = [i.forMe ? 'asked of you' : `open to anyone${i.whoKnows ? ` — who knows: ${i.whoKnows}` : ''}`];
    if (i.urgent) bits.push('urgent');
    lines.push('', `- ${i.askId} ${i.title ?? ''} · ${bits.join(' · ')}`.replace(/\s+·/, ' ·'));
    if (i.step) lines.push(...stepLines(i.step));
    else lines.push(`  Question (${i.askedBy ?? 'the team'}): ${i.question.slice(0, 400)}`);
    lines.push(...reviewLines(i.review));
    if (i.options.length > 0) lines.push(`  Options: ${i.options.join(' | ')}`);
    if (i.check) lines.push(...askCheckLines(i.check).map((l) => `  ${l}`));
    const ctx: string[] = [];
    if (i.context.ticketUrl) ctx.push(`ticket ${i.context.ticketLabel ?? ''} ${i.context.ticketUrl}`.replace('  ', ' '));
    if (i.context.nodeId) ctx.push(`node ${i.context.nodeId}`);
    if (i.context.docPath) ctx.push(`wiki ${i.context.docPath}`);
    if (i.context.proposalId) ctx.push(`proposal ${i.context.proposalTitle ?? i.context.proposalId}`);
    if (ctx.length) lines.push(`  Context: ${ctx.join(' · ')}`);
  }
  lines.push('', 'Answer with answer_ask (mapId, askId, action "answered", decision).');
  return lines.join('\n');
}

export const listMyAsksTool = defineTool({
  name: 'list_my_asks',
  description: [
    '"Can you help?" (Onboarding 3/6): the open asks on a map routed to you, plus',
    'the ones open to anyone on the map — question, options, who asked, and the',
    'context (ticket, wiki page, proposal), and what a check of it recommends. View access is enough; answer one',
    'with answer_ask (action "answered") — it is recorded with your name and',
    'written where the fleet picks it up. Read-only.',
    'With `productId` instead of `mapId`: every map of the product you can view, one section per map.',
  ].join('\n'),
  schema: {
    mapId: z.string().optional().describe('The map — or productId'),
    productId: productIdSchema,
  },
  handler: async (backend, { mapId, productId }) => {
    if (!mapId === !productId) throw new Error('Pass exactly one of mapId or productId');
    if (mapId) return renderHelpItems((await backend.listAsksForMe(mapId)).items);
    const product = await productMaps(backend, productId!);
    const reads = await Promise.all(product.maps.map(async (m) => ({ m, items: (await backend.listAsksForMe(m.id)).items })));
    const withItems = reads.filter((r) => r.items.length > 0);
    if (withItems.length === 0) return `Nothing routed to you on the maps of ${product.name} — no open ask needs your help.`;
    return withItems.map(({ m, items }) => `## ${m.name} (mapId: ${m.id})\n${renderHelpItems(items)}`).join('\n\n');
  },
});

/** Exposed so a caller can preview what an answer would write without writing. */
export { planAskWrites };

export const asksTools = [listAsksTool, answerAskTool, asksDigestTool, fleetCheckBlockersTool, routeAskTool, recommendAskTool, listMyAsksTool];
