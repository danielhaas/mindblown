/**
 * createNode asks for its parent first (assertParentInMap) and refuses one
 * that isn't a live node of the map. Stub-handle tests about other fields
 * wrap their handle in this: the first select answers a live parent of
 * `mapId`, every later call goes to the wrapped handle unchanged.
 */
import type { DbHandle } from '../nodes.js';

export const PARENT_ID = '00000000-0000-4000-8000-000000000001';

export function withLiveParent(handle: DbHandle, mapId = 'm1'): DbHandle {
  let answered = false;
  return new Proxy(handle as object, {
    get(target, prop, receiver) {
      if (prop === 'select' && !answered) {
        return () => {
          answered = true;
          return { from: () => ({ where: async () => [{ id: PARENT_ID, mapId, deletedAt: null, childrenOrder: [] }] }) };
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as DbHandle;
}
