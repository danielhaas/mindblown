/**
 * `?settings=<anchor>` deep links into Settings (core SETTINGS_ANCHORS, the
 * setup catalogue's `settingsAnchor`). A map anchor opens Settings for the
 * map in `?map=`; a person anchor opens the workspace Settings. Either way
 * the panel is scrolled to and highlighted for a moment. `?settings=account`
 * (the daily mail's footer, #597) opens the workspace Settings unscrolled.
 */
import { SETTINGS_ANCHORS, isSettingsAnchor } from '@mindblown/core';
import type { SettingsAnchor } from '@mindblown/core';

export interface SettingsLink {
  /** The panel to scroll to; null = just open Settings. */
  anchor: SettingsAnchor | null;
}

/**
 * The Settings link in this URL, or null when there is none (or an unknown
 * anchor). `strip` = the URL to replace it with, the param removed.
 */
export function readSettingsLink(href: string): (SettingsLink & { strip: string }) | null {
  const url = new URL(href);
  const value = url.searchParams.get('settings');
  if (value === null) return null;
  if (value !== 'account' && !isSettingsAnchor(value)) return null;
  url.searchParams.delete('settings');
  return { anchor: value === 'account' ? null : value, strip: url.pathname + url.search + url.hash };
}

/** Does this anchor live in the workspace Settings (not a map's)? */
export function isPersonAnchor(anchor: SettingsAnchor | null): boolean {
  return anchor !== null && SETTINGS_ANCHORS[anchor] === 'person';
}

/** How long a deep-linked panel stays highlighted. */
export const SETTINGS_HIGHLIGHT_MS = 2000;

/** A window event that opens Settings at a panel without a reload (a setup suggestion's Set it up, #723). */
export const OPEN_SETTINGS_EVENT = 'mindblown:open-settings';

export function openSettings(anchor: SettingsAnchor): void {
  window.dispatchEvent(new CustomEvent<SettingsAnchor>(OPEN_SETTINGS_EVENT, { detail: anchor }));
}

/**
 * The deep link for a panel: `?map=<id>&settings=<anchor>` for a map's
 * panel (Settings opened on that map), `?settings=<anchor>` for a person's.
 */
export function settingsHref(anchor: SettingsAnchor, mapId: string | null): string {
  const params = new URLSearchParams();
  if (mapId && !isPersonAnchor(anchor)) params.set('map', mapId);
  params.set('settings', anchor);
  return `/?${params.toString()}`;
}
