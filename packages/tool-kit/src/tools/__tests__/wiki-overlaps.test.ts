/**
 * The overlap tools: what an agent reads, and what reaches the backend.
 * The server's rules are tested in wiki-overlaps-routes.pglite.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';
import type { WikiOverlapGroup, WikiOverlaps } from '@mindblown/core';
import type { ToolBackend } from '../../backend.js';
import { allTools } from '../../index.js';
import { decideWikiOverlapTool, draftWikiOverlapTool, listWikiOverlapsTool, removeWikiMainPageTool } from '../wikiOverlaps.js';

const productId = '11111111-1111-4111-8111-111111111111';
const groupId = '22222222-2222-4222-8222-222222222222';
const main = { mapId: 'm1', path: 'docs/a.md' };
const other = { mapId: 'm2', path: 'docs/b.md' };
const GROUP: WikiOverlapGroup = {
  id: groupId,
  pages: [{ ...main, title: 'A', mapName: 'Alpha', canEdit: true }, { ...other, title: 'B', mapName: 'Beta', canEdit: false }],
  about: 'Both explain the setup.',
  problem: null,
  running: null,
};
const state = (groups: WikiOverlapGroup[], check: Partial<WikiOverlaps['check']> = {}): WikiOverlaps => ({
  check: { status: 'done', finishedAt: '2026-12-01T10:00:00Z', error: null, leftOut: [], localOnly: false, notAsked: 0, ...check },
  canCheck: true,
  groups,
});
const backend = (methods: Record<string, unknown>) => methods as unknown as ToolBackend;

describe('the overlap tools', () => {
  it('are registered', () => {
    for (const t of [listWikiOverlapsTool, draftWikiOverlapTool, decideWikiOverlapTool, removeWikiMainPageTool]) expect(allTools).toContain(t);
  });

  it('list: groups with ids and rights, the maps left out; check: true starts one', async () => {
    const b = { getWikiOverlaps: vi.fn(async () => state([GROUP], { leftOut: [{ id: 'm3', name: 'Gamma' }] })), checkWikiOverlaps: vi.fn(async () => state([], { status: 'running' })) };
    const text = await listWikiOverlapsTool.handler(backend(b), { productId });
    expect(text).toContain(`Group ${groupId}: Both explain the setup.`);
    expect(text).toContain('docs/b.md · map Beta (mapId: m2) · you can only view it');
    expect(text).toContain('allows no AI: Gamma');
    expect(b.checkWikiOverlaps).not.toHaveBeenCalled();
    expect(await listWikiOverlapsTool.handler(backend(b), { productId, check: true })).toContain('The check is running');
  });

  it('draft prints each text with its baseSha', async () => {
    const draftWikiOverlap = vi.fn(async () => ({ notes: ['Note.'], changes: [{ ...other, title: 'B', mapName: 'Beta', role: 'covered', baseSha: 'abc', before: 'x', after: '# B\n\nShort.' }] }));
    const text = await draftWikiOverlapTool.handler(backend({ draftWikiOverlap }), { productId, groupId, decision: 'main', main });
    expect(text).toContain('docs/b.md · map Beta (mapId: m2) · baseSha abc\n# B\n\nShort.');
    expect(draftWikiOverlap).toHaveBeenCalledWith(productId, groupId, { decision: 'main', main, covered: undefined });
  });

  it('decide passes the texts on and says what waits', async () => {
    const changes = [{ ...other, baseSha: 'abc', text: '# B' }];
    const running = { decision: 'main' as const, main, changes: [{ ...other, role: 'covered' as const, state: 'waiting' as const, pr: { number: 3, url: 'https://f/3' }, reason: null }] };
    const decideWikiOverlap = vi.fn().mockResolvedValueOnce(state([{ ...GROUP, running }])).mockResolvedValueOnce(state([{ ...GROUP, problem: 'It clashes.' }])).mockResolvedValue(state([]));
    const decide = () => decideWikiOverlapTool.handler(backend({ decideWikiOverlap }), { productId, groupId, decision: 'main', main, changes });
    const waits = await decide();
    expect(waits).toContain('A person approves each change');
    expect(waits).toContain('https://f/3');
    expect(await decide()).toMatch(/did not go through[\s\S]*It clashes\./);
    expect(await decide()).toBe('Done: all changes are live.');
    expect(decideWikiOverlap).toHaveBeenCalledWith(productId, groupId, { decision: 'main', main, changes });
    expect(await decideWikiOverlapTool.handler(backend({ decideWikiOverlap }), { productId, groupId, decision: 'keep' })).toContain('Remembered');
  });
});
