/**
 * Prior art 3/3: ai_braindump and ai_plan_questions pass an optional
 * prior-art report through to /api/ai/braindump(/questions) as `priorArt`,
 * and leave it out of the body when none is given.
 */

import { describe, it, expect, vi } from 'vitest';
import { createMindblownMcpServer, runWithApiContext } from '../index.js';

interface Registered {
  handler: (args: unknown, extra: unknown) => Promise<{ content: Array<{ text: string }> }>;
}

const tool = (name: string) =>
  (createMindblownMcpServer() as unknown as { _registeredTools: Record<string, Registered> })._registeredTools[name];

type Call = { method: string; url: string; payload?: unknown };

async function run(name: string, args: Record<string, unknown>) {
  const calls: Call[] = [];
  const injector = vi.fn(async (call: { method?: string; url: string; payload?: unknown }) => {
    const c = { method: call.method ?? 'GET', url: call.url, payload: typeof call.payload === 'string' ? JSON.parse(call.payload) : call.payload };
    calls.push(c);
    const body =
      c.url === '/api/ai/braindump/questions'
        ? { questions: ['Fork Bakesy or BreadCo?'] }
        : c.url === '/api/ai/braindump'
          ? { tree: [{ text: 'Fork Bakesy', estimate: 1, children: [] }] }
          : { error: { code: 'NOT_FOUND', message: c.url } };
    return { statusCode: 200, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } };
  });
  const res = await runWithApiContext({ baseUrl: 'http://unused.invalid', token: 'mb_test', injector }, () =>
    tool(name).handler({ mapId: 'm1', ...args }, {}),
  );
  return { text: res.content[0].text, calls };
}

const REPORT = '# Prior art: bread\n\n## Verdict\n**Adapt existing** — fork Bakesy.';

describe('priorArt on ai_braindump / ai_plan_questions', () => {
  it('ai_braindump sends the report as priorArt', async () => {
    const { text, calls } = await run('ai_braindump', { parentId: 'root', prose: 'Bread online', apply: false, priorArt: REPORT });
    expect(text).toContain('Fork Bakesy');
    expect(calls[0].url).toBe('/api/ai/braindump');
    expect(calls[0].payload).toMatchObject({ mapId: 'm1', parentId: 'root', prose: 'Bread online', priorArt: REPORT });
  });

  it('ai_plan_questions sends the report as priorArt', async () => {
    const { text, calls } = await run('ai_plan_questions', { prose: 'Bread online', priorArt: REPORT });
    expect(text).toContain('Fork Bakesy or BreadCo?');
    expect(calls[0].payload).toEqual({ mapId: 'm1', prose: 'Bread online', priorArt: REPORT });
  });

  it('without a report the body has no priorArt', async () => {
    const a = await run('ai_braindump', { parentId: 'root', prose: 'Bread online', apply: false });
    expect(a.calls[0].payload).not.toHaveProperty('priorArt');
    const q = await run('ai_plan_questions', { prose: 'Bread online' });
    expect(q.calls[0].payload).toEqual({ mapId: 'm1', prose: 'Bread online' });
  });
});
