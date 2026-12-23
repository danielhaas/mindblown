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
import {
  ASK_DOCS_PER_DAY,
  ASK_RATING_NOTE_MAX,
  ASK_RATING_PARENT,
  ASK_RATING_TAG,
  SESSION_HOLD_TAG,
  parseShowcaseAnswer,
  type DocChange,
  type ReaderAsk,
  type ReaderAskRating,
} from '@mindblown/core';
import * as mapDb from '../db/maps.js';
import * as nodeDb from '../db/nodes.js';
import { recordEvent } from '../db/events.js';
import { broadcast } from '../ws.js';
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
 * the outcome lands on the Ask row. An Ask in a product's wiki goes to its
 * `docsMapId`.
 */
export async function addAskToDocs(ask: ReaderAsk, deps: { add?: (mapId: string, userId: string, input: { question: string }) => Promise<DocChange>; topic?: string } = {}): Promise<void> {
  const add = deps.add ?? addAnswerToDocs;
  try {
    // A follow-up's restated topic (#817), else the reader's question.
    const change = await add((ask.mapId ?? ask.product?.docsMapId)!, ask.userId!, { question: deps.topic?.trim() || ask.question });
    await readerAsksDb.updateReaderAskDocs(ask.id, { docs: 'added', docChangeId: change.id, docsNote: null });
  } catch (err) {
    const note = err instanceof AskDocsError || err instanceof Error ? err.message : String(err);
    console.warn(`[reader-asks] adding ask ${ask.id} on ${ask.mapId ? `map ${ask.mapId}` : `product ${ask.product?.id}`} to the docs failed:`, note);
    await readerAsksDb.updateReaderAskDocs(ask.id, { docs: 'failed', docsNote: note.slice(0, 500) }).catch(() => {});
  }
}

/**
 * Thumbs up / down on an answer (#819) — the asker's own Ask only. A
 * thumbs down files ONE ticket (the first time) in the operator's map
 * (ASK_FEEDBACK_MAP_ID) so the answer gets looked into. The ticket holds
 * ids and how the run went — never the question, the answer or the note:
 * the asked map may be a private project, and the operator's map may sync
 * to a public tracker. They stay on the Ask (asker + that map's admins).
 * The ticket is held from the fleet (session tag): investigating it means
 * reading that private Ask, in a session.
 */
export class AskRatingError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function rateReaderAsk(
  askedIn: readerAsksDb.AskedIn,
  askId: string,
  viewer: string | null,
  input: { rating: ReaderAskRating | null; note?: string | null },
  deps: { feedbackMapId?: string | null } = {},
): Promise<ReaderAsk> {
  if (!viewer) throw new AskRatingError(401, 'UNAUTHORIZED', 'Not authenticated');
  const ask = await readerAsksDb.getReaderAsk(askedIn, askId).catch(() => null);
  if (!ask || ask.userId !== viewer) throw new AskRatingError(404, 'NOT_FOUND', 'No such question');
  const note = input.rating === 'down' ? input.note?.trim().slice(0, ASK_RATING_NOTE_MAX) || null : null;
  const feedbackMapId = deps.feedbackMapId !== undefined ? deps.feedbackMapId : process.env.ASK_FEEDBACK_MAP_ID?.trim() || null;
  if (input.rating !== 'down' || !feedbackMapId) {
    await readerAsksDb.setReaderAskRating(ask.id, { rating: input.rating, note });
    return (await readerAsksDb.getReaderAsk(askedIn, ask.id))!;
  }
  // One filing at a time (one API process): a double click or two tabs never file two
  // tickets, and two first thumbs down never make two parents. Re-read inside the turn.
  return serialized(async () => {
    const fresh = (await readerAsksDb.getReaderAsk(askedIn, ask.id))!;
    let nodeId: string | undefined;
    if (!fresh.ratingNodeId) {
      nodeId = await fileRatingTicket(feedbackMapId, { ...fresh, ratingNote: note }).catch((err) => {
        console.warn(`[reader-asks] no ticket for the thumbs down on ask ${ask.id}:`, err instanceof Error ? err.message : err);
        return undefined;
      });
    }
    await readerAsksDb.setReaderAskRating(ask.id, { rating: 'down', note, ...(nodeId !== undefined ? { nodeId } : {}) });
    return (await readerAsksDb.getReaderAsk(askedIn, ask.id))!;
  });
}

let filing: Promise<unknown> = Promise.resolve();
function serialized<T>(run: () => Promise<T>): Promise<T> {
  const next = filing.then(run, run);
  filing = next.catch(() => {});
  return next;
}

