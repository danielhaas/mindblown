/**
 * The product wiki (services/productWiki.ts, services/wikiTopics.ts): the
 * wikis of all maps of a product as one. No route here names a map, so none
 * has the map guard: the services check the product, and each map for itself.
 *
 *   GET    /api/products/:id/wiki                  → core ProductWiki: pages, topics, "Start here", the maps that can't be read
 *   GET    /api/products/:id/wiki/search?q=        → core ProductWikiSearch, best match first
 *
 * Pages that cover the same subject (services/wikiOverlaps.ts); saving asks for edit on each map that is changed:
 *   GET    /api/products/:id/wiki/overlaps         → core WikiOverlaps: the last check, the groups whose pages the reader can all open
 *   POST   /api/products/:id/wiki/overlaps/check   → 202, the same, running (owner); 409 while one runs
 *   POST   /api/products/:id/wiki/overlaps/:groupId/draft  { decision: 'main'|'merge', main, covered? } → core WikiOverlapDraft; saves nothing
 *   POST   /api/products/:id/wiki/overlaps/:groupId/decide { decision: 'keep' } or { decision, main, changes: [{ mapId, path, baseSha, text }] } → core WikiOverlaps
 *   DELETE /api/products/:id/wiki/main-page?mapId=&path=   → 204: the page has no main page any more
 *
 * The product's owner:
 *   PUT    /api/products/:id/wiki/shared-topics    { on } → { topics } — one topic list for all its maps, or each map's own again
 *   POST   /api/products/:id/wiki/topics           { names: string[] } → 201 { topics }; 409 NOT_SHARED while each map has its own
 *   PATCH  /api/products/:id/wiki/topics/:topicId  { name?, position?, forProduct? } → { topics } — forProduct: the mark "for the whole product"
 *   DELETE /api/products/:id/wiki/topics/:topicId  → { topics }
 *   POST   /api/products/:id/wiki/topic-suggestion → 201 { suggestion } — `path` of its pages is core productPageKey
 *   GET    /api/products/:id/wiki/topic-suggestion → { suggestion | null }
 *   POST   /api/products/:id/wiki/topic-suggestion/:suggestionId/approve { topics, pages } → { topics }
 *   DELETE /api/products/:id/wiki/topic-suggestion/:suggestionId → 204
 *
 * Who gets the name of which topic, a person or an AI (an API key, MCP), is
 * decided in services/wikiTopicSharing. The owner's topics say it: `sharing`.
 *
 * A page's topic is set on its map: PUT /api/maps/:id/wiki/page-topic.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AiPolicyError } from '../ai/policy.js';
import { getProductWiki, searchProductWiki } from '../services/productWiki.js';
import { RepoDocsError } from '../services/repoDocs.js';
import { decideWikiOverlap, draftWikiOverlap, getWikiOverlaps, removeWikiMainPage, startWikiOverlapCheck } from '../services/wikiOverlaps.js';
import {
  addProductWikiTopics,
  approveProductTopicSuggestion,
  deleteProductWikiTopic,
  dropProductTopicSuggestion,
  getProductTopicSuggestion,
  setProductSharedTopics,
  suggestProductTopics,
  updateProductWikiTopic,
  WikiTopicError,
} from '../services/wikiTopics.js';
import { aiOfRequest } from '../services/wikiTopicSharing.js';

type Req = FastifyRequest<{ Params: Record<string, string>; Querystring: { q?: string; mapId?: string; path?: string }; Body: Record<string, unknown> | null }>;

export async function productWikiRoutes(app: FastifyInstance): Promise<void> {
  /** Signed in, then the handler's answer; the services' refusals as they are. */
  const handle = (run: (req: Req, userId: string) => Promise<unknown>, status = 200) => async (request: FastifyRequest, reply: FastifyReply) => {
    const req = request as Req;
    if (!req.userId) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
    try {
      const res = await run(req, req.userId);
      if (res && typeof res === 'object' && 'status' in res && 'code' in res) {
        const denied = res as { status: number; code: string; message: string };
        return reply.status(denied.status).send({ error: { code: denied.code, message: denied.message } });
      }
      return reply.status(status).send(res);
    } catch (err) {
      if (err instanceof WikiTopicError || err instanceof RepoDocsError) return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
      if (err instanceof AiPolicyError) return reply.status(503).send({ error: { code: 'AI_POLICY', policy: err.policy, message: err.message } });
      throw err;
    }
  };

  app.get('/api/products/:id/wiki', handle((req, userId) => getProductWiki(userId, req.params.id, aiOfRequest(req))));
  app.get('/api/products/:id/wiki/search', handle(async (req, userId) => {
    if (typeof req.query.q !== 'string' || !req.query.q.trim()) throw new WikiTopicError(400, 'VALIDATION_ERROR', 'q is required');
    return searchProductWiki(userId, req.params.id, req.query.q);
  }));

  app.get('/api/products/:id/wiki/overlaps', handle((req, userId) => getWikiOverlaps(req.params.id, userId)));
  app.post('/api/products/:id/wiki/overlaps/check', handle((req, userId) => startWikiOverlapCheck(req.params.id, userId), 202));
  app.post('/api/products/:id/wiki/overlaps/:groupId/draft', handle((req, userId) => draftWikiOverlap(req.params.id, userId, req.params.groupId, req.body ?? {})));
  app.post('/api/products/:id/wiki/overlaps/:groupId/decide', { bodyLimit: 5 * 1024 * 1024 }, handle((req, userId) => {
    // As for a page's own save: from how the request was authenticated, never from the body.
    const webSession = req.authSource === 'jwt' && req.actor === 'person';
    return decideWikiOverlap(req.params.id, { userId, webSession }, req.params.groupId, req.body ?? {});
  }));
  app.delete('/api/products/:id/wiki/main-page', handle((req, userId) => removeWikiMainPage(req.params.id, userId, req.query), 204));

  app.put('/api/products/:id/wiki/shared-topics', handle(async (req, userId) => ({ topics: await setProductSharedTopics(req.params.id, userId, req.body?.on, aiOfRequest(req)) })));
  app.post('/api/products/:id/wiki/topics', handle(async (req, userId) => ({ topics: await addProductWikiTopics(req.params.id, userId, req.body?.names, aiOfRequest(req)) }), 201));
  app.patch('/api/products/:id/wiki/topics/:topicId', handle(async (req, userId) => ({ topics: await updateProductWikiTopic(req.params.id, userId, req.params.topicId, req.body ?? {}, aiOfRequest(req)) })));
  app.delete('/api/products/:id/wiki/topics/:topicId', handle(async (req, userId) => ({ topics: await deleteProductWikiTopic(req.params.id, userId, req.params.topicId, aiOfRequest(req)) })));

  app.post('/api/products/:id/wiki/topic-suggestion', handle(async (req, userId) => ({ suggestion: await suggestProductTopics(req.params.id, userId, aiOfRequest(req)) }), 201));
  app.get('/api/products/:id/wiki/topic-suggestion', handle(async (req, userId) => ({ suggestion: await getProductTopicSuggestion(req.params.id, userId, aiOfRequest(req)) })));
  app.post('/api/products/:id/wiki/topic-suggestion/:suggestionId/approve', handle(async (req, userId) => ({
    topics: await approveProductTopicSuggestion(req.params.id, userId, req.params.suggestionId, req.body ?? {}, aiOfRequest(req)),
  })));
  app.delete('/api/products/:id/wiki/topic-suggestion/:suggestionId', handle((req, userId) => dropProductTopicSuggestion(req.params.id, userId, req.params.suggestionId), 204));
}
