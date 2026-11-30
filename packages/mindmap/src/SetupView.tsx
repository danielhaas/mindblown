/**
 * The setup catalogue on screen (core setupCatalogue.ts):
 *
 *   - the Setup tab of a map (map admins): "Setup for <map>", the map's
 *     capabilities from GET /api/maps/:id/setup;
 *   - "Your setup" at the top of the workspace Settings: the person's own,
 *     from GET /api/me/setup.
 *
 * One row per capability — a check, an empty circle or a dash (not
 * available yet, greyed, with the reason), label, why, detail, how and an
 * Open link into the Settings panel (the entry's `href`, map-qualified).
 * Off entries first, then the unavailable ones; on ones below, quieter. Both lists refetch after any save
 * (API_WRITE_EVENT) and the map's after a `map:updated` broadcast.
 */
import { useCallback, useEffect, useState } from 'react';
import type { SettingsAnchor, SetupEntry } from '@mindblown/core';
import { API_WRITE_EVENT, getMapSetup, getMySetup } from './api.js';
import { useMindmapStore } from './store.js';

export type MapAdminStatus = 'admin' | 'not-admin' | 'loading' | 'error';

/**
 * Is the signed-in person an admin of the open map? Same rule as the
 * server's getPermission: the creator is admin without a row; anyone else
 * is known only once the members are loaded — until then `loading`, and
 * `error` (with `retry`) when that load failed.
 */
export function useMapAdminStatus(): { status: MapAdminStatus; error: string | null; retry: () => void } {
  const map = useMindmapStore((s) => s.currentMap);
  const user = useMindmapStore((s) => s.user);
  const members = useMindmapStore((s) => s.members);
  const membersMapId = useMindmapStore((s) => s.membersMapId);
  const membersError = useMindmapStore((s) => s.membersError);
  const loadMembers = useMindmapStore((s) => s.loadMembers);
  const mapId = map?.id;
  useEffect(() => {
    if (mapId && membersMapId !== mapId) void loadMembers();
  }, [mapId, membersMapId, loadMembers]);
  const retry = useCallback(() => void loadMembers(), [loadMembers]);
  let status: MapAdminStatus;
  if (!map) status = 'not-admin';
  else if (user !== null && map.createdBy === user.id) status = 'admin';
  else if (membersMapId !== map.id) status = 'loading';
  else if (membersError) status = 'error';
  else status = members.some((m) => m.userId === user?.id && m.permission === 'admin') ? 'admin' : 'not-admin';
  return { status, error: status === 'error' ? membersError : null, retry };
}

export function useIsMapAdmin(): boolean {
  return useMapAdminStatus().status === 'admin';
}

