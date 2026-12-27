/**
 * Asks inbox routes — the contract the orchestrator pushes against and the
 * Questions section (Fleet tab) / MCP tools read and answer through. DB + service stubbed;
 * what matters here: auth (edit for push/answer, view for read), the
 * document shape check, the map_id mismatch refusal, the asks:updated
 * broadcast, and the answer fan-out (node:updated + GitHub sync).
 *
 * Keyed by fleet since #479: the map routes forward to the map's fleet
 * (409 without one); the fleet routes take a fleet-wide collector's push,
 * scope the read to the maps the reader can view, and resolve an answer
 * to one row.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const FLEET = 'ffff-ffff';
const MAP_ID = 'mmmm-mmmm';
const OTHER = 'oooo-oooo';
const LONE = 'llll-llll';

const replaceAsksMock = vi.fn();
const listAsksMock = vi.fn(async () => []);
const findAsksMock = vi.fn(async () => [] as unknown[]);
const getPushMetaMock = vi.fn(async () => null);
const clearWorkerPendingMock = vi.fn(async () => 1);
const clearDeferralMock = vi.fn(async (..._a: unknown[]) => {});
const answerAskMock = vi.fn();
const syncMock = vi.fn(async () => {});
const broadcastMock = vi.fn();
const forgetAnsweredMock = vi.fn(async (..._a: unknown[]) => {});
const emitOpenedMock = vi.fn(async (..._a: unknown[]) => {});
const openDerivedAsksMock = vi.fn(async (..._a: unknown[]) => [] as unknown[]);
const state = vi.hoisted(() => ({
  perm: {} as Record<string, string | null>,
  view: null as unknown,
}));

vi.mock('../../db/asks.js', () => ({
  replaceAsks: (...a: unknown[]) => replaceAsksMock(...a),
  listAsks: (...a: unknown[]) => listAsksMock(...(a as [])),
  findAsks: (...a: unknown[]) => findAsksMock(...(a as [])),
  getPushMeta: (...a: unknown[]) => getPushMetaMock(...(a as [])),
  clearWorkerPending: (...a: unknown[]) => clearWorkerPendingMock(...(a as [])),
  clearDeferral: (...a: unknown[]) => clearDeferralMock(...a),
}));
vi.mock('../../db/answerer.js', () => ({ userAnswerer: async () => 'Dan' }));
vi.mock('../../db/fleet.js', () => ({}));
vi.mock('../../db/fleets.js', () => ({
  getMapFleetId: async (id: string) => (id === LONE ? null : FLEET),
  listFleetMaps: async () => [{ id: MAP_ID }, { id: OTHER }],
}));
vi.mock('../../services/fleets.js', () => ({ getFleetForUser: async () => state.view }));
// Products 3/7: the product's viewable maps — OTHER's product is 'pB'; anything else is unreadable.
vi.mock('../../services/products.js', () => ({
  productMapIds: async (_u: string, productId: string) =>
    productId === 'pB' ? new Set(['oooo-oooo']) : { status: 404, code: 'PRODUCT_NOT_FOUND', message: `Product ${productId} not found` },
}));
vi.mock('../../db/permissions.js', () => ({
  getPermission: async (mapId: string) => state.perm[mapId] ?? null,
  hasPermission: (actual: string | null, required: string) => {
    const rank: Record<string, number> = { view: 1, edit: 2, admin: 3 };
    return actual != null && rank[actual] >= rank[required];
  },
}));
vi.mock('../../services/asks.js', async () => {
  const real = await vi.importActual<typeof import('../../services/asks.js')>('../../services/asks.js');
  return { ...real, answerAsk: (...a: unknown[]) => answerAskMock(...a) };
});
vi.mock('../../services/derivedAsks.js', () => ({ openDerivedAsks: (...a: unknown[]) => openDerivedAsksMock(...a) }));
vi.mock('../../db/nodes.js', () => ({ getNodeMapId: async (id: string) => (id === 'stuck-node' ? OTHER : null), getNode: async () => null }));
// Onboarding 3/6: the routes store, in memory — services/askRouting runs for real on top of it.
type Route = { mapId: string; askId: string; userId: string | null; userName: string | null; anyone: boolean; whoKnows: string | null; urgent: boolean; source: string; routedBy: string | null; routedAt: string; notifiedAt: string | null };
const routing = vi.hoisted(() => ({
  routes: new Map<string, unknown>(),
  members: [] as Array<{ userId: string; name: string; email: string; answererName?: string | null; permission: string }>,
  signals: [] as Array<{ userId: string; kind: string }>,
  users: {} as Record<string, { name: string; email: string; kind: string }>,
  owner: 'u1',
}));
vi.mock('../../db/askRoutes.js', () => {
  const k = (m: string, a: string) => `${m}|${a}`;
  const make = (i: { mapId: string; askId: string; userId: string | null; whoKnows: string | null; urgent: boolean; source: string; routedBy: string | null }, notifiedAt: string | null = null) => ({
    ...i,
    userName: i.userId ? (routing.users[i.userId]?.name ?? null) : null,
    anyone: i.userId === null,
    routedAt: '2026-12-03T08:00:00.000Z',
    notifiedAt,
  });
  return {
    setRoute: async (i: Route) => {
      routing.routes.set(k(i.mapId, i.askId), make(i));
      return routing.routes.get(k(i.mapId, i.askId));
    },
    setRouteIfAbsent: async (i: Route) => {
      if (routing.routes.has(k(i.mapId, i.askId))) return null;
      routing.routes.set(k(i.mapId, i.askId), make(i));
      return routing.routes.get(k(i.mapId, i.askId));
    },
    getRoute: async (m: string, a: string) => routing.routes.get(k(m, a)) ?? null,
    clearRoute: async (m: string, a: string) => routing.routes.delete(k(m, a)),
    listRoutes: async (mapIds: string[]) => [...routing.routes.values()].filter((r) => mapIds.includes((r as Route).mapId)),
    listMapMembers: async () => routing.members,
    attributionSignals: async (ids: string[]) => (ids.length > 0 ? routing.signals : []),
    areaNodeIds: async (_m: string, id: string) => [id],
    proposalNodesOnDoc: async () => [],
    markNotified: async (m: string, a: string) => {
      const r = routing.routes.get(k(m, a)) as Route | undefined;
      if (!r || r.notifiedAt) return false;
      r.notifiedAt = 'now';
      return true;
    },
    unmarkNotified: async (m: string, a: string) => {
      const r = routing.routes.get(k(m, a)) as Route | undefined;
      if (r) r.notifiedAt = null;
    },
    getMapOwner: async () => ({ ownerId: routing.owner, name: 'Navy' }),
    getUserBrief: async (id: string) => routing.users[id] ?? null,
  };
});
// Nobody has said what they know about (People page, Onboarding 6/6): attribution alone suggests.
vi.mock('../../db/people.js', () => ({ listProfiles: async () => [] }));
const sendEmailMock = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => ({ ok: true })));
vi.mock('../../lib/email.js', () => ({ emailConfigured: () => true, sendEmail: sendEmailMock, escapeHtml: (s: string) => s }));
vi.mock('../nodes.js', () => ({ syncNodeToGitHub: (...a: unknown[]) => syncMock(...(a as [])) }));
vi.mock('../../services/webhooks.js', () => ({
  emitOpenedAsks: (...a: unknown[]) => emitOpenedMock(...a),
  forgetAnswered: (...a: unknown[]) => forgetAnsweredMock(...a),
}));
vi.mock('../../ws.js', () => ({ broadcast: (...a: unknown[]) => broadcastMock(...a) }));
const replacedMocks = vi.hoisted(() => ({ channel: vi.fn(async () => {}), dms: vi.fn(async () => 1) }));
vi.mock('../../services/slackChannel.js', () => ({ slackChannelAnswered: replacedMocks.channel }));
vi.mock('../../services/slack.js', () => ({ slackDmsReplaced: replacedMocks.dms, slackAskRefresh: vi.fn(async () => 0) }));
const checks = vi.hoisted(() => ({ recommendAsk: vi.fn(), clearAskCheck: vi.fn(async (..._a: unknown[]) => true) }));
vi.mock('../../services/recommendAsk.js', async (orig) => ({ ...(await orig<typeof import('../../services/recommendAsk.js')>()), ...checks }));
vi.mock('../../db/askChecks.js', () => ({ listAskChecks: async () => [], listAskRechecks: async () => [] }));

import { asksRoutes } from '../asks.js';

let userId: string | undefined = 'u1';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    Object.assign(req, { userId });
  });
  await app.register(asksRoutes);
  return app;
}

const doc = {
  meta: { generated_at: '2026-09-03T08:00:00', tick: '20260903T0800Z', map_id: MAP_ID, counts: { total: 1 } },
  items: [{ id: '#6823', ticket: 6823, question: 'skip or keep?', answerer: 'Dan', hint: 'decision', unblocks: { node_id: 'n1' } }],
};

/** A reader of MAP_ID only — OTHER is hidden, so fleet-level asks and fleet-wide counts are too. */
const partialView = { id: FLEET, isOwner: false, hiddenMapCount: 1, maps: [{ id: MAP_ID, name: 'Alpha' }] };
const fullView = { id: FLEET, isOwner: false, hiddenMapCount: 0, maps: [{ id: MAP_ID, name: 'Alpha' }, { id: OTHER, name: 'Beta' }] };

