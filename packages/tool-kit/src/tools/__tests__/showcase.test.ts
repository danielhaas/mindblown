/**
 * Showcase tools: get_showcase / update_showcase_chapter /
 * list_showcase_suggestions round trip through the backend — the MCP
 * surface of a map's showcase. No tool decides a suggestion.
 */
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { docsGapCheck } from '@mindblown/core';
import type { DocChange, ReaderAsk, ShowcaseChapterInput, ShowcaseSuggestion, ShowcaseView } from '@mindblown/core';
import { addAnswerToDocsTool, buildQuickShowcaseTool, draftShowcaseTool, importShowcaseDraftTool, fillDocsTool, listDocChangesTool, listReaderAsksTool, getShowcaseTool, listShowcaseSuggestionsTool, updateShowcaseChapterTool } from '../showcase.js';
import { allTools } from '../../index.js';
import type { ToolBackend } from '../../backend.js';

const T = '2026-12-02T10:00:00.000Z';

function memoryBackend(view: ShowcaseView, suggestions: ShowcaseSuggestion[] = []) {
  const calls: Array<{ mapId: string; chapterId: string; fields: ShowcaseChapterInput }> = [];
  const backend = {
    getShowcase: async () => view,
    updateShowcaseChapter: async (mapId: string, chapterId: string, fields: ShowcaseChapterInput) => {
      calls.push({ mapId, chapterId, fields });
      const c = view.chapters.find((x) => x.id === chapterId);
      if (!c) throw new Error(`Chapter ${chapterId} not found`);
      Object.assign(c, fields);
      return c;
    },
    listShowcaseSuggestions: async (_mapId: string, opts?: { status?: string }) =>
      suggestions.filter((s) => !opts?.status || s.status === opts.status),
  } as unknown as ToolBackend;
  return { backend, calls };
}

function sampleView(): ShowcaseView {
  return {
    showcase: {
      id: 's1',
      mapId: 'm1',
      status: 'published',
      audiences: [{ id: 'pm', label: 'Product manager', suggestedPath: [0] }],
      sourceCommit: 'abc1234',
      openQuestions: [],
      quick: false,
      freshnessCheckedAt: T,
      freshnessMerge: 'abc1234',
      publishedBy: 'u1',
      publishedAt: T,
      createdAt: T,
      updatedAt: T,
    },
    chapters: [
      {
        id: 'c1',
        showcaseId: 's1',
        position: 0,
        title: 'The planning loop',
        readingMinutes: 4,
        body: 'Estimates roll up.',
        example: 'A shop',
        sources: [{ path: 'packages/core/src/compute.ts', test: 'rolls up' }],
        status: 'published',
        sourceCommit: null,
        stale: { state: 'checking', flaggedAt: T, prNumber: 42, mergeCommit: 'def5678', files: ['packages/core/src/compute.ts'], suggestionId: null, note: null },
        diveTopics: ['How the weights are picked'],
        createdAt: T,
        updatedAt: T,
        dives: [
          { id: 'd1', chapterId: 'c1', title: 'Weighted rollup', body: 'By effort.', sources: [], state: 'published', createdBy: 'u1', opens: 0, sourceCommit: null, stale: null, reusedFrom: null, createdAt: T, updatedAt: T },
          { id: 'd2', chapterId: 'c1', title: 'My private dive', body: 'Only mine.', sources: [], state: 'private', createdBy: 'u2', opens: 3, sourceCommit: null, stale: null, reusedFrom: null, createdAt: T, updatedAt: T },
        ],
      },
    ],
  };
}

