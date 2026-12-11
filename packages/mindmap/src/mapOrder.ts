import type { MapSummary } from './api.js';

/** The map overview's order: by name, case- and number-aware ("Map 2" before "Map 10"). */
export function byMapName(a: Pick<MapSummary, 'name'>, b: Pick<MapSummary, 'name'>): number {
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
}