beforeEach(() => {
  vi.clearAllMocks();
  routing.routes.clear();
  routing.signals = [];
  routing.owner = 'u1';
  routing.users = { u1: { name: 'Dan Haas', email: 'dan@example.com', kind: 'person' }, v1: { name: 'Vera Viewer', email: 'vera@example.com', kind: 'person' }, v2: { name: 'Otto Other', email: 'otto@example.com', kind: 'person' } };
  routing.members = [
    { userId: 'u1', name: 'Dan Haas', email: 'dan@example.com', answererName: 'Dan', permission: 'admin' },
    { userId: 'v1', name: 'Vera Viewer', email: 'vera@example.com', permission: 'view' },
    { userId: 'v2', name: 'Otto Other', email: 'otto@example.com', permission: 'view' },
  ];
  state.perm = { [MAP_ID]: 'edit', [OTHER]: 'edit', [LONE]: 'edit' };
  state.view = fullView;
  userId = 'u1';
  replaceAsksMock.mockResolvedValue({ pushedAt: '2026-09-03T08:01:00.000Z', received: 1, removed: 0, kept: 0, opened: [], replaced: [] });
});

describe('PUT /api/maps/:id/asks', () => {
  it('an older ask a newer one replaced: its Slack channel post and DMs are told, the response names it', async () => {
    const oldRow = { ask: { id: 'q-old', question: 'Old?' }, mapId: MAP_ID, status: 'answered', answeredBy: 'MindBlown', answer: { action: 'obsolete', by: 'MindBlown', decision: 'Replaced by a newer question — 2026-09-03', replacedBy: 'q1' } };
    replaceAsksMock.mockResolvedValueOnce({ pushedAt: 'p', received: 2, removed: 0, kept: 0, opened: [], replaced: [{ mapId: MAP_ID, askId: 'q-old', row: oldRow }] });
    const app = await buildApp();
    const res = await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks`, payload: doc });
    await app.close();
    expect(JSON.parse(res.body).replaced).toEqual(['q-old']);
    await vi.waitFor(() => expect(replacedMocks.dms).toHaveBeenCalledWith(FLEET, MAP_ID, 'q-old'));
    expect(replacedMocks.channel).toHaveBeenCalledWith(MAP_ID, 'q-old', oldRow);
    expect(forgetAnsweredMock).toHaveBeenCalledWith(MAP_ID, 'q-old');
  });

  it('stores the collector document on the map\'s fleet, every item on this map, and broadcasts', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks`, payload: doc });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ pushedAt: '2026-09-03T08:01:00.000Z', received: 1, removed: 0, kept: 0, replaced: [], fleetId: FLEET });
    expect(replaceAsksMock).toHaveBeenCalledWith(
      FLEET,
      MAP_ID,
      [{ ask: expect.objectContaining({ id: '#6823', ticket: 6823, unblocks: expect.objectContaining({ node_id: 'n1' }) }), mapId: MAP_ID }],
      doc.meta,
    );
    expect(broadcastMock).toHaveBeenCalledWith(MAP_ID, expect.objectContaining({ type: 'asks:updated', kind: 'push' }));
    await app.close();
  });

  it('refuses a document for another map, a malformed body, and a viewer', async () => {
    const app = await buildApp();
    let res = await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks`, payload: { ...doc, meta: { map_id: 'other' } } });
    expect(res.statusCode).toBe(400);
    res = await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks`, payload: { meta: {} } });
    expect(res.statusCode).toBe(400);
    state.perm[MAP_ID] = 'view';
    res = await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks`, payload: doc });
    expect(res.statusCode).toBe(403);
    userId = undefined;
    res = await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks`, payload: doc });
    expect(res.statusCode).toBe(401);
    expect(replaceAsksMock).not.toHaveBeenCalled();
    await app.close();
  });

  it('a map without a fleet gets 409 with a hint', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'PUT', url: `/api/maps/${LONE}/asks`, payload: { ...doc, meta: {} } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('NO_FLEET');
    expect(replaceAsksMock).not.toHaveBeenCalled();
    await app.close();
  });
});

