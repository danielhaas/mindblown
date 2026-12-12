/**
 * Products (Products epic) — what several maps together build. Plain
 * persistence; who may read or change what is decided in services/products.ts.
 */
import { asc, eq, inArray, or } from 'drizzle-orm';
import type { Product } from '@mindblown/core';
import { db } from './connection.js';
import { maps, products, workspaces } from './schema.js';
import { dbProductToCore } from './helpers.js';

/** Postgres rejects a malformed uuid with an error; callers get "not found" instead. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isProductId = (id: unknown): id is string => typeof id === 'string' && UUID_RE.test(id);

export async function getProduct(id: string): Promise<Product | null> {
  if (!isProductId(id)) return null;
  const [row] = await db.select().from(products).where(eq(products.id, id));
  return row ? dbProductToCore(row as unknown as Record<string, unknown>) : null;
}

/** Products the user owns plus the given ids (products of maps the user can view), oldest first. */
export async function listProductsByOwnerOrIds(ownerId: string, ids: string[]): Promise<Product[]> {
  const where = ids.length > 0 ? or(eq(products.ownerId, ownerId), inArray(products.id, ids)) : eq(products.ownerId, ownerId);
  const rows = await db.select().from(products).where(where).orderBy(asc(products.createdAt));
  return rows.map((r) => dbProductToCore(r as unknown as Record<string, unknown>));
}

/** Ids of every map in the product, oldest first. */
export async function listProductMapIds(productId: string): Promise<string[]> {
  const rows = await db.select({ id: maps.id }).from(maps).where(eq(maps.productId, productId)).orderBy(asc(maps.createdAt));
  return rows.map((r) => r.id);
}

/**
 * Create a product. Without a workspace it lands in the first one, as a map
 * created with workspaceId 'default' does (routes/maps.ts). Null when the
 * instance has no workspace at all.
 */
export async function createProduct(input: { name: string; ownerId: string; workspaceId?: string }): Promise<Product | null> {
  let workspaceId = input.workspaceId;
  if (!workspaceId) {
    const [ws] = await db.select({ id: workspaces.id }).from(workspaces).orderBy(asc(workspaces.createdAt)).limit(1);
    if (!ws) return null;
    workspaceId = ws.id;
  }
  const [row] = await db.insert(products).values({ name: input.name, ownerId: input.ownerId, workspaceId }).returning();
  return dbProductToCore(row as unknown as Record<string, unknown>);
}

export async function renameProduct(id: string, name: string): Promise<Product | null> {
  if (!isProductId(id)) return null;
  const [row] = await db.update(products).set({ name }).where(eq(products.id, id)).returning();
  return row ? dbProductToCore(row as unknown as Record<string, unknown>) : null;
}

/** Its maps fall back to no product (FK ON DELETE SET NULL). */
export async function deleteProduct(id: string): Promise<boolean> {
  if (!isProductId(id)) return false;
  const rows = await db.delete(products).where(eq(products.id, id)).returning({ id: products.id });
  return rows.length > 0;
}
