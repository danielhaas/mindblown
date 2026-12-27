/**
 * PUT /api/maps/:id/asks/:askId/step — correct a to-do's two lines (Questions
 * 11). The real asks plugin, the service mocked: who may, what is passed on,
 * and error → status.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

const state = vi.hoisted(() => ({ perm: 'edit' as string | null, routedTo: null as string | null, user: 'u1' as string | undefined }));
const save = vi.hoisted(() => vi.fn());
vi.mock('../../services/stepText.js', () => ({ saveStepText: save }));
vi.mock('../../db/permissions.js', () => ({
  getPermission: async () => state.perm,
  hasPermission: (actual: string | null, required: string) => actual === required || actual === 'admin' || (actual === 'edit' && required === 'view'),
}));
vi.mock('../../db/askRoutes.js', () => ({
  getRoute: async () => (state.routedTo ? { userId: state.routedTo, anyone: false } : null),
  getMapOwner: async () => ({ ownerId: 'owner', name: 'M' }),
}));
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));

import { AskNotFoundError, AskValidationError } from '../../services/asks.js';
import { asksRoutes } from '../asks.js';

const STEP = { yourStep: 'Open it', doneMeans: null, draft: { yourStep: false, doneMeans: false }, about: null };
async function put(payload?: object) {
  const app = Fastify();
  app.addHook('preHandler', async (req) => {
    Object.assign(req, { userId: state.user });
  });
  await app.register(asksRoutes);
  const r = await app.inject({ method: 'PUT', url: '/api/maps/m1/asks/step-n1/step', ...(payload ? { payload } : {}) });
  await app.close();
  return r;
}

beforeEach(() => {
  Object.assign(state, { perm: 'edit', routedTo: null, user: 'u1' });
  save.mockReset().mockResolvedValue(STEP);
});

describe('PUT …/asks/:askId/step', () => {
  it('saves for an editor and answers with the row\'s new lines', async () => {
    const r = await put({ step: 'Open it', doneMeans: 'It opens' });
    expect([r.statusCode, r.json()]).toEqual([200, { step: STEP }]);
    expect(save).toHaveBeenCalledWith('m1', 'step-n1', { step: 'Open it', doneMeans: 'It opens' }, 'u1');
  });

  it('a viewer only when the step is routed to them; nobody signed out', async () => {
    state.perm = 'view';
    expect((await put({ step: 'x' })).statusCode).toBe(403);
    expect(save).not.toHaveBeenCalled();
    state.routedTo = 'u1';
    expect((await put({ step: 'x' })).statusCode).toBe(200);
    state.user = undefined;
    expect((await put({ step: 'x' })).statusCode).toBe(401);
  });

  it('maps a refusal to 400 and a gone step to 404', async () => {
    save.mockRejectedValueOnce(new AskValidationError('Your step is empty'));
    expect([(await put()).statusCode, save.mock.calls[0][2]]).toEqual([400, {}]);
    save.mockRejectedValueOnce(new AskNotFoundError('step-n1'));
    expect((await put({ step: 'x' })).statusCode).toBe(404);
  });
});
