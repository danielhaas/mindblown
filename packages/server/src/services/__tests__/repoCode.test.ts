/**
 * Repo code service: read_repo_file / search_repo on a GitHub and a Gitea
 * map (forge stubs) — the path guard, binary refusal, byte caps, the forge
 * search vs. tree walk, the per-tree result cache, and the AI-policy gate
 * that runs before anything is read.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  ctx: null as null | { owner: string; repo: string; token: string; forge: unknown },
  getRepoTree: vi.fn(),
  getBlob: vi.fn(),
  searchCode: vi.fn(),
  gate: vi.fn(async (_mapId: string, _consumer: string) => {}),
}));

vi.mock('../../lib/githubContext.js', () => ({ getForgeContextForMap: async () => mocks.ctx }));
vi.mock('@mindblown/integrations', () => {
  class ForgeApiError extends Error {
    constructor(
      readonly status: number,
      readonly body: string,
    ) {
      super(body);
    }
  }
  return { getRepoDefaultBranch: async () => 'main', ForgeApiError };
});
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
vi.mock('../../db/permissions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../db/permissions.js')>()),
  // Team onboarding 2/6: the viewer 'editor' has edit on the map, anyone else view.
  getPermission: async (_mapId: string, userId: string) => (userId === 'editor' ? 'edit' : 'view'),
}));
vi.mock('../../db/connection.js', () => ({
  db: { select: () => ({ from: () => ({ where: async () => [{ installation: null, owner: 'o', name: 'r' }] }) }) },
}));
vi.mock('../../ai/policy.js', async () => {
  const { AiPolicyError } = await vi.importActual<typeof import('../../ai/policy.js')>('../../ai/policy.js');
  return { AiPolicyError, assertMapContentMayReach: mocks.gate };
});

import { AiPolicyError } from '../../ai/policy.js';
import { _resetRepoDocsCacheForTests, RepoDocsError } from '../repoDocs.js';
import { _resetRepoCodeCacheForTests, checkRepoPath, globToRegExp, readRepoFile, READ_MAX_BYTES, searchRepo } from '../repoCode.js';

const enc = (s: string) => new TextEncoder().encode(s);

const BLOBS: Record<string, Uint8Array> = {
  s1: enc('import { sendPush } from "./push";\n\nsendPush(device);\n'),
  s2: enc('export function sendPush(d) {\n  return fcm.send(d);\n}\n'),
  s3: enc('# Push\n\nHow sendPush works.\n'),
  bin: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]),
  latin1: new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]),
  big: enc('x'.repeat(100) + '\n'),
};

const TREE = {
  sha: 'tree1',
  truncated: false,
  files: [
    { path: 'src/index.ts', sha: 's1', size: BLOBS.s1.length },
    { path: 'src/push.ts', sha: 's2', size: BLOBS.s2.length },
    { path: 'docs/push.md', sha: 's3', size: BLOBS.s3.length },
    { path: 'assets/logo.dat', sha: 'bin', size: BLOBS.bin.length },
    { path: 'legacy.txt', sha: 'latin1', size: BLOBS.latin1.length },
    { path: 'dist/huge.js', sha: 'big', size: 2 * 1024 * 1024 },
  ],
};

function forge(kind: 'github' | 'gitea') {
  return {
    endpoint: { kind, apiBaseUrl: `https://${kind}.example/api`, webBaseUrl: `https://${kind}.example` },
    getRepoTree: mocks.getRepoTree,
    getBlob: mocks.getBlob,
    searchCode: mocks.searchCode,
  };
}

function useForge(kind: 'github' | 'gitea') {
  mocks.ctx = { owner: 'o', repo: 'r', token: 't', forge: forge(kind) };
  // Gitea has no API code search; GitHub's finds the two TS files.
  mocks.searchCode.mockReset().mockResolvedValue(kind === 'gitea' ? null : ['src/push.ts', 'src/index.ts']);
}

beforeEach(() => {
  _resetRepoDocsCacheForTests();
  _resetRepoCodeCacheForTests();
  mocks.getRepoTree.mockReset().mockResolvedValue(TREE);
  mocks.getBlob.mockReset().mockImplementation(async (_o: string, _r: string, sha: string) => BLOBS[sha]);
  mocks.gate.mockReset().mockResolvedValue(undefined);
  useForge('github');
});

describe('checkRepoPath / globToRegExp', () => {
  it('refuses absolute, .. , . , empty segments and backslashes', () => {
    for (const p of ['/etc/passwd', '../secret', 'src/../../x', './src/a.ts', 'src//a.ts', 'src\\a.ts', '', '  ']) {
      expect(() => checkRepoPath(p), p).toThrow(RepoDocsError);
    }
    expect(checkRepoPath(' src/a.ts ')).toBe('src/a.ts');
  });

  it('globs: * stays in a directory, ** crosses them', () => {
    expect(globToRegExp('src/*.ts').test('src/a.ts')).toBe(true);
    expect(globToRegExp('src/*.ts').test('src/x/a.ts')).toBe(false);
    expect(globToRegExp('src/**/*.ts').test('src/a.ts')).toBe(true);
    expect(globToRegExp('src/**/*.ts').test('src/x/y/a.ts')).toBe(true);
    expect(globToRegExp('src/**').test('src/x/y/a.md')).toBe(true);
    expect(globToRegExp('a?.ts').test('ab.ts')).toBe(true);
    expect(globToRegExp('a.ts').test('abts')).toBe(false);
  });
});

