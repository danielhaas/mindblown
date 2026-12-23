/**
 * Repo docs (#550) — the Docs tab and the list_docs / read_doc tools.
 *
 *   GET /api/maps/:id/docs                 → the markdown files on the default branch, with the wiki pages' titles and the map's wiki topics (services/wikiTopics)
 *   GET /api/maps/:id/docs/file?path=      → one of them, as text
 *   GET /api/maps/:id/docs/image?path=     → an image a doc embeds by relative path
 *   POST /api/maps/:id/docs/propose        → branch + commit + PR with an edited doc (#552), or a new one (baseSha: null);
 *                                            a person's save in the Wiki tab is merged at once (services/wikiEdits), `live` says so
 *   GET /api/maps/:id/repo/file?path=&offset=&limit=  → lines of any text file (read_repo_file)
 *   GET /api/maps/:id/repo/search?q=&pathGlob=        → matching lines (search_repo)
 *
 * The two /repo routes serve AI tools over MCP: besides view on the map
 * they pass the map's AI policy as a remote consumer — `local` and `none`
 * refuse (503 AI_POLICY, as routes/ai). The in-app chat calls the service
 * directly with the provider it runs on.
 *
 *   GET/PUT /api/maps/:id/docs/visibility  → what readers may see (admin, Team onboarding 2/6)
 *
 * Reads need view on the map (#403), the proposal edit. Rules and caching
 * live in services/repoDocs. A reader (below edit) is served only what the
 * map's reader-visibility setting lets them see (services/readerVisibility);
 * an editor's list marks the docs readers don't see.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { guardMapRoutes } from '../lib/mapAccess.js';
import { AiPolicyError } from '../ai/policy.js';
import { readRepoFile, searchRepo } from '../services/repoCode.js';
import { readerVisibilityView, readRepoDoc, readRepoImage, RepoDocsError } from '../services/repoDocs.js';
import { ReaderVisibilityError, saveReaderVisibility } from '../services/readerVisibility.js';
import { saveWikiEdit } from '../services/wikiEdits.js';
import { listDocsWithTopics, WikiTopicError } from '../services/wikiTopics.js';
import { aiOfRequest } from '../services/wikiTopicSharing.js';

const ADMIN = { config: { mapAccess: 'admin' as const } };

function sendError(reply: FastifyReply, err: unknown) {
  if (err instanceof RepoDocsError || err instanceof ReaderVisibilityError || err instanceof WikiTopicError) {
    return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
  }
  if (err instanceof AiPolicyError) {
    return reply.status(503).send({ error: { code: 'AI_POLICY', policy: err.policy, message: err.message } });
  }
  throw err;
}

function pathParam(path: string | undefined, reply: FastifyReply): string | null {
  if (!path) {
    reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'path is required' } });
    return null;
  }
  return path;
}

/** Absent → undefined; a positive integer → it; anything else → null (a 400). */
function intParam(value: string | undefined): number | undefined | null {
  if (value === undefined || value === '') return undefined;
  return /^[1-9]\d{0,8}$/.test(value) ? Number(value) : null;
}

export async function repoDocsRoutes(app: FastifyInstance): Promise<void> {
  guardMapRoutes(app);

  app.get<{ Params: { id: string } }>('/api/maps/:id/docs', async (req, reply) => {
    try {
      return reply.send(await listDocsWithTopics(req.params.id, req.userId ?? null, aiOfRequest(req)));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get<{ Params: { id: string }; Querystring: { path?: string } }>('/api/maps/:id/docs/file', async (req, reply) => {
    const path = pathParam(req.query.path, reply);
    if (!path) return reply;
    try {
      return reply.send(await readRepoDoc(req.params.id, path, req.userId ?? null));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get<{ Params: { id: string }; Querystring: { path?: string } }>('/api/maps/:id/docs/image', async (req, reply) => {
    const path = pathParam(req.query.path, reply);
    if (!path) return reply;
    try {
      const img = await readRepoImage(req.params.id, path, req.userId ?? null);
      const etag = `"${img.sha}"`;
      // no-cache = revalidate every time: an image changed upstream under the
      // same path shows at once, an unchanged one costs a 304.
      if (req.headers['if-none-match'] === etag) return reply.status(304).header('ETag', etag).header('Cache-Control', 'private, no-cache').send();
      return reply
        .header('Content-Type', img.contentType)
        // An SVG is a document: opened on its own it must not run script on our origin.
        .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'private, no-cache')
        .header('ETag', etag)
        .send(Buffer.from(img.bytes));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get<{ Params: { id: string }; Querystring: { path?: string; offset?: string; limit?: string } }>('/api/maps/:id/repo/file', async (req, reply) => {
    const path = pathParam(req.query.path, reply);
    if (!path) return reply;
    const offset = intParam(req.query.offset);
    const limit = intParam(req.query.limit);
    if (offset === null || limit === null) {
      return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'offset and limit must be positive integers' } });
    }
    try {
      return reply.send(await readRepoFile(req.params.id, path, { offset, limit }, 'remote', req.userId ?? null));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get<{ Params: { id: string }; Querystring: { q?: string; pathGlob?: string } }>('/api/maps/:id/repo/search', async (req, reply) => {
    if (!req.query.q) return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'q is required' } });
    try {
      return reply.send(await searchRepo(req.params.id, req.query.q, req.query.pathGlob, 'remote', req.userId ?? null));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // What readers may see: the owner's setting, edited from the Wiki tab.
  app.get<{ Params: { id: string } }>('/api/maps/:id/docs/visibility', ADMIN, async (req, reply) => {
    try {
      return reply.send(await readerVisibilityView(req.params.id, req.userId!));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.put<{ Params: { id: string }; Body: unknown }>('/api/maps/:id/docs/visibility', ADMIN, async (req, reply) => {
    try {
      await saveReaderVisibility(req.params.id, req.body ?? null);
      return reply.send(await readerVisibilityView(req.params.id, req.userId!));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Edit on the map (a POST — the guard's default). The body carries a
  // whole doc, so the limit sits above the 2 MB doc cap plus JSON escaping.
  app.post<{ Params: { id: string }; Body: { path?: unknown; text?: unknown; baseSha?: unknown; message?: unknown; topicId?: unknown } }>(
    '/api/maps/:id/docs/propose',
    { bodyLimit: 5 * 1024 * 1024 },
    async (req, reply) => {
      const { path, text, baseSha, message, topicId } = req.body ?? {};
      // A missing baseSha is refused, never read as null: an edit must not turn into a create.
      const base = baseSha === null || (typeof baseSha === 'string' && baseSha) ? baseSha : undefined;
      if (typeof path !== 'string' || !path || typeof text !== 'string' || base === undefined || (message !== undefined && typeof message !== 'string')) {
        return reply
          .status(400)
          .send({ error: { code: 'VALIDATION_ERROR', message: 'path, text and baseSha are required strings (baseSha: null creates a new page); message is an optional string' } });
      }
      if (topicId !== undefined && (typeof topicId !== 'string' || !topicId)) {
        return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'topicId is an optional topic id, for a new page' } });
      }
      try {
        // From how the request was authenticated, never from the body: an agent's edit waits for a person.
        const webSession = req.authSource === 'jwt' && req.actor === 'person';
        const res = await saveWikiEdit(req.params.id, { path, text, baseSha: base, message, topicId }, { userId: req.userId!, webSession });
        return reply.status(201).send(res);
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );
}

