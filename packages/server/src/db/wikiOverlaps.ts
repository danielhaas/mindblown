/**
 * Pages that cover the same subject: a product's last overlap check, the
 * groups it found with what a person decided, and which page is the main
 * page of which. Rules and access: services/wikiOverlaps.
 */
import { and, asc, eq, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import type { WikiPageRef } from '@mindblown/core';
import { db } from './connection.js';
import { wikiMainPages, wikiOverlapChecks, wikiOverlapGroups } from './schema.js';

export type OverlapCheck = typeof wikiOverlapChecks.$inferSelect;
export type OverlapGroup = typeof wikiOverlapGroups.$inferSelect;
export type MainPageRow = typeof wikiMainPages.$inferSelect;

/** A check that did not end in this time died with its server. */
const CHECK_MAX_MS = 60 * 60_000;
const BUSY_MS = 10 * 60_000;

// ── The check ─────────────────────────────────────────────────────

export async function getCheck(productId: string): Promise<OverlapCheck | null> {
  const [row] = await db.select().from(wikiOverlapChecks).where(eq(wikiOverlapChecks.productId, productId));
  if (!row) return null;
  if (row.status === 'running' && Date.now() - row.startedAt.getTime() > CHECK_MAX_MS) return { ...row, status: 'failed', error: 'The check was interrupted. Start it again.' };
  return row;
}

/** False while another one runs. */
export async function startCheck(productId: string, input: { leftOut: string[]; localOnly: boolean }): Promise<boolean> {
  const fresh = { status: 'running' as const, startedAt: new Date(), finishedAt: null, error: null, notAsked: 0, ...input };
  const rows = await db
    .insert(wikiOverlapChecks)
    .values({ productId, ...fresh })
    .onConflictDoUpdate({
      target: wikiOverlapChecks.productId,
      set: fresh,
      setWhere: or(sql`${wikiOverlapChecks.status} <> 'running'`, lt(wikiOverlapChecks.startedAt, new Date(Date.now() - CHECK_MAX_MS))),
    })
    .returning({ id: wikiOverlapChecks.productId });
  return rows.length > 0;
}

export async function finishCheck(productId: string, patch: { status: 'done' | 'failed'; error?: string; notAsked?: number }): Promise<void> {
  await db.update(wikiOverlapChecks).set({ ...patch, finishedAt: new Date() }).where(eq(wikiOverlapChecks.productId, productId));
}

// ── Groups ────────────────────────────────────────────────────────

export const listGroups = (productId: string): Promise<OverlapGroup[]> =>
  db.select().from(wikiOverlapGroups).where(eq(wikiOverlapGroups.productId, productId)).orderBy(asc(wikiOverlapGroups.createdAt), asc(wikiOverlapGroups.id));

/** What the check found, in place of the groups nobody has decided. */
export async function replaceOpenGroups(productId: string, groups: Array<Pick<OverlapGroup, 'pages' | 'about' | 'aboutFrom'>>): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.delete(wikiOverlapGroups).where(and(eq(wikiOverlapGroups.productId, productId), isNull(wikiOverlapGroups.decision)));
    // One by one in time: the list keeps the check's order.
    const at = Date.now();
    if (groups.length > 0) await tx.insert(wikiOverlapGroups).values(groups.map((g, i) => ({ ...g, productId, createdAt: new Date(at + i) })));
  });
}

type Decision = Pick<OverlapGroup, 'decision' | 'decidedBy' | 'webSession' | 'main' | 'changes' | 'sketches' | 'settled'>;

/** False when somebody decided it first, or a new check replaced it. */
export async function decideGroup(id: string, decision: Decision): Promise<boolean> {
  const rows = await db
    .update(wikiOverlapGroups)
    .set({ ...decision, decidedAt: new Date(), problem: null })
    .where(and(eq(wikiOverlapGroups.id, id), isNull(wikiOverlapGroups.decision)))
    .returning({ id: wikiOverlapGroups.id });
  return rows.length > 0;
}

