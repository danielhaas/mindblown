/**
 * Open questions on wiki pages, put to the person who knows. Rules for what
 * counts as a question are in core wikiQuestions.ts.
 *
 *   collect — soon after the default branch moved (services/wikiTopicQueue)
 *             and once a day (index.ts): every page is read, a question that
 *             was there before is recognised, one that is gone is closed.
 *             No AI.
 *   who     — suggested like the person for an ask (core suggestAnswerers):
 *             the People entries, and who proposed or commented on the page.
 *             No clear best = anyone who can edit the map.
 *   send    — the first collection of a map waits for an admin's click;
 *             after that new questions go out by themselves.
 *   ask     — "Can you help?" in the wiki and the person's digest
 *             (services/digestMail), WIKI_QUESTIONS_PER_PERSON at a time.
 *   answer  — kept with name and time. "I don't know" and "ask somebody
 *             else" hand the question back to the editors; that person is
 *             not asked again.
 *
 * Questions for people: they live apart from the asks inbox, so they block
 * no ticket and the fleet neither sees nor answers them.
 *
 * Who can't open a page never gets its questions. That is asked again on
 * every read, not only when the person is chosen.
 */
import {
  buildWiki,
  isWikiPagePath,
  knowsAboutSignals,
  matchMember,
  matchWikiQuestions,
  parseWikiQuestions,
  suggestAnswerers,
  wikiTitle,
  WIKI_ANSWER_MAX,
  WIKI_QUESTIONS_PER_PERSON,
  type AttributionSignal,
  type PersonProfile,
  type RoutingMember,
  type WikiQuestion,
  type WikiQuestionAnswerInput,
  type WikiQuestionForMe,
  type WikiQuestionList,
} from '@mindblown/core';
import * as routesDb from '../db/askRoutes.js';
import { isFleetUser } from '../db/fleets.js';
import * as peopleDb from '../db/people.js';
import * as permDb from '../db/permissions.js';
import * as questionsDb from '../db/wikiQuestions.js';
import { broadcast } from '../ws.js';
import { forgetRepoTree, gateFor, hiddenReasons, listRepoDocs, readListedDocTexts, snapshot } from './repoDocs.js';

export class WikiQuestionError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, readonly code: 'VALIDATION_ERROR' | 'FORBIDDEN' | 'NOT_FOUND' | 'CONFLICT', message: string) {
    super(message);
  }
}

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function changed(mapIds: Iterable<string>): void {
  for (const id of new Set(mapIds)) broadcast(id, { type: 'wiki-questions:updated' });
}

/** Of these pages, the ones view-only people can't open. A page that can't be checked now counts as one. */
async function hiddenFromReaders(mapId: string, paths: Iterable<string>): Promise<Set<string>> {
  const list = [...new Set(paths)];
  if (list.length === 0) return new Set();
  try {
    const snap = await snapshot(mapId);
    const reasons = await hiddenReasons((await gateFor(mapId, null, snap))!, list);
    return new Set(list.filter((path, i) => reasons[i] !== null || !snap.files.has(path)));
  } catch {
    return new Set(list);
  }
}

const canOpen = (permission: RoutingMember['permission'], hidden: boolean) => permission !== 'view' || !hidden;

// ── Collect ──────────────────────────────────────────────────────

/** Suggests a person for a question on one of `paths`; everything it needs is read here, before the lock. */
async function suggester(mapId: string, paths: Iterable<string>) {
  const [members, profiles] = await Promise.all([routesDb.listMapMembers(mapId), peopleDb.listProfiles(mapId)]);
  const traces = new Map<string, AttributionSignal[]>();
  for (const path of new Set(paths)) traces.set(path, await routesDb.attributionSignals(await routesDb.proposalNodesOnDoc(mapId, path)));
  return {
    members,
    suggest(q: { docPath: string; question: string }, hidden: boolean, not: readonly string[] = []): { userId: string; why: string } | null {
      const signals = [...(traces.get(q.docPath) ?? []), ...knowsAboutSignals(`${wikiTitle(q.docPath, null)} ${q.question}`, profiles as PersonProfile[])];
      const [best, next] = suggestAnswerers(signals, members.filter((m) => canOpen(m.permission, hidden)), { exclude: [...not], limit: 2 });
      return best && best.score > (next?.score ?? 0) ? { userId: best.userId, why: best.why } : null;
    },
  };
}

