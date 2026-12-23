import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import jwt from 'jsonwebtoken';
import type { FastifyInstance } from 'fastify';
import { db } from './db/connection.js';
import { users, pendingInvites } from './db/schema.js';
import { eq } from 'drizzle-orm';
import { resolvePendingInvites } from './db/permissions.js';

const scryptAsync = promisify(scrypt);

const JWT_SECRET = process.env.JWT_SECRET ?? 'mindblown-dev-secret-change-in-production';
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN ?? '7d';

// ── Password hashing ──────────────────────────────────────────────

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const derivedKey = (await scryptAsync(password, salt, 64)) as Buffer;
  return `${salt}:${derivedKey.toString('hex')}`;
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  const [salt, key] = hash.split(':');
  const derivedKey = (await scryptAsync(password, salt, 64)) as Buffer;
  const keyBuffer = Buffer.from(key, 'hex');
  return timingSafeEqual(derivedKey, keyBuffer);
}

// ── JWT ───────────────────────────────────────────────────────────

export interface JwtPayload {
  userId: string;
  email: string;
  /**
   * What holds the token. Absent = an interactive session from the
   * login flow (a person in the browser). `loopback` = the short-lived
   * JWT the /mcp route mints for its in-process tool calls; `headless`
   * = a long-lived token for scripts. The archive guard uses this to
   * tell a person from a robot (middleware/auth.ts → req.actor).
   */
  kind?: 'loopback' | 'headless';
}

export function signToken(payload: JwtPayload): string {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'] });
}

/**
 * Mint a long-expiry JWT for headless clients (MCP server, CLI scripts).
 * Same secret and payload shape as a session token, so the normal auth
 * middleware accepts it with no changes — it just lives for a year.
 */
export function signLongLivedToken(payload: JwtPayload): string {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: '365d' });
}

/**
 * Marker claim on every JWT that is signed with our secret but is NOT a
 * bearer credential (the OAuth `state` tokens of the GitHub and Gitea
 * flows). verifyToken refuses any token carrying it, so a state token
 * seen in a proxy log can never authenticate as its user for its
 * 15-minute life (#397). Bearer tokens never carry `typ`.
 */
export const OAUTH_STATE_TYP = 'oauth-state';

export function verifyToken(token: string): JwtPayload {
  const payload = jwt.verify(token, JWT_SECRET) as JwtPayload & { typ?: unknown };
  if (payload.typ !== undefined) throw new Error('not a bearer token');
  if (typeof payload.userId !== 'string') throw new Error('malformed token');
  return payload;
}

// ── "View as" sessions ────────────────────────────────────────────
//
// An admin looking at the app as another person. Carries `typ`, so
// verifyToken refuses it: only code that asks for a view-as token, and
// then enforces its limits (lib/viewAs.ts), accepts one.

const VIEW_AS_TYP = 'view-as';
export const VIEW_AS_MINUTES = 30;

export interface ViewAsPayload {
  /** The person being viewed. */
  userId: string;
  /** The admin who is looking. */
  impersonatedBy: string;
  iat: number;
  exp: number;
}

export function signViewAsToken(payload: Pick<ViewAsPayload, 'userId' | 'impersonatedBy'>): string {
  return jwt.sign({ ...payload, typ: VIEW_AS_TYP }, JWT_SECRET, { expiresIn: VIEW_AS_MINUTES * 60 });
}

export function verifyViewAsToken(token: string): ViewAsPayload {
  const payload = jwt.verify(token, JWT_SECRET) as ViewAsPayload & { typ?: unknown };
  if (payload.typ !== VIEW_AS_TYP) throw new Error('not a view-as token');
  if (typeof payload.userId !== 'string' || typeof payload.impersonatedBy !== 'string') throw new Error('malformed token');
  return payload;
}

// ── Revocation on password change (#315) ──────────────────────────
//
// JWTs are stateless, so a password change or an admin reset used to
// leave every session and long-lived token valid for up to a year. A JWT
// issued before the user's `password_changed_at` is now refused. The
// lookup runs on every JWT request, so it is cached briefly per user and
// dropped the moment this process changes a password (prod is one
// process; another node would lag by at most the TTL).

const REVOCATION_CACHE_MS = 60_000;
const passwordChangedAtCache = new Map<string, { at: number | null; fetched: number }>();

