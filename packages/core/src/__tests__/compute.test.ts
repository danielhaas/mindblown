import { describe, it, expect } from 'vitest';
import {
  computeEffort,
  computeProgress,
  computeHealth,
  computeIsBlocked,
  computeTree,
  leafHealth,
  datedHealthLeaves,
  worstLeafHealth,
} from '../compute.js';
import type { Node, NodeMap } from '../types.js';

// ── Test helpers ────────────────────────────────────────────────

function makeNode(overrides: Partial<Node> & { id: string }): Node {
  return {
    mapId: 'map-1',
    parentId: null,
    childrenIds: [],
    text: overrides.id,
    description: null,
    x: null,
    y: null,
    collapsed: false,
    effortEstimate: null,
    actualEffort: null,
    percentComplete: null,
    status: null,
    blockedReason: null,
    assigneeIds: [],
    priority: null,
    dueDate: null,
    startDate: null,
    tags: [],
    customFields: {},
    dependencies: [],
    versionId: null,
    cycleId: null,
    externalLinks: [],
    attachments: [],
    autoProgress: 'off',
    priorityRank: null,
    completedAt: null,
    startedAt: null,
    expectedDoneAt: null,
    requirementId: null,
    requirementPriority: null,
    requirementText: null,
    phaseId: null,
    verificationText: null,
    verificationUrl: null,
    verificationVideoUrl: null,
    verificationVideoPosterUrl: null,
    // Orchestration substrate (#111)
    claimedBySession: null,
    claimedAt: null,
    scopes: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    createdBy: 'user-1',
    reportedBy: null,
    approval: null,
    revision: 1,
    deletedAt: null,
    ...overrides,
  };
}

function toMap(nodes: Node[]): NodeMap {
  const map: NodeMap = new Map();
  for (const n of nodes) map.set(n.id, n);
  return map;
}

// ── Website Redesign example from the product vision ────────────
//
//   Website Redesign (root)
//   ├── Backend
//   │   ├── API Endpoints   effort=7, progress=0%
//   │   └── DB Migration    effort=5, progress=0%
//   └── Design
//       ├── Wireframes      effort=3, progress=100%
//       ├── Visual Design   effort=5, progress=80%
//       └── Design System   effort=4, progress=25%
//
// Expected:
//   Backend:   effort=12, progress=0%
//   Design:    effort=12, progress=(3*100 + 5*80 + 4*25)/12 = (300+400+100)/12 = 66.67%
//   Root:      effort=24, progress=(12*0 + 12*66.67)/24 = 800/24 = 33.33%

function buildWebsiteRedesign() {
  const apiEndpoints = makeNode({
    id: 'api-endpoints',
    parentId: 'backend',
    effortEstimate: 7,
    percentComplete: 0,
  });
  const dbMigration = makeNode({
    id: 'db-migration',
    parentId: 'backend',
    effortEstimate: 5,
    percentComplete: 0,
  });
  const wireframes = makeNode({
    id: 'wireframes',
    parentId: 'design',
    effortEstimate: 3,
    percentComplete: 100,
  });
  const visualDesign = makeNode({
    id: 'visual-design',
    parentId: 'design',
    effortEstimate: 5,
    percentComplete: 80,
  });
  const designSystem = makeNode({
    id: 'design-system',
    parentId: 'design',
    effortEstimate: 4,
    percentComplete: 25,
  });
  const backend = makeNode({
    id: 'backend',
    parentId: 'root',
    childrenIds: ['api-endpoints', 'db-migration'],
  });
  const design = makeNode({
    id: 'design',
    parentId: 'root',
    childrenIds: ['wireframes', 'visual-design', 'design-system'],
  });
  const root = makeNode({
    id: 'root',
    childrenIds: ['backend', 'design'],
  });

  const allNodes = [
    root,
    backend,
    design,
    apiEndpoints,
    dbMigration,
    wireframes,
    visualDesign,
    designSystem,
  ];
  const nodeMap = toMap(allNodes);

  return { root, backend, design, apiEndpoints, dbMigration, wireframes, visualDesign, designSystem, allNodes, nodeMap };
}

// ── Effort rollup tests ─────────────────────────────────────────

