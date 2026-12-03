/**
 * Ask writes the docs (Showcase 15; services/askDocs.ts).
 *
 *   POST /api/maps/:id/showcase/ask/docs                       view   { question } → 201 DocChange
 *        "Add this to the docs": written from the code, checked, opened as a
 *        PR and merged on its own when every guard holds (else it waits)
 *   GET  /api/maps/:id/showcase/doc-changes                    admin  → { changes } (the review's "Docs written from questions")
 *   POST /api/maps/:id/showcase/doc-changes/:changeId/revert   admin  → DocChange with its revert PR
 *
 * Asking is what a reader does: view is enough — the guards, not the
 * reader, decide whether it merges.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { DocChangeInput } from '@mindblown/core';
import { guardMapRoutes } from '../lib/mapAccess.js';
import { addAnswerToDocs, AskDocsError, listDocChanges, revertDocChange } from '../services/askDocs.js';

type MapParams = { Params: { id: string } };

function sendError(reply: FastifyReply, err: unknown) {
  if (err instanceof AskDocsError) return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
  throw err;
}

const unauthorized = (reply: FastifyReply) => reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });

export async function askDocsRoutes(app: FastifyInstance): Promise<void> {
  guardMapRoutes(app);

  app.post<MapParams & { Body: DocChangeInput }>('/api/maps/:id/showcase/ask/docs', { config: { mapAccess: 'view' as const } }, async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    try {
      return reply.status(201).send(await addAnswerToDocs(req.params.id, req.userId, req.body ?? ({} as DocChangeInput)));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get<MapParams>('/api/maps/:id/showcase/doc-changes', { config: { mapAccess: 'admin' as const } }, async (req, reply) => {
    return reply.send({ changes: await listDocChanges(req.params.id) });
  });

  app.post<{ Params: { id: string; changeId: string }; Body: { reason?: unknown } }>(
    '/api/maps/:id/showcase/doc-changes/:changeId/revert',
    { config: { mapAccess: 'admin' as const } },
    async (req, reply) => {
      if (!req.userId) return unauthorized(reply);
      try {
        return reply.send(await revertDocChange(req.params.id, req.userId, req.params.changeId, (req.body ?? {}).reason));
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );
}
