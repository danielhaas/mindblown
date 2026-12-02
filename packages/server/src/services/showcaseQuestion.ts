/**
 * A reader's question the showcase chat could not answer, sent on to the
 * map's owner ("Ask about this project", core showcaseAsk.ts).
 *
 * It becomes a ticket under "Reader questions" (made below the root on
 * first use), tagged READER_QUESTION_TAG, with a question blocker for the
 * map owner (services/flagBlocker) — so it reaches the owner the way every
 * question does: the Questions card (derivedAsks question-<node>), the DMs,
 * Slack. The owner's answer is written on top of that ticket's description
 * and the ticket is done (derivedAsks answerBlockerQuestion): a reader's
 * question is never work for the fleet. While it is open, its blocker holds
 * it out of the queue.
 *
 * View on the map is enough: asking is what a reader does. The ticket is
 * reported by the reader.
 */
import { READER_QUESTION_TAG, READER_QUESTIONS_PARENT, userReporter, type Node as CoreNode } from '@mindblown/core';
import * as mapDb from '../db/maps.js';
import * as nodeDb from '../db/nodes.js';
import { recordEvent } from '../db/events.js';
import { broadcast } from '../ws.js';
import { flagBlocker } from './flagBlocker.js';

export class ShowcaseQuestionError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const MAX_QUESTION = 2_000;
const TITLE_CHARS = 100;

export interface ShowcaseQuestionOutcome {
  /** The ticket the answer will be written on. */
  node: { id: string; text: string };
  /** Who is asked (the map owner, by answerer name). */
  answerer: string;
  /** The map is in a fleet: the question shows on the Questions card of the Fleet tab. */
  onQuestionsCard: boolean;
}

function titleOf(question: string): string {
  const one = question.replace(/\s+/g, ' ').trim();
  return `Reader question: ${one.length > TITLE_CHARS ? `${one.slice(0, TITLE_CHARS - 1)}…` : one}`;
}

async function created(mapId: string, userId: string, node: CoreNode): Promise<void> {
  broadcast(mapId, { type: 'node:created', node });
  await recordEvent({
    mapId,
    nodeId: node.id,
    userId,
    eventType: 'node.created',
    newValue: { parentId: node.parentId, text: node.text, effortEstimate: null, priority: null, versionId: node.versionId ?? null },
  }).catch(() => {});
}

export async function askOwner(mapId: string, userId: string, input: { question?: unknown; context?: unknown }): Promise<ShowcaseQuestionOutcome> {
  const question = typeof input.question === 'string' ? input.question.trim() : '';
  if (!question) throw new ShowcaseQuestionError(400, 'VALIDATION_ERROR', 'question is required');
  if (question.length > MAX_QUESTION) throw new ShowcaseQuestionError(400, 'VALIDATION_ERROR', `question is at most ${MAX_QUESTION} characters`);
  const context = typeof input.context === 'string' ? input.context.trim().slice(0, 500) : '';

  const data = await mapDb.getMap(mapId);
  if (!data) throw new ShowcaseQuestionError(404, 'NOT_FOUND', `Map ${mapId} not found`);
  const root = data.nodes.find((n) => n.parentId === null);
  if (!root) throw new ShowcaseQuestionError(409, 'NO_ROOT', 'The map has no root node to file the question under.');

  let parent = data.nodes.find((n) => n.parentId === root.id && n.text === READER_QUESTIONS_PARENT && n.tags.includes(READER_QUESTION_TAG));
  if (!parent) {
    parent = await nodeDb.createNode({
      mapId,
      parentId: root.id,
      text: READER_QUESTIONS_PARENT,
      description: 'Questions readers of the showcase sent to the map owner. Each is answered on its ticket.',
      tags: [READER_QUESTION_TAG],
      createdBy: userId,
      reportedBy: userReporter(userId),
    });
    await created(mapId, userId, parent);
  }

  const node = await nodeDb.createNode({
    mapId,
    parentId: parent.id,
    text: titleOf(question),
    description: [
      `A reader asked this on the Showcase tab, and the showcase, the repo's docs and code did not answer it:`,
      '',
      `> ${question.replace(/\n/g, '\n> ')}`,
      ...(context ? ['', `What the AI found missing: ${context}`] : []),
    ].join('\n'),
    tags: [READER_QUESTION_TAG],
    createdBy: userId,
    reportedBy: userReporter(userId),
  });
  await created(mapId, userId, node);

  const flagged = await flagBlocker(mapId, node.id, { kind: 'question', reason: question }, userId);
  return {
    node: { id: node.id, text: node.text },
    answerer: flagged.node.blockerInfo?.answerer ?? 'the map owner',
    onQuestionsCard: !!data.map.fleetId,
  };
}