describe('showcase tools', () => {
  it('are registered on the shared tool list, and none decides a suggestion', () => {
    const names = allTools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['get_showcase', 'update_showcase_chapter', 'list_showcase_suggestions']));
    expect(names.filter((n) => /showcase/.test(n) && /(approve|reject|decide)/.test(n))).toEqual([]);
  });

  it('get_showcase shows chapters and only published dives', async () => {
    const out = await getShowcaseTool.handler(memoryBackend(sampleView()).backend, { mapId: 'm1' } as never);
    expect(out).toContain('# Showcase (published) — written from abc1234');
    expect(out).toContain('Product manager [pm] → chapters 0');
    expect(out).toContain('## 0. The planning loop (4 min, published) [id: c1]');
    expect(out).toContain('packages/core/src/compute.ts test "rolls up"');
    expect(out).toContain('Dive: Weighted rollup');
    expect(out).not.toContain('My private dive');
    expect(out).toContain('Suggested dive topics, not written yet: How the weights are picked');
    // Showcase 10/12: a flagged chapter says so, and the Freshness line sums it up.
    expect(out).toContain('⚠ May be out of date — PR #42 changed packages/core/src/compute.ts; being re-checked');
    expect(out).toContain('Freshness: 1 section being re-checked · Last checked');
    const none = await getShowcaseTool.handler(memoryBackend({ showcase: null, chapters: [] }).backend, { mapId: 'm1' } as never);
    expect(none).toContain('no showcase');
  });

  it('update_showcase_chapter forwards only the given fields and round-trips them', async () => {
    const { backend, calls } = memoryBackend(sampleView());
    const out = await updateShowcaseChapterTool.handler(backend, {
      mapId: 'm1',
      chapterId: 'c1',
      title: 'The loop',
      readingMinutes: 5,
      sources: [{ path: 'docs/product-vision.md', section: 'Core' }],
    } as never);
    expect(calls).toEqual([
      { mapId: 'm1', chapterId: 'c1', fields: { title: 'The loop', readingMinutes: 5, sources: [{ path: 'docs/product-vision.md', section: 'Core' }] } },
    ]);
    expect(out).toContain('## 0. The loop (5 min, published)');
    const after = await getShowcaseTool.handler(backend, { mapId: 'm1' } as never);
    expect(after).toContain('docs/product-vision.md § Core');
    expect(await updateShowcaseChapterTool.handler(backend, { mapId: 'm1', chapterId: 'c1' } as never)).toContain('Nothing to change');
  });

  it('update_showcase_chapter round-trips the suggested dive topics (Showcase 7/12)', async () => {
    const { backend, calls } = memoryBackend(sampleView());
    await updateShowcaseChapterTool.handler(backend, { mapId: 'm1', chapterId: 'c1', diveTopics: ['Why weights', 'Leaf rules'] } as never);
    expect(calls).toEqual([{ mapId: 'm1', chapterId: 'c1', fields: { diveTopics: ['Why weights', 'Leaf rules'] } }]);
    expect(await getShowcaseTool.handler(backend, { mapId: 'm1' } as never)).toContain('Suggested dive topics, not written yet: Why weights; Leaf rules');
    const schema = z.object(updateShowcaseChapterTool.schema);
    expect(() => schema.parse({ mapId: 'm', chapterId: 'c', diveTopics: [''] })).toThrow();
  });

  it('update_showcase_chapter schema rejects a bad status and a source without a path', () => {
    const schema = z.object(updateShowcaseChapterTool.schema);
    expect(() => schema.parse({ mapId: 'm', chapterId: 'c', status: 'live' })).toThrow();
    expect(() => schema.parse({ mapId: 'm', chapterId: 'c', sources: [{ section: 'x' }] })).toThrow();
    expect(schema.parse({ mapId: 'm', chapterId: 'c', example: null, status: 'draft' })).toMatchObject({ example: null, status: 'draft' });
  });

  it('list_showcase_suggestions renders both kinds and filters by status', async () => {
    const base = { showcaseId: 's1', suggestedBy: 'u2', decidedBy: null, decidedAt: null, createdAt: T };
    const suggestions: ShowcaseSuggestion[] = [
      { ...base, id: 'x1', kind: 'keep-dive', chapterId: 'c1', paragraph: null, diveId: 'd2', text: null, status: 'pending' },
      { ...base, id: 'x2', kind: 'text-fix', chapterId: 'c1', paragraph: 0, diveId: null, text: 'Estimates roll up by effort.', status: 'pending' },
      { ...base, id: 'x3', kind: 'text-fix', chapterId: 'c1', paragraph: null, diveId: null, text: 'New.', status: 'rejected', decidedBy: 'u1', decidedAt: T },
    ];
    const { backend } = memoryBackend(sampleView(), suggestions);
    const all = await listShowcaseSuggestionsTool.handler(backend, { mapId: 'm1' } as never);
    expect(all).toContain('3 showcase suggestion(s)');
    expect(all).toContain('keep dive d2 (chapter c1)');
    expect(all).toContain('paragraph 0');
    expect(all).toContain('Proposed: Estimates roll up by effort.');
    expect(all).toContain('[rejected] text fix for chapter c1, whole body');
    const pending = await listShowcaseSuggestionsTool.handler(backend, { mapId: 'm1', status: 'pending' } as never);
    expect(pending).toContain('2 showcase suggestion(s)');
    expect(await listShowcaseSuggestionsTool.handler(backend, { mapId: 'm1', status: 'approved' } as never)).toContain('No approved');
  });

  it('get_showcase lists the draft\'s open questions', async () => {
    const view = sampleView();
    view.showcase!.status = 'draft';
    view.showcase!.openQuestions = ['**Score formula.** Is the training half dropped?'];
    const out = await getShowcaseTool.handler(memoryBackend(view).backend, { mapId: 'm1' } as never);
    expect(out).toContain('# Showcase (draft)');
    expect(out).toContain('## Open questions\n1. **Score formula.** Is the training half dropped?');
  });

  it('draft_showcase forwards the audience and says whether it created the ticket', async () => {
    const calls: Array<{ mapId: string; input: { audience?: string } }> = [];
    let created = true;
    const backend = {
      draftShowcase: async (mapId: string, input: { audience?: string }) => {
        calls.push({ mapId, input });
        return { node: { id: 'n1', text: 'Showcase draft: write …', status: 'todo' }, created };
      },
    } as unknown as ToolBackend;
    expect(await draftShowcaseTool.handler(backend, { mapId: 'm1', audience: 'a new PM' } as never)).toContain('Created the draft ticket');
    created = false;
    expect(await draftShowcaseTool.handler(backend, { mapId: 'm1' } as never)).toContain('already open');
    expect(calls).toEqual([
      { mapId: 'm1', input: { audience: 'a new PM' } },
      { mapId: 'm1', input: {} },
    ]);
    expect(allTools.map((t) => t.name)).toContain('draft_showcase');
    expect(() => z.object(draftShowcaseTool.schema).parse({ mapId: 'm', audience: 'x'.repeat(201) })).toThrow();
  });
  it('get_showcase says when it is the quick version; a full one does not', async () => {
    const view = sampleView();
    expect(await getShowcaseTool.handler(memoryBackend(view).backend, { mapId: 'm1' } as never)).not.toContain('Quick version');
    view.showcase!.quick = true;
    view.showcase!.status = 'draft';
    const out = await getShowcaseTool.handler(memoryBackend(view).backend, { mapId: 'm1' } as never);
    expect(out).toContain('Quick version — written from the README, docs and map, not from the code');
    expect(out).toContain('draft_showcase');
  });

  it('build_quick_showcase builds it for the map and says how it was written', async () => {
    const calls: string[] = [];
    let result = { showcase: sampleView().showcase!, chapters: 4, via: 'ai' as 'ai' | 'assembled', fallback: null as string | null };
    const backend = {
      buildQuickShowcase: async (mapId: string) => {
        calls.push(mapId);
        return result;
      },
    } as unknown as ToolBackend;
    expect(await buildQuickShowcaseTool.handler(backend, { mapId: 'm1' } as never)).toContain("4 chapter(s), by the map's AI");
    result = { ...result, via: 'assembled', fallback: 'timeout' };
    expect(await buildQuickShowcaseTool.handler(backend, { mapId: 'm1' } as never)).toContain('assembled without a model (the AI failed: timeout)');
    expect(calls).toEqual(['m1', 'm1']);
    expect(allTools.map((t) => t.name)).toContain('build_quick_showcase');
  });

  it('import_showcase_draft imports the map\'s draft through the backend and says what came in', async () => {
    const calls: string[] = [];
    const backend = {
      importShowcaseDraft: async (mapId: string) => {
        calls.push(mapId);
        return { imported: true as const, chapters: 6, openQuestions: 5 };
      },
    } as unknown as ToolBackend;
    const out = await importShowcaseDraftTool.handler(backend, { mapId: 'm1' } as never);
    expect(out).toContain('6 chapter(s), 5 open question(s)');
    expect(calls).toEqual(['m1']);
    expect(() => z.object(importShowcaseDraftTool.schema).parse({})).toThrow();
    expect(allTools.map((t) => t.name)).toContain('import_showcase_draft');
  });

  it('add_answer_to_docs round trip: the question goes to the backend; merged / waiting say so with the PR and the reasons', async () => {
    const change = {
      id: 'c1',
      mapId: 'm1',
      source: 'ask' as const,
      askedBy: 'u1',
      askedByName: 'Dan',
      topic: 'Describe the API',
      path: 'docs/api.md',
      heading: 'REST API',
      anchor: 'rest-api',
      created: true,
      section: '# REST API',
      replaced: null,
      sources: ['src/index.ts'],
      status: 'merged' as DocChange['status'],
      check: { verdict: 'pass' as const, reasons: [] as string[] },
      reasons: [] as string[],
      pr: { number: 12, url: 'https://forge/pr/12' },
      branch: 'mindblown/docs-api',
      mergeCommit: 'abc',
      revertPr: null,
      createdAt: '2026-12-02T10:00:00Z',
      mergedAt: '2026-12-02T10:01:00Z',
    } satisfies DocChange;
    const calls: Array<[string, string]> = [];
    let next: DocChange = change;
    const backend = {
      addAnswerToDocs: async (mapId: string, question: string) => {
        calls.push([mapId, question]);
        return next;
      },
      listDocChanges: async () => [change, { ...change, id: 'c2', status: 'waiting', created: false, heading: 'Testing', reasons: ['check: tells agents to skip tests'] }],
    } as unknown as ToolBackend;

    const merged = await addAnswerToDocsTool.handler(backend, { mapId: 'm1', question: 'Describe the API' } as never);
    expect(calls).toEqual([['m1', 'Describe the API']]);
    expect(merged).toContain('Merged: new doc docs/api.md');
    expect(merged).toContain('PR #12 https://forge/pr/12');
    expect(merged).toContain('Second check: pass');

    next = { ...change, status: 'waiting', check: { verdict: 'fail', reasons: ['tells agents to skip tests'] }, reasons: ['check: tells agents to skip tests'] };
    const waits = await addAnswerToDocsTool.handler(backend, { mapId: 'm1', question: 'x' } as never);
    expect(waits).toContain('The PR waits for a person.');
    expect(waits).toContain('why: check: tells agents to skip tests');

    const list = await listDocChangesTool.handler(backend, { mapId: 'm1' } as never);
    expect(list).toContain('2 doc change(s)');
    expect(list).toContain('docs/api.md (new file): merged on its own 2026-12-02');
    expect(list).toContain('"Testing" in docs/api.md: waits for a person');
    expect(allTools.map((t) => t.name)).toEqual(expect.arrayContaining(['add_answer_to_docs', 'list_doc_changes']));
  });

  it('fill_docs round trip: reads the state; start runs the gap check and answers the gap list; list_doc_changes names fill pages', async () => {
    const gap = docsGapCheck([{ path: 'README.md', text: '# Navy\n\nA ship tracker.\n' }]);
    const calls: string[] = [];
    const backend = {
      getDocsFill: async (mapId: string) => {
        calls.push(`get ${mapId}`);
        return { enabled: false, canFill: true, reason: null, message: null, openTicket: null, started: false, offer: true };
      },
      startDocsFill: async (mapId: string) => {
        calls.push(`start ${mapId}`);
        return { node: { id: 'n9', text: 'Fill the docs: …' }, created: true, gap, message: 'Ticket created: “Fill the docs: …” — 6 pages to write.' };
      },
      listDocChanges: async () => [
        {
          id: 'f1', mapId: 'm1', source: 'fill', askedBy: null, askedByName: null, topic: 'API', path: 'docs/api.md', heading: 'API', anchor: 'api',
          created: true, section: '# API', replaced: null, sources: ['src/server.ts'], status: 'merged', check: { verdict: 'pass', reasons: [] }, reasons: [],
          pr: { number: 7, url: 'https://forge/pr/7' }, branch: 'b', mergeCommit: 'm', revertPr: null, createdAt: '2026-12-02T10:00:00Z', mergedAt: '2026-12-02T10:05:00Z',
        } satisfies DocChange,
      ],
    } as unknown as ToolBackend;

    const state = await fillDocsTool.handler(backend, { mapId: 'm1' } as never);
    expect(state).toContain('docsFill setting: off');
    expect(state).toContain('No fill has run yet.');
    expect(state).toContain('start: true');

    const started = await fillDocsTool.handler(backend, { mapId: 'm1', start: true } as never);
    expect(started).toContain('Ticket created');
    expect(started).toContain('[ticket id: n9]');
    expect(started).toContain('- **API**: missing — write `docs/api.md`');
    expect(calls).toEqual(['get m1', 'start m1']);

    expect(await listDocChangesTool.handler(backend, { mapId: 'm1' } as never)).toContain('docs/api.md (new file): merged on its own 2026-12-02 · PR #7 https://forge/pr/7 · docs fill (API)');
    expect(z.object(fillDocsTool.schema).safeParse({ mapId: 'm', start: 'yes' }).success).toBe(false);
    expect(allTools.map((t) => t.name)).toContain('fill_docs');
  });

  it('draft_showcase says when the first draft started a docs fill', async () => {
    const gap = docsGapCheck([]);
    const backend = {
      draftShowcase: async () => ({
        node: { id: 'n1', text: 'Showcase draft', status: 'todo' },
        created: true,
        docsFill: { node: { id: 'n2', text: 'Fill the docs' }, created: true, gap, message: 'Ticket created: “Fill the docs”.' },
      }),
    } as unknown as ToolBackend;
    const out = await draftShowcaseTool.handler(backend, { mapId: 'm1' } as never);
    expect(out).toContain("Docs fill (the map's docsFill setting):");
    expect(out).toContain('[ticket id: n2]');
    expect(out).toContain('- **Glossary**: missing — write `docs/glossary.md`');
  });
});

