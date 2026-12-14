import { z } from 'zod';
import type { ProductOverview, ProductWithMaps } from '@mindblown/core';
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

const num = (n: number) => String(Math.round(n * 10) / 10);
const daysFrom = (today: string, date: string) => Math.round((Date.parse(date) - Date.parse(today)) / 86_400_000);

/** "4 days + 8 hours" — each unit on its own, never converted. */
export function remainingText(byUnit: ProductOverview['combined']['remainingByUnit']): string {
  const parts = (Object.entries(byUnit) as Array<[string, number]>).map(([unit, n]) => `${num(n)} ${unit}`);
  return parts.length > 0 ? parts.join(' + ') : 'nothing';
}

/** The product overview as text: the answer first, then per map, then the risks. */
export function renderProductStatus(o: ProductOverview): string {
  const c = o.combined;
  const n = o.maps.length;
  const lines = [`${o.product.name} (productId: ${o.product.id}) — ${n} map${n === 1 ? '' : 's'} you can view`];
  if (n === 0) {
    lines.push('No maps you can view are in this product. update_map(mapId, productId) puts one in.');
    return lines.join('\n');
  }
  const head: string[] = [];
  const open = o.maps.some((m) => m.openLeaves > 0);
  if (c.forecastFinish) {
    const left = daysFrom(o.today, c.forecastFinish);
    head.push(`Done by ${c.forecastFinish}`, `${left} day${left === 1 ? '' : 's'} left`);
  } else {
    head.push(open ? 'Finish unknown — no map has a forecast date' : 'Done — no open work');
  }
  head.push(`${c.onTrackMaps} of ${n} maps on track`, HEALTH[c.healthSignal] ?? c.healthSignal);
  lines.push(head.join(' · '));
  lines.push(`Remaining: ${remainingText(c.remainingByUnit)} · ${c.openAsks} open ask${c.openAsks === 1 ? '' : 's'} · ${c.blocked} blocked`);
  if (c.forecastFinish && c.unforecastMaps > 0) {
    lines.push(`⚠ ${c.unforecastMaps} map(s) with open work have no forecast date — the product may finish later than ${c.forecastFinish}.`);
  }

  lines.push('', 'Maps:');
  for (const m of o.maps) {
    const archived = m.archivedAt ? ' [ARCHIVED]' : '';
    const finish = m.forecastFinish ? `done by ${m.forecastFinish}` : m.openLeaves > 0 ? `no forecast (${m.forecastNote})` : 'no open work';
    lines.push(
      `- ${m.name} (mapId: ${m.id})${archived} — ${Math.round(m.computedProgress)}% ${HEALTH[m.healthSignal] ?? m.healthSignal}` +
        ` · ${num(m.remainingEffort)} ${m.effortUnit} left · ${finish} · ${m.openAsks} open asks · ${m.blocked} blocked`,
    );
  }

  lines.push('');
  if (o.risks.length === 0) {
    lines.push('Top risks: none — no open task is at risk or behind.');
  } else {
    lines.push(`Top risks (${o.risks.length} of ${o.riskCount}):`);
    for (const r of o.risks) {
      const due = r.dueDate ? ` · due ${r.dueDate.slice(0, 10)}` : '';
      lines.push(`- ${HEALTH[r.healthSignal]} ${r.text} (nodeId: ${r.nodeId}) — ${r.mapName} (mapId: ${r.mapId}) · ${Math.round(r.percentComplete)}%${due}`);
    }
  }
  return lines.join('\n');
}

export const productStatusTool = defineTool({
  name: 'product_status',
  description:
    'When is the whole product done, how much is left, what is at risk? One line per map of the product you can view — progress, health, remaining effort in the map\'s unit, forecast finish (completion_forecast\'s headline date), open asks, blocked tasks — and the combined line: done by the latest map finish, remaining effort per unit (days are never added to hours), health = the worst map. Then the at-risk/behind open tasks across the maps (max 10), each with its map. Maps you cannot view are left out of every number. productId from list_products.',
  schema: {
    productId: z.string().uuid().describe('The product id (list_products)'),
  },
  handler: async (backend, { productId }) => renderProductStatus(await backend.getProductOverview(productId)),
});

export const productTools = [listProductsTool, createProductTool, productStatusTool];
