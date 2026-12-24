/**
 * An answer to a question on a wiki page, drafted as a change to that page.
 * The rules for what a draft may touch are core wikiAnswers.ts; approving
 * and dropping one is services/wikiQuestions (decideWikiAnswer).
 *
 * Drafting runs after the answer is stored and nobody waits for it. It only
 * ever writes to the question's own row: the page changes when a person
 * approves. Whatever stands in the way of a draft (no AI on this map, an
 * unclear answer, a draft that touches something else) leaves the question
 * with its answer to an editor, with the reason.
 */
import { randomUUID } from 'node:crypto';
import {
  applyWikiAnswer,
  buildWiki,
  isWikiPagePath,
  parseWikiAnswerReply,
  parseWikiQuestions,
  sameWikiQuestion,
  statesValue,
  wikiAnswerMessage,
  WIKI_ANSWER_PAGE_MAX,
  WIKI_ANSWER_PROMPT,
  type WikiAnswerChange,
  type WikiAnswerDraft,
} from '@mindblown/core';
import { getMapAiPolicy, resolveProviderForMap } from '../ai/policy.js';
import * as docChangesDb from '../db/docChanges.js';
import type { StoredAnswerChange } from '../db/schema.js';
import * as questionsDb from '../db/wikiQuestions.js';
import { broadcast } from '../ws.js';
import { forgetRepoTree, listRepoDocs, readListedDocTexts, readRepoDoc } from './repoDocs.js';
import { askWikiAi } from './wikiTopics.js';
import { readWikiSoon } from './wikiTopicQueue.js';

/** Longer than a draft or a save takes: one that is older was cut off by a restart. */
const CUT_OFF_MS = 5 * 60_000;
const ELSEWHERE_MAX = 10;
/** A refused draft is asked for once more, with the reason. */
const TRIES = 2;

const NO_AI = 'This map uses no AI, so an editor puts the answer in.';

/** A change that starts now. */
function change(over: Partial<StoredAnswerChange> = {}): StoredAnswerChange {
  return { id: randomUUID(), state: 'drafting', at: new Date().toISOString(), lines: [], reason: null, unclear: false, base: null, text: null, already: null, elsewhere: [], pr: null, ...over };
}

export async function newAnswerChange(mapId: string): Promise<StoredAnswerChange> {
  return (await getMapAiPolicy(mapId)) === 'none' ? change({ state: 'by_hand', reason: NO_AI }) : change();
}

/** A draft or a save that will not end any more. */
export function wasCutOff(c: StoredAnswerChange): boolean {
  return (c.state === 'drafting' || c.state === 'saving') && Date.now() - Date.parse(c.at) > CUT_OFF_MS;
}

/** The change as it stands now, whatever became of its pull request. */
export async function currentChange(mapId: string, c: StoredAnswerChange | null): Promise<StoredAnswerChange | null> {
  if (!c) return null;
  if (wasCutOff(c)) return { ...c, state: 'by_hand', reason: c.state === 'saving' ? 'Saving it did not finish. Look at the page first.' : 'The draft did not finish.' };
  if (c.state === 'saved' && c.reason !== null && c.pr) {
    const status = (await docChangesDb.listForPr(mapId, c.pr.number))[0]?.status;
    if (status === 'closed') return { ...c, state: 'dropped', reason: 'The change was closed without going live.' };
    if (status === 'merged') return { ...c, reason: null };
  }
  return c;
}

export function changeView(c: StoredAnswerChange, editor: boolean): WikiAnswerChange {
  const { id, state, lines, reason, unclear } = c;
  return {
    id,
    state,
    lines,
    reason,
    unclear,
    ...(editor ? { ...(state === 'ready' && c.text !== null ? { text: c.text } : {}), already: c.already, elsewhere: c.elsewhere, pr: c.pr } : {}),
  };
}

/** The map's wiki pages with their texts, as everybody who can edit sees them. */
export async function readWikiPages(mapId: string) {
  const { docs, truncated } = await listRepoDocs(mapId);
  const { overview } = buildWiki(docs.map((d) => ({ path: d.path, text: null })));
  const pages = docs.filter((d) => isWikiPagePath(d.path) || d.path === overview);
  return { pages, texts: await readListedDocTexts(mapId, pages), truncated };
}

