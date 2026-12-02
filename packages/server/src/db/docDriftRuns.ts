/**
 * The doc-drift sweep's runs (services/docDrift.ts): one row per run, so
 * the owner sees what was checked and what came of each doc and showcase section.
 */
import { desc, eq, inArray } from 'drizzle-orm';
import type { DocDriftRun } from '@mindblown/core';
import { db } from './connection.js';
import { docDriftRuns } from './schema.js';

type Row = typeof docDriftRuns.$inferSelect;

function toRun(r: Row): DocDriftRun {
  return {
    id: r.id,
    mapId: r.mapId,
    ranAt: r.ranAt.toISOString(),
    trigger: r.trigger === 'manual' ? 'manual' : 'schedule',
    provider: r.provider ?? null,
    docsTotal: r.docsTotal,
    docs: (r.docs ?? []) as DocDriftRun['docs'],
    showcase: (r.showcase ?? []) as DocDriftRun['showcase'],
    tokensUsed: r.tokensUsed,
    error: r.error ?? null,
  };
}

export async function saveRun(run: Omit<DocDriftRun, 'id' | 'mapName'>): Promise<DocDriftRun> {
  const [row] = await db
    .insert(docDriftRuns)
    .values({
      mapId: run.mapId,
      ranAt: new Date(run.ranAt),
      trigger: run.trigger,
      provider: run.provider,
      docsTotal: run.docsTotal,
      docs: run.docs,
      showcase: run.showcase,
      tokensUsed: run.tokensUsed,
      error: run.error,
    })
    .returning();
  return toRun(row);
}

/** The map's runs, newest first. */
export async function listRuns(mapId: string, limit = 20): Promise<DocDriftRun[]> {
  const rows = await db.select().from(docDriftRuns).where(eq(docDriftRuns.mapId, mapId)).orderBy(desc(docDriftRuns.ranAt)).limit(limit);
  return rows.map(toRun);
}

/** The newest run of each map (maps without one are absent). */
export async function latestRuns(mapIds: string[]): Promise<Map<string, DocDriftRun>> {
  const out = new Map<string, DocDriftRun>();
  if (mapIds.length === 0) return out;
  const rows = await db
    .selectDistinctOn([docDriftRuns.mapId])
    .from(docDriftRuns)
    .where(inArray(docDriftRuns.mapId, mapIds))
    .orderBy(docDriftRuns.mapId, desc(docDriftRuns.ranAt));
  for (const r of rows) out.set(r.mapId, toRun(r));
  return out;
}
