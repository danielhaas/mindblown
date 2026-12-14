/**
 * Products (Products epic) — who may see and change a product, and the
 * reader-specific view of one. Shared by the REST routes and the in-app chat
 * backend so the two can't drift.
 *
 * Rules:
 *   - the owner renames and deletes the product;
 *   - anyone with view on at least one of its maps sees it, with only the
 *     maps they can view (the others are neither named nor counted);
 *   - putting a map in a product or taking it out needs admin on the map;
 *     putting it in also needs the caller to own the product (viewing one
 *     of its maps is not enough — the owner couldn't take the map out).
 */
import { computeTree } from '@mindblown/core';
import type { MindMap, Product, ProductWithMaps } from '@mindblown/core';
import * as productDb from '../db/products.js';
import * as mapDb from '../db/maps.js';
import * as permDb from '../db/permissions.js';

export interface ProductAccessError {
  status: 400 | 403 | 404;
  code: 'FORBIDDEN' | 'PRODUCT_NOT_FOUND' | 'VALIDATION_ERROR';
  message: string;
}

const notFound = (productId: string): ProductAccessError => ({
  status: 404,
  code: 'PRODUCT_NOT_FOUND',
  message: `Product ${productId} not found`,
});

/** A map's progress and health, as GET /api/maps computes them. */
async function mapEntry(m: MindMap): Promise<ProductWithMaps['maps'][number]> {
  const base = { id: m.id, name: m.name, archivedAt: m.archivedAt ?? null };
  const data = await mapDb.getMap(m.id);
  if (!data || data.nodes.length === 0) return { ...base, computedProgress: 0, healthSignal: 'on_track' };
  const root = computeTree(data.nodes, m.healthThreshold).get(m.rootNodeId);
  return { ...base, computedProgress: root?.computedProgress ?? 0, healthSignal: root?.healthSignal ?? 'on_track' };
}

async function withMaps(product: Product, userId: string, visible: MindMap[]): Promise<ProductWithMaps> {
  const maps = await Promise.all(visible.filter((m) => m.productId === product.id).map(mapEntry));
  return { ...product, maps, isOwner: product.ownerId === userId };
}

/** Products the user owns or one of whose maps the user can view. */
export async function listProductsForUser(userId: string): Promise<ProductWithMaps[]> {
  const visible = await mapDb.listMapsForUser(userId);
  const ids = [...new Set(visible.map((m) => m.productId).filter((id): id is string => !!id))];
  const products = await productDb.listProductsByOwnerOrIds(userId, ids);
  return Promise.all(products.map((p) => withMaps(p, userId, visible)));
}

/**
 * The product and the maps the user can view, if the user may read it: owns
 * it, or views one of its maps. Otherwise a 404, so its existence doesn't
 * leak. No progress computed — the access checks don't need it.
 */
export async function readable(userId: string, productId: string): Promise<{ product: Product; visible: MindMap[] } | ProductAccessError> {
  const product = await productDb.getProduct(productId);
  if (!product) return notFound(productId);
  const visible = await mapDb.listMapsForUser(userId);
  if (product.ownerId !== userId && !visible.some((m) => m.productId === product.id)) return notFound(productId);
  return { product, visible };
}

/** One product as this reader sees it; a product the reader may not read is a 404. */
export async function getProductForUser(userId: string, productId: string): Promise<ProductWithMaps | ProductAccessError> {
  const r = await readable(userId, productId);
  return 'status' in r ? r : withMaps(r.product, userId, r.visible);
}

/**
 * Products 3/7: the ids of the product's maps this reader can view — the
 * filter the cross-map pages (approvals, asks, waiting on humans) apply.
 * An unreadable product is a 404, like getProductForUser.
 */
export async function productMapIds(userId: string, productId: string): Promise<Set<string> | ProductAccessError> {
  const r = await readable(userId, productId);
  if ('status' in r) return r;
  return new Set(r.visible.filter((m) => m.productId === r.product.id).map((m) => m.id));
}

/** The product, if the user owns it — else why not (404 when unreadable, 403 when read-only). */
export async function requireProductOwner(userId: string, productId: string): Promise<Product | ProductAccessError> {
  const r = await readable(userId, productId);
  if ('status' in r) return r;
  if (r.product.ownerId !== userId) return { status: 403, code: 'FORBIDDEN', message: "Only the product's owner can change it" };
  return r.product;
}

/**
 * May `userId` set this map's product? null = allowed (or nothing
 * product-related asked). Admin on the map; a target product must be
 * owned by the caller (unreadable → 404, readable but not owned → 403).
 */
export async function authorizeMapProductChange(
  userId: string,
  mapId: string,
  input: { productId?: unknown },
): Promise<ProductAccessError | null> {
  if (input.productId === undefined) return null;
  if (input.productId !== null && typeof input.productId !== 'string') {
    return { status: 400, code: 'VALIDATION_ERROR', message: 'productId must be a product id or null' };
  }
  const perm = await permDb.getPermission(mapId, userId);
  if (!permDb.hasPermission(perm, 'admin')) {
    return { status: 403, code: 'FORBIDDEN', message: 'Only map admins can put a map in a product or take it out' };
  }
  if (input.productId !== null) {
    const target = await readable(userId, input.productId);
    if ('status' in target) return target;
    if (target.product.ownerId !== userId) {
      return { status: 403, code: 'FORBIDDEN', message: "Only the product's owner can put a map in it" };
    }
  }
  return null;
}

/**
 * Delete a product the user owns. Each of its maps is taken out through the
 * map update first; the callers broadcast the returned maps so open
 * cockpits follow. The FK would null them anyway — silently.
 */
export async function deleteProductForUser(userId: string, productId: string): Promise<MindMap[] | ProductAccessError> {
  const owned = await requireProductOwner(userId, productId);
  if ('status' in owned) return owned;
  const released: MindMap[] = [];
  for (const mapId of await productDb.listProductMapIds(productId)) {
    const updated = await mapDb.updateMap(mapId, { productId: null }, userId);
    if (updated) released.push(updated);
  }
  await productDb.deleteProduct(productId);
  return released;
}

/** Name of a map's product for read views (get_map, the map header); null when none. */
export async function productNameOf(productId: string | null | undefined): Promise<string | null> {
  if (!productId) return null;
  return (await productDb.getProduct(productId))?.name ?? null;
}

/** The trimmed name, or a message why it is not one. */
export function validateProductName(name: unknown): { name: string } | { error: string } {
  if (typeof name !== 'string' || name.trim() === '') return { error: 'name must be a non-empty string' };
  if (name.trim().length > 200) return { error: 'name must be at most 200 characters' };
  return { name: name.trim() };
}
