/**
 * read_repo_file / search_repo over MCP: the tools call the REST routes
 * that gate on the map's AI policy, and a policy refusal reaches the agent.
 */

import { describe, it, expect, vi } from 'vitest';
import { createMindblownMcpServer, runWithApiContext } from '../index.js';

interface Registered {
  handler: (args: unknown, extra: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
}

function tools(): Record<string, Registered> {
  return (createMindblownMcpServer() as unknown as { _registeredTools: Record<string, Registered> })._registeredTools;
}

function injectorAnswering(statusCode: number, body: unknown) {
  return vi.fn(async (_req: { url: string }) => ({ statusCode, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }));
}

const run = <T>(injector: ReturnType<typeof injectorAnswering>, fn: () => Promise<T>) =>
  runWithApiContext({ baseUrl: 'http://unused.invalid', token: 'mb_test', injector }, fn);

describe('repo code tools over MCP', () => {
  it('read_repo_file calls GET /repo/file with path and paging', async () => {
    const injector = injectorAnswering(200, {
      repo: { owner: 'o', name: 'r', branch: 'main' },
      path: 'src/a b.ts',
      sha: 's1',
      size: 10,
      webUrl: 'u',
      startLine: 5,
      endLine: 5,
      totalLines: 9,
      text: 'const x = 1;',
    });
    const res = await run(injector, () => tools().read_repo_file.handler({ mapId: 'm1', path: 'src/a b.ts', offset: 5, limit: 1 }, {}));
    const url = new URL(injector.mock.calls[0][0].url, 'http://x');
    expect(url.pathname).toBe('/api/maps/m1/repo/file');
    expect(Object.fromEntries(url.searchParams)).toEqual({ path: 'src/a b.ts', offset: '5', limit: '1' });
    expect(res.content[0].text).toContain('5  const x = 1;');
  });

  it('search_repo calls GET /repo/search with q and pathGlob', async () => {
    const injector = injectorAnswering(200, {
      repo: { owner: 'o', name: 'r', branch: 'main' },
      query: 'push',
      pathGlob: 'src/**',
      method: 'forge',
      matches: [{ path: 'src/push.ts', line: 3, text: 'push()' }],
      filesScanned: 1,
      incomplete: null,
    });
    const res = await run(injector, () => tools().search_repo.handler({ mapId: 'm1', query: 'push', pathGlob: 'src/**' }, {}));
    const url = new URL(injector.mock.calls[0][0].url, 'http://x');
    expect(url.pathname).toBe('/api/maps/m1/repo/search');
    expect(Object.fromEntries(url.searchParams)).toEqual({ q: 'push', pathGlob: 'src/**' });
    expect(res.content[0].text).toContain('src/push.ts:3: push()');
  });

  it('an AI-policy refusal from the route reaches the agent as the error', async () => {
    const injector = injectorAnswering(503, { error: { code: 'AI_POLICY', policy: 'local', message: "This map's AI policy allows only the local model — its repo code cannot go to this AI." } });
    const res = await run(injector, () => tools().search_repo.handler({ mapId: 'm1', query: 'push' }, {})).catch((err: Error) => ({
      content: [{ text: err.message }],
    }));
    expect(res.content[0].text).toContain('allows only the local model');
  });
});
