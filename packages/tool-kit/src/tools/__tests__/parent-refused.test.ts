/**
 * A parent the server refuses (missing, deleted, other map — 404
 * PARENT_NOT_FOUND / 400 PARENT_IN_OTHER_MAP) reaches the agent: create_node
 * and move_node fail with the server's message instead of answering
 * "Created node … under parent <fake id>"; bulk_create_nodes reports the
 * row FAILED and creates nothing under it, the valid rows as before.
 */
import { describe, it, expect } from 'vitest';
import { createNodeTool, moveNodeTool } from '../node.js';
import { bulkCreateNodesTool } from '../bulk.js';
import type { ToolBackend } from '../../backend.js';

const GOOD = 'good-parent';
const FAKE = 'fake-parent';
const refused = (id: string) => new Error(`Parent ${id} not found — no node has that id`);

function backend(): { b: ToolBackend; created: Array<{ parentId: string; text: string }> } {
  const created: Array<{ parentId: string; text: string }> = [];
  const b = {
    createNode: async (_mapId: string, parentId: string, text: string) => {
      if (parentId === FAKE) throw refused(parentId);
      created.push({ parentId, text });
      return { id: `id-${created.length}` };
    },
    moveNode: async (_mapId: string, nodeId: string, newParentId: string) => {
      if (newParentId === FAKE) throw refused(newParentId);
      return { id: nodeId, parentId: newParentId };
    },
  } as unknown as ToolBackend;
  return { b, created };
}

describe('create_node with a refused parent', () => {
  it('fails with the server message naming the id; nothing created', async () => {
    const { b, created } = backend();
    await expect(createNodeTool.handler(b, { mapId: 'm', parentId: FAKE, text: 'x' } as never)).rejects.toThrow(FAKE);
    expect(created).toEqual([]);
  });

  it('a valid parent creates as before', async () => {
    const { b } = backend();
    const out = await createNodeTool.handler(b, { mapId: 'm', parentId: GOOD, text: 'x', effortEstimate: 1 } as never);
    expect(out).toContain(`under parent ${GOOD}`);
  });
});

describe('bulk_create_nodes with a refused parent', () => {
  it('reports the row FAILED with the message; the valid rows are created', async () => {
    const { b, created } = backend();
    const out = await bulkCreateNodesTool.handler(b, {
      mapId: 'm',
      nodes: [
        { tempId: 'a', parentId: GOOD, text: 'ok' },
        { tempId: 'b', parentId: FAKE, text: 'orphan' },
        { parentId: 'a', text: 'child of ok' },
      ],
    } as never);
    expect(out).toContain('(2/3 created)');
    expect(out).toContain(`"orphan" FAILED — Parent ${FAKE} not found`);
    expect(created).toEqual([
      { parentId: GOOD, text: 'ok' },
      { parentId: 'id-1', text: 'child of ok' },
    ]);
  });
});

describe('move_node with a refused parent', () => {
  it('fails with the server message', async () => {
    const { b } = backend();
    await expect(moveNodeTool.handler(b, { mapId: 'm', nodeId: 'n', newParentId: FAKE } as never)).rejects.toThrow(FAKE);
  });

  it('a valid parent moves as before', async () => {
    const { b } = backend();
    await expect(moveNodeTool.handler(b, { mapId: 'm', nodeId: 'n', newParentId: GOOD } as never)).resolves.toContain(GOOD);
  });
});
