/**
 * /api/products (Products epic) — the real routes, DB stubbed. The
 * assertions are the access rules: the owner renames and deletes, a viewer
 * of one of the product's maps sees the product with only the maps they can
 * view, everyone else gets a 404 that doesn't reveal the product exists.
 * Plus the map-side rule (services/products authorizeMapProductChange),
 * which PUT /api/maps/:id and the chat backend both call.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const OWNER = 'owner-user';
const VIEWER = 'viewer-user';
const STRANGER = 'stranger-user';
const PRODUCT_ID = '11111111-2222-4333-8444-555555555555';
const MAP_A = 'map-a';
const MAP_B = 'map-b';

const productRow = () => ({
  id: PRODUCT_ID,
  workspaceId: 'ws-1',
  name: 'Sonar',
  ownerId: OWNER,
  createdAt: '2026-12-12T00:00:00.000Z',
});
const mapRow = (id: string, name: string, productId: string | null) => ({
  id, name, productId, rootNodeId: `${id}-root`, healthThreshold: 0.2, archivedAt: null,
});

const db = vi.hoisted(() => ({
  getProduct: vi.fn(),
  listProductsByOwnerOrIds: vi.fn(),
  listProductMapIds: vi.fn(),
  createProduct: vi.fn(),
  renameProduct: vi.fn(),
  deleteProduct: vi.fn(),
  updateMap: vi.fn(),
  /** Maps each user can view. */
  visible: {} as Record<string, Array<ReturnType<typeof mapRow>>>,
  /** userId → mapId → permission. */
  perms: {} as Record<string, Record<string, string>>,
  fleetUsers: new Set<string>(),
}));

vi.mock('../../db/products.js', () => ({
  isProductId: (id: unknown) => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id),
  getProduct: (...a: unknown[]) => db.getProduct(...a),
  listProductsByOwnerOrIds: (...a: unknown[]) => db.listProductsByOwnerOrIds(...a),
  listProductMapIds: (...a: unknown[]) => db.listProductMapIds(...a),
  createProduct: (...a: unknown[]) => db.createProduct(...a),
  renameProduct: (...a: unknown[]) => db.renameProduct(...a),
  deleteProduct: (...a: unknown[]) => db.deleteProduct(...a),
}));
vi.mock('../../db/maps.js', () => ({
  listMapsForUser: async (userId: string) => db.visible[userId] ?? [],
  // Map A is half done (one leaf, 50%), map B has no nodes.
  getMap: async (id: string) =>
    id === MAP_A
      ? {
          map: mapRow(MAP_A, 'Alpha', PRODUCT_ID),
          nodes: [
            { id: `${MAP_A}-root`, parentId: null, childrenIds: ['leaf'], dependencies: [], effortEstimate: null, percentComplete: null },
            { id: 'leaf', parentId: `${MAP_A}-root`, childrenIds: [], dependencies: [], effortEstimate: 2, percentComplete: 50 },
          ],
        }
      : { map: mapRow(id, 'Beta', PRODUCT_ID), nodes: [] },
  updateMap: (...a: unknown[]) => db.updateMap(...a),
}));
vi.mock('../../db/permissions.js', () => ({
  getPermission: async (mapId: string, userId: string) => db.perms[userId]?.[mapId] ?? null,
  hasPermission: (perm: string | null, level: string) => {
    const rank: Record<string, number> = { view: 1, edit: 2, admin: 3 };
    return perm !== null && rank[perm] >= rank[level];
  },
}));
vi.mock('../../db/fleets.js', () => ({ isFleetUser: async (id: string) => db.fleetUsers.has(id) }));
const broadcastMock = vi.hoisted(() => vi.fn());
vi.mock('../../ws.js', () => ({ broadcast: (...a: unknown[]) => broadcastMock(...a) }));

import { productRoutes } from '../products.js';
import { authorizeMapProductChange } from '../../services/products.js';

async function call(userId: string | null, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) {
  const app: FastifyInstance = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    if (userId) req.userId = userId;
  });
  await app.register(productRoutes);
  const res = await app.inject({ method, url, ...(payload !== undefined ? { payload: payload as object } : {}) });
  await app.close();
  return res;
}

