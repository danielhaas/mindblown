import { useEffect, useRef } from 'react';
import * as api from './api.js';
import { useMindmapStore } from './store.js';

/**
 * "Welcome, Anna, Dan invited you as Contributor" (Onboarding 1/6). The
 * role is the label the inviter typed — display only, never access.
 */
export function welcomeLine(userName: string | null | undefined, inviterName: string | null, roleLabel: string | null): string {
  const name = userName?.trim();
  const greeting = name ? `Welcome, ${name}` : 'Welcome';
  const who = inviterName?.trim() || 'Someone';
  const role = roleLabel?.trim();
  return role ? `${greeting}, ${who} invited you as ${role}` : `${greeting}, ${who} invited you`;
}

/**
 * The one-line welcome above the wiki and its tour, on an invited
 * person's first visit to a map. Shown once: the server records it as
 * seen as soon as it shows, so the next visit is the normal page (no
 * "invited you" on day 2); × hides it now. The server keeps it on the
 * membership.
 */
export function InviteWelcome() {
  const mapId = useMindmapStore((s) => s.currentMapId);
  const user = useMindmapStore((s) => s.user);
  const access = useMindmapStore((s) => s.mapAccess);
  const loadMapAccess = useMindmapStore((s) => s.loadMapAccess);

  useEffect(() => {
    if (mapId && access?.mapId !== mapId) void loadMapAccess(mapId);
  }, [mapId, access?.mapId, loadMapAccess]);

  // Shown = seen: recorded once per map while it shows, so it does not come back on the next visit.
  const marked = useRef<Set<string>>(new Set());
  const showing = !!mapId && !!access && access.mapId === mapId && access.welcome;
  useEffect(() => {
    if (!showing || !mapId || marked.current.has(mapId)) return;
    marked.current.add(mapId);
    void api.markWelcomeSeen(mapId).catch(() => {});
  }, [showing, mapId]);

  if (!showing || !mapId || !access) return null;

  const dismiss = () => {
    useMindmapStore.setState({ mapAccess: { ...access, welcome: false } });
  };

  return (
    <div
      role="status"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '8px 16px',
        background: '#eef2ff',
        borderBottom: '1px solid #c7d2fe',
        color: '#312e81',
        fontSize: 13,
      }}
    >
      <span style={{ flex: 1 }}>{welcomeLine(user?.name, access.invitedByName, access.roleLabel)}</span>
      <button
        type="button"
        onClick={dismiss}
        aria-label="Dismiss the welcome"
        style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', fontSize: 14, padding: '0 4px', fontFamily: 'inherit' }}
      >
        ×
      </button>
    </div>
  );
}
