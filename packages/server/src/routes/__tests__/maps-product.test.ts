/**
 * PUT /api/maps/:id { productId } (Products epic) — through the real
 * mapRoutes. Putting a map in a product needs admin on the map and
 * ownership of the product; taking it out needs admin on the map only.
 *
 * Harness mirrors maps-fleet-connect.test.ts (DB + permissions stubbed).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const updateMapMock = vi.fn();
const getProductMock = vi.fn();
/** Maps the caller can view (drives whether a foreign product is readable). */
const state = vi.hoisted(() => ({ visible: [] as Array<{ id: string; productId: string | null }> }));

vi.mock('../../db/maps.js', () => ({
  updateMap: (...args: unknown[]) => updateMapMock(...args),
  getMap: vi.fn(),
  listMapsForUser: async () => state.visible,
  createBaseline: vi.fn(),
  deleteMap: vi.fn(),
  createMap: vi.fn(),
}));
vi.mock('../../db/products.js', () => ({
  getProduct: (...args: unknown[]) => getProductMock(...args),
  isProductId: () => true,
}));
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));

const perm = vi.hoisted(() => ({ level: 'admin' as 'view' | 'edit' | 'admin' | null }));
vi.mock('../../db/permissions.js', () => ({
  getPermission: async () => perm.level,
  hasPermission: (actual: string | null, required: string) => {
    if (actual == null) return false;
    const rank: Record<string, number> = { view: 1, edit: 2, admin: 3 };
    return (rank[actual] ?? 0) >= (rank[required] ?? 0);
  },
}));

vi.mock('../../db/versions.js', () => ({}));
vi.mock('../../db/cycles.js', () => ({}));
vi.mock('../../db/connection.js', () => ({ db: {} }));
vi.mock('../../db/schema.js', () => ({ workspaces: {}, users: {}, releaseSnapshots: {} }));
vi.mock('../../lib/releaseForecast.js', () => ({ computeReleaseForecast: vi.fn() }));
vi.mock('../../lib/releaseSnapshots.js', () => ({ snapshotReleaseForecastForMap: vi.fn() }));
vi.mock('../../lib/calendarIcs.js', () => ({
  buildCalendarIcs: vi.fn(),
  calendarTokenFor: vi.fn(),
  verifyCalendarToken: vi.fn(),
  CALENDAR_VIEWS: [],
}));
vi.mock('drizzle-orm', () => ({ and: vi.fn(), eq: vi.fn(), lte: vi.fn(), desc: vi.fn() }));

import { mapRoutes } from '../maps.js';

const USER_ID = 'uuuu-uuuu-uuuu-uuuu';
const MAP_ID = 'mmmm-mmmm-mmmm-mmmm';
const PRODUCT_ID = '11111111-2222-4333-8444-555555555555';

async function put(payload: Record<string, unknown>) {
  const app: FastifyInstance = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    req.userId = USER_ID;
  });
  await app.register(mapRoutes);
  const res = await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}`, payload });
  await app.close();
  return res;
}

beforeEach(() => {
  perm.level = 'admin';
  state.visible = [];
  updateMapMock.mockReset();
  updateMapMock.mockImplementation(async (_id: string, input: Record<string, unknown>) => ({ id: MAP_ID, name: 'M', ...input }));
  getProductMock.mockReset();
  getProductMock.mockResolvedValue({ id: PRODUCT_ID, workspaceId: 'ws', name: 'Sonar', ownerId: USER_ID, createdAt: '2026-12-12T00:00:00.000Z' });
});

describe('PUT /api/maps/:id — product', () => {
  it('puts the map in a product the caller owns', async () => {
    const res = await put({ productId: PRODUCT_ID });
    expect(res.statusCode).toBe(200);
    expect(updateMapMock).toHaveBeenCalledWith(MAP_ID, { productId: PRODUCT_ID }, USER_ID);
  });

  it("403s a map admin who views one of the product's maps but doesn't own it", async () => {
    getProductMock.mockResolvedValue({ id: PRODUCT_ID, workspaceId: 'ws', name: 'Sonar', ownerId: 'someone-else', createdAt: '2026-12-12T00:00:00.000Z' });
    state.visible = [{ id: 'other-map', productId: PRODUCT_ID }];
    const res = await put({ productId: PRODUCT_ID });
    expect(res.statusCode).toBe(403);
    expect(updateMapMock).not.toHaveBeenCalled();
  });

  it("404s a product the caller can't read", async () => {
    getProductMock.mockResolvedValue({ id: PRODUCT_ID, workspaceId: 'ws', name: 'Sonar', ownerId: 'someone-else', createdAt: '2026-12-12T00:00:00.000Z' });
    const res = await put({ productId: PRODUCT_ID });
    expect(res.statusCode).toBe(404);
    expect(updateMapMock).not.toHaveBeenCalled();
  });

  it('takes the map out with null — admin on the map is enough', async () => {
    getProductMock.mockResolvedValue({ id: PRODUCT_ID, workspaceId: 'ws', name: 'Sonar', ownerId: 'someone-else', createdAt: '2026-12-12T00:00:00.000Z' });
    const res = await put({ productId: null });
    expect(res.statusCode).toBe(200);
    expect(updateMapMock).toHaveBeenCalledWith(MAP_ID, { productId: null }, USER_ID);
  });

  it('403s an edit-level member', async () => {
    perm.level = 'edit';
    expect((await put({ productId: PRODUCT_ID })).statusCode).toBe(403);
    expect((await put({ productId: null })).statusCode).toBe(403);
    expect(updateMapMock).not.toHaveBeenCalled();
  });
});