async function collectNow(mapId: string): Promise<number | null> {
  if (!(await questionsDb.questionMap(mapId))?.on) return null;
  forgetRepoTree(mapId);
  const { docs, truncated } = await listRepoDocs(mapId);
  const { overview } = buildWiki(docs.map((d) => ({ path: d.path, text: null })));
  const pages = docs.filter((d) => isWikiPagePath(d.path) || d.path === overview);
  const texts = await readListedDocTexts(mapId, pages);
  const found = pages.flatMap((d) => parseWikiQuestions(texts.get(d.path) ?? '').map((q, position) => ({ ...q, docPath: d.path, position })));
  const listed = new Set(pages.map((d) => d.path));
  /** Its page was read, or is gone: a question not found there is gone too. */
  const settled = (path: string) => (listed.has(path) ? typeof texts.get(path) === 'string' : !truncated);
  const asking = found.map((q) => q.docPath);
  const [{ members, suggest }, hidden] = await Promise.all([suggester(mapId, asking), hiddenFromReaders(mapId, asking)]);
  const permission = new Map(members.map((m) => [m.userId, m.permission]));

  const maps = await questionsDb.locked(async (tx) => {
    // Switched off while the pages were read: nothing is kept.
    if (!(await questionsDb.questionMap(mapId, tx))?.on) return null;
    const rows = (await questionsDb.allQuestions(mapId, tx)).filter((r) => settled(r.docPath)).map((r) => ({ ...r, closed: r.closedAt !== null }));
    const matches = matchWikiQuestions(rows, found);
    let touched = false;
    const fresh: Parameters<typeof questionsDb.insertQuestions>[1] = [];
    for (const [i, q] of found.entries()) {
      const row = matches[i];
      const noReaders = hidden.has(q.docPath);
      if (!row) {
        const person = suggest(q, noReaders);
        fresh.push({ mapId, docPath: q.docPath, section: q.section, question: q.question, position: q.position, userId: person?.userId ?? null, why: person?.why ?? null });
        continue;
      }
      const set: Parameters<typeof questionsDb.updateQuestion>[2] = {};
      if (row.docPath !== q.docPath) set.docPath = q.docPath;
      if (row.section !== q.section) set.section = q.section;
      if (row.question !== q.question) set.question = q.question;
      if (row.position !== q.position) set.position = q.position;
      if (row.closed) Object.assign(set, { closedAt: null, ...(row.answeredAt ? {} : { askedAt: null }) });
      // Left the map, or can't open the page any more: somebody else is asked.
      const may = row.userId ? permission.get(row.userId) : undefined;
      if (row.userId && !row.answeredAt && !(may && canOpen(may, noReaders))) {
        const person = suggest(q, noReaders, row.declines.map((d) => d.userId));
        Object.assign(set, { userId: person?.userId ?? null, why: person?.why ?? null, askedAt: null, notifiedAt: null });
      }
      if (Object.keys(set).length === 0) continue;
      await questionsDb.updateQuestion(tx, row.id, set);
      touched = true;
    }
    await questionsDb.insertQuestions(tx, fresh);
    const kept = new Set(matches.map((m) => m?.id));
    for (const row of rows) {
      if (row.closed || kept.has(row.id)) continue;
      await questionsDb.updateQuestion(tx, row.id, { closedAt: new Date() });
      touched = true;
    }
    const filled = await questionsDb.fillPlaces(tx);
    return touched || fresh.length > 0 ? [mapId, ...filled] : filled;
  });
  if (maps === null) return null;
  changed(maps);
  return found.length;
}

/** The last run per map; a second one starts after it. */
const runs = new Map<string, Promise<unknown>>();

/** Read the map's pages for questions. How many there are; null = the map does not ask. Throws when the repo can't be read. */
export function collectWikiQuestions(mapId: string): Promise<number | null> {
  const next = () => collectNow(mapId);
  const mine = (runs.get(mapId) ?? Promise.resolve()).then(next, next);
  runs.set(mapId, mine);
  const done = () => {
    if (runs.get(mapId) === mine) runs.delete(mapId);
  };
  mine.then(done, done);
  return mine;
}

