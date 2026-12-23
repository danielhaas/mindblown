/**
 * Docs written from questions (Showcase 15, services/askDocs.ts): one row
 * per "Add this to the docs" — the change, its PR, the second check, and
 * whether it merged on its own or waits for a person.
 *
 * A wiki edit that could not go live at once (source 'edit',
 * services/wikiEdits.ts) has a row too, for the merge retry, the Approvals
 * page and the page's "not live yet". It is nobody's question: `written`
 * keeps it out of the review, the mails and the per-reader limit.
 */
import { and, desc, eq, gte, inArray, ne } from 'drizzle-orm';
import { docSectionAnchor, type DocChange, type DocChangeCheck, type DocChangeStatus } from '@mindblown/core';
import { db } from './connection.js';
import { docChanges, users } from './schema.js';

type Row = typeof docChanges.$inferSelect;

const STATUSES: readonly DocChangeStatus[] = ['merged', 'merging', 'waiting', 'refused', 'closed'];

function toChange(r: Row, askedByName: string | null): DocChange {
  return {
    id: r.id,
    mapId: r.mapId,
    source: r.source === 'fill' || r.source === 'wrong' || r.source === 'proposal' || r.source === 'edit' ? r.source : 'ask',
    askedBy: r.askedBy ?? null,
    askedByName,
    topic: r.topic,
    path: r.path,
    heading: r.heading,
    anchor: docSectionAnchor(r.heading),
    created: r.created,
    section: r.section,
    replaced: r.replaced ?? null,
    sources: (r.sources ?? []) as string[],
    status: STATUSES.includes(r.status as DocChangeStatus) ? (r.status as DocChangeStatus) : 'waiting',
    check: (r.check ?? null) as DocChangeCheck | null,
    reasons: (r.reasons ?? []) as string[],
    pr: r.prNumber != null && r.prUrl ? { number: r.prNumber, url: r.prUrl } : null,
    branch: r.branch ?? null,
    mergeCommit: r.mergeCommit ?? null,
    revertPr: r.revertPrNumber != null && r.revertPrUrl ? { number: r.revertPrNumber, url: r.revertPrUrl } : null,
    revertReason: r.revertReason ?? null,
    revertedAt: r.revertedAt ? r.revertedAt.toISOString() : null,
    revertedBy: r.revertedBy ?? null,
    createdAt: r.createdAt.toISOString(),
    mergedAt: r.mergedAt ? r.mergedAt.toISOString() : null,
  };
}

/** Text MindBlown wrote, not a page a person or an agent saved whole. */
const written = () => ne(docChanges.source, 'edit');

const withName = () =>
  db.select({ row: docChanges, name: users.name }).from(docChanges).leftJoin(users, eq(users.id, docChanges.askedBy));

export interface NewDocChange {
  mapId: string;
  /** Default 'ask'. */
  source?: DocChange['source'];
  /** Null for a fill. */
  askedBy: string | null;
  topic: string;
  path: string;
  heading: string;
  created: boolean;
  section: string;
  /** source 'wrong': the paragraph `section` replaced. */
  replaced?: string | null;
  sources: string[];
  status: DocChangeStatus;
  check: DocChangeCheck | null;
  reasons: string[];
  prNumber?: number | null;
  prUrl?: string | null;
  branch?: string | null;
  headSha?: string | null;
  mergeCommit?: string | null;
  mergedAt?: Date | null;
}

export async function insertDocChange(input: NewDocChange): Promise<DocChange> {
  const [row] = await db.insert(docChanges).values(input).returning();
  return (await getDocChange(input.mapId, row.id))!;
}

export async function getDocChange(mapId: string, id: string): Promise<DocChange | null> {
  const [hit] = await withName().where(and(eq(docChanges.mapId, mapId), eq(docChanges.id, id)));
  return hit ? toChange(hit.row, hit.name ?? null) : null;
}

/** The head the PR was opened with — a merge retry pins to it. */
export async function headShaOf(id: string): Promise<string | null> {
  const [row] = await db.select({ headSha: docChanges.headSha }).from(docChanges).where(eq(docChanges.id, id));
  return row?.headSha ?? null;
}

