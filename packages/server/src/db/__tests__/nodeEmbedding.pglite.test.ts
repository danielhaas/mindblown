/**
 * Node reads leave the embedding out; nothing that uses or keeps it notices.
 * On PGlite: the core node is the same field for field, getMap does not ask
 * for the vectors, move / restore keep what is stored, and semantic search,
 * duplicate detection, backfill and re-embedding work on the real columns.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { eq, getTableColumns } from 'drizzle-orm';

vi.mock('../connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));

// A stand-in embedder: one axis per topic, so "similar" is decided by the words below.
const embed = vi.hoisted(() => vi.fn());
vi.mock('../../ai/client.js', async (original) => ({
  ...(await original<typeof import('../../ai/client.js')>()),
  aiEnabled: true,
  embedEnabled: true,
  embed,
}));
const AXES = [/print|pdf|paper/i, /login|password/i, /gantt|schedule/i];
const vector = (t: string) => AXES.map((a) => (a.test(t) ? 1 : 0.01));

import { db, pool } from '../connection.js';
import { cycles, mapPermissions, maps, nodeColumns, nodes, users, versions, workspaces } from '../schema.js';
import { dbNodeToCore } from '../helpers.js';
import { getMap, getMapIncludingTrash } from '../maps.js';
import { createNode, deleteNode, getNode, moveNode, moveSubtreeToMap, restoreNode, updateNode } from '../nodes.js';
import { backfillMapEmbeddings, embedNodeById, semanticSearch } from '../../ai/embeddings.js';
import { draftProposal } from '../../services/proposalIntake.js';
import type { CompletionOptions } from '../../ai/providers/types.js';
import { truncateAll } from '../../test/pgliteDb.js';

let owner = '';
let workspaceId = '';
let mapId = '';
let rootId = '';

async function seedMap(name: string) {
  const [map] = await db.insert(maps).values({ workspaceId, name, createdBy: owner }).returning();
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: name, createdBy: owner }).returning();
  await db.update(maps).set({ rootNodeId: root.id }).where(eq(maps.id, map.id));
  await db.insert(mapPermissions).values({ mapId: map.id, userId: owner, permission: 'admin' });
  return { mapId: map.id, rootId: root.id };
}

const add = async (text: string, parentId = rootId) => (await createNode({ mapId, parentId, text, createdBy: owner })).id;

/** What the table holds for the node's AI search data. */
async function stored(id: string) {
  const [row] = await db
    .select({ embedding: nodes.embedding, embeddingText: nodes.embeddingText, embeddingUpdatedAt: nodes.embeddingUpdatedAt })
    .from(nodes)
    .where(eq(nodes.id, id));
  return row;
}

beforeEach(async () => {
  await truncateAll(db);
  embed.mockReset();
  embed.mockImplementation(async (texts: string[]) => texts.map(vector));
  const [o] = await db.insert(users).values({ email: 'o@test.invalid', name: 'Owner' }).returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: o.id }).returning();
  owner = o.id;
  workspaceId = w.id;
  ({ mapId, rootId } = await seedMap('Map'));
});

/** A value for every column of nodes that differs from its default. */
function everyColumn(versionId: string, cycleId: string): typeof nodes.$inferInsert {
  const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const at = (day: number) => new Date(Date.UTC(2030, 0, day, 12));
  return {
    id: id(1), mapId, parentId: rootId, childrenOrder: [id(2)], text: 'Everything set',
    description: { type: 'doc', content: [] }, x: 1.5, y: 2.5, collapsed: true, effortEstimate: 3, estimateSource: 'ai',
    descriptionSource: 'ai', ideaOutcomeNote: 'note', ideaOutcomeNoteSource: 'ai', actualEffort: 4, percentComplete: 50,
    status: 'in_progress', blockedReason: 'waiting', blockedAt: at(1), blockerInfo: { kind: 'other' }, assigneeIds: [owner],
    priority: 'high', dueDate: '2030-02-01', startDate: '2030-01-01', tags: ['t'], customFields: { f: 1 },
    dependencies: [{ targetNodeId: id(3), type: 'finish_to_start', lag: 0 }], versionId, cycleId,
    externalLinks: [{ provider: 'github', externalId: 'o/r#1' }], attachments: [{ id: 'a' }], autoProgress: 'children', parked: true,
    createdAt: at(2), updatedAt: at(3), createdBy: owner, revision: 7,
    embedding: [0.1, 0.2], embeddingText: 'Everything set', embeddingUpdatedAt: at(4), deletedAt: at(5), priorityRank: 6,
    completedAt: at(6), startedAt: at(7), expectedDoneAt: at(8), leadTime: 9, requestedAt: '2030-01-05', waitingOn: 'someone',
    requirementId: 'R-1', requirementPriority: 'must', requirementText: 'req', verificationText: 'how', verificationUrl: 'https://x.invalid',
    verificationVideoUrl: 'https://x.invalid/v', verificationVideoPosterUrl: 'https://x.invalid/p', phaseId: 'p1',
    claimedBySession: 's', claimedAt: at(9), scopes: ['a/b'], scopesSource: 'ai', linkedPr: { number: 1 },
    reportedBy: { kind: 'user', userId: owner }, approval: { state: 'approved', merge: 'auto', by: owner, at: at(1).toISOString() },
  };
}

