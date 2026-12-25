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
 *   answer  — kept with name, time and the wording it was given to. When
 *             the question reads differently later, it is asked again. "I don't
 *             know" and "ask somebody else" hand the question back to the
 *             editors; that person is not asked again.
 *   change  — the AI drafts what the answer changes on the page
 *             (services/wikiAnswers); an editor approves, edits or drops
 *             it. Approving saves the page as its own save does.
 *
 * Questions for people: they live apart from the asks inbox, so they block
 * no ticket and the fleet neither sees nor answers them.
 *
 * Who can't open a page never gets its questions. That is asked again on
 * every read, not only when the person is chosen.
 */
import { randomUUID } from 'node:crypto';
import {
  knowsAboutSignals,
  matchMember,
  matchWikiQuestions,
  parseWikiQuestions,
  sameWikiQuestion,
  suggestAnswerers,
  wikiAnswerDescription,
  wikiTitle,
  WIKI_ANSWER_MAX,
  WIKI_QUESTIONS_PER_PERSON,
  type AttributionSignal,
  type PersonProfile,
  type RoutingMember,
  type WikiAnswerDecision,
  type WikiAnswerDecisionInput,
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
import type { StoredAnswerChange } from '../db/schema.js';
import { broadcast } from '../ws.js';
import { forgetRepoTree, gateFor, hiddenReasons, readRepoDoc, RepoDocsError, snapshot } from './repoDocs.js';
import { changeView, currentChange, draftWikiAnswer, newAnswerChange, readWikiPages, wasCutOff } from './wikiAnswers.js';
import { saveWikiEdit } from './wikiEdits.js';

export class WikiQuestionError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | RepoDocsError['status'], readonly code: 'VALIDATION_ERROR' | 'FORBIDDEN' | 'NOT_FOUND' | 'CONFLICT' | RepoDocsError['code'], message: string) {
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
  const { pages, texts, truncated } = await readWikiPages(mapId);
  const found = pages.flatMap((d) => parseWikiQuestions(texts.get(d.path) ?? '').map((q, position) => ({ ...q, docPath: d.path, position })));
  const listed = new Set(pages.map((d) => d.path));
  const shas = new Map(pages.map((d) => [d.path, d.sha]));
  /** Its page was read, or is gone: a question not found there is gone too. */
  const settled = (path: string) => (listed.has(path) ? typeof texts.get(path) === 'string' : !truncated);
  const asking = found.map((q) => q.docPath);
  const [{ members, suggest }, hidden] = await Promise.all([suggester(mapId, asking), hiddenFromReaders(mapId, asking)]);
  const permission = new Map(members.map((m) => [m.userId, m.permission]));
  const redraft = await newAnswerChange(mapId);
  const toDraft: Array<{ id: string; changeId: string }> = [];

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
      // It reads differently now: the answer was given to another question.
      const again = row.answeredAt !== null && !sameWikiQuestion(row.answeredQuestion ?? row.question, q.question);
      if (again) Object.assign(set, questionsDb.askAgain(row));
      else if (row.answeredAt && row.answerChange) {
        const c = row.answerChange;
        // Its answer was written into the page once; put back, an editor looks.
        if (row.closed && c.state === 'saved') set.answerChange = null;
        // The page is another one than the draft was made from.
        else if (wasCutOff(c) ? c.state === 'drafting' : c.state === 'ready' && (c.base?.path !== q.docPath || c.base.sha !== shas.get(q.docPath))) {
          const next = { ...redraft, id: randomUUID() };
          set.answerChange = next;
          if (next.state === 'drafting') toDraft.push({ id: row.id, changeId: next.id });
        }
      }
      // Left the map, or can't open the page any more: somebody else is asked.
      const may = row.userId ? permission.get(row.userId) : undefined;
      if (row.userId && (!row.answeredAt || again) && !(may && canOpen(may, noReaders))) {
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
  for (const d of toDraft) draftWikiAnswer(mapId, d.id, d.changeId);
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

function toView(r: questionsDb.NamedRow, sent: boolean, editor: boolean, hidden: boolean, change: StoredAnswerChange | null = null, mine = false): WikiQuestion {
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
          earlier: r.earlierAnswers,
        }
      : {}),
    ...(r.answeredAt && (editor || (mine && change)) ? { change: change && changeView(change, editor) } : {}),
  };
}

