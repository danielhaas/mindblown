// @vitest-environment jsdom
/** The Kanban's "Needs you" follows the clock: a step whose start date passes on an open board. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { useMemo } from 'react';
import type { Node, StatusDef } from '@mindblown/core';
import { useClock } from '../useClock.js';
import { personHolds } from '../kanban.js';

const workflow: StatusDef[] = [{ id: 'todo', name: 'Todo', category: 'todo', color: '#000', position: 0 }];
const APPROVED = { state: 'approved', merge: 'auto', by: null, at: '2026-10-28T00:00:00.000Z' } as const;
const node = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, text: id, parentId: 'root', childrenIds: [], status: 'todo', tags: [], blockedReason: null, approval: APPROVED, dependencies: [], ...extra }) as unknown as Node;

describe('useClock', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T08:59:30Z'));
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('a step whose start date passes turns to "Needs you" within a minute, no node change needed', () => {
    const nodes = [node('root', { parentId: null }), node('pilot', { tags: ['needs-human'], startDate: '2026-12-01T09:00:00Z' })];
    const { result } = renderHook(() => {
      const now = useClock();
      return useMemo(() => personHolds(nodes, workflow, new Date(now)), [now]);
    });
    expect(result.current.has('pilot')).toBe(false);
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(result.current.get('pilot')).toBe('Needs a person: tagged needs-human');
  });

  it('stops ticking when unmounted', () => {
    const { unmount } = renderHook(() => useClock());
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
