import { describe, expect, it } from 'vitest';
import { byMapName, mapListRows } from '../mapOrder.js';

describe('mapListRows', () => {
  const headings = (rows: ReturnType<typeof mapListRows>) => rows.map((r) => [r.map.name, r.header?.name ?? null]);

  it('puts an "Other maps" heading above the maps in no product, so they do not read as the product above', () => {
    const maps = [
      { name: 'MindBlown', productId: null },
      { name: 'Placet', productId: 'p1' },
      { name: 'Avatar', productId: null },
      { name: 'Sonarpipe', productId: 'p1' },
    ];
    expect(headings(mapListRows(maps, { p1: 'Sonarpipe' }))).toEqual([
      ['Placet', 'Sonarpipe'],
      ['Sonarpipe', null],
      ['Avatar', 'Other maps'],
      ['MindBlown', null],
    ]);
    expect(mapListRows(maps, { p1: 'Sonarpipe' }).find((r) => r.header?.name === 'Other maps')?.header?.id).toBeNull();
  });

  it('shows no headings at all while no map is in a product', () => {
    const maps = [{ name: 'B', productId: null }, { name: 'A', productId: null }];
    expect(headings(mapListRows(maps, {}))).toEqual([['A', null], ['B', null]]);
  });
});

describe('byMapName', () => {
  it('sorts by name, ignoring case, numbers in number order', () => {
    const names = ['sonarpipe', 'Map 10', 'Alpha', 'Map 2', 'beta'].map((name) => ({ name }));
    expect(names.sort(byMapName).map((m) => m.name)).toEqual(['Alpha', 'beta', 'Map 2', 'Map 10', 'sonarpipe']);
  });
});