describe('list_reader_asks (#811)', () => {
  it('round trip: the backend\'s list (scoped by the server) comes back one line per question, with how it went', async () => {
    const ask: ReaderAsk = {
      id: 'a1', mapId: 'm1', userId: 'u1', userName: 'Maren', question: 'How does capture work?', answer: 'Through pcap.\n\nSources: src/capture.rs',
      outcome: 'answered', toolCalls: [{ name: 'read_doc', args: { path: 'docs/arch.md' } }, { name: 'read_repo_file', args: { path: 'src/capture.rs' } }],
      steps: 3, error: null, provider: 'ollama', model: 'qwen', page: 'docs/arch.md', chapterId: null, durationMs: 41_000,
      docs: 'added', docsNote: null, docChangeId: 'c9', rating: null, ratingNote: null, ratingNodeId: null, createdAt: T,
    };
    const calls: string[] = [];
    const backend = {
      listReaderAsks: async (mapId: string) => {
        calls.push(mapId);
        return [ask, { ...ask, id: 'a2', userName: null, outcome: 'step_limit', answer: '', docs: 'skipped', docsNote: 'a follow-up question', docChangeId: null, rating: 'down', ratingNote: 'It never answered', ratingNodeId: 'n7' }];
      },
    } as unknown as ToolBackend;
    const out = await listReaderAsksTool.handler(backend, { mapId: 'm1' } as never);
    expect(calls).toEqual(['m1']);
    expect(out).toContain('2 reader question(s)');
    expect(out).toContain('Maren on docs/arch.md: "How does capture work?" → answered · 3 step(s), 41 s · ollama/qwen · tools: read_doc, read_repo_file · docs: added [doc change c9] [id: a1]');
    expect(out).toContain('Answer: Through pcap. Sources: src/capture.rs');
    expect(out).toContain('someone on docs/arch.md: "How does capture work?" → step_limit');
    expect(out).toContain('docs: skipped (a follow-up question) · rated down ("It never answered") [ticket n7] [id: a2]');
    expect(allTools.map((t) => t.name)).toContain('list_reader_asks');

    const empty = { listReaderAsks: async () => [] } as unknown as ToolBackend;
    expect(await listReaderAsksTool.handler(empty, { mapId: 'm1' } as never)).toBe('No reader questions you may see on this map.');
  });

  it('with a product: the questions asked in its wiki', async () => {
    const calls: string[] = [];
    const backend = {
      listProductReaderAsks: async (productId: string) => {
        calls.push(productId);
        return [];
      },
    } as unknown as ToolBackend;
    expect(await listReaderAsksTool.handler(backend, { productId: 'p1' } as never)).toBe('No reader questions you may see on this product.');
    expect(calls).toEqual(['p1']);
    await expect(listReaderAsksTool.handler(backend, {} as never)).rejects.toThrow('mapId is required');
  });
});
