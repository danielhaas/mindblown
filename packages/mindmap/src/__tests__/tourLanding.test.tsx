// @vitest-environment jsdom
/**
 * First landing and the tour: the welcome's "Take the tour" / "ask a
 * question", the first visit landing on the tour, the tour's last word
 * (Ask / Tell the team), Finish's "what's next", and chapter 6's open
 * work trimmed to what matters now.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { computeTree, type Node } from '@mindblown/core';

const { fetchMyMapAccess, markWelcomeSeen, getShowcase, aiConfig } = vi.hoisted(() => ({
  fetchMyMapAccess: vi.fn(),
  markWelcomeSeen: vi.fn(),
  getShowcase: vi.fn(),
  aiConfig: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  fetchMyMapAccess,
  markWelcomeSeen,
  getShowcase,
  aiConfig,
}));

import { resetAiCapabilities } from '../aiCapabilities.js';
import { InviteWelcome, landsOnTour, tourCallToAction } from '../InviteWelcome.js';
import { FROM_THE_TOUR, TourEnd } from '../ShowcaseView.js';
import { OpenByArea } from '../LiveBlocks.js';
import { liveStatus, openByArea, topOpenAreas, type LiveInput } from '../liveBlocks.js';
import { chapterReadMinutes, tourReadMinutes } from '../showcase.js';
import { TOUR_DEFAULT } from '../urlState.js';
import { useMindmapStore } from '../store.js';
import { WORKFLOW } from './needsYouFixtures.js';

afterEach(() => {
  cleanup();
  resetAiCapabilities();
});

const words = (n: number) => Array.from({ length: n }, () => 'word').join(' ');

describe('the welcome banner', () => {
  beforeEach(() => {
    fetchMyMapAccess.mockReset().mockResolvedValue({ permission: 'view', roleLabel: 'Teammate', invitedByName: 'Dan', welcome: true });
    markWelcomeSeen.mockReset().mockResolvedValue(undefined);
    getShowcase.mockReset();
    aiConfig.mockReset().mockResolvedValue({ capabilities: { chat: true } });
    useMindmapStore.setState({
      currentMapId: 'map-1',
      user: { id: 'u-anna', name: 'Anna', email: 'anna@example.com' } as never,
      mapAccess: null,
      wikiTour: null,
    });
  });

  it('offers the tour, its length from the words, and a question', async () => {
    getShowcase.mockResolvedValue({
      showcase: { status: 'published' },
      chapters: [
        { position: 1, status: 'published', body: words(1000), example: null },
        { position: 2, status: 'published', body: words(1000), example: null },
        { position: 3, status: 'draft', body: words(4000), example: null },
      ],
    });
    render(
      <>
        <input aria-label="Your question" data-mb-ask-input="" />
        <InviteWelcome />
      </>,
    );
    const cta = await screen.findByRole('button', { name: 'New here? Take the 10-minute tour' });
    fireEvent.click(cta);
    expect(useMindmapStore.getState().wikiTour).toBe(TOUR_DEFAULT);
    fireEvent.click(screen.getByRole('button', { name: 'or ask a question' }));
    expect(document.activeElement).toBe(screen.getByLabelText('Your question'));
  });

  it('no published tour: no tour link, the question stays', async () => {
    getShowcase.mockResolvedValue({ showcase: { status: 'draft' }, chapters: [] });
    render(<InviteWelcome />);
    expect(await screen.findByRole('button', { name: 'Ask a question' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /tour/ })).toBeNull();
  });

  it('the tour link reads its length', () => {
    expect(tourCallToAction(10)).toBe('New here? Take the 10-minute tour');
    expect(tourCallToAction(0)).toBe('New here? Take the 1-minute tour');
  });
});

describe('landsOnTour — the first visit opens the tour, not the README', () => {
  it('only for a first visit to a map with a published tour, without a link to a page', () => {
    expect(landsOnTour({ welcome: true, published: true, deepLinked: false })).toBe(true);
    expect(landsOnTour({ welcome: false, published: true, deepLinked: false })).toBe(false);
    expect(landsOnTour({ welcome: true, published: false, deepLinked: false })).toBe(false);
    expect(landsOnTour({ welcome: true, published: true, deepLinked: true })).toBe(false);
  });
});

describe('TourEnd — Ask or Tell the team', () => {
  beforeEach(() => {
    useMindmapStore.setState({ currentMap: null });
  });

  it('Ask focuses the private Ask box; Tell the team opens Suggest an idea with "From the tour: "', () => {
    render(
      <>
        <input aria-label="Your question" data-mb-ask-input="" />
        <TourEnd mapId="map-1" askOn />
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    expect(document.activeElement).toBe(screen.getByLabelText('Your question'));
    expect(screen.getByText(/Ask is private, only you see it/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Tell the team' }));
    const dialog = screen.getByRole('dialog', { name: 'Suggest an idea' });
    expect((within(dialog).getByRole('textbox') as HTMLTextAreaElement).value).toBe(FROM_THE_TOUR);
    expect(FROM_THE_TOUR).toBe('From the tour: ');
  });

  it('after Finish: what is next, and the way back to the wiki home', () => {
    const onSeeOpen = vi.fn();
    const onHome = vi.fn();
    render(<TourEnd mapId="map-1" askOn finished onSeeOpen={onSeeOpen} onHome={onHome} />);
    expect(screen.getByText('Done ✓')).toBeTruthy();
    expect(screen.getByText("Next, try Ask, see what's open, or suggest something.")).toBeTruthy();
    expect(screen.queryByText("Anything unclear? Anything you'd do differently?")).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: "See what's open" }));
    expect(onSeeOpen).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Back to the wiki home' }));
    expect(onHome).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Suggest something' }));
    expect(screen.getByRole('dialog', { name: 'Suggest an idea' })).toBeTruthy();
  });

  it('after Finish without the AI: no Ask', () => {
    render(<TourEnd mapId="map-1" askOn={false} finished />);
    expect(screen.getByText("Next, try see what's open, or suggest something.")).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Ask' })).toBeNull();
  });
});

describe('chapter reading time', () => {
  it('comes from the words, not the stored minutes', () => {
    expect(chapterReadMinutes({ body: words(720), example: null })).toBe(4);
    expect(chapterReadMinutes({ body: words(300), example: words(100) })).toBe(2);
    expect(chapterReadMinutes({ body: '', example: null })).toBe(1);
    expect(tourReadMinutes([{ body: words(400), example: null }, { body: words(10), example: null }])).toBe(3);
  });
});

// ── Chapter 6: open work, the top areas by priority ────────────────

const NOW = new Date('2026-12-02T12:00:00Z');

function node(id: string, parentId: string | null, extra: Partial<Node> = {}): Node {
  return {
    id,
    mapId: 'm1',
    parentId,
    childrenIds: [],
    text: id,
    status: 'todo',
    tags: [],
    externalLinks: [],
    priority: null,
    priorityRank: null,
    effortEstimate: null,
    percentComplete: null,
    dependencies: [],
    versionId: null,
    claimedBySession: null,
    claimedAt: null,
    completedAt: null,
    createdAt: '2026-10-01T00:00:00Z',
    ...extra,
  } as unknown as Node;
}

/** Eight product areas (one open leaf each), Proposals with 22 open, the inbox, a branch titled "(parked)". */
function bigMap(): LiveInput {
  const areas = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
  const prio: Record<string, Node['priority']> = { G: 'P0', C: 'P1', H: 'P1' };
  const nodes: Node[] = [];
  const top = [...areas, 'proposals', 'inbox', 'rename', 'done-area'];
  nodes.push(node('root', null, { childrenIds: top }));
  for (const a of areas) {
    nodes.push(node(a, 'root', { text: `Area ${a}`, priority: prio[a] ?? null, childrenIds: [`${a}1`] }));
    nodes.push(node(`${a}1`, a));
  }
  const props = Array.from({ length: 22 }, (_, i) => `p${i}`);
  nodes.push(node('proposals', 'root', { text: 'Proposals', tags: ['proposal'], priority: 'P0', childrenIds: props }));
  for (const p of props) nodes.push(node(p, 'proposals', { tags: ['proposal'] }));
  nodes.push(node('inbox', 'root', { text: 'GitHub Inbox', childrenIds: ['i1'] }));
  nodes.push(node('i1', 'inbox'));
  nodes.push(node('rename', 'root', { text: 'Rename the product (parked)', childrenIds: ['r1'] }));
  nodes.push(node('r1', 'rename'));
  nodes.push(node('done-area', 'root', { text: 'Finished area', childrenIds: ['d1'] }));
  nodes.push(node('d1', 'done-area', { status: 'done', percentComplete: 100 }));
  return {
    nodes: Object.fromEntries(nodes.map((n) => [n.id, n])),
    computed: computeTree(nodes, 0.2, NOW),
    rootNodeId: 'root',
    inboxNodeId: 'inbox',
    statusWorkflow: WORKFLOW,
    versions: [],
    journal: null,
    now: NOW,
  };
}

describe('chapter 6 — open work trimmed to what matters now', () => {
  it('top 5 product areas with open work, by priority then map order; housekeeping left out', () => {
    expect(topOpenAreas(openByArea(bigMap())).map((a) => a.text)).toEqual(['Area G', 'Area C', 'Area H', 'Area A', 'Area B']);
  });

  it('a branch titled "(parked)" counts as parked: in the strip, not in the open-work list', () => {
    const input = bigMap();
    expect(openByArea(input).some((a) => a.text.includes('(parked)'))).toBe(false);
    expect(liveStatus(input).parked).toBe(1);
  });

  it('shows the top 5, and "See all" lists every area', () => {
    render(<OpenByArea input={bigMap()} />);
    const box = screen.getByRole('region', { name: 'Open work: the top areas by priority' });
    expect(within(box).getAllByRole('row')).toHaveLength(5);
    expect(within(box).queryByText('Proposals')).toBeNull();
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'See all 11 areas' }));
    });
    const all = screen.getByRole('region', { name: 'Open work by area' });
    expect(within(all).getAllByRole('row')).toHaveLength(11);
    expect(within(all).getByText('Proposals')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show the top areas only' }));
    expect(screen.getAllByRole('row')).toHaveLength(5);
  });
});
