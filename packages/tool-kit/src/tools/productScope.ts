/**
 * Products 3/7 — a product as the scope of a cross-map tool: the product's
 * maps the caller can view (list_products' view of it), archived ones left
 * out like the cross-map pages do. A tool that reads one map at a time runs
 * over each of them and labels what it prints by map.
 */
import { z } from 'zod';
import type { ToolBackend } from '../backend.js';

export const productIdSchema = z
  .string()
  .min(1)
  .optional()
  .describe('A product ID (list_products): only the maps of that product you can view; each row or section names its map');

export async function productMaps(backend: ToolBackend, productId: string): Promise<{ name: string; maps: { id: string; name: string }[] }> {
  const product = (await backend.listProducts()).find((p) => p.id === productId);
  if (!product) throw new Error(`Product ${productId} not found (list_products shows the ones you can see)`);
  return { name: product.name, maps: product.maps.filter((m) => !m.archivedAt).map((m) => ({ id: m.id, name: m.name })) };
}
