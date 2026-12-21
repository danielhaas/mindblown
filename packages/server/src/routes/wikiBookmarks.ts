/**
 * Wiki bookmarks 2/3 — "My bookmarks" in the Wiki sidebar.
 *
 *   GET    /api/maps/:id/wiki/bookmarks               view → { bookmarks: WikiBookmark[] } — yours + the team's, `scope` on each
 *   POST   /api/maps/:id/wiki/bookmarks               view → { bookmark, created } — { docPath, headingId?, label? }; 201 new, 200 already there
 *   DELETE /api/maps/:id/wiki/bookmarks/:bookmarkId   view → 204 — only your own
 *
 * View is enough for every route: a view-only reader keeps a personal
 * list. Rules live in services/wikiBookmarks.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { guardMapRoutes } from '../lib/mapAccess.js';
import { addWikiBookmark, listWikiBookmarks, removeWikiBookmark, WikiBookmarkError, type AddWikiBookmarkInput } from '../services/wikiBookmarks.js';

const VIEW = { config: { mapAccess: 'view' as const } };

function sendError(reply: FastifyReply, err: unknown) {
  if (err instanceof WikiBookmarkError) return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
  throw err;
}

export async function wikiBookmarkRoutes(app: FastifyInstance): Promise<void> {
  guardMapRoutes(app);

  app.get<{ Params: { id: string } }>('/api/maps/:id/wiki/bookmarks', async (req, reply) => {
    return reply.send({ bookmarks: await listWikiBookmarks(req.params.id, req.userId!) });
  });

  app.post<{ Params: { id: string }; Body: AddWikiBookmarkInput }>('/api/maps/:id/wiki/bookmarks', VIEW, async (req, reply) => {
    try {
      const { bookmark, created } = await addWikiBookmark(req.params.id, req.userId!, req.body ?? {});
      return reply.status(created ? 201 : 200).send({ bookmark, created });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete<{ Params: { id: string; bookmarkId: string } }>('/api/maps/:id/wiki/bookmarks/:bookmarkId', VIEW, async (req, reply) => {
    try {
      await removeWikiBookmark(req.params.id, req.userId!, req.params.bookmarkId);
      return reply.status(204).send();
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
