/**
 * Every path that sets a parent refuses one that is not a live node of the
 * node's map — before it writes. nodes.parent_id has no foreign key: on
 * 01.12.2026 create_node took a made-up parent id and saved an orphan no
 * view showed. Exercised with stub handles (phaseValidation pattern) that
 * answer the select chain from a queue and count writes.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  selects: [] as unknown[][],
  writes: [] as string[],
}));

function stub(): unknown {
  const chain = {
    from: () => chain,
    where: async () => h.selects.shift() ?? [],
  };
  const write = (kind: string) => () => {
    h.writes.push(kind);
    const w = { set: () => w, values: () => w, where: () => w, returning: async () => [] };
    return w;
  };
  return { select: () => chain, insert: write('insert'), update: write('update'), delete: write('delete') };
}

vi.mock('../connection.js', () => ({ db: stub() }));
vi.mock('../../sync/mapContext.js', () => ({ invalidateMapContext: vi.fn() }));
vi.mock('../../services/trustPolicy.js', () => ({ approvalForNewNode: async () => null }));

import { assertParentInMap, createNode, moveNode, reorderChildren, ParentValidationError } from '../nodes.js';
import type { DbHandle } from '../nodes.js';

const MAP = '11111111-1111-4111-8111-111111111111';
const OTHER_MAP = '22222222-2222-4222-8222-222222222222';
const PARENT = '33333333-3333-4333-8333-333333333333';
const NODE = '44444444-4444-4444-8444-444444444444';

const live = (over: Record<string, unknown> = {}) => ({ id: PARENT, mapId: MAP, deletedAt: null, childrenOrder: [], ...over });
const handle = stub() as DbHandle;

beforeEach(() => {
  h.selects = [];
  h.writes = [];
});

async function refusal(p: Promise<unknown>): Promise<ParentValidationError> {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(ParentValidationError);
  return err as ParentValidationError;
}

describe('assertParentInMap', () => {
  it('returns a live parent of the map', async () => {
    h.selects = [[live()]];
    await expect(assertParentInMap(handle, MAP, PARENT)).resolves.toMatchObject({ id: PARENT });
  });

  it('refuses a missing parent: 404 PARENT_NOT_FOUND naming the id', async () => {
    h.selects = [[]];
    const err = await refusal(assertParentInMap(handle, MAP, PARENT));
    expect([err.status, err.code]).toEqual([404, 'PARENT_NOT_FOUND']);
    expect(err.message).toContain(PARENT);
  });

  it('refuses a parent in the Trash: 404 PARENT_NOT_FOUND', async () => {
    h.selects = [[live({ deletedAt: new Date() })]];
    const err = await refusal(assertParentInMap(handle, MAP, PARENT));
    expect([err.status, err.code]).toEqual([404, 'PARENT_NOT_FOUND']);
    expect(err.message).toMatch(/deleted/);
  });

  it('refuses a parent in another map: 400 PARENT_IN_OTHER_MAP', async () => {
    h.selects = [[live({ mapId: OTHER_MAP })]];
    const err = await refusal(assertParentInMap(handle, MAP, PARENT));
    expect([err.status, err.code]).toEqual([400, 'PARENT_IN_OTHER_MAP']);
    expect(err.message).toContain(PARENT);
  });

  it('refuses a non-uuid id without asking the database', async () => {
    h.selects = [[live()]];
    const err = await refusal(assertParentInMap(handle, MAP, 'not-a-uuid'));
    expect(err.code).toBe('PARENT_NOT_FOUND');
    expect(h.selects).toHaveLength(1);
  });
});

describe('createNode', () => {
  it.each([
    ['missing', [], 'PARENT_NOT_FOUND'],
    ['deleted', [live({ deletedAt: new Date() })], 'PARENT_NOT_FOUND'],
    ['in another map', [live({ mapId: OTHER_MAP })], 'PARENT_IN_OTHER_MAP'],
  ])('a %s parent is refused and nothing is inserted', async (_label, row, code) => {
    h.selects = [row];
    const err = await refusal(createNode({ mapId: MAP, parentId: PARENT, text: 'x', createdBy: 'u' }, handle));
    expect(err.code).toBe(code);
    expect(h.writes).toEqual([]);
  });
});

describe('moveNode', () => {
  it.each([
    ['missing', [], 'PARENT_NOT_FOUND'],
    ['deleted', [live({ deletedAt: new Date() })], 'PARENT_NOT_FOUND'],
    ['in another map', [live({ mapId: OTHER_MAP })], 'PARENT_IN_OTHER_MAP'],
  ])('a %s new parent is refused and the node stays where it was', async (_label, row, code) => {
    h.selects = [[{ id: NODE, mapId: MAP, parentId: 'old', deletedAt: null }], row];
    const err = await refusal(moveNode(NODE, PARENT));
    expect(err.code).toBe(code);
    expect(h.writes).toEqual([]);
  });
});

describe('reorderChildren', () => {
  it('refuses a parent of another map', async () => {
    h.selects = [[live({ mapId: OTHER_MAP, childrenOrder: [NODE] })]];
    const err = await refusal(reorderChildren(MAP, PARENT, [NODE]));
    expect(err.code).toBe('PARENT_IN_OTHER_MAP');
    expect(h.writes).toEqual([]);
  });

  it('reorders the children of a parent in the map', async () => {
    h.selects = [[live({ childrenOrder: [NODE] })]];
    await expect(reorderChildren(MAP, PARENT, [NODE])).resolves.toBe(true);
    expect(h.writes).toEqual(['update']);
  });
});
