/**
 * Products 5/7 — a dependency on a ticket in another map of the product.
 * get_map lists it as "<map name>: <ticket text>" with the map's id, so an
 * agent can open it; for a map the caller cannot view the server sends no
 * name or text, and the line says "a ticket in another map".
 */

import { describe, it, expect } from 'vitest';
import { getMapTool } from '../tools/map.js';
import type { ToolBackend } from '../backend.js';
import type { MapDetail, NodeWithComputed } from '../types.js';

function stubNode(overrides: Partial<NodeWithComputed> = {}): NodeWithComputed {
  return {
    id: 'n',
    mapId: 'm1',
    parentId: null,
    childrenIds: [],
    text: 'stub',
    description: null,
    effortEstimate: null,
    actualEffort: null,
    percentComplete: null,
    status: null,
    assigneeIds: [],
    priority: null,
    dueDate: null,
    startDate: null,
    tags: [],
    dependencies: [],
    versionId: null,
    cycleId: null,
    externalLinks: [],
    attachments: [],
    collapsed: false,
    createdAt: '2026-06-10T10:00:00Z',
    updatedAt: '2026-06-10T10:00:00Z',
    claimedBySession: null,
    claimedAt: null,
    computedEffort: 0,
    computedProgress: 0,
    healthSignal: 'on_track',
    ...overrides,
  } as NodeWithComputed;
}

function detailWith(nodes: NodeWithComputed[]): MapDetail {
  return {
    map: {
      id: 'm1',
      workspaceId: 'ws1',
      name: 'Test Map',
      description: null,
      rootNodeId: 'root',
      effortUnit: 'hours',
      healthThreshold: 0.2,
      computedProgress: 0,
      healthSignal: 'on_track',
      createdAt: '2026-06-10T10:00:00Z',
      updatedAt: '2026-06-10T10:00:00Z',
      statusWorkflow: [],
      baselines: [],
      wipLimit: null,
    },
    nodes,
  };
}

const root = stubNode({ id: 'root', text: 'Root', childrenIds: ['a1', 'a2'] });
const a1 = stubNode({ id: 'a1', parentId: 'root', text: 'Ship the API client', dependencies: [{ targetNodeId: 'b1', type: 'FS', lag: 0 }] });
const a2 = stubNode({ id: 'a2', parentId: 'root', text: 'Wire the secret store', dependencies: [{ targetNodeId: 'x9', type: 'FS', lag: 0 }] });

function backendWith(data: MapDetail): ToolBackend {
  return { getMap: async () => data } as unknown as ToolBackend;
}

describe('get_map — dependencies in another map of the product', () => {
  const data: MapDetail = {
    ...detailWith([root, a1, a2]),
    foreignPredecessors: [
      { id: 'b1', mapId: 'map-b', mapName: 'Backend', text: 'Publish the v2 endpoint', done: false },
      { id: 'x9', mapId: null, mapName: null, text: null, done: false },
    ],
  };

  it('names the other map and the ticket, with the map id', async () => {
    const out = await getMapTool.handler(backendWith(data), { mapId: 'm1' } as never);
    const line = out.split('\n').find((l) => l.includes('Ship the API client'))!;
    expect(line).toContain('deps: → Backend: Publish the v2 endpoint (map map-b) (FS)');
  });

  it('a map the caller cannot view reads "a ticket in another map", no text', async () => {
    const out = await getMapTool.handler(backendWith(data), { mapId: 'm1' } as never);
    const line = out.split('\n').find((l) => l.includes('Wire the secret store'))!;
    expect(line).toContain('deps: → a ticket in another map (FS)');
  });

  it('a filtered get_map keeps the names', async () => {
    const out = await getMapTool.handler(backendWith(data), { mapId: 'm1', tag: 'none' } as never);
    expect(out).toContain('[Filtered: tag=none]');
    const tagged: MapDetail = { ...data, nodes: [root, { ...a1, tags: ['api'] }, a2] };
    const filtered = await getMapTool.handler(backendWith(tagged), { mapId: 'm1', tag: 'api' } as never);
    expect(filtered).toContain('Backend: Publish the v2 endpoint (map map-b)');
  });
});
