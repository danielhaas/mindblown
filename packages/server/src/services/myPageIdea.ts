/**
 * "I have an idea" on My page (6/7; core myPageBox.ts).
 *
 * The idea becomes a node under "Ideas" (made below the root on first use),
 * reported by the person who typed it, and parked: later — outside every
 * version, no dates, never pulled by the fleet — so it is captured at once
 * without touching the current version. The owner picks it up when they
 * review the later list. Nothing is drafted by a model: the idea is the
 * person's words, the first line its title.
 *
 * Writing an idea is what an idea-giver does: view on the map is enough
 * (like a reader's question, services/showcaseQuestion). The node gets the
 * approval stamp of its reporter like every other new node.
 */
import { IDEA_MAX_CHARS, IDEA_TAG, IDEAS_PARENT, ideaTitle, userReporter, type Node as CoreNode } from '@mindblown/core';
import * as mapDb from '../db/maps.js';
import * as nodeDb from '../db/nodes.js';
import { recordEvent } from '../db/events.js';
import { broadcast } from '../ws.js';
import { scheduleEmbedNode } from '../ai/embeddings.js';
import { getMapAiPolicy } from '../ai/policy.js';
import * as readerAsksDb from '../db/readerAsks.js';
import { typicalAskMs } from '@mindblown/core';

export interface AskTiming {
  policy: 'any' | 'local' | 'none';
  /** The median time of the map's recent answered Asks on the model the policy allows; null = none timed yet. */
  typicalMs: number | null;
  samples: number;
}

/**
 * How long a question on My page takes to its answer on this map — measured,
 * not guessed: the median of the map's last answered Asks (all askers; only
 * the numbers leave the server). On a map whose policy is local, only the
 * runs of the local model count: a Claude run before the policy changed
 * says nothing about it.
 */
export async function askTiming(mapId: string): Promise<AskTiming> {
  const policy = await getMapAiPolicy(mapId);
  const rows = await readerAsksDb.listAnswerDurations(mapId);
  const runs = policy === 'local' ? rows.filter((r) => r.provider !== 'anthropic') : rows;
  return { policy, typicalMs: typicalAskMs(runs.map((r) => r.durationMs)), samples: runs.length };
}

export class MyPageIdeaError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function created(mapId: string, userId: string, node: CoreNode): Promise<void> {
  broadcast(mapId, { type: 'node:created', node });
  scheduleEmbedNode(node.id);
  await recordEvent({
    mapId,
    nodeId: node.id,
    userId,
    eventType: 'node.created',
    newValue: { parentId: node.parentId, text: node.text, effortEstimate: null, priority: null, versionId: null, parked: true, source: 'my_page_idea' },
  }).catch(() => {});
}

export interface MyPageIdeaOutcome {
  node: { id: string; text: string; parentId: string | null };
}

export async function addIdea(mapId: string, userId: string, input: { text?: unknown }): Promise<MyPageIdeaOutcome> {
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (!text) throw new MyPageIdeaError(400, 'VALIDATION_ERROR', 'text is required');
  if (text.length > IDEA_MAX_CHARS) throw new MyPageIdeaError(400, 'VALIDATION_ERROR', `an idea is at most ${IDEA_MAX_CHARS} characters`);

  const data = await mapDb.getMap(mapId);
  if (!data) throw new MyPageIdeaError(404, 'NOT_FOUND', `Map ${mapId} not found`);
  const root = data.nodes.find((n) => n.parentId === null);
  if (!root) throw new MyPageIdeaError(409, 'NO_ROOT', 'The map has no root node to file the idea under.');

  let parent = data.nodes.find((n) => n.parentId === root.id && n.text === IDEAS_PARENT && n.tags.includes(IDEA_TAG));
  if (!parent) {
    parent = await nodeDb.createNode({
      mapId,
      parentId: root.id,
      text: IDEAS_PARENT,
      description: 'Ideas people added on My page. Later: not in a version until the owner picks one up.',
      tags: [IDEA_TAG],
      // Explicitly no version: a node without one would get the active version (db/nodes versionDefaultFor).
      versionId: null,
      parked: true,
      createdBy: userId,
      reportedBy: userReporter(userId),
    });
    await created(mapId, userId, parent);
  }

  const title = ideaTitle(text);
  const node = await nodeDb.createNode({
    mapId,
    parentId: parent.id,
    text: title,
    description: text === title ? undefined : text,
    tags: [IDEA_TAG],
    versionId: null,
    parked: true,
    createdBy: userId,
    reportedBy: userReporter(userId),
  });
  await created(mapId, userId, node);
  return { node: { id: node.id, text: node.text, parentId: node.parentId } };
}