describe.each(['github', 'gitea'] as const)('readRepoFile on a %s map', (kind) => {
  beforeEach(() => useForge(kind));

  it('returns a page of lines with sha, web link and totals', async () => {
    const page = await readRepoFile('m1', 'src/push.ts', { offset: 2, limit: 1 }, 'remote');
    expect(page).toMatchObject({
      repo: { owner: 'o', name: 'r', branch: 'main' },
      path: 'src/push.ts',
      sha: 's2',
      startLine: 2,
      endLine: 2,
      totalLines: 3,
      text: '  return fcm.send(d);',
    });
    expect(page.webUrl).toBe(kind === 'gitea' ? 'https://gitea.example/o/r/src/branch/main/src/push.ts' : 'https://github.example/o/r/blob/main/src/push.ts');
    expect(mocks.gate).toHaveBeenCalledWith('m1', 'remote');
  });

  it('a path not in the repo, a .. path, a binary, a non-UTF-8 and a too-large file are refused', async () => {
    await expect(readRepoFile('m1', 'src/nope.ts', {}, 'remote')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    await expect(readRepoFile('m1', '../other/x.ts', {}, 'remote')).rejects.toMatchObject({ status: 400, code: 'BAD_PATH' });
    await expect(readRepoFile('m1', 'assets/logo.dat', {}, 'remote')).rejects.toMatchObject({ status: 415, code: 'BINARY' });
    await expect(readRepoFile('m1', 'legacy.txt', {}, 'remote')).rejects.toMatchObject({ status: 415, code: 'BINARY' });
    await expect(readRepoFile('m1', 'dist/huge.js', {}, 'remote')).rejects.toMatchObject({ status: 413, code: 'TOO_LARGE' });
    expect(mocks.getBlob).not.toHaveBeenCalledWith('o', 'r', 'big');
  });
});

describe('readRepoFile limits', () => {
  it('a page stops at the byte cap; one giant line is cut, not dropped', async () => {
    const line = 'y'.repeat(1000);
    const many = enc(Array.from({ length: 200 }, () => line).join('\n'));
    const giant = enc('z'.repeat(READ_MAX_BYTES * 2));
    mocks.getRepoTree.mockResolvedValue({
      ...TREE,
      files: [
        { path: 'many.txt', sha: 'many', size: many.length },
        { path: 'min.js', sha: 'giant', size: giant.length },
      ],
    });
    mocks.getBlob.mockImplementation(async (_o: string, _r: string, sha: string) => (sha === 'many' ? many : giant));
    const page = await readRepoFile('m1', 'many.txt', { limit: 2000 }, 'remote');
    expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(READ_MAX_BYTES);
    expect(page.endLine).toBeLessThan(200);
    expect(page.totalLines).toBe(200);
    const min = await readRepoFile('m1', 'min.js', {}, 'remote');
    expect(min.endLine).toBe(1);
    expect(min.text.length).toBeGreaterThan(0);
    expect(min.text.length).toBeLessThan(READ_MAX_BYTES);
  });

  it('an offset past the end returns no lines', async () => {
    const page = await readRepoFile('m1', 'src/push.ts', { offset: 10 }, 'remote');
    expect(page.endLine).toBeLessThan(page.startLine);
    expect(page.text).toBe('');
  });
});

describe('searchRepo', () => {
  it('GitHub: the forge code search picks the files, lines come from the blobs', async () => {
    const res = await searchRepo('m1', 'SENDPUSH', undefined, 'remote');
    expect(mocks.searchCode).toHaveBeenCalledWith('o', 'r', 'SENDPUSH', { limit: 100 });
    expect(res.method).toBe('forge');
    expect(res.matches).toEqual([
      { path: 'src/push.ts', line: 1, text: 'export function sendPush(d) {' },
      { path: 'src/index.ts', line: 1, text: 'import { sendPush } from "./push";' },
      { path: 'src/index.ts', line: 3, text: 'sendPush(device);' },
    ]);
    expect(res.filesScanned).toBe(2);
    expect(res.incomplete).toBeNull();
  });

  it('Gitea: no forge search → a tree walk over text files, binaries and oversize skipped', async () => {
    useForge('gitea');
    const res = await searchRepo('m1', 'sendpush', undefined, 'remote');
    expect(res.method).toBe('tree');
    expect(res.matches.map((m) => `${m.path}:${m.line}`)).toEqual(['docs/push.md:3', 'src/index.ts:1', 'src/index.ts:3', 'src/push.ts:1']);
    // logo.dat read and dropped as binary; dist/huge.js never read (over the search size cap).
    expect(mocks.getBlob).not.toHaveBeenCalledWith('o', 'r', 'big');
  });

  it('pathGlob narrows: a glob without / matches the file name', async () => {
    useForge('gitea');
    const md = await searchRepo('m1', 'sendPush', '*.md', 'remote');
    expect(md.matches.map((m) => m.path)).toEqual(['docs/push.md']);
    const src = await searchRepo('m1', 'sendPush', 'src/**', 'remote');
    expect(new Set(src.matches.map((m) => m.path))).toEqual(new Set(['src/index.ts', 'src/push.ts']));
  });

  it('a failing or empty forge search falls back to the tree walk', async () => {
    mocks.searchCode.mockRejectedValueOnce(new Error('rate limited'));
    expect((await searchRepo('m1', 'sendPush', undefined, 'remote')).method).toBe('tree');
    mocks.searchCode.mockResolvedValueOnce([]);
    expect((await searchRepo('m1', 'fcm', undefined, 'remote')).method).toBe('tree');
  });

  it('caches per tree sha: a repeat costs no forge call; a new tree searches again', async () => {
    await searchRepo('m1', 'sendPush', undefined, 'remote');
    const calls = mocks.getBlob.mock.calls.length;
    await searchRepo('m1', 'sendPush', undefined, 'remote');
    expect(mocks.searchCode).toHaveBeenCalledTimes(1);
    expect(mocks.getBlob.mock.calls.length).toBe(calls);
    _resetRepoDocsCacheForTests(); // the tree cache expires / a push drops it
    mocks.getRepoTree.mockResolvedValue({ ...TREE, sha: 'tree2' });
    await searchRepo('m1', 'sendPush', undefined, 'remote');
    expect(mocks.searchCode).toHaveBeenCalledTimes(2);
  });

  it('says when it is incomplete: too many matches', async () => {
    useForge('gitea');
    const lots = enc(Array.from({ length: 150 }, (_, i) => `hit ${i}`).join('\n'));
    mocks.getRepoTree.mockResolvedValue({ sha: 't', truncated: false, files: [{ path: 'a.txt', sha: 'lots', size: lots.length }] });
    mocks.getBlob.mockResolvedValue(lots);
    const res = await searchRepo('m1', 'hit', undefined, 'remote');
    expect(res.matches).toHaveLength(100);
    expect(res.incomplete).toMatch(/100 matches/);
  });

  it('rejects a too-short query', async () => {
    await expect(searchRepo('m1', 'a', undefined, 'remote')).rejects.toMatchObject({ status: 400 });
  });
});

describe('the AI-policy gate runs first', () => {
  it('a refusal stops both tools before the forge is touched', async () => {
    mocks.gate.mockRejectedValue(new AiPolicyError('local', 'only local'));
    await expect(readRepoFile('m1', 'src/push.ts', {}, 'remote')).rejects.toBeInstanceOf(AiPolicyError);
    await expect(searchRepo('m1', 'sendPush', undefined, 'remote')).rejects.toBeInstanceOf(AiPolicyError);
    expect(mocks.getRepoTree).not.toHaveBeenCalled();
    expect(mocks.getBlob).not.toHaveBeenCalled();
    expect(mocks.searchCode).not.toHaveBeenCalled();
  });

  it('passes the consumer through', async () => {
    await searchRepo('m1', 'sendPush', undefined, 'local');
    expect(mocks.gate).toHaveBeenCalledWith('m1', 'local');
  });
});

describe('a reader of the map (Team onboarding 2/6)', () => {
  const SHARED = {
    ...TREE,
    sha: 'tree-reader',
    files: [...TREE.files, { path: 'deploy/README.md', sha: 'ops', size: 40 }, { path: 'src/config.ts', sha: 'key', size: 60 }],
  };
  beforeEach(() => {
    BLOBS.ops = enc('sendPush runs on push.example.com\n');
    BLOBS.key = enc('// sendPush key\nconst API_KEY = "sk-abcdefghijklmnopqrstuvwxyz123456";\n');
    mocks.getRepoTree.mockResolvedValue(SHARED);
    useForge('gitea');
  });

  it('cannot read a file under an operations folder or one holding a secret; an editor can', async () => {
    await expect(readRepoFile('m1', 'deploy/README.md', {}, 'remote', 'reader')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    await expect(readRepoFile('m1', 'src/config.ts', {}, 'remote', 'reader')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect((await readRepoFile('m1', 'src/push.ts', {}, 'remote', 'reader')).text).toContain('sendPush');
    expect((await readRepoFile('m1', 'deploy/README.md', {}, 'remote', 'editor')).text).toContain('push.example.com');
  });

  it("search finds nothing in those files for a reader; an editor's search does", async () => {
    const reader = await searchRepo('m1', 'sendPush', undefined, 'remote', 'reader');
    expect(new Set(reader.matches.map((m) => m.path))).toEqual(new Set(['src/index.ts', 'src/push.ts', 'docs/push.md']));
    const editor = await searchRepo('m1', 'sendPush', undefined, 'remote', 'editor');
    expect(editor.matches.map((m) => m.path)).toEqual(expect.arrayContaining(['deploy/README.md', 'src/config.ts']));
  });
});
