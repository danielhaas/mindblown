/**
 * Prior-art service: the link check, the refusals (nothing written), and
 * one run end to end over a mocked Claude — pause_turn continued, search
 * results collected, the report checked, stored and attached.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({
  available: true,
  outage: null as null | { reason: string; until: Date },
  policy: 'any' as string,
  responses: [] as unknown[],
  requests: [] as unknown[],
  getNode: vi.fn(),
  addAttachment: vi.fn(),
  storeMediaBytes: vi.fn(),
  discardStoredMedia: vi.fn(),
  broadcast: vi.fn(),
}));

vi.mock('../providers/anthropic.js', () => ({
  get anthropicAvailable() {
    return m.available;
  },
  anthropicProvider: { model: 'claude-test' },
  anthropicClient: () => ({
    messages: {
      stream: (params: { messages: unknown[] }) => {
        m.requests.push(JSON.parse(JSON.stringify(params)));
        const next = m.responses.shift();
        return { finalMessage: async () => next };
      },
    },
  }),
}));
vi.mock('../providers/fallback.js', () => ({ claudeOutage: () => m.outage }));
vi.mock('../policy.js', () => ({ getMapAiPolicy: async () => m.policy }));
vi.mock('../../db/nodes.js', () => ({ getNode: m.getNode, addAttachment: m.addAttachment }));
vi.mock('../../ws.js', () => ({ broadcast: m.broadcast }));
vi.mock('../../lib/media.js', () => ({
  mediaDir: () => '/tmp/media',
  storeMediaBytes: m.storeMediaBytes,
  discardStoredMedia: m.discardStoredMedia,
}));

import { __resetPriorArtRuns, checkLinks, priorArtStatus, searchError, startPriorArtRun } from '../priorArt.js';

const NODES: Record<string, { id: string; mapId: string; parentId: string | null; text: string; description?: unknown }> = {
  root: { id: 'root', mapId: 'm1', parentId: null, text: 'MindBlown' },
  n1: {
    id: 'n1',
    mapId: 'm1',
    parentId: 'root',
    text: 'Offline sync for mindmaps',
    description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'CRDT based' }] }] },
  },
};

async function settle(nodeId: string): Promise<void> {
  for (let i = 0; i < 100 && priorArtStatus(nodeId)?.state === 'running'; i++) await new Promise((r) => setTimeout(r, 5));
}

beforeEach(() => {
  __resetPriorArtRuns();
  m.available = true;
  m.outage = null;
  m.policy = 'any';
  m.responses = [];
  m.requests = [];
  m.getNode.mockReset().mockImplementation(async (id: string) => NODES[id] ?? null);
  m.addAttachment.mockReset();
  m.storeMediaBytes.mockReset();
  m.discardStoredMedia.mockReset();
  m.broadcast.mockReset();
});

describe('checkLinks', () => {
  it('strips a URL that is not among the search results and marks its line', () => {
    const results = new Map([['https://automerge.org', 'Automerge']]);
    const md = [
      '- **Automerge** — CRDT library. [Automerge](https://automerge.org/)',
      '- **Madeup** — does not exist. [Madeup](https://madeup.example/x)',
      '- Also see https://invented.example/page.',
    ].join('\n');
    const out = checkLinks(md, results);
    const lines = out.markdown.split('\n');
    expect(lines[0]).toBe('- **Automerge** — CRDT library. [Automerge](https://automerge.org/)');
    expect(lines[1]).toBe('- **Madeup** — does not exist. Madeup (source not found in search results)');
    expect(lines[2]).toBe('- Also see . (source not found in search results)');
    expect(out.markdown).not.toContain('madeup.example');
    expect(out.markdown).not.toContain('invented.example');
    expect(out.sources).toEqual(['https://automerge.org/']);
    expect(out.removed).toEqual(['https://madeup.example/x', 'https://invented.example/page']);
  });

  it('keeps a bare or autolinked URL the searches returned', () => {
    const out = checkLinks('See <https://yjs.dev> and https://yjs.dev/docs#a.', new Set(['https://yjs.dev', 'https://yjs.dev/docs']));
    expect(out.markdown).toBe('See <https://yjs.dev> and https://yjs.dev/docs#a.');
    expect(out.removed).toEqual([]);
  });
});

describe('searchError', () => {
  it('reads an error object as a failure, a list or max_uses_exceeded as none', () => {
    expect(searchError({ type: 'web_search_tool_result', content: { type: 'web_search_tool_result_error', error_code: 'unavailable' } })).toBe('unavailable');
    expect(searchError({ type: 'web_search_tool_result', content: { error_code: 'max_uses_exceeded' } })).toBeNull();
    expect(searchError({ type: 'web_search_tool_result', content: [] })).toBeNull();
    expect(searchError({ type: 'text', text: 'x' })).toBeNull();
  });
});

describe('startPriorArtRun refusals', () => {
  it.each([
    ['local', 403, 'AI_POLICY', "This map allows only local AI; prior-art search needs Claude's web search"],
    ['none', 403, 'AI_POLICY', "This map allows no AI; prior-art search needs Claude's web search"],
  ])('aiPolicy %s → %s %s', async (policy, status, code, message) => {
    m.policy = policy;
    expect(await startPriorArtRun({ mapId: 'm1', nodeId: 'n1', userId: 'u1' })).toEqual({ status, code, message });
    expect(priorArtStatus('n1')).toBeNull();
    expect(m.storeMediaBytes).not.toHaveBeenCalled();
  });

  it('no Anthropic key → 503 AI_UNAVAILABLE', async () => {
    m.available = false;
    const r = await startPriorArtRun({ mapId: 'm1', nodeId: 'n1', userId: 'u1' });
    expect(r).toMatchObject({ status: 503, code: 'AI_UNAVAILABLE' });
    expect((r as { message: string }).message).toMatch(/^Prior-art search needs Claude, which is unavailable right now \(/);
    expect(m.requests).toHaveLength(0);
  });

  it('Claude in an outage → 503 AI_UNAVAILABLE naming the reason', async () => {
    m.outage = { reason: 'Claude: credit balance too low', until: new Date('2026-12-16T10:15:00Z') };
    const r = await startPriorArtRun({ mapId: 'm1', nodeId: 'n1', userId: 'u1' });
    expect(r).toMatchObject({ status: 503, code: 'AI_UNAVAILABLE' });
    expect((r as { message: string }).message).toContain('credit balance too low');
    expect(m.storeMediaBytes).not.toHaveBeenCalled();
  });

  it('a node on another map → 404', async () => {
    expect(await startPriorArtRun({ mapId: 'other', nodeId: 'n1', userId: 'u1' })).toMatchObject({ status: 404 });
  });
});

describe('a run', () => {
  it('continues a pause_turn, checks links, stores and attaches the report, broadcasts', async () => {
    m.responses = [
      {
        stop_reason: 'pause_turn',
        usage: { server_tool_use: { web_search_requests: 2 } },
        content: [
          { type: 'server_tool_use', id: 's1', name: 'web_search', input: { query: 'offline sync mindmap' } },
          {
            type: 'web_search_tool_result',
            tool_use_id: 's1',
            content: [
              { type: 'web_search_result', url: 'https://automerge.org/', title: 'Automerge', encrypted_content: 'x' },
              { type: 'web_search_result', url: 'https://yjs.dev', title: 'Yjs', encrypted_content: 'y' },
            ],
          },
        ],
      },
      {
        stop_reason: 'end_turn',
        usage: { server_tool_use: { web_search_requests: 1 } },
        content: [
          { type: 'text', text: 'Let me write it up.\n\n' },
          {
            type: 'text',
            text: '# Prior art: offline sync\n\n## Findings\n- **Automerge** — CRDTs. [Automerge](https://automerge.org)\n- **Ghost** — made up. [Ghost](https://ghost.example)\n\n## Verdict\n**Adapt existing** — Automerge.',
          },
        ],
      },
    ];
    m.storeMediaBytes.mockResolvedValue({ id: 'med1', url: 'https://mb/api/media/med1/x.md.bin', contentType: 'text/markdown', size: 100 });
    m.addAttachment.mockImplementation(async (_nodeId: string, input: { url: string }) => ({
      ...NODES.n1,
      attachments: [{ id: 'att-1', ...input }],
    }));

    const started = await startPriorArtRun({ mapId: 'm1', nodeId: 'n1', hint: 'open source only', userId: 'u1' });
    expect(started).toMatchObject({ state: 'running', nodeId: 'n1', mapId: 'm1' });

    // A second start while the first runs → 409 with the running run.
    const again = await startPriorArtRun({ mapId: 'm1', nodeId: 'n1', userId: 'u1' });
    expect(again).toMatchObject({ status: 409, code: 'ALREADY_RUNNING', run: { runId: (started as { runId: string }).runId } });

    await settle('n1');
    const run = priorArtStatus('n1');
    expect(run).toMatchObject({ state: 'done', attachmentId: 'att-1' });

    // The model saw text, description, ancestor path and hint; the tool is web_search.
    const first = m.requests[0] as { tools: { type: string; name: string; max_uses: number }[]; messages: { content: string }[] };
    expect(first.tools).toEqual([{ type: 'web_search_20260318', name: 'web_search', max_uses: 10 }]);
    const prompt = first.messages[0].content;
    expect(prompt).toContain('Offline sync for mindmaps');
    expect(prompt).toContain('CRDT based');
    expect(prompt).toContain('MindBlown');
    expect(prompt).toContain('open source only');
    // The pause_turn content went back as the assistant turn.
    const second = m.requests[1] as { messages: { role: string }[] };
    expect(second.messages.map((x) => x.role)).toEqual(['user', 'assistant']);

    const [, filename, type, bytes] = m.storeMediaBytes.mock.calls[0] as [string, string, string, Buffer];
    expect(filename).toMatch(/^Prior art — Offline sync for mindmaps — \d\d\.\d\d\.\d{4}\.md$/);
    expect(type).toBe('text/markdown');
    const md = bytes.toString('utf8');
    expect(md.startsWith('# Prior art: offline sync')).toBe(true);
    expect(md).toContain('[Automerge](https://automerge.org)');
    expect(md).not.toContain('ghost.example');
    expect(md).toContain('Ghost (source not found in search results)');
    expect(md).toContain('by claude-test with 3 web searches');
    expect(md).toContain('- Automerge — https://automerge.org');
    expect(m.addAttachment).toHaveBeenCalledWith('n1', expect.objectContaining({ kind: 'file', title: filename, mimeType: 'text/markdown' }), 'u1');
    expect(m.broadcast).toHaveBeenCalledWith('m1', expect.objectContaining({ type: 'prior-art:updated', nodeId: 'n1' }));
  });

  it('a web search error fails the run and writes nothing', async () => {
    m.responses = [
      {
        stop_reason: 'end_turn',
        usage: {},
        content: [{ type: 'web_search_tool_result', tool_use_id: 's1', content: { type: 'web_search_tool_result_error', error_code: 'too_many_requests' } }],
      },
    ];
    await startPriorArtRun({ mapId: 'm1', nodeId: 'n1', userId: 'u1' });
    await settle('n1');
    expect(priorArtStatus('n1')).toMatchObject({ state: 'failed', error: 'Web search failed (too_many_requests)' });
    expect(m.storeMediaBytes).not.toHaveBeenCalled();
    expect(m.broadcast).toHaveBeenCalledWith('m1', expect.objectContaining({ type: 'prior-art:updated' }));
  });

  it('a refusal fails the run', async () => {
    m.responses = [{ stop_reason: 'refusal', usage: {}, content: [] }];
    await startPriorArtRun({ mapId: 'm1', nodeId: 'n1', userId: 'u1' });
    await settle('n1');
    expect(priorArtStatus('n1')).toMatchObject({ state: 'failed', error: 'Claude declined to research this node' });
    expect(m.storeMediaBytes).not.toHaveBeenCalled();
  });
});
