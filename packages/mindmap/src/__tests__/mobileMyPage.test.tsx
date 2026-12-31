// @vitest-environment jsdom
/**
 * My page on the phone (stub data): the link idea-givers get by mail
 * (`?map=…&view=me`) opens it — before, the phone had no such tab and fell
 * back to the List —, an idea-giver lands on it, and "Open the map" goes to
 * the List tab. My page itself is tested in myPage.test.tsx.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const m = vi.hoisted(() => ({
  getMe: vi.fn(async () => ({ id: 'u1', name: 'Ann', email: 'a@x' })),
  getToken: vi.fn(() => 't'),
  fetchMaps: vi.fn(),
  fetchMap: vi.fn(),
  fetchMyMapAccess: vi.fn(),
  fetchVersions: vi.fn(async () => []),
  fetchAcceptances: vi.fn(async () => ({ acceptances: [] })),
  aiConfig: vi.fn(async () => ({ capabilities: { chat: false, embeddings: false } })),
}));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...m }));
vi.mock('../ws.js', () => ({ connectWs: () => ({ close: () => {}, send: () => {} }) }));
vi.mock('../MyPage.js', async () => {
  const { useMindmapStore: store } = await import('../store.js');
  return {
    MyPage: ({ onOpenMap }: { onOpenMap?: () => void }) => (
      <div data-testid="my-page-stub">
        My page of {store.getState().currentMapId}
        <button onClick={onOpenMap}>Open the map →</button>
      </div>
    ),
  };
});

import { resetAiCapabilities } from '../aiCapabilities.js';
import { MobileApp } from '../mobile/MobileApp.js';
import { useMindmapStore } from '../store.js';
import { parseUrlState } from '../urlState.js';

const node = { id: 'root', mapId: 'm1', text: 'Root ticket', parentId: null, childrenIds: [], attachments: [], assigneeIds: [], tags: [], dependencies: [], externalLinks: [], scopes: [], status: 'todo', computedEffort: 0, computedProgress: 0, healthSignal: 'on_track' };
const mapOf = (id: string) => ({ id, name: `Map ${id}`, rootNodeId: 'root', phases: [], statusWorkflow: [] });

function access(permission: 'view' | 'edit', extra = {}) {
  m.fetchMyMapAccess.mockResolvedValue({ permission, roleLabel: null, invitedByName: null, welcome: false, ...extra });
}
function open(search: string) {
  window.history.pushState({}, '', `/${search}`);
  return render(<MobileApp />);
}
const tab = (name: string) => screen.findByRole('tab', { name });
const view = () => parseUrlState(window.location.search).view;

beforeEach(() => {
  Element.prototype.scrollTo ??= () => {};
  sessionStorage.clear();
  localStorage.clear();
  resetAiCapabilities();
  useMindmapStore.setState({ user: null, currentMapId: null, currentMap: null, nodes: {}, selectedNodeId: null, activeView: 'mindmap', viewRole: 'all', error: null });
  m.fetchMaps.mockResolvedValue([mapOf('m1')]);
  m.fetchMap.mockImplementation(async (id: string) => ({ map: mapOf(id), nodes: [{ ...node, mapId: id }] }));
  access('edit');
});
afterEach(() => cleanup());

describe('My page on the phone', () => {
  it('the mail link opens My page, and the URL stays', async () => {
    open('?map=m1&view=me');
    expect((await screen.findByTestId('my-page-stub')).textContent).toContain('My page of m1');
    expect((await tab('My page')).getAttribute('aria-selected')).toBe('true');
    expect(view()).toBe('me');
    expect(screen.queryByRole('button', { name: 'Add node' })).toBeNull();
  });

  it('"Open the map" goes to the List tab', async () => {
    open('?map=m1&view=me');
    fireEvent.click(await screen.findByRole('button', { name: 'Open the map →' }));
    await screen.findByRole('button', { name: 'Add node' });
    expect((await tab('List')).getAttribute('aria-selected')).toBe('true');
    expect(view()).toBe('list');
  });

  it('an idea-giver lands on My page; an editor on the tab they had open', async () => {
    localStorage.setItem('mb_mobile_view', 'kanban');
    access('edit', { ideaGiver: true });
    const { unmount } = open('?map=m1');
    await screen.findByTestId('my-page-stub');
    expect(view()).toBe('me');
    unmount();
    access('edit');
    open('?map=m1');
    await waitFor(() => expect(view()).toBe('kanban'));
    expect(screen.queryByTestId('my-page-stub')).toBeNull();
  });
});