async function passwordChangedAtSec(userId: string): Promise<number | null> {
  const hit = passwordChangedAtCache.get(userId);
  if (hit && Date.now() - hit.fetched < REVOCATION_CACHE_MS) return hit.at;
  const [row] = await db
    .select({ changedAt: users.passwordChangedAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const at = row?.changedAt ? Math.floor(row.changedAt.getTime() / 1000) : null;
  passwordChangedAtCache.set(userId, { at, fetched: Date.now() });
  return at;
}

/** True when the token was issued before the user's last password change or reset. */
export async function isTokenRevoked(userId: string, iat: number | undefined): Promise<boolean> {
  const changedAt = await passwordChangedAtSec(userId);
  return changedAt != null && (iat ?? 0) < changedAt;
}

/** Record a password change: every JWT issued before now stops working. */
export async function markPasswordChanged(userId: string): Promise<void> {
  const now = new Date();
  await db.update(users).set({ passwordChangedAt: now }).where(eq(users.id, userId));
  passwordChangedAtCache.set(userId, { at: Math.floor(now.getTime() / 1000), fetched: Date.now() });
}

/** Test hook. */
export function _resetRevocationCacheForTests(): void {
  passwordChangedAtCache.clear();
}

/**
 * A robot rather than a person in the browser: an API key, the /mcp
 * loopback JWT or a long-lived token (`req.actor`, set by the auth
 * middleware from the JWT's `kind` and lifetime). The routes that guard
 * credentials or system-wide state check this — not `authSource`, which
 * reads `jwt` for a year-long script token too (#315).
 */
export function isAgentRequest(req: { authSource?: 'jwt' | 'api-key'; actor?: 'person' | 'agent' }): boolean {
  return req.authSource === 'api-key' || req.actor === 'agent';
}

/** Shared by registration, password change and the UI hints. */
export const MIN_PASSWORD_LENGTH = 8;

// ── Admin check ───────────────────────────────────────────────────
//
// Returns true if the request was authenticated via a session JWT AND
// the user row has `is_admin = true`. Returns false for:
//   - missing userId (not authenticated)
//   - non-admin users
//   - api-key-authenticated requests, even if the underlying user IS an
//     admin (see security note below)
//
// Security note (closes #69): API keys are bearer credentials that
// historically had the same scope as the issuing user, including admin
// rights. This meant a leaked admin's API key could rewrite registration
// policy, switch AI providers, or fan out the drift-audit endpoint
// across every workspace. Following the convention set by `/api/api-keys`
// (which forbids API-key auth from managing API keys), we require an
// interactive web session for any admin action. Service automation that
// needs to mutate system-wide state must go through the web UI, or
// (future) a dedicated service-token type with its own narrow scope.
//
// Caller receives the FastifyRequest (or a stub with `userId` +
// `authSource`) so this helper can enforce both invariants without each
// route re-wiring the same check.
//
// `allowApiKey` (opt-in per route, default off): the private-deployment
// flow (#363) is driven by the operator's own agent over the operator's
// own API key — connecting the workspace to a self-hosted forge is the one
// admin action that flow needs. The key's user must still be an admin;
// a leaked admin key can then bind a forge, which is also the blast radius
// of the UI click it replaces. System-wide switches (registration policy,
// AI provider, drift fan-out) keep the session-only rule.

export async function requireAdmin(
  req: { userId?: string; authSource?: 'jwt' | 'api-key'; actor?: 'person' | 'agent' },
  opts: { allowApiKey?: boolean } = {},
): Promise<boolean> {
  // API keys — and long-lived / loopback JWTs, which are the same kind of
  // robot credential (#315) — never reach admin endpoints, even if the
  // issuing user is an admin, unless the route opted in.
  if (isAgentRequest(req) && !opts.allowApiKey) return false;
  if (!req.userId) return false;
  const [row] = await db
    .select({ isAdmin: users.isAdmin })
    .from(users)
    .where(eq(users.id, req.userId))
    .limit(1);
  return Boolean(row?.isAdmin);
}

// ── Registration policy ──────────────────────────────────────────
//
// Policy lives in system_settings (see db/settings.ts) and is editable via
// the admin UI. Supported modes:
//
//   'open'         — anyone can register
//   'invite_only'  — only emails with a pending map invite can register
//   'allowlist'    — allowlist entries (exact email or "@domain") OR an
//                    existing pending invite can register
//
// Bootstrap escape hatch: if there are ZERO users in the database, the
// first registration is always allowed so you can create the initial
// account on a fresh deploy. That first user also gets is_admin=true.

import { getRegistrationPolicy } from './db/settings.js';

function isAllowlistedEmail(email: string, allowlist: string[]): boolean {
  const lower = email.toLowerCase();
  for (const raw of allowlist) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry.startsWith('@')) {
      if (lower.endsWith(entry)) return true;
    } else if (entry === lower) {
      return true;
    }
  }
  return false;
}