beforeEach(() => {
  for (const fn of [db.getProduct, db.listProductsByOwnerOrIds, db.listProductMapIds, db.createProduct, db.renameProduct, db.deleteProduct, db.updateMap, broadcastMock]) fn.mockReset();
  db.fleetUsers = new Set();
  db.getProduct.mockResolvedValue(productRow());
  db.listProductsByOwnerOrIds.mockResolvedValue([productRow()]);
  db.listProductMapIds.mockResolvedValue([MAP_A, MAP_B]);
  db.renameProduct.mockImplementation(async (_id: string, name: string) => {
    db.getProduct.mockResolvedValue({ ...productRow(), name });
    return { ...productRow(), name };
  });
  db.deleteProduct.mockResolvedValue(true);
  db.updateMap.mockImplementation(async (id: string) => ({ id, productId: null }));
  db.visible = {
    [OWNER]: [mapRow(MAP_A, 'Alpha', PRODUCT_ID), mapRow(MAP_B, 'Beta', PRODUCT_ID)],
    [VIEWER]: [mapRow(MAP_A, 'Alpha', PRODUCT_ID)],
    [STRANGER]: [],
  };
  db.perms = { [OWNER]: { [MAP_A]: 'admin', [MAP_B]: 'admin' }, [VIEWER]: { [MAP_A]: 'view' }, [STRANGER]: { 'map-s': 'admin' } };
});

describe('auth', () => {
  it('401s every route without a user', async () => {
    for (const [m, u] of [['GET', '/api/products'], ['POST', '/api/products'], ['GET', `/api/products/${PRODUCT_ID}`], ['PATCH', `/api/products/${PRODUCT_ID}`], ['DELETE', `/api/products/${PRODUCT_ID}`]] as const) {
      expect((await call(null, m, u, m === 'POST' || m === 'PATCH' ? {} : undefined)).statusCode).toBe(401);
    }
  });
});

