/**
 * Live blocks (Showcase 3/12) against one fixture map: the numbers are the
 * ones get_map (core computeTree) and fleet_journal (core
 * buildFleetJournal) give for the same map.
 */
import { describe, expect, it } from 'vitest';
import { buildFleetJournal, computeTree } from '@mindblown/core';
import type { JournalInput, Node, Version } from '@mindblown/core';
import { activeVersion, inProgress, liveStatus, openByArea, recentlyShipped, type LiveInput } from '../liveBlocks.js';
import { WORKFLOW } from './needsYouFixtures.js';

const NOW = new Date('2026-12-02T12:00:00Z');
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();

function node(id: string, parentId: string | null, extra: Partial<Node> = {}): Node {
  return {
    id,
    mapId: 'm1',
    parentId,
    childrenIds: [],
    text: id,
    status: 'todo',
    tags: [],
    externalLinks: [],
    blockedReason: null,
    priority: null,
    effortEstimate: null,
    percentComplete: null,
    dependencies: [],
    versionId: null,
    claimedBySession: null,
    claimedAt: null,
    completedAt: null,
    actualEffort: null,
    createdAt: daysAgo(60),
    createdBy: 'u1',
    ...extra,
  } as unknown as Node;
}

const NODES: Node[] = [
  node('root', null, { text: 'Shop', childrenIds: ['inbox', 'checkout', 'later', 'search'] }),
  node('inbox', 'root', { text: 'GitHub Inbox', childrenIds: ['i1'] }),
  node('i1', 'inbox', { text: 'Bug from an issue' }),
  node('checkout', 'root', { text: 'Checkout', versionId: 'v1', childrenIds: ['c1', 'c2', 'c3'] }),
  node('c1', 'checkout', { text: 'Card payments', effortEstimate: 2, percentComplete: 100, status: 'done', completedAt: daysAgo(2) }),
  node('c2', 'checkout', {
    text: 'Invoices',
    effortEstimate: 4,
    percentComplete: 50,
    status: 'doing',
    claimedBySession: 'njoerd:worker-3:default',
    claimedAt: daysAgo(1),
  }),
  node('c3', 'checkout', { text: 'Refunds' }),
  node('later', 'root', { text: 'Marketplace', parked: true, childrenIds: ['p1', 'p2'] }),
  node('p1', 'later', { text: 'Seller accounts', effortEstimate: 8 }),
  node('p2', 'later', { text: 'Seller payouts', status: 'done', percentComplete: 100 }),
  node('search', 'root', { text: 'Search', childrenIds: ['s1', 's2'] }),
  node('s1', 'search', { text: 'Full-text index', effortEstimate: 1 }),
  node('s2', 'search', { text: 'Filters', effortEstimate: 3, percentComplete: 100, status: 'done', completedAt: daysAgo(10) }),
];

const VERSION: Version = {
  id: 'v1',
  mapId: 'm1',
  name: 'V1',
  description: null,
  status: 'active',
  targetDate: null,
  sortOrder: 0,
  releasedAt: null,
  createdAt: daysAgo(60),
};

/** The map's journal over the last 30 days, as GET /api/maps/:id/fleet-journal assembles it. */
const JOURNAL = buildFleetJournal({
  window: { from: new Date(daysAgo(30)), to: NOW },
  ticks: [],
  events: [
    { eventType: 'node.claimed', nodeId: 'c1', userId: null, fieldName: null, oldValue: null, newValue: { session: 'sat2:worker-1:default', via: 'pull', fleetId: 'f1' }, createdAt: daysAgo(3) },
    { eventType: 'node.pr_merged', nodeId: 'c1', userId: null, fieldName: null, oldValue: null, newValue: { prNumber: 42, repo: 'o/shop', url: 'https://github.com/o/shop/pull/42' }, createdAt: daysAgo(2) },
    { eventType: 'node.claimed', nodeId: 'c2', userId: null, fieldName: null, oldValue: null, newValue: { session: 'njoerd:worker-3:default', via: 'pull', fleetId: 'f1' }, createdAt: daysAgo(1) },
  ],
  nodes: NODES.filter((n) => n.completedAt || n.claimedBySession).map((n) => ({
    id: n.id,
    text: n.text,
    status: n.status,
    completedAt: n.completedAt ?? null,
    createdAt: n.createdAt,
    createdBy: n.createdBy,
    actualEffort: null,
    effortEstimate: n.effortEstimate,
    priority: null,
    versionId: n.versionId ?? null,
    tags: [],
    externalLinks: [],
    blockedReason: null,
    claimedBySession: n.claimedBySession,
  })) as JournalInput['nodes'],
  versions: [{ id: 'v1', name: 'V1' }],
  users: [],
  fleets: [{ id: 'f1', name: 'Night fleet' }],
});