describe('the node without its embedding', () => {
  it('is the same core node, field for field, with every column set', async () => {
    const [version] = await db.insert(versions).values({ workspaceId, mapId, name: 'V1' }).returning();
    const [cycle] = await db.insert(cycles).values({ workspaceId, mapId, name: 'S1', startDate: '2030-01-01', endDate: '2030-01-14' }).returning();
    const values = everyColumn(version.id, cycle.id);
    // A new column must be added above, or this test would not cover it.
    expect(Object.keys(values).sort()).toEqual(Object.keys(getTableColumns(nodes)).sort());
    await db.insert(nodes).values(values);

    const [full] = await db.select().from(nodes).where(eq(nodes.id, values.id!));
    const [row] = await db.select(nodeColumns).from(nodes).where(eq(nodes.id, values.id!));
    expect(Object.entries(full).filter(([, v]) => v === null)).toEqual([]);
    expect(full.embedding).toEqual([0.1, 0.2]);

    const { embedding: _e, embeddingText: _t, ...rest } = full;
    expect(row).toEqual(rest);
    expect(dbNodeToCore(row)).toEqual(dbNodeToCore(full));
    expect((await getMapIncludingTrash(mapId))!.nodes.find((n) => n.id === values.id)).toEqual(dbNodeToCore(full));
  });

  it('getMap does not ask the database for the vectors', async () => {
    await add('Print the map');
    const query = vi.spyOn(pool as unknown as { query: (...a: unknown[]) => unknown }, 'query');
    await getMap(mapId);
    const sent = query.mock.calls.map((c) => String(c[0])).filter((q) => q.includes('from "nodes"'));
    query.mockRestore();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('"children_order"');
    expect(sent[0]).not.toMatch(/"embedding"|"embedding_text"/);
  });
});

describe('writes keep the stored embedding', () => {
  it('move, delete and restore, and a move to another map', async () => {
    const area = await add('Area');
    const id = await add('Print the map');
    await embedNodeById(id);
    const before = await stored(id);
    expect(before.embedding).toEqual(vector('print'));

    expect((await moveNode(id, area))!.parentId).toBe(area);
    expect(await stored(id)).toEqual(before);

    await deleteNode(id);
    expect(await getNode(id)).toBeNull();
    expect(await stored(id)).toEqual(before);
    await restoreNode(id);
    expect((await getNode(id))!.parentId).toBe(area);
    expect(await stored(id)).toEqual(before);

    const other = await seedMap('Other');
    const [moved] = await moveSubtreeToMap({
      rootId: id, fromMapId: mapId, toMapId: other.mapId, fromParentId: area, toParentId: other.rootId,
      moved: [{ id, externalLinks: [], dependencies: [], tags: [], linkedPr: null }], leftBehind: [],
    });
    expect(moved).toMatchObject({ id, mapId: other.mapId, parentId: other.rootId });
    expect(await stored(id)).toEqual(before);
    expect((await semanticSearch(other.mapId, 'on paper', 1)).map((m) => m.nodeId)).toEqual([id]);
  });
});

describe('what uses the embedding', () => {
  it('backfill embeds what is missing or changed and skips the rest', async () => {
    const id = await add('Print the map');
    await add('Reset my password');
    expect(await backfillMapEmbeddings(mapId)).toEqual({ embedded: 3, skipped: 0, total: 3 });
    expect(await backfillMapEmbeddings(mapId)).toEqual({ embedded: 0, skipped: 3, total: 3 });
    await updateNode(id, { text: 'Gantt colours' });
    expect(await backfillMapEmbeddings(mapId)).toEqual({ embedded: 1, skipped: 2, total: 3 });
    expect(await stored(id)).toMatchObject({ embedding: vector('gantt'), embeddingText: 'Gantt colours' });
  });

  it('semantic search ranks by the vectors, and a text edit re-embeds', async () => {
    const print = await add('Print the map');
    const login = await add('Reset my password');
    await backfillMapEmbeddings(mapId);
    expect((await semanticSearch(mapId, 'a paper copy'))[0]).toMatchObject({ nodeId: print, text: 'Print the map' });

    await updateNode(login, { text: 'Paper size' });
    await updateNode(print, { text: 'Gantt colours' });
    await embedNodeById(login);
    await embedNodeById(print);
    expect((await semanticSearch(mapId, 'a paper copy'))[0].nodeId).toBe(login);

    embed.mockClear();
    await embedNodeById(login); // text unchanged
    expect(embed).not.toHaveBeenCalled();
  });

  it('duplicate detection offers a ticket only the vectors can match', async () => {
    const id = await add('Print the map');
    await updateNode(id, { status: 'todo' });
    await backfillMapEmbeddings(mapId);
    const calls: CompletionOptions[] = [];
    const reply = { title: 'Paper copy', description: 'd', questions: [], tickets: [{ ref: 'T1', reason: 'same' }], pages: [] };
    const result = await draftProposal(mapId, owner, { kind: 'addition', text: 'I want paper handouts for board meetings' }, {
      pages: async () => [],
      provider: {
        name: 'anthropic', model: 'test',
        runTurn: () => { throw new Error('not used'); },
        complete: async (o) => { calls.push(o); return JSON.stringify(reply); },
      },
    });
    expect(calls).toHaveLength(1);
    expect(result).toMatchObject({ ai: true, tickets: [{ nodeId: id, title: 'Print the map' }] });
  });
});
