// @vitest-environment jsdom
/**
 * "Can you help?" in the wiki sidebar (Onboarding 3/6): the asks routed to
 * the signed-in user and the ones open to anyone, each with its context
 * links and an answer box that answers like the Questions card.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AskHelpItem } from '@mindblown/core';

const { fetchAsksForMe, answerAsk } = vi.hoisted(() => ({ fetchAsksForMe: vi.fn(), answerAsk: vi.fn() }));
vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  fetchAsksForMe,
  answerAsk,
}));

import { CanYouHelp } from '../CanYouHelp.js';

const item = (over: Partial<AskHelpItem> = {}): AskHelpItem => ({
  askId: 'q1',
  mapId: 'm1',
  question: 'Which bank account does billing use?',
  title: 'Billing export',
  options: ['EU', 'US'],
  askedBy: 'fleet',
  forMe: true,
  whoKnows: null,
  urgent: false,
  since: '2026-12-01T00:00:00Z',
  context: { ticketUrl: 'https://forge/issues/12', ticketLabel: '#12', nodeId: 'n1', nodeTitle: 'Billing export', docPath: 'docs/billing.md', proposalId: null, proposalTitle: null },
  ...over,
});

beforeEach(() => {
  fetchAsksForMe.mockResolvedValue({
    items: [item(), item({ askId: 'q2', title: 'CDN', question: 'Who runs the CDN?', forMe: false, whoKnows: 'who set up the CDN', options: [], context: { ...item().context, ticketUrl: null, docPath: null } })],
  });
  answerAsk.mockResolvedValue({ ask: { status: 'answered', answeredBy: 'Vera Viewer', writes: [] }, plan: {}, ok: true, node: null });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('CanYouHelp', () => {
  it('lists mine and open-to-anyone; opens one with its context; answers in the wiki', async () => {
    const onOpenDoc = vi.fn();
    render(<CanYouHelp mapId="m1" onOpenDoc={onOpenDoc} />);
    expect(await screen.findByText('Can you help? (2)')).toBeTruthy();
    expect(screen.getByText('For you')).toBeTruthy();
    expect(screen.getByText('Anyone')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Billing export/ }));
    expect(screen.getByText('Which bank account does billing use?')).toBeTruthy();
    expect((screen.getByRole('link', { name: /Ticket #12/ }) as HTMLAnchorElement).href).toBe('https://forge/issues/12');
    fireEvent.click(screen.getByRole('button', { name: /Page docs\/billing.md/ }));
    expect(onOpenDoc).toHaveBeenCalledWith('docs/billing.md');

    fireEvent.click(screen.getByRole('button', { name: 'EU' }));
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'EU — the Zurich account' } });
    fireEvent.click(screen.getByRole('button', { name: 'Answer' }));
    await waitFor(() => expect(answerAsk).toHaveBeenCalledWith('m1', 'q1', { action: 'answered', decision: 'EU — the Zurich account' }));
    expect(await screen.findByText(/answered as Vera Viewer/)).toBeTruthy();
  });

  it('an ask settled meanwhile says so instead of thanking for an answer', async () => {
    answerAsk.mockResolvedValue({ alreadyResolved: 'the blocker was cleared', ok: true, ask: null, plan: null, node: null });
    render(<CanYouHelp mapId="m1" onOpenDoc={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /Billing export/ }));
    fireEvent.click(screen.getByRole('button', { name: 'EU' }));
    fireEvent.click(screen.getByRole('button', { name: 'Answer' }));
    expect(await screen.findByText('Already resolved: the blocker was cleared. Nothing was written.')).toBeTruthy();
    expect(screen.queryByText(/Thanks/)).toBeNull();
  });

  it('shows the "who knows" hint on an ask open to anyone', async () => {
    render(<CanYouHelp mapId="m1" onOpenDoc={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /CDN/ }));
    expect(screen.getByText('Who knows: who set up the CDN')).toBeTruthy();
  });

  it('nothing routed: renders nothing', async () => {
    fetchAsksForMe.mockResolvedValue({ items: [] });
    const { container } = render(<CanYouHelp mapId="m1" onOpenDoc={() => {}} />);
    await waitFor(() => expect(fetchAsksForMe).toHaveBeenCalled());
    expect(container.textContent).toBe('');
  });
});
