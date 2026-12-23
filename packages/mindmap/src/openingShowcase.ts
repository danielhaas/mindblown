import * as api from './api.js';

type Read = ReturnType<typeof api.getShowcase>;
let open: { mapId: string; read: Read } | null = null;

/** Reads the map's showcase for the wiki on screen, which calls `forgetShowcase` when it goes. */
export function readShowcase(mapId: string): Read {
  open = { mapId, read: api.getShowcase(mapId) };
  return open.read;
}

export function forgetShowcase(): void {
  open = null;
}

/** For the welcome line above the wiki: what the wiki below it read, not a second read. */
export function openingShowcase(mapId: string): Read {
  return open?.mapId === mapId ? open.read : api.getShowcase(mapId);
}
