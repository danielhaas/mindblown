/**
 * Products (Products epic) — what several maps together build.
 *
 *   GET    /api/products      — products the caller owns or one of whose maps they can view
 *   POST   /api/products      — create one; the caller becomes its owner
 *   GET    /api/products/:id  — one product (owner, or view on one of its maps)
 *   GET    /api/products/:id/overview — per visible map + combined: finish, remaining, health, risks
 *   PATCH  /api/products/:id  — rename (owner)
 *   DELETE /api/products/:id  — delete (owner); its maps fall back to no product (broadcast)
 *
 * A map joins a product through PUT /api/maps/:id { productId } — see
 * routes/maps.ts and services/products `authorizeMapProductChange`.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import * as productDb from '../db/products.js';
import * as productService from '../services/products.js';
import { getProductOverview } from '../services/productOverview.js';
import { isFleetUser } from '../db/fleets.js';
import { broadcast } from '../ws.js';

const unauthorized = (reply: FastifyReply) =>
  reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });

const sendAccessError = (reply: FastifyReply, e: productService.ProductAccessError) =>
  reply.status(e.status).send({ error: { code: e.code, message: e.message } });

const isAccessError = (v: object): v is productService.ProductAccessError => 'status' in v && 'code' in v;

export async function productRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/products', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    return reply.send(await productService.listProductsForUser(req.userId));
  });

  app.post('/api/products', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    // A fleet key reaches only its connected maps (#481); it owns nothing.
    if (await isFleetUser(req.userId)) {
      return reply.status(403).send({ error: { code: 'FORBIDDEN', message: 'A fleet key cannot create products' } });
    }
    const body = (req.body ?? {}) as { name?: unknown; workspaceId?: unknown };
    const checked = productService.validateProductName(body.name);
    if ('error' in checked) return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: checked.error } });
    if (body.workspaceId !== undefined && !productDb.isProductId(body.workspaceId)) {
      return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'workspaceId must be a workspace id' } });
    }
    let product;
    try {
      product = await productDb.createProduct({
        name: checked.name,
        ownerId: req.userId,
        workspaceId: body.workspaceId as string | undefined,
      });
    } catch (e) {
      // A well-formed workspaceId that names no workspace: the FK refuses (23503).
      const err = e as { code?: string; cause?: { code?: string } };
      if (err.code === '23503' || err.cause?.code === '23503') {
        return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'workspaceId names no workspace' } });
      }
      throw e;
    }
    if (!product) {
      return reply.status(400).send({ error: { code: 'NO_WORKSPACE', message: 'No workspace found. Create a workspace first.' } });
    }
    return reply.status(201).send({ ...product, maps: [], isOwner: true });
  });

  app.get<{ Params: { id: string } }>('/api/products/:id', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const view = await productService.getProductForUser(req.userId, req.params.id);
    return isAccessError(view) ? sendAccessError(reply, view) : reply.send(view);
  });

  // Products 2/7: per map the reader can view and combined — done when, how much is left, what is at risk.
  app.get<{ Params: { id: string } }>('/api/products/:id/overview', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const overview = await getProductOverview(req.userId, req.params.id, req.log);
    return isAccessError(overview) ? sendAccessError(reply, overview) : reply.send(overview);
  });

  app.patch<{ Params: { id: string } }>('/api/products/:id', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const owned = await productService.requireProductOwner(req.userId, req.params.id);
    if (isAccessError(owned)) return sendAccessError(reply, owned);
    const checked = productService.validateProductName(((req.body ?? {}) as { name?: unknown }).name);
    if ('error' in checked) return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: checked.error } });
    await productDb.renameProduct(req.params.id, checked.name);
    const view = await productService.getProductForUser(req.userId, req.params.id);
    return isAccessError(view) ? sendAccessError(reply, view) : reply.send(view);
  });

  app.delete<{ Params: { id: string } }>('/api/products/:id', async (req, reply) => {
    if (!req.userId) return unauthorized(reply);
    const result = await productService.deleteProductForUser(req.userId, req.params.id);
    if (!Array.isArray(result)) return sendAccessError(reply, result);
    for (const map of result) broadcast(map.id, { type: 'map:updated', map });
    return reply.status(204).send();
  });
}
