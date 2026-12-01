/**
 * updateNode stamps nodes.started_at the first time work starts (status
 * into an 'in_progress' category, or progress above 0), keeps it through
 * later ticks and done, and clears it when the node goes back to todo.
 * Kanban shows it on In-Progress cards.
 *
 * A stub handle answers every select with one row and captures the set()
 * handed to the UPDATE — that set is the claim under test.
 */

import { describe, it, expect, vi } from 'vitest';
import type { StatusDef } from '@mindblown/core';

vi.mock('../../services/trustPolicy.js', () => ({ approvalForNewNode: async () => null }));
import { createNode, updateNode, type CreateNodeInput, type DbHandle, type UpdateNodeInput } from '../nodes.js';
import { PARENT_ID, withLiveParent } from './liveParent.js';

const workflow: StatusDef[] = [
  { id: 'todo', name: 'Todo', category: 'todo', color: '#94a3b8', position: 0 },
  { id: 'wip', name: 'In Progress', category: 'in_progress', color: '#3b82f6', position: 1 },
  { id: 'done', name: 'Done', category: 'done', color: '#10b981', position: 2 },
];

async function setFor(
  input: UpdateNodeInput,
  current: { status: string | null; startedAt: Date | null; completedAt?: Date | null },
): Promise<Record<string, unknown>> {
  let set: Record<string, unknown> = {};
  const row = { mapId: 'm1', statusWorkflow: workflow, ...current };
  const handle = {
    select: () => ({
      from: () => ({
        where: async () => [row],
        innerJoin: () => ({ where: async () => [row] }),
      }),
    }),
    update: () => ({
      set: (s: Record<string, unknown>) => {
        set = s;
        return { where: () => ({ returning: async () => [{ id: 'n1', mapId: 'm1' }] }) };
      },
    }),
  } as unknown as DbHandle;
  await updateNode('n1', input, undefined, handle);
  return set;
}

describe('updateNode startedAt', () => {
  it('stamps on the move into an in_progress status', async () => {
    const set = await setFor({ status: 'wip' }, { status: 'todo', startedAt: null });
    expect(set.startedAt).toBeInstanceOf(Date);
  });

  it('stamps when progress goes above 0 (status auto-derives to in_progress)', async () => {
    const set = await setFor({ percentComplete: 20 }, { status: 'todo', startedAt: null });
    expect(set.status).toBe('wip');
    expect(set.startedAt).toBeInstanceOf(Date);
  });

  it('keeps the first start on later progress ticks and on done', async () => {
    const started = new Date('2026-10-01T08:00:00Z');
    expect(await setFor({ percentComplete: 60 }, { status: 'wip', startedAt: started })).not.toHaveProperty('startedAt');
    expect(await setFor({ status: 'done' }, { status: 'wip', startedAt: started })).not.toHaveProperty('startedAt');
  });

  it('clears when the node goes back to todo, by status or by progress 0', async () => {
    const started = new Date('2026-10-01T08:00:00Z');
    expect((await setFor({ status: 'todo' }, { status: 'wip', startedAt: started })).startedAt).toBeNull();
    expect((await setFor({ percentComplete: 0 }, { status: 'wip', startedAt: started })).startedAt).toBeNull();
  });

  it('progress 0 clears even when the status is already todo (no status change)', async () => {
    const started = new Date('2026-10-01T08:00:00Z');
    expect((await setFor({ percentComplete: 0 }, { status: 'todo', startedAt: started })).startedAt).toBeNull();
  });

  it('leaves it alone when neither status nor progress moves', async () => {
    expect(await setFor({ text: 'renamed' }, { status: 'wip', startedAt: null })).not.toHaveProperty('startedAt');
  });
});

describe('updateNode expectedDoneAt (the worker\'s ETA)', () => {
  const started = new Date('2026-10-01T08:00:00Z');

  it('is caller-set, as a Date; null clears it', async () => {
    const set = await setFor({ percentComplete: 20, expectedDoneAt: '2026-10-20T15:40:00+02:00' }, { status: 'todo', startedAt: null });
    expect(set.expectedDoneAt).toEqual(new Date('2026-10-20T13:40:00Z'));
    expect((await setFor({ expectedDoneAt: null }, { status: 'wip', startedAt: started })).expectedDoneAt).toBeNull();
  });

  it('is cleared with startedAt when the node goes back to todo; kept on ticks and done', async () => {
    expect((await setFor({ status: 'todo' }, { status: 'wip', startedAt: started })).expectedDoneAt).toBeNull();
    expect((await setFor({ percentComplete: 0 }, { status: 'wip', startedAt: started })).expectedDoneAt).toBeNull();
    expect(await setFor({ percentComplete: 60 }, { status: 'wip', startedAt: started })).not.toHaveProperty('expectedDoneAt');
    expect(await setFor({ status: 'done' }, { status: 'wip', startedAt: started })).not.toHaveProperty('expectedDoneAt');
  });

  it('is cleared when a done node is reopened, unless the reopen sets a new one', async () => {
    const done = { status: 'done', startedAt: started, completedAt: new Date('2026-10-02T08:00:00Z') };
    expect((await setFor({ status: 'wip' }, done)).expectedDoneAt).toBeNull();
    expect((await setFor({ percentComplete: 50 }, done)).expectedDoneAt).toBeNull();
    const set = await setFor({ status: 'wip', expectedDoneAt: '2026-10-21T08:00:00Z' }, done);
    expect(set.expectedDoneAt).toEqual(new Date('2026-10-21T08:00:00Z'));
  });

  it('a new ETA in the same call as the move to todo wins', async () => {
    const set = await setFor({ status: 'todo', expectedDoneAt: '2026-10-21T08:00:00Z' }, { status: 'wip', startedAt: started });
    expect(set.expectedDoneAt).toEqual(new Date('2026-10-21T08:00:00Z'));
  });
});

describe('createNode startedAt', () => {
  async function insertedFor(input: Partial<CreateNodeInput>): Promise<Record<string, unknown>> {
    let inserted: Record<string, unknown> = {};
    const handle = {
      insert: () => ({
        values: (v: Record<string, unknown>) => {
          inserted = v;
          return { returning: async () => [{ id: 'n-new', ...v }] };
        },
      }),
      // Map workflow lookup answers the workflow; no parent row.
      select: (cols?: Record<string, unknown>) => ({
        from: () => ({ where: async () => (cols && 'statusWorkflow' in cols ? [{ statusWorkflow: workflow }] : []) }),
      }),
    } as unknown as DbHandle;
    await createNode({ mapId: 'm1', parentId: PARENT_ID, text: 't', createdBy: 'u1', ...input }, withLiveParent(handle));
    return inserted;
  }

  it('a node created in flight starts now; a todo or done one does not', async () => {
    expect((await insertedFor({ status: 'In Progress' })).startedAt).toBeInstanceOf(Date);
    expect((await insertedFor({ percentComplete: 30 })).startedAt).toBeInstanceOf(Date);
    expect((await insertedFor({ status: 'todo' })).startedAt).toBeNull();
    expect((await insertedFor({ status: 'done', percentComplete: 100 })).startedAt).toBeNull();
    expect((await insertedFor({})).startedAt).toBeNull();
  });

  it('carries a caller-set ETA', async () => {
    expect((await insertedFor({ expectedDoneAt: '2026-10-20T13:40:00Z' })).expectedDoneAt).toEqual(new Date('2026-10-20T13:40:00Z'));
    expect((await insertedFor({})).expectedDoneAt).toBeNull();
  });
});