/** The daily run: every map that asks, one after the other. */
export async function runWikiQuestions(): Promise<{ maps: number; errors: string[] }> {
  const result = { maps: 0, errors: [] as string[] };
  for (const id of await questionsDb.mapsToCollect()) {
    try {
      if ((await collectWikiQuestions(id)) !== null) result.maps++;
    } catch (err) {
      result.errors.push(`map ${id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return result;
}

// ── Read ─────────────────────────────────────────────────────────

function toView(r: questionsDb.NamedRow, sent: boolean, editor: boolean, hidden: boolean): WikiQuestion {
  const state = r.answeredAt ? 'answered' : !sent ? 'held' : r.askedAt ? 'asked' : 'waiting';
  return {
    id: r.id,
    mapId: r.mapId,
    docPath: r.docPath,
    section: r.section,
    question: r.question,
    state,
    person: r.userId ? { userId: r.userId, name: r.userName ?? '' } : null,
    askedAt: state === 'asked' ? r.askedAt!.toISOString() : null,
    answeredAt: r.answeredAt?.toISOString() ?? null,
    ...(editor
      ? {
          why: r.why,
          declines: r.declines,
          needsPerson: !r.answeredAt && !r.userId && r.returnedAt !== null,
          hiddenFromReaders: hidden,
          answer: r.answeredAt ? { text: r.answer ?? '', by: r.answeredByName } : null,
        }
      : {}),
  };
}

/**
 * The map's questions for this person (the caller checked view): an editor
 * gets all with their answers; others the asked ones on pages they can open,
 * without the answers. Not sent off yet: map admins only.
 */
export async function listWikiQuestions(mapId: string, userId: string): Promise<WikiQuestionList> {
  const map = await questionsDb.questionMap(mapId);
  if (!map?.on) return { on: false, sentAt: null, items: [], people: [] };
  const perm = await permDb.getPermission(mapId, userId);
  const editor = permDb.hasPermission(perm, 'edit');
  const sentAt = map.sentAt?.toISOString() ?? null;
  if (!map.sentAt && !permDb.hasPermission(perm, 'admin')) return { on: true, sentAt, items: [], people: [] };
  const rows = await questionsDb.currentQuestions(mapId);
  const hidden = await hiddenFromReaders(mapId, rows.map((r) => r.docPath));
  const items = rows.map((r) => toView(r, map.sentAt !== null, editor, hidden.has(r.docPath)));
  return {
    on: true,
    sentAt,
    items: editor ? items : items.filter((q) => !hidden.has(q.docPath) && q.state !== 'waiting'),
    people: editor ? (await routesDb.listMapMembers(mapId)).map(({ userId: id, name, permission }) => ({ userId: id, name, permission })) : [],
  };
}

/** Of a person's questions, those on maps and pages they can open. */
async function openable<T extends { mapId: string; docPath: string }>(userId: string, rows: T[]): Promise<T[]> {
  const out: T[] = [];
  for (const mapId of new Set(rows.map((r) => r.mapId))) {
    const mine = rows.filter((r) => r.mapId === mapId);
    const perm = await permDb.getPermission(mapId, userId);
    if (!perm) continue;
    const hidden = perm === 'view' ? await hiddenFromReaders(mapId, mine.map((r) => r.docPath)) : new Set<string>();
    out.push(...mine.filter((r) => !hidden.has(r.docPath)));
  }
  return out;
}

/** "Can you help?" (the caller checked view): what is asked of this person on the map; for an editor, then what is open to anyone, while there is room. */
export async function wikiQuestionsForMe(mapId: string, userId: string): Promise<WikiQuestionForMe[]> {
  const map = await questionsDb.questionMap(mapId);
  if (!map?.on || !map.sentAt || (await isFleetUser(userId))) return [];
  const asked = await questionsDb.askedOf(userId);
  const mine = await openable(userId, asked.filter((q) => q.mapId === mapId));
  const room = WIKI_QUESTIONS_PER_PERSON - asked.length;
  const others =
    room > 0 && permDb.hasPermission(await permDb.getPermission(mapId, userId), 'edit')
      ? (await questionsDb.openToAnyone(mapId)).filter((q) => !q.declines.some((d) => d.userId === userId)).slice(0, room)
      : [];
  return [...mine, ...others].map((q) => ({
    id: q.id,
    mapId,
    docPath: q.docPath,
    section: q.section,
    question: q.question,
    forMe: q.userId === userId,
    since: q.askedAt!.toISOString(),
  }));
}

/** For the person's next digest: what is asked of them and they have not heard about. */
export async function wikiQuestionsForDigest(userId: string): Promise<Array<{ id: string; mapId: string; docPath: string; section: string; question: string; since: string }>> {
  const rows = (await questionsDb.askedOf(userId)).filter((q) => !q.notifiedAt);
  return (await openable(userId, rows)).map((q) => ({ id: q.id, mapId: q.mapId, docPath: q.docPath, section: q.section, question: q.question, since: q.askedAt!.toISOString() }));
}

export const markWikiQuestionNotified = questionsDb.markNotified;

/** For an editor's digest: how many questions came back since `since`, by map. Their own "I don't know" is no news to them. */
export async function wikiQuestionsReturned(userId: string, mapIds: string[], since: Date): Promise<Array<{ mapId: string; count: number }>> {
  const out: Array<{ mapId: string; count: number }> = [];
  for (const mapId of mapIds) {
    const back = (await questionsDb.returnedSince(mapId, since)).filter((q) => q.declines.at(-1)?.userId !== userId);
    if (back.length > 0 && permDb.hasPermission(await permDb.getPermission(mapId, userId), 'edit')) out.push({ mapId, count: back.length });
  }
  return out;
}

// ── Act ──────────────────────────────────────────────────────────

async function requirePerson(userId: string): Promise<void> {
  if (await isFleetUser(userId)) throw new WikiQuestionError(403, 'FORBIDDEN', 'Questions on wiki pages are for people, not for a fleet');
}

const notFound = () => new WikiQuestionError(404, 'NOT_FOUND', 'No such open question on this map');

/** The question, when the map asks. */
async function questionOf(mapId: string, id: string, tx?: questionsDb.Tx): Promise<{ row: questionsDb.NamedRow; sent: boolean }> {
  const map = await questionsDb.questionMap(mapId, tx);
  const row = map?.on && UUID.test(id) ? await questionsDb.getQuestion(mapId, id, tx) : null;
  if (!row) throw notFound();
  return { row, sent: map!.sentAt !== null };
}

/** An admin sends the first collection off. Answers how many questions; 0 when it was sent before. */
export async function sendWikiQuestions(mapId: string, userId: string): Promise<{ sent: number }> {
  await requirePerson(userId);
  if (!(await questionsDb.questionMap(mapId))?.on) throw new WikiQuestionError(409, 'CONFLICT', 'This map does not ask the open questions on its wiki pages (switch it on first)');
  const waiting = (await questionsDb.currentQuestions(mapId)).filter((q) => !q.answeredAt).length;
  if (waiting === 0) throw new WikiQuestionError(409, 'CONFLICT', 'There is no question to send');
  const maps = await questionsDb.locked(async (tx) => ((await questionsDb.markSent(tx, mapId)) ? questionsDb.fillPlaces(tx) : null));
  if (!maps) return { sent: 0 };
  changed([mapId, ...maps]);
  return { sent: waiting };
}

export interface WikiQuestionPersonInput {
  /** A map member: user id, email or name. */
  to?: unknown;
  /** Anyone who can edit the map. */
  anyone?: unknown;
}

/** An editor chooses who is asked (the caller checked edit). */
export async function setWikiQuestionPerson(mapId: string, id: string, userId: string, input: WikiQuestionPersonInput): Promise<WikiQuestion> {
  const to = typeof input.to === 'string' ? input.to.trim() : '';
  if ((input.anyone === true) === (to !== '')) throw new WikiQuestionError(400, 'VALIDATION_ERROR', 'Pass exactly one of `to` (a member of the map) or `anyone: true`');
  await requirePerson(userId);
  const members = await routesDb.listMapMembers(mapId);
  const member = to ? matchMember(to, members) : null;
  if (to && !member) throw new WikiQuestionError(400, 'VALIDATION_ERROR', `No single member of this map matches "${to}"`);
  const admin = permDb.hasPermission(await permDb.getPermission(mapId, userId), 'admin');
  // Read before the lock: the forge may be asked.
  const { docPath } = (await questionOf(mapId, id)).row;
  const hidden = (await hiddenFromReaders(mapId, [docPath])).has(docPath);

  const result = await questionsDb.locked(async (tx) => {
    const { row, sent } = await questionOf(mapId, id, tx);
    // On another page since: what readers may see there was not asked.
    if ((!sent && !admin) || row.docPath !== docPath) throw notFound();
    if (row.answeredAt) throw new WikiQuestionError(409, 'CONFLICT', 'This question is answered already');
    if (member) {
      if (!canOpen(member.permission, hidden)) throw new WikiQuestionError(400, 'VALIDATION_ERROR', `${member.name} can't open this page: it is hidden from people who can only view the map`);
      if (row.declines.some((d) => d.userId === member.userId)) throw new WikiQuestionError(400, 'VALIDATION_ERROR', `${member.name} was asked already and could not answer`);
    }
    const next = member?.userId ?? null;
    await questionsDb.updateQuestion(tx, id, next === row.userId ? { why: null, returnedAt: null } : { userId: next, why: null, returnedAt: null, askedAt: null, notifiedAt: null });
    const maps = await questionsDb.fillPlaces(tx);
    return { maps, view: toView((await questionsDb.getQuestion(mapId, id, tx))!, sent, true, hidden) };
  });
  changed([mapId, ...result.maps]);
  return result.view;
}

