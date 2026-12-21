/**
 * Wiki bookmarks — "My bookmarks" (2/3) and the team's "Start here" (3/3)
 * in the Wiki sidebar.
 *
 *   GET    /api/maps/:id/wiki/bookmarks               view → { bookmarks: WikiBookmark[] } — the team's then yours, each by position, `scope` on each
 *   POST   /api/maps/:id/wiki/bookmarks               view → { bookmark, created } — { docPath, headingId?, label?, scope? }; 201 new, 200 already there
 *   PATCH  /api/maps/:id/wiki/bookmarks/:bookmarkId   view → { bookmark } — { label?, position? }
 *   DELETE /api/maps/:id/wiki/bookmarks/:bookmarkId   view → 204
 *
 * View is enough for your own list: a view-only reader keeps a personal
 * list. `scope: 'team'` and changing a team bookmark need edit on the map
 * (403 otherwise). Rules live in services/wikiBookmarks.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { guardMapRoutes } from '../lib/mapAccess.js';
import { addWikiBookmark, listWikiBookmarks, removeWikiBookmark, updateWikiBookmark, WikiBookmarkError, type AddWikiBookmarkInput, type UpdateWikiBookmarkInput } from '../services/wikiBookmarks.js';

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

  app.patch<{ Params: { id: string; bookmarkId: string }; Body: UpdateWikiBookmarkInput }>('/api/maps/:id/wiki/bookmarks/:bookmarkId', VIEW, async (req, reply) => {
    try {
      return reply.send({ bookmark: await updateWikiBookmark(req.params.id, req.userId!, req.params.bookmarkId, req.body ?? {}) });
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