describe('GET /api/maps/:id/asks', () => {
  it('defaults to open, reads this map of the fleet, returns counts + push meta', async () => {
    state.perm[MAP_ID] = 'view';
    getPushMetaMock.mockResolvedValueOnce({ pushedAt: '2026-09-03T08:01:00.000Z', meta: { tick: 't' }, fleetWide: false } as never);
    listAsksMock.mockResolvedValueOnce([
      { ask: { ...doc.items[0], answerer: 'Rita', hint: 'decision', priority: null, idle_hours: 1, sources: [], options: [], unblocks: {} }, status: 'open' },
    ] as never);
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP_ID}/asks?answerer=Rita&limit=5` });
    expect(res.statusCode).toBe(200);
    expect(listAsksMock).toHaveBeenCalledWith({ fleetId: FLEET, mapId: MAP_ID }, { status: 'open', hint: undefined, answerer: 'Rita', since: undefined, limit: 5 });
    const body = JSON.parse(res.body);
    expect(body.counts).toEqual({ total: 1, notYet: 0, byAnswerer: { Rita: 1 }, byHint: { decision: 1 }, byStatus: { open: 1 } });
    expect(body.pushedAt).toBe('2026-09-03T08:01:00.000Z');
    expect(body.meta).toEqual({ tick: 't' });
    await app.close();
  });

  it('cuts a fleet-wide push\'s meta to its time for a reader who can\'t view every map', async () => {
    state.view = partialView;
    getPushMetaMock.mockResolvedValueOnce({ pushedAt: 'p', meta: { generated_at: 'g', tick: 't', counts: { total: 9, by_answerer: { Dan: 9 } } }, fleetWide: true } as never);
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP_ID}/asks` });
    expect(res.json().meta).toEqual({ generated_at: 'g', tick: 't' });
    await app.close();
  });

  it('?notYet=1 also reads the steps not due yet: outside the counts, another map\'s ticket named only to who may view it (Delegate 2/3)', async () => {
    state.perm[MAP_ID] = 'view';
    const step = (id: string, waitingFor: unknown) => ({
      ask: { id, question: 'Next step: confirm', answerer: 'Dan', hint: 'ops-task', options: ['Done'], unblocks: { node_id: id.slice(5) }, waitingFor },
      mapId: MAP_ID, status: 'open', pushedAt: 'p', firstSeenAt: 'f',
    });
    openDerivedAsksMock.mockResolvedValue([
      step('step-b', [{ nodeId: 'a', title: 'Lab check A', mapId: null }]),
      step('step-c', [{ nodeId: 'x', title: 'Secret map ticket', mapId: 'hidden-map' }]),
      step('step-d', undefined),
    ]);
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP_ID}/asks?notYet=1` });
    const plain = await app.inject({ method: 'GET', url: `/api/maps/${MAP_ID}/asks` });
    await app.close();
    openDerivedAsksMock.mockResolvedValue([]);
    expect(openDerivedAsksMock.mock.calls[0][3]).toEqual({ notYet: true });
    expect(openDerivedAsksMock.mock.calls[1][3]).toEqual({ notYet: undefined });
    expect(plain.statusCode).toBe(200);
    const body = res.json();
    expect(body.counts).toMatchObject({ total: 1, notYet: 2 });
    const waits = Object.fromEntries(body.items.map((r: { ask: { id: string; waitingFor?: unknown } }) => [r.ask.id, r.ask.waitingFor]));
    expect(waits['step-b']).toEqual([{ nodeId: 'a', title: 'Lab check A', mapId: null }]);
    expect(waits['step-c']).toEqual([{ nodeId: 'x', title: null, mapId: null }]);
  });

  it('is empty for a map without a fleet, and rejects an unknown status', async () => {
    const app = await buildApp();
    const lone = await app.inject({ method: 'GET', url: `/api/maps/${LONE}/asks` });
    expect(lone.json()).toMatchObject({ items: [], pushedAt: null });
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP_ID}/asks?status=bogus` });
    expect(res.statusCode).toBe(400);
    await app.close();
  });
});

