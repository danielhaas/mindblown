/**
 * list_wiki_topics / set_page_topic / edit_wiki_topics, and the topic in
 * list_docs / propose_doc_edit: a round trip through a backend that keeps
 * the topics.
 */
import { describe, expect, it } from 'vitest';
import type { WikiTopic } from '@mindblown/core';
import type { ToolBackend } from '../../backend.js';
import { allTools } from '../../index.js';
import { listDocsTool, proposeDocEditTool } from '../docs.js';
import { editWikiTopicsTool, listWikiTopicsTool, proposeWikiStructureTool, setPageTopicTool } from '../wikiTopics.js';

function memoryBackend() {
  let topics: WikiTopic[] = [];
  const pages = new Map<string, string>();
  const proposed: unknown[] = [];
  let n = 0;
  const backend = {
    listRepoDocs: async () => ({
      repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'u', fileWebUrlBase: 'u/' },
      treeSha: 't',
      docs: ['LICENSE.md', 'README.md', 'docs/a.md', 'docs/b.md'].map((path) => ({ path, sha: path, size: 10, ...(pages.has(path) ? { topicId: pages.get(path) } : {}) })),
      topics,
      truncated: false,
    }),
    addWikiTopics: async (_m: string, names: string[]) => (topics = [...topics, ...names.map((name) => ({ id: `t${++n}`, name }))]),
    updateWikiTopic: async (_m: string, id: string, input: { name?: string; position?: number }) => {
      const t = topics.find((x) => x.id === id)!;
      const next = { ...t, ...(input.name ? { name: input.name } : {}) };
      const rest = topics.filter((x) => x.id !== id);
      rest.splice(input.position !== undefined ? input.position - 1 : topics.indexOf(t), 0, next);
      return (topics = rest);
    },
    deleteWikiTopic: async (_m: string, id: string) => {
      for (const [path, topicId] of pages) if (topicId === id) pages.delete(path);
      return (topics = topics.filter((x) => x.id !== id));
    },
    setWikiPageTopic: async (_m: string, path: string, topicId: string | null) => {
      if (topicId) pages.set(path, topicId);
      else pages.delete(path);
      return { path, topic: topics.find((t) => t.id === topicId) ?? null };
    },
    proposeRepoDocEdit: async (_m: string, input: unknown) => {
      proposed.push(input);
      return { path: 'docs/new.md', branch: 'b', commitSha: 'c0ffee12', pullRequest: { number: 1, url: 'u' } };
    },
  } as unknown as ToolBackend;
  return { backend, proposed };
}

describe('wiki topic tools', () => {
  it('are registered', () => {
    expect(allTools.map((t) => t.name)).toEqual(expect.arrayContaining(['list_wiki_topics', 'set_page_topic', 'edit_wiki_topics', 'propose_wiki_structure']));
  });

  it('round trip: add, sort a page, see it in both lists, rename, move, delete', async () => {
    const { backend } = memoryBackend();
    const m = { mapId: 'm1' };
    expect(await listWikiTopicsTool.handler(backend, m)).toContain('no wiki topics');
    expect(await listDocsTool.handler(backend, m)).not.toContain('topic:');

    await editWikiTopicsTool.handler(backend, { ...m, action: 'add', name: 'Testing' });
    expect(await editWikiTopicsTool.handler(backend, { ...m, action: 'add', name: 'Overview' })).toBe('The topics now:\n1. Testing [id: t1]\n2. Overview [id: t2]');
    expect(await setPageTopicTool.handler(backend, { ...m, path: 'docs/a.md', topicId: 't1' })).toBe('docs/a.md is now under "Testing".');

    expect(await listDocsTool.handler(backend, m)).toContain('- docs/a.md (10 bytes) — topic: Testing\n- docs/b.md (10 bytes)');
    expect(await listWikiTopicsTool.handler(backend, m)).toBe(
      '1. Testing [id: t1]\n   - docs/a.md\n2. Overview [id: t2]\n   (no pages)\nNot sorted yet\n   - README.md\n   - docs/b.md',
    );

    expect(await editWikiTopicsTool.handler(backend, { ...m, action: 'rename', topicId: 't1', name: 'Tests' })).toContain('1. Tests');
    expect(await editWikiTopicsTool.handler(backend, { ...m, action: 'move', topicId: 't1', position: 2 })).toContain('1. Overview [id: t2]\n2. Tests');
    expect(await editWikiTopicsTool.handler(backend, { ...m, action: 'delete', topicId: 't1' })).not.toContain('Tests');
    expect(await listDocsTool.handler(backend, m)).toContain('- docs/a.md (10 bytes)\n');
    expect(await setPageTopicTool.handler(backend, { ...m, path: 'docs/a.md', topicId: null })).toContain('no topic now');
  });

  it('both lists mark a page the AI sorted', async () => {
    const { backend } = memoryBackend();
    const m = { mapId: 'm1' };
    await editWikiTopicsTool.handler(backend, { ...m, action: 'add', name: 'Testing' });
    await setPageTopicTool.handler(backend, { ...m, path: 'docs/a.md', topicId: 't1' });
    const list = await backend.listRepoDocs('m1');
    const marked = { ...backend, listRepoDocs: async () => ({ ...list, docs: list.docs.map((d) => (d.topicId ? { ...d, topicByAi: true as const } : d)) }) };
    expect(await listWikiTopicsTool.handler(marked, m)).toContain('1. Testing [id: t1]\n   - docs/a.md (sorted by AI)\n');
    expect(await listDocsTool.handler(marked, m)).toContain('- docs/a.md (10 bytes) — topic: Testing (sorted by AI)\n');
  });

  it('propose_wiki_structure prints the proposal and that a person approves it', async () => {
    const proposal = {
      id: 's1',
      topics: ['For guests'],
      pages: [
        { path: 'docs/a.md', topic: 'For guests' },
        { path: 'docs/b.md', topic: null },
      ],
      startHere: [{ path: 'docs/a.md', reason: 'What it costs.', readerHidden: 'it names a server' }],
      createdAt: '2026-12-01T10:00:00Z',
    };
    const out = await proposeWikiStructureTool.handler({ proposeWikiStructure: async () => proposal } as unknown as ToolBackend, { mapId: 'm1' });
    expect(out).toContain('nothing is changed yet. A person approves it in the Wiki tab');
    expect(out).toContain('1. For guests\n   - docs/a.md\nNot sorted yet\n   - docs/b.md');
    expect(out).toContain("1. docs/a.md — What it costs. (view-only readers don't see this page: it names a server)");
    expect(await proposeWikiStructureTool.handler({ proposeWikiStructure: async () => null } as unknown as ToolBackend, { mapId: 'm1' })).toContain('Nothing is left to propose');
  });

  it('says what an action is missing', async () => {
    const { backend } = memoryBackend();
    await expect(editWikiTopicsTool.handler(backend, { mapId: 'm1', action: 'add' })).rejects.toThrow(/name/);
    await expect(editWikiTopicsTool.handler(backend, { mapId: 'm1', action: 'delete' })).rejects.toThrow(/topicId/);
    await expect(editWikiTopicsTool.handler(backend, { mapId: 'm1', action: 'move', topicId: 't1' })).rejects.toThrow(/position/);
  });

  it('propose_doc_edit hands a new page its topic', async () => {
    const { backend, proposed } = memoryBackend();
    await proposeDocEditTool.handler(backend, { mapId: 'm1', path: 'docs/new.md', text: '# New', baseSha: null, topicId: 't1' });
    expect(proposed).toEqual([{ path: 'docs/new.md', text: '# New', baseSha: null, message: undefined, topicId: 't1' }]);
  });
});