describe('computeEffort', () => {
  it('returns effortEstimate for leaf nodes', () => {
    const { apiEndpoints, nodeMap } = buildWebsiteRedesign();
    expect(computeEffort(apiEndpoints, nodeMap)).toBe(7);
  });

  it('returns 0 for unestimated leaf nodes (truthful effort, not weight)', () => {
    // computeEffort is the user-facing total — null estimate means 0 known
    // effort. The internal weighting that lets unestimated leaves still
    // participate in % complete lives in computeProgress (see test below).
    const node = makeNode({ id: 'leaf', effortEstimate: null });
    const nm = toMap([node]);
    expect(computeEffort(node, nm)).toBe(0);
  });

  it('parent effort ignores unestimated leaves', () => {
    // A subtree of mixed estimated / unestimated leaves rolls up only the
    // known effort. Parents do not silently inflate by 1-per-null leaf.
    const c1 = makeNode({ id: 'c1', parentId: 'p', effortEstimate: 4 });
    const c2 = makeNode({ id: 'c2', parentId: 'p', effortEstimate: null });
    const c3 = makeNode({ id: 'c3', parentId: 'p', effortEstimate: null });
    const parent = makeNode({ id: 'p', childrenIds: ['c1', 'c2', 'c3'] });
    const nm = toMap([parent, c1, c2, c3]);
    expect(computeEffort(parent, nm)).toBe(4);
  });

  it('sums children effort for parent nodes', () => {
    const { backend, design, nodeMap } = buildWebsiteRedesign();
    expect(computeEffort(backend, nodeMap)).toBe(12);
    expect(computeEffort(design, nodeMap)).toBe(12);
  });

  it('sums all descendants for root', () => {
    const { root, nodeMap } = buildWebsiteRedesign();
    expect(computeEffort(root, nodeMap)).toBe(24);
  });

});

// ── Progress rollup tests ───────────────────────────────────────

describe('computeProgress', () => {
  it('returns percentComplete for leaf nodes', () => {
    const { wireframes, nodeMap } = buildWebsiteRedesign();
    expect(computeProgress(wireframes, nodeMap)).toBe(100);
  });

  it('returns 0 for unset percentComplete', () => {
    const node = makeNode({ id: 'leaf', percentComplete: null });
    const nm = toMap([node]);
    expect(computeProgress(node, nm)).toBe(0);
  });

  it('computes weighted progress for Backend (all 0%)', () => {
    const { backend, nodeMap } = buildWebsiteRedesign();
    expect(computeProgress(backend, nodeMap)).toBe(0);
  });

  it('computes weighted progress for Design', () => {
    const { design, nodeMap } = buildWebsiteRedesign();
    // (3*100 + 5*80 + 4*25) / 12 = (300 + 400 + 100) / 12 = 66.666...
    const progress = computeProgress(design, nodeMap);
    expect(progress).toBeCloseTo(66.67, 1);
  });

  it('computes weighted progress for root (Website Redesign)', () => {
    const { root, nodeMap } = buildWebsiteRedesign();
    // Backend effort=12, progress=0%; Design effort=12, progress=66.67%
    // (12*0 + 12*66.67) / 24 = 33.33%
    const progress = computeProgress(root, nodeMap);
    expect(progress).toBeCloseTo(33.33, 1);
  });

  it('returns 0 when all children have explicit 0 effort', () => {
    const c1 = makeNode({ id: 'c1', parentId: 'p', effortEstimate: 0, percentComplete: 50 });
    const c2 = makeNode({ id: 'c2', parentId: 'p', effortEstimate: 0, percentComplete: 80 });
    const parent = makeNode({ id: 'p', childrenIds: ['c1', 'c2'] });
    const nm = toMap([parent, c1, c2]);
    expect(computeProgress(parent, nm)).toBe(0);
  });

  it('weights unestimated leaves with default 1 instead of dropping them', () => {
    const c1 = makeNode({ id: 'c1', parentId: 'p', effortEstimate: null, percentComplete: 0 });
    const c2 = makeNode({ id: 'c2', parentId: 'p', effortEstimate: null, percentComplete: 100 });
    const parent = makeNode({ id: 'p', childrenIds: ['c1', 'c2'] });
    const nm = toMap([parent, c1, c2]);
    expect(computeProgress(parent, nm)).toBe(50);
  });
});

// ── Health signal tests ─────────────────────────────────────────