async function pagesThatState(mapId: string, values: string[], drafted: { path: string; text: string }): Promise<string[]> {
  if (values.length === 0) return [];
  const { pages, texts } = await readWikiPages(mapId);
  return pages
    .map((p) => p.path)
    .filter((path) => {
      const text = path === drafted.path ? drafted.text : texts.get(path);
      return typeof text === 'string' && values.some((v) => statesValue(text, v));
    })
    .slice(0, ELSEWHERE_MAX);
}

async function draft(mapId: string, row: questionsDb.WikiQuestionRow): Promise<Partial<StoredAnswerChange>> {
  const byHand = (reason: string, over: Partial<StoredAnswerChange> = {}) => ({ state: 'by_hand' as const, reason, ...over });
  if ((await getMapAiPolicy(mapId)) === 'none') return byHand(NO_AI);
  // The page as it is now, not as it was collected.
  forgetRepoTree(mapId);
  const doc = await readRepoDoc(mapId, row.docPath);
  if (!doc.utf8) return byHand('The page is not UTF-8 text. Edit it in the repository.');
  if (doc.text.length > WIKI_ANSWER_PAGE_MAX) return byHand('The page is too long for a draft.');
  const asked = { question: row.answeredQuestion ?? row.question, answer: row.answer ?? '' };
  if (!parseWikiQuestions(doc.text).some((q) => sameWikiQuestion(q.question, asked.question))) {
    // Reworded or gone since the pages were read: reading them again settles which.
    readWikiSoon(mapId);
    return byHand('The question is not on the page any more as it was asked.');
  }
  const provider = await resolveProviderForMap(mapId);
  let refused = row.answerChange?.refused ?? null;
  let result: Extract<WikiAnswerDraft, { ok: true }> | null = null;
  for (let attempt = 1; !result; attempt++) {
    const reply = parseWikiAnswerReply(await askWikiAi(provider, WIKI_ANSWER_PROMPT, wikiAnswerMessage({ ...asked, page: doc.text, refused }), 2_000, true));
    const tried: WikiAnswerDraft = reply
      ? applyWikiAnswer(doc.text, asked, reply)
      : { ok: false, why: 'refused', reason: 'The AI gave no usable draft.', refusal: { reason: 'it was not the JSON object that was asked for' } };
    if (tried.ok) result = tried;
    else if (tried.why !== 'refused') {
      // An editor who asks again after this thinks the answer is clear.
      const unclear = tried.why === 'unclear';
      return byHand(tried.reason, { unclear, refused: unclear ? { reason: 'it said the answer does not settle the question, and an editor asks to look again' } : null });
    } else {
      refused = tried.refusal;
      // The kind only: never text of the page, the question or the answer.
      console.warn(`[wiki-questions] draft refused: question ${row.id} on map ${mapId}, try ${attempt}, model ${provider.name}/${provider.model}, wrong: ${tried.wrong ?? '-'}, kind: ${refused.reason}`);
      if (attempt === TRIES) return byHand(tried.reason, { refused });
    }
  }
  return {
    state: 'ready',
    base: { path: doc.path, sha: doc.sha },
    text: result.text,
    lines: result.lines,
    refused: null,
    already: result.already,
    // Only a hint: without it the draft still stands.
    elsewhere: await pagesThatState(mapId, result.outdated, { path: doc.path, text: result.text }).catch(() => []),
  };
}

const running = new Set<Promise<void>>();

/** Drafts the change `changeId` of this question (its state is `drafting`). Returns at once and never throws. */
export function draftWikiAnswer(mapId: string, questionId: string, changeId: string): void {
  const run = (async () => {
    const row = await questionsDb.getQuestion(mapId, questionId);
    const now = row?.answerChange;
    if (!row?.answeredAt || now?.id !== changeId || now.state !== 'drafting') return;
    const done = await draft(mapId, row).catch((err): Partial<StoredAnswerChange> => {
      console.warn(`[wiki-questions] the draft for question ${questionId} on map ${mapId} failed:`, err instanceof Error ? err.message : err);
      return { state: 'by_hand', reason: 'The draft did not work.' };
    });
    if (await questionsDb.moveChange(questionId, changeId, ['drafting'], { ...now, at: new Date().toISOString(), ...done })) broadcast(mapId, { type: 'wiki-questions:updated' });
  })().catch((err) => console.error(`[wiki-questions] question ${questionId} on map ${mapId}:`, err));
  running.add(run);
  void run.finally(() => running.delete(run));
}

/** Test seam: the drafts that run now have ended. */
export async function _draftsEndedForTests(): Promise<void> {
  while (running.size > 0) await Promise.all(running);
}
