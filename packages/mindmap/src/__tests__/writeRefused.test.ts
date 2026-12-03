// @vitest-environment jsdom
/**
 * Every write the server refuses for lack of permission (403) shows a
 * toast — the sweep over the class, not one panel at a time. A view-only
 * PM pressed Send, the server answered 403, and nothing told her.
 *
 * The real api.ts request path runs against a stubbed fetch; the store's
 * optimistic writes go through it too, so they are covered by the same rule.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '../api.js';
import { useToasts } from '../toast.js';
import { useMindmapStore } from '../store.js';

const DENIED = { error: { code: 'FORBIDDEN', message: 'You need edit permission on this map' } };

function respond(status: number, body: unknown) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
}

const texts = () => useToasts.getState().toasts.map((t) => t.text);

// Each test an hour after the last: the same refusal is folded into one toast only within seconds.
let hour = 0;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(Date.UTC(2026, 11, 3, 0, 0, 0) + ++hour * 3_600_000));
  useToasts.setState({ toasts: [] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a refused write says so', () => {
  // One write of each method, from the panels the brief names: comments, the ticket, map settings, the weekly switch.
  const writes: Array<[string, () => Promise<unknown>]> = [
    ['POST a comment', () => api.createComment('m1', 'n1', 'hello')],
    ['PUT a node', () => api.updateNode('m1', 'n1', { status: 'done' } as never)],
    ['PUT the map', () => api.updateMap('m1', { name: 'X' } as never)],
    ['DELETE a node', () => api.deleteNode('m1', 'n1')],
    ['PUT my weekly switch', () => api.setMyWeekly('m1', false)],
  ];

  for (const [label, write] of writes) {
    it(`${label}: 403 → a warning toast with the server's reason, and the call still rejects`, async () => {
      vi.stubGlobal('fetch', respond(403, DENIED));
      await expect(write()).rejects.toMatchObject({ status: 403 });
      expect(texts()).toEqual(['Not saved — you need edit permission on this map.']);
      expect(useToasts.getState().toasts[0].warn).toBe(true);
    });
  }

  it('a read refused (GET 403) is not a write: no toast', async () => {
    vi.stubGlobal('fetch', respond(403, DENIED));
    await expect(api.fetchComments('m1', 'n1')).rejects.toMatchObject({ status: 403 });
    expect(texts()).toEqual([]);
  });

  it('other failures are left to their panels', async () => {
    vi.stubGlobal('fetch', respond(409, { error: { code: 'REVISION_CONFLICT', message: 'Changed meanwhile' } }));
    await expect(api.updateMap('m1', { name: 'X' } as never)).rejects.toMatchObject({ status: 409 });
    expect(texts()).toEqual([]);
  });

  it('a burst of refused optimistic edits is one toast, not one per keystroke', async () => {
    vi.stubGlobal('fetch', respond(403, DENIED));
    await Promise.allSettled([api.updateMap('m1', { name: 'a' } as never), api.updateMap('m1', { name: 'ab' } as never)]);
    expect(texts()).toHaveLength(1);
  });

  it("the store's optimistic node edit: rolled back AND announced", async () => {
    vi.stubGlobal('fetch', respond(403, DENIED));
    const node = { id: 'n1', mapId: 'm1', parentId: null, childrenIds: [], dependencies: [], attachments: [], assigneeIds: [], text: 'Old', tags: [], status: 'todo', revision: 1 };
    useMindmapStore.setState({ currentMapId: 'm1', nodes: { n1: node } as never });
    useMindmapStore.getState().updateNode('n1', { text: 'New' });
    expect(useMindmapStore.getState().nodes.n1.text).toBe('New');
    await vi.waitFor(() => expect(texts()).toEqual(['Not saved — you need edit permission on this map.']));
    await vi.waitFor(() => expect(useMindmapStore.getState().nodes.n1.text).toBe('Old'));
  });
});
