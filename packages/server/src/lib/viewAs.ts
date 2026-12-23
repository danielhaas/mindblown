import { inArray } from 'drizzle-orm';
import { isTokenRevoked, verifyViewAsToken, type ViewAsPayload } from '../auth.js';
import { db } from '../db/connection.js';
import { users } from '../db/schema.js';

/**
 * "View as": an admin sees the app as another person sees it, read-only.
 * The session is a short JWT marked `typ: 'view-as'` (auth.ts), so every
 * verifier that does not know about it refuses it. The rules live here:
 * who may be viewed, and what a view-as request may reach.
 */

/** Only ordinary people: never another admin, never a fleet's service user. */
export function canBeViewedAs(user: { kind: string; isAdmin: boolean }): boolean {
  return user.kind === 'person' && !user.isAdmin;
}

/**
 * The session behind a view-as token, or null when it is not one, has
 * expired or no longer holds. Checked against the database on every
 * request: the admin still is one, and the viewed person still may be
 * viewed. A password change by the admin ends it like their own sessions.
 */
export async function resolveViewAs(token: string): Promise<ViewAsPayload | null> {
  let payload: ViewAsPayload;
  try {
    payload = verifyViewAsToken(token);
  } catch {
    return null;
  }
  if (await isTokenRevoked(payload.impersonatedBy, payload.iat)) return null;
  const rows = await db
    .select({ id: users.id, isAdmin: users.isAdmin, kind: users.kind })
    .from(users)
    .where(inArray(users.id, [payload.userId, payload.impersonatedBy]));
  const admin = rows.find((r) => r.id === payload.impersonatedBy);
  const target = rows.find((r) => r.id === payload.userId);
  return admin?.isAdmin && target && canBeViewedAs(target) ? payload : null;
}

/**
 * Reads that stay closed: the person's credentials and connected accounts,
 * and links that keep working after the session ends. Route patterns, not
 * raw URLs, so an encoded path cannot slip past.
 */
const PRIVATE_ROUTES = [
  /^\/api\/auth\/(?!me$)/, // connected GitHub/Gitea accounts; their status reads also write
  /^\/api\/integrations\//, // repositories listed with the person's own forge token
  /^\/api\/api-keys/,
  /^\/api\/fleets\/:id\/credentials/,
  /^\/api\/me\/slack/,
  /^\/api\/maps\/:id\/webhooks/,
  /^\/api\/maps\/:id\/calendar-url/, // a feed link that never expires
];

/** Why a view-as request is refused, or null when it may go on. */
export function viewAsRefusal(req: { method: string; routePattern: string; query: unknown }): { code: string; message: string } | null {
  // release-forecast?refresh=1 is a GET that stores a snapshot.
  const refresh = (req.query as { refresh?: unknown } | null | undefined)?.refresh;
  if ((req.method !== 'GET' && req.method !== 'HEAD') || refresh !== undefined) {
    return { code: 'VIEW_AS_READ_ONLY', message: 'You are viewing as someone else, which is read-only' };
  }
  if (PRIVATE_ROUTES.some((p) => p.test(req.routePattern))) {
    return { code: 'VIEW_AS_PRIVATE', message: 'Credentials and connected accounts are hidden while viewing as someone else' };
  }
  return null;
}