/**
 * The map's questions for this person (the caller checked view): an editor
 * gets all with their answers; others the asked ones on pages they can open,
 * without the answers (of their own, what it changes on the page). Not sent off yet: map admins only.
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
  const items = await Promise.all(rows.map(async (r) => toView(r, map.sentAt !== null, editor, hidden.has(r.docPath), await currentChange(mapId, r.answerChange), r.answeredBy === userId)));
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

/** For an editor's digest: answers of others since `since` whose change to the page waits for an editor, by map. */
export async function wikiAnswersToSettle(userId: string, mapIds: string[], since: Date): Promise<Array<{ mapId: string; count: number }>> {
  const out: Array<{ mapId: string; count: number }> = [];
  for (const mapId of mapIds) {
    const count = (await questionsDb.answersToSettle(mapId, since)).filter((q) => q.answeredBy !== userId).length;
    if (count > 0 && permDb.hasPermission(await permDb.getPermission(mapId, userId), 'edit')) out.push({ mapId, count });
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
    if (row.answeredAt && !row.answerChange?.unclear) throw new WikiQuestionError(409, 'CONFLICT', 'This question is answered already');
    if (member) {
      if (!canOpen(member.permission, hidden)) throw new WikiQuestionError(400, 'VALIDATION_ERROR', `${member.name} can't open this page: it is hidden from people who can only view the map`);
      if (row.declines.some((d) => d.userId === member.userId)) throw new WikiQuestionError(400, 'VALIDATION_ERROR', `${member.name} was asked already and could not answer`);
    }
    const next = member?.userId ?? null;
    // The answer did not settle it: it stays beside the question, which is asked again.
    if (row.answeredAt) await questionsDb.updateQuestion(tx, id, { ...questionsDb.askAgain(row), userId: next, why: null, returnedAt: null });
    else await questionsDb.updateQuestion(tx, id, next === row.userId ? { why: null, returnedAt: null } : { userId: next, why: null, returnedAt: null, askedAt: null, notifiedAt: null });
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
  if (input.question !== undefined && typeof input.question !== 'string') throw new WikiQuestionError(400, 'VALIDATION_ERROR', 'question must be a string');
  if (action === 'answered' && !text) throw new WikiQuestionError(400, 'VALIDATION_ERROR', 'The answer has no text');
  if (text.length > WIKI_ANSWER_MAX) throw new WikiQuestionError(400, 'VALIDATION_ERROR', `At most ${WIKI_ANSWER_MAX} characters`);
  await requirePerson(userId);
  const editor = permDb.hasPermission(await permDb.getPermission(mapId, userId), 'edit');
  const before = (await questionOf(mapId, id)).row;
  const opens = (await openable(userId, [before])).length > 0;
  const me = { userId, name: (await routesDb.getUserBrief(userId))?.name.trim() ?? '' };
  const change = await newAnswerChange(mapId);

  const maps = await questionsDb.locked(async (tx) => {
    const { row, sent } = await questionOf(mapId, id, tx);
    const mine = row.userId === userId && row.askedAt !== null;
    if (!sent || (!editor && !(mine && opens && row.docPath === before.docPath))) throw notFound();
    if (row.answeredAt) throw new WikiQuestionError(409, 'CONFLICT', `${row.answeredByName ?? 'Somebody'} answered this question already`);
    if (input.question !== undefined && !sameWikiQuestion(input.question, row.question)) throw new WikiQuestionError(409, 'CONFLICT', `The question changed. It reads now: ${row.question}`);
    if (action === 'answered') await questionsDb.saveAnswer(tx, id, me, text, change);
    else {
      if (!mine && row.userId !== null) throw new WikiQuestionError(400, 'VALIDATION_ERROR', `This question is asked of ${row.userName}, not of you`);
      await questionsDb.saveDecline(tx, row, { ...me, kind: action, note: text || null, at: new Date().toISOString() });
    }
    return questionsDb.fillPlaces(tx);
  });
  changed([mapId, ...maps]);
  if (action === 'answered' && change.state === 'drafting') draftWikiAnswer(mapId, id, change.id);
  return { state: action === 'answered' ? 'answered' : 'returned' };
}

/**
 * An editor decides what an answer changes on its page (the caller checked
 * edit). `webSession` as for saveWikiEdit: without one, an approved change
 * waits for a person like every edit of an agent.
 */
export async function decideWikiAnswer(mapId: string, id: string, by: { userId: string; webSession: boolean }, input: Partial<WikiAnswerDecisionInput>): Promise<WikiAnswerDecision> {
  const { action, changeId, text } = input;
  if (action !== 'approve' && action !== 'drop' && action !== 'redraft') throw new WikiQuestionError(400, 'VALIDATION_ERROR', 'action must be approve, drop or redraft');
  if (action !== 'redraft' && (typeof changeId !== 'string' || !changeId)) throw new WikiQuestionError(400, 'VALIDATION_ERROR', 'changeId is required: the draft you read');
  if (text !== undefined && (action !== 'approve' || typeof text !== 'string' || !text.trim())) throw new WikiQuestionError(400, 'VALIDATION_ERROR', 'text is the whole new page, for approve only');
  await requirePerson(by.userId);
  const { row } = await questionOf(mapId, id);
  const stored = row.answerChange;
  if (!row.answeredAt) throw new WikiQuestionError(409, 'CONFLICT', 'This question is not answered');
  const now = await currentChange(mapId, stored);

  /** Makes the draft from the page as it is now. */
  const draftAgain = async (): Promise<StoredAnswerChange> => {
    const next = { ...(await newAnswerChange(mapId)), refused: stored?.refused ?? null };
    const taken = stored ? await questionsDb.moveChange(id, stored.id, [stored.state], next) : await questionsDb.firstChange(id, next);
    if (!taken) throw new WikiQuestionError(409, 'CONFLICT', 'Somebody else was faster. Look at the question again.');
    changed([mapId]);
    if (next.state === 'drafting') draftWikiAnswer(mapId, id, next.id);
    return next;
  };
  if (action === 'redraft') {
    if (now && (now.state === 'drafting' || now.state === 'saving' || now.state === 'saved')) throw new WikiQuestionError(409, 'CONFLICT', now.state === 'drafting' ? 'The draft is being made' : 'This change was approved already');
    const next = await draftAgain();
    if (next.state !== 'drafting') throw new WikiQuestionError(409, 'CONFLICT', next.reason ?? 'There is no draft');
    return { state: 'drafting', reason: null, pr: null };
  }

  const stale = () => new WikiQuestionError(409, 'CONFLICT', 'This draft is not the current one any more. Read the change again.');
  if (!stored || !now || now.id !== changeId || (now.state !== 'ready' && !(action === 'drop' && now.state === 'by_hand'))) throw stale();
  const at = new Date().toISOString();
  if (action === 'drop') {
    if (!(await questionsDb.moveChange(id, stored.id, [stored.state], { ...now, state: 'dropped', reason: null, at, text: null }))) throw stale();
    changed([mapId]);
    return { state: 'dropped', reason: null, pr: null };
  }

  const pageChanged = async (): Promise<never> => {
    await draftAgain();
    throw new WikiQuestionError(409, 'CONFLICT', 'The page changed in the meantime. Nothing was saved, and the change is drafted again from the new text.');
  };
  const refused = (err: unknown) => (err instanceof RepoDocsError ? new WikiQuestionError(err.status, err.code, err.message) : err);
  forgetRepoTree(mapId);
  const page = await readRepoDoc(mapId, row.docPath).catch((err) => {
    throw refused(err);
  });
  if (row.docPath !== now.base!.path || page.sha !== now.base!.sha) return pageChanged();
  if (!(await questionsDb.moveChange(id, stored.id, ['ready'], { ...stored, state: 'saving', at }))) throw stale();
  const after = text ?? now.text!;
  const { title, body } = wikiAnswerDescription({ path: page.path, question: row.answeredQuestion ?? row.question, answer: row.answer ?? '', by: row.answeredByName, at: row.answeredAt.toISOString() });
  let saved: Awaited<ReturnType<typeof saveWikiEdit>>;
  try {
    saved = await saveWikiEdit(mapId, { path: page.path, text: after, baseSha: page.sha, message: `${title}\n\n${body}`, note: body }, by);
  } catch (err) {
    await questionsDb.moveChange(id, stored.id, ['saving'], stored);
    if (err instanceof RepoDocsError && err.code === 'CONFLICT') return pageChanged();
    changed([mapId]);
    throw refused(err);
  }
  const reason = saved.live ? null : saved.reason ?? 'it waits for a person';
  // Live, and off the page: the question is closed. The next reading of the pages would find the same.
  const settled = saved.live && !parseWikiQuestions(after).some((q) => sameWikiQuestion(q.question, row.question));
  await questionsDb.moveChange(id, stored.id, ['saving'], { ...stored, state: 'saved', at: new Date().toISOString(), reason, text: null, pr: saved.pullRequest }, settled ? { closedAt: new Date() } : {});
  changed([mapId]);
  return { state: saved.live ? 'live' : 'waiting', reason, pr: saved.pullRequest };
}
