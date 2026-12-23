/**
 * The Wiki setup card (services/wikiSetup.ts; rules in core wikiSetup.ts).
 *
 *   GET  /api/maps/:id/wiki-setup             admin → WikiSetupStatus (every step: done / open / not possible)
 *   PUT  /api/maps/:id/wiki-setup/dismissed   admin { dismissed: step ids } → { dismissed }
 *   POST /api/maps/:id/wiki-setup/reader-fix  admin → 201 { node, created, hits, message } (ticket filed) | 200 (under way, or nothing to fix)
 *
 * The other buttons of the card use the routes that already do the work:
 * POST …/showcase/docs-fill, POST …/wiki/topic-suggestion { structure: true },
 * POST …/showcase/draft, PATCH /api/maps/:id
 * { docDriftSweep }, PUT …/weekly-digest; publishing the tour stays the
 * owner's click in the tour.
 */
import type { FastifyInstance } from 'fastify';
import { guardMapRoutes } from '../lib/mapAccess.js';
import { fileReaderFix, setWikiSetupDismissed, wikiSetupStatus, WikiSetupError } from '../services/wikiSetup.js';

type MapParams = { Params: { id: string } };
const ADMIN = { config: { mapAccess: 'admin' as const } };

export async function wikiSetupRoutes(app: FastifyInstance): Promise<void> {
  guardMapRoutes(app);

  app.get<MapParams>('/api/maps/:id/wiki-setup', ADMIN, async (req, reply) => {
    const status = await wikiSetupStatus(req.params.id);
    if (!status) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: `Map ${req.params.id} not found` } });
    return reply.send(status);
  });

  app.put<MapParams & { Body: { dismissed?: unknown } }>('/api/maps/:id/wiki-setup/dismissed', ADMIN, async (req, reply) => {
    try {
      return reply.send({ dismissed: await setWikiSetupDismissed(req.params.id, req.body?.dismissed) });
    } catch (err) {
      if (err instanceof WikiSetupError) return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
      throw err;
    }
  });

  app.post<MapParams>('/api/maps/:id/wiki-setup/reader-fix', ADMIN, async (req, reply) => {
    try {
      const out = await fileReaderFix(req.params.id, req.userId ?? null);
      return reply.status(out.created ? 201 : 200).send(out);
    } catch (err) {
      if (err instanceof WikiSetupError) return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
      throw err;
    }
  });
}
