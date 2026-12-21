/**
 * My page 6/7 (services/myPageIdea): an idea typed in the one box becomes a
 * node under "Ideas", parked (later) and outside every version — even on a
 * map whose gate gives new nodes the active version — reported by the
 * person who typed it; and how long a question takes, measured from the
 * map's kept Asks. End to end on PGlite.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () =>
  (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
vi.mock('../../ai/embeddings.js', () => ({ scheduleEmbedNode: vi.fn() }));

import { IDEA_TAG } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { users, workspaces, maps, nodes, versions, readerAsks } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { addIdea, askTiming, MyPageIdeaError } from '../myPageIdea.js';
import { broadcast } from '../../ws.js';

async function seed() {
  const [owner] = await db.insert(users).values({ email: 'dan@example.com', name: 'Dan Haas' }).returning();
  const [giver] = await db.insert(users).values({ email: 'ida@example.com', name: 'Ida' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: owner.id }).returning();
  const [map] = await db.insert(maps).values({ workspaceId: ws.id, name: 'M', createdBy: owner.id }).returning();
  // The active version is in the gate: a node created without a version would land in it.
  const [v1] = await db.insert(versions).values({ workspaceId: ws.id, mapId: map.id, name: 'V1', status: 'active', sortOrder: 1 }).returning();
  await db.update(maps).set({ dispatchGate: [v1.id] }).where(eq(maps.id, map.id));
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: 'root', createdBy: owner.id }).returning();
  return { owner, giver, map, root, v1 };
}

const row = async (id: string) => (await db.select().from(nodes).where(eq(nodes.id, id)))[0];

describe('addIdea', () => {
  beforeEach(async () => {
    await truncateAll(db);
    vi.clearAllMocks();
  });

  it('files the idea under "Ideas": later (parked, no version), credited to the person who typed it', async () => {
    const { giver, map, root } = await seed();
    const out = await addIdea(map.id, giver.id, { text: '  Export the map as PDF\nWith the logo on top.  ' });
    expect(out.node.text).toBe('Export the map as PDF');

    const idea = await row(out.node.id);
    expect(idea.parked).toBe(true);
    expect(idea.versionId).toBeNull();
    expect(idea.reportedBy).toEqual({ kind: 'user', userId: giver.id });
    expect(idea.tags).toContain(IDEA_TAG);
    expect(String(idea.description)).toContain('With the logo on top.');

    const parent = await row(idea.parentId!);
    expect(parent.text).toBe('Ideas');
    expect(parent.parentId).toBe(root.id);
    expect(parent.parked).toBe(true);
    expect(parent.versionId).toBeNull();
    expect(broadcast).toHaveBeenCalledWith(map.id, expect.objectContaining({ type: 'node:created' }));

    // The next idea reuses the parent; a one-line idea has no description.
    const second = await addIdea(map.id, giver.id, { text: 'Dark mode' });
    const s = await row(second.node.id);
    expect(s.parentId).toBe(parent.id);
    expect(s.description).toBeNull();
  });

  it('refuses an empty or too long idea, and a map without a root', async () => {
    const { giver, map, root } = await seed();
    await expect(addIdea(map.id, giver.id, { text: '  ' })).rejects.toBeInstanceOf(MyPageIdeaError);
    await expect(addIdea(map.id, giver.id, { text: 'x'.repeat(4001) })).rejects.toMatchObject({ status: 400 });
    await db.delete(nodes).where(eq(nodes.id, root.id));
    await expect(addIdea(map.id, giver.id, { text: 'x' })).rejects.toMatchObject({ status: 409 });
  });
});

describe('askTiming', () => {
  beforeEach(async () => {
    await truncateAll(db);
  });

  const ask = (mapId: string, durationMs: number, provider: string, outcome = 'answered') =>
    db.insert(readerAsks).values({ mapId, question: 'q', outcome, durationMs, provider });

  it('none timed yet: null', async () => {
    const { map } = await seed();
    expect(await askTiming(map.id)).toEqual({ policy: 'any', typicalMs: null, samples: 0 });
  });

  it('the median of the answered Asks; on a local map only the local model\'s runs count', async () => {
    const { map } = await seed();
    await ask(map.id, 40_000, 'ollama');
    await ask(map.id, 60_000, 'ollama');
    await ask(map.id, 50_000, 'ollama');
    await ask(map.id, 4_000, 'anthropic');
    await ask(map.id, 900_000, 'ollama', 'error');
    expect(await askTiming(map.id)).toEqual({ policy: 'any', typicalMs: 45_000, samples: 4 });

    await db.update(maps).set({ aiPolicy: 'local' }).where(eq(maps.id, map.id));
    expect(await askTiming(map.id)).toEqual({ policy: 'local', typicalMs: 50_000, samples: 3 });
  });
});
