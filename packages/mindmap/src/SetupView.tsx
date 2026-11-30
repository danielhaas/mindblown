/**
 * The setup catalogue on screen (core setupCatalogue.ts):
 *
 *   - the Setup tab of a map (map admins): "Setup for <map>", the map's
 *     capabilities from GET /api/maps/:id/setup;
 *   - "Your setup" at the top of the workspace Settings: the person's own,
 *     from GET /api/me/setup.
 *
 * One row per capability — a check or an empty circle, label, why, detail
 * and an Open link into the Settings panel (`?settings=<anchor>`). Off
 * entries first; on ones below, quieter. Both lists refetch after any save
 * (API_WRITE_EVENT) and the map's after a `map:updated` broadcast.
 */
import { useCallback, useEffect, useState } from 'react';
import type { SettingsAnchor, SetupEntry } from '@mindblown/core';
import { API_WRITE_EVENT, getMapSetup, getMySetup } from './api.js';
import { settingsHref } from './settingsLink.js';
import { useMindmapStore } from './store.js';

/** Same rule as the server's getPermission: the creator is admin without a row. */
export function useIsMapAdmin(): boolean {
  const map = useMindmapStore((s) => s.currentMap);
  const user = useMindmapStore((s) => s.user);
  const members = useMindmapStore((s) => s.members);
  const membersMapId = useMindmapStore((s) => s.membersMapId);
  const loadMembers = useMindmapStore((s) => s.loadMembers);
  const mapId = map?.id;
  useEffect(() => {
    if (mapId && membersMapId !== mapId) void loadMembers();
  }, [mapId, membersMapId, loadMembers]);
  return (
    !!map &&
    ((user !== null && map.createdBy === user.id) ||
      (membersMapId === map.id && members.some((m) => m.userId === user?.id && m.permission === 'admin')))
  );
}

/** Off first, on below; the catalogue's own order within each. */
export function orderEntries<E extends { on: boolean }>(entries: E[]): E[] {
  return [...entries.filter((e) => !e.on), ...entries.filter((e) => e.on)];
}

const REFETCH_DEBOUNCE_MS = 400;

/** Load once, again when `key` changes, and (debounced) after every save. */
function useSetupEntries<E>(load: (() => Promise<{ entries: E[] }>) | null, key: unknown) {
  const [entries, setEntries] = useState<E[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let t: number | undefined;
    const onWrite = () => {
      window.clearTimeout(t);
      t = window.setTimeout(() => setTick((n) => n + 1), REFETCH_DEBOUNCE_MS);
    };
    window.addEventListener(API_WRITE_EVENT, onWrite);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener(API_WRITE_EVENT, onWrite);
    };
  }, []);
  useEffect(() => {
    if (!load) return;
    let live = true;
    load()
      .then((v) => {
        if (!live) return;
        setEntries(v.entries);
        setError(null);
      })
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : 'unavailable'));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick, !!load]);
  return { entries, error };
}

export function SetupEntryList({
  entries,
  mapId,
  onOpen,
}: {
  entries: SetupEntry[];
  /** The map the Open links open Settings on; null = workspace Settings. */
  mapId: string | null;
  onOpen: (anchor: SettingsAnchor) => void;
}) {
  return (
    <ul data-testid="setup-entries" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
      {orderEntries(entries).map((e) => (
        <li
          key={e.id}
          data-testid={`setup-entry-${e.id}`}
          data-on={e.on ? 'true' : 'false'}
          style={{
            display: 'flex',
            gap: 10,
            alignItems: 'flex-start',
            padding: '8px 0',
            borderBottom: '1px solid #f1f5f9',
            opacity: e.on ? 0.65 : 1,
          }}
        >
          <span
            aria-label={e.on ? 'on' : 'off'}
            style={{ width: 16, flexShrink: 0, fontSize: 13, color: e.on ? '#16a34a' : '#94a3b8', lineHeight: '18px' }}
          >
            {e.on ? '✓' : '○'}
          </span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: e.on ? 500 : 600, color: '#1e293b' }}>{e.label}</div>
            <div style={{ fontSize: 12, color: '#64748b' }}>{e.why}</div>
            <div style={{ fontSize: 12, color: e.on ? '#64748b' : '#b45309' }}>{e.detail}</div>
          </div>
          {e.settingsAnchor && (
            <a
              href={settingsHref(e.settingsAnchor, mapId)}
              data-testid={`setup-open-${e.id}`}
              onClick={(ev) => {
                // A plain click stays in the app; modified clicks open a tab.
                if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button !== 0) return;
                ev.preventDefault();
                onOpen(e.settingsAnchor!);
              }}
              style={{ fontSize: 12, color: '#3b82f6', whiteSpace: 'nowrap', textDecoration: 'none', lineHeight: '18px' }}
            >
              Open
            </a>
          )}
        </li>
      ))}
    </ul>
  );
}

/** The Setup tab: the open map's capabilities (map admins). */
export function SetupView({ onOpenSettings }: { onOpenSettings: (anchor: SettingsAnchor) => void }) {
  const map = useMindmapStore((s) => s.currentMap);
  const isAdmin = useIsMapAdmin();
  const mapId = map?.id ?? null;
  const load = useCallback(() => getMapSetup(mapId!), [mapId]);
  // `map` changes on every map:updated broadcast — a setting saved by anyone.
  const { entries, error } = useSetupEntries(mapId && isAdmin ? load : null, map);
  if (!map) return null;
  const off = entries?.filter((e) => !e.on).length ?? 0;
  return (
    <div data-testid="setup-view" style={{ height: '100%', overflow: 'auto', background: '#f8fafc' }}>
      <div style={{ maxWidth: 720, margin: '0 auto', padding: '24px 24px 48px' }}>
        <h2 style={{ fontSize: 18, fontWeight: 600, color: '#1e293b', margin: '0 0 4px' }}>Setup for {map.name}</h2>
        <p style={{ fontSize: 12, color: '#64748b', margin: '0 0 16px' }}>
          {!isAdmin
            ? "Only the map's admins can see its setup."
            : entries === null
              ? error ?? 'Loading…'
              : off === 0
                ? 'Everything is on.'
                : `${off} of ${entries.length} not on yet.`}
        </p>
        {isAdmin && entries && (
          <div style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 8, padding: '4px 16px' }}>
            <SetupEntryList entries={entries} mapId={map.id} onOpen={onOpenSettings} />
          </div>
        )}
      </div>
    </div>
  );
}

/** "Your setup" at the top of the workspace Settings. */
export function YourSetup({ onOpen }: { onOpen: (anchor: SettingsAnchor) => void }) {
  const { entries, error } = useSetupEntries(getMySetup, 'me');
  if (!entries && !error) return null;
  return (
    <div data-testid="your-setup" style={{ marginBottom: 24 }}>
      <div style={{ fontSize: 14, fontWeight: 600, color: '#1e293b', marginBottom: 4 }}>Your setup</div>
      {entries ? (
        <SetupEntryList entries={entries} mapId={null} onOpen={onOpen} />
      ) : (
        <div style={{ fontSize: 12, color: '#94a3b8' }}>{error}</div>
      )}
    </div>
  );
}
