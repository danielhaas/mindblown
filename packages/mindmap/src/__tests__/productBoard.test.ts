import { describe, it, expect } from 'vitest';
import type { Node, StatusDef } from '@mindblown/core';
import { boardWorkflow, breadcrumbIn, bucketProductCards, mapChipColor, productCategory, statusForCategory, DEFAULT_WORKFLOW } from '../productBoard.js';

const s = (id: string, name: string, category: StatusDef['category'], position: number): StatusDef => ({ id, name, category, color: '#000', position });

/** Map A: a review step; map B: different names for the same categories. */
const WF_A = [s('a-todo', 'Backlog', 'todo', 0), s('a-doing', 'Doing', 'in_progress', 1), s('a-review', 'Review', 'in_progress', 2), s('a-done', 'Shipped', 'done', 3)];
const WF_B = [s('b-done', 'Closed', 'done', 2), s('b-open', 'Open', 'todo', 0), s('b-wip', 'Working', 'in_progress', 1)];

const node = (id: string, extra: Partial<Node> = {}): Node =>
  ({ id, text: id, parentId: 'root', childrenIds: [], status: null, percentComplete: null, tags: [], approval: null, ...extra }) as Node;

describe('product board — columns by status category', () => {
  it('a card sits in its own status\'s category, whatever the map calls it', () => {
    expect(productCategory({ status: 'Review', percentComplete: null }, WF_A)).toBe('in_progress');
    expect(productCategory({ status: 'b-wip', percentComplete: null }, WF_B)).toBe('in_progress');
    expect(productCategory({ status: 'Closed', percentComplete: null }, WF_B)).toBe('done');
    expect(productCategory({ status: null, percentComplete: null }, WF_B)).toBeNull();
    expect(productCategory({ status: 'nope', percentComplete: 100 }, WF_A)).toBe('done');
  });

  it('a drop writes the category\'s first status of the card\'s own map, by position', () => {
    expect(statusForCategory(WF_A, 'in_progress')).toBe('Doing');
    expect(statusForCategory(WF_B, 'todo')).toBe('Open');
    expect(statusForCategory(WF_B, 'done')).toBe('Closed');
    expect(statusForCategory(WF_B, null)).toBeNull();
    // A map without a workflow uses the default one.
    expect(statusForCategory([], 'in_progress')).toBe('In Progress');
    expect(boardWorkflow(null)).toBe(DEFAULT_WORKFLOW);
    expect(boardWorkflow(WF_B).map((w) => w.id)).toEqual(['b-open', 'b-wip', 'b-done']);
  });
});

describe('bucketProductCards', () => {
  const mapA = {
    mapId: 'A',
    name: 'Web',
    workflow: WF_A,
    nodes: [
      node('root', { parentId: null, childrenIds: ['a1', 'a2'] }),
      node('a1', { status: 'Review' }),
      node('a2', { status: 'Backlog' }),
      node('a3', { status: 'cancelled' }),
      node('a4', { tags: ['proposal'] }),
    ],
  };
  const mapB = { mapId: 'B', name: 'API', workflow: WF_B, nodes: [node('b1', { status: 'Working' }), node('b2'), node('b3', { status: 'Closed' })] };

  it('puts both maps\' leaves on one board, each with its map; parents, cancelled and proposals stay off', () => {
    const b = bucketProductCards([mapA, mapB], null);
    const ids = (k: keyof typeof b) => b[k].map((c) => `${c.mapId}:${c.node.id}`);
    expect(ids('todo')).toEqual(['A:a2']);
    expect(ids('in_progress')).toEqual(['A:a1', 'B:b1']);
    expect(ids('done')).toEqual(['B:b3']);
    expect(ids('none')).toEqual(['B:b2']);
  });

  it('the map filter narrows to one map', () => {
    const b = bucketProductCards([mapA, mapB], 'B');
    expect([...b.none, ...b.todo, ...b.in_progress, ...b.done].every((c) => c.mapId === 'B')).toBe(true);
    expect(b.in_progress.map((c) => c.node.id)).toEqual(['b1']);
  });

  it('a map not given (the reader cannot view it) adds nothing', () => {
    const b = bucketProductCards([mapA], null);
    expect([...b.none, ...b.todo, ...b.in_progress, ...b.done].map((c) => c.mapId)).toEqual(['A', 'A']);
  });
});

describe('map chips', () => {
  it('a map keeps its colour', () => {
    expect(mapChipColor('df1d3294-09a1')).toEqual(mapChipColor('df1d3294-09a1'));
    const many = new Set(['m1', 'm2', 'm3', 'm4', 'm5', 'm6'].map((id) => mapChipColor(id).background));
    expect(many.size).toBeGreaterThan(1);
  });

  it('breadcrumb in another map leaves the root out', () => {
    const nodes = {
      r: node('r', { parentId: null }),
      p: node('p', { parentId: 'r', text: 'Checkout' }),
      c: node('c', { parentId: 'p' }),
    } as Record<string, Node>;
    expect(breadcrumbIn('c', nodes)).toBe('Checkout');
    expect(breadcrumbIn('p', nodes)).toBe('');
  });
});
