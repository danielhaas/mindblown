/**
 * Same files (23.12.2026): core fileOverlap and the pull's same-files hold.
 */
import { describe, it, expect } from 'vitest';
import type { LinkedPrState, Node, StatusDef } from '../types.js';
import { fileOverlap, isCommonFile, isNarrowArea } from '../fileScopes.js';
import { dispatchQueueSnapshot, sameFilesHolds, sameFilesText, inFlightFiles, SAME_FILES_RELEASE_MS } from '../dispatch.js';

const APPROVED = { state: 'approved', merge: 'auto', by: null, at: '2026-12-01T00:00:00.000Z' } as const;
const NOW = new Date('2026-12-23T12:00:00.000Z');

function n(p: Partial<Node> & { id: string }): Node {
  return {
    approval: APPROVED,
    mapId: 'm',
    parentId: 'root',
    childrenIds: [],
    text: p.id,
    description: 'brief',
    effortEstimate: null,
    status: 'todo',
    priority: null,
    blockedReason: null,
    tags: [],
    dependencies: [],
    versionId: null,
    claimedBySession: null,
    claimedAt: null,
    scopes: [],
    externalLinks: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    ...p,
  } as unknown as Node;
}

const WORKFLOW: StatusDef[] = [
  { id: 'todo', name: 'To do', category: 'todo', color: '#000', position: 0 },
  { id: 'in_progress', name: 'Doing', category: 'in_progress', color: '#000', position: 1 },
  { id: 'done', name: 'Done', category: 'done', color: '#000', position: 2 },
];

function pr(files: string[], state: LinkedPrState['state'] = 'open'): LinkedPrState {
  return { number: 899, repo: 'o/r', url: '', head: 'h', base: 'master', author: null, draft: false, state, mergeable: true, changedFiles: files, reviews: [], checks: { state: null, failures: [] }, lastSyncedAt: '' } as LinkedPrState;
}

describe('fileOverlap', () => {
  it('the same file overlaps', () => {
    expect(fileOverlap(['packages/server/src/services/wiki.ts'], ['packages/server/src/services/wiki.ts', 'x/y.ts'])).toEqual(['packages/server/src/services/wiki.ts']);
  });

  it('a file inside a narrow area overlaps; the area is what is shown', () => {
    expect(fileOverlap(['packages/mindmap/src/wiki'], ['packages/mindmap/src/wiki/Topics.tsx'])).toEqual(['packages/mindmap/src/wiki']);
    expect(fileOverlap(['packages/mindmap/src/wiki/**'], ['packages/mindmap/src/wiki/Topics.tsx'])).toEqual(['packages/mindmap/src/wiki']);
    expect(fileOverlap(['packages/mindmap/src/Wiki*.tsx'], ['packages/mindmap/src/WikiPage.tsx'])).toEqual(['packages/mindmap/src/Wiki*.tsx']);
  });

  it('a broad area does not: "both touch packages/server" is no overlap', () => {
    expect(isNarrowArea('packages/server')).toBe(false);
    expect(isNarrowArea('packages/server/src/services')).toBe(false);
    expect(isNarrowArea('packages/server/src/services/wiki')).toBe(true);
    expect(fileOverlap(['packages/server'], ['packages/server/src/services/wiki.ts'])).toEqual([]);
    expect(fileOverlap(['packages/server/src/services'], ['packages/server/src/services/wiki.ts'])).toEqual([]);
    expect(fileOverlap(['packages/server/src/services/wiki.ts'], ['packages/server/src/services/fleet.ts'])).toEqual([]);
  });

  it('two areas overlap when one is inside the other and the outer is narrow', () => {
    expect(fileOverlap(['packages/mindmap/src/wiki'], ['packages/mindmap/src/wiki/topics'])).toEqual(['packages/mindmap/src/wiki']);
    expect(fileOverlap(['packages/mindmap/src'], ['packages/mindmap/src/wiki'])).toEqual([]);
  });

  it('common files never count on their own, but do not hide another overlap', () => {
    for (const f of ['packages/server/src/db/schema.ts', 'packages/server/src/db/migrate.ts', 'packages/core/src/index.ts', 'packages/tool-kit/src/index.ts', 'pnpm-lock.yaml', 'packages/core/package.json']) {
      expect(isCommonFile(f)).toBe(true);
      expect(fileOverlap([f], [f])).toEqual([]);
    }
    expect(fileOverlap(['packages/server/src/db/schema.ts', 'packages/server/src/services/wiki.ts'], ['packages/server/src/db/schema.ts', 'packages/server/src/services/wiki.ts'])).toEqual([
      'packages/server/src/services/wiki.ts',
    ]);
  });

  it('tags overlap only with the same tag; empty lists never overlap', () => {
    expect(fileOverlap(['model:Mandate'], ['model:mandate'])).toEqual(['model:Mandate']);
    expect(fileOverlap(['model:Mandate'], ['model:Contact'])).toEqual([]);
    expect(fileOverlap([], ['packages/server/src/services/wiki.ts'])).toEqual([]);
  });
});

