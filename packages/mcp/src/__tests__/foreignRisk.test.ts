/** risk_scan "behind elsewhere" (Products 6/7). */
import { describe, it, expect } from 'vitest';
import { behindElsewhere } from '../foreignRisk.js';

const n = (id: string, childrenIds: string[] = [], percentComplete: number | null = null) => ({ id, childrenIds, percentComplete });
const pred = (over: Partial<Parameters<typeof behindElsewhere>[2][number]> = {}) => ({
  nodeId: 'B1',
  mapId: 'mB',
  mapName: 'Backend',
  text: 'Publish v2',
  done: false,
  start: '2030-01-07',
  end: '2030-01-16',
  behind: true,
  dependents: [{ nodeId: 'A1', type: 'FS', lag: 0 }],
  ...over,
});

describe('behindElsewhere', () => {
  const nodes = [n('P', ['A1', 'A2']), n('A1'), n('A2', [], 100), n('A3')];
  const leaves = nodes.filter((x) => x.childrenIds.length === 0);

  it('flags the open dependent of a behind predecessor, naming the other map', () => {
    expect(behindElsewhere(leaves, nodes, [pred()])).toEqual([{ node: leaves[0], on: 'Backend: "Publish v2"', end: '2030-01-16' }]);
  });

  it('ignores a predecessor on track', () => {
    expect(behindElsewhere(leaves, nodes, [pred({ behind: false })])).toEqual([]);
  });

  it('a parent dependency flags the open leaves under it; a hidden map is not named', () => {
    const out = behindElsewhere(leaves, nodes, [pred({ mapId: null, mapName: null, text: null, dependents: [{ nodeId: 'P', type: 'FS', lag: 0 }] })]);
    expect(out.map((b) => [b.node.id, b.on])).toEqual([['A1', 'a ticket in another map']]);
  });
});
