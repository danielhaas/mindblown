import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { isTokenRevoked, verifyToken, type JwtPayload } from '../auth.js';
import { API_KEY_PREFIX, validateApiKey } from '../lib/apiKeys.js';
import { isMediaPlaybackPath, isPublicMediaPath } from '../lib/media.js';
import { resolveViewAs, viewAsRefusal } from '../lib/viewAs.js';

declare module 'fastify' {
  interface FastifyRequest {
    userId?: string;
    /** How the request was authenticated. Routes that mutate auth state (e.g.
     * minting more API keys) consult this so a leaked key can't bootstrap
     * fresh keys. */
    authSource?: 'jwt' | 'api-key';
    /** Who is behind the request: a person in the browser (an interactive
     * session JWT) or a robot (API key, the /mcp loopback JWT, a headless
     * long-lived token). Unauthenticated = undefined, treated as a robot
     * by the archive guard. */
    actor?: 'person' | 'agent';
  }
}

/**
 * JWT (or API-key) authentication preHandler hook.
 *
 * Extracts the Bearer token from the Authorization header. If it starts with
 * the `mb_` API-key prefix, it's looked up as an API key; otherwise it's
 * treated as a session JWT. On success, attaches `userId` + `authSource` to
 * the request.
 */
async function authPreHandler(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    // Allow unauthenticated requests — routes check req.userId when needed
    return;
  }

  const token = authHeader.slice(7);

  if (token.startsWith(API_KEY_PREFIX)) {
    const result = await validateApiKey(token);
    if (!result) {
      return reply.status(401).send({
        error: { code: 'INVALID_API_KEY', message: 'Invalid or revoked API key' },
      });
    }
    req.userId = result.userId;
    req.authSource = 'api-key';
    req.actor = 'agent';
    return;
  }

  let payload: JwtPayload & { iat?: number; exp?: number };
  try {
    payload = verifyToken(token) as JwtPayload & { iat?: number; exp?: number };
  } catch {
    const viewAs = await resolveViewAs(token);
    if (!viewAs) {
      return reply.status(401).send({
        error: { code: 'UNAUTHORIZED', message: 'Invalid or expired token' },
      });
    }
    const refusal = viewAsRefusal({ method: req.method, routePattern: req.routeOptions.url ?? '', query: req.query });
    if (refusal) return reply.status(403).send({ error: refusal });
    // 'person': the admin should see what the person sees, not the agent's cut.
    req.userId = viewAs.userId;
    req.authSource = 'jwt';
    req.actor = 'person';
    return;
  }
  // Issued before the user's last password change or admin reset (#315).
  if (await isTokenRevoked(payload.userId, payload.iat)) {
    return reply.status(401).send({
      error: { code: 'TOKEN_REVOKED', message: 'This session ended when the password was changed — sign in again' },
    });
  }
  req.userId = payload.userId;
  req.authSource = 'jwt';
  // A person holds an interactive session token: no `kind`, and a
  // lifetime of JWT_EXPIRES_IN (days, not a year). Long-lived tokens
  // minted before `kind` existed carry no marker, so the lifetime is
  // the tie-breaker — anything living longer than 8 days is a script.
  const lifetimeSec = payload.exp != null && payload.iat != null ? payload.exp - payload.iat : 0;
  req.actor = payload.kind || lifetimeSec > 8 * 86_400 ? 'agent' : 'person';
}

/**
 * Register the auth middleware on all protected routes.
 * Skips /api/auth/*, /api/health and /api/version.
 */
export async function registerAuthMiddleware(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', async (req, reply) => {
    const url = req.url;

    // Skip auth for public routes
    if (
      url.startsWith('/api/auth/register') ||
      url.startsWith('/api/auth/login') ||
      url.startsWith('/api/auth/github/install/callback') ||
      url.startsWith('/api/health') ||
      url === '/api/version' ||
      url.startsWith('/api/version?') ||
      url.startsWith('/api/webhooks/') ||
      url.startsWith('/ws/') ||
      // Calendar feeds authenticate via a per-map HMAC token on the
      // query string — external calendar clients (Google, Apple,
      // Outlook) can't send Bearer headers.
      /\/api\/maps\/[^/]+\/calendar\.ics(\?|$)/.test(url)
    ) {
      return;
    }

    // Uploaded media plays back without a credential: a `<video src=…>`
    // cannot send an Authorization header, and the app holds its JWT in
    // localStorage rather than a cookie. The 160-bit id in the path is the
    // access control — see the note in lib/media.ts.
    //
    // Two narrowings, both load-bearing: GET/HEAD only, so `POST
    // /api/media` still goes through auth and only a logged-in user can
    // put bytes on the disk; and the exact minted-URL shape, so a route
    // added under this prefix later isn't public by accident.
    //
    // Since #292 (decision D) only video and images: every other stored
    // file needs a credential. A browser that opens such a link with none
    // (a link in a Word export, a mail, an issue) is sent into the app,
    // which downloads it with the person's own session — the link keeps
    // working for anyone allowed to see it, and only for them.
    if ((req.method === 'GET' || req.method === 'HEAD') && isMediaPlaybackPath(url)) {
      if (isPublicMediaPath(url)) return;
      if (!req.headers.authorization && /text\/html/.test(String(req.headers.accept ?? ''))) {
        return reply.redirect(`/?download=${encodeURIComponent(url.split(/[?#]/)[0])}`, 302);
      }
      return authPreHandler(req, reply);
    }

    // /mcp does its own auth + returns JSON-RPC-shaped errors. We skip the
    // generic middleware so a 401 there isn't the {error:{code,message}}
    // shape that confuses MCP clients.
    if (url.startsWith('/mcp')) {
      return;
    }

    // Apply auth to all /api/ routes.
    if (url.startsWith('/api/')) {
      return authPreHandler(req, reply);
    }
  });
}