/** A tool name as the model emitted it may carry anything: only a plain identifier goes into the ticket. */
const TOOL_NAME = /^[a-z][a-z0-9_]{0,39}$/;

const FRONTEND_URL = process.env.FRONTEND_URL ?? 'http://localhost:5180';

/** The ticket text: ids and how the run went, nothing the reader or the AI wrote. */
export function ratingTicketBody(ask: ReaderAsk): string {
  const tools = [...new Set(ask.toolCalls.map((t) => t.name).filter((n) => TOOL_NAME.test(n)))];
  return [
    'A reader rated a wiki answer down. The question, the answer and the reader\'s note stay on the Ask, private to the asked map\'s admins: read them there, never copy them here.',
    '',
    ...(ask.product
      ? [
          `- Asked in the wiki of a product: ${FRONTEND_URL}/?product=${ask.product.id}&tab=wiki`,
          `- Ask: ${ask.id} — list_reader_asks with productId ${ask.product.id}, or GET /api/products/${ask.product.id}/wiki/asks/${ask.id}`,
        ]
      : [
          `- Asked map: ${FRONTEND_URL}/?map=${ask.mapId}&view=wiki`,
          `- Ask: ${ask.id} — list_reader_asks on map ${ask.mapId}, or GET /api/maps/${ask.mapId}/reader-asks/${ask.id}`,
        ]),
    `- Outcome: ${ask.outcome}, ${ask.steps} step${ask.steps === 1 ? '' : 's'}, ${Math.round(ask.durationMs / 1000)} s${ask.provider ? `, ${ask.provider}${ask.model ? ` ${ask.model}` : ''}` : ''}`,
    `- Tools called: ${tools.length ? tools.join(', ') : 'none'}`,
    `- Docs: ${ask.docs ?? 'not added'}`,
    `- Reader's note: ${ask.ratingNote ? 'yes (on the Ask)' : 'none'}`,
    `- Asked: ${ask.createdAt.slice(0, 16).replace('T', ' ')} UTC`,
    '',
    'Held from the fleet (session tag): the Ask may hold a private project\'s content. Investigate in a session, fix the class (prompt, tools, matching), not this one answer.',
  ].join('\n');
}

async function fileRatingTicket(feedbackMapId: string, ask: ReaderAsk): Promise<string> {
  const data = await mapDb.getMap(feedbackMapId);
  if (!data) throw new Error(`feedback map ${feedbackMapId} not found`);
  const root = data.nodes.find((n) => n.parentId === null);
  if (!root) throw new Error('the feedback map has no root');
  // Filed by the system, not the reader: the operator map's people never see who asked
  // (no Approvals row, no ticket.proposed Slack post, no reader in its history). The
  // session tag holds it from the fleet; the approval stamp only keeps it off the gate.
  const by = data.map.createdBy;
  const approval = { approval: { state: 'approved' as const, merge: 'pr-only' as const, by: null, at: new Date().toISOString() } };
  const created = async (node: Awaited<ReturnType<typeof nodeDb.createNode>>) => {
    broadcast(feedbackMapId, { type: 'node:created', node });
    await recordEvent({
      mapId: feedbackMapId,
      nodeId: node.id,
      userId: null,
      eventType: 'node.created',
      newValue: { parentId: node.parentId, text: node.text, effortEstimate: null, priority: null, versionId: null },
    }).catch(() => {});
  };
  let parent = data.nodes.find((n) => n.parentId === root.id && n.text === ASK_RATING_PARENT && n.tags.includes(ASK_RATING_TAG) && n.status !== 'done');
  if (!parent) {
    parent = await nodeDb.createNode({
      mapId: feedbackMapId,
      parentId: root.id,
      text: ASK_RATING_PARENT,
      description: 'Wiki answers a reader rated down (thumbs down under "Ask about this project"). Each ticket points at the private Ask; read it there.',
      tags: [ASK_RATING_TAG, SESSION_HOLD_TAG],
      createdBy: by,
    }, undefined, approval);
    await created(parent);
  }
  const node = await nodeDb.createNode({
    mapId: feedbackMapId,
    parentId: parent.id,
    text: `Wiki answer rated down: ${ask.outcome}, ${ask.steps} step${ask.steps === 1 ? '' : 's'} (Ask ${ask.id.slice(0, 8)})`,
    description: ratingTicketBody(ask),
    tags: [ASK_RATING_TAG, SESSION_HOLD_TAG],
    createdBy: by,
  }, undefined, approval);
  await created(node);
  return node.id;
}
