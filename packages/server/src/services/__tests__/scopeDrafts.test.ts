/**
 * Scope drafts (services/scopeDrafts.ts): a ready ticket without scopes gets
 * them from the map's AI — only paths in the repo, marked as an AI draft —
 * so the same-files hold can see what it touches. A person's scopes are
 * never overwritten, and a map whose AI policy forbids AI gets none. The
 * model, the repo tree, the db and the socket are stubbed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Node as CoreNode } from '@mindblown/core';

const s = vi.hoisted(() => ({
  maps: [] as Array<{ id: string }>,
  map: {} as Record<string, unknown>,
  nodes: [] as CoreNode[],
  structured: true,
  reply: '{"scopes": []}',
  prompts: [] as string[],
  updates: [] as Array<{ id: string; input: Record<string, unknown> }>,
  /** Runs while the model "thinks" — a person's edit in between. */
  meanwhile: null as null | (() => void),
  files: [] as string[],
}));

vi.mock('../../db/connection.js', () => ({ db: { select: () => ({ from: () => ({ where: async () => s.maps }) }) } }));
vi.mock('../../db/schema.js', () => ({ maps: { id: 'id', archivedAt: 'a' } }));
vi.mock('drizzle-orm', () => ({ isNull: (c: unknown) => ({ isNull: c }) }));
vi.mock('../../db/maps.js', () => ({ getMap: async (id: string) => ({ map: { ...s.map, id }, nodes: s.nodes }) }));
vi.mock('../../db/nodes.js', () => ({
  getNode: async (id: string) => s.nodes.find((n) => n.id === id) ?? null,
  updateNode: async (id: string, input: Record<string, unknown>) => {
    s.updates.push({ id, input });
    const n = s.nodes.find((x) => x.id === id)!;
    Object.assign(n, input);
    return n;
  },
}));
vi.mock('../../db/events.js', () => ({ recordEvent: async () => {} }));
vi.mock('../../ai/policy.js', () => ({
  capabilitiesForMap: async () => ({ structured: s.structured }),
  resolveProviderForMap: async () => ({
    name: 'local',
    complete: async (o: { parts: Array<{ text: string }> }) => {
      s.prompts.push(o.parts[0].text);
      s.meanwhile?.();
      return s.reply;
    },
  }),
}));
vi.mock('../../ai/providers/fallback.js', () => ({
  withProviderFallback: async (resolve: () => Promise<unknown>, run: (p: unknown) => Promise<unknown>) => run(await resolve()),
}));
vi.mock('../repoDocs.js', () => ({ snapshot: async () => ({ files: new Map(s.files.map((f) => [f, {}])) }) }));
vi.mock('../briefDrafts.js', () => ({ briefTextHash: (t: string) => t }));
vi.mock('../../ws.js', () => ({ broadcast: () => {} }));

import { keepScopes, parseScopeReply, runScopeDrafts, scopeDraftCandidates, __resetScopeDraftAttempts } from '../scopeDrafts.js';

const WORKFLOW = [
  { id: 'todo', name: 'Todo', category: 'todo', color: '', position: 0 },
  { id: 'done', name: 'Done', category: 'done', color: '', position: 1 },
];
const APPROVED = { state: 'approved', merge: 'auto', by: null, at: '2026-12-01T00:00:00.000Z' } as const;

function leaf(id: string, text: string, over: Partial<CoreNode> = {}): CoreNode {
  return {
    id, mapId: 'm1', parentId: 'root', childrenIds: [], text, description: 'Sort new wiki pages into topics.', tags: [], status: 'todo',
    claimedBySession: null, blockedReason: null, dependencies: [], externalLinks: [], approval: APPROVED, deletedAt: null, scopes: [],
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', ...over,
  } as unknown as CoreNode;
}
const root = () => ({ ...leaf('root', 'MindBlown'), parentId: null, childrenIds: ['t1'] }) as CoreNode;

