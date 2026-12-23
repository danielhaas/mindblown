import { useEffect } from 'react';
import { useMindmapStore } from './store.js';

/** The reader's own access level, while the wiki is open before its map (store `openWikiAhead`); null once the map is in. */
function useEarlyPermission(): 'view' | 'edit' | 'admin' | null {
  return useMindmapStore((s) => (!s.currentMap && s.mapAccess && s.mapAccess.mapId === s.currentMapId ? s.mapAccess.permission : null));
}

/**
 * Whether the signed-in user may edit the open map. Same rule as the
 * server's getPermission: the creator is admin without a permission row.
 * The server decides in the end; this only hides controls that would 403.
 */
export function useCanEditMap(): boolean {
  const early = useEarlyPermission();
  const mapId = useMindmapStore((s) => s.currentMapId);
  const map = useMindmapStore((s) => s.currentMap);
  const user = useMindmapStore((s) => s.user);
  const members = useMindmapStore((s) => s.members);
  const membersMapId = useMindmapStore((s) => s.membersMapId);
  const loadMembers = useMindmapStore((s) => s.loadMembers);
  useEffect(() => {
    if (mapId && membersMapId !== mapId) void loadMembers();
  }, [mapId, membersMapId, loadMembers]);
  if (early) return early !== 'view';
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
  const early = useEarlyPermission();
  const mapId = useMindmapStore((s) => s.currentMapId);
  const map = useMindmapStore((s) => s.currentMap);
  const user = useMindmapStore((s) => s.user);
  const members = useMindmapStore((s) => s.members);
  const membersMapId = useMindmapStore((s) => s.membersMapId);
  const loadMembers = useMindmapStore((s) => s.loadMembers);
  useEffect(() => {
    if (mapId && membersMapId !== mapId) void loadMembers();
  }, [mapId, membersMapId, loadMembers]);
  if (early) return early === 'view';
  if (!map || !user || map.createdBy === user.id || membersMapId !== map.id) return false;
  return members.some((m) => m.userId === user.id && m.permission === 'view');
}
