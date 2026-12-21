/**
 * My page 2/7 against a real schema: the idea outcome note and its source
 * round-trip through dbNodeToCore, and getMapIncludingTrash hands the trash
 * to core `myIdeas`, so a trashed credited node reads as dropped.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());

import { eq } from 'drizzle-orm';
import { myIdeas } from '@mindblown/core';
import { db } from '../connection.js';
import { users, workspaces, maps, nodes } from '../schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { getMap, getMapIncludingTrash } from '../maps.js';

beforeEach(async () => {
  await truncateAll(db);
});

describe('My page 2/7 — Your ideas', () => {
  it('round-trips the note and lists the trash as dropped', async () => {
    const [rita] = await db.insert(users).values({ email: 'rita@example.com', name: 'Rita' }).returning();
    const [ws] = await db.insert(workspaces).values({ name: 'W', slug: `w-${Math.random()}`, ownerId: rita.id }).returning();
    const [map] = await db.insert(maps).values({ workspaceId: ws.id, name: 'Test map', createdBy: rita.id }).returning();
    const reportedBy = { kind: 'user', userId: rita.id };
    const [root] = await db.insert(nodes).values({ mapId: map.id, text: 'root', createdBy: rita.id }).returning();
    const [built] = await db
      .insert(nodes)
      .values({ mapId: map.id, parentId: root.id, text: 'Export', status: 'done', createdBy: rita.id, reportedBy, ideaOutcomeNote: 'CSV, not PDF.' })
      .returning();
    const [draft] = await db
      .insert(nodes)
      .values({ mapId: map.id, parentId: root.id, text: 'Import', status: 'done', createdBy: rita.id, reportedBy, ideaOutcomeNote: 'Draft.', ideaOutcomeNoteSource: 'ai' })
      .returning();
    const [gone] = await db
      .insert(nodes)
      .values({ mapId: map.id, parentId: root.id, text: 'Fax', createdBy: rita.id, reportedBy, deletedAt: new Date() })
      .returning();
    await db.update(nodes).set({ childrenOrder: [built.id, draft.id] }).where(eq(nodes.id, root.id));

    const live = await getMap(map.id);
    const liveBuilt = live!.nodes.find((n) => n.id === built.id)!;
    expect(liveBuilt).toMatchObject({ ideaOutcomeNote: 'CSV, not PDF.', ideaOutcomeNoteSource: null });
    expect(live!.nodes.find((n) => n.id === draft.id)).toMatchObject({ ideaOutcomeNote: 'Draft.', ideaOutcomeNoteSource: 'ai' });
    expect(live!.nodes.some((n) => n.id === gone.id)).toBe(false);

    const all = await getMapIncludingTrash(map.id);
    const rows = myIdeas(all!.nodes, rita.id, { statusWorkflow: all!.map.statusWorkflow, versions: [] });
    expect(Object.fromEntries(rows.map((r) => [r.text, r.state]))).toEqual({
      Export: 'built_differently',
      Import: 'built',
      Fax: 'dropped',
    });
  });
});
