import { useEffect } from 'react';
import { useMindmapStore } from './store.js';

/**
 * Whether the signed-in user may edit the open map. Same rule as the
 * server's getPermission: the creator is admin without a permission row.
 * The server decides in the end; this only hides controls that would 403.
 */
export function useCanEditMap(): boolean {
  const mapId = useMindmapStore((s) => s.currentMapId);
  const map = useMindmapStore((s) => s.currentMap);
  const user = useMindmapStore((s) => s.user);
  const members = useMindmapStore((s) => s.members);
  const membersMapId = useMindmapStore((s) => s.membersMapId);
  const loadMembers = useMindmapStore((s) => s.loadMembers);
  useEffect(() => {
    if (mapId && membersMapId !== mapId) void loadMembers();
  }, [mapId, membersMapId, loadMembers]);
  return (
    !!map &&
    ((user !== null && map.createdBy === user.id) ||
      (membersMapId === map.id && members.some((m) => m.userId === user?.id && (m.permission === 'edit' || m.permission === 'admin'))))
  );
}

/**
 * Is the signed-in user known to hold only view access on the open map?
 * False while the members are still loading, so editors never see their
 * controls flicker away; the server still refuses a viewer's write (403)
 * and api.ts says so in a toast.
 */
export function useIsViewOnly(): boolean {
  const mapId = useMindmapStore((s) => s.currentMapId);
  const map = useMindmapStore((s) => s.currentMap);
  const user = useMindmapStore((s) => s.user);
  const members = useMindmapStore((s) => s.members);
  const membersMapId = useMindmapStore((s) => s.membersMapId);
  const loadMembers = useMindmapStore((s) => s.loadMembers);
  useEffect(() => {
    if (mapId && membersMapId !== mapId) void loadMembers();
  }, [mapId, membersMapId, loadMembers]);
  if (!map || !user || map.createdBy === user.id || membersMapId !== map.id) return false;
  return members.some((m) => m.userId === user.id && m.permission === 'view');
}
