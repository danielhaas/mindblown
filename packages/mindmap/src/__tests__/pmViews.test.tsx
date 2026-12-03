// @vitest-environment jsdom
/**
 * The PM view of where things stand (PM round, 03.12.2026): a view-access
 * PM found out where things stand only through Ask — the views fought her.
 *
 *   - Blocked: "Nothing blocked 🎉" next to 17 "Needs you" cards → it says
 *     how many wait on a person, and links to the board;
 *   - Kanban: "NEEDS YOU" read as "needs me" to every viewer → it names who;
 *     proposals stay off the board until accepted;
 *   - Releases / Overview with no version: "No release planned yet" to a
 *     view user, not "Click + New version".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Node } from '@mindblown/core';

const api = vi.hoisted(() => ({
  fetchReleaseForecast: vi.fn(),
  fetchChangeHistory: vi.fn(),
  fetchFleet: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...api }));

import { BlockedPanel, useBlockedLeaves } from '../BlockedPanel.js';
import { KanbanView } from '../KanbanView.js';
import { ReleasesView } from '../ReleasesView.js';
import { DigestView } from '../DigestView.js';
import { useMindmapStore } from '../store.js';
import { makeNode, WORKFLOW, MAP_ID } from './needsYouFixtures.js';

const PROPOSED = { state: 'proposed', merge: 'pr-only', by: null, at: '2026-12-01T00:00:00.000Z' } as const;

function setNodes(list: Node[]) {
  const root = makeNode('root', { parentId: null, text: 'Project', approval: null, childrenIds: list.map((n) => n.id) } as Partial<Node>);
  const nodes: Record<string, Node> = { root };
  for (const n of list) nodes[n.id] = n;
  useMindmapStore.setState({ nodes, rootNodeId: 'root' });
  useMindmapStore.getState().recompute();
}

const MEMBERS = [
  { userId: 'u-dan', name: 'Dan Haas', permission: 'admin' as const },
  { userId: 'u-pm', name: 'Paula Meier', permission: 'view' as const },
];

beforeEach(() => {
  api.fetchReleaseForecast.mockReset().mockResolvedValue({ releases: [], netEffortPerDay: 0 });
  api.fetchChangeHistory.mockReset().mockResolvedValue({ events: [] });
  api.fetchFleet.mockReset().mockRejectedValue(new Error('no fleet'));
  useMindmapStore.setState({
    currentMapId: MAP_ID,
    currentMap: { id: MAP_ID, rootNodeId: 'root', statusWorkflow: WORKFLOW, effortUnit: 'days', fleetId: null } as never,
    user: { id: 'u-pm', name: 'Paula Meier', email: 'p@x' } as never,
    members: MEMBERS,
    membersMapId: MAP_ID,
    membersError: null,
    loadMembers: vi.fn(async () => {}) as never,
    versions: [],
    activeView: 'mindmap',
    mapAccess: null,
  });
});
afterEach(() => cleanup());

function Blocked() {
  const blocked = useBlockedLeaves();
  return <BlockedPanel onClose={() => {}} blocked={blocked} />;
}

describe('Blocked panel counts what waits on a person', () => {
  it('nothing blocked by work, but tickets held for a person: says how many, links to the board', () => {
    setNodes([makeNode('a', { tags: ['needs-human'] }), makeNode('b', { tags: ['needs-dan'] }), makeNode('c')]);
    render(<Blocked />);
    expect(screen.queryByText(/Nothing blocked\. 🎉/)).toBeNull();
    const link = screen.getByTestId('blocked-wait-on-person');
    expect(link.textContent).toBe('Nothing blocked by work; 2 wait on a person →');
    fireEvent.click(link);
    expect(useMindmapStore.getState().activeView).toBe('kanban');
  });

  it('with blocked work too, the held ones are named above the list', () => {
    setNodes([makeNode('a', { tags: ['needs-human'] }), makeNode('x', { blockedReason: 'No staging token' })]);
    render(<Blocked />);
    expect(screen.getByTestId('blocked-wait-on-person').textContent).toBe('Not listed here: 1 waits on a person →');
    expect(screen.getByText('"No staging token"')).toBeTruthy();
  });

  it('truly nothing: still the all-clear, and no field-name jargon', () => {
    setNodes([makeNode('c')]);
    render(<Blocked />);
    expect(screen.getByText('Nothing blocked. 🎉')).toBeTruthy();
    expect(document.body.textContent).not.toContain('blockedReason');
  });
});

describe('Kanban', () => {
  it('names who a held card needs — "Needs you" only for that person', () => {
    setNodes([makeNode('a', { text: 'Upload to the store', tags: ['needs-human'] }), makeNode('b', { text: 'Sign the contract', tags: ['needs-paula'] })]);
    render(<KanbanView />);
    const badges = screen.getAllByTestId('kanban-card-human').map((b) => b.textContent);
    // needs-human → the map owner (its one admin); needs-paula → the viewer.
    expect(badges.sort()).toEqual(['Needs Dan', 'Needs you']);
  });

  it('the map owner sees "Needs you" on the unnamed holds; with no owner known it says "Needs a person"', () => {
    setNodes([makeNode('a', { tags: ['needs-human'] })]);
    useMindmapStore.setState({ user: { id: 'u-dan', name: 'Dan Haas' } as never });
    const { unmount } = render(<KanbanView />);
    expect(screen.getByTestId('kanban-card-human').textContent).toBe('Needs you');
    unmount();
    useMindmapStore.setState({ user: { id: 'u-pm', name: 'Paula Meier' } as never, members: [] });
    render(<KanbanView />);
    expect(screen.getByTestId('kanban-card-human').textContent).toBe('Needs a person');
  });

  it('keeps proposals off the board until accepted', () => {
    setNodes([
      // P0: the no-status column shows that group open, so a missing card is really gone.
      makeNode('p1', { text: 'Dark mode please', tags: ['proposal'], approval: PROPOSED, status: null, priority: 'P0' } as Partial<Node>),
      makeNode('p2', { text: 'CSV export', tags: ['proposal'], status: 'todo' }),
      makeNode('t1', { text: 'Build login', status: null, priority: 'P0' }),
    ]);
    render(<KanbanView />);
    expect(screen.queryByText('Dark mode please')).toBeNull();
    // Accepted (approved stamp): a ticket like any other.
    expect(screen.getByText('CSV export')).toBeTruthy();
    expect(screen.getByText('Build login')).toBeTruthy();
  });
});

describe('no release planned', () => {
  const viewAccess = () => useMindmapStore.setState({ mapAccess: { mapId: MAP_ID, permission: 'view', roleLabel: null, invitedByName: null, welcome: false } });

  it('Releases: a view user reads "No release planned yet", an editor the + New version hint', async () => {
    viewAccess();
    const { unmount } = render(<ReleasesView />);
    expect(await screen.findByText('No release planned yet')).toBeTruthy();
    expect(screen.queryByText(/Click "\+ New version"/)).toBeNull();
    unmount();
    useMindmapStore.setState({ mapAccess: { mapId: MAP_ID, permission: 'edit', roleLabel: null, invitedByName: null, welcome: false } });
    render(<ReleasesView />);
    expect(await screen.findByText(/Click "\+ New version"/)).toBeTruthy();
  });

  it('Overview: a view user reads "No release planned yet."', async () => {
    setNodes([]);
    viewAccess();
    render(<DigestView />);
    expect(await screen.findByText('No release planned yet.')).toBeTruthy();
    expect(screen.queryByText(/Create a version/)).toBeNull();
  });
});
