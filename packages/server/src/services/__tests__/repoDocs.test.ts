/**
 * Repo docs service (#550): the doc filter, the read guard (only a doc the
 * tree lists), the caches that keep a polled tab cheap, and push →
 * invalidate + broadcast.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  ctx: null as null | 'throw' | { owner: string; repo: string; token: string; forge: unknown },
  getRepoTree: vi.fn(),
  getBlob: vi.fn(),
  defaultBranch: vi.fn(async () => 'main'),
  boundMaps: [] as { id: string }[],
  binding: { installation: null as string | null, owner: 'o' as string | null, name: 'r' as string | null },
  broadcast: vi.fn(),
  createBranch: vi.fn(),
  deleteBranch: vi.fn(),
  putFile: vi.fn(),
  createPullRequest: vi.fn(),
}));

vi.mock('../../lib/githubContext.js', () => ({
  getForgeContextForMap: async () => {
    if (mocks.ctx === 'throw') throw new Error('OAuth refresh failed');
    return mocks.ctx;
  },
}));
vi.mock('@mindblown/integrations', () => {
  class ForgeApiError extends Error {
    constructor(
      readonly status: number,
      readonly body: string,
    ) {
      super(body);
    }
  }
  return { getRepoDefaultBranch: mocks.defaultBranch, ForgeApiError };
});
vi.mock('../../ws.js', () => ({ broadcast: mocks.broadcast }));
vi.mock('../../db/permissions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../db/permissions.js')>()),
  // Team onboarding 2/6: the viewer 'editor' has edit on the map, anyone else view.
  getPermission: async (_mapId: string, userId: string) => (userId === 'editor' ? 'edit' : 'view'),
}));
vi.mock('../../db/connection.js', () => ({
  // The binding read selects `installation`; the push lookup selects `id`.
  db: {
    select: (fields: Record<string, unknown>) => ({
      // The reader-visibility read (Team onboarding 2/6) selects `v`: unset = the defaults.
      from: () => ({ where: async () => ('installation' in fields ? [mocks.binding] : 'v' in fields ? [{ v: null }] : mocks.boundMaps) }),
    }),
  },
}));

import { ForgeApiError } from '@mindblown/integrations';
import {
  _resetRepoDocsCacheForTests,
  editBranchName,
  listRepoDocs,
  onRepoPush,
  proposeRepoDocEdit,
  readRepoDoc,
  readRepoImage,
} from '../repoDocs.js';

function forge(kind: 'github' | 'gitea') {
  return {
    endpoint: { kind, apiBaseUrl: 'https://api.example', webBaseUrl: 'https://web.example' },
    getRepoTree: mocks.getRepoTree,
    getBlob: mocks.getBlob,
    createBranch: mocks.createBranch,
    deleteBranch: mocks.deleteBranch,
    putFile: mocks.putFile,
    createPullRequest: mocks.createPullRequest,
  };
}

const TREE = {
  sha: 'tree1',
  truncated: false,
  files: [
    { path: 'src/index.ts', sha: 's1', size: 10 },
    { path: 'docs/vision.md', sha: 'd2', size: 12 },
    { path: 'README.md', sha: 'd1', size: 8 },
    { path: 'CHANGES.MARKDOWN', sha: 'd3', size: 3 },
    { path: 'docs/img/flow.png', sha: 'i1', size: 4 },
    { path: 'docs/huge.md', sha: 'h1', size: 3 * 1024 * 1024 },
  ],
};

beforeEach(() => {
  _resetRepoDocsCacheForTests();
  mocks.ctx = { owner: 'o', repo: 'r', token: 't', forge: forge('github') };
  mocks.getRepoTree.mockReset().mockResolvedValue(TREE);
  mocks.getBlob.mockReset().mockImplementation(async () => new TextEncoder().encode('# Vision ✓'));
  mocks.defaultBranch.mockClear();
  mocks.broadcast.mockReset();
  mocks.boundMaps = [];
  mocks.binding = { installation: null, owner: 'o', name: 'r' };
  mocks.createBranch.mockReset().mockResolvedValue(undefined);
  mocks.deleteBranch.mockReset().mockResolvedValue(undefined);
  mocks.putFile.mockReset().mockResolvedValue({ blobSha: 'nb', commitSha: 'c0ffee1234' });
  mocks.createPullRequest.mockReset().mockResolvedValue({ number: 7, url: 'https://web.example/o/r/pull/7' });
});

describe('proposeRepoDocEdit (#552)', () => {
  const edit = { path: 'docs/vision.md', text: '# Vision v2\n', baseSha: 'd2' };

  it('branch off the default branch → commit against the base sha → PR back; default branch untouched', async () => {
    const res = await proposeRepoDocEdit('m1', { ...edit, message: 'docs: sharpen vision' }, 'Dan');
    const branch = mocks.createBranch.mock.calls[0][2] as string;
    expect(branch).toMatch(/^mindblown\/docs-vision-\d{8}-\d{6}-[0-9a-f]{1,4}$/);
    expect(mocks.createBranch).toHaveBeenCalledWith('o', 'r', branch, 'main');
    const put = mocks.putFile.mock.calls[0][2];
    expect(put).toMatchObject({ path: 'docs/vision.md', branch, blobSha: 'd2', message: 'docs: sharpen vision' });
    expect(new TextDecoder().decode(put.content)).toBe('# Vision v2\n');
    expect(mocks.createPullRequest).toHaveBeenCalledWith('o', 'r', expect.objectContaining({ head: branch, base: 'main', title: 'docs: sharpen vision' }));
    expect(mocks.createPullRequest.mock.calls[0][2].body).toContain('by Dan');
    expect(res).toEqual({ path: 'docs/vision.md', branch, commitSha: 'c0ffee1234', pullRequest: { number: 7, url: 'https://web.example/o/r/pull/7' } });
    expect(mocks.deleteBranch).not.toHaveBeenCalled();
  });

  it('defaults the title to "docs: update <path>"', async () => {
    await proposeRepoDocEdit('m1', edit, 'Dan');
    expect(mocks.putFile.mock.calls[0][2].message).toBe('docs: update docs/vision.md');
  });

  it('judges staleness on a fresh tree: a moved doc is CONFLICT and nothing is created', async () => {
    await listRepoDocs('m1'); // tree cached with d2
    mocks.getRepoTree.mockResolvedValue({ ...TREE, files: TREE.files.map((f) => (f.path === 'docs/vision.md' ? { ...f, sha: 'd2-new' } : f)) });
    await expect(proposeRepoDocEdit('m1', edit, 'Dan')).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
    expect(mocks.createBranch).not.toHaveBeenCalled();
  });

  it('a push landing between check and commit: the forge 409 → CONFLICT, branch cleaned up', async () => {
    mocks.putFile.mockRejectedValue(new ForgeApiError(409, 'does not match'));
    await expect(proposeRepoDocEdit('m1', edit, 'Dan')).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
    expect(mocks.deleteBranch).toHaveBeenCalledWith('o', 'r', mocks.createBranch.mock.calls[0][2]);
    expect(mocks.createPullRequest).not.toHaveBeenCalled();
  });

  it('a PR refusal is FORGE_ERROR and the branch is cleaned up', async () => {
    mocks.createPullRequest.mockRejectedValue(new ForgeApiError(403, 'Resource not accessible by integration'));
    await expect(proposeRepoDocEdit('m1', edit, 'Dan')).rejects.toMatchObject({ status: 502, code: 'FORGE_ERROR' });
    expect(mocks.deleteBranch).toHaveBeenCalledTimes(1);
  });

  it('unchanged text is NO_CHANGE, before any write', async () => {
    await expect(proposeRepoDocEdit('m1', { ...edit, text: '# Vision ✓' }, 'Dan')).rejects.toMatchObject({ status: 400, code: 'NO_CHANGE' });
    expect(mocks.createBranch).not.toHaveBeenCalled();
  });

  it('only an existing doc can be edited — no source files, no new paths', async () => {
    await expect(proposeRepoDocEdit('m1', { ...edit, path: 'src/index.ts', baseSha: 's1' }, 'Dan')).rejects.toMatchObject({ status: 404 });
    await expect(proposeRepoDocEdit('m1', { ...edit, path: 'docs/new.md' }, 'Dan')).rejects.toMatchObject({ status: 404 });
    expect(mocks.createBranch).not.toHaveBeenCalled();
  });

  it('keeps a leading BOM the editor never saw', async () => {
    mocks.getBlob.mockImplementation(async () => new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('# Vision')]));
    await expect(proposeRepoDocEdit('m1', { ...edit, text: '# Vision' }, 'Dan')).rejects.toMatchObject({ code: 'NO_CHANGE' });
    await proposeRepoDocEdit('m1', { ...edit, text: '# Vision 2' }, 'Dan');
    expect([...mocks.putFile.mock.calls[0][2].content.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  });

  it('refuses a doc that is not UTF-8 instead of writing U+FFFD into it', async () => {
    mocks.getBlob.mockImplementation(async () => new Uint8Array([0x23, 0x20, 0xe4, 0x0a])); // Latin-1 "ä"
    await expect(proposeRepoDocEdit('m1', edit, 'Dan')).rejects.toMatchObject({ status: 422, code: 'NOT_UTF8' });
    expect(mocks.createBranch).not.toHaveBeenCalled();
  });

  it('a multi-line summary: first line is the PR title, all of it the commit message', async () => {
    await proposeRepoDocEdit('m1', { ...edit, message: 'docs: tighten vision\n\nWhy: shorter.' }, 'Dan');
    expect(mocks.createPullRequest.mock.calls[0][2].title).toBe('docs: tighten vision');
    expect(mocks.putFile.mock.calls[0][2].message).toBe('docs: tighten vision\n\nWhy: shorter.');
  });

  it('no write access says so, instead of a "could not read" error', async () => {
    mocks.createBranch.mockRejectedValue(new ForgeApiError(403, 'Resource not accessible by integration'));
    await expect(proposeRepoDocEdit('m1', edit, 'Dan')).rejects.toThrow(/no write access to o\/r/);
  });

  it('refuses text over the doc cap', async () => {
    await expect(proposeRepoDocEdit('m1', { ...edit, text: 'x'.repeat(2 * 1024 * 1024 + 1) }, 'Dan')).rejects.toMatchObject({ status: 413 });
  });
});

describe('proposeRepoDocEdit with baseSha null — a new page', () => {
  const page = { path: 'docs/servers.md', text: '# Servers\n\nOne.\n', baseSha: null };

  it.each(['github', 'gitea'] as const)('%s: branch → a commit that creates the file → PR; the default branch untouched', async (kind) => {
    mocks.ctx = { owner: 'o', repo: 'r', token: 't', forge: forge(kind) };
    const res = await proposeRepoDocEdit('m1', page, 'Dan');
    const branch = mocks.createBranch.mock.calls[0][2] as string;
    expect(branch).toMatch(/^mindblown\/docs-servers-/);
    expect(mocks.createBranch).toHaveBeenCalledWith('o', 'r', branch, 'main');
    const put = mocks.putFile.mock.calls[0][2];
    expect(put).toMatchObject({ path: 'docs/servers.md', branch, blobSha: null, message: 'docs: add docs/servers.md' });
    expect(new TextDecoder().decode(put.content)).toBe(page.text);
    const pr = mocks.createPullRequest.mock.calls[0][2];
    expect(pr).toMatchObject({ head: branch, base: 'main', title: 'docs: add docs/servers.md' });
    expect(pr.body).toContain('by Dan');
    expect(res).toEqual({ path: 'docs/servers.md', branch, commitSha: 'c0ffee1234', pullRequest: { number: 7, url: 'https://web.example/o/r/pull/7' } });
  });

  it('refuses a path that exists, in any case, judged on a fresh tree; nothing is created and no text is read', async () => {
    for (const path of ['docs/vision.md', 'Docs/VISION.md']) {
      await expect(proposeRepoDocEdit('m1', { ...page, path }, 'Dan')).rejects.toMatchObject({ status: 409, code: 'EXISTS', message: "A page already exists at 'docs/vision.md' on main" });
    }
    await listRepoDocs('m1');
    mocks.getRepoTree.mockResolvedValue({ ...TREE, files: [...TREE.files, { path: 'docs/servers.md', sha: 'n1', size: 3 }] });
    await expect(proposeRepoDocEdit('m1', page, 'Dan')).rejects.toMatchObject({ status: 409, code: 'EXISTS' });
    expect(mocks.createBranch).not.toHaveBeenCalled();
    expect(mocks.getBlob).not.toHaveBeenCalled();
  });

  it('refuses bad paths, an empty page and text over the cap before the repo is asked', async () => {
    for (const path of ['src/new.ts', '/docs/a.md', '../a.md', 'docs/../a.md', 'docs//a.md', './a.md']) {
      await expect(proposeRepoDocEdit('m1', { ...page, path }, 'Dan')).rejects.toMatchObject({ status: 400, code: 'BAD_PATH' });
    }
    await expect(proposeRepoDocEdit('m1', { ...page, text: ' \n' }, 'Dan')).rejects.toMatchObject({ status: 400 });
    await expect(proposeRepoDocEdit('m1', { ...page, text: 'x'.repeat(2 * 1024 * 1024 + 1) }, 'Dan')).rejects.toMatchObject({ status: 413 });
    expect(mocks.getRepoTree).not.toHaveBeenCalled();
  });

  it('someone else adds the page in between: the forge refusal is a 409 and the branch goes', async () => {
    mocks.putFile.mockRejectedValue(new ForgeApiError(422, '"sha" wasn\'t supplied'));
    await expect(proposeRepoDocEdit('m1', page, 'Dan')).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
    expect(mocks.deleteBranch).toHaveBeenCalledTimes(1);
  });

  it('a repo without a commit says so instead of failing on the branch', async () => {
    mocks.getRepoTree.mockRejectedValue(new ForgeApiError(409, 'Git Repository is empty.'));
    await expect(proposeRepoDocEdit('m1', page, 'Dan')).rejects.toMatchObject({ status: 422, message: expect.stringContaining('no commit yet') });
    expect(mocks.createBranch).not.toHaveBeenCalled();
  });
});

describe('editBranchName', () => {
  it('slug of the file stem + UTC stamp + suffix', () => {
    expect(editBranchName('docs/Product Vision.md', new Date('2026-10-23T09:14:05Z'), 'a1b2')).toBe('mindblown/docs-product-vision-20261023-091405-a1b2');
    expect(editBranchName('ÄÖÜ.md', new Date('2026-10-23T09:14:05Z'), 'ff')).toBe('mindblown/docs-doc-20261023-091405-ff');
  });
});

describe('listRepoDocs', () => {
  it('lists markdown files only, sorted, with the default branch and repo link', async () => {
    const res = await listRepoDocs('m1');
    expect(res.docs.map((d) => d.path)).toEqual(['CHANGES.MARKDOWN', 'docs/huge.md', 'docs/vision.md', 'README.md']);
    expect(res.repo).toEqual({
      owner: 'o',
      name: 'r',
      branch: 'main',
      webUrl: 'https://web.example/o/r',
      fileWebUrlBase: 'https://web.example/o/r/blob/main/',
    });
    expect(res.treeSha).toBe('tree1');
    expect(mocks.getRepoTree).toHaveBeenCalledWith('o', 'r', 'main');
  });

  it('a map without a repo is NO_REPO', async () => {
    mocks.ctx = null;
    await expect(listRepoDocs('m1')).rejects.toMatchObject({ status: 404, code: 'NO_REPO' });
  });

  it('a failure resolving the forge (token refresh) is FORGE_ERROR, not a 500', async () => {
    mocks.ctx = 'throw';
    await expect(listRepoDocs('m1')).rejects.toMatchObject({ status: 502, code: 'FORGE_ERROR' });
  });

  it('a forge failure is FORGE_ERROR and is not cached', async () => {
    mocks.getRepoTree.mockRejectedValueOnce(new Error('GitHub API 401'));
    await expect(listRepoDocs('m1')).rejects.toMatchObject({ status: 502, code: 'FORGE_ERROR' });
    await expect(listRepoDocs('m1')).resolves.toMatchObject({ treeSha: 'tree1' });
  });

  it('several reads within the TTL cost one tree call', async () => {
    await Promise.all([listRepoDocs('m1'), listRepoDocs('m1')]);
    await listRepoDocs('m1');
    expect(mocks.getRepoTree).toHaveBeenCalledTimes(1);
  });

  it('a map rebound to another repo is read afresh, not served from the old tree', async () => {
    await listRepoDocs('m1');
    mocks.binding = { installation: null, owner: 'o', name: 'other' };
    mocks.ctx = { owner: 'o', repo: 'other', token: 't', forge: forge('github') };
    expect((await listRepoDocs('m1')).repo.name).toBe('other');
    expect(mocks.getRepoTree).toHaveBeenLastCalledWith('o', 'other', 'main');
  });

  it('a renamed default branch: the missing branch asks the forge again instead of waiting out the cache', async () => {
    await listRepoDocs('m1');
    // The tree expires (15 s); the cached branch name (10 min) would not.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 16_000);
    mocks.defaultBranch.mockResolvedValueOnce('trunk');
    mocks.getRepoTree.mockImplementation(async (_o: string, _r: string, ref: string) => {
      if (ref === 'main') throw new ForgeApiError(404, 'Branch not found');
      return { ...TREE, sha: 'tree2' };
    });
    const res = await listRepoDocs('m1');
    vi.useRealTimers();
    expect(res.repo.branch).toBe('trunk');
    expect(res.treeSha).toBe('tree2');
    expect(mocks.defaultBranch).toHaveBeenCalledTimes(2);
  });

  it('an empty repo (GitHub 409, Gitea 404) lists no docs instead of failing', async () => {
    mocks.getRepoTree.mockRejectedValue(new ForgeApiError(409, 'Git Repository is empty.'));
    await expect(listRepoDocs('m1')).resolves.toMatchObject({ docs: [], treeSha: '', truncated: false });
    _resetRepoDocsCacheForTests();
    mocks.getRepoTree.mockRejectedValue(new ForgeApiError(404, 'not found'));
    await expect(listRepoDocs('m1')).resolves.toMatchObject({ docs: [] });
  });

  it('other forge errors on the tree still fail', async () => {
    mocks.getRepoTree.mockRejectedValue(new ForgeApiError(403, 'Resource not accessible by integration'));
    await expect(listRepoDocs('m1')).rejects.toMatchObject({ status: 502, code: 'FORGE_ERROR' });
  });
});

describe('readRepoDoc', () => {
  it('reads a listed doc as UTF-8 with its forge link (GitHub blob URL)', async () => {
    const doc = await readRepoDoc('m1', 'docs/vision.md');
    expect(doc).toEqual({
      path: 'docs/vision.md',
      sha: 'd2',
      size: 12,
      text: '# Vision ✓',
      utf8: true,
      webUrl: 'https://web.example/o/r/blob/main/docs/vision.md',
    });
    expect(mocks.getBlob).toHaveBeenCalledWith('o', 'r', 'd2');
  });

  it('flags a doc that is not UTF-8, still showing it', async () => {
    mocks.getBlob.mockResolvedValueOnce(new Uint8Array([0x63, 0x61, 0x66, 0xe9]));
    const doc = await readRepoDoc('m1', 'README.md');
    expect(doc.utf8).toBe(false);
    expect(doc.text).toBe('caf\uFFFD');
  });

  it('links Gitea files under src/branch', async () => {
    mocks.ctx = { owner: 'o', repo: 'r', token: 't', forge: forge('gitea') };
    expect((await readRepoDoc('m1', 'README.md')).webUrl).toBe('https://web.example/o/r/src/branch/main/README.md');
    expect((await listRepoDocs('m1')).repo.fileWebUrlBase).toBe('https://web.example/o/r/src/branch/main/');
  });

  it('refuses a path that is not a doc in the tree — source files included', async () => {
    await expect(readRepoDoc('m1', 'src/index.ts')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    await expect(readRepoDoc('m1', 'docs/missing.md')).rejects.toMatchObject({ status: 404 });
    expect(mocks.getBlob).not.toHaveBeenCalled();
  });

  it('refuses an oversized doc without fetching it', async () => {
    await expect(readRepoDoc('m1', 'docs/huge.md')).rejects.toMatchObject({ status: 413, code: 'TOO_LARGE' });
    expect(mocks.getBlob).not.toHaveBeenCalled();
  });

  it('caches blobs by sha — a second read is free', async () => {
    await readRepoDoc('m1', 'docs/vision.md');
    await readRepoDoc('m1', 'docs/vision.md');
    expect(mocks.getBlob).toHaveBeenCalledTimes(1);
  });

  it('concurrent misses on one blob share a single forge read', async () => {
    await Promise.all([readRepoDoc('m1', 'docs/vision.md'), readRepoDoc('m1', 'docs/vision.md'), readRepoDoc('m1', 'docs/vision.md')]);
    expect(mocks.getBlob).toHaveBeenCalledTimes(1);
  });

  it('a failed blob read is not kept — the next read tries again', async () => {
    mocks.getBlob.mockRejectedValueOnce(new Error('GitHub API 500'));
    await expect(readRepoDoc('m1', 'README.md')).rejects.toMatchObject({ status: 502 });
    await expect(readRepoDoc('m1', 'README.md')).resolves.toMatchObject({ sha: 'd1' });
  });
});

describe('readRepoImage', () => {
  it('serves an image the tree lists, typed by extension', async () => {
    const img = await readRepoImage('m1', 'docs/img/flow.png');
    expect(img.contentType).toBe('image/png');
    expect(img.sha).toBe('i1');
  });

  it('refuses a non-image path, prototype names included', async () => {
    await expect(readRepoImage('m1', 'src/index.ts')).rejects.toMatchObject({ status: 404 });
    await expect(readRepoImage('m1', 'x.constructor')).rejects.toMatchObject({ status: 404 });
  });
});

describe('onRepoPush', () => {
  it('a push to the default branch drops the cached tree and tells every bound map', async () => {
    await listRepoDocs('m1');
    mocks.boundMaps = [{ id: 'm1' }, { id: 'm2' }];
    const n = await onRepoPush('o/r', { ref: 'refs/heads/main', repository: { default_branch: 'main' } });
    expect(n).toBe(2);
    expect(mocks.broadcast).toHaveBeenCalledWith('m1', { type: 'docs:updated' });
    expect(mocks.broadcast).toHaveBeenCalledWith('m2', { type: 'docs:updated' });
    await listRepoDocs('m1');
    expect(mocks.getRepoTree).toHaveBeenCalledTimes(2);
  });

  it('a push to another branch changes nothing', async () => {
    mocks.boundMaps = [{ id: 'm1' }];
    expect(await onRepoPush('o/r', { ref: 'refs/heads/feature', repository: { default_branch: 'main' } })).toBe(0);
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });
});

describe('what readers see (Team onboarding 2/6)', () => {
  const SHARED = {
    sha: 'tree2',
    truncated: false,
    files: [
      { path: 'README.md', sha: 'ok1', size: 20 },
      { path: 'deploy/README.md', sha: 'ok2', size: 20 },
      { path: 'docs/hosting.md', sha: 'ip1', size: 30 },
      { path: 'deploy/topology.png', sha: 'png', size: 4 },
      { path: 'docs/img/flow.png', sha: 'png2', size: 4 },
    ],
  };
  const TEXT: Record<string, string> = { ok1: '# Project\n\nHello.', ok2: '# Deploy\n\nOn navy.example.com.', ip1: 'The API runs on 10.0.20.167.' };

  beforeEach(() => {
    mocks.getRepoTree.mockResolvedValue(SHARED);
    mocks.getBlob.mockImplementation(async (_o: string, _r: string, sha: string) => new TextEncoder().encode(TEXT[sha] ?? 'png'));
  });

  it('a reader gets no operational doc and none holding an internal host', async () => {
    const list = await listRepoDocs('m1', 'reader');
    expect(list.docs.map((d) => d.path)).toEqual(['README.md']);
  });

  it('an editor sees every doc, the hidden ones marked with why', async () => {
    const list = await listRepoDocs('m1', 'editor');
    expect(list.docs.map((d) => [d.path, d.readerHidden ?? null])).toEqual([
      ['deploy/README.md', expect.stringContaining('deploy/')],
      ['docs/hosting.md', expect.stringContaining('private IP')],
      ['README.md', null],
    ]);
  });

  it('internal callers (no audience) see the repo as it is, without reading every blob', async () => {
    const list = await listRepoDocs('m1');
    expect(list.docs).toHaveLength(3);
    expect(list.docs.every((d) => d.readerHidden === undefined)).toBe(true);
    expect(mocks.getBlob).not.toHaveBeenCalled();
  });

  it('a hidden doc is, to a reader, not there; an editor opens it', async () => {
    await expect(readRepoDoc('m1', 'deploy/README.md', 'reader')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    await expect(readRepoDoc('m1', 'docs/hosting.md', 'reader')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect((await readRepoDoc('m1', 'README.md', 'reader')).text).toContain('Hello');
    expect((await readRepoDoc('m1', 'deploy/README.md', 'editor')).text).toContain('navy');
  });

  it('a doc that cannot be checked is kept from readers', async () => {
    mocks.getBlob.mockRejectedValue(new Error('forge down'));
    expect((await listRepoDocs('m1', 'reader')).docs).toEqual([]);
  });

  it('an image under an operations folder is not served to a reader', async () => {
    await expect(readRepoImage('m1', 'deploy/topology.png', 'reader')).rejects.toMatchObject({ status: 404 });
    expect((await readRepoImage('m1', 'docs/img/flow.png', 'reader')).contentType).toBe('image/png');
    expect((await readRepoImage('m1', 'deploy/topology.png', 'editor')).contentType).toBe('image/png');
  });
});
