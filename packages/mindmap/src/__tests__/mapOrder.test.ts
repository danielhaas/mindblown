import { describe, expect, it } from 'vitest';
import { byMapName } from '../mapOrder.js';

describe('byMapName', () => {
  it('sorts by name, ignoring case, numbers in number order', () => {
    const names = ['sonarpipe', 'Map 10', 'Alpha', 'Map 2', 'beta'].map((name) => ({ name }));
    expect(names.sort(byMapName).map((m) => m.name)).toEqual(['Alpha', 'beta', 'Map 2', 'Map 10', 'sonarpipe']);
  });
});
