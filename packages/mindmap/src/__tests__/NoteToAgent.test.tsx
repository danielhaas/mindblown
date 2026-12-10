// @vitest-environment jsdom
/** Note to the agent (claude-fleet#92): the box shows only while a fleet claim is held, posts a fleet-note, shows sent / picked up. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  canEdit: true,
  mapId: 'm1' as string | null,
  fetchComments: vi.fn(),
  createComment: vi.fn(),
  withdrawFleetNote: vi.fn(),
}));

vi.mock('../useCanEditMap.js', () => ({ useCanEditMap: () => mocks.canEdit }));
vi.mock('../store.js', () => ({ useMindmapStore: (sel: (s: { currentMapId: string | null }) => unknown) => sel({ currentMapId: mocks.mapId }) }));
vi.mock('../api.js', () => ({ fetchComments: mocks.fetchComments, createComment: mocks.createComment, withdrawFleetNote: mocks.withdrawFleetNote }));

import { NoteToAgentButton, NoteToAgentSection, noteTime } from '../NoteToAgent.js';
import type { CardPhase } from '../useTicketPhases.js';

const working: CardPhase = { text: 'Agent working · 3m', tone: 'active', prNumber: null, agentRunning: true };
const prOpen: CardPhase = { text: 'Waiting for CI', tone: 'waiting', prNumber: 12, agentRunning: false };

const note = (over: Record<string, unknown> = {}) => ({
  id: 'c1',
  nodeId: 'n1',
  userId: 'u1',
  userName: 'Dan',
  text: 'Use v2',
  kind: 'fleet-note',
  deliveredAt: null,
  createdAt: '2026-11-19T10:02:00.000Z',
  updatedAt: '2026-11-19T10:02:00.000Z',
  ...over,
});

afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  mocks.canEdit = true;
  mocks.mapId = 'm1';
  mocks.fetchComments.mockResolvedValue([]);
});

describe('NoteToAgentSection', () => {
  it('without a fleet claim and no open note: nothing shown', async () => {
    mocks.fetchComments.mockResolvedValue([note({ withdrawnAt: '2026-11-19T10:05:00.000Z' })]);
    render(<NoteToAgentSection mapId="m1" nodeId="n1" phase={undefined} />);
    await waitFor(() => expect(mocks.fetchComments).toHaveBeenCalledWith('m1', 'n1', 'fleet-note'));
    expect(screen.queryByTestId('note-to-agent')).toBeNull();
  });

  it('a done ticket without a claim: not even read', () => {
    render(<NoteToAgentSection mapId="m1" nodeId="n1" phase={undefined} done />);
    expect(screen.queryByTestId('note-to-agent')).toBeNull();
    expect(mocks.fetchComments).not.toHaveBeenCalled();
  });

  it('a done ticket with an open fleet PR: Withdraw shows — the hold does not ask the ticket status', async () => {
    mocks.fetchComments.mockResolvedValue([note({ deliveredAt: '2026-11-19T10:03:00.000Z' })]);
    mocks.withdrawFleetNote.mockResolvedValue(note({ deliveredAt: '2026-11-19T10:03:00.000Z', withdrawnAt: '2026-11-19T16:00:00.000Z' }));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<NoteToAgentSection mapId="m1" nodeId="n1" phase={undefined} done linkedPr={{ number: 12, head: 'fleet/n1-x', state: 'open' }} />);
    await waitFor(() => expect(screen.getByTestId('note-to-agent-withdraw')).toBeTruthy());
    fireEvent.click(screen.getByTestId('note-to-agent-withdraw'));
    await waitFor(() => expect(mocks.withdrawFleetNote).toHaveBeenCalledWith('m1', 'n1', 'c1'));
  });

  it("a done ticket whose open PR is a person's: nothing held, nothing shown", () => {
    render(<NoteToAgentSection mapId="m1" nodeId="n1" phase={undefined} done linkedPr={{ number: 14, head: 'dan/by-hand', state: 'open' }} />);
    expect(screen.queryByTestId('note-to-agent')).toBeNull();
    expect(mocks.fetchComments).not.toHaveBeenCalled();
  });

  it('Withdraw shows without a claim —a fix run that pushed nothing, or a dropped claim, leaves the hold standing', async () => {
    mocks.fetchComments.mockResolvedValue([note({ deliveredAt: '2026-11-19T10:03:00.000Z' })]);
    mocks.withdrawFleetNote.mockResolvedValue(note({ deliveredAt: '2026-11-19T10:03:00.000Z', withdrawnAt: '2026-11-19T16:00:00.000Z' }));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<NoteToAgentSection mapId="m1" nodeId="n1" phase={null} />);
    await waitFor(() => expect(screen.getByTestId('note-to-agent-withdraw')).toBeTruthy());
    expect(screen.getByTestId('note-to-agent-no-claim')).toBeTruthy();
    expect(screen.queryByTestId('note-to-agent-text')).toBeNull(); // nobody to write to
    fireEvent.click(screen.getByTestId('note-to-agent-withdraw'));
    await waitFor(() => expect(mocks.withdrawFleetNote).toHaveBeenCalledWith('m1', 'n1', 'c1'));
  });

  it("a person's PR (not a fleet/ branch): says a note doesn't hold it", async () => {
    render(<NoteToAgentSection mapId="m1" nodeId="n1" phase={prOpen} linkedPr={{ number: 14, head: 'dan/by-hand', state: 'open' }} />);
    expect(screen.getByTestId('note-to-agent-persons-pr').textContent).toContain("PR #14 is not the fleet's branch");
    render(<NoteToAgentSection mapId="m1" nodeId="n2" phase={prOpen} linkedPr={{ number: 12, head: 'fleet/n2-x', state: 'open' }} />);
    expect(screen.getAllByTestId('note-to-agent-persons-pr')).toHaveLength(1);
  });

  it('is not shown to a viewer without edit', () => {
    mocks.canEdit = false;
    render(<NoteToAgentSection mapId="m1" nodeId="n1" phase={working} />);
    expect(screen.queryByTestId('note-to-agent')).toBeNull();
  });

  it('is shown on an open PR before the merge too', async () => {
    render(<NoteToAgentSection mapId="m1" nodeId="n1" phase={prOpen} />);
    expect(screen.getByTestId('note-to-agent')).toBeTruthy();
    await waitFor(() => expect(mocks.fetchComments).toHaveBeenCalledWith('m1', 'n1', 'fleet-note'));
  });

  it('posts a fleet-note, shows it as sent, then picked up when the worker acknowledges', async () => {
    mocks.createComment.mockResolvedValue(note());
    render(<NoteToAgentSection mapId="m1" nodeId="n1" phase={working} />);
    fireEvent.change(screen.getByTestId('note-to-agent-text'), { target: { value: '  Use v2  ' } });
    fireEvent.click(screen.getByTestId('note-to-agent-send'));
    await waitFor(() => expect(screen.getByTestId('note-to-agent-status').textContent).toBe(`sent ${noteTime('2026-11-19T10:02:00.000Z')}`));
    expect(mocks.createComment).toHaveBeenCalledWith('m1', 'n1', 'Use v2', 'fleet-note');

    // The worker's PATCH arrives as comment:updated over the socket — without the author name.
    act(() => {
      window.dispatchEvent(
        new CustomEvent('ws:comment', {
          detail: { type: 'comment:updated', nodeId: 'n1', comment: { ...note({ deliveredAt: '2026-11-19T10:03:00.000Z' }), userName: undefined } },
        }),
      );
    });
    expect(screen.getByTestId('note-to-agent-status').textContent).toBe(`picked up at ${noteTime('2026-11-19T10:03:00.000Z')}`);
    expect(screen.getByTestId('note-to-agent-item').textContent).toContain('Dan');
  });
});

describe('NoteToAgentButton (Kanban card)', () => {
  it('only while a fleet claim is held, and for an editor', () => {
    const { rerender } = render(<NoteToAgentButton nodeId="n1" phase={null} />);
    expect(screen.queryByTestId('note-to-agent-card')).toBeNull();
    rerender(<NoteToAgentButton nodeId="n1" phase={working} />);
    expect(screen.getByTestId('note-to-agent-card')).toBeTruthy();
    mocks.canEdit = false;
    rerender(<NoteToAgentButton nodeId="n1" phase={prOpen} />);
    expect(screen.queryByTestId('note-to-agent-card')).toBeNull();
  });

  it('asks for the text and posts a fleet-note', async () => {
    mocks.createComment.mockResolvedValue(note());
    vi.spyOn(window, 'prompt').mockReturnValue(' Use v2 ');
    render(<NoteToAgentButton nodeId="n1" phase={working} />);
    fireEvent.click(screen.getByTestId('note-to-agent-card'));
    await waitFor(() => expect(screen.getByTestId('note-to-agent-card').textContent).toBe('Note sent'));
    expect(mocks.createComment).toHaveBeenCalledWith('m1', 'n1', 'Use v2', 'fleet-note');
  });
});
