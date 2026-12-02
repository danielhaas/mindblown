/**
 * The doc-drift sweep's per-doc pieces: the model loop's caps, the reply
 * parser, the evidence filter, the doc order and the open-ticket lookup.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../db/connection.js', () => ({ db: {} }));
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));

import { checkDoc, docsToCheck, keepEvidenced, MAX_STEPS, openTicketFor, parseDocCheckReply } from '../docDrift.js';
import type { ChatProvider, ProviderEvent, RunTurnOptions } from '../../ai/providers/types.js';
import type { Node } from '@mindblown/core';

/** A model that searches forever unless it gets no tools. */
function searcher() {
  const turns: RunTurnOptions[] = [];
  const provider: ChatProvider = {
    name: 'anthropic',
    model: 'stub',
    complete: vi.fn(),
    async *runTurn(opts): AsyncIterable<ProviderEvent> {
      turns.push(opts);
      if (opts.tools.length > 0) {
        yield { type: 'tool_call', toolCall: { id: `c${turns.length}`, name: 'search_repo', args: { query: 'x' } } };
        return;
      }
      yield { type: 'text_delta', text: '{"summary": "", "contradictions": []}' };
    },
  };
  return { provider, turns };
}

describe('checkDoc', () => {
  it('stops at MAX_STEPS tool turns and asks for the answer without tools', async () => {
    const { provider, turns } = searcher();
    const io = { executeTool: vi.fn(async () => 'no matches') };
    const r = await checkDoc(provider, { path: 'README.md', text: '# Hi' }, io);
    expect(turns).toHaveLength(MAX_STEPS + 1);
    expect(turns.at(-1)!.tools).toEqual([]);
    expect(io.executeTool).toHaveBeenCalledTimes(MAX_STEPS);
    expect(r.contradictions).toEqual([]);
  });

  it('stops early when the token budget is used up', async () => {
    const { provider, turns } = searcher();
    const io = { executeTool: vi.fn(async () => 'y'.repeat(40_000)) };
    await checkDoc(provider, { path: 'README.md', text: '# Hi' }, io, 15_000);
    expect(turns.length).toBeLessThan(MAX_STEPS);
    expect(turns.at(-1)!.tools).toEqual([]);
  });

  it('the tools offered have no mapId — the server sets it', async () => {
    const { provider, turns } = searcher();
    await checkDoc(provider, { path: 'a.md', text: '' }, { executeTool: async () => '' });
    expect(turns[0].tools.map((t) => t.name).sort()).toEqual(['read_repo_file', 'search_repo']);
    for (const t of turns[0].tools) expect(t.schema).not.toHaveProperty('mapId');
  });

  it('throws when the answer is not the JSON asked for', async () => {
    const provider: ChatProvider = {
      name: 'ollama',
      model: 'stub',
      complete: vi.fn(),
      async *runTurn(): AsyncIterable<ProviderEvent> {
        yield { type: 'text_delta', text: 'The doc looks fine to me.' };
      },
    };
    await expect(checkDoc(provider, { path: 'a.md', text: '' }, { executeTool: async () => '' })).rejects.toThrow(/JSON/);
  });
});

describe('parseDocCheckReply / keepEvidenced', () => {
  it('reads the object out of fences, drops claimless entries, normalises paths and lines', () => {
    const r = parseDocCheckReply('```json\n{"summary":"s","contradictions":[{"claim":"A","actual":"B","evidence":[{"path":"./src/a.ts","line":"3","detail":"d"}]},{"actual":"no claim"}]}\n```');
    expect(r).toEqual({ summary: 's', contradictions: [{ claim: 'A', actual: 'B', evidence: [{ path: 'src/a.ts', line: null, detail: 'd' }] }] });
    expect(parseDocCheckReply('{"summary": "x"}')).toBeNull();
  });

  it('keeps only evidence that is a file of the repo, never the doc itself', () => {
    const files = new Set(['src/a.ts', 'README.md']);
    const kept = keepEvidenced(
      [
        { claim: 'A', actual: 'B', evidence: [{ path: 'src/a.ts', line: 1, detail: '' }, { path: 'src/nope.ts', line: 1, detail: '' }] },
        { claim: 'C', actual: 'D', evidence: [{ path: 'README.md', line: 2, detail: '' }] },
        { claim: 'E', actual: 'F', evidence: [] },
      ],
      files,
      'README.md',
    );
    expect(kept).toEqual([{ claim: 'A', actual: 'B', evidence: [{ path: 'src/a.ts', line: 1, detail: '' }] }]);
  });
});

describe('docsToCheck / openTicketFor', () => {
  const doc = (path: string) => ({ path, sha: path, size: 1 });

  it('never-checked first (root README leading), then the oldest check; no changelogs, licences or vendored docs', () => {
    const order = docsToCheck(
      [doc('docs/b.md'), doc('CHANGELOG.md'), doc('node_modules/x/README.md'), doc('.github/PULL_REQUEST_TEMPLATE.md'), doc('README.md'), doc('docs/a.md'), doc('LICENSE.md')],
      new Map([['README.md', '2026-11-25T00:00:00Z'], ['docs/b.md', '2026-11-18T00:00:00Z']]),
    ).map((d) => d.path);
    expect(order).toEqual(['docs/a.md', 'docs/b.md', 'README.md']);
  });

  it('finds the open sweep ticket of a doc, by tag and title or by an earlier run', () => {
    const isDone = (s: string | null) => s === 'done';
    const n = (id: string, text: string, tags: string[], status: string | null = null) => ({ id, text, tags, status, deletedAt: null }) as unknown as Node;
    const nodes = [
      n('1', 'Docs: docs/README.md is stale', ['doc-drift']),
      n('2', 'Docs: README.md describes Clerk', ['doc-drift'], 'done'),
      n('3', 'Docs: README.md describes Stripe', []),
      n('4', 'Rewrite the readme', []),
    ];
    expect(openTicketFor('README.md', nodes, new Set(), isDone)).toBeNull();
    expect(openTicketFor('docs/README.md', nodes, new Set(), isDone)?.id).toBe('1');
    expect(openTicketFor('README.md', nodes, new Set(['4']), isDone)?.id).toBe('4');
  });
});