describe('POST /api/products', () => {
  it('creates a product owned by the caller', async () => {
    db.createProduct.mockResolvedValue({ ...productRow(), ownerId: STRANGER });
    const res = await call(STRANGER, 'POST', '/api/products', { name: '  Sonar  ' });
    expect(res.statusCode).toBe(201);
    expect(db.createProduct).toHaveBeenCalledWith({ name: 'Sonar', ownerId: STRANGER, workspaceId: undefined });
    expect(res.json()).toMatchObject({ id: PRODUCT_ID, isOwner: true, maps: [] });
  });

  it('400s a missing or blank name; 403s a fleet key', async () => {
    expect((await call(OWNER, 'POST', '/api/products', {})).statusCode).toBe(400);
    expect((await call(OWNER, 'POST', '/api/products', { name: '  ' })).statusCode).toBe(400);
    db.fleetUsers.add(OWNER);
    expect((await call(OWNER, 'POST', '/api/products', { name: 'x' })).statusCode).toBe(403);
    expect(db.createProduct).not.toHaveBeenCalled();
  });

  it('400s a well-formed workspaceId that names no workspace (FK 23503), not a 500', async () => {
    db.createProduct.mockRejectedValue(Object.assign(new Error('fk'), { code: '23503' }));
    const res = await call(OWNER, 'POST', '/api/products', { name: 'x', workspaceId: '99999999-2222-4333-8444-555555555555' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });
});

describe('GET /api/products', () => {
  it("asks for the caller's own products plus the products of maps they can view", async () => {
    const res = await call(VIEWER, 'GET', '/api/products');
    expect(res.statusCode).toBe(200);
    expect(db.listProductsByOwnerOrIds).toHaveBeenCalledWith(VIEWER, [PRODUCT_ID]);
  });

  it('the owner sees both maps with progress and health', async () => {
    const [p] = (await call(OWNER, 'GET', '/api/products')).json();
    expect(p).toMatchObject({ id: PRODUCT_ID, name: 'Sonar', isOwner: true });
    expect(p.maps).toEqual([
      { id: MAP_A, name: 'Alpha', archivedAt: null, computedProgress: 50, healthSignal: expect.any(String) },
      { id: MAP_B, name: 'Beta', archivedAt: null, computedProgress: 0, healthSignal: 'on_track' },
    ]);
  });

  it('a viewer of one map sees the product with that map only — the other is neither named nor counted', async () => {
    const res = await call(VIEWER, 'GET', '/api/products');
    const [p] = res.json();
    expect(p).toMatchObject({ id: PRODUCT_ID, isOwner: false });
    expect(p.maps.map((m: { id: string }) => m.id)).toEqual([MAP_A]);
    expect(res.body).not.toContain('Beta');
    expect(res.body).not.toContain(MAP_B);
  });
});

describe('GET /api/products/:id', () => {
  it('404s someone with no map in it — same answer as a missing product', async () => {
    const res = await call(STRANGER, 'GET', `/api/products/${PRODUCT_ID}`);
    expect(res.statusCode).toBe(404);
    db.getProduct.mockResolvedValue(null);
    const missing = await call(STRANGER, 'GET', `/api/products/${PRODUCT_ID}`);
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual(res.json());
  });

  it('a viewer of one map reads it', async () => {
    const res = await call(VIEWER, 'GET', `/api/products/${PRODUCT_ID}`);
    expect(res.statusCode).toBe(200);
    expect(res.json().maps).toHaveLength(1);
  });
});

describe('PATCH /api/products/:id', () => {
  it('lets the owner rename', async () => {
    const res = await call(OWNER, 'PATCH', `/api/products/${PRODUCT_ID}`, { name: ' renamed ' });
    expect(res.statusCode).toBe(200);
    expect(db.renameProduct).toHaveBeenCalledWith(PRODUCT_ID, 'renamed');
    expect(res.json()).toMatchObject({ name: 'renamed', isOwner: true });
  });

  it('403s a viewer, 404s a stranger, 400s a blank name', async () => {
    expect((await call(VIEWER, 'PATCH', `/api/products/${PRODUCT_ID}`, { name: 'x' })).statusCode).toBe(403);
    expect((await call(STRANGER, 'PATCH', `/api/products/${PRODUCT_ID}`, { name: 'x' })).statusCode).toBe(404);
    expect((await call(OWNER, 'PATCH', `/api/products/${PRODUCT_ID}`, { name: '' })).statusCode).toBe(400);
    expect(db.renameProduct).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/products/:id', () => {
  it('the owner deletes; its maps fall back to no product and are broadcast', async () => {
    const res = await call(OWNER, 'DELETE', `/api/products/${PRODUCT_ID}`);
    expect(res.statusCode).toBe(204);
    expect(db.updateMap).toHaveBeenCalledWith(MAP_A, { productId: null }, OWNER);
    expect(db.updateMap).toHaveBeenCalledWith(MAP_B, { productId: null }, OWNER);
    expect(db.deleteProduct).toHaveBeenCalledWith(PRODUCT_ID);
    expect(broadcastMock).toHaveBeenCalledTimes(2);
  });

  it('403s a viewer, 404s a stranger', async () => {
    expect((await call(VIEWER, 'DELETE', `/api/products/${PRODUCT_ID}`)).statusCode).toBe(403);
    expect((await call(STRANGER, 'DELETE', `/api/products/${PRODUCT_ID}`)).statusCode).toBe(404);
    expect(db.deleteProduct).not.toHaveBeenCalled();
  });
});

describe('authorizeMapProductChange — setting a map\'s product', () => {
  it('nothing asked → allowed', async () => {
    expect(await authorizeMapProductChange(VIEWER, MAP_A, {})).toBeNull();
  });

  it('needs admin on the map, for adding and removing alike', async () => {
    expect(await authorizeMapProductChange(OWNER, MAP_A, { productId: PRODUCT_ID })).toBeNull();
    expect(await authorizeMapProductChange(OWNER, MAP_A, { productId: null })).toBeNull();
    expect(await authorizeMapProductChange(VIEWER, MAP_A, { productId: null })).toMatchObject({ status: 403 });
  });

  it('a product the caller can neither own nor see a map of is a 404', async () => {
    expect(await authorizeMapProductChange(STRANGER, 'map-s', { productId: PRODUCT_ID })).toMatchObject({ status: 404 });
    expect(await authorizeMapProductChange(STRANGER, 'map-s', { productId: null })).toBeNull();
  });

  it('a non-owner who views one of the product\'s maps may not add their own map to it — 403', async () => {
    db.perms[VIEWER] = { [MAP_A]: 'view', 'map-v': 'admin' };
    expect(await authorizeMapProductChange(VIEWER, 'map-v', { productId: PRODUCT_ID })).toMatchObject({ status: 403 });
    // Taking their own map out stays a map-admin matter.
    expect(await authorizeMapProductChange(VIEWER, 'map-v', { productId: null })).toBeNull();
  });

  it('400s a productId that is neither a string nor null', async () => {
    expect(await authorizeMapProductChange(OWNER, MAP_A, { productId: 5 })).toMatchObject({ status: 400 });
  });
});