export async function updateDocChange(
  id: string,
  patch: Partial<Pick<Row, 'status' | 'reasons' | 'mergeCommit' | 'mergedAt' | 'revertPrNumber' | 'revertPrUrl' | 'revertReason' | 'revertedBy' | 'revertedAt'>>,
): Promise<void> {
  await db.update(docChanges).set(patch).where(eq(docChanges.id, id));
}

/** The doc changes of one PR (a docs fill writes several pages in one). */
export async function listForPr(mapId: string, prNumber: number): Promise<Array<DocChange & { headSha: string | null }>> {
  const rows = await withName().where(and(eq(docChanges.mapId, mapId), eq(docChanges.prNumber, prNumber)));
  return rows.map((r) => ({ ...toChange(r.row, r.name ?? null), headSha: r.row.headSha ?? null }));
}

/** Drop a PR's rows that did not merge — a new push is checked again. */
export async function deleteUnmergedForPr(mapId: string, prNumber: number): Promise<void> {
  await db
    .delete(docChanges)
    .where(and(eq(docChanges.mapId, mapId), eq(docChanges.prNumber, prNumber), ne(docChanges.status, 'merged')));
}

/** A map's doc changes, newest first. */
export async function listDocChanges(mapId: string, opts: { statuses?: DocChangeStatus[]; limit?: number } = {}): Promise<DocChange[]> {
  const where = and(eq(docChanges.mapId, mapId), written(),opts.statuses ? inArray(docChanges.status, opts.statuses) : undefined);
  const rows = await withName().where(where).orderBy(desc(docChanges.createdAt)).limit(opts.limit ?? 100);
  return rows.map((r) => toChange(r.row, r.name ?? null));
}

/** How many doc changes this reader started on this map since `since` — the rate limit. */
export async function countByReaderSince(mapId: string, userId: string, since: Date): Promise<number> {
  const rows = await db
    .select({ id: docChanges.id })
    .from(docChanges)
    .where(and(eq(docChanges.mapId, mapId), written(),eq(docChanges.askedBy, userId), gte(docChanges.createdAt, since)));
  return rows.length;
}

/** Changes every guard cleared whose merge the forge has not done yet (checks still running) — retried. */
export async function listMerging(): Promise<DocChange[]> {
  const rows = await withName().where(eq(docChanges.status, 'merging'));
  return rows.map((r) => toChange(r.row, r.name ?? null));
}

/** Auto-merged doc changes on these maps since `since` — for the owners' daily mail. */
export async function mergedSince(mapIds: string[], since: Date): Promise<DocChange[]> {
  if (mapIds.length === 0) return [];
  const rows = await withName()
    .where(and(inArray(docChanges.mapId, mapIds), written(),eq(docChanges.status, 'merged'), gte(docChanges.mergedAt, since)))
    .orderBy(desc(docChanges.mergedAt));
  return rows.map((r) => toChange(r.row, r.name ?? null));
}

/** Doc changes on these maps whose PR waits for a person (the Approvals page), oldest first. */
export async function listWaiting(mapIds: string[]): Promise<DocChange[]> {
  if (mapIds.length === 0) return [];
  const rows = await withName()
    .where(and(inArray(docChanges.mapId, mapIds), eq(docChanges.status, 'waiting')))
    .orderBy(docChanges.createdAt);
  return rows.map((r) => toChange(r.row, r.name ?? null));
}

/** Wiki edits (of this map; default all) that are not live yet: waiting for a person, or for the forge to allow the merge. Oldest first. */
export async function listPendingEdits(mapId?: string): Promise<DocChange[]> {
  const rows = await withName()
    .where(and(mapId ? eq(docChanges.mapId, mapId) : undefined, eq(docChanges.source, 'edit'), inArray(docChanges.status, ['waiting', 'merging'])))
    .orderBy(docChanges.createdAt);
  return rows.map((r) => toChange(r.row, r.name ?? null));
}

/** Settle every open row of one PR (merged or closed by a person). */
export async function settlePr(
  mapId: string,
  prNumber: number,
  patch: { status: 'merged' | 'closed'; mergeCommit?: string | null; mergedAt?: Date | null },
): Promise<void> {
  await db
    .update(docChanges)
    .set(patch.status === 'merged' ? { ...patch, reasons: [] } : patch)
    .where(and(eq(docChanges.mapId, mapId), eq(docChanges.prNumber, prNumber), inArray(docChanges.status, ['waiting', 'merging'])));
}
