/**
 * handlePrClosed stamps the mirror with the PR's own close time when one
 * is passed (#423): a replayed close must not look newer than a done
 * claim made after the PR really died (livelock rule, core/linkedPr.ts).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ExternalLink, LinkedPrState } from '@mindblown/core';

const updateNode = vi.fn();
const mirror: LinkedPrState = {
  number: 9, repo: 'o/r', url: 'u', head: 'h', base: 'main', author: null, draft: false,
  state: 'open', mergeable: null, changedFiles: [], reviews: [], checks: { state: null, failures: [] },
  lastSyncedAt: '2026-10-01T00:00:00Z',
};
const link = { provider: 'gitea', externalId: 'o/r#5', url: 'u', syncEnabled: true, lastSyncedAt: null } as ExternalLink;

const link6 = { ...link, externalId: 'o/r#6' } as ExternalLink;
let rows: Array<{ id: string; externalLinks: ExternalLink[]; linkedPr: LinkedPrState; status?: string; percentComplete?: number }> = [];
vi.mock('../../db/connection.js', () => ({
  db: { select: () => ({ from: () => ({ where: async () => rows }) }) },
}));
vi.mock('../../db/schema.js', () => ({ nodes: {} }));
vi.mock('../../db/nodes.js', () => ({
  updateNode: (...a: unknown[]) => updateNode(...a),
  notDeleted: {},
  onActiveMap: {},
}));

import { handleCheckSuiteCompleted, handlePrClosed, handlePrSnapshot } from '../prSync.js';

const pr = { number: 9, title: 't', body: 'Closes #5', state: 'closed', merged: false, draft: false, head: { ref: 'h', sha: 's' }, base: { ref: 'main' }, html_url: 'u', user: null, mergeable: null } as const;

beforeEach(() => {
  updateNode.mockReset();
  rows = [{ id: 'n1', externalLinks: [link], linkedPr: mirror }];
});

describe('handlePrClosed closedAt', () => {
  it('a replay stamps the PR\'s close time on the mirror', async () => {
    await handlePrClosed('o/r', { ...pr }, 'main', '2026-10-05T00:00:00Z');
    expect(updateNode).toHaveBeenCalledWith('n1', { linkedPr: expect.objectContaining({ state: 'closed', lastSyncedAt: '2026-10-05T00:00:00Z' }) });
  });

  it('the live webhook (no closedAt) stamps the delivery time, as before', async () => {
    const before = Date.now();
    await handlePrClosed('o/r', { ...pr }, 'main');
    const stamped = Date.parse((updateNode.mock.calls[0][1] as { linkedPr: LinkedPrState }).linkedPr.lastSyncedAt!);
    expect(stamped).toBeGreaterThanOrEqual(before - 1000);
  });
});

describe('handlePrClosed onlyNodeId (#308)', () => {
  it('a catch-up replay rewrites only its candidate; a sibling on the same PR keeps its mirror', async () => {
    rows = [
      { id: 'n1', externalLinks: [link], linkedPr: mirror },
      { id: 'n2', externalLinks: [link6], linkedPr: mirror },
    ];
    const both = { ...pr, body: 'Closes #5, closes #6' };
    expect(await handlePrClosed('o/r', both, 'main', '2026-10-05T00:00:00Z', 'n1')).toBe(1);
    expect(updateNode.mock.calls.map((c) => c[0])).toEqual(['n1']);
    updateNode.mockReset();
    expect(await handlePrClosed('o/r', both, 'main')).toBe(2); // the live webhook: every referenced node
  });
});

describe('headSince — when the head was pushed (#750)', () => {
  const open = { ...pr, state: 'open' as const };
  const written = () => (updateNode.mock.calls.at(-1)![1] as { linkedPr: LinkedPrState }).linkedPr;

  it('opened / synchronize stamp it on a mirror without a head sha; a reopen, a later edit and a checks update keep it', async () => {
    rows = [{ id: 'n1', externalLinks: [link], linkedPr: { ...mirror, headSince: '2026-10-01T00:00:00Z' } }];
    for (const action of ['opened', 'synchronize']) {
      const before = Date.now();
      await handlePrSnapshot('o/r', open, [], action);
      expect(Date.parse(written().headSince!)).toBeGreaterThanOrEqual(before - 1000);
    }

    await handlePrSnapshot('o/r', open, [], 'reopened');
    expect(written().headSince).toBe('2026-10-01T00:00:00Z');

    await handlePrSnapshot('o/r', open, [], 'edited');
    expect(written().headSince).toBe('2026-10-01T00:00:00Z');

    await handleCheckSuiteCompleted('o/r', { status: 'completed', conclusion: 'success', head_sha: 's', head_branch: 'h', pull_requests: [{ number: 9 }] } as never, async () => 'Closes #5');
    expect(written()).toMatchObject({ headSince: '2026-10-01T00:00:00Z', checks: { state: 'success' } });
  });

  it('a mirror with a head sha moves it only for a new sha: a reopen or a redelivered synchronize is no push (#837 review)', async () => {
    rows = [{ id: 'n1', externalLinks: [link], linkedPr: { ...mirror, headSince: '2026-10-01T00:00:00Z', headSha: open.head.sha } }];
    for (const action of ['reopened', 'synchronize']) {
      await handlePrSnapshot('o/r', open, [], action);
      expect(written()).toMatchObject({ headSince: '2026-10-01T00:00:00Z', headSha: open.head.sha });
    }
    const before = Date.now();
    await handlePrSnapshot('o/r', { ...open, head: { ...open.head, sha: 'f00dfeed' } }, [], 'synchronize');
    expect(Date.parse(written().headSince!)).toBeGreaterThanOrEqual(before - 1000);
    expect(written().headSha).toBe('f00dfeed');
  });

  it('a new mirror gets it even on an edit; an older mirror without it stays without on an edit', async () => {
    rows = [{ id: 'n1', externalLinks: [link], linkedPr: { ...mirror, number: 8 } }];
    await handlePrSnapshot('o/r', open, [], 'edited');
    expect(written().headSince).toBeDefined();

    rows = [{ id: 'n1', externalLinks: [link], linkedPr: mirror }];
    await handlePrSnapshot('o/r', open, [], 'edited');
    expect(written().headSince).toBeUndefined();
  });
});

describe('a PR that stops closing the ticket lets go of its mirror (#821)', () => {
  const noLongerCloses = 'Parts 1–4 of #5 (#5 stays open for the rest).';

  it('an edit that drops `Closes #5` releases the ticket\'s mirror', async () => {
    expect(await handlePrSnapshot('o/r', { ...pr, state: 'open', body: noLongerCloses }, [], 'edited')).toBe(1);
    expect(updateNode).toHaveBeenCalledWith('n1', { linkedPr: null });
  });

  it('merged after such an edit: the mirror is released, not left open (a merged PR listed as waiting)', async () => {
    expect(await handlePrClosed('o/r', { ...pr, body: noLongerCloses, merged: true }, 'main')).toBe(1);
    expect(updateNode).toHaveBeenCalledWith('n1', { linkedPr: null });
  });

  it('a mirror of another PR (a replacement took over) is left alone', async () => {
    rows = [{ id: 'n1', externalLinks: [link], linkedPr: { ...mirror, number: 10 } }];
    expect(await handlePrClosed('o/r', { ...pr, body: noLongerCloses, merged: true }, 'main')).toBe(0);
    expect(await handlePrSnapshot('o/r', { ...pr, state: 'open', body: noLongerCloses }, [], 'edited')).toBe(0);
    expect(updateNode).not.toHaveBeenCalled();
  });

  it('a done ticket whose issue is still open keeps the gate armed: mirror marked closed, not cleared (no probe-close of "#5 stays open")', async () => {
    rows = [{ id: 'n1', externalLinks: [{ ...link, state: 'open' } as ExternalLink], linkedPr: mirror, status: 'done', percentComplete: 100 }];
    expect(await handlePrSnapshot('o/r', { ...pr, state: 'open', body: noLongerCloses }, [], 'edited')).toBe(1);
    expect(updateNode).toHaveBeenCalledWith('n1', { linkedPr: expect.objectContaining({ number: 9, state: 'closed' }) });
    rows = [{ ...rows[0], linkedPr: { ...mirror, state: 'closed' } }];
    updateNode.mockReset();
    expect(await handlePrSnapshot('o/r', { ...pr, state: 'open', body: noLongerCloses }, [], 'edited')).toBe(0); // already let go
    expect(updateNode).not.toHaveBeenCalled();
  });

  it('a done ticket whose issue is closed: the mirror is cleared', async () => {
    rows = [{ id: 'n1', externalLinks: [{ ...link, state: 'closed' } as ExternalLink], linkedPr: mirror, status: 'done', percentComplete: 100 }];
    expect(await handlePrClosed('o/r', { ...pr, body: noLongerCloses, merged: true }, 'main')).toBe(1);
    expect(updateNode).toHaveBeenCalledWith('n1', { linkedPr: null });
  });

  it('a catch-up replay for one node releases only that node', async () => {
    rows = [
      { id: 'n1', externalLinks: [link], linkedPr: mirror },
      { id: 'n2', externalLinks: [link6], linkedPr: mirror },
    ];
    expect(await handlePrClosed('o/r', { ...pr, body: noLongerCloses }, 'main', '2026-10-05T00:00:00Z', 'n2')).toBe(1);
    expect(updateNode.mock.calls).toEqual([['n2', { linkedPr: null }]]);
  });
});