/**
 * Answer, or say you can't (the caller checked view). An editor may answer
 * any question; others only one asked of them, on a page they can open.
 */
export async function answerWikiQuestion(mapId: string, id: string, userId: string, input: Partial<WikiQuestionAnswerInput>): Promise<{ state: 'answered' | 'returned' }> {
  const { action } = input;
  if (action !== 'answered' && action !== 'dont_know' && action !== 'ask_else') throw new WikiQuestionError(400, 'VALIDATION_ERROR', 'action must be answered, dont_know or ask_else');
  if (input.text !== undefined && typeof input.text !== 'string') throw new WikiQuestionError(400, 'VALIDATION_ERROR', 'text must be a string');
  const text = input.text?.trim() ?? '';
  if (action === 'answered' && !text) throw new WikiQuestionError(400, 'VALIDATION_ERROR', 'The answer has no text');
  if (text.length > WIKI_ANSWER_MAX) throw new WikiQuestionError(400, 'VALIDATION_ERROR', `At most ${WIKI_ANSWER_MAX} characters`);
  await requirePerson(userId);
  const editor = permDb.hasPermission(await permDb.getPermission(mapId, userId), 'edit');
  const before = (await questionOf(mapId, id)).row;
  const opens = (await openable(userId, [before])).length > 0;
  const me = { userId, name: (await routesDb.getUserBrief(userId))?.name.trim() ?? '' };

  const maps = await questionsDb.locked(async (tx) => {
    const { row, sent } = await questionOf(mapId, id, tx);
    const mine = row.userId === userId && row.askedAt !== null;
    if (!sent || (!editor && !(mine && opens && row.docPath === before.docPath))) throw notFound();
    if (row.answeredAt) throw new WikiQuestionError(409, 'CONFLICT', `${row.answeredByName ?? 'Somebody'} answered this question already`);
    if (action === 'answered') await questionsDb.saveAnswer(tx, id, me, text);
    else {
      if (!mine && row.userId !== null) throw new WikiQuestionError(400, 'VALIDATION_ERROR', `This question is asked of ${row.userName}, not of you`);
      await questionsDb.saveDecline(tx, row, { ...me, kind: action, note: text || null, at: new Date().toISOString() });
    }
    return questionsDb.fillPlaces(tx);
  });
  changed([mapId, ...maps]);
  return { state: action === 'answered' ? 'answered' : 'returned' };
}
