/**
 * Wiki topics (services/wikiTopics.ts). Reading them is GET /api/maps/:id/docs:
 * `topics` in order and `topicId` on each page, for anyone who may see the page.
 * Everything here needs edit on the map. When the map's product has one topic
 * list for all its maps (routes/productWiki.ts), these work on that list, and
 * changing the list itself (not a page's topic) is its owner's: 403 otherwise,
 * whatever the name. A topic of it the caller does not get (services/
 * wikiTopicSharing) is a 404, as one that is not there.
 *
 *   POST   /api/maps/:id/wiki/topics            { names: string[] } → 201 { topics } — added at the end, in this order; 409 EXISTS
 *   PATCH  /api/maps/:id/wiki/topics/:topicId   { name?, position?, forProduct? } → { topics } — position 1 = first; forProduct: on a product's list only
 *   DELETE /api/maps/:id/wiki/topics/:topicId   → { topics } — its pages are "Not sorted yet" again
 *   PUT    /api/maps/:id/wiki/page-topic        { path, topicId | null } → { path, topic }
 *   PUT    /api/maps/:id/wiki/topics/:topicId/first-pages  { pages: path[] } → { topic, pages } — up to 3 of the topic's pages that come first, in order; [] = none.
 *          GET …/docs has them as `topicFirst` on the page, 1 = first. On a product's list the picks of its other maps stay (routes/productWiki.ts sets all)
 *
 *   POST   /api/maps/:id/wiki/topic-suggestion                         → 201 { suggestion } — the map's AI proposes; nothing changes yet (503 AI_POLICY, 502 AI_FAILED)
 *          { structure: true }: what the map has none of, topics and/or "Start here" pages; one that waits comes back as it is (409 when nothing is missing)
 *   GET    /api/maps/:id/wiki/topic-suggestion                         → { suggestion | null } — the one that waits; `pages[].from` = the topic a page would leave, `reason` = why
 *   POST   /api/maps/:id/wiki/topic-suggestion/:suggestionId/approve   { topics: string[], pages: { path, topic | null }[], startHere?: path[] } → { topics } — applies exactly this; null leaves a page as it is, also in the topic it has
 *   DELETE /api/maps/:id/wiki/topic-suggestion/:suggestionId           → 204 — changes no page, and it stays away until its pages or topics change clearly
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { guardMapRoutes } from '../lib/mapAccess.js';
import { AiPolicyError } from '../ai/policy.js';
import { RepoDocsError } from '../services/repoDocs.js';
import {
  addWikiTopics,
  approveWikiTopicSuggestion,
  deleteWikiTopic,
  dropWikiTopicSuggestion,
  getWikiTopicSuggestion,
  setWikiFirstPages,
  setWikiPageTopic,
  suggestWikiStructure,
  suggestWikiTopics,
  updateWikiTopic,
  WikiTopicError,
} from '../services/wikiTopics.js';
import { aiOfRequest } from '../services/wikiTopicSharing.js';

type MapParams = { id: string };
/** The suggestion names pages readers may not see: not a `view` read like other GETs. */
const EDIT = { config: { mapAccess: 'edit' as const } };

function sendError(reply: FastifyReply, err: unknown) {
  if (err instanceof WikiTopicError || err instanceof RepoDocsError) return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
  if (err instanceof AiPolicyError) return reply.status(503).send({ error: { code: 'AI_POLICY', policy: err.policy, message: err.message } });
  throw err;
}

export async function wikiTopicRoutes(app: FastifyInstance): Promise<void> {
  guardMapRoutes(app);

  app.post<{ Params: MapParams; Body: { names?: unknown } | null }>('/api/maps/:id/wiki/topics', async (req, reply) => {
    try {
      return reply.status(201).send({ topics: await addWikiTopics(req.params.id, req.userId!, req.body?.names, aiOfRequest(req)) });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.patch<{ Params: MapParams & { topicId: string }; Body: { name?: unknown; position?: unknown; forProduct?: unknown } | null }>('/api/maps/:id/wiki/topics/:topicId', async (req, reply) => {
    try {
      return reply.send({ topics: await updateWikiTopic(req.params.id, req.userId!, req.params.topicId, req.body ?? {}, aiOfRequest(req)) });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete<{ Params: MapParams & { topicId: string } }>('/api/maps/:id/wiki/topics/:topicId', async (req, reply) => {
    try {
      return reply.send({ topics: await deleteWikiTopic(req.params.id, req.userId!, req.params.topicId, aiOfRequest(req)) });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.put<{ Params: MapParams; Body: { path?: unknown; topicId?: unknown } | null }>('/api/maps/:id/wiki/page-topic', async (req, reply) => {
    try {
      return reply.send(await setWikiPageTopic(req.params.id, req.userId!, req.body ?? {}, aiOfRequest(req)));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.put<{ Params: MapParams & { topicId: string }; Body: { pages?: unknown } | null }>('/api/maps/:id/wiki/topics/:topicId/first-pages', async (req, reply) => {
    try {
      return reply.send(await setWikiFirstPages(req.params.id, req.userId!, req.params.topicId, req.body?.pages, aiOfRequest(req)));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post<{ Params: MapParams; Body: { structure?: unknown } | null }>('/api/maps/:id/wiki/topic-suggestion', async (req, reply) => {
    try {
      const suggest = req.body?.structure === true ? suggestWikiStructure : suggestWikiTopics;
      return reply.status(201).send({ suggestion: await suggest(req.params.id, req.userId!, aiOfRequest(req)) });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get<{ Params: MapParams }>('/api/maps/:id/wiki/topic-suggestion', EDIT, async (req, reply) => {
    try {
      return reply.send({ suggestion: await getWikiTopicSuggestion(req.params.id, req.userId!, aiOfRequest(req)) });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post<{ Params: MapParams & { suggestionId: string }; Body: { topics?: unknown; pages?: unknown; startHere?: unknown } | null }>(
    '/api/maps/:id/wiki/topic-suggestion/:suggestionId/approve',
    async (req, reply) => {
      try {
        return reply.send({ topics: await approveWikiTopicSuggestion(req.params.id, req.userId!, req.params.suggestionId, req.body ?? {}, aiOfRequest(req)) });
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  app.delete<{ Params: MapParams & { suggestionId: string } }>('/api/maps/:id/wiki/topic-suggestion/:suggestionId', async (req, reply) => {
    try {
      await dropWikiTopicSuggestion(req.params.id, req.params.suggestionId);
      return reply.status(204).send();
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
