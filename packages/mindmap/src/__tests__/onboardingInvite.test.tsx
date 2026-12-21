// @vitest-environment jsdom
/**
 * Onboarding 1/6: the view a map opens on per access level, the one-line
 * welcome for an invited person (shown once, dismissible), and the
 * tour's last word with its Ask button.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const { fetchMyMapAccess, markWelcomeSeen } = vi.hoisted(() => ({
  fetchMyMapAccess: vi.fn(),
  markWelcomeSeen: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  fetchMyMapAccess,
  markWelcomeSeen,
}));

import { landingView } from '../urlState.js';
import { InviteWelcome, welcomeLine } from '../InviteWelcome.js';
import { TourEnd } from '../ShowcaseView.js';
import { useMindmapStore } from '../store.js';

afterEach(cleanup);

describe('landingView — the default view per access level', () => {
  it('view-only access opens on the Wiki', () => {
    expect(landingView(null, 'view')).toBe('wiki');
    expect(landingView(null, 'view', 'pm')).toBe('wiki');
  });

  it('edit and admin keep today\'s default (the role\'s first view)', () => {
    expect(landingView(null, 'edit')).toBe('mindmap');
    expect(landingView(null, 'admin')).toBe('mindmap');
    expect(landingView(null, 'edit', 'pm')).toBe(landingView(null, null, 'pm'));
  });

  it('unknown access (the fetch failed) keeps today\'s default', () => {
    expect(landingView(null, null)).toBe('mindmap');
  });

  it('an idea-giver opens on My page, whatever their access (My page 1/7)', () => {
    expect(landingView(null, 'view', 'all', true)).toBe('me');
    expect(landingView(null, 'admin', 'pm', true)).toBe('me');
    expect(landingView('kanban', 'edit', 'all', true)).toBe('kanban');
  });

  it('a view the URL names always wins', () => {
    expect(landingView('mindmap', 'view')).toBe('mindmap');
    expect(landingView('kanban', 'edit')).toBe('kanban');
  });
});

describe('welcomeLine', () => {
  it('names the person, who invited them, and as what', () => {
    expect(welcomeLine('Anna', 'Dan', 'Contributor')).toBe('Welcome, Anna, Dan invited you as Contributor');
  });
  it('drops the role when none was named', () => {
    expect(welcomeLine('Anna', 'Dan', null)).toBe('Welcome, Anna, Dan invited you');
  });
});

describe('InviteWelcome', () => {
  beforeEach(() => {
    fetchMyMapAccess.mockReset();
    markWelcomeSeen.mockReset().mockResolvedValue(undefined);
    useMindmapStore.setState({
      currentMapId: 'map-1',
      user: { id: 'u-anna', name: 'Anna', email: 'anna@example.com' } as never,
      mapAccess: null,
    });
  });

  it('shows once for an invited person — seen as soon as it shows, so day 2 has no "invited you" — and × hides it', async () => {
    fetchMyMapAccess.mockResolvedValue({ permission: 'view', roleLabel: 'Contributor', invitedByName: 'Dan', welcome: true });
    render(<InviteWelcome />);
    expect(await screen.findByText('Welcome, Anna, Dan invited you as Contributor')).toBeTruthy();
    expect(fetchMyMapAccess).toHaveBeenCalledWith('map-1');
    // Recorded on show, not only on dismiss: the next visit's access says welcome: false.
    await waitFor(() => expect(markWelcomeSeen).toHaveBeenCalledWith('map-1'));
    expect(markWelcomeSeen).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss the welcome' }));
    });
    expect(screen.queryByText(/invited you/)).toBeNull();
    expect(markWelcomeSeen).toHaveBeenCalledTimes(1);
  });

  it('stays hidden once seen', async () => {
    fetchMyMapAccess.mockResolvedValue({ permission: 'edit', roleLabel: 'Reviewer', invitedByName: 'Dan', welcome: false });
    render(<InviteWelcome />);
    await act(async () => {});
    expect(fetchMyMapAccess).toHaveBeenCalled();
    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('TourEnd — the last chapter\'s question', () => {
  it('asks, and Ask focuses the Ask box', () => {
    render(
      <>
        <input aria-label="Your question" data-mb-ask-input="" />
        <TourEnd mapId="map-1" askOn />
      </>,
    );
    expect(screen.getByText("Anything unclear? Anything you'd do differently?")).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    expect(document.activeElement).toBe(screen.getByLabelText('Your question'));
  });

  it('without the map\'s AI there is no Ask box, so no Ask button', () => {
    render(<TourEnd mapId="map-1" askOn={false} />);
    expect(screen.getByText("Anything unclear? Anything you'd do differently?")).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Ask' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Tell the team' })).toBeTruthy();
  });
});
