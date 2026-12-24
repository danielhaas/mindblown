/**
 * The product wiki (services/productWiki.ts, services/wikiTopics.ts): the
 * wikis of all maps of a product as one. No route here names a map, so none
 * has the map guard: the services check the product, and each map for itself.
 *
 *   GET    /api/products/:id/wiki                  → core ProductWiki: pages, topics, "Start here", the maps that can't be read
 *   GET    /api/products/:id/wiki/search?q=        → core ProductWikiSearch, best match first
 *
 * Ask (services/productAsk.ts): one answer from all the maps the reader can open.
 *   GET    /api/products/:id/wiki/ask              → core ProductAskInfo: is there an AI, which maps are left out
 *   POST   /api/products/:id/wiki/ask              { question, after?: askIds } → SSE: maps { maps }, delta { content }, tool_call { id, label },
 *                                                    tool_result { id }, answer (core ProductAskAnswer), done | error { message }
 *   GET    /api/products/:id/wiki/asks             → { asks }: one's own, and those whose maps one can all open and administers one of
 *   GET    /api/products/:id/wiki/asks/:askId      → ReaderAsk + its docChange, else 404
 *   POST   /api/products/:id/wiki/asks/:askId/docs { mapId? } → 201 DocChange; the asker's
 *   POST   /api/products/:id/wiki/asks/:askId/rating { rating, note? } → ReaderAsk; the asker's
 *
 * Pages that cover the same subject (services/wikiOverlaps.ts); saving asks for edit on each map that is changed:
 *   GET    /api/products/:id/wiki/overlaps         → core WikiOverlaps: the last check, the groups whose pages the reader can all open
 *   POST   /api/products/:id/wiki/overlaps/check   → 202, the same, running (owner); 409 while one runs
 *   POST   /api/products/:id/wiki/overlaps/:groupId/draft  { decision: 'main'|'merge', main, covered? } → core WikiOverlapDraft; saves nothing
 *   POST   /api/products/:id/wiki/overlaps/:groupId/decide { decision: 'keep' } or { decision, main, changes: [{ mapId, path, baseSha, text }] } → core WikiOverlaps
 *   DELETE /api/products/:id/wiki/main-page?mapId=&path=   → 204: the page has no main page any more
 *
 * Whoever can edit one of the maps, for its pages:
 *   PUT    /api/products/:id/wiki/topics/:topicId/first-pages  { pages: [{ mapId, path }] } → { topic, pages } — up to 3 pages of the topic that come first,
 *          in order (`topicFirst` on the page, 1 = first). Those of maps the caller can't edit must be named too, in the order they have (403)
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
import { openChatStream } from '../ai/chatRun.js';
import { AskDocsError } from '../services/askDocs.js';
import { addProductAskToDocs, getProductAsk, getProductAskInfo, listProductAsks, prepareProductAsk, runProductAsk } from '../services/productAsk.js';
import { getProductWiki, searchProductWiki } from '../services/productWiki.js';
import { AskRatingError, rateReaderAsk } from '../services/readerAsks.js';
import { RepoDocsError } from '../services/repoDocs.js';
import { decideWikiOverlap, draftWikiOverlap, getWikiOverlaps, removeWikiMainPage, startWikiOverlapCheck } from '../services/wikiOverlaps.js';
import {
  addProductWikiTopics,
  approveProductTopicSuggestion,
  deleteProductWikiTopic,
  dropProductTopicSuggestion,
  getProductTopicSuggestion,
  setProductFirstPages,
  setProductSharedTopics,
  suggestProductTopics,
  updateProductWikiTopic,
  WikiTopicError,
} from '../services/wikiTopics.js';
import { aiOfRequest } from '../services/wikiTopicSharing.js';

type Req = FastifyRequest<{ Params: Record<string, string>; Querystring: { q?: string; mapId?: string; path?: string }; Body: Record<string, unknown> | null }>;

export async function productWikiRoutes(app: FastifyInstance): Promise<void> {
  /** Signed in, then the handler's answer; the services' refusals as they are. */
  const handle = (run: (req: Req, userId: string, reply: FastifyReply) => Promise<unknown>, status = 200) => async (request: FastifyRequest, reply: FastifyReply) => {
    const req = request as Req;
    if (!req.userId) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
    try {
      const res = await run(req, req.userId, reply);
      // It streamed its answer.
      if (reply.raw.headersSent) return;
      if (res && typeof res === 'object' && 'status' in res && 'code' in res) {
        const denied = res as { status: number; code: string; message: string };
        return reply.status(denied.status).send({ error: { code: denied.code, message: denied.message } });
      }
      return reply.status(status).send(res);
    } catch (err) {
      if (err instanceof WikiTopicError || err instanceof RepoDocsError || err instanceof AskDocsError || err instanceof AskRatingError) return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
      if (err instanceof AiPolicyError) return reply.status(503).send({ error: { code: 'AI_POLICY', policy: err.policy, message: err.message } });
      throw err;
    }
  };

  app.get('/api/products/:id/wiki', handle((req, userId) => getProductWiki(userId, req.params.id, aiOfRequest(req))));
  app.get('/api/products/:id/wiki/search', handle(async (req, userId) => {
    if (typeof req.query.q !== 'string' || !req.query.q.trim()) throw new WikiTopicError(400, 'VALIDATION_ERROR', 'q is required');
    return searchProductWiki(userId, req.params.id, req.query.q);
  }));

  app.get('/api/products/:id/wiki/ask', handle((req, userId) => getProductAskInfo(userId, req.params.id)));
  app.post('/api/products/:id/wiki/ask', handle(async (req, userId, reply) => {
    // Refusals are a plain status; from then on the answer streams.
    const ask = await prepareProductAsk(userId, req.params.id, req.body ?? {});
    const stream = openChatStream(reply);
    try {
      await runProductAsk(ask, stream);
    } finally {
      stream.close();
    }
  }));
  app.get('/api/products/:id/wiki/asks', handle(async (req, userId) => ({ asks: await listProductAsks(userId, req.params.id) })));
  app.get('/api/products/:id/wiki/asks/:askId', handle((req, userId) => getProductAsk(userId, req.params.id, req.params.askId)));
  app.post('/api/products/:id/wiki/asks/:askId/docs', handle((req, userId) => addProductAskToDocs(userId, req.params.id, req.params.askId, req.body?.mapId), 201));
  app.post('/api/products/:id/wiki/asks/:askId/rating', handle((req, userId) => {
    const { rating, note } = req.body ?? {};
    if (rating !== 'up' && rating !== 'down' && rating !== null) throw new WikiTopicError(400, 'VALIDATION_ERROR', 'rating must be "up", "down" or null');
    return rateReaderAsk({ productId: req.params.id }, req.params.askId, userId, { rating, note: typeof note === 'string' ? note : null });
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

  app.put('/api/products/:id/wiki/topics/:topicId/first-pages', handle((req, userId) => setProductFirstPages(req.params.id, userId, req.params.topicId, req.body?.pages, aiOfRequest(req))));

  app.post('/api/products/:id/wiki/topic-suggestion', handle(async (req, userId) => ({ suggestion: await suggestProductTopics(req.params.id, userId, aiOfRequest(req)) }), 201));
  app.get('/api/products/:id/wiki/topic-suggestion', handle(async (req, userId) => ({ suggestion: await getProductTopicSuggestion(req.params.id, userId, aiOfRequest(req)) })));
  app.post('/api/products/:id/wiki/topic-suggestion/:suggestionId/approve', handle(async (req, userId) => ({
    topics: await approveProductTopicSuggestion(req.params.id, userId, req.params.suggestionId, req.body ?? {}, aiOfRequest(req)),
  })));
  app.delete('/api/products/:id/wiki/topic-suggestion/:suggestionId', handle((req, userId) => dropProductTopicSuggestion(req.params.id, userId, req.params.suggestionId), 204));
}
