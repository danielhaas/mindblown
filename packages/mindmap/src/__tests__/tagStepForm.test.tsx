// @vitest-environment jsdom
/**
 * A person adds a hold tag in the ticket panel: the tag is saved as always,
 * and the two fields of the to-do show right under it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const m = vi.hoisted(() => ({ saveAskStep: vi.fn(async () => ({})), fetchNode: vi.fn() }));
vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  ...m,
  fetchComments: vi.fn(async () => []),
  getGitHubInstallStatus: vi.fn(async () => ({ connected: false, installations: [], appConfigured: false })),
  getGitHubRepositories: vi.fn(),
}));

import { PropertyPanel } from '../PropertyPanel.js';
import { useMindmapStore } from '../store.js';
import { makeNode, MAP_ID } from './needsYouFixtures.js';

const updateNode = vi.fn();

function open(over: Parameters<typeof makeNode>[1] = {}) {
  const node = makeNode('n1', { text: 'Test live: login', ...over });
  useMindmapStore.setState({
    currentMapId: MAP_ID,
    currentMap: { id: MAP_ID, createdBy: 'me', name: 'M', statusWorkflow: [] } as never,
    user: { id: 'me', email: 'me@example.test' } as never,
    members: [{ userId: 'me', name: 'Me', permission: 'edit' }] as never,
    nodes: { n1: node },
    selectedNodeId: 'n1',
    updateNode,
  } as never);
  m.fetchNode.mockResolvedValue(node);
  render(<PropertyPanel />);
}
const tagsInput = () => screen.getByPlaceholderText('tag1, tag2, ...');

beforeEach(() => {
  vi.clearAllMocks();
  // What the panel's other sections read is not under test.
  vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('offline'))));
});
afterEach(cleanup);

describe('a hold tag added in the ticket panel', () => {
  it('shows the two fields; one filled is enough to save', async () => {
    open({ tags: ['ui'] });
    expect(screen.queryByTestId('tag-step-form')).toBeNull();
    fireEvent.change(tagsInput(), { target: { value: 'ui, needs-dan' } });
    expect(screen.getByTestId('tag-step-form')).toBeTruthy();
    // The tag itself is saved without them.
    await waitFor(() => expect(updateNode).toHaveBeenCalledWith('n1', { tags: ['ui', 'needs-dan'] }));
    fireEvent.change(screen.getByLabelText('Your step'), { target: { value: 'Log in on the phone' } });
    fireEvent.click(screen.getByText('Save step'));
    await waitFor(() => expect(screen.getByTestId('tag-step-saved')).toBeTruthy());
    expect(m.saveAskStep).toHaveBeenCalledWith(MAP_ID, 'step-n1', { step: 'Log in on the phone' });
  });

  it('a ticket that came with the tag, and a parent, are left alone', () => {
    open({ tags: ['needs-human'] });
    expect(screen.queryByTestId('tag-step-form')).toBeNull();
    cleanup();
    open({ tags: [], childrenIds: ['c1'] });
    fireEvent.change(tagsInput(), { target: { value: 'needs-human' } });
    expect(screen.queryByTestId('tag-step-form')).toBeNull();
  });
});
