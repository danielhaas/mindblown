/**
 * Reader Asks (#811, services/readerAsks.ts): one row per "Ask about this
 * project" — question, final answer, the tools it called (no results),
 * how it ended, and what became of it in the docs (#814).
 */
import { and, desc, eq, gte, inArray, or } from 'drizzle-orm';
import type { ReaderAsk, ReaderAskDocs, ReaderAskOutcome, ReaderAskRating } from '@mindblown/core';
import { db } from './connection.js';
import { readerAsks, users } from './schema.js';

type Row = typeof readerAsks.$inferSelect;

const OUTCOMES: readonly ReaderAskOutcome[] = ['answered', 'covered', 'unanswered', 'step_limit', 'error', 'stopped'];
const DOCS: readonly ReaderAskDocs[] = ['adding', 'added', 'skipped', 'failed'];

/** An add still 'adding' after this was cut off (a restart): shown as failed. */
export const ADDING_STALE_MS = 30 * 60_000;

function toAsk(r: Row, userName: string | null, now = Date.now()): ReaderAsk {
  const stale = r.docs === 'adding' && now - r.createdAt.getTime() > ADDING_STALE_MS;
  return {
    id: r.id,
    mapId: r.mapId,
    ...(r.productId ? { product: { id: r.productId, mapIds: r.usedMapIds ?? [], sources: r.sources ?? [], docsMapId: r.docsMapId } } : {}),
    userId: r.userId ?? null,
    userName,
    question: r.question,
    answer: r.answer,
    outcome: OUTCOMES.includes(r.outcome as ReaderAskOutcome) ? (r.outcome as ReaderAskOutcome) : 'answered',
    toolCalls: (r.toolCalls ?? []) as ReaderAsk['toolCalls'],
    steps: r.steps,
    error: r.error ?? null,
    provider: r.provider ?? null,
    model: r.model ?? null,
    page: r.page ?? null,
    chapterId: r.chapterId ?? null,
    durationMs: r.durationMs,
    docs: stale ? 'failed' : DOCS.includes(r.docs as ReaderAskDocs) ? (r.docs as ReaderAskDocs) : null,
    docsNote: stale ? 'it was interrupted (the server restarted) — use "Add this to the docs"' : (r.docsNote ?? null),
    docChangeId: r.docChangeId ?? null,
    rating: r.rating === 'up' || r.rating === 'down' ? r.rating : null,
    ratingNote: r.ratingNote ?? null,
    ratingNodeId: r.ratingNodeId ?? null,
    createdAt: r.createdAt.toISOString(),
  };
}

const withName = () => db.select({ row: readerAsks, name: users.name }).from(readerAsks).leftJoin(users, eq(users.id, readerAsks.userId));

export type NewReaderAsk = Omit<ReaderAsk, 'id' | 'userName' | 'createdAt' | 'docChangeId' | 'rating' | 'ratingNote' | 'ratingNodeId'> & { docChangeId?: string | null };

export async function insertReaderAsk(input: NewReaderAsk): Promise<ReaderAsk> {
  const [row] = await db
    .insert(readerAsks)
    .values({
      mapId: input.mapId,
      ...(input.product ? { productId: input.product.id, usedMapIds: input.product.mapIds, sources: input.product.sources, docsMapId: input.product.docsMapId } : {}),
      userId: input.userId,
      question: input.question,
      answer: input.answer,
      outcome: input.outcome,
      toolCalls: input.toolCalls,
      steps: input.steps,
      error: input.error,
      provider: input.provider,
      model: input.model,
      page: input.page,
      chapterId: input.chapterId,
      durationMs: input.durationMs,
      docs: input.docs,
      docsNote: input.docsNote,
      docChangeId: input.docChangeId ?? null,
    })
    .returning();
  return toAsk(row, null);
}

export async function updateReaderAskDocs(id: string, fields: { docs: ReaderAskDocs; docsNote?: string | null; docChangeId?: string | null; docsMapId?: string }): Promise<void> {
  await db
    .update(readerAsks)
    .set({ docs: fields.docs, docsNote: fields.docsNote ?? null, ...(fields.docChangeId !== undefined ? { docChangeId: fields.docChangeId } : {}), ...(fields.docsMapId ? { docsMapId: fields.docsMapId } : {}) })
    .where(eq(readerAsks.id, id));
}

/** Where a question was asked: on a map (its id), or in the wiki of a product. */
export type AskedIn = string | { productId: string };
const askedIn = (where: AskedIn) => (typeof where === 'string' ? eq(readerAsks.mapId, where) : eq(readerAsks.productId, where.productId));

export async function getReaderAsk(where: AskedIn, id: string): Promise<ReaderAsk | null> {
  const [r] = await withName().where(and(askedIn(where), eq(readerAsks.id, id)));
  return r ? toAsk(r.row, r.name ?? null) : null;
}

/** Newest first; `userId` = only that person's own. */
export async function listReaderAsks(asked: AskedIn, opts: { userId?: string; limit?: number } = {}): Promise<ReaderAsk[]> {
  const where = opts.userId ? and(askedIn(asked), eq(readerAsks.userId, opts.userId)) : askedIn(asked);
  const rows = await withName().where(where).orderBy(desc(readerAsks.createdAt)).limit(opts.limit ?? 100);
  return rows.map((r) => toAsk(r.row, r.name ?? null));
}

/**
 * How long the map's recent Asks took to their answer (My page 6/7), newest
 * first: answered ones only (a stopped or failed run says nothing about the
 * time to an answer), with the provider that ran each.
 */
export async function listAnswerDurations(mapId: string, limit = 20): Promise<Array<{ durationMs: number; provider: string | null }>> {
  return db
    .select({ durationMs: readerAsks.durationMs, provider: readerAsks.provider })
    .from(readerAsks)
    .where(and(eq(readerAsks.mapId, mapId), inArray(readerAsks.outcome, ['answered', 'covered'])))
    .orderBy(desc(readerAsks.createdAt))
    .limit(limit);
}

/** Questions on the map whose answer is being added to the docs right now (#814): a second run on the same topic waits. */
export async function listAddingSince(mapId: string, since: Date): Promise<Array<{ question: string; answer: string }>> {
  return db
    .select({ question: readerAsks.question, answer: readerAsks.answer })
    .from(readerAsks)
    .where(and(or(eq(readerAsks.mapId, mapId), eq(readerAsks.docsMapId, mapId)), eq(readerAsks.docs, 'adding'), gte(readerAsks.createdAt, since)));
}

/** The asker's thumbs (#819): rating and note; the ticket it filed, when one was. */
export async function setReaderAskRating(id: string, set: { rating: ReaderAskRating | null; note: string | null; nodeId?: string | null }): Promise<void> {
  await db
    .update(readerAsks)
    .set({ rating: set.rating, ratingNote: set.note, ratedAt: set.rating ? new Date() : null, ...(set.nodeId !== undefined ? { ratingNodeId: set.nodeId } : {}) })
    .where(eq(readerAsks.id, id));
}