describe('leafHealth', () => {
  it('returns on_track when no dueDate', () => {
    const node = makeNode({ id: 'a' });
    expect(leafHealth(node)).toBe('on_track');
  });

  it('returns behind when overdue and not complete', () => {
    const node = makeNode({
      id: 'a',
      dueDate: '2026-03-01T00:00:00Z',
      percentComplete: 50,
      createdAt: '2026-01-01T00:00:00Z',
    });
    const now = new Date('2026-04-01T00:00:00Z');
    expect(leafHealth(node, 0.2, now)).toBe('behind');
  });

  it('returns on_track when overdue but 100% complete', () => {
    const node = makeNode({
      id: 'a',
      dueDate: '2026-03-01T00:00:00Z',
      percentComplete: 100,
      createdAt: '2026-01-01T00:00:00Z',
    });
    const now = new Date('2026-04-01T00:00:00Z');
    expect(leafHealth(node, 0.2, now)).toBe('on_track');
  });

  it('returns at_risk when progress is 20%+ behind pace', () => {
    const node = makeNode({
      id: 'a',
      startDate: '2026-01-01T00:00:00Z',
      dueDate: '2026-03-01T00:00:00Z',
      percentComplete: 10,
      createdAt: '2026-01-01T00:00:00Z',
    });
    // 50% of time elapsed (Jan 1 to Mar 1 = ~59 days; Feb 1 = ~31 days elapsed ~ 52%)
    // Progress = 10% → ratio diff = 0.52 - 0.10 = 0.42 > 0.2
    const now = new Date('2026-02-01T00:00:00Z');
    expect(leafHealth(node, 0.2, now)).toBe('at_risk');
  });

  it('returns on_track when progress is keeping pace', () => {
    const node = makeNode({
      id: 'a',
      startDate: '2026-01-01T00:00:00Z',
      dueDate: '2026-03-01T00:00:00Z',
      percentComplete: 50,
      createdAt: '2026-01-01T00:00:00Z',
    });
    // ~52% elapsed, 50% progress → diff ~0.02, under 0.2 threshold
    const now = new Date('2026-02-01T00:00:00Z');
    expect(leafHealth(node, 0.2, now)).toBe('on_track');
  });
});

describe('computeHealth (propagation)', () => {
  it('propagates worst-child-wins: behind child makes parent behind', () => {
    const now = new Date('2026-04-01T00:00:00Z');
    const c1 = makeNode({
      id: 'c1',
      parentId: 'p',
      // on_track: no due date
    });
    const c2 = makeNode({
      id: 'c2',
      parentId: 'p',
      dueDate: '2026-03-01T00:00:00Z',
      percentComplete: 50,
      // overdue → behind
    });
    const parent = makeNode({ id: 'p', childrenIds: ['c1', 'c2'] });
    const nm = toMap([parent, c1, c2]);

    expect(computeHealth(parent, nm, 0.2, now)).toBe('behind');
  });

  it('propagates at_risk when no behind children', () => {
    const now = new Date('2026-02-01T00:00:00Z');
    const c1 = makeNode({
      id: 'c1',
      parentId: 'p',
      // on_track
    });
    const c2 = makeNode({
      id: 'c2',
      parentId: 'p',
      startDate: '2026-01-01T00:00:00Z',
      dueDate: '2026-03-01T00:00:00Z',
      percentComplete: 10,
      createdAt: '2026-01-01T00:00:00Z',
      // at_risk
    });
    const parent = makeNode({ id: 'p', childrenIds: ['c1', 'c2'] });
    const nm = toMap([parent, c1, c2]);

    expect(computeHealth(parent, nm, 0.2, now)).toBe('at_risk');
  });

  it('returns on_track when all children are on_track', () => {
    const c1 = makeNode({ id: 'c1', parentId: 'p' });
    const c2 = makeNode({ id: 'c2', parentId: 'p' });
    const parent = makeNode({ id: 'p', childrenIds: ['c1', 'c2'] });
    const nm = toMap([parent, c1, c2]);

    expect(computeHealth(parent, nm)).toBe('on_track');
  });
});

// ── computeTree (full integration) ──────────────────────────────

describe('computeTree', () => {
  it('computes all values for the Website Redesign example', () => {
    const { allNodes } = buildWebsiteRedesign();
    const result = computeTree(allNodes);

    // Root
    const rootVals = result.get('root')!;
    expect(rootVals.computedEffort).toBe(24);
    expect(rootVals.computedProgress).toBeCloseTo(33.33, 1);
    expect(rootVals.healthSignal).toBe('on_track'); // no due dates set

    // Backend
    const backendVals = result.get('backend')!;
    expect(backendVals.computedEffort).toBe(12);
    expect(backendVals.computedProgress).toBe(0);

    // Design
    const designVals = result.get('design')!;
    expect(designVals.computedEffort).toBe(12);
    expect(designVals.computedProgress).toBeCloseTo(66.67, 1);

    // Leaves
    expect(result.get('api-endpoints')!.computedEffort).toBe(7);
    expect(result.get('api-endpoints')!.computedProgress).toBe(0);
    expect(result.get('wireframes')!.computedProgress).toBe(100);
  });

  it('returns a result for every input node', () => {
    const { allNodes } = buildWebsiteRedesign();
    const result = computeTree(allNodes);
    expect(result.size).toBe(allNodes.length);
  });
});

// ── computeIsBlocked ───────────────────────────────────────────

