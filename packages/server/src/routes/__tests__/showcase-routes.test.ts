/**
 * Showcase routes — the real plugin, the service stubbed. What the route
 * owns: the level each action needs (view to read, to dive in and to
 * suggest, admin to publish / edit chapters / decide), which service
 * call it makes with which arguments, and error → status.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const MAP = 'mmmm-mmmm';
const state = vi.hoisted(() => ({ perm: {} as Record<string, string | null> }));
const svc = vi.hoisted(() => ({
  importDraft: vi.fn(),
  view: vi.fn(),
  save: vi.fn(),
  createChapter: vi.fn(),
  updateChapter: vi.fn(),
  deleteChapter: vi.fn(),
  createDive: vi.fn(),
  listSuggestions: vi.fn(),
  createSuggestion: vi.fn(),
  decide: vi.fn(),
  review: vi.fn(),
  opened: vi.fn(),
  openTopic: vi.fn(),
  publishDive: vi.fn(),
  fresh: vi.fn(),
  readiness: vi.fn(),
  startDraft: vi.fn(),
  quick: vi.fn(),
}));

vi.mock('../../services/showcase.js', async () => {
  class ShowcaseValidationError extends Error {}
  class ShowcaseNotFoundError extends Error {}
  class ShowcaseForbiddenError extends Error {}
  class ShowcaseConflictError extends Error {}
  return {
    ShowcaseValidationError,
    ShowcaseNotFoundError,
    ShowcaseForbiddenError,
    ShowcaseConflictError,
    getShowcaseView: (...a: unknown[]) => svc.view(...a),
    saveShowcase: (...a: unknown[]) => svc.save(...a),
    createChapter: (...a: unknown[]) => svc.createChapter(...a),
    updateChapter: (...a: unknown[]) => svc.updateChapter(...a),
    deleteChapter: (...a: unknown[]) => svc.deleteChapter(...a),
    createDive: (...a: unknown[]) => svc.createDive(...a),
    listSuggestions: (...a: unknown[]) => svc.listSuggestions(...a),
    createSuggestion: (...a: unknown[]) => svc.createSuggestion(...a),
    decideSuggestion: (...a: unknown[]) => svc.decide(...a),
    getReview: (...a: unknown[]) => svc.review(...a),
    markDiveOpened: (...a: unknown[]) => svc.opened(...a),
    openDiveTopic: (...a: unknown[]) => svc.openTopic(...a),
    publishDive: (...a: unknown[]) => svc.publishDive(...a),
    markSectionFresh: (...a: unknown[]) => svc.fresh(...a),
  };
});
const ask = vi.hoisted(() => ({ askOwner: vi.fn() }));
vi.mock('../../services/showcaseQuestion.js', () => {
  class ShowcaseQuestionError extends Error {
    constructor(
      public readonly status: number,
      public readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return { ShowcaseQuestionError, askOwner: (...a: unknown[]) => ask.askOwner(...a) };
});
const wrong = vi.hoisted(() => ({ check: vi.fn(), report: vi.fn(), wiki: vi.fn() }));
vi.mock('../../services/showcaseWrong.js', () => {
  class ShowcaseWrongError extends Error {
    constructor(
      public readonly status: number,
      public readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    ShowcaseWrongError,
    checkWrong: (...a: unknown[]) => wrong.check(...a),
    reportWrong: (...a: unknown[]) => wrong.report(...a),
    listWikiChangeRequests: (...a: unknown[]) => wrong.wiki(...a),
  };
});
vi.mock('../../services/showcaseDraft.js', async () => {
  class ShowcaseDraftError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    ShowcaseDraftError,
    showcaseDraftReadiness: (...a: unknown[]) => svc.readiness(...a),
    startShowcaseDraft: (...a: unknown[]) => svc.startDraft(...a),
    importShowcaseDraft: (...a: unknown[]) => svc.importDraft(...a),
  };
});
vi.mock('../../services/showcaseQuick.js', async () => {
  class ShowcaseQuickError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return { ShowcaseQuickError, buildQuickShowcase: (...a: unknown[]) => svc.quick(...a) };
});
vi.mock('../../db/permissions.js', () => ({
  getPermission: async (mapId: string) => state.perm[mapId] ?? null,
  hasPermission: (actual: string | null, required: string) => {
    const rank: Record<string, number> = { view: 1, edit: 2, admin: 3 };
    return actual != null && rank[actual] >= rank[required];
  },
}));

import { showcaseRoutes } from '../showcase.js';
import * as service from '../../services/showcase.js';
import * as draftService from '../../services/showcaseDraft.js';
import * as quickService from '../../services/showcaseQuick.js';

let userId: string | undefined = 'u1';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    Object.assign(req, { userId });
  });
  await app.register(showcaseRoutes);
  return app;
}

const base = `/api/maps/${MAP}/showcase`;

beforeEach(() => {
  userId = 'u1';
  state.perm = { [MAP]: 'view' };
  for (const m of Object.values(svc)) m.mockReset();
});

describe('showcase routes', () => {
  it('a viewer reads the showcase as themselves; no user is a 401, no access a 403', async () => {
    const app = await buildApp();
    const view = { showcase: null, chapters: [] };
    svc.view.mockResolvedValueOnce(view);
    const ok = await app.inject({ method: 'GET', url: base });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual(view);
    expect(svc.view).toHaveBeenCalledWith(MAP, 'u1');

    state.perm = {};
    expect((await app.inject({ method: 'GET', url: base })).statusCode).toBe(403);
    userId = undefined;
    expect((await app.inject({ method: 'GET', url: base })).statusCode).toBe(401);
    expect(svc.view).toHaveBeenCalledTimes(1);
  });

  it('publishing and chapter writes need admin', async () => {
    state.perm = { [MAP]: 'edit' };
    const app = await buildApp();
    expect((await app.inject({ method: 'PUT', url: base, payload: { status: 'published' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `${base}/chapters`, payload: { title: 't', body: 'b' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PATCH', url: `${base}/chapters/c1`, payload: { title: 't' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: `${base}/chapters/c1` })).statusCode).toBe(403);
    expect(svc.save).not.toHaveBeenCalled();
    expect(svc.createChapter).not.toHaveBeenCalled();
    expect(svc.updateChapter).not.toHaveBeenCalled();
    expect(svc.deleteChapter).not.toHaveBeenCalled();

    state.perm = { [MAP]: 'admin' };
    svc.save.mockResolvedValueOnce({ id: 's1' });
    const put = await app.inject({ method: 'PUT', url: base, payload: { status: 'published' } });
    expect(put.json()).toEqual({ showcase: { id: 's1' } });
    expect(svc.save).toHaveBeenCalledWith(MAP, 'u1', { status: 'published' });

    svc.createChapter.mockResolvedValueOnce({ id: 'c1' });
    const created = await app.inject({ method: 'POST', url: `${base}/chapters`, payload: { title: 't', body: 'b' } });
    expect(created.statusCode).toBe(201);
    expect(svc.createChapter).toHaveBeenCalledWith(MAP, { title: 't', body: 'b' });

    svc.updateChapter.mockResolvedValueOnce({ id: 'c1', title: 'u' });
    const patched = await app.inject({ method: 'PATCH', url: `${base}/chapters/c1`, payload: { title: 'u' } });
    expect(patched.json()).toEqual({ chapter: { id: 'c1', title: 'u' } });
    expect(svc.updateChapter).toHaveBeenCalledWith(MAP, 'c1', { title: 'u' });

    svc.deleteChapter.mockResolvedValueOnce(undefined);
    expect((await app.inject({ method: 'DELETE', url: `${base}/chapters/c1` })).statusCode).toBe(204);
    expect(svc.deleteChapter).toHaveBeenCalledWith(MAP, 'c1');
  });

  it('a dive and a suggestion need view (what a reader does) and carry the caller', async () => {
    const app = await buildApp();
    const dive = { title: 'Why', body: 'Because' };
    state.perm = { [MAP]: null };
    expect((await app.inject({ method: 'POST', url: `${base}/chapters/c1/dives`, payload: dive })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `${base}/suggestions`, payload: { kind: 'keep-dive', diveId: 'd1' } })).statusCode).toBe(403);

    state.perm = { [MAP]: 'view' };
    svc.createDive.mockResolvedValueOnce({ id: 'd1' });
    const d = await app.inject({ method: 'POST', url: `${base}/chapters/c1/dives`, payload: dive });
    expect(d.statusCode).toBe(201);
    expect(d.json()).toEqual({ dive: { id: 'd1' } });
    expect(svc.createDive).toHaveBeenCalledWith(MAP, 'c1', 'u1', dive);

    svc.createSuggestion.mockResolvedValueOnce({ id: 's1' });
    const s = await app.inject({ method: 'POST', url: `${base}/suggestions`, payload: { kind: 'keep-dive', diveId: 'd1' } });
    expect(s.statusCode).toBe(201);
    expect(svc.createSuggestion).toHaveBeenCalledWith(MAP, 'u1', { kind: 'keep-dive', diveId: 'd1' });
  });

  it('opening a dive topic needs view, carries chapter, reader and title; a bad title is a 400 (Dive in, 7/12)', async () => {
    const app = await buildApp();
    const url = `${base}/chapters/c1/dives/open`;
    state.perm = { [MAP]: null };
    expect((await app.inject({ method: 'POST', url, payload: { title: 'Retries' } })).statusCode).toBe(403);
    expect(svc.openTopic).not.toHaveBeenCalled();

    state.perm = { [MAP]: 'view' };
    svc.openTopic.mockResolvedValueOnce({ dive: null, via: null });
    const res = await app.inject({ method: 'POST', url, payload: { title: 'Retries' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ dive: null, via: null });
    expect(svc.openTopic).toHaveBeenCalledWith(MAP, 'c1', 'u1', 'Retries');

    svc.openTopic.mockRejectedValueOnce(new service.ShowcaseValidationError('title is required'));
    expect((await app.inject({ method: 'POST', url, payload: {} })).statusCode).toBe(400);
  });

  it('a viewer lists suggestions with the status filter; deciding needs admin', async () => {
    const app = await buildApp();
    svc.listSuggestions.mockResolvedValueOnce([]);
    const list = await app.inject({ method: 'GET', url: `${base}/suggestions?status=pending` });
    expect(list.json()).toEqual({ suggestions: [] });
    expect(svc.listSuggestions).toHaveBeenCalledWith(MAP, 'u1', { status: 'pending' });

    state.perm = { [MAP]: 'edit' };
    const url = `${base}/suggestions/s1/decision`;
    expect((await app.inject({ method: 'POST', url, payload: { decision: 'approve' } })).statusCode).toBe(403);
    expect(svc.decide).not.toHaveBeenCalled();

    state.perm = { [MAP]: 'admin' };
    svc.decide.mockResolvedValueOnce({ id: 's1', status: 'approved' });
    const ok = await app.inject({ method: 'POST', url, payload: { decision: 'approve' } });
    expect(ok.json()).toEqual({ suggestion: { id: 's1', status: 'approved' } });
    expect(svc.decide).toHaveBeenCalledWith(MAP, 'u1', 's1', 'approve', { text: undefined, title: undefined, body: undefined });

    svc.decide.mockResolvedValueOnce({ id: 's1', status: 'approved' });
    await app.inject({ method: 'POST', url, payload: { decision: 'approve', text: 'Edited.', title: 'T', body: 'B' } });
    expect(svc.decide).toHaveBeenLastCalledWith(MAP, 'u1', 's1', 'approve', { text: 'Edited.', title: 'T', body: 'B' });
  });

  it('the review needs admin; a viewer counts a dive open; promoting a dive needs admin and a web session', async () => {
    const app = await buildApp();
    expect((await app.inject({ method: 'GET', url: `${base}/review` })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `${base}/dives/d1/publish` })).statusCode).toBe(403);
    expect(svc.review).not.toHaveBeenCalled();
    expect(svc.publishDive).not.toHaveBeenCalled();

    svc.opened.mockResolvedValueOnce(undefined);
    expect((await app.inject({ method: 'POST', url: `${base}/dives/d1/opened` })).statusCode).toBe(204);
    expect(svc.opened).toHaveBeenCalledWith(MAP, 'd1', 'u1');
    svc.opened.mockRejectedValueOnce(new service.ShowcaseNotFoundError('no'));
    expect((await app.inject({ method: 'POST', url: `${base}/dives/d2/opened` })).statusCode).toBe(404);

    state.perm = { [MAP]: 'admin' };
    svc.review.mockResolvedValueOnce({ pending: [], dives: [] });
    const review = await app.inject({ method: 'GET', url: `${base}/review` });
    expect(review.json()).toEqual({ pending: [], dives: [] });
    expect(svc.review).toHaveBeenCalledWith(MAP);
    svc.publishDive.mockResolvedValueOnce(undefined);
    expect((await app.inject({ method: 'POST', url: `${base}/dives/d1/publish` })).statusCode).toBe(204);
    expect(svc.publishDive).toHaveBeenCalledWith(MAP, 'd1');
  });

  it('marking a flagged section up to date needs admin; kind and id go through; a bad kind is a 400', async () => {
    const app = await buildApp();
    expect((await app.inject({ method: 'POST', url: `${base}/sections/chapter/c1/fresh` })).statusCode).toBe(403);
    expect(svc.fresh).not.toHaveBeenCalled();

    state.perm = { [MAP]: 'admin' };
    svc.fresh.mockResolvedValueOnce(undefined);
    expect((await app.inject({ method: 'POST', url: `${base}/sections/dive/d1/fresh` })).statusCode).toBe(204);
    expect(svc.fresh).toHaveBeenCalledWith(MAP, 'dive', 'd1');
    svc.fresh.mockRejectedValueOnce(new service.ShowcaseValidationError('kind is chapter or dive'));
    expect((await app.inject({ method: 'POST', url: `${base}/sections/node/x/fresh` })).statusCode).toBe(400);
    svc.fresh.mockRejectedValueOnce(new service.ShowcaseNotFoundError('no'));
    expect((await app.inject({ method: 'POST', url: `${base}/sections/chapter/gone/fresh` })).statusCode).toBe(404);
  });

  it('an API key or agent token never decides, even as admin (needs a web session)', async () => {
    state.perm = { [MAP]: 'admin' };
    const app = Fastify({ logger: false });
    let auth: { authSource?: 'jwt' | 'api-key'; actor?: 'person' | 'agent' } = {};
    app.addHook('preHandler', async (req) => {
      Object.assign(req, { userId: 'u1' }, auth);
    });
    await app.register(showcaseRoutes);
    const url = `${base}/suggestions/s1/decision`;
    for (const a of [{ authSource: 'api-key' as const }, { authSource: 'jwt' as const, actor: 'agent' as const }]) {
      auth = a;
      const res = await app.inject({ method: 'POST', url, payload: { decision: 'approve' } });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('SHOWCASE_DECISION_NEEDS_SESSION');
    }
    expect(svc.decide).not.toHaveBeenCalled();
    auth = { authSource: 'api-key' };
    expect((await app.inject({ method: 'POST', url: `${base}/dives/d1/publish` })).json().error.code).toBe('SHOWCASE_DECISION_NEEDS_SESSION');
    expect(svc.publishDive).not.toHaveBeenCalled();
    auth = { authSource: 'jwt', actor: 'person' };
    svc.decide.mockResolvedValueOnce({ id: 's1', status: 'approved' });
    expect((await app.inject({ method: 'POST', url, payload: { decision: 'approve' } })).statusCode).toBe(200);
  });

  it('maps service errors to 400 / 403 / 404 / 409', async () => {
    state.perm = { [MAP]: 'admin' };
    const app = await buildApp();
    const url = `${base}/suggestions/s1/decision`;
    svc.decide.mockRejectedValueOnce(new service.ShowcaseValidationError('decision is approve or reject'));
    expect((await app.inject({ method: 'POST', url, payload: {} })).statusCode).toBe(400);
    svc.decide.mockRejectedValueOnce(new service.ShowcaseNotFoundError('no such suggestion'));
    expect((await app.inject({ method: 'POST', url, payload: { decision: 'approve' } })).statusCode).toBe(404);
    svc.decide.mockRejectedValueOnce(new service.ShowcaseConflictError('already approved'));
    const conflict = await app.inject({ method: 'POST', url, payload: { decision: 'approve' } });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('CONFLICT');
    svc.createDive.mockRejectedValueOnce(new service.ShowcaseForbiddenError('admins only'));
    expect((await app.inject({ method: 'POST', url: `${base}/chapters/c1/dives`, payload: {} })).statusCode).toBe(403);
  });

  it('"Draft a showcase": readiness and the draft ticket need admin; the audience goes through; refusals keep their code', async () => {
    state.perm = { [MAP]: 'edit' };
    const app = await buildApp();
    expect((await app.inject({ method: 'GET', url: `${base}/draft` })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `${base}/draft`, payload: { audience: 'a PM' } })).statusCode).toBe(403);
    expect(svc.readiness).not.toHaveBeenCalled();
    expect(svc.startDraft).not.toHaveBeenCalled();

    state.perm = { [MAP]: 'admin' };
    const ready = { canDraft: false, reason: 'no-fleet', message: 'No fleet works this map', defaultAudience: 'x', openTicket: null };
    svc.readiness.mockResolvedValueOnce(ready);
    const r = await app.inject({ method: 'GET', url: `${base}/draft` });
    expect(r.json()).toEqual(ready);
    expect(svc.readiness).toHaveBeenCalledWith(MAP);
    svc.readiness.mockResolvedValueOnce(null);
    expect((await app.inject({ method: 'GET', url: `${base}/draft` })).statusCode).toBe(404);

    svc.startDraft.mockResolvedValueOnce({ node: { id: 'n1' }, created: true });
    const created = await app.inject({ method: 'POST', url: `${base}/draft`, payload: { audience: 'a PM' } });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toEqual({ node: { id: 'n1' }, created: true });
    expect(svc.startDraft).toHaveBeenCalledWith(MAP, 'u1', { audience: 'a PM' });
    svc.startDraft.mockResolvedValueOnce({ node: { id: 'n1' }, created: false });
    expect((await app.inject({ method: 'POST', url: `${base}/draft`, payload: {} })).statusCode).toBe(200);

    svc.startDraft.mockRejectedValueOnce(new draftService.ShowcaseDraftError(409, 'NO_REPO', 'no repo'));
    const refused = await app.inject({ method: 'POST', url: `${base}/draft`, payload: {} });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toEqual({ code: 'NO_REPO', message: 'no repo' });
  });
});

describe('POST /showcase/draft/import — the draft a merge did not import', () => {
  it('needs admin; imports from the default branch; a file that cannot be imported is a 409 with the reason', async () => {
    state.perm = { [MAP]: 'edit' };
    const app = await buildApp();
    expect((await app.inject({ method: 'POST', url: `${base}/draft/import` })).statusCode).toBe(403);
    expect(svc.importDraft).not.toHaveBeenCalled();

    state.perm = { [MAP]: 'admin' };
    svc.importDraft.mockResolvedValueOnce({ imported: true, showcase: { id: 's1' }, chapters: 6, openQuestions: 5 });
    const ok = await app.inject({ method: 'POST', url: `${base}/draft/import` });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ imported: true, chapters: 6, openQuestions: 5 });
    expect(svc.importDraft).toHaveBeenCalledWith(MAP, null);

    svc.importDraft.mockResolvedValueOnce({ imported: false, reason: 'Could not read docs/showcase-draft.md: not found' });
    const refused = await app.inject({ method: 'POST', url: `${base}/draft/import` });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toEqual({ code: 'NOT_IMPORTED', message: 'Could not read docs/showcase-draft.md: not found' });
  });
});

describe('POST /showcase/quick — the quick version of a map with no showcase', () => {
  it('needs admin; builds it for the map, 201 with what was built; a map with a showcase keeps its 409', async () => {
    state.perm = { [MAP]: 'edit' };
    const app = await buildApp();
    expect((await app.inject({ method: 'POST', url: `${base}/quick` })).statusCode).toBe(403);
    expect(svc.quick).not.toHaveBeenCalled();

    state.perm = { [MAP]: 'admin' };
    const out = { showcase: { id: 's1', quick: true }, chapters: 4, via: 'assembled', fallback: null };
    svc.quick.mockResolvedValueOnce(out);
    const built = await app.inject({ method: 'POST', url: `${base}/quick` });
    expect(built.statusCode).toBe(201);
    expect(built.json()).toEqual(out);
    expect(svc.quick).toHaveBeenCalledWith(MAP);

    svc.quick.mockRejectedValueOnce(new quickService.ShowcaseQuickError(409, 'CONFLICT', 'The map already has a showcase'));
    const refused = await app.inject({ method: 'POST', url: `${base}/quick` });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toEqual({ code: 'CONFLICT', message: 'The map already has a showcase' });
  });
});

describe('POST /showcase/questions — a reader\'s question to the map owner', () => {
  it('a viewer may ask: the service gets the map, the reader and the body; 201 with where the answer arrives', async () => {
    const app = await buildApp();
    const out = { node: { id: 'n9', text: 'Reader question: who uses it?' }, answerer: 'Dan', onQuestionsCard: true };
    ask.askOwner.mockResolvedValueOnce(out);
    const res = await app.inject({ method: 'POST', url: `${base}/questions`, payload: { question: 'who uses it?', context: 'not in the docs' } });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual(out);
    expect(ask.askOwner).toHaveBeenCalledWith(MAP, 'u1', { question: 'who uses it?', context: 'not in the docs' });
  });

  it('no access is a 403, a service refusal keeps its status and code', async () => {
    const app = await buildApp();
    state.perm = {};
    expect((await app.inject({ method: 'POST', url: `${base}/questions`, payload: { question: 'x' } })).statusCode).toBe(403);
    state.perm = { [MAP]: 'view' };
    const { ShowcaseQuestionError } = await import('../../services/showcaseQuestion.js');
    ask.askOwner.mockRejectedValueOnce(new ShowcaseQuestionError(400, 'VALIDATION_ERROR', 'question is required'));
    const bad = await app.inject({ method: 'POST', url: `${base}/questions`, payload: {} });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('VALIDATION_ERROR');
  });
});

describe('POST /showcase/wrong — "This is wrong" (Showcase 8/12)', () => {
  beforeEach(() => {
    wrong.check.mockReset();
    wrong.report.mockReset();
  });

  it('a viewer may check and report: the service gets the map, the reader and the body', async () => {
    const app = await buildApp();
    const verdict = { verdict: 'product', reason: 'the code does that', title: 'Add PDF export', proposedText: null, files: ['src/a.ts'] };
    wrong.check.mockResolvedValueOnce(verdict);
    const body = { chapterId: 'c1', paragraph: 2, wanted: 'it should export PDF' };
    const res = await app.inject({ method: 'POST', url: `${base}/wrong/check`, payload: body });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(verdict);
    expect(wrong.check).toHaveBeenCalledWith(MAP, 'u1', body);

    const out = { case: 'product', node: { id: 'n1', text: 'Add PDF export' }, request: { id: 'r1' }, waitsForApproval: true };
    wrong.report.mockResolvedValueOnce(out);
    const filed = await app.inject({ method: 'POST', url: `${base}/wrong`, payload: { ...body, case: 'product', title: 'Add PDF export' } });
    expect(filed.statusCode).toBe(201);
    expect(filed.json()).toEqual(out);
    expect(wrong.report).toHaveBeenCalledWith(MAP, 'u1', { ...body, case: 'product', title: 'Add PDF export' });
  });

  it('no access is a 403, no user a 401, a service refusal keeps its status and code', async () => {
    const app = await buildApp();
    state.perm = {};
    expect((await app.inject({ method: 'POST', url: `${base}/wrong/check`, payload: { wanted: 'x' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `${base}/wrong`, payload: { wanted: 'x' } })).statusCode).toBe(403);
    state.perm = { [MAP]: 'view' };
    userId = undefined;
    expect((await app.inject({ method: 'POST', url: `${base}/wrong`, payload: { wanted: 'x' } })).statusCode).toBe(401);
    userId = 'u1';
    const { ShowcaseWrongError } = await import('../../services/showcaseWrong.js');
    wrong.report.mockRejectedValueOnce(new ShowcaseWrongError(400, 'VALIDATION_ERROR', 'say how it should be (wanted)'));
    const bad = await app.inject({ method: 'POST', url: `${base}/wrong`, payload: {} });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('VALIDATION_ERROR');
    expect(wrong.check).not.toHaveBeenCalled();
  });
});

describe('"This is wrong" on a wiki paragraph (Wiki 4/5)', () => {
  beforeEach(() => {
    wrong.check.mockReset();
    wrong.report.mockReset();
    wrong.wiki.mockReset();
  });

  const target = { docPath: 'docs/glossary.md', quote: 'A node is a task.', wanted: 'Nodes have estimates.' };

  it('a viewer files on a wiki paragraph: the target goes to the service as sent; the text case answers with the docs change', async () => {
    const app = await buildApp();
    state.perm = { [MAP]: 'view' };
    wrong.check.mockResolvedValueOnce({ verdict: 'text', reason: 'r', title: 't', proposedText: 'A node has an estimate.', files: [] });
    expect((await app.inject({ method: 'POST', url: `${base}/wrong/check`, payload: target })).statusCode).toBe(200);
    expect(wrong.check).toHaveBeenCalledWith(MAP, 'u1', target);

    const out = { case: 'text', docChange: { id: 'd1', status: 'merged', pr: { number: 3, url: 'u' } } };
    wrong.report.mockResolvedValueOnce(out);
    const body = { ...target, case: 'text', proposedText: 'A node has an estimate.' };
    const filed = await app.inject({ method: 'POST', url: `${base}/wrong`, payload: body });
    expect(filed.statusCode).toBe(201);
    expect(filed.json()).toEqual(out);
    expect(wrong.report).toHaveBeenCalledWith(MAP, 'u1', body);
  });

  it('the badges: a viewer reads the open wiki change requests of the map', async () => {
    const app = await buildApp();
    state.perm = { [MAP]: 'view' };
    const open = [{ id: 'r1', docPath: 'docs/glossary.md', quote: 'A node is a task.', ticket: { text: 'T', ref: '#5', url: 'u' } }];
    wrong.wiki.mockResolvedValueOnce(open);
    const res = await app.inject({ method: 'GET', url: `/api/maps/${MAP}/docs/change-requests` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ changeRequests: open });
    expect(wrong.wiki).toHaveBeenCalledWith(MAP);
  });

  it('no access to the map is a 403 for filing and for the badges; a service refusal keeps its status', async () => {
    const app = await buildApp();
    state.perm = {};
    expect((await app.inject({ method: 'POST', url: `${base}/wrong/check`, payload: target })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `${base}/wrong`, payload: { ...target, case: 'product' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `/api/maps/${MAP}/docs/change-requests` })).statusCode).toBe(403);
    expect(wrong.check).not.toHaveBeenCalled();
    expect(wrong.report).not.toHaveBeenCalled();
    expect(wrong.wiki).not.toHaveBeenCalled();

    state.perm = { [MAP]: 'view' };
    const { ShowcaseWrongError } = await import('../../services/showcaseWrong.js');
    wrong.report.mockRejectedValueOnce(new ShowcaseWrongError(409, 'NO_AI', 'This map uses no AI'));
    const res = await app.inject({ method: 'POST', url: `${base}/wrong`, payload: { ...target, case: 'text', proposedText: 'x' } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('NO_AI');
  });
});