async function hasPendingInvite(email: string): Promise<boolean> {
  const rows = await db
    .select({ id: pendingInvites.id })
    .from(pendingInvites)
    .where(eq(pendingInvites.email, email.toLowerCase()))
    .limit(1);
  return rows.length > 0;
}

async function canRegister(email: string): Promise<{ ok: boolean; reason?: string }> {
  // Bootstrap: if the users table is empty, the first registration is always
  // allowed (that user becomes the admin).
  const [anyUser] = await db.select({ id: users.id }).from(users).limit(1);
  if (!anyUser) return { ok: true };

  const policy = await getRegistrationPolicy();
  switch (policy.mode) {
    case 'open':
      return { ok: true };
    case 'invite_only':
      return (await hasPendingInvite(email))
        ? { ok: true }
        : { ok: false, reason: 'Registration is invite-only. Ask an admin to send you a map invite.' };
    case 'allowlist':
      if (isAllowlistedEmail(email, policy.allowlist)) return { ok: true };
      if (await hasPendingInvite(email)) return { ok: true };
      return {
        ok: false,
        reason: 'Registration is restricted. Ask an admin to add your email to the allowlist, or use an invite link.',
      };
  }
}

// ── Auth Routes ───────────────────────────────────────────────────

export async function authRoutes(app: FastifyInstance): Promise<void> {
  // ── POST /api/auth/register ─────────────────────────────────────
  app.post('/api/auth/register', async (req, reply) => {
    const body = (req.body ?? {}) as { email?: string; password?: string; name?: string };

    if (!body.email || !body.password) {
      return reply.status(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'email and password are required' },
      });
    }
    if (body.password.length < MIN_PASSWORD_LENGTH) {
      return reply.status(400).send({
        error: { code: 'VALIDATION_ERROR', message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters` },
      });
    }

    // Gate against the DB-backed registration policy.
    const gate = await canRegister(body.email);
    if (!gate.ok) {
      return reply.status(403).send({
        error: {
          code: 'REGISTRATION_CLOSED',
          message: gate.reason ?? 'Registration is closed.',
        },
      });
    }

    const name = body.name ?? body.email.split('@')[0];

    // Check if user already exists
    const existing = await db.select({ id: users.id }).from(users).where(eq(users.email, body.email)).limit(1);
    if (existing.length > 0) {
      return reply.status(409).send({
        error: { code: 'USER_EXISTS', message: 'A user with this email already exists' },
      });
    }

    const passwordHash = await hashPassword(body.password);

    // Bootstrap: if this is the first user, promote them to admin.
    const [anyAdmin] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.isAdmin, true))
      .limit(1);
    const isFirstAdmin = !anyAdmin;

    const [user] = await db.insert(users).values({
      email: body.email,
      name,
      passwordHash,
      isAdmin: isFirstAdmin,
    }).returning({
      id: users.id,
      email: users.email,
      name: users.name,
      avatarUrl: users.avatarUrl,
      isAdmin: users.isAdmin,
      createdAt: users.createdAt,
    });

    // Resolve any pending map invites for this email
    const resolved = await resolvePendingInvites(user.email, user.id);
    if (resolved > 0) {
      console.log(`[auth] Resolved ${resolved} pending invite(s) for ${user.email}`);
    }

    const token = signToken({ userId: user.id, email: user.email });

    return reply.status(201).send({ user, token });
  });

  // ── POST /api/auth/login ───────────────────────────────────────
  app.post('/api/auth/login', async (req, reply) => {
    const body = req.body as { email?: string; password?: string };

    if (!body.email || !body.password) {
      return reply.status(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'email and password are required' },
      });
    }

    const [user] = await db.select().from(users).where(eq(users.email, body.email)).limit(1);

    if (!user || !user.passwordHash) {
      return reply.status(401).send({
        error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' },
      });
    }

    const valid = await verifyPassword(body.password, user.passwordHash);
    if (!valid) {
      return reply.status(401).send({
        error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' },
      });
    }

    // Resolve any pending map invites for this email
    const resolved = await resolvePendingInvites(user.email, user.id);
    if (resolved > 0) {
      console.log(`[auth] Resolved ${resolved} pending invite(s) for ${user.email}`);
    }

    const token = signToken({ userId: user.id, email: user.email });

    return reply.send({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        avatarUrl: user.avatarUrl,
        isAdmin: user.isAdmin,
        createdAt: user.createdAt,
      },
      token,
    });
  });

  // ── POST /api/auth/change-password ─────────────────────────────
  // Self-serve password change for a logged-in user. Requires the current
  // password (so a hijacked session can't silently lock the owner out) and
  // an interactive web session — neither an API key nor a long-lived
  // token can rotate the credential that outlives them (#315). Every JWT
  // issued before the change stops working, the caller's own included, so
  // the answer carries a fresh session token.
  app.post('/api/auth/change-password', async (req, reply) => {
    const { userId } = req as { userId?: string };
    if (!userId) {
      return reply.status(401).send({
        error: { code: 'UNAUTHORIZED', message: 'Not authenticated' },
      });
    }
    if (isAgentRequest(req)) {
      return reply.status(403).send({
        error: { code: 'FORBIDDEN', message: 'Password changes require a web session, not an API key or long-lived token' },
      });
    }

    const body = (req.body ?? {}) as { currentPassword?: string; newPassword?: string };
    if (!body.currentPassword || !body.newPassword) {
      return reply.status(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'currentPassword and newPassword are required' },
      });
    }
    if (body.newPassword.length < MIN_PASSWORD_LENGTH) {
      return reply.status(400).send({
        error: { code: 'VALIDATION_ERROR', message: `New password must be at least ${MIN_PASSWORD_LENGTH} characters` },
      });
    }

    const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!user || !user.passwordHash || !(await verifyPassword(body.currentPassword, user.passwordHash))) {
      return reply.status(401).send({
        error: { code: 'INVALID_CREDENTIALS', message: 'Current password is incorrect' },
      });
    }

    const passwordHash = await hashPassword(body.newPassword);
    await db.update(users).set({ passwordHash }).where(eq(users.id, userId));
    await markPasswordChanged(userId);

    // Signed after the change, so it outlives the revocation cut-off
    // (iat is in whole seconds; the cut-off is floored to match).
    return reply.send({ token: signToken({ userId: user.id, email: user.email }) });
  });

  // ── POST /api/auth/long-lived-token ───────────────────────────
  // Mint a 1-year JWT for the caller — intended for the MCP server and
  // other headless clients. Caller must already be authed via session
  // JWT (you can't trade one long-lived token for another).
  app.post('/api/auth/long-lived-token', async (req, reply) => {
    const userId = (req as { userId?: string }).userId;
    if (!userId) {
      return reply.status(401).send({
        error: { code: 'UNAUTHORIZED', message: 'Not authenticated' },
      });
    }
    // Only a person in the browser may mint one: a leaked long-lived token
    // must not be able to renew itself forever (#315).
    if (isAgentRequest(req)) {
      return reply.status(403).send({
        error: { code: 'FORBIDDEN', message: 'Long-lived tokens can only be created from a web session' },
      });
    }
    const [user] = await db
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!user) {
      return reply.status(404).send({
        error: { code: 'USER_NOT_FOUND', message: 'User not found' },
      });
    }
    const token = signLongLivedToken({ userId: user.id, email: user.email, kind: 'headless' });
    return reply.send({ token });
  });

  // ── GET /api/auth/me ───────────────────────────────────────────
  app.get('/api/auth/me', async (req, reply) => {
    const userId = (req as { userId?: string }).userId;

    if (!userId) {
      return reply.status(401).send({
        error: { code: 'UNAUTHORIZED', message: 'Not authenticated' },
      });
    }

    const [user] = await db.select({
      id: users.id,
      email: users.email,
      name: users.name,
      avatarUrl: users.avatarUrl,
      isAdmin: users.isAdmin,
      createdAt: users.createdAt,
    }).from(users).where(eq(users.id, userId)).limit(1);

    if (!user) {
      return reply.status(404).send({
        error: { code: 'USER_NOT_FOUND', message: 'User not found' },
      });
    }

    return reply.send(user);
  });
}
