/** What gives way in the map header, and in which order (the browser side: e2e/map-header.e2e.ts). */
import { describe, expect, it } from 'vitest';
import { fitActions, fitTabs } from '../headerFit.js';

describe('fitTabs', () => {
  const ids = ['map', 'board', 'files', 'wiki', 'list'];
  const widths = { map: 49, board: 49, files: 49, wiki: 49, list: 49 };
  const fit = (room: number, over: Partial<Parameters<typeof fitTabs>[0]> = {}) => fitTabs({ ids, widths, room, moreWidth: 40, alwaysMore: false, pinned: ['wiki'], ...over });

  it('all of them when they fit exactly', () => expect(fit(250)).toEqual(ids));
  it('one pixel less: the last ones go, "More" takes its room', () => expect(fit(249)).toEqual(['map', 'board', 'files', 'wiki']));
  it('pinned tabs stay, in their place, before any other', () => {
    expect(fit(140, { pinned: ['wiki', 'list'] })).toEqual(['wiki', 'list']);
    expect(fit(190, { pinned: ['wiki', 'list'] })).toEqual(['map', 'wiki', 'list']);
    expect(fit(0)).toEqual(['wiki']);
  });
  it('a "More" that is there anyway counts from the start', () => expect(fit(250, { alwaysMore: true })).toEqual(['map', 'board', 'files', 'wiki']));
});

describe('fitActions', () => {
  const actions = [
    { key: 'ticket', width: 100, fold: 3, late: true },
    { key: 'health', width: 100, fold: 1 },
    { key: 'filters', width: 60, fold: 2 },
    { key: 'lint', width: 50, fold: 0 },
    { key: 'user', width: 100, fold: null },
  ];
  const fit = (room: number) => fitActions({ actions, room, tabs: { natural: 500, min: 200 }, menuWidth: 40 });

  it('nothing goes when all fits', () => expect(fit(910)).toEqual([]));
  it('the least used goes first', () => expect(fit(900)).toEqual(['lint']));
  it('a smaller one comes back when the last one out left room for it', () => expect(fit(850)).toEqual(['health']));
  it('all the early ones go before a tab does; the late ones not yet', () => {
    expect(fit(740)).toEqual(['health', 'filters', 'lint']);
    expect(fit(440)).toEqual(['health', 'filters', 'lint']);
  });
  it('the late ones go when the tabs are at their minimum; the account menu never', () => {
    expect(fit(439)).toEqual(['ticket', 'health', 'filters', 'lint']);
    expect(fit(0)).toEqual(['ticket', 'health', 'filters', 'lint']);
  });
});
