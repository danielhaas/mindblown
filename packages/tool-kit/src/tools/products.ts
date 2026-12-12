import { z } from 'zod';
import type { ProductWithMaps } from '@mindblown/core';
import { defineTool } from '../spec.js';

const HEALTH: Record<string, string> = { on_track: '[OK]', at_risk: '[AT RISK]', behind: '[BEHIND]' };

/** One product as a few lines: name, id, and the maps in it the reader can view. */
export function renderProduct(p: ProductWithMaps): string {
  const lines = [`- ${p.name} (productId: ${p.id})${p.isOwner ? ' — you own it' : ''}`];
  if (p.maps.length === 0) lines.push('    no maps yet');
  for (const m of p.maps) {
    const archived = m.archivedAt ? ' [ARCHIVED]' : '';
    lines.push(`    · ${m.name} (mapId: ${m.id}) — ${Math.round(m.computedProgress)}% complete ${HEALTH[m.healthSignal] ?? m.healthSignal}${archived}`);
  }
  return lines.join('\n');
}

export const listProductsTool = defineTool({
  name: 'list_products',
  description:
    'List products: the products you own and those holding a map you can view. A product is what several maps together build; each map belongs to at most one (update_map productId). Shows each product with its maps — only the maps you can view — and their progress and health.',
  schema: {},
  handler: async (backend) => {
    const products = await backend.listProducts();
    if (products.length === 0) return 'No products. create_product makes one; update_map(productId) puts a map in it.';
    return [`${products.length} product(s):`, ...products.map(renderProduct)].join('\n');
  },
});

export const createProductTool = defineTool({
  name: 'create_product',
  description:
    'Create a product — what several maps together build; you become its owner. Then put maps in it with update_map(mapId, productId) — that needs admin on the map.',
  schema: {
    name: z.string().min(1).max(200).describe('Product name'),
  },
  handler: async (backend, { name }) => {
    const p = await backend.createProduct(name);
    return `Created product "${p.name}" with id: ${p.id}. Put a map in it with update_map(mapId, productId: "${p.id}").`;
  },
});

export const productTools = [listProductsTool, createProductTool];
