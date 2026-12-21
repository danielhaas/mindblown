/**
 * "I have an idea" on My page (6/7; core myPageBox.ts).
 *
 * The idea goes through the ticket intake's create step
 * (services/ticketIntake, the same as the TicketIntakeModal): reported by
 * the person who typed it — so the map's trust policy gives it its
 * approval stamp (an untrusted reporter's idea lands proposed, never
 * approved for the fleet) — with the wrong-map check and the event row.
 * It hangs below the root and is parked: later — outside every version,
 * no dates, never pulled by the fleet — so it is captured at once without
 * touching the current version. The owner picks it up when they review
 * the later list. Nothing is drafted by a model: the idea is the person's
 * words, the first line its title.
 *
 * Who may add one is the route's call (routes/myPage.ts: an idea-giver or
 * edit); how many is this service's: IDEA_DAILY_LIMIT per person per map
 * in the last 24 hours.
 */
import { and, eq, gte, sql } from 'drizzle-orm';
import { IDEA_DAILY_LIMIT, IDEA_MAX_CHARS, IDEA_TAG, ideaTitle, typicalAskMs } from '@mindblown/core';
import { db } from '../db/connection.js';
import { nodes } from '../db/schema.js';
import * as mapDb from '../db/maps.js';
import { getMapAiPolicy } from '../ai/policy.js';
import * as readerAsksDb from '../db/readerAsks.js';
import { createIntakeNode } from './ticketIntake.js';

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

/** The ideas this person added on this map in the last 24 hours (deleted ones count too). */
async function ideasToday(mapId: string, userId: string): Promise<number> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(nodes)
    .where(
      and(
        eq(nodes.mapId, mapId),
        eq(nodes.createdBy, userId),
        gte(nodes.createdAt, since),
        sql`${nodes.tags} @> ${JSON.stringify([IDEA_TAG])}::jsonb`,
      ),
    );
  return Number(row?.n ?? 0);
}

export interface MyPageIdeaOutcome {
  node: { id: string; text: string; parentId: string | null };
}

export async function addIdea(mapId: string, userId: string, input: { text?: unknown }): Promise<MyPageIdeaOutcome> {
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (!text) throw new MyPageIdeaError(400, 'VALIDATION_ERROR', 'text is required');
  if (text.length > IDEA_MAX_CHARS) throw new MyPageIdeaError(400, 'VALIDATION_ERROR', `an idea is at most ${IDEA_MAX_CHARS} characters`);

  if ((await ideasToday(mapId, userId)) >= IDEA_DAILY_LIMIT) {
    throw new MyPageIdeaError(
      429,
      'TOO_MANY_IDEAS',
      `You have added ${IDEA_DAILY_LIMIT} ideas to this map today — that is the most for a day. Please add more tomorrow.`,
    );
  }

  const data = await mapDb.getMap(mapId);
  if (!data) throw new MyPageIdeaError(404, 'NOT_FOUND', `Map ${mapId} not found`);
  const root = data.nodes.find((n) => n.parentId === null);
  if (!root) throw new MyPageIdeaError(409, 'NO_ROOT', 'The map has no root node to file the idea under.');

  const title = ideaTitle(text);
  const { node } = await createIntakeNode({
    mapId,
    parentId: root.id,
    title,
    description: text === title ? undefined : text,
    userId,
    tags: [IDEA_TAG],
    // Explicitly no version: a node without one would get the active version (db/nodes versionDefaultFor).
    versionId: null,
    parked: true,
    source: 'my_page_idea',
  });
  return { node: { id: node.id, text: node.text, parentId: node.parentId } };
}
