/**
 * The Wiki's first page loads first. While the wiki of a map opens, the
 * calls that page does not need (header badges, decisions, proposals, the
 * map itself: `laterGet` in api.ts) wait, so that they don't slow down the
 * page list and the open page. They start once the page shows, when it
 * can't be shown, when the reader goes somewhere else, or after
 * WIKI_WAIT_MS, whichever comes first.
 */
import { parseUrlState } from './urlState.js';

/** The longest a call waits for the page. */
export const WIKI_WAIT_MS = 3000;

let opening: { mapId: string; shown: Promise<void>; end: () => void } | null = null;

/** The wiki of this map is about to load. Not for a tour or the product wiki: those need the map at once. */
export function wikiOpens(mapId: string, tour: string | null): void {
  if (opening?.mapId === mapId) return;
  wikiShown();
  if (tour !== null || new URLSearchParams(window.location.search).has('product')) return;
  let resolve!: () => void;
  const shown = new Promise<void>((r) => (resolve = r));
  const timer = setTimeout(wikiShown, WIKI_WAIT_MS);
  opening = {
    mapId,
    shown,
    end: () => {
      clearTimeout(timer);
      resolve();
    },
  };
}

/** The same, when the address names a map's wiki. */
export function wikiOpensFromUrl(): void {
  const { map, view, tour } = parseUrlState(window.location.search);
  if (map && view === 'wiki') wikiOpens(map, tour);
}

/** The page shows, or nobody waits for it any more: the waiting calls start. */
export function wikiShown(): void {
  const done = opening;
  opening = null;
  done?.end();
}

/** Resolves when the waiting calls may start; null = nothing is opening. */
export function wikiOpening(): Promise<void> | null {
  return opening?.shown ?? null;
}

/** The map whose wiki is opening. */
export function wikiOpeningMap(): string | null {
  return opening?.mapId ?? null;
}