/** Pages a person left out of a decision on others: remembered as "no overlap". */
export async function insertKept(productId: string, pages: WikiPageRef[], sketches: Record<string, number[]>, by: string): Promise<void> {
  await db.insert(wikiOverlapGroups).values({ productId, pages, sketches, decision: 'keep', decidedBy: by, decidedAt: new Date(), settled: true });
}

const unfinished = () => and(isNotNull(wikiOverlapGroups.decision), eq(wikiOverlapGroups.settled, false));

export async function unfinishedGroupIds(): Promise<string[]> {
  return (await db.select({ id: wikiOverlapGroups.id }).from(wikiOverlapGroups).where(unfinished())).map((r) => r.id);
}

/** The unfinished group, for one worker at a time; null when it is done, gone or taken. */
export async function claimGroup(id: string): Promise<OverlapGroup | null> {
  const now = new Date();
  const [row] = await db
    .update(wikiOverlapGroups)
    .set({ busyUntil: new Date(now.getTime() + BUSY_MS) })
    .where(and(eq(wikiOverlapGroups.id, id), unfinished(), or(isNull(wikiOverlapGroups.busyUntil), lt(wikiOverlapGroups.busyUntil, now))))
    .returning();
  return row ?? null;
}

export async function updateGroup(id: string, patch: Partial<OverlapGroup>): Promise<void> {
  await db.update(wikiOverlapGroups).set(patch).where(eq(wikiOverlapGroups.id, id));
}

/** `open` waits for a person again. The pages that did go live (`done`) keep this group: their link names it. */
export async function reopenGroup(g: OverlapGroup, r: { done: WikiPageRef[] | null; open: WikiPageRef[]; problem: string }): Promise<void> {
  const undecided = { pages: r.open, problem: r.problem };
  if (!r.done) return updateGroup(g.id, { ...undecided, decision: null, main: null, changes: [] });
  const { productId, about, aboutFrom } = g;
  await db.transaction(async (tx) => {
    await tx.update(wikiOverlapGroups).set({ pages: r.done!, settled: true }).where(eq(wikiOverlapGroups.id, g.id));
    await tx.insert(wikiOverlapGroups).values({ productId, about, aboutFrom, ...undecided });
  });
}

// ── Main pages ────────────────────────────────────────────────────

export async function mainPagesIn(mapIds: string[]): Promise<MainPageRow[]> {
  return mapIds.length === 0 ? [] : db.select().from(wikiMainPages).where(inArray(wikiMainPages.mapId, mapIds)).orderBy(asc(wikiMainPages.mapId), asc(wikiMainPages.docPath));
}

const isPage = (p: WikiPageRef) => and(eq(wikiMainPages.mapId, p.mapId), eq(wikiMainPages.docPath, p.path));

/** `main` is the main page of `covered`, and of the pages one of those was the main page of. */
export async function setMainPage(groupId: string, main: WikiPageRef, covered: WikiPageRef[]): Promise<void> {
  const target = { mainMapId: main.mapId, mainPath: main.path };
  await db.transaction(async (tx) => {
    await tx.delete(wikiMainPages).where(isPage(main));
    for (const c of covered) {
      await tx.update(wikiMainPages).set(target).where(and(eq(wikiMainPages.mainMapId, c.mapId), eq(wikiMainPages.mainPath, c.path)));
      await tx
        .insert(wikiMainPages)
        .values({ mapId: c.mapId, docPath: c.path, groupId, ...target })
        .onConflictDoUpdate({ target: [wikiMainPages.mapId, wikiMainPages.docPath], set: { groupId, ...target } });
    }
  });
}

/** `groupId`: only when that decision set it. */
export async function removeMainPage(page: WikiPageRef, groupId?: string): Promise<boolean> {
  return (await db.delete(wikiMainPages).where(and(isPage(page), groupId ? eq(wikiMainPages.groupId, groupId) : undefined)).returning({ path: wikiMainPages.docPath })).length > 0;
}
