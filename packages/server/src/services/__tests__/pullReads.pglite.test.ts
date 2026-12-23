/**
 * What a pull reads. A fleet asks all day and mostly gets nothing, so the
 * decision loads no descriptions — except where one decides (a ticket with
 * no brief in its title or a linked issue) — and a map on hold or at its
 * cap is not loaded at all. The answers stay the same.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));

import { PgDialect } from 'drizzle-orm/pg-core';
import { db } from '../../db/connection.js';
import { fleets, maps, nodes, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { pullFleetTicket } from '../orchestration.js';

const doc = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] }] });

let userId = '';
let workspaceId = '';
let fleetId = '';

async function seedMap(name: string, over: Partial<typeof maps.$inferInsert> = {}) {
  const [map] = await db.insert(maps).values({ workspaceId, name, createdBy: userId, maxActiveClaims: 5, fleetId, ...over }).returning();
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: name, createdBy: userId }).returning({ id: nodes.id });
  const leaf = async (text: string, values: Partial<typeof nodes.$inferInsert> = {}) => {
    const [n] = await db
      .insert(nodes)
      .values({ mapId: map.id, parentId: root.id, text, createdBy: userId, status: 'todo', approval: { state: 'approved' }, createdAt: new Date('2026-01-01T00:00:00Z'), ...values })
      .returning({ id: nodes.id });
    return n.id;
  };
  return { id: map.id, leaf };
}

/** The pull, and the SELECTs on nodes it ran, in order. */
async function pull(...mapIds: string[]) {
  const spy = vi.spyOn(PgDialect.prototype, 'sqlToQuery');
  try {
    const result = await pullFleetTicket(fleetId, 'worker', { allowedMapIds: new Set(mapIds) });
    const reads = spy.mock.results.map((r) => (r.value as { sql: string }).sql).filter((s) => /^select .* from "nodes"/.test(s));
    return { result, reads };
  } finally {
    spy.mockRestore();
  }
}
const withDescriptions = (reads: string[]) => reads.filter((s) => s.includes('"description"'));
const wholeMap = (reads: string[]) => reads.filter((s) => s.includes('"children_order"'));

beforeEach(async () => {
  await truncateAll(db);
  const [u] = await db.insert(users).values({ email: 'a@example.com', name: 'A' }).returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: u.id }).returning();
  const [f] = await db.insert(fleets).values({ name: 'F', ownerId: u.id }).returning();
  userId = u.id;
  workspaceId = w.id;
  fleetId = f.id;
});

describe('what a fleet pull reads', () => {
  it('reads no description when nothing is ready', async () => {
    const map = await seedMap('M', { dispatchGate: ['type:bug'] });
    await map.leaf('Done', { status: 'done', tags: ['bug'], description: doc('long') });
    const held = await map.leaf('Held', { tags: ['bug', 'needs-human'], description: doc('long') });
    await map.leaf('Outside the gate', { description: doc('long') });

    const { result, reads } = await pull(map.id);
    expect(result).toMatchObject({ granted: false, reason: 'empty', gatedOut: { count: 1, unversioned: 1 } });
    expect(result.skipped).toEqual([{ id: held, text: 'Held', reason: 'human-only', tag: 'needs-human', mapId: map.id }]);
    expect(wholeMap(reads)).toHaveLength(1);
    expect(withDescriptions(reads)).toEqual([]);
  });

  it('a description alone is a brief: the ticket is granted with its full text', async () => {
    const map = await seedMap('M');
    const id = await map.leaf('Short title', { description: doc('Do the thing') });

    const { result } = await pull(map.id);
    expect(result).toMatchObject({ granted: true, skipped: [], ticket: { id, description: 'Do the thing' } });
  });

  it('a ticket briefed by its linked issue still hands out its description', async () => {
    const map = await seedMap('M');
    await map.leaf('Linked', { description: doc('From the issue'), externalLinks: [{ provider: 'github', externalId: 'o/r#1', url: 'https://x.invalid/1' }] });

    const { result } = await pull(map.id);
    expect(result.ticket?.description).toBe('From the issue');
  });

  it('a description without text is no brief: refused and tagged, as with none', async () => {
    const map = await seedMap('M');
    const blank = await map.leaf('Blank', { description: doc('  ') });
    const none = await map.leaf('None');

    const { result } = await pull(map.id);
    expect(result).toMatchObject({ granted: false, reason: 'empty' });
    expect(result.skipped.map((s) => [s.id, s.reason]).sort()).toEqual([[blank, 'needs-brief'], [none, 'needs-brief']].sort());
    for (const id of [blank, none]) {
      const [n] = await db.select({ tags: nodes.tags }).from(nodes).where(eq(nodes.id, id));
      expect(n.tags).toEqual(['needs-brief']);
    }
  });

  it('does not load a map on hold or at its cap; a claim that waits on its PR leaves the slot free', async () => {
    const hold = await seedMap('Hold', { maxActiveClaims: 0 });
    await hold.leaf('Ready', { description: doc('x') });
    const full = await seedMap('Full', { maxActiveClaims: 1 });
    const claimed = await full.leaf('Claimed', { status: 'in_progress', claimedBySession: 's' });
    const next = await full.leaf('Ready', { description: doc('x') });

    const { result, reads } = await pull(hold.id, full.id);
    expect(result).toMatchObject({ granted: false, reason: 'cap' });
    expect(result.maps).toEqual(expect.arrayContaining([
      { mapId: hold.id, name: 'Hold', reason: 'hold' },
      { mapId: full.id, name: 'Full', reason: 'cap' },
    ]));
    expect(wholeMap(reads)).toEqual([]);

    await db.update(nodes).set({ blockedReason: 'Fleet worker w: CI failed on PR #1' }).where(eq(nodes.id, claimed));
    expect((await pull(hold.id, full.id)).result).toMatchObject({ granted: true, ticket: { id: next } });
  });
});
