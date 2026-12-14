// @vitest-environment jsdom
/**
 * Product overview page (Products 2/7): a row per map linking to it, the
 * combined row, the answer first — and the map list puts each product above
 * its maps, linked to that page.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import type { ProductOverview, ProductOverviewMap } from '@mindblown/core';
import { ProductOverviewBody, productHeadline } from '../ProductView.js';
import { groupByProduct, productHref } from '../mapOrder.js';
import { MapList } from '../App.js';
import type { MapSummary } from '../api.js';

vi.mock('../api.js', async (orig) => ({
  ...(await orig<typeof import('../api.js')>()),
  listProducts: async () => [{ id: 'p1', name: 'Sonar', maps: [] }],
}));

afterEach(() => cleanup());

const line = (id: string, name: string, over: Partial<ProductOverviewMap>): ProductOverviewMap => ({
  id, name, archivedAt: null, computedProgress: 0, healthSignal: 'on_track', remainingEffort: 0, effortUnit: 'days',
  forecastFinish: null, forecastNote: '', openLeaves: 0, openAsks: 0, blocked: 0, ...over,
});

const overview: ProductOverview = {
  product: { id: 'p1', workspaceId: 'w', name: 'Sonar', ownerId: 'u', createdAt: '', isOwner: true },
  maps: [
    line('m-a', 'Alpha', { computedProgress: 40, remainingEffort: 4, forecastFinish: '2027-01-10', openLeaves: 2, openAsks: 2, blocked: 1, healthSignal: 'behind' }),
    line('m-b', 'Beta', { computedProgress: 75, remainingEffort: 8, effortUnit: 'hours', forecastFinish: '2027-01-24', openLeaves: 1, openAsks: 1 }),
  ],
  combined: { remainingByUnit: { days: 4, hours: 8 }, forecastFinish: '2027-01-24', unforecastMaps: 0, healthSignal: 'behind', onTrackMaps: 1, openAsks: 3, blocked: 1 },
  risks: [{ mapId: 'm-a', mapName: 'Alpha', nodeId: 'n1', text: 'Late leaf', healthSignal: 'behind', percentComplete: 50, dueDate: '2026-12-01' }],
  riskCount: 1,
  today: '2026-12-14',
};

describe('product overview page', () => {
  it('answers first, then a row per map linking to it, then the combined row and the risks', () => {
    expect(productHeadline(overview)).toBe('Done by 2027-01-24 · 41 days left · 1 of 2 maps on track');
    render(<ProductOverviewBody overview={overview} />);
    const rows = screen.getAllByTestId('product-map-row');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText('Alpha').getAttribute('href')).toBe('/?map=m-a');
    expect(rows[1].textContent).toContain('8 hours');
    const combined = screen.getByTestId('product-combined-row');
    expect(combined.textContent).toContain('4 days + 8 hours');
    expect(combined.textContent).toContain('2027-01-24');
    expect(screen.getByTestId('product-risks').textContent).toContain('Late leaf');
  });
});

describe('map list: products above their maps', () => {
  it('groups maps under their product, products by name, loose maps last', () => {
    const maps = [
      { name: 'Zeta', productId: null },
      { name: 'Beta', productId: 'p2' },
      { name: 'Alpha', productId: 'p1' },
      { name: 'Gamma', productId: 'p2' },
    ];
    const groups = groupByProduct(maps, { p1: 'Zebra', p2: 'Apple' });
    expect(groups.map((g) => [g.product?.name ?? null, g.maps.map((m) => m.name)])).toEqual([
      ['Apple', ['Beta', 'Gamma']],
      ['Zebra', ['Alpha']],
      [null, ['Zeta']],
    ]);
  });

  it('renders the product as a link to its overview page', async () => {
    const maps = [
      { id: 'm1', name: 'Alpha', productId: 'p1', computedProgress: 10, healthSignal: 'on_track', archivedAt: null },
      { id: 'm2', name: 'Loose', productId: null, computedProgress: 10, healthSignal: 'on_track', archivedAt: null },
    ] as unknown as MapSummary[];
    const noop = () => {};
    render(<MapList maps={maps} loading={false} error={null} onSelect={noop} onCreate={noop} onRetry={noop} onSettings={noop} onHelp={noop} />);
    const link = await screen.findByText('Sonar ›');
    expect(link.getAttribute('href')).toBe(productHref('p1'));
    expect(productHref('p1')).toBe('/?product=p1');
  });
});