function input(over: Partial<LiveInput> = {}): LiveInput {
  return {
    nodes: Object.fromEntries(NODES.map((n) => [n.id, n])),
    computed: computeTree(NODES, 0.2, NOW),
    rootNodeId: 'root',
    inboxNodeId: 'inbox',
    statusWorkflow: WORKFLOW,
    versions: [],
    journal: JOURNAL,
    now: NOW,
    ...over,
  };
}

describe('status strip', () => {
  it('without an active version: the root rollup get_map prints', () => {
    const s = liveStatus(input());
    expect(s.scope).toEqual({ kind: 'map' });
    expect(s.progress).toBe(computeTree(NODES).get('root')!.computedProgress);
  });

  it('with an active version: the same weighted rollup over its leaves', () => {
    const s = liveStatus(input({ versions: [VERSION, { ...VERSION, id: 'v0', name: 'V0', status: 'released', sortOrder: -1 }] }));
    expect(s.scope).toEqual({ kind: 'version', name: 'V1' });
    // c1 2×100, c2 4×50, c3 unestimated 1×0 → 400 / 7; equals the rollup of its one branch.
    expect(s.progress).toBeCloseTo(400 / 7);
    expect(s.progress).toBeCloseTo(computeTree(NODES).get('checkout')!.computedProgress);
  });

  it('open, parked and delivered-this-week counts', () => {
    const s = liveStatus(input());
    expect(s.open).toBe(4); // i1, c2, c3, s1
    expect(s.parked).toBe(1); // p1 (p2 is done)
    // fleet_journal lists c1 (2 days) and s2 (10 days); the strip counts the last 7 days.
    expect(JOURNAL.totals.delivered).toBe(2);
    expect(s.delivered).toBe(1);
    expect(liveStatus(input({ journal: null })).delivered).toBeNull();
  });

  it('the active version is the first active one in roadmap order', () => {
    expect(activeVersion([{ ...VERSION, status: 'planning' }])).toBeNull();
    expect(activeVersion([{ ...VERSION, id: 'b', sortOrder: 2 }, { ...VERSION, id: 'a', sortOrder: 1 }])?.id).toBe('a');
  });
});

describe(':::live open-by-area', () => {
  it('functional branches in map order, parked ones left out, the inbox last', () => {
    const areas = openByArea(input());
    expect(areas.map((a) => [a.text, a.open, a.inbox])).toEqual([
      ['Checkout', 2, false],
      ['Search', 1, false],
      ['GitHub Inbox', 1, true],
    ]);
    const computed = computeTree(NODES);
    expect(areas[0].progress).toBe(computed.get('checkout')!.computedProgress);
  });
});

describe(':::live recently-shipped', () => {
  it("the journal's deliveries, newest first, with their PR", () => {
    const list = recentlyShipped(input(), null)!;
    expect(list.map((d) => d.text)).toEqual(['Card payments', 'Filters']);
    expect(list[0].pr).toMatchObject({ number: 42, url: 'https://github.com/o/shop/pull/42' });
    expect(recentlyShipped(input(), 1)!.map((d) => d.nodeId)).toEqual(['c1']);
    expect(recentlyShipped(input({ journal: null }), null)).toBeNull();
  });
});

describe(':::live in-progress', () => {
  it('claimed tickets with the worker and the fleet that holds them', () => {
    expect(inProgress(input())).toEqual([
      { nodeId: 'c2', text: 'Invoices', who: 'njoerd · worker-3', fleet: 'Night fleet', claimedAt: daysAgo(1) },
    ]);
    expect(inProgress(input({ journal: null }))[0].fleet).toBeNull();
  });
});