describe('POST /api/maps/:id/asks/:askId/answer', () => {
  it('runs the service with the row key and fans out node:updated + GitHub sync + asks:updated', async () => {
    const node = { id: 'n1', mapId: MAP_ID, status: 'todo' };
    answerAskMock.mockResolvedValueOnce({
      row: { ask: doc.items[0], status: 'answered', writes: [] },
      plan: { github: null, node: null, worker: null, skip: null },
      ok: true,
      node,
      changedFields: ['blockedReason', 'description', 'tags', 'status'],
    });
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: `/api/maps/${MAP_ID}/asks/${encodeURIComponent('#6823')}/answer`, payload: { action: 'answered', decision: 'skip' } });
    expect(res.statusCode).toBe(200);
    expect(answerAskMock).toHaveBeenCalledWith({ fleetId: FLEET, mapId: MAP_ID, askId: '#6823' }, { action: 'answered', decision: 'skip' }, 'u1');
    expect(broadcastMock).toHaveBeenCalledWith(MAP_ID, expect.objectContaining({ type: 'node:updated', nodeId: 'n1' }));
    expect(broadcastMock).toHaveBeenCalledWith(MAP_ID, expect.objectContaining({ type: 'asks:updated', kind: 'answer', askId: '#6823', status: 'answered' }));
    expect(syncMock).toHaveBeenCalledWith(node, ['blockedReason', 'description', 'tags', 'status'], 'ask #6823'); // a failed sync logs the ask
    // Answered: the webhook ledger forgets the ask, so a re-opened one is news again.
    expect(forgetAnsweredMock).toHaveBeenCalledWith(MAP_ID, '#6823');
    expect(JSON.parse(res.body)).toMatchObject({ ok: true, node: { id: 'n1', status: 'todo' } });
    await app.close();
  });

  it('turns the service\'s validation and not-found errors into 400 / 404', async () => {
    const { AskValidationError, AskNotFoundError } = await import('../../services/asks.js');
    const app = await buildApp();
    answerAskMock.mockRejectedValueOnce(new AskValidationError('answered needs a decision'));
    let res = await app.inject({ method: 'POST', url: `/api/maps/${MAP_ID}/asks/x/answer`, payload: { action: 'answered' } });
    expect(res.statusCode).toBe(400);
    answerAskMock.mockRejectedValueOnce(new AskNotFoundError('x'));
    res = await app.inject({ method: 'POST', url: `/api/maps/${MAP_ID}/asks/x/answer`, payload: { action: 'later' } });
    expect(res.statusCode).toBe(404);
    state.perm[MAP_ID] = 'view';
    res = await app.inject({ method: 'POST', url: `/api/maps/${MAP_ID}/asks/x/answer`, payload: { action: 'later' } });
    expect(res.statusCode).toBe(403);
    await app.close();
  });
});

describe('POST /api/maps/:id/asks/:askId/answer — obsolete', () => {
  it('hands action obsolete to the service with the answerer\'s name and fans out like any answer', async () => {
    const node = { id: 'n1', mapId: MAP_ID, status: 'blocked' };
    answerAskMock.mockResolvedValueOnce({
      row: { ask: doc.items[0], status: 'answered', answer: { action: 'obsolete', by: 'Dan' }, answeredBy: 'Dan', writes: [] },
      plan: { github: null, node: { nodeId: 'n1', requeue: false, why: 'obsolete' }, worker: null, skip: null },
      ok: true,
      node,
      changedFields: ['blockedReason', 'description', 'tags'],
    });
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: `/api/maps/${MAP_ID}/asks/${encodeURIComponent('#6823')}/answer`, payload: { action: 'obsolete', by: 'Dan' } });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(answerAskMock).toHaveBeenCalledWith({ fleetId: FLEET, mapId: MAP_ID, askId: '#6823' }, { action: 'obsolete', by: 'Dan' }, 'u1');
    expect(syncMock).toHaveBeenCalledWith(node, ['blockedReason', 'description', 'tags'], 'ask #6823');
    expect(broadcastMock).toHaveBeenCalledWith(MAP_ID, expect.objectContaining({ type: 'asks:updated', kind: 'answer', askId: '#6823', status: 'answered' }));
    // The node keeps its status: nothing requeued.
    expect(JSON.parse(res.body)).toMatchObject({ ok: true, node: { id: 'n1', status: 'blocked' } });
  });

  it('an unknown action is a 400 from the real validation', async () => {
    const { validateAnswer } = await vi.importActual<typeof import('../../services/asks.js')>('../../services/asks.js');
    answerAskMock.mockImplementationOnce(async (_k: unknown, input: never) => validateAnswer(input));
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: `/api/maps/${MAP_ID}/asks/x/answer`, payload: { action: 'stale' } });
    await app.close();
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error.message).toContain('obsolete');
  });
});

describe('POST /api/maps/:id/asks/worker-ack', () => {
  it('clears the worker flag for the given ids on this map of the fleet', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: `/api/maps/${MAP_ID}/asks/worker-ack`, payload: { askIds: ['#6823', 7] } });
    expect(res.statusCode).toBe(200);
    expect(clearWorkerPendingMock).toHaveBeenCalledWith(FLEET, MAP_ID, ['#6823']);
    expect(JSON.parse(res.body)).toEqual({ cleared: 1 });
    await app.close();
  });
});