describe('sameFilesHolds', () => {
  const root = n({ id: 'root', parentId: null, status: null });
  const inFlight = n({ id: 'a', text: 'Wiki pages sort themselves', status: 'in_progress', claimedBySession: 's1', claimedAt: '2026-12-23T11:00:00.000Z', scopes: ['packages/server/src/services/wikiTopicSort.ts'] });
  const waiting = n({ id: 'b', scopes: ['packages/server/src/services/wikiTopicSort.ts'] });
  const holds = (nodes: Node[], enabled = true) => sameFilesHolds(nodes, { workflow: WORKFLOW, enabled, now: NOW });

  it('a ready ticket on the same files as a ticket in flight waits for it', () => {
    const hold = holds([root, inFlight, waiting])(waiting);
    expect(hold).toEqual({ waitsFor: { id: 'a', text: 'Wiki pages sort themselves' }, areas: ['packages/server/src/services/wikiTopicSort.ts'] });
    expect(sameFilesText(hold!)).toBe('waits for "Wiki pages sort themselves": same files (packages/server/src/services/wikiTopicSort.ts)');
  });

  it('an open PR\'s real files count instead of the scopes', () => {
    const withPr = n({ ...inFlight, scopes: ['packages/other/src/thing'], linkedPr: pr(['packages/server/src/services/wikiTopicSort.ts']) });
    expect(inFlightFiles(withPr)).toEqual(['packages/server/src/services/wikiTopicSort.ts']);
    expect(holds([root, withPr, waiting])(waiting)?.waitsFor.id).toBe('a');
    // A merged PR's files do not stand in for the scopes.
    expect(inFlightFiles({ ...withPr, linkedPr: pr(['x.ts'], 'merged') })).toEqual(['packages/other/src/thing']);
  });

  it('a P0, a start-anyway tag, no scopes or the map setting off: never held', () => {
    expect(holds([root, inFlight, waiting])({ ...waiting, priority: 'P0' })).toBeNull();
    expect(holds([root, inFlight, waiting])({ ...waiting, tags: ['Start-Anyway'] })).toBeNull();
    expect(holds([root, inFlight, waiting])({ ...waiting, scopes: [] })).toBeNull();
    expect(holds([root, inFlight, waiting], false)(waiting)).toBeNull();
  });

  it('the hold ends when the other ticket is done, released or blocked', () => {
    expect(holds([root, { ...inFlight, status: 'done' }, waiting])(waiting)).toBeNull();
    expect(holds([root, { ...inFlight, status: 'todo', claimedBySession: null }, waiting])(waiting)).toBeNull();
    expect(holds([root, { ...inFlight, tags: ['blocked'] }, waiting])(waiting)).toBeNull();
  });

  it('a ticket waiting on a person holds for 2 hours, then lets go', () => {
    const asked = (ms: number) => n({ ...inFlight, blockedReason: 'Fleet worker s1: PR #899 waits for a person to merge', blockedAt: new Date(NOW.getTime() - ms).toISOString() });
    expect(holds([root, asked(SAME_FILES_RELEASE_MS - 60_000), waiting])(waiting)).not.toBeNull();
    expect(holds([root, asked(SAME_FILES_RELEASE_MS), waiting])(waiting)).toBeNull();
    // A "Fleet can fix it" run is an agent at work: it still holds.
    expect(holds([root, { ...asked(SAME_FILES_RELEASE_MS * 3), tags: ['fleet-fix'] }, waiting])(waiting)).not.toBeNull();
  });

  it('the Dispatch card counts the held tickets apart from what the pull can grant', () => {
    const other = n({ id: 'c', scopes: ['packages/mindmap/src/kanban.ts'] });
    const snap = dispatchQueueSnapshot([root, inFlight, waiting, other], { workflow: WORKFLOW, cap: 3, gate: [], now: NOW, holdSameFiles: true });
    expect(snap.inGateIds).toEqual(['c']);
    expect(snap.sameFilesWaiting).toBe(1);
    expect(dispatchQueueSnapshot([root, inFlight, waiting, other], { workflow: WORKFLOW, cap: 3, gate: [], now: NOW }).inGate).toBe(2);
  });
});
