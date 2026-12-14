/**
 * GET /api/products/:id/overview (Products 2/7) — the real routes, DB stubbed,
 * the forecast computed for real (lib/mapForecast, velocity unmeasured).
 * Pins: one row per map the reader can view, a combined line summed per
 * effort unit, worst-map health, the at-risk leaves with their map — and a
 * map the reader can't view is neither listed nor counted.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { ProductOverview } from '@mindblown/core';

const OWNER = 'owner-user';
const VIEWER = 'viewer-user';
const STRANGER = 'stranger-user';
const PRODUCT_ID = '11111111-2222-4333-8444-555555555555';
const ALPHA = 'map-alpha';
const BETA = 'map-beta';

const productRow = () => ({ id: PRODUCT_ID, workspaceId: 'ws-1', name: 'Sonar', ownerId: OWNER, createdAt: '2026-12-12T00:00:00.000Z' });
const mapRow = (id: string, name: string, effortUnit: 'days' | 'hours') => ({
  id, name, productId: PRODUCT_ID, rootNodeId: `${id}-root`, healthThreshold: 0.2, archivedAt: null, effortUnit, workerCount: 1, statusWorkflow: [],
});
const node = (id: string, over: Record<string, unknown> = {}) => ({
  id, text: id, parentId: null, childrenIds: [] as string[], dependencies: [], effortEstimate: null, percentComplete: 0,
  dueDate: null, startDate: null, blockedReason: null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...over,
});

// Alpha (days): one leaf overdue at 50 %, one blocked, one done.
// Beta (hours): one open leaf — the map the viewer can't see.
const MAPS: Record<string, { map: ReturnType<typeof mapRow>; nodes: ReturnType<typeof node>[] }> = {
  [ALPHA]: {
    map: mapRow(ALPHA, 'Alpha', 'days'),
    nodes: [
      node(`${ALPHA}-root`, { childrenIds: ['a-late', 'a-blocked', 'a-done'] }),
      node('a-late', { text: 'Late leaf', parentId: `${ALPHA}-root`, effortEstimate: 4, percentComplete: 50, dueDate: '2020-01-01' }),
      node('a-blocked', { text: 'Blocked leaf', parentId: `${ALPHA}-root`, effortEstimate: 2, blockedReason: 'waiting on legal' }),
      node('a-done', { parentId: `${ALPHA}-root`, effortEstimate: 3, percentComplete: 100 }),
    ],
  },
  [BETA]: {
    map: mapRow(BETA, 'Beta', 'hours'),
    nodes: [node(`${BETA}-root`, { childrenIds: ['b-open'] }), node('b-open', { parentId: `${BETA}-root`, effortEstimate: 8 })],
  },
};

const db = vi.hoisted(() => ({
  getProduct: vi.fn(),
  visible: {} as Record<string, string[]>,
  openAsks: {} as Record<string, number>,
}));

vi.mock('../../db/products.js', () => ({
  isProductId: () => true,
  getProduct: (...a: unknown[]) => db.getProduct(...a),
}));
vi.mock('../../db/maps.js', () => ({
  listMapsForUser: async (userId: string) => (db.visible[userId] ?? []).map((id) => MAPS[id].map),
  getMap: async (id: string) => MAPS[id] ?? null,
}));
vi.mock('../../db/permissions.js', () => ({ getPermission: async () => null, hasPermission: () => false }));
vi.mock('../../db/fleets.js', () => ({ isFleetUser: async () => false }));
vi.mock('../../db/versions.js', () => ({ getVersion: async () => null }));
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
vi.mock('../../lib/velocityMeasure.js', () => ({
  measureMapVelocity: async () => {
    throw new Error('no history in this test');
  },
}));
const mapInbox = vi.hoisted(() => vi.fn());
vi.mock('../../services/asksInbox.js', () => ({ mapInbox: (...a: unknown[]) => mapInbox(...a) }));

import { productRoutes } from '../products.js';

async function get(userId: string | null, url = `/api/products/${PRODUCT_ID}/overview`) {
  const app: FastifyInstance = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    if (userId) req.userId = userId;
  });
  await app.register(productRoutes);
  const res = await app.inject({ method: 'GET', url });
  await app.close();
  return res;
}

beforeEach(() => {
  db.getProduct.mockReset();
  db.getProduct.mockResolvedValue(productRow());
  db.visible = { [OWNER]: [ALPHA, BETA], [VIEWER]: [ALPHA], [STRANGER]: [] };
  db.openAsks = { [ALPHA]: 2, [BETA]: 1 };
  mapInbox.mockReset();
  mapInbox.mockImplementation(async (_userId: string, mapId: string) => ({ items: Array.from({ length: db.openAsks[mapId] ?? 0 }) }));
});

describe('GET /api/products/:id/overview', () => {
  it('401 without a user, 404 for a reader who sees none of its maps', async () => {
    expect((await get(null)).statusCode).toBe(401);
    const res = await get(STRANGER);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('PRODUCT_NOT_FOUND');
  });

  it('two maps: a row each and a combined line — effort summed per unit, finish = latest, health = worst', async () => {
    const res = await get(OWNER);
    expect(res.statusCode).toBe(200);
    const o = res.json() as ProductOverview;
    expect(o.product).toMatchObject({ id: PRODUCT_ID, name: 'Sonar', isOwner: true });
    expect(o.maps.map((m) => m.name)).toEqual(['Alpha', 'Beta']);

    const [alpha, beta] = o.maps;
    expect(alpha).toMatchObject({ effortUnit: 'days', remainingEffort: 4, healthSignal: 'behind', openAsks: 2, blocked: 1, openLeaves: 2 });
    expect(beta).toMatchObject({ effortUnit: 'hours', remainingEffort: 8, healthSignal: 'on_track', openAsks: 1, blocked: 0, openLeaves: 1 });
    expect(alpha.forecastFinish).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(beta.forecastFinish).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // Days are never added to hours.
    expect(o.combined.remainingByUnit).toEqual({ days: 4, hours: 8 });
    expect(o.combined.forecastFinish).toBe([alpha.forecastFinish!, beta.forecastFinish!].sort()[1]);
    expect(o.combined).toMatchObject({ healthSignal: 'behind', onTrackMaps: 1, openAsks: 3, blocked: 1, unforecastMaps: 0 });

    // The overdue leaf is the risk, named with its map; the done leaf isn't.
    expect(o.risks).toEqual([
      expect.objectContaining({ mapId: ALPHA, mapName: 'Alpha', nodeId: 'a-late', text: 'Late leaf', healthSignal: 'behind', percentComplete: 50 }),
    ]);
    expect(o.riskCount).toBe(1);
  });

  it('a map the reader cannot view is absent and does not change the combined numbers', async () => {
    const o = (await get(VIEWER)).json() as ProductOverview;
    expect(o.product.isOwner).toBe(false);
    expect(o.maps.map((m) => m.id)).toEqual([ALPHA]);
    expect(o.combined.remainingByUnit).toEqual({ days: 4 });
    expect(o.combined.forecastFinish).toBe(o.maps[0].forecastFinish);
    expect(o.combined).toMatchObject({ openAsks: 2, blocked: 1, onTrackMaps: 0 });
    expect(mapInbox).not.toHaveBeenCalledWith(VIEWER, BETA, expect.anything());
  });

  it('caps the risk list at 10, earliest due first, and still counts them all', async () => {
    const leaves = Array.from({ length: 12 }, (_, i) =>
      node(`r${i}`, { parentId: `${BETA}-root`, effortEstimate: 1, dueDate: `2021-01-${String(12 - i).padStart(2, '0')}` }),
    );
    const saved = MAPS[BETA];
    MAPS[BETA] = { map: saved.map, nodes: [node(`${BETA}-root`, { childrenIds: leaves.map((l) => l.id) }), ...leaves] };
    try {
      const o = (await get(OWNER)).json() as ProductOverview;
      expect(o.risks).toHaveLength(10);
      expect(o.riskCount).toBe(13);
      // Alpha's leaf is due 2020 — the oldest overdue leads, across maps.
      expect(o.risks[0]).toMatchObject({ nodeId: 'a-late', mapName: 'Alpha' });
      expect(o.risks[1]).toMatchObject({ nodeId: 'r11', mapName: 'Beta', dueDate: '2021-01-01' });
    } finally {
      MAPS[BETA] = saved;
    }
  });
});