describe('fleet routes (#479)', () => {
  const fleetDoc = {
    meta: { tick: 't' },
    items: [
      { id: '#1', question: 'A?', map_id: MAP_ID },
      { id: '#1', question: 'B?', map_id: OTHER },
      { id: 'fleet:budget', question: 'More hosts?' },
    ],
  };

  it('a fleet-wide push stores each item on its own map (none = fleet-level) and broadcasts to every map', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'PUT', url: `/api/fleets/${FLEET}/asks`, payload: fleetDoc });
    expect(res.statusCode).toBe(200);
    const [fleetId, mapId, items] = replaceAsksMock.mock.calls[0] as [string, null, Array<{ ask: { id: string }; mapId: string | null }>];
    expect([fleetId, mapId]).toEqual([FLEET, null]);
    expect(items.map((i) => [i.ask.id, i.mapId])).toEqual([['#1', MAP_ID], ['#1', OTHER], ['fleet:budget', null]]);
    expect(broadcastMock).toHaveBeenCalledWith(OTHER, expect.objectContaining({ type: 'asks:updated', kind: 'push' }));
    await app.close();
  });

  it('a fleet push needs edit on every map, and refuses items for maps outside the fleet', async () => {
    const app = await buildApp();
    const stray = await app.inject({ method: 'PUT', url: `/api/fleets/${FLEET}/asks`, payload: { items: [{ id: 'x', question: 'q', map_id: LONE }] } });
    state.perm[OTHER] = 'view';
    const partial = await app.inject({ method: 'PUT', url: `/api/fleets/${FLEET}/asks`, payload: fleetDoc });
    await app.close();
    expect([stray.statusCode, partial.statusCode]).toEqual([400, 403]);
    expect(replaceAsksMock).not.toHaveBeenCalled();
  });

  it('the fleet read covers the viewable maps; fleet-level asks only for a reader of every map', async () => {
    state.view = partialView;
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/fleets/${FLEET}/asks` });
    state.view = fullView;
    await app.inject({ method: 'GET', url: `/api/fleets/${FLEET}/asks` });
    state.view = { status: 404, code: 'FLEET_NOT_FOUND', message: 'nope' };
    const hidden = await app.inject({ method: 'GET', url: `/api/fleets/${FLEET}/asks` });
    await app.close();
    expect(res.statusCode).toBe(200);
    const scopes = (listAsksMock.mock.calls as unknown as unknown[][]).map((c) => c[0]);
    expect(scopes[0]).toEqual({ fleetId: FLEET, visibleMapIds: [MAP_ID], fleetLevel: false });
    expect(scopes[1]).toEqual({ fleetId: FLEET, visibleMapIds: [MAP_ID, OTHER], fleetLevel: true });
    expect(res.json().maps).toEqual([{ id: MAP_ID, name: 'Alpha' }]);
    expect(hidden.statusCode).toBe(404);
  });

  it('?productId= cuts the fleet read to the product\'s maps — no fleet-level asks; an unreadable product is a 404', async () => {
    state.view = fullView;
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/fleets/${FLEET}/asks?productId=pB` });
    const unknown = await app.inject({ method: 'GET', url: `/api/fleets/${FLEET}/asks?productId=pX` });
    await app.close();
    expect(res.statusCode).toBe(200);
    const scopes = (listAsksMock.mock.calls as unknown as unknown[][]).map((c) => c[0]);
    expect(scopes).toEqual([{ fleetId: FLEET, visibleMapIds: [OTHER], fleetLevel: false }]);
    expect(res.json().maps).toEqual([{ id: OTHER, name: 'Beta' }]);
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error.code).toBe('PRODUCT_NOT_FOUND');
  });

  it('an answer through the fleet resolves one row, asks for mapId when the id is shared, and checks edit on its map', async () => {
    const row = (mapId: string | null) => ({ ask: { id: '#1' }, mapId, status: 'open' });
    answerAskMock.mockResolvedValue({ row: { status: 'answered' }, plan: {}, ok: true, node: null, changedFields: [] });
    const app = await buildApp();
    findAsksMock.mockResolvedValueOnce([row(MAP_ID), row(OTHER)]);
    const ambiguous = await app.inject({ method: 'POST', url: `/api/fleets/${FLEET}/asks/${encodeURIComponent('#1')}/answer`, payload: { action: 'later' } });
    findAsksMock.mockResolvedValueOnce([row(MAP_ID), row(OTHER)]);
    const picked = await app.inject({ method: 'POST', url: `/api/fleets/${FLEET}/asks/${encodeURIComponent('#1')}/answer?mapId=${OTHER}`, payload: { action: 'later' } });
    state.perm[OTHER] = 'view';
    findAsksMock.mockResolvedValueOnce([row(OTHER)]);
    const denied = await app.inject({ method: 'POST', url: `/api/fleets/${FLEET}/asks/${encodeURIComponent('#1')}/answer`, payload: { action: 'later' } });
    await app.close();
    expect(ambiguous.statusCode).toBe(409);
    expect(ambiguous.json().error.code).toBe('ASK_AMBIGUOUS');
    expect(picked.statusCode).toBe(200);
    expect(answerAskMock).toHaveBeenCalledWith({ fleetId: FLEET, mapId: OTHER, askId: '#1' }, { action: 'later' }, 'u1');
    expect(broadcastMock).toHaveBeenCalledWith(OTHER, expect.objectContaining({ type: 'asks:updated', kind: 'answer' }));
    expect(denied.statusCode).toBe(403);
  });

  it('adds MindBlown\'s own rows (stalled, steps) to an open read of the viewable maps, through the hint filter', async () => {
    const derived = [
      { ask: { id: 'stalled-stuck-node', question: 'done?', answerer: 'Dan', hint: 'decision', options: ['Done'], unblocks: { node_id: 'stuck-node' } }, mapId: OTHER, status: 'open', pushedAt: 'p', firstSeenAt: 'f' },
      { ask: { id: 'step-phone', question: 'Next step: check on a phone', answerer: 'Dan', hint: 'ops-task', options: ['Done'], unblocks: { node_id: 'phone' } }, mapId: MAP_ID, status: 'open', pushedAt: 'p', firstSeenAt: 'f' },
    ];
    openDerivedAsksMock.mockResolvedValue(derived);
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/fleets/${FLEET}/asks` });
    const steps = await app.inject({ method: 'GET', url: `/api/fleets/${FLEET}/asks?hint=ops-task` });
    const answered = await app.inject({ method: 'GET', url: `/api/fleets/${FLEET}/asks?status=answered` });
    await app.close();
    expect(openDerivedAsksMock).toHaveBeenCalledTimes(2); // not for the answered read
    expect(openDerivedAsksMock.mock.calls[0][1]).toEqual([MAP_ID, OTHER]);
    expect(res.json().items.map((r: { ask: { id: string } }) => r.ask.id).sort()).toEqual(['stalled-stuck-node', 'step-phone']);
    expect(res.json().counts.total).toBe(2);
    expect(steps.json().items.map((r: { ask: { id: string } }) => r.ask.id)).toEqual(['step-phone']);
    expect(answered.json().items).toEqual([]);
    openDerivedAsksMock.mockResolvedValue([]);
  });

  it('an answer to a derived row (not stored while open) resolves to its node\'s map', async () => {
    answerAskMock.mockResolvedValue({ row: { status: 'answered' }, plan: {}, ok: true, node: null, changedFields: [] });
    const app = await buildApp();
    const ok = await app.inject({ method: 'POST', url: `/api/fleets/${FLEET}/asks/stalled-stuck-node/answer`, payload: { action: 'answered', decision: 'Done' } });
    const step = await app.inject({ method: 'POST', url: `/api/fleets/${FLEET}/asks/step-stuck-node/answer`, payload: { action: 'answered', decision: 'Fleet can do it' } });
    const gone = await app.inject({ method: 'POST', url: `/api/fleets/${FLEET}/asks/stalled-elsewhere/answer`, payload: { action: 'answered', decision: 'Done' } });
    await app.close();
    expect(ok.statusCode).toBe(200);
    expect(answerAskMock).toHaveBeenCalledWith({ fleetId: FLEET, mapId: OTHER, askId: 'stalled-stuck-node' }, { action: 'answered', decision: 'Done' }, 'u1');
    expect(step.statusCode).toBe(200);
    expect(answerAskMock).toHaveBeenCalledWith({ fleetId: FLEET, mapId: OTHER, askId: 'step-stuck-node' }, { action: 'answered', decision: 'Fleet can do it' }, 'u1');
    expect(gone.statusCode).toBe(404);
  });

  it('a fleet-level answer needs edit on every map and tells every map', async () => {
    answerAskMock.mockResolvedValue({ row: { status: 'answered' }, plan: {}, ok: true, node: null, changedFields: [] });
    findAsksMock.mockResolvedValue([{ ask: { id: 'fleet:budget' }, mapId: null, status: 'open' }]);
    const app = await buildApp();
    const ok = await app.inject({ method: 'POST', url: `/api/fleets/${FLEET}/asks/fleet:budget/answer`, payload: { action: 'answered', decision: 'yes' } });
    state.perm[OTHER] = 'view';
    const denied = await app.inject({ method: 'POST', url: `/api/fleets/${FLEET}/asks/fleet:budget/answer`, payload: { action: 'answered', decision: 'yes' } });
    await app.close();
    expect([ok.statusCode, denied.statusCode]).toEqual([200, 403]);
    expect(answerAskMock).toHaveBeenCalledWith({ fleetId: FLEET, mapId: null, askId: 'fleet:budget' }, expect.anything(), 'u1');
    for (const m of [MAP_ID, OTHER]) expect(broadcastMock).toHaveBeenCalledWith(m, expect.objectContaining({ type: 'asks:updated' }));
  });

  it('the fleet worker-ack clears the ids across the fleet', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: `/api/fleets/${FLEET}/asks/worker-ack`, payload: { askIds: ['#1'] } });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(clearWorkerPendingMock).toHaveBeenCalledWith(FLEET, null, ['#1']);
  });
});

describe('Where we need you (Onboarding 3/6)', () => {
  const openRow = (id: string, over: Record<string, unknown> = {}) => ({
    ask: { id, ticket: 12, requirement: null, title: `Ticket ${id}`, url: 'https://forge/issues/12', sources: [], question: `Who knows ${id}?`, question_author: 'fleet', options: ['A', 'B'], answerer: 'Dan', hint: 'decision', priority: null, milestone: null, needs_version: false, idle_hours: null, unblocks: { node_id: 'n1', node_title: 'Billing', node_status: 'blocked', claimed_by: null, worker: null, pr: null, pr_state: null }, moot: false, ...over },
    mapId: MAP_ID,
    status: 'open',
    pushedAt: 'p',
    firstSeenAt: '2026-12-01T00:00:00.000Z',
    answer: null,
    answeredBy: null,
    answeredAt: null,
    writes: [],
    workerPending: false,
  });
  const answered = { row: { ask: { id: 'q1' }, status: 'answered', answeredBy: 'Vera Viewer', writes: [] }, plan: { github: null, node: null, worker: null, skip: null }, ok: true, node: null, changedFields: [] };

  beforeEach(() => {
    listAsksMock.mockResolvedValue([openRow('q1'), openRow('q2'), openRow('q3')] as never);
    answerAskMock.mockResolvedValue(answered);
  });

  it('an editor routes an ask to a view-only member by name; a reader may not route; a non-member is refused', async () => {
    const app = await buildApp();
    const ok = await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks/q1/route`, payload: { to: 'Vera Viewer' } });
    const stranger = await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks/q2/route`, payload: { to: 'nobody@example.com' } });
    const both = await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks/q2/route`, payload: { to: 'Vera Viewer', anyone: true } });
    const gone = await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks/nope/route`, payload: { userId: 'v1' } });
    state.perm[MAP_ID] = 'view';
    const reader = await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks/q2/route`, payload: { userId: 'v1' } });
    await app.close();
    expect(ok.statusCode).toBe(200);
    expect(ok.json().route).toMatchObject({ userId: 'v1', userName: 'Vera Viewer', anyone: false, source: 'member', routedBy: 'u1' });
    expect(broadcastMock).toHaveBeenCalledWith(MAP_ID, expect.objectContaining({ type: 'asks:updated', kind: 'route', askId: 'q1' }));
    expect([stranger.statusCode, both.statusCode, gone.statusCode, reader.statusCode]).toEqual([400, 400, 404, 403]);
    expect(stranger.json().error.code).toBe('NOT_A_MEMBER');
  });

  it('a step-* ask routed to a member is recorded as delegated to them; DELETE clears that; a plain question records nothing', async () => {
    listAsksMock.mockResolvedValue([openRow('step-n1'), openRow('q1')] as never);
    const app = await buildApp();
    const step = await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks/step-n1/route`, payload: { userId: 'v1' } });
    await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks/q1/route`, payload: { userId: 'v1' } });
    const back = await app.inject({ method: 'DELETE', url: `/api/maps/${MAP_ID}/asks/step-n1/route` });
    await app.close();
    expect(step.json().route).toMatchObject({ userId: 'v1', userName: 'Vera Viewer' });
    const key = { fleetId: FLEET, mapId: MAP_ID, askId: 'step-n1' };
    expect(answerAskMock.mock.calls).toEqual([[key, { action: 'delegate', by: 'Dan', delegateTo: 'Vera Viewer' }, 'u1']]);
    expect(back.json()).toEqual({ removed: true });
    expect(clearDeferralMock.mock.calls).toEqual([[key]]);
  });

  it('suggestions come from attribution, are only members, leave the asker out — and route nothing', async () => {
    routing.signals = [
      { userId: 'v2', kind: 'reporter' },
      { userId: 'v2', kind: 'commenter' },
      { userId: 'v1', kind: 'commenter' },
      { userId: 'u1', kind: 'reporter' },
      { userId: 'outsider', kind: 'reporter' },
    ];
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP_ID}/asks/q1/suggest` });
    state.perm[MAP_ID] = 'view';
    const reader = await app.inject({ method: 'GET', url: `/api/maps/${MAP_ID}/asks/q1/suggest` });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(res.json().suggestions.map((g: { userId: string }) => g.userId)).toEqual(['v2', 'v1']);
    expect(res.json().suggestions[0].why).toBe('reported a related ticket, commented here');
    expect(res.json().members).toHaveLength(3);
    expect(routing.routes.size).toBe(0);
    expect(reader.statusCode).toBe(403);
  });

  it('"Can you help?" lists asks routed to the reader and asks open to anyone — not those routed to someone else', async () => {
    const app = await buildApp();
    await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks/q1/route`, payload: { userId: 'v1' } });
    await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks/q2/route`, payload: { anyone: true, whoKnows: 'someone who ran the billing import' } });
    await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks/q3/route`, payload: { userId: 'v2' } });
    state.perm[MAP_ID] = 'view';
    userId = 'v1';
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP_ID}/asks/for-me` });
    state.perm[MAP_ID] = null;
    const stranger = await app.inject({ method: 'GET', url: `/api/maps/${MAP_ID}/asks/for-me` });
    await app.close();
    expect(res.statusCode).toBe(200);
    const items = res.json().items as Array<{ askId: string; forMe: boolean; whoKnows: string | null; context: Record<string, unknown> }>;
    expect(items.map((i) => [i.askId, i.forMe])).toEqual([['q1', true], ['q2', false]]);
    expect(items[1].whoKnows).toBe('someone who ran the billing import');
    expect(items[0].context).toMatchObject({ ticketUrl: 'https://forge/issues/12', ticketLabel: '#12', nodeId: 'n1' });
    expect(stranger.statusCode).toBe(403);
  });

  it('a reader answers an ask routed to them or open to anyone — recorded with their own name; others\' asks, later and delegate are refused', async () => {
    const app = await buildApp();
    await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks/q1/route`, payload: { userId: 'v1' } });
    await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks/q2/route`, payload: { anyone: true } });
    await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks/q3/route`, payload: { userId: 'v2' } });
    state.perm[MAP_ID] = 'view';
    userId = 'v1';
    const mine = await app.inject({ method: 'POST', url: `/api/maps/${MAP_ID}/asks/q1/answer`, payload: { action: 'answered', decision: 'Use the EU account', by: 'Dan' } });
    const anyone = await app.inject({ method: 'POST', url: `/api/maps/${MAP_ID}/asks/q2/answer`, payload: { action: 'answered', decision: 'B' } });
    const theirs = await app.inject({ method: 'POST', url: `/api/maps/${MAP_ID}/asks/q3/answer`, payload: { action: 'answered', decision: 'B' } });
    const later = await app.inject({ method: 'POST', url: `/api/maps/${MAP_ID}/asks/q1/answer`, payload: { action: 'later' } });
    const unrouted = await app.inject({ method: 'POST', url: `/api/maps/${MAP_ID}/asks/x/answer`, payload: { action: 'answered', decision: 'B' } });
    await app.close();
    expect([mine.statusCode, anyone.statusCode]).toEqual([200, 200]);
    // The same service as every answer (answer_ask semantics) — the name is theirs, not the `by` they sent.
    expect(answerAskMock).toHaveBeenCalledWith({ fleetId: FLEET, mapId: MAP_ID, askId: 'q1' }, { action: 'answered', decision: 'Use the EU account', by: 'Vera Viewer' }, 'v1');
    expect(answerAskMock).toHaveBeenCalledWith({ fleetId: FLEET, mapId: MAP_ID, askId: 'q2' }, { action: 'answered', decision: 'B', by: 'Vera Viewer' }, 'v1');
    expect(answerAskMock).toHaveBeenCalledTimes(2);
    expect([theirs.statusCode, later.statusCode, unrouted.statusCode]).toEqual([403, 403, 403]);
  });

  it('a reader may mark an ask routed to them obsolete — it is an answer, not a deferral', async () => {
    const app = await buildApp();
    await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks/q1/route`, payload: { userId: 'v1' } });
    state.perm[MAP_ID] = 'view';
    userId = 'v1';
    const res = await app.inject({ method: 'POST', url: `/api/maps/${MAP_ID}/asks/q1/answer`, payload: { action: 'obsolete' } });
    const theirs = await app.inject({ method: 'POST', url: `/api/maps/${MAP_ID}/asks/q3/answer`, payload: { action: 'obsolete' } });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(theirs.statusCode).toBe(403);
    expect(answerAskMock).toHaveBeenCalledWith({ fleetId: FLEET, mapId: MAP_ID, askId: 'q1' }, { action: 'obsolete', by: 'Vera Viewer' }, 'v1');
  });

  it('the owner\'s answer keeps its `by`; a non-owner editor\'s carries their name; the fleet route applies the same rule', async () => {
    findAsksMock.mockResolvedValue([{ ask: { id: 'q1' }, mapId: MAP_ID, status: 'open' }]);
    const app = await buildApp();
    await app.inject({ method: 'POST', url: `/api/maps/${MAP_ID}/asks/q1/answer`, payload: { action: 'answered', decision: 'A', by: 'Dan' } });
    routing.owner = 'someone-else';
    await app.inject({ method: 'POST', url: `/api/maps/${MAP_ID}/asks/q1/answer`, payload: { action: 'answered', decision: 'A', by: 'Dan' } });
    // Through the fleet: a reader the ask is routed to.
    await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks/q1/route`, payload: { userId: 'v1' } });
    state.perm[MAP_ID] = 'view';
    userId = 'v1';
    const viaFleet = await app.inject({ method: 'POST', url: `/api/fleets/${FLEET}/asks/q1/answer`, payload: { action: 'answered', decision: 'A' } });
    await app.close();
    const bys = answerAskMock.mock.calls.map((c) => (c[1] as { by?: string }).by);
    expect(bys).toEqual(['Dan', 'Dan Haas', 'Vera Viewer']);
    expect(viaFleet.statusCode).toBe(200);
  });

  it('a push whose item names the person routes it once — a member\'s later routing stands — and an urgent one mails them right away', async () => {
    const item = { id: 'q1', question: 'Which bank account?', ask_to: 'vera@example.com', priority: 'P1', title: 'Billing' };
    replaceAsksMock.mockResolvedValue({ pushedAt: 'p', received: 1, removed: 0, kept: 0, opened: [{ mapId: MAP_ID, ask: { ...openRow('q1').ask, ...item } }], replaced: [] });
    const app = await buildApp();
    await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks`, payload: { meta: {}, items: [item] } });
    expect(routing.routes.get(`${MAP_ID}|q1`)).toMatchObject({ userId: 'v1', source: 'asker', urgent: true, notifiedAt: 'now' });
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(sendEmailMock.mock.calls[0][0]).toMatchObject({ to: 'vera@example.com' });
    expect((sendEmailMock.mock.calls[0][0] as { text: string }).text).toContain('view=wiki');

    // The owner moves it; the next push (the ask reopened) does not undo that, and nobody is mailed twice.
    await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks/q1/route`, payload: { userId: 'v2', urgent: false } });
    await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks`, payload: { meta: {}, items: [item] } });
    await app.close();
    expect(routing.routes.get(`${MAP_ID}|q1`)).toMatchObject({ userId: 'v2', source: 'member' });
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });

  it('a "who knows" hint opens the ask to anyone; a name that matches nobody routes nothing (the owner picks)', async () => {
    replaceAsksMock.mockResolvedValue({
      pushedAt: 'p',
      received: 2,
      removed: 0,
      kept: 0,
      opened: [
        { mapId: MAP_ID, ask: { ...openRow('q1').ask, who_knows: 'who set up the CDN' } },
        { mapId: MAP_ID, ask: { ...openRow('q2').ask, ask_to: 'Nobody Here' } },
      ],
      replaced: [],
    });
    const app = await buildApp();
    await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks`, payload: { meta: {}, items: [{ id: 'q1', question: 'x' }] } });
    await app.close();
    expect(routing.routes.get(`${MAP_ID}|q1`)).toMatchObject({ userId: null, anyone: true, whoKnows: 'who set up the CDN' });
    expect(routing.routes.has(`${MAP_ID}|q2`)).toBe(false);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('the inbox shows each row\'s route; DELETE takes it back', async () => {
    const app = await buildApp();
    await app.inject({ method: 'PUT', url: `/api/maps/${MAP_ID}/asks/q1/route`, payload: { userId: 'v1' } });
    const listed = await app.inject({ method: 'GET', url: `/api/maps/${MAP_ID}/asks` });
    const del = await app.inject({ method: 'DELETE', url: `/api/maps/${MAP_ID}/asks/q1/route` });
    await app.close();
    const q1 = listed.json().items.find((r: { ask: { id: string } }) => r.ask.id === 'q1');
    expect(q1.route).toMatchObject({ userId: 'v1', userName: 'Vera Viewer' });
    expect(del.json()).toEqual({ removed: true });
    expect(routing.routes.size).toBe(0);
  });
});

