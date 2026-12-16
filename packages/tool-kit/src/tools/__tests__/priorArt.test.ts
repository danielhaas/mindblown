import { describe, it, expect, vi } from 'vitest';
import { researchPriorArtTool, priorArtStatusTool, priorArtTools } from '../priorArt.js';
import { allTools } from '../../index.js';
import type { PriorArtRunView, ToolBackend } from '../../backend.js';

const running: PriorArtRunView = { runId: 'r1', nodeId: 'n1', mapId: 'm1', state: 'running', startedAt: '2026-12-16T10:00:00.000Z' };

function backend(status: PriorArtRunView | null = running) {
  return {
    researchPriorArt: vi.fn(async () => running),
    priorArtStatus: vi.fn(async () => status),
  };
}

describe('prior-art tools', () => {
  it('are registered', () => {
    const names = allTools.map((t) => t.name);
    for (const t of priorArtTools) expect(names).toContain(t.name);
  });

  it('research_prior_art starts a run with the hint and says where the report appears', async () => {
    const b = backend();
    const out = await researchPriorArtTool.handler(b as unknown as ToolBackend, { mapId: 'm1', nodeId: 'n1', hint: 'open source only' });
    expect(b.researchPriorArt).toHaveBeenCalledWith('m1', 'n1', 'open source only');
    expect(out).toContain('attachment "Prior art — … .md" on node n1');
    expect(out).toContain('running');
    expect(out).toContain('prior_art_status');
  });

  it('research_prior_art passes a refusal through', async () => {
    const b = { researchPriorArt: vi.fn(async () => { throw new Error("This map allows only local AI; prior-art search needs Claude's web search"); }) };
    await expect(researchPriorArtTool.handler(b as unknown as ToolBackend, { mapId: 'm1', nodeId: 'n1' })).rejects.toThrow(/only local AI/);
  });

  it('prior_art_status round-trips running → done with the attachment id for read_attachment', async () => {
    const r = await priorArtStatusTool.handler(backend() as unknown as ToolBackend, { mapId: 'm1', nodeId: 'n1' });
    expect(r).toContain('running');

    const done = { ...running, state: 'done' as const, finishedAt: '2026-12-16T10:02:00.000Z', attachmentId: 'att-9' };
    const b = backend(done);
    const out = await priorArtStatusTool.handler(b as unknown as ToolBackend, { mapId: 'm1', nodeId: 'n1' });
    expect(b.priorArtStatus).toHaveBeenCalledWith('m1', 'n1');
    expect(out).toContain('done');
    expect(out).toContain('read_attachment(mapId: "m1", nodeId: "n1", attachmentId: "att-9")');
  });

  it('prior_art_status shows a failure and "not running"', async () => {
    const failed = await priorArtStatusTool.handler(backend({ ...running, state: 'failed', error: 'Web search failed (unavailable)' }) as unknown as ToolBackend, { mapId: 'm1', nodeId: 'n1' });
    expect(failed).toContain('Failed: Web search failed (unavailable)');
    const none = await priorArtStatusTool.handler(backend(null) as unknown as ToolBackend, { mapId: 'm1', nodeId: 'n1' });
    expect(none).toMatch(/No prior-art run/);
  });
});
