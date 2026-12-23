import type { MapSummary } from './api.js';

/** The map overview's order: by name, case- and number-aware ("Map 2" before "Map 10"). */
export function byMapName(a: Pick<MapSummary, 'name'>, b: Pick<MapSummary, 'name'>): number {
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
}

/**
 * The map list with products above their maps (Products 2/7): each product,
 * by name, followed by its maps by name; then the maps in no product.
 * `productNames` names the products (GET /api/products); one it lacks reads "Product".
 */
export function groupByProduct<M extends Pick<MapSummary, 'name' | 'productId'>>(
  maps: M[],
  productNames: Record<string, string>,
): Array<{ product: { id: string; name: string } | null; maps: M[] }> {
  const groups = new Map<string, M[]>();
  const loose: M[] = [];
  for (const m of maps) {
    if (!m.productId) loose.push(m);
    else groups.set(m.productId, [...(groups.get(m.productId) ?? []), m]);
  }
  const products = [...groups.keys()].map((id) => ({ id, name: productNames[id] ?? 'Product' })).sort(byMapName);
  const out: Array<{ product: { id: string; name: string } | null; maps: M[] }> = products.map((p) => ({
    product: p,
    maps: groups.get(p.id)!.sort(byMapName),
  }));
  if (loose.length > 0) out.push({ product: null, maps: loose.sort(byMapName) });
  return out;
}

/** A heading in the map list: a product (links to its overview) or, with `id` null, "Other maps". */
export type MapListHeading = { id: string | null; name: string };

/**
 * The map list's rows: each map, with the heading shown above it (the first
 * map of a group only). Once any product is listed, the maps in no product
 * get an "Other maps" heading — without it they read as the last product's.
 */
export function mapListRows<M extends Pick<MapSummary, 'name' | 'productId'>>(
  maps: M[],
  productNames: Record<string, string>,
): Array<{ map: M; header: MapListHeading | null }> {
  const groups = groupByProduct(maps, productNames);
  const anyProduct = groups.some((g) => g.product !== null);
  return groups.flatMap((g) =>
    g.maps.map((map, i) => ({
      map,
      header: i !== 0 ? null : g.product ?? (anyProduct ? { id: null, name: 'Other maps' } : null),
    })),
  );
}

/** The product overview page's link. */
export function productHref(productId: string): string {
  return `/?product=${encodeURIComponent(productId)}`;
}

/** The product wiki's start page. */
export function productWikiHref(productId: string): string {
  return `${productHref(productId)}&tab=wiki`;
}

/** A page of the product wiki: in its own map's Wiki tab, with the product's sidebar. Without a path, that map's Wiki tab. */
export function productPageHref(productId: string, mapId: string, path: string | null, headingId: string | null = null): string {
  const p = new URLSearchParams({ product: productId, map: mapId, view: 'wiki' });
  if (path) p.set('page', path);
  if (path && headingId) p.set('at', headingId);
  return `/?${p}`;
}
