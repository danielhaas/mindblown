// @vitest-environment jsdom
/**
 * What a person does while the landing URL is still being applied stays: the
 * map is on screen before its access level and its sprint/version lists are in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';

const m = vi.hoisted(() => ({ fetchMap: vi.fn(), fetchMyMapAccess: vi.fn(), fetchCycles: vi.fn(), fetchVersions: vi.fn() }));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...m }));
vi.mock('../ws.js', () => ({ connectWs: () => ({ close: () => {}, isConnected: () => true, send: () => {} }) }));

import { useMindmapStore } from '../store.js';
import { useUrlState } from '../useUrlState.js';

const store = () => useMindmapStore.getState();
const param = (key: string) => new URLSearchParams(window.location.search).get(key);

function later<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}
const node = (id: string, parentId: string | null, childrenIds: string[] = []) => ({ id, parentId, childrenIds, text: id, tags: [], dependencies: [] });
const mapData = (id: string) => ({ map: { id, name: id, rootNodeId: 'root' }, nodes: [node('root', null, ['a', 'b']), node('a', 'root'), node('b', 'root')] });
const access = (permission: string, more = {}) => ({ permission, roleLabel: null, invitedByName: null, welcome: false, ...more });

let maps: Record<string, ReturnType<typeof later<unknown>>>;
let myAccess: ReturnType<typeof later<unknown>>;
let versions: ReturnType<typeof later<unknown>>;

beforeEach(() => {
  act(() => store().closeMap());
  useMindmapStore.setState({ user: { id: 'u1' } as never, maps: [], error: null, activeView: 'mindmap', viewRole: 'all', mapAccess: null, activeCycleFilter: null, wikiPage: null, wikiAt: null, wikiTour: null });
  maps = { m1: later(), m2: later() };
  myAccess = later();
  versions = later();
  m.fetchMap.mockReset().mockImplementation((id: string) => maps[id].promise);
  m.fetchMyMapAccess.mockReset().mockImplementation(() => myAccess.promise);
  m.fetchCycles.mockReset().mockResolvedValue([]);
  m.fetchVersions.mockReset().mockImplementation(() => versions.promise);
});
afterEach(() => {
  cleanup();
  window.history.replaceState({}, '', '/');
});

const land = (search: string) => {
  window.history.replaceState({}, '', `/${search}`);
  return renderHook(() => useUrlState());
};
const mapIn = (id = 'm1') => act(async () => maps[id].resolve(mapData(id)));
const listsIn = (list: unknown[] = []) => act(async () => versions.resolve(list));
const accessIn = (value: unknown) => act(async () => myAccess.resolve(value));

describe('while the lists of the map still load', () => {
  it.each(['wiki', 'kanban', 'mindmap'] as const)('a click on %s stays, and the address bar shows it', async (view) => {
    land('?map=m1&view=list');
    await mapIn();
    act(() => store().setActiveView(view));
    await listsIn();
    expect(store().activeView).toBe(view);
    expect(param('view')).toBe(view);
  });

  it('a wiki page opened stays', async () => {
    land('?map=m1&view=list');
    await mapIn();
    act(() => {
      store().setActiveView('wiki');
      store().setWikiPage('docs/b.md');
    });
    await listsIn();
    expect(store()).toMatchObject({ activeView: 'wiki', wikiPage: 'docs/b.md' });
    expect(param('page')).toBe('docs/b.md');
  });

  it('a node selected stays, and so does one deselected; the rest comes from the link', async () => {
    land('?map=m1&view=list&node=a&focus=a&depth=3');
    await mapIn();
    expect(store()).toMatchObject({ activeView: 'list', selectedNodeId: 'a', focusNodeId: 'a', maxDepth: 3 });
    act(() => store().selectNode('b'));
    await listsIn();
    expect(store()).toMatchObject({ activeView: 'list', selectedNodeId: 'b', focusNodeId: 'a', maxDepth: 3 });
    expect(param('node')).toBe('b');

    cleanup();
    act(() => store().closeMap());
    versions = later();
    land('?map=m1&view=list&node=a');
    await act(async () => {});
    act(() => store().selectNode(null));
    await listsIn();
    expect(store().selectedNodeId).toBeNull();
    expect(param('node')).toBeNull();
  });

  it('a filter picked stays; one from the link stays only if the map has it', async () => {
    land('?map=m1&view=list&v=v1');
    await mapIn();
    act(() => store().setActiveVersionFilter('v2'));
    await listsIn([{ id: 'v1' }, { id: 'v2' }]);
    expect(store().activeVersionFilter).toBe('v2');

    for (const [link, kept] of [['v1', 'v1'], ['gone', null]] as const) {
      cleanup();
      act(() => store().closeMap());
      land(`?map=m1&view=list&v=${link}`);
      await act(async () => {});
      expect(store().activeVersionFilter).toBe(kept);
      expect(param('v')).toBe(kept);
    }
  });

  it('leaving the map, or opening another one, is not overwritten', async () => {
    land('?map=m1&view=list&node=a');
    await mapIn();
    act(() => store().closeMap());
    act(() => store().setActiveView('mindmap'));
    await listsIn([{ id: 'v1' }]);
    expect(store()).toMatchObject({ currentMapId: null, activeView: 'mindmap', selectedNodeId: null, versions: [] });
    expect(param('map')).toBeNull();

    cleanup();
    versions = later();
    const first = versions;
    land('?map=m1&view=list&node=a');
    await act(async () => {});
    expect(store().currentMapId).toBe('m1');
    await act(async () => {
      maps.m2.resolve(mapData('m2'));
      await store().loadMap('m2');
    });
    act(() => {
      store().setActiveView('kanban');
      store().selectNode('b');
    });
    await act(async () => first.resolve([{ id: 'v1' }]));
    expect(store()).toMatchObject({ currentMapId: 'm2', activeView: 'kanban', selectedNodeId: 'b', versions: [] });
    expect(param('map')).toBe('m2');
    expect(param('view')).toBe('kanban');
  });
});

describe('while the access level still loads', () => {
  it.each(['kanban', 'mindmap'] as const)('a click on %s stays for a view-only person', async (view) => {
    land('?map=m1');
    await mapIn();
    await listsIn();
    act(() => store().setActiveView(view));
    await accessIn(access('view'));
    expect(store().activeView).toBe(view);
    expect(param('view')).toBe(view);
  });

  it('without a click it picks the view; a node selected meanwhile stays', async () => {
    land('?map=m1');
    await mapIn();
    await listsIn();
    act(() => store().selectNode('b'));
    await accessIn(access('edit', { ideaGiver: true }));
    expect(store()).toMatchObject({ activeView: 'me', selectedNodeId: 'b' });
    expect(param('view')).toBe('me');
  });

  it('the same for a map opened from the list', async () => {
    void store().openMap('m1');
    await mapIn();
    act(() => store().setActiveView('kanban'));
    await accessIn(access('view'));
    expect(store().activeView).toBe('kanban');
  });
});

describe('while the map itself still loads (its wiki is open)', () => {
  const landOnWiki = async (search = '?map=m1&view=wiki') => {
    land(search);
    await waitFor(() => expect(store()).toMatchObject({ currentMapId: 'm1', currentMap: null, activeView: 'wiki' }));
  };

  it('a click on another tab stays', async () => {
    await landOnWiki();
    act(() => store().setActiveView('kanban'));
    await mapIn();
    await listsIn();
    expect(store().activeView).toBe('kanban');
    expect(param('view')).toBe('kanban');
  });

  it('a ticket opened from the wiki stays selected', async () => {
    await landOnWiki('?map=m1&view=wiki&node=a');
    act(() => {
      store().selectNode('b');
      store().setActiveView('mindmap');
    });
    await mapIn();
    await listsIn();
    expect(store()).toMatchObject({ activeView: 'mindmap', selectedNodeId: 'b', selectedNodeIds: ['b'] });
  });

  it('another map opened stays when the first one comes in after it', async () => {
    await landOnWiki();
    act(() => void store().loadMap('m2'));
    await mapIn('m2');
    await mapIn('m1');
    await listsIn();
    expect(store()).toMatchObject({ currentMapId: 'm2', currentMap: { id: 'm2' } });
    expect(param('map')).toBe('m2');
  });

  it('left and opened again: the link is not applied a second time', async () => {
    await landOnWiki('?map=m1&view=wiki&page=docs/a.md&node=a');
    act(() => store().closeMap());
    act(() => void store().loadMap('m1'));
    await mapIn();
    act(() => store().setActiveView('kanban'));
    await listsIn();
    expect(store()).toMatchObject({ currentMapId: 'm1', activeView: 'kanban', selectedNodeId: null });
  });
});

it('Back while the landing link still loads wins over it', async () => {
  land('?map=m1&view=list&node=a');
  await mapIn();
  window.history.replaceState({}, '', '/?map=m1&view=kanban&node=b');
  await act(async () => void window.dispatchEvent(new PopStateEvent('popstate')));
  await listsIn();
  expect(store()).toMatchObject({ activeView: 'kanban', selectedNodeId: 'b' });
  expect(window.location.search).toBe('?map=m1&view=kanban&node=b');
  // And the next click is an entry of its own.
  const entries = window.history.length;
  act(() => store().setActiveView('list'));
  expect(window.history.length).toBe(entries + 1);
});
