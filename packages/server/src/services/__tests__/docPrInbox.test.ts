/**
 * Docs PRs waiting for a person (services/docPrInbox.ts): the inbox rows
 * (one per PR, with the reasons and canDecide), a PR settled on the forge
 * leaving them, the wiki marker's rows, and Merge / Close — who may, the
 * pinned head, and a PR the forge settled in the meantime.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { DocChange } from '@mindblown/core';

const MAP = 'map-1';
const OTHER = 'map-2';

const state = vi.hoisted(() => ({
  waiting: [] as unknown[],
  forPr: [] as unknown[],
  refused: null as unknown,
  pr: { state: 'open', merged: false, merged_at: null, merge_commit_sha: null } as Record<string, unknown>,
  prError: null as Error | null,
  ctx: true,
}));
const settlePr = vi.fn();
const tryMerge = vi.fn();
const getPullRequest = vi.fn();
const requestJson = vi.fn();
const broadcast = vi.fn();

vi.mock('../../db/docChanges.js', () => ({
  listWaiting: async (mapIds: string[]) => (state.waiting as DocChange[]).filter((c) => mapIds.includes(c.mapId)),
  listForPr: async () => state.forPr,
  settlePr: (...a: unknown[]) => settlePr(...a),
}));
vi.mock('../../lib/githubContext.js', () => ({
  getForgeContextForMap: async () => (state.ctx ? { owner: 'o', repo: 'r', forge: { getPullRequest, requestJson } } : null),
}));
vi.mock('../../ws.js', () => ({ broadcast: (...a: unknown[]) => broadcast(...a) }));
vi.mock('../approvals.js', () => ({
  mapsInScope: async () => [
    { id: MAP, name: 'Navy', archived: false },
    { id: OTHER, name: 'Atlas', archived: false },
  ],
}));
// The wiki edits (source 'edit') are tested on the real routes: routes/__tests__/wiki-edits-routes.pglite.test.ts.
vi.mock('../readerVisibility.js', () => ({ isReader: async () => true }));
vi.mock('../repoDocs.js', () => ({ forgetRepoTree: () => {} }));
vi.mock('../askDocs.js', () => ({ tryMerge: (...a: unknown[]) => tryMerge(...a) }));
vi.mock('../proposals.js', () => ({ deciderRefusal: async (_u: string, mapId: string) => (mapId === OTHER ? { status: 403, code: 'FORBIDDEN', message: 'Edit access to the map required to decide' } : state.refused) }));

import { closeDocPr, forgetPrStates, listWaitingDocChanges, listWaitingDocPrs, mergeDocPr } from '../docPrInbox.js';

function change(over: Partial<DocChange> & { headSha?: string | null } = {}): DocChange & { headSha: string | null } {
  return {
    id: 'c1',
    mapId: MAP,
    source: 'wrong',
    askedBy: 'u2',
    askedByName: 'Maren',
    topic: 't',
    path: 'docs/api.md',
    heading: 'Auth',
    anchor: 'auth',
    created: false,
    section: 'new text',
    replaced: 'old text',
    sources: [],
    status: 'waiting',
    check: { verdict: 'fail', reasons: ['x'] },
    reasons: ['the second check failed: the endpoint is not in the code'],
    pr: { number: 3, url: 'https://github.com/o/r/pull/3' },
    branch: 'b',
    mergeCommit: null,
    revertPr: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    mergedAt: null,
    headSha: 'sha-3',
    ...over,
  };
}

beforeEach(() => {
  forgetPrStates();
  state.waiting = [];
  state.forPr = [];
  state.refused = null;
  state.ctx = true;
  for (const f of [settlePr, tryMerge, getPullRequest, requestJson, broadcast]) f.mockReset();
  getPullRequest.mockImplementation(async () => ({ state: 'open', merged: false, merged_at: null }));
});

describe('listWaitingDocPrs', () => {
  it('one row per PR — a docs fill\'s pages together — with every reason once, the map, and who may decide', async () => {
    state.waiting = [
      change(),
      change({ id: 'f1', source: 'fill', path: 'docs/a.md', created: true, askedByName: null, pr: { number: 6, url: 'u6' }, reasons: ['the check failed'], createdAt: '2026-12-02T10:00:00.000Z' }),
      change({ id: 'f2', source: 'fill', path: 'docs/b.md', created: true, askedByName: null, pr: { number: 6, url: 'u6' }, reasons: ['the check failed'], createdAt: '2026-12-02T10:00:01.000Z' }),
      change({ id: 'o1', mapId: OTHER, pr: { number: 4, url: 'u4' }, createdAt: '2026-11-30T10:00:00.000Z' }),
      // No PR (refused before a branch): never a row.
      change({ id: 'np', pr: null }),
    ];
    const rows = await listWaitingDocPrs('u1');
    expect(rows.map((r) => [r.mapName, r.pr.number, r.canDecide])).toEqual([
      ['Atlas', 4, false],
      ['Navy', 3, true],
      ['Navy', 6, true],
    ]);
    expect(rows[1].changes).toEqual([{ id: 'c1', path: 'docs/api.md', source: 'wrong', label: 'a paragraph of "Auth" in docs/api.md fixed, marked wrong by Maren' }]);
    expect(rows[1].reasons).toEqual(['the second check failed: the endpoint is not in the code']);
    expect(rows[2].changes.map((c) => c.label)).toEqual(['docs/a.md (new), filled from the code', 'docs/b.md (new), filled from the code']);
    expect(rows[2].reasons).toEqual(['the check failed']);
  });

  it('a PR merged or closed on the forge by hand settles its rows and leaves the list; the forge is asked at most every few minutes', async () => {
    state.waiting = [change(), change({ id: 'c2', pr: { number: 5, url: 'u5' } })];
    getPullRequest.mockImplementation(async (_o: string, _r: string, n: number) =>
      n === 3 ? { state: 'closed', merged: true, merged_at: '2026-12-03', merge_commit_sha: 'mc' } : { state: 'closed', merged: false, merged_at: null },
    );
    expect(await listWaitingDocPrs('u1')).toEqual([]);
    expect(settlePr).toHaveBeenCalledWith(MAP, 3, expect.objectContaining({ status: 'merged', mergeCommit: 'mc' }));
    expect(settlePr).toHaveBeenCalledWith(MAP, 5, { status: 'closed' });
    expect(broadcast).toHaveBeenCalledWith(MAP, expect.objectContaining({ type: 'asks:updated' }));

    getPullRequest.mockReset().mockResolvedValue({ state: 'open', merged: false, merged_at: null });
    state.waiting = [change({ id: 'c9', pr: { number: 9, url: 'u9' } })];
    const now = new Date();
    await listWaitingDocPrs('u1', now);
    await listWaitingDocPrs('u1', new Date(now.getTime() + 60_000));
    expect(getPullRequest).toHaveBeenCalledTimes(1);
  });

  it('a forge that does not answer keeps the row', async () => {
    state.waiting = [change()];
    getPullRequest.mockRejectedValue(new Error('down'));
    expect((await listWaitingDocPrs('u1')).map((r) => r.pr.number)).toEqual([3]);
    expect(settlePr).not.toHaveBeenCalled();
  });
});

describe('listWaitingDocChanges (the wiki marker)', () => {
  it('a fix carries the paragraph it replaces; a new section the page only', async () => {
    state.waiting = [change(), change({ id: 'a1', source: 'ask', replaced: null, pr: { number: 7, url: 'u7' } }), change({ id: 'np', pr: null })];
    expect(await listWaitingDocChanges(MAP, 'u1')).toEqual([
      { id: 'c1', path: 'docs/api.md', source: 'wrong', quote: 'old text', pr: { number: 3, url: 'https://github.com/o/r/pull/3' } },
      { id: 'a1', path: 'docs/api.md', source: 'ask', quote: null, pr: { number: 7, url: 'u7' } },
    ]);
  });
});

describe('mergeDocPr', () => {
  it('merges as the map\'s automation, pinned to the head the guards saw, and settles the rows', async () => {
    state.forPr = [change()];
    tryMerge.mockResolvedValue({ status: 'merged', mergeCommit: 'mc' });
    const out = await mergeDocPr(MAP, 'u1', 3);
    expect(out).toEqual({ status: 'merged', pr: { number: 3, url: 'https://github.com/o/r/pull/3' } });
    expect(tryMerge).toHaveBeenCalledWith(MAP, 3, 'sha-3');
    expect(settlePr).toHaveBeenCalledWith(MAP, 3, expect.objectContaining({ status: 'merged', mergeCommit: 'mc' }));
    expect(broadcast).toHaveBeenCalledWith(MAP, { type: 'docs:updated' });
  });

  it('refuses who may not decide, an unknown PR, one decided already, and a bad number — nothing merged', async () => {
    state.refused = { status: 403, code: 'NOT_A_PERSON', message: 'A fleet key cannot decide on proposals' };
    state.forPr = [change()];
    expect(await mergeDocPr(MAP, 'fleet', 3)).toMatchObject({ status: 403, code: 'NOT_A_PERSON' });
    state.refused = null;
    state.forPr = [];
    expect(await mergeDocPr(MAP, 'u1', 3)).toMatchObject({ status: 404 });
    state.forPr = [change({ status: 'merged' })];
    expect(await mergeDocPr(MAP, 'u1', 3)).toMatchObject({ status: 409, code: 'ALREADY_DECIDED' });
    expect(await mergeDocPr(MAP, 'u1', Number('x'))).toMatchObject({ status: 400 });
    expect(tryMerge).not.toHaveBeenCalled();
  });

  it('a forge refusal says why; a PR merged on the forge in the meantime is recorded as such', async () => {
    state.forPr = [change()];
    tryMerge.mockResolvedValue({ status: 'waiting', reason: 'the forge refused the merge (409: head moved)' });
    expect(await mergeDocPr(MAP, 'u1', 3)).toMatchObject({ status: 409, code: 'MERGE_REFUSED', message: 'Not merged: the forge refused the merge (409: head moved)' });
    expect(settlePr).not.toHaveBeenCalled();

    getPullRequest.mockResolvedValue({ state: 'closed', merged: true, merged_at: '2026-12-03', merge_commit_sha: 'mc' });
    expect(await mergeDocPr(MAP, 'u1', 3)).toMatchObject({ status: 409, code: 'ALREADY_DECIDED', message: 'Docs PR #3 was merged on the forge already' });
    expect(settlePr).toHaveBeenCalledWith(MAP, 3, expect.objectContaining({ status: 'merged' }));
  });
});

describe('closeDocPr', () => {
  it('closes the PR on the forge and settles the rows as closed', async () => {
    state.forPr = [change()];
    expect(await closeDocPr(MAP, 'u1', 3)).toEqual({ status: 'closed', pr: { number: 3, url: 'https://github.com/o/r/pull/3' } });
    expect(requestJson).toHaveBeenCalledWith('/repos/o/r/pulls/3', { method: 'PATCH', body: { state: 'closed' } });
    expect(settlePr).toHaveBeenCalledWith(MAP, 3, { status: 'closed' });
  });

  it('no forge connection, or a forge refusal: nothing settled, the reason said', async () => {
    state.forPr = [change()];
    state.ctx = false;
    expect(await closeDocPr(MAP, 'u1', 3)).toMatchObject({ status: 409, code: 'NO_FORGE' });
    state.ctx = true;
    requestJson.mockRejectedValue(new Error('403 forbidden'));
    expect(await closeDocPr(MAP, 'u1', 3)).toMatchObject({ status: 409, code: 'CLOSE_REFUSED', message: expect.stringContaining('403 forbidden') });
    expect(settlePr).not.toHaveBeenCalled();
  });
});
