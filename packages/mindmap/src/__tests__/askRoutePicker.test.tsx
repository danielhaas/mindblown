// @vitest-environment jsdom
/**
 * "Who knows?" on a Questions card (Onboarding 3/6): suggestions from
 * attribution, one click confirms — nothing is routed before it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const { suggestAskAnswerers, routeAsk, unrouteAsk } = vi.hoisted(() => ({ suggestAskAnswerers: vi.fn(), routeAsk: vi.fn(), unrouteAsk: vi.fn() }));
vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  suggestAskAnswerers,
  routeAsk,
  unrouteAsk,
}));

import { RoutePicker, routeText } from '../AsksView.js';

const route = { userId: 'v2', userName: 'Otto Other', anyone: false, whoKnows: null, urgent: false, routedBy: 'u1', routedAt: 't', source: 'member' as const, notifiedAt: null };

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('RoutePicker', () => {
  it('shows who might know and why; a click on one routes to them', async () => {
    suggestAskAnswerers.mockResolvedValue({
      suggestions: [{ userId: 'v2', name: 'Otto Other', permission: 'view', why: 'reported a related ticket', score: 3 }],
      members: [{ userId: 'u1', name: 'Dan Haas', permission: 'admin' }, { userId: 'v2', name: 'Otto Other', permission: 'view' }],
    });
    routeAsk.mockResolvedValue(route);
    const onRouted = vi.fn();
    render(<RoutePicker mapId="m1" askId="q1" current={null} onRouted={onRouted} />);
    fireEvent.click(screen.getByRole('button', { name: 'Who knows?' }));
    expect(await screen.findByText(/reported a related ticket · view access/)).toBeTruthy();
    expect(routeAsk).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Ask Otto Other' }));
    await waitFor(() => expect(routeAsk).toHaveBeenCalledWith('m1', 'q1', { userId: 'v2', whoKnows: null }));
    expect(onRouted).toHaveBeenCalledWith(route);
  });

  it('opens it to anyone with a hint; a routed ask can be taken back', async () => {
    suggestAskAnswerers.mockResolvedValue({ suggestions: [], members: [] });
    routeAsk.mockResolvedValue({ ...route, userId: null, userName: null, anyone: true, whoKnows: 'the CDN' });
    unrouteAsk.mockResolvedValue({ removed: true });
    const onRouted = vi.fn();
    const { rerender } = render(<RoutePicker mapId="m1" askId="q1" current={null} onRouted={onRouted} />);
    fireEvent.click(screen.getByRole('button', { name: 'Who knows?' }));
    expect(await screen.findByText(/Nobody on the map reported/)).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText(/Who knows/), { target: { value: 'the CDN' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open to anyone' }));
    await waitFor(() => expect(routeAsk).toHaveBeenCalledWith('m1', 'q1', { anyone: true, whoKnows: 'the CDN' }));
    rerender(<RoutePicker mapId="m1" askId="q1" current={route} onRouted={onRouted} />);
    fireEvent.click(screen.getByRole('button', { name: 'Take back' }));
    await waitFor(() => expect(onRouted).toHaveBeenLastCalledWith(null));
  });

  it('routeText names the person or "anyone", the hint and urgency', () => {
    expect(routeText(route)).toBe('→ Otto Other');
    expect(routeText({ ...route, anyone: true, userName: null, whoKnows: 'the CDN', urgent: true })).toBe('→ anyone on the map (who knows: the CDN) · urgent');
  });
});
