/**
 * Merge risk setting (#740) through PUT /api/maps/:id: the route calls the
 * gate (services/mergeRiskPolicy `authorizeMergeRiskChange` — its rules are
 * tested on PGlite in services/__tests__/mergeRisk.pglite.test.ts) before
 * anything is written, maps a refusal to its status, and writes the
 * policy the gate normalized.
 *
 * Mock pattern: maps-trust-policy.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const updateMapMock = vi.fn();
const broadcastMock = vi.fn();
const authorizeMock = vi.fn();
let permission: 'view' | 'edit' | 'admin' = 'admin';

vi.mock('../../db/maps.js', () => ({
  updateMap: (...args: unknown[]) => updateMapMock(...args),
  getMap: vi.fn(),
  listMapsForUser: async () => [],
  createBaseline: vi.fn(),
  deleteMap: vi.fn(),
  createMap: vi.fn(),
}));
vi.mock('../../db/permissions.js', () => {
  const rank = { view: 1, edit: 2, admin: 3 } as const;
  return {
    getPermission: async () => permission,
    hasPermission: (actual: keyof typeof rank | null, required: keyof typeof rank) =>
      actual !== null && rank[actual] >= rank[required],
  };
});
vi.mock('../../services/mergeRiskPolicy.js', () => ({
  authorizeMergeRiskChange: (...args: unknown[]) => authorizeMock(...args),
}));
vi.mock('../../ws.js', () => ({ broadcast: (...args: unknown[]) => broadcastMock(...args) }));
vi.mock('../../db/versions.js', () => ({}));
vi.mock('../../db/cycles.js', () => ({}));
vi.mock('../../db/connection.js', () => ({ db: {} }));
vi.mock('../../lib/releaseForecast.js', () => ({ computeReleaseForecast: vi.fn() }));
vi.mock('../../lib/releaseSnapshots.js', () => ({ snapshotReleaseForecastForMap: vi.fn() }));
vi.mock('../../lib/calendarIcs.js', () => ({
  buildCalendarIcs: vi.fn(),
  calendarTokenFor: vi.fn(),
  verifyCalendarToken: vi.fn(),
  CALENDAR_VIEWS: [],
}));

import { mapRoutes } from '../maps.js';

const MAP_ID = 'mmmm-mmmm-mmmm-mmmm';

async function buildApp(auth: { authSource: 'jwt' | 'api-key'; actor?: 'person' | 'agent' } = { authSource: 'jwt', actor: 'person' }): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    req.userId = 'uuuu';
    req.authSource = auth.authSource;
    req.actor = auth.actor;
  });
  await app.register(mapRoutes);
  return app;
}

beforeEach(() => {
  permission = 'admin';
  updateMapMock.mockReset().mockResolvedValue({ id: MAP_ID, name: 'M' });
  broadcastMock.mockReset();
  authorizeMock.mockReset().mockImplementation(async (_u: string, _m: string, fields: { mergeRisk?: unknown }) => {
    if (fields.mergeRisk !== undefined && fields.mergeRisk !== null) fields.mergeRisk = { approvalAt: 'high', highPaths: [], safePaths: [], ...(fields.mergeRisk as object) };
    return null;
  });
});

describe('PUT /api/maps/:id — mergeRisk (#740)', () => {
  it('asks the gate with the user and map, then writes the normalized policy', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}`, payload: { mergeRisk: { approvalAt: 'low' } } });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(authorizeMock).toHaveBeenCalledWith('uuuu', MAP_ID, expect.objectContaining({ mergeRisk: expect.anything() }), { webSession: true });
    expect(updateMapMock).toHaveBeenCalledWith(MAP_ID, { mergeRisk: { approvalAt: 'low', highPaths: [], safePaths: [] } }, 'uuuu');
  });

  it('a refusal keeps its status and writes nothing — the rest of the update neither', async () => {
    authorizeMock.mockResolvedValueOnce({ status: 403, code: 'FORBIDDEN', message: 'A fleet key cannot change when its PRs need a person' });
    const app = await buildApp();
    const res = await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}`, payload: { name: 'X', mergeRisk: { approvalAt: 'safe' } } });
    await app.close();
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
    expect(updateMapMock).not.toHaveBeenCalled();
  });

  it('tells the gate whether this is a person in the browser (switching additive DB merges on needs one)', async () => {
    for (const [auth, webSession] of [
      [{ authSource: 'jwt', actor: 'person' }, true],
      [{ authSource: 'api-key' }, false],
      [{ authSource: 'jwt', actor: 'agent' }, false],
    ] as const) {
      authorizeMock.mockClear();
      const app = await buildApp(auth);
      await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}`, payload: { mergeRisk: { additiveDbMayMerge: true } } });
      await app.close();
      expect(authorizeMock, JSON.stringify(auth)).toHaveBeenCalledWith('uuuu', MAP_ID, expect.anything(), { webSession });
    }
  });

  it('a validation error is a 400', async () => {
    authorizeMock.mockResolvedValueOnce({ status: 400, code: 'VALIDATION_ERROR', message: 'mergeRisk.approvalAt must be "safe", "low" or "high"' });
    const app = await buildApp();
    const res = await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}`, payload: { mergeRisk: { approvalAt: 'never' } } });
    await app.close();
    expect(res.statusCode).toBe(400);
    expect(updateMapMock).not.toHaveBeenCalled();
  });
});
