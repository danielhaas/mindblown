/**
 * /api/me/slack (#690) on the real routes, services/slack mocked below
 * them. The route owns: signed-in check, which service call with which
 * body field, and the service's refusal → status + error body.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const SETTINGS = { configured: true, link: { slackUserId: 'U012AB3CD', verifiedAt: null, mutedMapIds: [], digest: false } };

const svc = vi.hoisted(() => ({
  getSlackSettings: vi.fn(),
  startSlackLink: vi.fn(),
  verifySlackLink: vi.fn(),
  setSlackMuted: vi.fn(),
  setSlackDigest: vi.fn(),
  unlinkSlack: vi.fn(),
}));
vi.mock('../../services/slack.js', () => svc);

import { slackRoutes } from '../slack.js';

async function buildApp(userId: string | null): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    if (userId) req.userId = userId;
  });
  await app.register(slackRoutes);
  return app;
}

beforeEach(() => {
  for (const f of Object.values(svc)) f.mockReset().mockResolvedValue(SETTINGS);
});

describe('/api/me/slack', () => {
  it('each route calls its service with the caller and its body field', async () => {
    const app = await buildApp('u1');
    expect((await app.inject({ method: 'GET', url: '/api/me/slack' })).json()).toEqual(SETTINGS);
    expect(svc.getSlackSettings).toHaveBeenCalledWith('u1');

    await app.inject({ method: 'POST', url: '/api/me/slack/link', payload: { slackUserId: 'U012AB3CD' } });
    expect(svc.startSlackLink).toHaveBeenCalledWith('u1', 'U012AB3CD');

    await app.inject({ method: 'POST', url: '/api/me/slack/verify', payload: { code: '123456' } });
    expect(svc.verifySlackLink).toHaveBeenCalledWith('u1', '123456');

    await app.inject({ method: 'PUT', url: '/api/me/slack/muted', payload: { mutedMapIds: ['m1'] } });
    expect(svc.setSlackMuted).toHaveBeenCalledWith('u1', ['m1']);

    await app.inject({ method: 'PUT', url: '/api/me/slack/digest', payload: { digest: true } });
    expect(svc.setSlackDigest).toHaveBeenCalledWith('u1', true);

    const del = await app.inject({ method: 'DELETE', url: '/api/me/slack' });
    expect(del.statusCode).toBe(200);
    expect(svc.unlinkSlack).toHaveBeenCalledWith('u1');
  });

  it('a service refusal becomes its status and error body', async () => {
    const app = await buildApp('u1');
    svc.verifySlackLink.mockResolvedValue({ status: 400, code: 'WRONG_CODE', message: 'That is not the code Slack sent you' });
    const res = await app.inject({ method: 'POST', url: '/api/me/slack/verify', payload: { code: '000000' } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'WRONG_CODE', message: 'That is not the code Slack sent you' } });

    svc.startSlackLink.mockResolvedValue({ status: 409, code: 'SLACK_ACCOUNT_TAKEN', message: 'taken' });
    expect((await app.inject({ method: 'POST', url: '/api/me/slack/link', payload: { slackUserId: 'U012AB3CD' } })).statusCode).toBe(409);
  });

  it('daily digest in Slack (#712): the round trip returns the saved setting; a refusal keeps its status', async () => {
    const app = await buildApp('u1');
    const on = { configured: true, link: { slackUserId: 'U012AB3CD', verifiedAt: '2026-11-30T01:00:00Z', mutedMapIds: [], digest: true } };
    svc.setSlackDigest.mockResolvedValue(on);
    svc.getSlackSettings.mockResolvedValue(on);
    const put = await app.inject({ method: 'PUT', url: '/api/me/slack/digest', payload: { digest: true } });
    expect(put.statusCode).toBe(200);
    expect(put.json().link.digest).toBe(true);
    expect((await app.inject({ method: 'GET', url: '/api/me/slack' })).json().link.digest).toBe(true);

    svc.setSlackDigest.mockResolvedValue({ status: 400, code: 'VALIDATION_ERROR', message: 'digest must be true or false' });
    const bad = await app.inject({ method: 'PUT', url: '/api/me/slack/digest', payload: { digest: 'yes' } });
    expect(bad.statusCode).toBe(400);
    expect(svc.setSlackDigest).toHaveBeenLastCalledWith('u1', 'yes');
  });

  it('a missing body passes undefined through — the service validates', async () => {
    const app = await buildApp('u1');
    await app.inject({ method: 'POST', url: '/api/me/slack/link' });
    expect(svc.startSlackLink).toHaveBeenCalledWith('u1', undefined);
  });

  it('401 signed out, no service call', async () => {
    const app = await buildApp(null);
    for (const [method, url] of [
      ['GET', '/api/me/slack'],
      ['POST', '/api/me/slack/link'],
      ['POST', '/api/me/slack/verify'],
      ['PUT', '/api/me/slack/muted'],
      ['PUT', '/api/me/slack/digest'],
      ['DELETE', '/api/me/slack'],
    ] as const) {
      expect((await app.inject({ method, url })).statusCode).toBe(401);
    }
    for (const f of Object.values(svc)) expect(f).not.toHaveBeenCalled();
  });
});
