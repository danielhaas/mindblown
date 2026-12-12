/**
 * Products through the MCP surface: create_product → update_map(productId)
 * on two maps → get_map shows the product → list_products shows both maps
 * with progress and health. An in-memory backend stands in for the server
 * (which scopes the maps to the caller) so the round trip runs through the
 * real tool schemas and handlers.
 */
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import type { ProductWithMaps } from '@mindblown/core';
import { createProductTool, listProductsTool } from '../products.js';
import { getMapTool, updateMapTool } from '../map.js';
import type { ToolBackend } from '../../backend.js';
import type { MapDetail } from '../../types.js';

const PRODUCT_ID = '11111111-2222-4333-8444-555555555555';

function memoryBackend(visibleMapIds?: string[]) {
  let product: ProductWithMaps | null = null;
  const maps: Record<string, { id: string; name: string; productId: string | null; progress: number; health: 'on_track' | 'at_risk' | 'behind' }> = {
    'map-a': { id: 'map-a', name: 'Alpha', productId: null, progress: 40, health: 'on_track' },
    'map-b': { id: 'map-b', name: 'Beta', productId: null, progress: 75, health: 'at_risk' },
  };
  const canView = (id: string) => !visibleMapIds || visibleMapIds.includes(id);
  const view = (p: ProductWithMaps): ProductWithMaps => ({
    ...p,
    maps: Object.values(maps)
      .filter((m) => m.productId === p.id && canView(m.id))
      .map((m) => ({ id: m.id, name: m.name, computedProgress: m.progress, healthSignal: m.health, archivedAt: null })),
  });
  const backend = {
    async createProduct(name: string) {
      product = { id: PRODUCT_ID, workspaceId: 'w', name, ownerId: 'me', createdAt: '', maps: [], isOwner: true };
      return view(product);
    },
    async listProducts() {
      return product ? [view(product)] : [];
    },
    async updateMap(mapId: string, fields: { productId?: string | null }) {
      if (fields.productId !== undefined) maps[mapId].productId = fields.productId;
      return { id: mapId, name: maps[mapId].name };
    },
    async getMap(mapId: string): Promise<MapDetail> {
      const m = maps[mapId];
      return {
        map: {
          id: mapId, workspaceId: 'w', name: m.name, description: null, rootNodeId: 'root', effortUnit: 'hours',
          healthThreshold: 0.2, computedProgress: 0, healthSignal: 'on_track', createdAt: '', updatedAt: '',
          statusWorkflow: [], baselines: [], wipLimit: null,
          productId: m.productId, productName: m.productId ? product?.name : null,
        },
        nodes: [{
          id: 'root', mapId, parentId: null, childrenIds: [], text: 'Root', dependencies: [], tags: [],
          computedEffort: 0, computedProgress: 0, healthSignal: 'on_track',
        } as unknown as MapDetail['nodes'][number]],
      };
    },
  } as unknown as ToolBackend;
  return { backend, maps };
}

describe('product tools — round trip', () => {
  it('create_product → update_map(productId) on two maps → get_map and list_products show it', async () => {
    const { backend, maps } = memoryBackend();

    const created = await createProductTool.handler(backend, { name: 'Sonar' });
    expect(created).toContain(PRODUCT_ID);

    for (const mapId of ['map-a', 'map-b']) {
      expect(await updateMapTool.handler(backend, { mapId, productId: PRODUCT_ID } as never)).toContain('Updated map');
    }
    expect(maps['map-a'].productId).toBe(PRODUCT_ID);
    expect(maps['map-b'].productId).toBe(PRODUCT_ID);

    expect(await getMapTool.handler(backend, { mapId: 'map-a' } as never)).toContain(`Product: Sonar (productId: ${PRODUCT_ID})`);

    const listed = await listProductsTool.handler(backend, {} as never);
    expect(listed).toContain(`Sonar (productId: ${PRODUCT_ID}) — you own it`);
    expect(listed).toContain('Alpha (mapId: map-a) — 40% complete [OK]');
    expect(listed).toContain('Beta (mapId: map-b) — 75% complete [AT RISK]');

    // null takes the map out again.
    await updateMapTool.handler(backend, { mapId: 'map-a', productId: null } as never);
    expect(maps['map-a'].productId).toBeNull();
    expect(await getMapTool.handler(backend, { mapId: 'map-a' } as never)).not.toContain('Product:');
  });

  it('list_products shows only the maps the caller can view', async () => {
    const { backend } = memoryBackend(['map-a']);
    await createProductTool.handler(backend, { name: 'Sonar' });
    for (const mapId of ['map-a', 'map-b']) await updateMapTool.handler(backend, { mapId, productId: PRODUCT_ID } as never);
    const listed = await listProductsTool.handler(backend, {} as never);
    expect(listed).toContain('Alpha');
    expect(listed).not.toContain('Beta');
  });

  it('list_products says how to start when there are none', async () => {
    const { backend } = memoryBackend();
    expect(await listProductsTool.handler(backend, {} as never)).toMatch(/No products/);
  });
});

describe('product tool schemas', () => {
  it('update_map: productId must be a uuid or null', () => {
    const schema = z.object(updateMapTool.schema);
    expect(schema.parse({ mapId: 'm', productId: PRODUCT_ID }).productId).toBe(PRODUCT_ID);
    expect(schema.parse({ mapId: 'm', productId: null }).productId).toBeNull();
    expect(() => schema.parse({ mapId: 'm', productId: 'Sonar' })).toThrow();
  });

  it('create_product: name required, 1–200 characters', () => {
    const schema = z.object(createProductTool.schema);
    expect(() => schema.parse({})).toThrow();
    expect(() => schema.parse({ name: '' })).toThrow();
    expect(schema.parse({ name: 'Sonar' }).name).toBe('Sonar');
  });
});