beforeEach(() => {
  s.maps = [{ id: 'm1' }];
  s.map = { name: 'MindBlown', statusWorkflow: WORKFLOW, maxActiveClaims: 2, dispatchGate: [], aiBriefDrafts: true, holdSameFiles: true, githubRepoOwner: 'o', githubRepoName: 'mindblown' };
  s.structured = true;
  s.reply = '{"scopes": ["packages/server/src/services/wikiTopicSort.ts", "packages/server/src/db/schema.ts", "packages/server", "does/not/exist.ts"]}';
  s.prompts = [];
  s.updates = [];
  s.meanwhile = null;
  s.files = ['packages/server/src/services/wikiTopicSort.ts', 'packages/server/src/db/schema.ts', 'packages/mindmap/src/DocsView.tsx', 'README.md'];
  __resetScopeDraftAttempts();
});

describe('runScopeDrafts', () => {
  it('a ready ticket without scopes gets repo paths from the AI, marked as an AI draft', async () => {
    s.nodes = [root(), leaf('t1', 'Wiki pages sort themselves')];
    const r = await runScopeDrafts();
    expect(r).toEqual({ scoped: 1, errors: [] });
    // Common files, broad areas and paths not in the repo are dropped.
    expect(s.updates).toEqual([{ id: 't1', input: { scopes: ['packages/server/src/services/wikiTopicSort.ts'], scopesSource: 'ai' } }]);
    expect(s.prompts[0]).toContain('Ticket title: Wiki pages sort themselves');
    expect(s.prompts[0]).toContain('packages/server/src/services/wikiTopicSort.ts');
    // Asked once per title and brief.
    s.nodes[1].scopes = [];
    await runScopeDrafts();
    expect(s.prompts).toHaveLength(1);
  });

  it("a person's scopes are kept: not a candidate, and a person's edit while the AI thinks wins", async () => {
    s.nodes = [root(), leaf('t1', 'Wiki pages sort themselves', { scopes: ['packages/mindmap/src/DocsView.tsx'] })];
    expect(scopeDraftCandidates(s.nodes, s.map as never)).toEqual([]);
    expect(await runScopeDrafts()).toEqual({ scoped: 0, errors: [] });
    expect(s.prompts).toHaveLength(0);

    s.nodes = [root(), leaf('t1', 'Wiki pages sort themselves')];
    s.meanwhile = () => {
      s.nodes[1].scopes = ['packages/mindmap/src/DocsView.tsx'];
    };
    expect(await runScopeDrafts()).toEqual({ scoped: 0, errors: [] });
    expect(s.updates).toEqual([]);
    expect(s.nodes[1].scopes).toEqual(['packages/mindmap/src/DocsView.tsx']);
  });

  it('AI not allowed (policy none: no structured AI), the switches off, or no repo: nothing is asked', async () => {
    s.nodes = [root(), leaf('t1', 'Wiki pages sort themselves')];
    s.structured = false;
    expect(await runScopeDrafts()).toEqual({ scoped: 0, errors: [] });
    s.structured = true;
    s.map = { ...s.map, holdSameFiles: false };
    expect(await runScopeDrafts()).toEqual({ scoped: 0, errors: [] });
    s.map = { ...s.map, holdSameFiles: true, aiBriefDrafts: false };
    expect(await runScopeDrafts()).toEqual({ scoped: 0, errors: [] });
    s.map = { ...s.map, aiBriefDrafts: true, githubRepoName: null };
    expect(await runScopeDrafts()).toEqual({ scoped: 0, errors: [] });
    expect(s.prompts).toHaveLength(0);
    expect(s.updates).toEqual([]);
  });
});

describe('scope helpers', () => {
  it('parseScopeReply reads the list, fences included; anything else is null', () => {
    expect(parseScopeReply('```json\n{"scopes": ["./a/b.ts", 3, " c/d "]}\n```')).toEqual(['a/b.ts', 'c/d']);
    expect(parseScopeReply('no')).toBeNull();
    expect(parseScopeReply('{"scopes": "a"}')).toBeNull();
  });

  it('keepScopes keeps repo files, narrow folders and globs that match', () => {
    const files = ['packages/mindmap/src/wiki/Topics.tsx', 'packages/mindmap/src/WikiPage.tsx', 'pnpm-lock.yaml'];
    expect(keepScopes(['packages/mindmap/src/wiki/', 'packages/mindmap/src/Wiki*.tsx', 'packages/mindmap', 'pnpm-lock.yaml', 'packages/mindmap/src/nope'], files)).toEqual([
      'packages/mindmap/src/wiki',
      'packages/mindmap/src/Wiki*.tsx',
    ]);
  });
});