/** Off first, then not available yet, then on; the catalogue's own order within each. */
export function orderEntries<E extends { state: SetupEntry['state'] }>(entries: E[]): E[] {
  return [...entries.filter((e) => e.state === 'off'), ...entries.filter((e) => e.state === 'unavailable'), ...entries.filter((e) => e.state === 'on')];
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

const MARK: Record<SetupEntry['state'], { sign: string; color: string; label: string }> = {
  on: { sign: '✓', color: '#16a34a', label: 'on' },
  off: { sign: '○', color: '#94a3b8', label: 'off' },
  unavailable: { sign: '–', color: '#cbd5e1', label: 'not available' },
};

export function SetupEntryList({
  entries,
  onOpen,
}: {
  entries: SetupEntry[];
  onOpen: (anchor: SettingsAnchor) => void;
}) {
  return (
    <ul data-testid="setup-entries" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
      {orderEntries(entries).map((e) => {
        const mark = MARK[e.state];
        const off = e.state === 'off';
        return (
          <li
            key={e.id}
            data-testid={`setup-entry-${e.id}`}
            data-state={e.state}
            style={{
              display: 'flex',
              gap: 10,
              alignItems: 'flex-start',
              padding: '8px 0',
              borderBottom: '1px solid #f1f5f9',
              opacity: e.state === 'on' ? 0.65 : e.state === 'unavailable' ? 0.5 : 1,
            }}
          >
            <span aria-label={mark.label} style={{ width: 16, flexShrink: 0, fontSize: 13, color: mark.color, lineHeight: '18px' }}>
              {mark.sign}
            </span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: off ? 600 : 500, color: '#1e293b' }}>{e.label}</div>
              <div style={{ fontSize: 12, color: '#64748b' }}>{e.why}</div>
              {e.state === 'unavailable' ? (
                <div style={{ fontSize: 12, color: '#64748b' }} data-testid={`setup-unavailable-${e.id}`}>
                  Not available yet: {e.unavailableReason}
                </div>
              ) : (
                <div style={{ fontSize: 12, color: off ? '#b45309' : '#64748b' }}>{e.detail}</div>
              )}
              {off && <div style={{ fontSize: 12, color: '#475569' }}>How: {e.how}</div>}
            </div>
            {e.settingsAnchor && e.href && e.state !== 'unavailable' && (
              <a
                href={e.href}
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
        );
      })}
    </ul>
  );
}

/** The Setup tab: the open map's capabilities (map admins). */
export function SetupView({ onOpenSettings }: { onOpenSettings: (anchor: SettingsAnchor) => void }) {
  const map = useMindmapStore((s) => s.currentMap);
  if (!map) return null;
  // Keyed by the map: another map starts from nothing, never from the last one's entries or error.
  return <MapSetup key={map.id} mapId={map.id} onOpenSettings={onOpenSettings} />;
}

function MapSetup({ mapId, onOpenSettings }: { mapId: string; onOpenSettings: (anchor: SettingsAnchor) => void }) {
  const map = useMindmapStore((s) => s.currentMap)!;
  const admin = useMapAdminStatus();
  const isAdmin = admin.status === 'admin';
  const load = useCallback(() => getMapSetup(mapId), [mapId]);
  // `map` changes on every map:updated broadcast — a setting saved by anyone.
  const { entries, error } = useSetupEntries(isAdmin ? load : null, map);
  const off = entries?.filter((e) => e.state === 'off').length ?? 0;
  const unavailable = entries?.filter((e) => e.state === 'unavailable').length ?? 0;
  return (
    <div data-testid="setup-view" style={{ height: '100%', overflow: 'auto', background: '#f8fafc' }}>
      <div style={{ maxWidth: 720, margin: '0 auto', padding: '24px 24px 48px' }}>
        <h2 style={{ fontSize: 18, fontWeight: 600, color: '#1e293b', margin: '0 0 4px' }}>Setup for {map.name}</h2>
        <p style={{ fontSize: 12, color: '#64748b', margin: '0 0 16px' }} data-testid="setup-status-line">
          {admin.status === 'loading' ? (
            'Loading…'
          ) : admin.status === 'error' ? (
            <>
              Could not check whether you are an admin of this map ({admin.error}).{' '}
              <button
                type="button"
                data-testid="setup-retry-members"
                onClick={admin.retry}
                style={{ border: 'none', background: 'none', color: '#3b82f6', cursor: 'pointer', padding: 0, fontSize: 12, fontFamily: 'inherit' }}
              >
                Try again
              </button>
            </>
          ) : !isAdmin ? (
            "Only the map's admins can see its setup."
          ) : entries === null ? (
            error ?? 'Loading…'
          ) : off === 0 ? (
            `Everything available is on.${unavailable ? ` ${unavailable} not available yet.` : ''}`
          ) : (
            `${off} of ${entries.length} not on yet.${unavailable ? ` ${unavailable} not available yet.` : ''}`
          )}
        </p>
        {isAdmin && entries && (
          <div style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 8, padding: '4px 16px' }}>
            <SetupEntryList entries={entries} onOpen={onOpenSettings} />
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
        <SetupEntryList entries={entries} onOpen={onOpen} />
      ) : (
        <div style={{ fontSize: 12, color: '#94a3b8' }}>{error}</div>
      )}
    </div>
  );
}
