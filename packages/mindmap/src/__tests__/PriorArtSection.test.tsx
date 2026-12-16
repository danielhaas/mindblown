// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Node } from '@mindblown/core';

const api = vi.hoisted(() => {
  class ApiError extends Error {
    constructor(public status: number, message: string, public code?: string) {
      super(message);
    }
  }
  return { ApiError, getPriorArt: vi.fn(), startPriorArt: vi.fn() };
});
vi.mock('../api.js', () => api);
vi.mock('../mediaDownload.js', () => ({ attachmentClick: () => () => {} }));

import { PriorArtSection } from '../PriorArtSection.js';

const node = (over: Partial<Node> = {}): Node =>
  ({ id: 'n1', mapId: 'm1', text: 'Sync engine', attachments: [], ...over }) as Node;
const running = { runId: 'r1', nodeId: 'n1', mapId: 'm1', state: 'running', startedAt: '2026-12-16T09:05:00' };

afterEach(() => {
  cleanup();
  api.getPriorArt.mockReset();
  api.startPriorArt.mockReset();
});

describe('PriorArtSection', () => {
  it('starts a run with the hint and shows it running', async () => {
    api.getPriorArt.mockResolvedValue({ run: null });
    api.startPriorArt.mockResolvedValue({ run: running });
    render(<PriorArtSection node={node()} />);
    fireEvent.change(screen.getByTestId('prior-art-hint'), { target: { value: 'self-hosted' } });
    fireEvent.click(screen.getByTestId('prior-art-start'));
    expect((await screen.findByTestId('prior-art-running')).textContent).toBe('Searching the web… (started 09:05)');
    expect(api.startPriorArt).toHaveBeenCalledWith('m1', 'n1', 'self-hosted');
  });

  it('reads a running run on open, and shows the report link on the socket event', async () => {
    api.getPriorArt.mockResolvedValue({ run: running });
    const att = { id: 'a1', kind: 'file', url: '/api/media/x/report.md', title: 'Prior art — Sync engine.md' };
    const { rerender } = render(<PriorArtSection node={node()} />);
    await screen.findByTestId('prior-art-running');
    rerender(<PriorArtSection node={node({ attachments: [att as never] })} />);
    act(() => {
      window.dispatchEvent(new CustomEvent('ws:prior-art', {
        detail: { nodeId: 'n1', run: { ...running, state: 'done', attachmentId: 'a1' } },
      }));
    });
    const link = await screen.findByTestId('prior-art-report');
    expect(link.getAttribute('href')).toBe('/api/media/x/report.md');
    expect(screen.queryByTestId('prior-art-running')).toBeNull();
    expect(api.getPriorArt).toHaveBeenCalledTimes(1); // no polling
  });

  it('ignores the event for another node', async () => {
    api.getPriorArt.mockResolvedValue({ run: running });
    render(<PriorArtSection node={node()} />);
    await screen.findByTestId('prior-art-running');
    act(() => {
      window.dispatchEvent(new CustomEvent('ws:prior-art', { detail: { nodeId: 'n2', run: { ...running, nodeId: 'n2', state: 'done' } } }));
    });
    expect(screen.getByTestId('prior-art-running')).toBeTruthy();
  });

  it('a failed run shows the error and Retry', async () => {
    api.getPriorArt.mockResolvedValue({ run: { ...running, state: 'failed', error: 'Claude refused' } });
    render(<PriorArtSection node={node()} />);
    expect((await screen.findByTestId('prior-art-failed')).textContent).toContain('Claude refused');
    expect(screen.getByTestId('prior-art-start').textContent).toBe('Retry');
  });

  it('a refusal shows the server message and disables the button with it as tooltip', async () => {
    api.getPriorArt.mockResolvedValue({ run: null });
    const msg = 'Prior-art search needs Claude, which is unavailable right now';
    api.startPriorArt.mockRejectedValue(new api.ApiError(503, msg, 'AI_UNAVAILABLE'));
    render(<PriorArtSection node={node()} />);
    fireEvent.click(screen.getByTestId('prior-art-start'));
    expect((await screen.findByTestId('prior-art-refused')).textContent).toBe(msg);
    const btn = screen.getByTestId('prior-art-start') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.title).toBe(msg);
    expect(screen.queryByTestId('prior-art-running')).toBeNull();
  });
});
