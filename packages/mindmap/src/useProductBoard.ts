import { useCallback, useEffect, useState } from 'react';
import type { MindMap, Node } from '@mindblown/core';
import * as api from './api.js';

/** Another map of the product, as loaded for the whole-product Kanban. */
export interface LoadedProductMap {
  map: MindMap;
  nodes: Node[];
}

export interface ProductBoardData {
  /** The product's maps the reader can view, in the product's order (the open map included, unloaded). */
  mapIds: string[];
  /** The other maps' payloads by id; the open map comes from the store, live. */
  others: Record<string, LoadedProductMap>;
  loading: boolean;
  error: string | null;
  /** Fetch one map again (after a drop wrote its status). */
  reload: (mapId: string) => void;
  /** Put a node in a loaded map right away, before the server answers. */
  patchNode: (mapId: string, node: Node) => void;
}

/** The slim payload: the board does not render descriptions. */
const fetchSlim = (mapId: string) => api.fetchMap(mapId, { omit: ['description'] });

/**
 * The other maps of the open map's product, for the whole-product Kanban:
 * GET /api/products/:id lists the maps the reader can view (the others are
 * not even named), then each is loaded once, in parallel. A map whose load
 * fails adds nothing. Nothing is fetched while `enabled` is false.
 */
export function useProductBoard(productId: string | null, currentMapId: string | null, enabled: boolean): ProductBoardData {
  const [mapIds, setMapIds] = useState<string[]>([]);
  const [others, setOthers] = useState<Record<string, LoadedProductMap>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setMapIds([]);
    setOthers({});
    setError(null);
    if (!enabled || !productId) return;
    let alive = true;
    setLoading(true);
    (async () => {
      try {
        const product = await api.fetchProduct(productId);
        const ids = product.maps.filter((m) => !m.archivedAt || m.id === currentMapId).map((m) => m.id);
        const rest = ids.filter((id) => id !== currentMapId);
        const results = await Promise.allSettled(rest.map(fetchSlim));
        if (!alive) return;
        const loaded: Record<string, LoadedProductMap> = {};
        results.forEach((r, i) => {
          if (r.status === 'fulfilled') loaded[rest[i]] = { map: r.value.map, nodes: r.value.nodes };
        });
        setMapIds(ids.filter((id) => id === currentMapId || loaded[id]));
        setOthers(loaded);
      } catch (e) {
        if (alive) setError((e as Error).message ?? 'Failed to load the product');
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [productId, currentMapId, enabled]);

  const reload = useCallback((mapId: string) => {
    fetchSlim(mapId)
      .then((d) => setOthers((o) => (o[mapId] ? { ...o, [mapId]: { map: d.map, nodes: d.nodes } } : o)))
      .catch(() => {});
  }, []);

  const patchNode = useCallback((mapId: string, node: Node) => {
    setOthers((o) => {
      const m = o[mapId];
      if (!m) return o;
      return { ...o, [mapId]: { ...m, nodes: m.nodes.map((n) => (n.id === node.id ? node : n)) } };
    });
  }, []);

  return { mapIds, others, loading, error, reload, patchNode };
}
