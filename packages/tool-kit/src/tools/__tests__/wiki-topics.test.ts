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
import { editWikiTopicsTool, getWikiTopicSuggestionTool, listWikiTopicsTool, proposeWikiStructureTool, searchProductWikiTool, setPageTopicTool, setTopicFirstPagesTool, shareWikiTopicsTool } from '../wikiTopics.js';

function memoryBackend() {
  let topics: WikiTopic[] = [];
  const pages = new Map<string, string>();
  let first: string[] = [];
  const proposed: unknown[] = [];
  let n = 0;
  const backend = {
    listRepoDocs: async () => ({
      repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'u', fileWebUrlBase: 'u/' },
      treeSha: 't',
      docs: ['LICENSE.md', 'README.md', 'docs/a.md', 'docs/b.md'].map((path) => ({ path, sha: path, size: 10, ...(pages.has(path) ? { topicId: pages.get(path) } : {}), ...(first.includes(path) ? { topicFirst: first.indexOf(path) + 1 } : {}) })),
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
    setWikiFirstPages: async (_m: string, id: string, paths: string[]) => ({ topic: topics.find((t) => t.id === id)!, pages: (first = paths) }),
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
    expect(allTools.map((t) => t.name)).toEqual(expect.arrayContaining(['list_wiki_topics', 'set_page_topic', 'edit_wiki_topics', 'propose_wiki_structure', 'get_wiki_topic_suggestion']));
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

  it('with a productId, not the map the chat adds, they work on the product’s wiki', async () => {
    const productId = '11111111-2222-4333-8444-555555555555';
    const calls: unknown[][] = [];
    const t = { id: 't1', name: 'Install' };
    const missing = [{ id: 'm3', name: 'Gamma', noRepo: false, reason: 'down' }];
    const note = (...c: unknown[]) => (calls.push(c), [t]);
    const backend = {
      getProductWiki: async () => ({
        product: { id: productId, name: 'Sonar', isOwner: true },
        sharedTopics: true,
        topics: [t],
        maps: [{ id: 'm1', name: 'Alpha', canEdit: true }, { id: 'm2', name: 'Beta', canEdit: true }],
        missing,
        pages: [{ mapId: 'm1', path: 'docs/a.md', title: 'A', topicId: 't1' }, { mapId: 'm2', path: 'docs/a.md', title: 'A', topicId: null }],
        startHere: [],
        mainPages: [{ id: 'g1', mapId: 'm2', path: 'docs/a.md', main: { mapId: 'm1', path: 'docs/a.md', title: 'A' } }],
      }),
      searchProductWiki: async (_p: string, q: string) => ({ hits: q === 'a' ? [{ mapId: 'm2', mapName: 'Beta', path: 'docs/a.md', title: 'A', snippet: 'an a', marks: [], close: false }] : [], more: false, missing }),
      addProductWikiTopics: async (...a: unknown[]) => note('add', ...a),
      updateProductWikiTopic: async (...a: unknown[]) => note('update', ...a),
      deleteProductWikiTopic: async (...a: unknown[]) => note('delete', ...a),
      setProductSharedTopics: async (...a: unknown[]) => note('share', ...a),
    } as unknown as ToolBackend;
    const p = { mapId: 'm1', productId };
    const listed = await listWikiTopicsTool.handler(backend, p);
    expect(listed).toContain('1. Install [id: t1]\n   - A — docs/a.md · map Alpha (mapId: m1)\nNot sorted yet\n   - A — docs/a.md · map Beta (mapId: m2) · main page: A — docs/a.md (mapId: m1)');
    expect(listed).toContain('map "Gamma" (mapId: m3) are missing here: down');
    expect(await searchProductWikiTool.handler(backend, { productId, query: 'a' })).toContain('- A — docs/a.md · map Beta (mapId: m2)\n    an a\nNOTE:');
    expect(await searchProductWikiTool.handler(backend, { productId, query: 'x' })).toContain('No page matches');
    await editWikiTopicsTool.handler(backend, { ...p, action: 'add', name: 'Install' });
    await editWikiTopicsTool.handler(backend, { ...p, action: 'move', topicId: 't1', position: 2 });
    await editWikiTopicsTool.handler(backend, { ...p, action: 'delete', topicId: 't1' });
    await editWikiTopicsTool.handler(backend, { ...p, action: 'mark', topicId: 't1', forProduct: true });
    await expect(editWikiTopicsTool.handler(backend, { ...p, action: 'mark', topicId: 't1' })).rejects.toThrow(/needs forProduct/);
    expect(await shareWikiTopicsTool.handler(backend, { productId, on: true })).toContain('1. Install');
    expect(calls).toEqual([['add', productId, ['Install']], ['update', productId, 't1', { position: 2 }], ['delete', productId, 't1'], ['update', productId, 't1', { forProduct: true }], ['share', productId, true]]);
    await expect(listWikiTopicsTool.handler(backend, {})).rejects.toThrow(/mapId is required/);
  });

  it('set_topic_first_pages: the picks come first in the list, in their order, until they are taken away', async () => {
    const { backend } = memoryBackend();
    const m = { mapId: 'm1' };
    expect(allTools).toContain(setTopicFirstPagesTool);
    await editWikiTopicsTool.handler(backend, { ...m, action: 'add', name: 'Testing' });
    for (const path of ['README.md', 'docs/a.md', 'docs/b.md']) await setPageTopicTool.handler(backend, { ...m, path, topicId: 't1' });
    expect(await setTopicFirstPagesTool.handler(backend, { ...m, topicId: 't1', pages: [{ path: 'docs/b.md' }, { path: 'docs/a.md', mapId: 'm1' }] })).toBe('"Testing" now starts with:\n1. docs/b.md\n2. docs/a.md');
    expect(await listWikiTopicsTool.handler(backend, m)).toBe('1. Testing [id: t1]\n   - docs/b.md (first page 1)\n   - docs/a.md (first page 2)\n   - README.md');
    expect(await setTopicFirstPagesTool.handler(backend, { ...m, topicId: 't1', pages: [] })).toContain('no first pages now');
    expect(await listWikiTopicsTool.handler(backend, m)).toBe('1. Testing [id: t1]\n   - README.md\n   - docs/a.md\n   - docs/b.md');
    await expect(setTopicFirstPagesTool.handler(backend, { ...m, topicId: 't1', pages: [{ path: 'docs/a.md', mapId: 'm2' }] })).rejects.toThrow(/use productId/);
    await expect(setTopicFirstPagesTool.handler(backend, { productId: 'p', topicId: 't1', pages: [{ path: 'docs/a.md' }] })).rejects.toThrow(/needs its mapId/);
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

  it('list_wiki_topics marks a page that only half fits and says that a suggestion waits', async () => {
    const { backend } = memoryBackend();
    const list = await backend.listRepoDocs('m1');
    const marked = { listRepoDocs: async () => ({ ...list, topics: [{ id: 't1', name: 'Testing' }], docs: [{ path: 'docs/a.md', sha: 'a', size: 1, topicId: 't1', topicByAi: true, topicWeakFit: true }], topicSuggestionWaits: true }) } as unknown as ToolBackend;
    const out = await listWikiTopicsTool.handler(marked, { mapId: 'm1' });
    expect(out).toContain('   - docs/a.md (sorted by AI, only half fits)');
    expect(out).toContain('get_wiki_topic_suggestion');
  });

  it('get_wiki_topic_suggestion prints why, and each page before and after', async () => {
    const waiting = {
      id: 's1',
      topics: ['How it works', 'For developers'],
      pages: [
        { path: 'docs/a.md', topic: 'For developers', from: { topicId: 't1', name: 'How it works', byPerson: true } },
        { path: 'docs/b.md', topic: 'For developers', from: { topicId: 't2' } },
        { path: 'docs/c.md', topic: 'For developers' },
      ],
      reason: 'Readers are mixed.',
      startHere: [],
      createdAt: '2026-12-01T10:00:00Z',
    };
    const read = (s: unknown) => getWikiTopicSuggestionTool.handler({ getWikiTopicSuggestion: async () => s } as unknown as ToolBackend, { mapId: 'm1' });
    const out = await read(waiting);
    expect(out).toMatch(/^Nothing is changed yet\. A person approves/);
    expect(out).toContain('Why: Readers are mixed.\nTo "For developers":\n   - docs/a.md (now in "How it works", put there by a person)\n   - docs/b.md (now in a topic whose name');
    expect(out).toContain('   - docs/c.md (has no topic now)');
    expect(await read(null)).toBe('No suggestion waits for this wiki.');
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
