/**
 * A map's showcase (core showcase.ts; rules in services/showcase.ts).
 *
 *   GET    /api/maps/:id/showcase                              view   → ShowcaseView (dives this reader may see)
 *   PUT    /api/maps/:id/showcase                              admin  { status?, audiences?, sourceCommit? } → { showcase }
 *   POST   /api/maps/:id/showcase/chapters                     admin  chapter → { chapter }
 *   PATCH  /api/maps/:id/showcase/chapters/:chapterId          admin  partial chapter → { chapter }
 *   DELETE /api/maps/:id/showcase/chapters/:chapterId          admin
 *   POST   /api/maps/:id/showcase/chapters/:chapterId/dives    view   { title, body, sources?, state? } → { dive }
 *   POST   /api/maps/:id/showcase/chapters/:chapterId/dives/open  view  { title } → ShowcaseDiveOpenResult (Dive in, 7/12:
 *          the published / own / another reader's reused dive on that topic, counted as an open; dive null = build it)
 *   POST   /api/maps/:id/showcase/dives/:diveId/opened         view   a reader opened a dive they see → 204
 *   POST   /api/maps/:id/showcase/dives/:diveId/publish        admin  promote a private dive → 204 (web session)
 *   POST   /api/maps/:id/showcase/sections/:kind/:sectionId/fresh  admin  a flagged chapter|dive still holds → 204 (Showcase 10/12)
 *   GET    /api/maps/:id/showcase/review                       admin  → ShowcaseReview (pending + what they change, dives by opens)
 *   GET    /api/maps/:id/showcase/suggestions?status=          view   → { suggestions } (an admin: all; else the caller's own)
 *   POST   /api/maps/:id/showcase/suggestions                  view   keep-dive | text-fix → { suggestion }
 *   POST   /api/maps/:id/showcase/suggestions/:sid/decision    admin  { decision: approve|reject, text?, title?, body? } → { suggestion }
 *   POST   /api/maps/:id/showcase/questions                    view   { question, context? } → ShowcaseQuestionOutcome
 *          (a question the reader's chat could not answer, sent to the map owner — services/showcaseQuestion)
 *   POST   /api/maps/:id/showcase/wrong/check                  view   { chapterId, paragraph? | diveId, wanted } → ShowcaseWrongCheck
 *   POST   /api/maps/:id/showcase/wrong                        view   … + { case: product|text, title?, proposedText?, files?, reason? }
 *          → ShowcaseWrongOutcome ("This is wrong", Showcase 8/12 — services/showcaseWrong)
 *          Wiki 4/5: the target may be a wiki paragraph { docPath, quote } instead — the text case
 *          is then a docs change (outcome { case: 'text', docChange }), the product case the same ticket.
 *   GET    /api/maps/:id/docs/change-requests                  view   → { changeRequests } the open tickets on wiki
 *          paragraphs, for the badges (a done one is settled and dropped)
 *   GET    /api/maps/:id/showcase/draft                        admin  → ShowcaseDraftReadiness (can it draft, why not)
 *   POST   /api/maps/:id/showcase/draft                        admin  { audience? } → { node, created, docsFill } (services/showcaseDraft.ts;
 *          docsFill: the docs fill started with the first draft when the map's docsFill is on — services/docsFill.ts)
 *   POST   /api/maps/:id/showcase/draft/import                 admin  → { imported: true, chapters, openQuestions } — read
 *          docs/showcase-draft.md from the default branch now and store it as the draft showcase
 *          (a draft PR merged without MindBlown hearing of it); 409 NOT_IMPORTED with the reason
 *   POST   /api/maps/:id/showcase/quick                        admin  → 201 { showcase, chapters, via, fallback } — the quick version
 *          of a map with no showcase (services/showcaseQuick.ts); 409 when it has one
 *
 * A decision (and promoting a dive) needs a web session, like a fleet approval (#606): the
 * suggestion is a reader's untrusted text, and an agent deciding on it
 * could be talked into approving — so an API key or agent token gets 403
 * SHOWCASE_DECISION_NEEDS_SESSION before anything is read.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type {
  ShowcaseChapterInput,
  ShowcaseDecisionInput,
  ShowcaseDiveInput,
  ShowcaseSettingsInput,
  ShowcaseSuggestionInput,
  ShowcaseWrongCheckInput,
  ShowcaseWrongInput,
} from '@mindblown/core';
import { isAgentRequest } from '../auth.js';
import { guardMapRoutes } from '../lib/mapAccess.js';
import * as showcase from '../services/showcase.js';
import { askOwner, ShowcaseQuestionError } from '../services/showcaseQuestion.js';
import * as showcaseDraft from '../services/showcaseDraft.js';
import { buildQuickShowcase, ShowcaseQuickError } from '../services/showcaseQuick.js';
import { checkWrong, listWikiChangeRequests, reportWrong, ShowcaseWrongError } from '../services/showcaseWrong.js';

const ADMIN = { config: { mapAccess: 'admin' as const } };

function sendError(reply: FastifyReply, err: unknown) {
  if (err instanceof showcase.ShowcaseValidationError) {
    return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: err.message } });
  }
  if (err instanceof showcase.ShowcaseForbiddenError) return reply.status(403).send({ error: { code: 'FORBIDDEN', message: err.message } });
  if (err instanceof showcase.ShowcaseNotFoundError) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: err.message } });
  if (err instanceof showcase.ShowcaseConflictError) return reply.status(409).send({ error: { code: 'CONFLICT', message: err.message } });
  throw err;
}

type MapParams = { Params: { id: string } };
type ChapterParams = { Params: { id: string; chapterId: string } };
type DiveParams = { Params: { id: string; diveId: string } };

const needsSession = (reply: FastifyReply) =>
  reply.status(403).send({
    error: {
      code: 'SHOWCASE_DECISION_NEEDS_SESSION',
      message: 'Approving and rejecting showcase suggestions need a web session, not an API key — use the Showcase tab.',
    },
  });

export async function showcaseRoutes(app: FastifyInstance): Promise<void> {
  guardMapRoutes(app);
  const user = (req: { userId?: string }) => req.userId ?? null;

  app.get<MapParams>('/api/maps/:id/showcase', async (req, reply) => {
    return reply.send(await showcase.getShowcaseView(req.params.id, user(req)));
  });

  app.put<MapParams & { Body: ShowcaseSettingsInput }>('/api/maps/:id/showcase', ADMIN, async (req, reply) => {
    try {
      return reply.send({ showcase: await showcase.saveShowcase(req.params.id, user(req), req.body ?? {}) });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post<MapParams & { Body: ShowcaseChapterInput }>('/api/maps/:id/showcase/chapters', ADMIN, async (req, reply) => {
    try {
      return reply.status(201).send({ chapter: await showcase.createChapter(req.params.id, req.body ?? {}) });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.patch<ChapterParams & { Body: ShowcaseChapterInput }>('/api/maps/:id/showcase/chapters/:chapterId', ADMIN, async (req, reply) => {
    try {
      return reply.send({ chapter: await showcase.updateChapter(req.params.id, req.params.chapterId, req.body ?? {}) });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete<ChapterParams>('/api/maps/:id/showcase/chapters/:chapterId', ADMIN, async (req, reply) => {
    try {
      await showcase.deleteChapter(req.params.id, req.params.chapterId);
      return reply.status(204).send();
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Diving in is what a reader does: view is enough (publishing a dive stays admin-only in the service).
  app.post<ChapterParams & { Body: ShowcaseDiveInput & { state?: 'private' | 'published' } }>(
    '/api/maps/:id/showcase/chapters/:chapterId/dives',
    { config: { mapAccess: 'view' as const } },
    async (req, reply) => {
      try {
        const dive = await showcase.createDive(req.params.id, req.params.chapterId, user(req), req.body ?? ({} as ShowcaseDiveInput));
        return reply.status(201).send({ dive });
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  app.post<ChapterParams & { Body: { title?: unknown } }>('/api/maps/:id/showcase/chapters/:chapterId/dives/open', { config: { mapAccess: 'view' as const } }, async (req, reply) => {
    try {
      return reply.send(await showcase.openDiveTopic(req.params.id, req.params.chapterId, user(req), req.body?.title));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post<DiveParams>('/api/maps/:id/showcase/dives/:diveId/opened', { config: { mapAccess: 'view' as const } }, async (req, reply) => {
    try {
      await showcase.markDiveOpened(req.params.id, req.params.diveId, user(req));
      return reply.status(204).send();
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post<DiveParams>('/api/maps/:id/showcase/dives/:diveId/publish', ADMIN, async (req, reply) => {
    if (isAgentRequest(req)) return needsSession(reply);
    try {
      await showcase.publishDive(req.params.id, req.params.diveId);
      return reply.status(204).send();
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post<{ Params: { id: string; kind: string; sectionId: string } }>(
    '/api/maps/:id/showcase/sections/:kind/:sectionId/fresh',
    ADMIN,
    async (req, reply) => {
      try {
        await showcase.markSectionFresh(req.params.id, req.params.kind, req.params.sectionId);
        return reply.status(204).send();
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  app.get<MapParams>('/api/maps/:id/showcase/review', ADMIN, async (req, reply) => {
    return reply.send(await showcase.getReview(req.params.id));
  });

  app.get<MapParams & { Querystring: { status?: string } }>('/api/maps/:id/showcase/suggestions', async (req, reply) => {
    try {
      return reply.send({ suggestions: await showcase.listSuggestions(req.params.id, user(req), { status: req.query.status }) });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Suggesting is what a reader does too; the owner decides in the review.
  app.post<MapParams & { Body: ShowcaseSuggestionInput }>('/api/maps/:id/showcase/suggestions', { config: { mapAccess: 'view' as const } }, async (req, reply) => {
    try {
      const suggestion = await showcase.createSuggestion(req.params.id, user(req), req.body ?? ({} as ShowcaseSuggestionInput));
      return reply.status(201).send({ suggestion });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post<{ Params: { id: string; suggestionId: string }; Body: Partial<ShowcaseDecisionInput> }>(
    '/api/maps/:id/showcase/suggestions/:suggestionId/decision',
    ADMIN,
    async (req, reply) => {
      if (isAgentRequest(req)) return needsSession(reply);
      try {
        const { decision, text, title, body } = req.body ?? {};
        const suggestion = await showcase.decideSuggestion(req.params.id, user(req), req.params.suggestionId, decision, { text, title, body });
        return reply.send({ suggestion });
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  // Asking is what a reader does: view is enough (the default for a POST is edit).
  app.post<MapParams & { Body: { question?: unknown; context?: unknown } }>(
    '/api/maps/:id/showcase/questions',
    { config: { mapAccess: 'view' as const } },
    async (req, reply) => {
      if (!req.userId) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
      try {
        return reply.status(201).send(await askOwner(req.params.id, req.userId, req.body ?? {}));
      } catch (err) {
        if (err instanceof ShowcaseQuestionError) return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
        throw err;
      }
    },
  );
  // "This is wrong" is what a reader does: view is enough. The trust policy (ticket) or the owner (text fix) decides.
  const READER = { config: { mapAccess: 'view' as const } };
  const wrongError = (reply: FastifyReply, err: unknown) => {
    if (err instanceof ShowcaseWrongError) return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
    throw err;
  };
  app.post<MapParams & { Body: ShowcaseWrongCheckInput }>('/api/maps/:id/showcase/wrong/check', READER, async (req, reply) => {
    if (!req.userId) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
    try {
      return reply.send(await checkWrong(req.params.id, req.userId, req.body ?? ({} as ShowcaseWrongCheckInput)));
    } catch (err) {
      return wrongError(reply, err);
    }
  });
  app.post<MapParams & { Body: ShowcaseWrongInput }>('/api/maps/:id/showcase/wrong', READER, async (req, reply) => {
    if (!req.userId) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
    try {
      return reply.status(201).send(await reportWrong(req.params.id, req.userId, req.body ?? ({} as ShowcaseWrongInput)));
    } catch (err) {
      return wrongError(reply, err);
    }
  });
  app.get<MapParams>('/api/maps/:id/docs/change-requests', READER, async (req, reply) => {
    return reply.send({ changeRequests: await listWikiChangeRequests(req.params.id) });
  });

  app.get<MapParams>('/api/maps/:id/showcase/draft', ADMIN, async (req, reply) => {
    const ready = await showcaseDraft.showcaseDraftReadiness(req.params.id);
    if (!ready) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: `Map ${req.params.id} not found` } });
    return reply.send(ready);
  });

  app.post<MapParams & { Body: { audience?: unknown } }>('/api/maps/:id/showcase/draft', ADMIN, async (req, reply) => {
    try {
      const { node, created, docsFill } = await showcaseDraft.startShowcaseDraft(req.params.id, user(req), req.body ?? {});
      return reply.status(created ? 201 : 200).send({ node, created, docsFill });
    } catch (err) {
      if (err instanceof showcaseDraft.ShowcaseDraftError) {
        return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
      }
      throw err;
    }
  });

  app.post<MapParams>('/api/maps/:id/showcase/draft/import', ADMIN, async (req, reply) => {
    const r = await showcaseDraft.importShowcaseDraft(req.params.id, null);
    if (!r.imported) return reply.status(409).send({ error: { code: 'NOT_IMPORTED', message: r.reason } });
    return reply.send({ imported: true, chapters: r.chapters, openQuestions: r.openQuestions });
  });

  app.post<MapParams>('/api/maps/:id/showcase/quick', ADMIN, async (req, reply) => {
    try {
      return reply.status(201).send(await buildQuickShowcase(req.params.id));
    } catch (err) {
      if (err instanceof ShowcaseQuickError) return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
      throw err;
    }
  });
}
