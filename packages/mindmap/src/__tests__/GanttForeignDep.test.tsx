// @vitest-environment jsdom
/**
 * Products 6/7: a dependency on a node in another map of the product draws
 * as a short stub labelled "<map name> · <date>", not a line to a bar this
 * chart does not have.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import type { MindMap, Node } from '@mindblown/core';
import { computeTree } from '@mindblown/core';
import { makeNode, MAP_ID } from './needsYouFixtures.js';

vi.mock('../api.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../api.js')>();
  return { ...real, fetchSchedule: vi.fn() };
});

const api = await import('../api.js');
const { useMindmapStore } = await import('../store.js');
const { GanttView } = await import('../GanttView.js');

afterEach(cleanup);

const ROOT = makeNode('root', { parentId: null, text: 'App', childrenIds: ['a1'] });
const A1 = makeNode('a1', { parentId: 'root', text: 'Ship the client', effortEstimate: 3, dependencies: [{ targetNodeId: 'b1', type: 'FS', lag: 0 }] });
const ALL: Node[] = [ROOT, A1];

const foreign = (over: Record<string, unknown> = {}) => ({
  nodeId: 'b1',
  mapId: 'mB',
  mapName: 'Backend',
  text: 'Publish v2',
  done: false,
  start: '2026-11-02',
  end: '2026-11-11',
  behind: false,
  dependents: [{ nodeId: 'a1', type: 'FS', lag: 0 }],
  ...over,
});

function mockSchedule(f: ReturnType<typeof foreign>) {
  vi.mocked(api.fetchSchedule).mockResolvedValue({
    schedule: [
      { nodeId: 'a1', computedStart: 10, computedEnd: 13, duration: 3 },
      { nodeId: 'root', computedStart: 10, computedEnd: 13, duration: 3 },
    ],
    criticalPath: { path: [], totalDuration: 13, float: {} },
    projectStartDate: '2026-11-02',
    effortUnit: 'days',
    unitsPerDay: 1,
    workerCount: 1,
    focusFactor: 1,
    workingCalendar: null,
    foreignPredecessors: [f],
  } as never);
}

beforeEach(() => {
  useMindmapStore.setState({
    currentMapId: MAP_ID,
    currentMap: { id: MAP_ID, name: 'App', rootNodeId: 'root', phases: [], statusWorkflow: [] } as unknown as MindMap,
    nodes: Object.fromEntries(ALL.map((n) => [n.id, n])),
    rootNodeId: 'root',
    computed: computeTree(ALL),
    focusNodeId: null,
  });
});

describe('Gantt: a predecessor in another map (Products 6/7)', () => {
  it('draws a stub named after the other map with its projected finish', async () => {
    mockSchedule(foreign());
    render(<GanttView />);
    await waitFor(() => expect(screen.getByTestId('gantt-foreign-dep')).toBeTruthy());
    expect(screen.getByText('Backend · 2026-11-11')).toBeTruthy();
  });

  it('does not name a map the viewer cannot see', async () => {
    mockSchedule(foreign({ mapId: null, mapName: null, text: null }));
    render(<GanttView />);
    await waitFor(() => expect(screen.getByText('Another map · 2026-11-11')).toBeTruthy());
  });
});
