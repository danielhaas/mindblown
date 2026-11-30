/**
 * `?settings=<anchor>` deep links into Settings (core SETTINGS_ANCHORS, the
 * setup catalogue's `settingsAnchor`). A map anchor opens Settings for the
 * map in `?map=`; a person anchor opens the workspace Settings. Either way
 * the panel is scrolled to and highlighted for a moment. `?settings=account`
 * (the daily mail's footer, #597) opens the workspace Settings unscrolled.
 */
import { useCallback, useEffect, useState } from 'react';
import { SETTINGS_ANCHORS, isSettingsAnchor, settingsHref as coreSettingsHref } from '@mindblown/core';
import type { SettingsAnchor } from '@mindblown/core';

export interface SettingsLink {
  /** The panel to scroll to; null = just open Settings. */
  anchor: SettingsAnchor | null;
  /** The map in `?map=` — the map whose Settings a map panel opens on; null = none named. */
  mapId: string | null;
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
  return { anchor: value === 'account' ? null : value, mapId: url.searchParams.get('map'), strip: url.pathname + url.search + url.hash };
}

/** Does this anchor live in the workspace Settings (not a map's)? */
export function isPersonAnchor(anchor: SettingsAnchor | null): boolean {
  return anchor !== null && SETTINGS_ANCHORS[anchor] === 'person';
}

/** How long a deep-linked panel stays highlighted. */
export const SETTINGS_HIGHLIGHT_MS = 2000;

/** After the first scroll, panels above that load and push the target down re-scroll to it this long. */
export const SETTINGS_SETTLE_MS = 1500;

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
  return coreSettingsHref(anchor, mapId);
}

export interface SettingsDeepLink {
  open: boolean;
  anchor: SettingsAnchor | null;
  /** The map these Settings are for: the link's own (`?map=`), else the open one; null = the workspace's. */
  mapIdFor: (currentMapId: string | null) => string | null;
  /** Open at a panel (the Setup tab's Open links). */
  openAt: (anchor: SettingsAnchor) => void;
  /** Open plainly (the toolbar / menu). */
  openPlain: () => void;
  close: () => void;
}

/**
 * Settings opened from a link, an event or a click (App.tsx). A
 * `?map=<id>&settings=<anchor>` link opens that map's Settings — not
 * whichever map happens to be open while `?map=` is still loading; the
 * Settings wait for it (WorkspaceSettings). A suggestion's Set it up (#723)
 * opens Settings at its panel the same way.
 */
export function useSettingsDeepLink(): SettingsDeepLink {
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<SettingsAnchor | null>(null);
  const [linkMapId, setLinkMapId] = useState<string | null>(null);

  // ?settings=account (the daily mail's footer, #597) opens the workspace settings;
  // ?settings=<anchor> (the setup catalogue) opens them scrolled to that panel —
  // a map's panel in the map's Settings, a personal one in the workspace's.
  useEffect(() => {
    const link = readSettingsLink(window.location.href);
    if (!link) return;
    window.history.replaceState({}, '', link.strip);
    setAnchor(link.anchor);
    setLinkMapId(link.anchor && !isPersonAnchor(link.anchor) ? link.mapId : null);
    setOpen(true);
  }, []);

  const openAt = useCallback((a: SettingsAnchor) => {
    setAnchor(a);
    setLinkMapId(null);
    setOpen(true);
  }, []);

  useEffect(() => {
    const onEvent = (e: Event) => openAt((e as CustomEvent<SettingsAnchor>).detail);
    window.addEventListener(OPEN_SETTINGS_EVENT, onEvent);
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, onEvent);
  }, [openAt]);

  const openPlain = useCallback(() => {
    setAnchor(null);
    setLinkMapId(null);
    setOpen(true);
  }, []);
  const close = useCallback(() => {
    setOpen(false);
    setAnchor(null);
    setLinkMapId(null);
  }, []);
  const mapIdFor = useCallback(
    (currentMapId: string | null) => (isPersonAnchor(anchor) ? null : linkMapId ?? currentMapId),
    [anchor, linkMapId],
  );
  return { open, anchor, mapIdFor, openAt, openPlain, close };
}
