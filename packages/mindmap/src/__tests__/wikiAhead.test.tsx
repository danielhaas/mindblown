// @vitest-environment jsdom
/**
 * The Wiki opens before the map is in: a link to it, or a map that lands on
 * it, needs the map id only. What the reader does meanwhile stays; leaving,
 * or a map that can't be loaded, leads back to the list.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';

const m = vi.hoisted(() => ({ fetchMap: vi.fn(), fetchMyMapAccess: vi.fn(), fetchCycles: vi.fn(async () => []), fetchVersions: vi.fn(async () => []) }));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...m }));
vi.mock('../ws.js', () => ({ connectWs: () => ({ close: () => {}, isConnected: () => true, send: () => {} }) }));

import { useMindmapStore } from '../store.js';
import { useUrlState } from '../useUrlState.js';

const store = () => useMindmapStore.getState();
const MAP = { map: { id: 'm1', name: 'Harbour', rootNodeId: 'root' }, nodes: [] };
let arrive: (data: unknown) => void;
let fail: (err: Error) => void;

beforeEach(() => {
  act(() => store().closeMap());
  useMindmapStore.setState({ user: { id: 'u1' } as never, maps: [], error: null, activeView: 'mindmap', viewRole: 'all', mapAccess: null, wikiPage: null, wikiTour: null });
  m.fetchMap.mockReset().mockImplementation(() => new Promise((res, rej) => ((arrive = res), (fail = rej))));
  m.fetchMyMapAccess.mockReset().mockResolvedValue({ permission: 'view', roleLabel: null, invitedByName: null, welcome: false });
});
afterEach(() => {
  cleanup();
  window.history.replaceState({}, '', '/');
});

const land = (search: string) => {
  window.history.replaceState({}, '', `/${search}`);
  return renderHook(() => useUrlState());
};

describe('the Wiki ahead of its map', () => {
  it('a link to a page opens it at once; the page read when the map comes in stays', async () => {
    const { result } = land('?map=m1&view=wiki&page=docs/a.md');
    await waitFor(() => expect(store()).toMatchObject({ currentMapId: 'm1', currentMap: null, activeView: 'wiki', wikiPage: 'docs/a.md' }));
    expect(result.current).toBe(false);
    act(() => store().setWikiPage('docs/b.md'));
    await act(async () => arrive(MAP));
    await waitFor(() => expect(window.location.search).toContain('page=docs%2Fb.md'));
    expect(store()).toMatchObject({ currentMap: { name: 'Harbour' }, activeView: 'wiki', wikiPage: 'docs/b.md' });
  });

  it('a view-only person without a view in the link lands on it at once; an editor waits for the map', async () => {
    land('?map=m1');
    await waitFor(() => expect(store()).toMatchObject({ currentMapId: 'm1', activeView: 'wiki', mapAccess: { permission: 'view' } }));
    cleanup();
    act(() => store().closeMap());
    useMindmapStore.setState({ activeView: 'mindmap' });
    m.fetchMyMapAccess.mockResolvedValue({ permission: 'edit', roleLabel: null, invitedByName: null, welcome: false });
    land('?map=m1');
    await act(async () => {});
    expect(store().currentMapId).toBeNull();
    await act(async () => arrive(MAP));
    expect(store()).toMatchObject({ currentMapId: 'm1', activeView: 'mindmap' });
  });

  it('opened from the list too', async () => {
    void store().openMap('m1');
    await waitFor(() => expect(store()).toMatchObject({ currentMapId: 'm1', currentMap: null, activeView: 'wiki' }));
    await act(async () => arrive(MAP));
    expect(store()).toMatchObject({ currentMap: { name: 'Harbour' }, activeView: 'wiki' });
  });

  it('left before the map is in: it does not open again', async () => {
    land('?map=m1&view=wiki');
    await waitFor(() => expect(store().currentMapId).toBe('m1'));
    act(() => store().closeMap());
    await act(async () => arrive(MAP));
    expect(store()).toMatchObject({ currentMapId: null, currentMap: null, loading: false });
  });

  it('a map that cannot be loaded: back to the list with the error', async () => {
    land('?map=m1&view=wiki');
    await waitFor(() => expect(store().currentMapId).toBe('m1'));
    await act(async () => fail(new Error('Map m1 not found')));
    expect(store()).toMatchObject({ currentMapId: null, error: 'Map m1 not found', loading: false });
  });
});
