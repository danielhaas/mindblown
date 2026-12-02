import { describe, expect, it } from 'vitest';
import type { RepoFilePage, RepoSearchResult, ToolBackend } from '../../backend.js';
import { allTools } from '../../index.js';
import { readRepoFileTool, searchRepoTool } from '../repoCode.js';

const REPO = { owner: 'o', name: 'r', branch: 'main' };

function page(over: Partial<RepoFilePage> = {}): RepoFilePage {
  return {
    repo: REPO,
    path: 'src/push.ts',
    sha: 'abc',
    size: 60,
    webUrl: 'https://github.com/o/r/blob/main/src/push.ts',
    startLine: 9,
    endLine: 11,
    totalLines: 40,
    text: 'export function sendPush() {\n  return fcm.send();\n}',
    ...over,
  };
}

describe('read_repo_file / search_repo', () => {
  it('are registered on the shared (MCP) surface', () => {
    const names = allTools.map((t) => t.name);
    expect(names).toContain('read_repo_file');
    expect(names).toContain('search_repo');
  });

  it('read_repo_file forwards path + paging and prints numbered lines with the next offset', async () => {
    const calls: unknown[][] = [];
    const backend = {
      readRepoFile: async (...a: unknown[]) => {
        calls.push(a);
        return page();
      },
    } as unknown as ToolBackend;
    const out = await readRepoFileTool.handler(backend, { mapId: 'm', path: 'src/push.ts', offset: 9, limit: 3 });
    expect(calls).toEqual([['m', 'src/push.ts', { offset: 9, limit: 3 }]]);
    expect(out).toContain('# src/push.ts (60 bytes, 40 lines) — o/r @ main');
    expect(out).toContain(' 9  export function sendPush() {');
    expect(out).toContain('11  }');
    expect(out).toContain('call read_repo_file again with offset 12');
  });

  it('read_repo_file: the last page has no continuation; past the end says so', async () => {
    const last = await readRepoFileTool.handler({ readRepoFile: async () => page({ startLine: 38, endLine: 40 }) } as unknown as ToolBackend, { mapId: 'm', path: 'p' });
    expect(last).not.toContain('again with offset');
    const past = await readRepoFileTool.handler({ readRepoFile: async () => page({ startLine: 50, endLine: 49, text: '' }) } as unknown as ToolBackend, { mapId: 'm', path: 'p' });
    expect(past).toContain('No lines from 50 — the file has 40');
  });

  it('search_repo forwards query + glob and prints path:line hits and why it may be incomplete', async () => {
    const calls: unknown[][] = [];
    const res: RepoSearchResult = {
      repo: REPO,
      query: 'sendPush',
      pathGlob: '*.ts',
      method: 'tree',
      matches: [{ path: 'src/push.ts', line: 9, text: 'export function sendPush() {' }],
      filesScanned: 12,
      incomplete: 'stopped at 100 matches — narrow the query or pathGlob',
    };
    const backend = {
      searchRepo: async (...a: unknown[]) => {
        calls.push(a);
        return res;
      },
    } as unknown as ToolBackend;
    const out = await searchRepoTool.handler(backend, { mapId: 'm', query: 'sendPush', pathGlob: '*.ts' });
    expect(calls).toEqual([['m', 'sendPush', '*.ts']]);
    expect(out).toContain('1 match for "sendPush" in o/r @ main, files *.ts (12 files read, tree walk)');
    expect(out).toContain('src/push.ts:9: export function sendPush() {');
    expect(out).toContain('NOTE: may be incomplete — stopped at 100 matches');
  });

  it('a refusal from the backend (AI policy, binary file) surfaces as the thrown error', async () => {
    const backend = {
      readRepoFile: async () => {
        throw new Error("This map's AI policy allows only the local model");
      },
    } as unknown as ToolBackend;
    await expect(readRepoFileTool.handler(backend, { mapId: 'm', path: 'a.ts' })).rejects.toThrow(/AI policy/);
  });
});