describe('computeIsBlocked', () => {
  it('flags a leaf with blockedReason as manually blocked', () => {
    const a = makeNode({ id: 'a', blockedReason: 'waiting on legal' });
    const map = toMap([a]);
    const result = computeIsBlocked(a, map);
    expect(result.isBlocked).toBe(true);
    expect(result.blockedBy.manual).toBe(true);
    expect(result.blockedBy.predecessorIds).toEqual([]);
  });

  it('flags a leaf with an incomplete FS predecessor as derived-blocked', () => {
    const upstream = makeNode({ id: 'upstream', percentComplete: 50 });
    const downstream = makeNode({
      id: 'downstream',
      dependencies: [{ targetNodeId: 'upstream', type: 'FS', lag: 0 }],
    });
    const map = toMap([upstream, downstream]);
    const result = computeIsBlocked(downstream, map);
    expect(result.isBlocked).toBe(true);
    expect(result.blockedBy.manual).toBe(false);
    expect(result.blockedBy.predecessorIds).toEqual(['upstream']);
  });

  it('does NOT flag a leaf whose FS predecessor is 100% complete', () => {
    const upstream = makeNode({ id: 'upstream', percentComplete: 100 });
    const downstream = makeNode({
      id: 'downstream',
      dependencies: [{ targetNodeId: 'upstream', type: 'FS', lag: 0 }],
    });
    const map = toMap([upstream, downstream]);
    const result = computeIsBlocked(downstream, map);
    expect(result.isBlocked).toBe(false);
    expect(result.blockedBy.predecessorIds).toEqual([]);
  });

  it('ignores non-FS dependency types (SS, FF, SF)', () => {
    const upstream = makeNode({ id: 'upstream', percentComplete: 0 });
    const downstream = makeNode({
      id: 'downstream',
      dependencies: [
        { targetNodeId: 'upstream', type: 'SS', lag: 0 },
        { targetNodeId: 'upstream', type: 'FF', lag: 0 },
        { targetNodeId: 'upstream', type: 'SF', lag: 0 },
      ],
    });
    const map = toMap([upstream, downstream]);
    const result = computeIsBlocked(downstream, map);
    expect(result.isBlocked).toBe(false);
    expect(result.blockedBy.predecessorIds).toEqual([]);
  });

  it('rolls up: a parent is blocked when any descendant leaf is blocked', () => {
    const blockedLeaf = makeNode({
      id: 'blocked-leaf',
      parentId: 'parent',
      blockedReason: 'vendor SLA',
    });
    const okLeaf = makeNode({ id: 'ok-leaf', parentId: 'parent' });
    const parent = makeNode({
      id: 'parent',
      childrenIds: ['blocked-leaf', 'ok-leaf'],
    });
    const map = toMap([parent, blockedLeaf, okLeaf]);

    const parentResult = computeIsBlocked(parent, map);
    expect(parentResult.isBlocked).toBe(true);
    expect(parentResult.blockedBy.blockedDescendantCount).toBe(1);
    expect(parentResult.blockedBy.manual).toBe(false);

    const okResult = computeIsBlocked(okLeaf, map);
    expect(okResult.isBlocked).toBe(false);
  });

  it('worstLeafHealth of the dated leaves is computeHealth, at any time and inside or outside a parked branch', () => {
    const dates = { createdAt: '2030-01-01T00:00:00Z', dueDate: '2030-01-11' };
    const nodes = [
      makeNode({ id: 'root', childrenIds: ['a', 'shelf', 'undated', 'gone'] }),
      makeNode({ id: 'a', ...dates, percentComplete: 50 }),
      makeNode({ id: 'undated' }),
      makeNode({ id: 'shelf', parked: true, childrenIds: ['b'] }),
      makeNode({ id: 'b', ...dates, dueDate: '2030-01-03' }),
    ];
    const map = toMap(nodes);
    const healthOn = (id: string, day: string) => {
      const node = map.get(id)!;
      const now = new Date(day);
      const health = worstLeafHealth(datedHealthLeaves(node, map), 0.2, now);
      expect(health).toBe(computeHealth(node, map, 0.2, now));
      return health;
    };
    expect(['2030-01-05', '2030-01-10', '2030-01-12'].map((d) => healthOn('root', d))).toEqual(['on_track', 'at_risk', 'behind']);
    expect(healthOn('shelf', '2030-01-05')).toBe('behind');
    expect(healthOn('undated', '2030-01-12')).toBe('on_track');
  });

  it('computeTree attaches isBlocked + blockedBy to every node', () => {
    const blocked = makeNode({ id: 'blocked', blockedReason: 'review pending' });
    const free = makeNode({ id: 'free' });
    const result = computeTree([blocked, free]);
    expect(result.get('blocked')!.isBlocked).toBe(true);
    expect(result.get('blocked')!.blockedBy.manual).toBe(true);
    expect(result.get('free')!.isBlocked).toBe(false);
    expect(result.get('free')!.blockedBy).toEqual({
      manual: false,
      predecessorIds: [],
      blockedDescendantCount: 0,
    });
  });
});
