/**
 * Asks store — the collector's open set per fleet plus the answer state.
 * Keyed by fleet since #479: a row is (fleet, ask id, map) with map null
 * for a fleet-level ask.
 *
 * A push replaces the OPEN set of what it covers — one map's rows when it
 * came through /api/maps/:id/asks, the whole fleet when it came through
 * /api/fleets/:id/asks. Rows the collector no longer sends were resolved
 * elsewhere (ticket closed, node unparked by hand) and vanish; rows already
 * answered/deferred/delegated keep their state while the collector keeps
 * sending them and survive its disappearance for ANSWER_RETENTION_DAYS
 * (the digest of a round must not lose the rows the round itself
 * resolved). The collector is the truth for what is open; MindBlown is the
 * truth for what Dan answered.
 */
import { and, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { db } from './connection.js';
import { asks, asksPushes } from './schema.js';
import { isReplacedAnswer, REPLACED_BY_NAME, replacedAnswer, replacedAsks } from '@mindblown/core';
import type { Ask, AskAnswerInput, AskDocumentMeta, AskRow, AskStatus, AskWrite } from '@mindblown/core';

/** Answered rows outlive the question this long — long enough for a weekly digest. */
export const ANSWER_RETENTION_DAYS = 14;

/**
 * Which rows a read returns: one map's (the map route, `mapId`), or the
 * rows of the maps the reader can view plus — for a reader who sees the
 * whole fleet (`fleetLevel`) — the fleet-level rows. Those are the
 * orchestrator writing about all projects, like a tick's prose.
 */
export type AskScope = { fleetId: string; mapId: string } | { fleetId: string; visibleMapIds: string[]; fleetLevel: boolean };

/** One row: an ask id is unique per (fleet, map). */
export interface AskKey {
  fleetId: string;
  mapId: string | null;
  askId: string;
}

export interface AskListFilters {
  status?: AskStatus | 'all';
  hint?: string;
  answerer?: string;
  /** Rows answered at/after this ISO timestamp (answered/later/delegated only). */
  since?: string;
  limit?: number;
  /** Also the steps not due yet (Delegate 2/3, Ask.waitingFor) — for a list that folds them. */
  notYet?: boolean;
}

export interface AskPushResult {
  pushedAt: string;
  received: number;
  /** Open rows the collector stopped sending — resolved elsewhere. */
  removed: number;
  /** Rows that keep an answer state from an earlier round. */
  kept: number;
  /** Asks this push opened — new, a fleet worker's next question (reopensOnNewText), or a replaced one whose newer question vanished. */
  opened: Array<{ mapId: string | null; ask: Ask }>;
  /** Older open asks a newly opened one replaced (core askObsolete.ts): closed as obsolete by MindBlown. */
  replaced: Array<{ mapId: string | null; askId: string; row: AskRow }>;
}

export interface AskPushMeta {
  pushedAt: string;
  meta: AskDocumentMeta;
  /** Pushed to the fleet route — its meta counts every project's questions. */
  fleetWide: boolean;
  /** The map route it came through (its counts are that project's); null = fleet-wide. */
  mapId: string | null;
}

// `map|ask` — a uuid never contains `|`, so the first one splits the pair
// unambiguously whatever the ask id holds. (Postgres text can't carry NUL.)
const keyOf = (askId: string, mapId: string | null) => `${mapId ?? ''}|${askId}`;
const rowKeySql = sql`(coalesce(${asks.mapId}::text, '') || '|' || ${asks.askId})`;

function scopeWhere(scope: AskScope): SQL {
  if ('mapId' in scope) return and(eq(asks.fleetId, scope.fleetId), eq(asks.mapId, scope.mapId))!;
  const parts: SQL[] = [];
  if (scope.visibleMapIds.length > 0) parts.push(inArray(asks.mapId, scope.visibleMapIds));
  if (scope.fleetLevel) parts.push(isNull(asks.mapId));
  if (parts.length === 0) return sql`false`;
  return and(eq(asks.fleetId, scope.fleetId), or(...parts))!;
}

function keyWhere(k: AskKey): SQL {
  return and(eq(asks.fleetId, k.fleetId), k.mapId === null ? isNull(asks.mapId) : eq(asks.mapId, k.mapId), eq(asks.askId, k.askId))!;
}

/**
 * Does a changed question text under an answered id mean a new question?
 * Only for the fleet worker: it keeps one id per ticket (fleet-<node8>) and
 * pushes a question's text unchanged until the ticket moves on, so new text
 * is its next question — on 29.10.2026 #493's sat under Dan's answer from
 * 21.10 and never reached the card. Not for leidang-asks-collect: its text
 * changes under the same id every tick ("[idle Nh]", the source it ranks
 * first, a pane capture), and reopening would wipe a Later or an answer
 * the worker has not been handed yet.
 */
export function reopensOnNewText(a: Pick<Ask, 'sources'>): boolean {
  return (a.sources ?? []).includes('fleet-worker');
}

/** An open row no collector has pushed for this long is gone: its host stopped pushing. */
export const ASK_ORPHAN_MS = 30 * 60_000;

/** Which collector a push comes from: its sources, e.g. "fleet-worker@host-b". Null = unnamed. */
export function pusherOf(meta: AskDocumentMeta): string | null {
  const s = [...new Set((meta?.sources_read ?? []).filter((x) => typeof x === 'string' && x.trim()))].sort();
  return s.length > 0 ? s.join(',') : null;
}

/**
 * Replace the open set the push covers: `mapId` = one map's rows (every
 * item belongs to it), null = the whole fleet (each item's own map). A
 * fleet with workers on several hosts has a collector on each, and each
 * sends only its own questions: a push replaces the rows the same collector
 * (`meta.sources_read`) pushed, plus unnamed ones — another host's open
 * questions stay until that host stops sending them, or sends nothing for
 * ASK_ORPHAN_MS. A
 * fleet worker's new question under an answered id opens again
 * (reopensOnNewText); the same text pushed again stays answered.
 *
 * A newly opened ask replaces an older open ask of the same ticket (node or
 * forge number) from the same source — the fleet worker or the collector,
 * and the same collector (pushed_by): the older one is closed as an
 * Obsolete answer by MindBlown, «Replaced by a newer question — date»
 * (core replacedAsks). Only the ledger is written: the ticket's blocker is
 * the newer question's now, so nothing on the node or the forge changes.
 * A push without a name (no `meta.sources_read`) replaces nothing: it could
 * not tell its own rows from another host's. When the newer question
 * disappears from the collector's push while the replaced one is still
 * sent, the replaced one opens again (its first_seen_at kept).
 */
export async function replaceAsks(
  fleetId: string,
  mapId: string | null,
  items: Array<{ ask: Ask; mapId: string | null }>,
  meta: AskDocumentMeta,
): Promise<AskPushResult> {
  const now = new Date();
  const by = pusherOf(meta);
  return db.transaction(async (tx) => {
    const covered = mapId ? and(eq(asks.fleetId, fleetId), eq(asks.mapId, mapId)) : eq(asks.fleetId, fleetId);
    // This collector's rows (and unnamed ones); another collector's only once it stopped pushing them.
    const mine = by
      ? sql`(${asks.pushedBy} IS NULL OR ${asks.pushedBy} = ${by} OR ${asks.pushedAt} < ${new Date(now.getTime() - ASK_ORPHAN_MS).toISOString()}::timestamptz)`
      : sql`true`;
    const keys = items.map((i) => keyOf(i.ask.id, i.mapId));
    // Open rows the collector stopped sending were resolved elsewhere — gone.
    // Answered/deferred/delegated rows stay ANSWER_RETENTION_DAYS after the
    // answer even when the question vanished (the collector drops a question
    // the moment the node is unparked — i.e. right after the answer), so the
    // digest and the fold still show the round; then they are pruned.
    const notSent = keys.length > 0 ? sql`${rowKeySql} NOT IN ${keys}` : sql`true`;
    const gone = await tx
      .delete(asks)
      .where(
        and(
          covered,
          notSent,
          mine,
          sql`(${asks.status} = 'open' OR ${asks.answeredAt} IS NULL OR ${asks.answeredAt} < now() - make_interval(days => ${ANSWER_RETENTION_DAYS}))`,
        ),
      )
      .returning({ askId: asks.askId });
    const removed = gone.length;
    let kept = 0;
    const opened: AskPushResult['opened'] = [];
    for (const { ask: a, mapId: itemMap } of items) {
      const asked = sql`${asks.status} <> 'open' AND (${asks.payload}->>'question') IS DISTINCT FROM ${a.question ?? null}`;
      const reopen = (fresh: SQL, kept: unknown) => sql`CASE WHEN ${asked} THEN ${fresh} ELSE ${kept} END`;
      const [row] = await tx
        .insert(asks)
        .values({ fleetId, mapId: itemMap, askId: a.id, payload: a, pushedAt: now, firstSeenAt: now, pushedBy: by })
        .onConflictDoUpdate({
          target: [asks.fleetId, asks.askId, asks.mapId],
          set: reopensOnNewText(a)
            ? {
                payload: a,
                pushedAt: now,
                pushedBy: by,
                status: reopen(sql`'open'`, asks.status),
                answer: reopen(sql`NULL`, asks.answer),
                answeredBy: reopen(sql`NULL`, asks.answeredBy),
                answeredAt: reopen(sql`NULL`, asks.answeredAt),
                writes: reopen(sql`'[]'::jsonb`, asks.writes),
                workerPending: reopen(sql`false`, asks.workerPending),
                firstSeenAt: reopen(sql`${now.toISOString()}::timestamptz`, asks.firstSeenAt),
              }
            : { payload: a, pushedAt: now, pushedBy: by },
        })
        .returning({ status: asks.status, firstSeenAt: asks.firstSeenAt });
      if (row && row.status !== 'open') kept++;
      // first_seen_at is `now` exactly when the row was inserted or reopened by this push.
      else if (row && new Date(row.firstSeenAt).getTime() === now.getTime()) opened.push({ mapId: itemMap, ask: a });
    }
    // Fresh = opened by this push itself; a row reopened below is not newer than anything.
    const fresh = new Set(opened.map((o) => keyOf(o.ask.id, o.mapId)));
    if (by) {
      // A row a newer question replaced opens again once that question is no longer sent.
      const sent = new Set(keys);
      const closed = (
        await tx
          .select()
          .from(asks)
          .where(and(covered, eq(asks.pushedBy, by), eq(asks.status, 'answered'), eq(asks.answeredBy, REPLACED_BY_NAME)))
      ).map(toRow);
      for (const r of closed) {
        if (!isReplacedAnswer(r.answer)) continue;
        const m = r.mapId ?? null;
        if (!sent.has(keyOf(r.ask.id, m)) || sent.has(keyOf(r.answer!.replacedBy!, m))) continue;
        const [back] = await tx
          .update(asks)
          .set({ status: 'open', answer: null, answeredBy: null, answeredAt: null, writes: [], workerPending: false })
          .where(and(keyWhere({ fleetId, mapId: m, askId: r.ask.id }), eq(asks.status, 'answered'), eq(asks.answeredBy, REPLACED_BY_NAME)))
          .returning();
        if (!back) continue;
        kept--;
        opened.push({ mapId: m, ask: back.payload as Ask });
      }
    }
    const replaced: AskPushResult['replaced'] = [];
    // An unnamed push replaces nothing: it cannot tell its own rows from another host's.
    if (fresh.size > 0 && by) {
      const sameCollector = sql`(${asks.pushedBy} IS NULL OR ${asks.pushedBy} = ${by})`;
      const open = (await tx.select().from(asks).where(and(covered, sameCollector, eq(asks.status, 'open')))).map(toRow);
      const date = now.toISOString().slice(0, 10);
      for (const { older, newer } of replacedAsks(open, (r) => fresh.has(keyOf(r.ask.id, r.mapId ?? null)))) {
        const answer = replacedAnswer(newer.ask.id, date);
        const writes: AskWrite[] = [{ kind: 'ledger-only', target: older.ask.id, detail: `${answer.decision} (${newer.ask.id})`, done: true }];
        const k: AskKey = { fleetId, mapId: older.mapId ?? null, askId: older.ask.id };
        const [row] = await tx
          .update(asks)
          .set({ status: 'answered', answer, answeredBy: REPLACED_BY_NAME, answeredAt: now, writes, workerPending: false })
          .where(and(keyWhere(k), eq(asks.status, 'open')))
          .returning();
        if (row) replaced.push({ mapId: k.mapId, askId: k.askId, row: toRow(row) });
      }
    }
    // Reopened and replaced again by a question of this same push: only replaced.
    const closedAgain = new Set(replaced.map((r) => keyOf(r.askId, r.mapId)));
    const openedNow = opened.filter((o) => !closedAgain.has(keyOf(o.ask.id, o.mapId)));
    await tx
      .insert(asksPushes)
      .values({ fleetId, mapId, pushedAt: now, meta })
      .onConflictDoUpdate({ target: [asksPushes.fleetId, asksPushes.mapId], set: { pushedAt: now, meta } });
    return { pushedAt: now.toISOString(), received: items.length, removed, kept, opened: openedNow, replaced };
  });
}

/**
 * The newest push the scope may see: for a map, its own push or a
 * fleet-wide one; for the fleet, a fleet-wide push or one of a map the
 * reader can view — never another project's map-route push, whose meta
 * names its repo and counts its questions. A fleet-wide push's meta is
 * cut further by the caller for a reader who can't view every map.
 */
export async function getPushMeta(scope: AskScope): Promise<AskPushMeta | null> {
  const mine = 'mapId' in scope ? [scope.mapId] : scope.visibleMapIds;
  const maps = mine.length > 0 ? or(isNull(asksPushes.mapId), inArray(asksPushes.mapId, mine)) : isNull(asksPushes.mapId);
  const [row] = await db
    .select()
    .from(asksPushes)
    .where(and(eq(asksPushes.fleetId, scope.fleetId), maps))
    .orderBy(sql`${asksPushes.pushedAt} desc`)
    .limit(1);
  if (!row) return null;
  return { pushedAt: row.pushedAt.toISOString(), meta: row.meta as AskDocumentMeta, fleetWide: row.mapId === null, mapId: row.mapId };
}

export async function listAsks(scope: AskScope, f: AskListFilters = {}): Promise<AskRow[]> {
  const conds = [scopeWhere(scope)];
  const status = f.status ?? 'open';
  if (status !== 'all') conds.push(eq(asks.status, status));
  if (f.since) {
    const d = new Date(f.since);
    if (!Number.isNaN(d.getTime())) conds.push(gte(asks.answeredAt, d));
  }
  if (f.hint) conds.push(sql`${asks.payload}->>'hint' = ${f.hint}`);
  if (f.answerer) conds.push(sql`lower(${asks.payload}->>'answerer') = ${f.answerer.toLowerCase()}`);
  let q = db.select().from(asks).where(and(...conds)).$dynamic();
  if (f.limit && f.limit > 0) q = q.limit(f.limit);
  const rows = await q;
  return rows.map(toRow);
}

/**
 * The rows with this ask id in the scope — more than one only when two
 * projects' collectors reused an id and the scope spans both.
 */
export async function findAsks(scope: AskScope, askId: string): Promise<AskRow[]> {
  const rows = await db.select().from(asks).where(and(scopeWhere(scope), eq(asks.askId, askId)));
  return rows.map(toRow);
}

export async function getAsk(k: AskKey): Promise<AskRow | null> {
  const [row] = await db.select().from(asks).where(keyWhere(k));
  return row ? toRow(row) : null;
}

export interface AskAnswerPatch {
  status: AskStatus;
  answer: AskAnswerInput;
  answeredBy: string;
  answeredAt: Date;
  writes: AskWrite[];
  workerPending: boolean;
}

export async function setAnswer(k: AskKey, patch: AskAnswerPatch): Promise<AskRow | null> {
  const [row] = await db
    .update(asks)
    .set({
      status: patch.status,
      answer: patch.answer,
      answeredBy: patch.answeredBy,
      answeredAt: patch.answeredAt,
      writes: patch.writes,
      workerPending: patch.workerPending,
    })
    .where(keyWhere(k))
    .returning();
  return row ? toRow(row) : null;
}

/**
 * Record the answer to a row MindBlown derived itself (a stalled question
 * or a step, services/derivedAsks.ts): the row did not exist while it was open.
 * Same retention as a pushed row's answer; a fleet push never sends it,
 * so it is pruned ANSWER_RETENTION_DAYS after the answer.
 */
export async function recordAnswer(k: AskKey, ask: Ask, patch: AskAnswerPatch): Promise<AskRow> {
  const values = {
    status: patch.status,
    answer: patch.answer,
    answeredBy: patch.answeredBy,
    answeredAt: patch.answeredAt,
    writes: patch.writes,
    workerPending: patch.workerPending,
    payload: ask,
    pushedAt: patch.answeredAt,
  };
  const [row] = await db
    .insert(asks)
    .values({ fleetId: k.fleetId, mapId: k.mapId, askId: k.askId, firstSeenAt: patch.answeredAt, ...values })
    .onConflictDoUpdate({ target: [asks.fleetId, asks.askId, asks.mapId], set: values })
    .returning();
  return toRow(row);
}

/** Forget that a derived row was deferred or delegated: it is open again. An answer stays. */
export async function clearDeferral(k: AskKey): Promise<void> {
  await db.delete(asks).where(and(keyWhere(k), inArray(asks.status, ['later', 'delegated'])));
}

/**
 * The fleet acknowledges it delivered the worker notes (claudia-side
 * apply). `mapId` = only that map's rows (the map route); null = every row
 * of the fleet with these ids.
 */
export async function clearWorkerPending(fleetId: string, mapId: string | null, askIds: string[]): Promise<number> {
  if (askIds.length === 0) return 0;
  const scope = mapId ? and(eq(asks.fleetId, fleetId), eq(asks.mapId, mapId)) : eq(asks.fleetId, fleetId);
  const rows = await db
    .update(asks)
    .set({ workerPending: false })
    .where(and(scope, inArray(asks.askId, askIds)))
    .returning({ askId: asks.askId });
  return rows.length;
}

/** A stored row as core's AskRow. */
export function toAskRow(r: typeof asks.$inferSelect): AskRow {
  return toRow(r);
}

function toRow(r: typeof asks.$inferSelect): AskRow {
  return {
    ask: r.payload as Ask,
    mapId: r.mapId,
    status: r.status as AskStatus,
    pushedAt: r.pushedAt.toISOString(),
    firstSeenAt: r.firstSeenAt.toISOString(),
    answer: (r.answer as AskAnswerInput | null) ?? null,
    answeredBy: r.answeredBy,
    answeredAt: r.answeredAt ? r.answeredAt.toISOString() : null,
    writes: (r.writes as AskWrite[]) ?? [],
    workerPending: r.workerPending,
  };
}