describe('PUT / DELETE …/asks/:askId/check (Questions 3)', () => {
  const body = { recommendation: 'keep', reason: 'Still used.', evidence: ['support1: live'], checkedAt: '2026-12-25T10:00:00Z', checkedBy: 'check pass' };
  const saved = { verdict: 'recommend', ...body, stale: null };
  const url = `/api/maps/${MAP_ID}/asks/${encodeURIComponent('#6823')}/check`;

  it('map route: edit required; the whole body reaches the service, its check comes back', async () => {
    checks.recommendAsk.mockResolvedValue(saved);
    const app = await buildApp();
    const res = await app.inject({ method: 'PUT', url, payload: body });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ check: saved });
    expect(checks.recommendAsk).toHaveBeenCalledWith('u1', { fleetId: FLEET, mapId: MAP_ID, askId: '#6823' }, body);
    const del = await app.inject({ method: 'DELETE', url });
    expect(del.json()).toEqual({ removed: true });
    checks.recommendAsk.mockClear();
    state.perm[MAP_ID] = 'view';
    expect((await app.inject({ method: 'PUT', url, payload: body })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url })).statusCode).toBe(403);
    userId = undefined;
    expect((await app.inject({ method: 'PUT', url, payload: body })).statusCode).toBe(401);
    expect(checks.recommendAsk).not.toHaveBeenCalled();
    await app.close();
  });

  it('maps the service\'s refusals; a map without a fleet has no ask', async () => {
    const app = await buildApp();
    checks.recommendAsk.mockResolvedValueOnce({ status: 400, code: 'VALIDATION_ERROR', message: 'reason is required' });
    const res = await app.inject({ method: 'PUT', url, payload: {} });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toBe('reason is required');
    expect((await app.inject({ method: 'PUT', url: `/api/maps/${LONE}/asks/q/check`, payload: body })).statusCode).toBe(404);
    await app.close();
  });

  it('fleet route: a reader an ask is routed to may answer it, but not write a check', async () => {
    const app = await buildApp();
    checks.recommendAsk.mockResolvedValue(saved);
    findAsksMock.mockResolvedValue([{ mapId: MAP_ID }]);
    const fleetUrl = `/api/fleets/${FLEET}/asks/q1/check?mapId=${MAP_ID}`;
    expect((await app.inject({ method: 'PUT', url: fleetUrl, payload: body })).statusCode).toBe(200);
    expect(checks.recommendAsk).toHaveBeenCalledWith('u1', { fleetId: FLEET, mapId: MAP_ID, askId: 'q1' }, body);
    userId = 'v1';
    state.perm[MAP_ID] = 'view';
    routing.routes.set(`${MAP_ID}|q1`, { mapId: MAP_ID, askId: 'q1', userId: 'v1', anyone: false });
    expect((await app.inject({ method: 'PUT', url: fleetUrl, payload: body })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: fleetUrl })).statusCode).toBe(403);
    findAsksMock.mockResolvedValue([]);
    await app.close();
  });
});
