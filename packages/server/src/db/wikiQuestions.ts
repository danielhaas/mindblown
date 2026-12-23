/**
 * wiki_questions: the open questions on a map's wiki pages, who is asked and
 * what they said. The rules (who may, who is asked) are in
 * services/wikiQuestions; here only what must hold in SQL: every change of
 * who is asked runs under one lock, so nobody ends up with more than
 * WIKI_QUESTIONS_PER_PERSON at a time, and a question is answered once.
 */
import { and, asc, eq, gt, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { WIKI_QUESTIONS_PER_PERSON, type WikiAnswerChangeState, type WikiQuestionDecline } from '@mindblown/core';
import { db } from './connection.js';
import { maps, users, wikiQuestions, type StoredAnswerChange } from './schema.js';

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type WikiQuestionRow = typeof wikiQuestions.$inferSelect;
export type NamedRow = WikiQuestionRow & { userName: string | null };

export interface QuestionMap {
  name: string;
  /** Switched on, and the map is live with a repo. */
  on: boolean;
  sentAt: Date | null;
}

export function locked<T>(run: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('wiki-questions'))`);
    return run(tx);
  });
}

export async function questionMap(mapId: string, q: Tx | typeof db = db): Promise<QuestionMap | null> {
  const [m] = await q
    .select({ name: maps.name, on: maps.askWikiQuestions, sentAt: maps.wikiQuestionsSentAt, archivedAt: maps.archivedAt, repo: maps.githubRepoName })
    .from(maps)
    .where(eq(maps.id, mapId));
  return m ? { name: m.name, on: m.on && !m.archivedAt && !!m.repo, sentAt: m.sentAt } : null;
}

/** Maps whose pages are read for questions. */
export async function mapsToCollect(): Promise<string[]> {
  const rows = await db.select({ id: maps.id }).from(maps).where(and(eq(maps.askWikiQuestions, true), isNull(maps.archivedAt), isNotNull(maps.githubRepoName)));
  return rows.map((r) => r.id);
}

/** Still on its page, no answer yet. */
const open = and(isNull(wikiQuestions.closedAt), isNull(wikiQuestions.answeredAt));
/** Its map asks people now. */
const mapAsks = and(eq(maps.askWikiQuestions, true), isNotNull(maps.wikiQuestionsSentAt), isNull(maps.archivedAt), isNotNull(maps.githubRepoName));

/** Every question the map ever had, the closed ones too. */
export function allQuestions(mapId: string, q: Tx | typeof db = db): Promise<WikiQuestionRow[]> {
  return q.select().from(wikiQuestions).where(eq(wikiQuestions.mapId, mapId));
}

const named = () => ({ q: wikiQuestions, userName: users.name });
const flat = (r: { q: WikiQuestionRow; userName: string | null }): NamedRow => ({ ...r.q, userName: r.userName });

/** The questions on the map's pages now, in page order. */
export async function currentQuestions(mapId: string): Promise<NamedRow[]> {
  const rows = await db
    .select(named())
    .from(wikiQuestions)
    .leftJoin(users, eq(users.id, wikiQuestions.userId))
    .where(and(eq(wikiQuestions.mapId, mapId), isNull(wikiQuestions.closedAt)))
    .orderBy(asc(wikiQuestions.docPath), asc(wikiQuestions.position));
  return rows.map(flat);
}

export async function getQuestion(mapId: string, id: string, q: Tx | typeof db = db): Promise<NamedRow | null> {
  const [row] = await q
    .select(named())
    .from(wikiQuestions)
    .leftJoin(users, eq(users.id, wikiQuestions.userId))
    .where(and(eq(wikiQuestions.mapId, mapId), eq(wikiQuestions.id, id), isNull(wikiQuestions.closedAt)));
  return row ? flat(row) : null;
}

/** What this person is asked now, on every map that asks. */
export async function askedOf(userId: string): Promise<Array<WikiQuestionRow & { mapName: string }>> {
  const rows = await db
    .select({ q: wikiQuestions, mapName: maps.name })
    .from(wikiQuestions)
    .innerJoin(maps, eq(maps.id, wikiQuestions.mapId))
    .where(and(eq(wikiQuestions.userId, userId), isNotNull(wikiQuestions.askedAt), open, mapAsks))
    .orderBy(asc(wikiQuestions.askedAt), asc(wikiQuestions.docPath), asc(wikiQuestions.position));
  return rows.map((r) => ({ ...r.q, mapName: r.mapName }));
}

/** The map's questions open to anyone who can edit it, longest asked first. */
export function openToAnyone(mapId: string): Promise<WikiQuestionRow[]> {
  return db
    .select()
    .from(wikiQuestions)
    .where(and(eq(wikiQuestions.mapId, mapId), isNull(wikiQuestions.userId), isNotNull(wikiQuestions.askedAt), open))
    .orderBy(asc(wikiQuestions.askedAt), asc(wikiQuestions.docPath), asc(wikiQuestions.position));
}

/** Questions somebody could not answer since `since`, with nobody chosen after. */
export async function returnedSince(mapId: string, since: Date): Promise<WikiQuestionRow[]> {
  const rows = await db
    .select({ q: wikiQuestions })
    .from(wikiQuestions)
    .innerJoin(maps, eq(maps.id, wikiQuestions.mapId))
    .where(and(eq(wikiQuestions.mapId, mapId), gt(wikiQuestions.returnedAt, since), open, mapAsks));
  return rows.map((r) => r.q);
}

/**
 * Ask what there is room for: each person's longest-waiting questions up to
 * WIKI_QUESTIONS_PER_PERSON over all maps, and every question open to
 * anyone. Answers the maps where something changed.
 */
export async function fillPlaces(tx: Tx): Promise<string[]> {
  const rows = await tx.execute(sql`
    UPDATE wiki_questions q SET asked_at = NOW()
    FROM (
      SELECT w.id, w.user_id, ROW_NUMBER() OVER (
        PARTITION BY w.user_id ORDER BY (w.asked_at IS NULL), w.asked_at, w.created_at, w.doc_path, w.position, w.id
      ) AS place
      FROM wiki_questions w JOIN maps m ON m.id = w.map_id
      WHERE w.closed_at IS NULL AND w.answered_at IS NULL
        AND m.ask_wiki_questions AND m.wiki_questions_sent_at IS NOT NULL AND m.archived_at IS NULL AND m.github_repo_name IS NOT NULL
    ) r
    WHERE r.id = q.id AND q.asked_at IS NULL AND (r.user_id IS NULL OR r.place <= ${WIKI_QUESTIONS_PER_PERSON})
    RETURNING q.map_id
  `);
  return [...new Set((rows.rows as Array<{ map_id: string }>).map((r) => r.map_id))];
}

export async function insertQuestions(tx: Tx, rows: Array<typeof wikiQuestions.$inferInsert>): Promise<void> {
  if (rows.length > 0) await tx.insert(wikiQuestions).values(rows);
}

export async function updateQuestion(tx: Tx, id: string, set: Partial<typeof wikiQuestions.$inferInsert>): Promise<void> {
  await tx.update(wikiQuestions).set(set).where(eq(wikiQuestions.id, id));
}

/** The first answer counts: false when there is one already, or the question is gone. */
export async function saveAnswer(tx: Tx, id: string, by: { userId: string; name: string }, answer: string, change: StoredAnswerChange): Promise<boolean> {
  const rows = await tx
    .update(wikiQuestions)
    .set({ answer, answeredBy: by.userId, answeredByName: by.name, answeredAt: new Date(), answeredQuestion: wikiQuestions.question, answerChange: change, returnedAt: null })
    .where(and(eq(wikiQuestions.id, id), open))
    .returning({ id: wikiQuestions.id });
  return rows.length > 0;
}

/**
 * The next state of the change `changeId`, when it is still the question's
 * change and in one of the states `from`. False: somebody was faster, or the
 * question is open again or gone.
 */
export async function moveChange(id: string, changeId: string, from: WikiAnswerChangeState[], next: StoredAnswerChange, set: { closedAt?: Date } = {}): Promise<boolean> {
  const rows = await db
    .update(wikiQuestions)
    .set({ answerChange: next, ...set })
    .where(
      and(
        eq(wikiQuestions.id, id),
        isNotNull(wikiQuestions.answeredAt),
        sql`${wikiQuestions.answerChange}->>'id' = ${changeId}`,
        inArray(sql`${wikiQuestions.answerChange}->>'state'`, from),
      ),
    )
    .returning({ id: wikiQuestions.id });
  return rows.length > 0;
}

/** The change of an answer that has none yet. */
export async function firstChange(id: string, next: StoredAnswerChange): Promise<boolean> {
  const rows = await db
    .update(wikiQuestions)
    .set({ answerChange: next })
    .where(and(eq(wikiQuestions.id, id), isNotNull(wikiQuestions.answeredAt), isNull(wikiQuestions.answerChange)))
    .returning({ id: wikiQuestions.id });
  return rows.length > 0;
}

/** What makes an answered question an open one again. The answer is kept beside it, with the wording it was given to. */
export function askAgain(row: WikiQuestionRow): Partial<typeof wikiQuestions.$inferInsert> {
  return {
    earlierAnswers: [...row.earlierAnswers, { question: row.answeredQuestion ?? row.question, text: row.answer ?? '', by: row.answeredByName, at: row.answeredAt!.toISOString() }],
    answer: null,
    answeredBy: null,
    answeredByName: null,
    answeredAt: null,
    answeredQuestion: null,
    answerChange: null,
    askedAt: null,
    notifiedAt: null,
  };
}

/** Answers since `since` whose change to the page waits for an editor. */
export async function answersToSettle(mapId: string, since: Date): Promise<WikiQuestionRow[]> {
  const rows = await db
    .select({ q: wikiQuestions })
    .from(wikiQuestions)
    .innerJoin(maps, eq(maps.id, wikiQuestions.mapId))
    .where(and(eq(wikiQuestions.mapId, mapId), gt(wikiQuestions.answeredAt, since), isNull(wikiQuestions.closedAt), inArray(sql`${wikiQuestions.answerChange}->>'state'`, ['ready', 'by_hand']), mapAsks));
  return rows.map((r) => r.q);
}

/** Open to anyone who can edit from now on, but not to who just said they can't answer. */
export async function saveDecline(tx: Tx, row: WikiQuestionRow, decline: WikiQuestionDecline): Promise<void> {
  await updateQuestion(tx, row.id, {
    declines: [...row.declines.filter((d) => d.userId !== decline.userId), decline],
    userId: null,
    why: null,
    askedAt: null,
    notifiedAt: null,
    returnedAt: new Date(),
  });
}

/** Sent off now, by one click; false when it was already. */
export async function markSent(tx: Tx, mapId: string): Promise<boolean> {
  const rows = await tx
    .update(maps)
    .set({ wikiQuestionsSentAt: new Date() })
    .where(and(eq(maps.id, mapId), isNull(maps.wikiQuestionsSentAt)))
    .returning({ id: maps.id });
  if (rows.length === 0) return false;
  // Asked before the map was switched off: they take their turn again.
  await tx.update(wikiQuestions).set({ askedAt: null }).where(and(eq(wikiQuestions.mapId, mapId), open));
  return true;
}

/** The person's digest had it. */
export async function markNotified(id: string): Promise<void> {
  await db.update(wikiQuestions).set({ notifiedAt: new Date() }).where(and(eq(wikiQuestions.id, id), isNull(wikiQuestions.notifiedAt)));
}
