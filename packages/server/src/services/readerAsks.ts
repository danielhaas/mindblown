/**
 * Reader Asks (#811) and the wiki that grows from them (#814).
 *
 *   record — every "Ask about this project" (POST /api/ai/chat, surface
 *            'showcase', not a dive) is kept: question, final answer, the
 *            tools it called (names + arguments, never results), steps,
 *            how it ended, provider, duration. Private: the asker sees
 *            their own, the map's admins see all. Nothing else reads them
 *            (no digest, no agent below admin).
 *   docs   — an answer the docs do not cover (a real answer with a source,
 *            no "Covered by the docs" line) goes into the wiki on its own:
 *            the same addAnswerToDocs as the reader's button — written
 *            from the code, scanned, a second check, merged only when every
 *            guard holds, else its PR waits. It runs after the answer is
 *            sent; the panel follows it on GET …/reader-asks/:askId.
 *            Skipped (and said why): the map has no repo, the reader is
 *            at the daily auto-merge limit, a doc on the same topic was
 *            already written, or the question is a follow-up (its topic
 *            depends on the conversation — the button is still there).
 */
import { ASK_DOCS_PER_DAY, parseShowcaseAnswer, type ReaderAsk } from '@mindblown/core';
import * as readerAsksDb from '../db/readerAsks.js';
import * as docChangesDb from '../db/docChanges.js';
import * as permDb from '../db/permissions.js';
import { getForgeContextForMap } from '../lib/githubContext.js';
import { addAnswerToDocs, AskDocsError } from './askDocs.js';

const DAY_MS = 86_400_000;

async function isAdmin(mapId: string, userId: string | null): Promise<boolean> {
  if (!userId) return false;
  return permDb.hasPermission(await permDb.getPermission(mapId, userId), 'admin');
}

export const recordReaderAsk = readerAsksDb.insertReaderAsk;

/** The asker's own Asks; a map admin gets everyone's. */
export async function listReaderAsks(mapId: string, viewer: string | null): Promise<ReaderAsk[]> {
  if (!viewer) return [];
  return (await isAdmin(mapId, viewer)) ? readerAsksDb.listReaderAsks(mapId) : readerAsksDb.listReaderAsks(mapId, { userId: viewer });
}

/** One Ask — only for the asker or a map admin (anyone else: null, as if it did not exist). */
export async function getReaderAsk(mapId: string, askId: string, viewer: string | null): Promise<ReaderAsk | null> {
  if (!viewer) return null;
  const ask = await readerAsksDb.getReaderAsk(mapId, askId).catch(() => null);
  if (!ask) return null;
  if (ask.userId === viewer || (await isAdmin(mapId, viewer))) return ask;
  return null;
}

const sameTopic = (a: string, b: string) => a.trim().toLowerCase().replace(/\s+/g, ' ') === b.trim().toLowerCase().replace(/\s+/g, ' ');

/** Why an answer the docs do not cover is not added on its own; null = add it. */
export async function autoDocsSkipReason(mapId: string, userId: string | null, question: string, opts: { followUp: boolean; now?: Date }): Promise<string | null> {
  if (!userId) return 'no reader to credit';
  if (opts.followUp) return 'a follow-up question — its topic depends on the conversation';
  if (!(await getForgeContextForMap(mapId).catch(() => null))) return 'the map has no repo to write the docs into';
  const now = opts.now ?? new Date();
  if ((await docChangesDb.countByReaderSince(mapId, userId, new Date(now.getTime() - DAY_MS))) >= ASK_DOCS_PER_DAY) {
    return `you reached today's ${ASK_DOCS_PER_DAY} doc changes on this map`;
  }
  const running = await readerAsksDb.listAddingSince(mapId, new Date(now.getTime() - readerAsksDb.ADDING_STALE_MS));
  // A follow-up or status answer is written on its restated topic (#817): compare that, not the reader's words.
  if (running.some((a) => sameTopic(parseShowcaseAnswer(a.answer ?? '', []).topic ?? a.question, question))) return 'this question is being added to the docs already';
  const earlier = (await docChangesDb.listDocChanges(mapId, { limit: 200 })).find((c) => c.status !== 'refused' && c.status !== 'closed' && sameTopic(c.topic, question));
  if (earlier) return `a doc on this question was already written (${earlier.path})`;
  return null;
}

/**
 * Add the answer's topic to the docs, as the asker (#814). Never throws:
 * the outcome lands on the Ask row.
 */
export async function addAskToDocs(ask: ReaderAsk, deps: { add?: typeof addAnswerToDocs; topic?: string } = {}): Promise<void> {
  const add = deps.add ?? addAnswerToDocs;
  try {
    // A follow-up's restated topic (#817), else the reader's question.
    const change = await add(ask.mapId, ask.userId!, { question: deps.topic?.trim() || ask.question });
    await readerAsksDb.updateReaderAskDocs(ask.id, { docs: 'added', docChangeId: change.id, docsNote: null });
  } catch (err) {
    const note = err instanceof AskDocsError || err instanceof Error ? err.message : String(err);
    console.warn(`[reader-asks] adding ask ${ask.id} on map ${ask.mapId} to the docs failed:`, note);
    await readerAsksDb.updateReaderAskDocs(ask.id, { docs: 'failed', docsNote: note.slice(0, 500) }).catch(() => {});
  }
}
