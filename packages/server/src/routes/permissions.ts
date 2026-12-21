import type { FastifyInstance } from 'fastify';
import { db } from '../db/connection.js';
import { users } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import * as permDb from '../db/permissions.js';
import { isFleetUser } from '../db/fleets.js';
import { guardMapRoutes } from '../lib/mapAccess.js';
import { sendMapInvitationEmail } from '../lib/email.js';

/** Onboarding 1/6: an invite's role label and personal line are short. */
const ROLE_LABEL_MAX = 60;
const NOTE_MAX = 500;

export async function permissionRoutes(app: FastifyInstance): Promise<void> {
  // 401 anonymous, 403 non-member, before the handlers' own admin checks (#403).
  guardMapRoutes(app);
  // ── POST /api/maps/:mapId/share — Share a map with a user ───────
  app.post<{ Params: { mapId: string } }>(
    '/api/maps/:mapId/share',
    async (req, reply) => {
      const userId = req.userId;
      if (!userId) {
        return reply.status(401).send({
          error: { code: 'UNAUTHORIZED', message: 'Not authenticated' },
        });
      }

      // Verify the requesting user has admin permission
      const callerPerm = await permDb.getPermission(req.params.mapId, userId);
      if (!permDb.hasPermission(callerPerm, 'admin')) {
        return reply.status(403).send({
          error: { code: 'FORBIDDEN', message: 'Only admins can share maps' },
        });
      }

      const body = req.body as { email?: string; permission?: string; roleLabel?: unknown; note?: unknown };
      if (!body.email || !body.permission) {
        return reply.status(400).send({
          error: { code: 'VALIDATION_ERROR', message: 'email and permission are required' },
        });
      }

      if (!['view', 'edit', 'admin'].includes(body.permission)) {
        return reply.status(400).send({
          error: { code: 'VALIDATION_ERROR', message: 'permission must be view, edit, or admin' },
        });
      }

      // Onboarding 1/6: the role named to the invitee (display only) and a personal line for the mail.
      if ((body.roleLabel !== undefined && body.roleLabel !== null && typeof body.roleLabel !== 'string') ||
          (body.note !== undefined && body.note !== null && typeof body.note !== 'string')) {
        return reply.status(400).send({
          error: { code: 'VALIDATION_ERROR', message: 'roleLabel and note are text' },
        });
      }
      const roleLabel = typeof body.roleLabel === 'string' ? body.roleLabel.trim().slice(0, ROLE_LABEL_MAX) || null : null;
      const note = typeof body.note === 'string' ? body.note.trim().slice(0, NOTE_MAX) || null : null;

      // Find user by email
      const [targetUser] = await db
        .select({ id: users.id, kind: users.kind, name: users.name, email: users.email })
        .from(users)
        .where(eq(users.email, body.email.toLowerCase()))
        .limit(1);

      // A fleet's service user (#481) gets edit on exactly its fleet's
      // connected maps, from the connection — never by sharing, never admin.
      if (targetUser && (await isFleetUser(targetUser.id))) {
        return reply.status(400).send({
          error: { code: 'FLEET_USER', message: 'A fleet gets access by connecting the map to it (map Settings → Fleet), not by sharing' },
        });
      }

      const isNewUser = !targetUser;
      const response = isNewUser
        ? {
            ...(await permDb.createPendingInvite(
              req.params.mapId,
              body.email,
              body.permission as permDb.PermissionLevel,
              userId,
              roleLabel,
            )),
            pending: true as const,
          }
        : {
            ...(await permDb.setPermission(
              req.params.mapId,
              targetUser!.id,
              body.permission as permDb.PermissionLevel,
              { roleLabel, invitedBy: userId },
            )),
            // The row as GET /permissions lists it, so the dialog shows the name at once, not "User".
            userName: targetUser!.name,
            userEmail: targetUser!.email,
            userKind: targetUser!.kind,
          };

      // Fire-and-forget invitation email. Errors are logged inside the
      // helper; the API response succeeds either way.
      void sendMapInvitationEmail({
        mapId: req.params.mapId,
        inviterId: userId,
        recipientEmail: body.email,
        isNewUser,
        roleLabel,
        note,
      }).catch((err) => console.warn('[share] Email not sent:', err));

      return reply.status(201).send(response);
    },
  );

  // ── GET /api/maps/:mapId/access — The caller's own membership ──
  // Onboarding 1/6: the access level picks the landing view (view-only
  // opens on the Wiki), and an invited person's first visit shows a
  // one-line welcome naming who invited them and as what.
  app.get<{ Params: { mapId: string } }>('/api/maps/:mapId/access', async (req, reply) => {
    const userId = req.userId;
    if (!userId) {
      return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
    }
    return reply.send(await permDb.getMyAccess(req.params.mapId, userId));
  });

  // ── POST /api/maps/:mapId/access/welcome-seen — Dismiss the welcome ──
  // A view-only member dismisses their own welcome: view, not the POST default of edit.
  app.post<{ Params: { mapId: string } }>('/api/maps/:mapId/access/welcome-seen', { config: { mapAccess: 'view' as const } }, async (req, reply) => {
    const userId = req.userId;
    if (!userId) {
      return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
    }
    await permDb.markWelcomeSeen(req.params.mapId, userId);
    return reply.status(204).send();
  });

  // ── GET /api/maps/:mapId/permissions — List permissions ─────────
  app.get<{ Params: { mapId: string } }>(
    '/api/maps/:mapId/permissions',
    async (req, reply) => {
      const userId = req.userId;
      if (!userId) {
        return reply.status(401).send({
          error: { code: 'UNAUTHORIZED', message: 'Not authenticated' },
        });
      }

      const callerPerm = await permDb.getPermission(req.params.mapId, userId);
      if (!permDb.hasPermission(callerPerm, 'admin')) {
        return reply.status(403).send({
          error: { code: 'FORBIDDEN', message: 'Only admins can view permissions' },
        });
      }

      const permissions = await permDb.listPermissions(req.params.mapId);
      const pendingInvites = await permDb.listPendingInvites(req.params.mapId);
      return reply.send({ permissions, pendingInvites });
    },
  );

  // ── GET /api/maps/:mapId/share-suggestions — People to invite (#847) ──
  // The map's admins only (the Share dialog); people from the maps the
  // caller administers, so every email shown is one they can already see.
  app.get<{ Params: { mapId: string } }>('/api/maps/:mapId/share-suggestions', async (req, reply) => {
    const userId = req.userId;
    if (!userId) {
      return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
    }
    const callerPerm = await permDb.getPermission(req.params.mapId, userId);
    if (!permDb.hasPermission(callerPerm, 'admin')) {
      return reply.status(403).send({ error: { code: 'FORBIDDEN', message: 'Only admins can share maps' } });
    }
    return reply.send({ people: await permDb.shareSuggestions(req.params.mapId, userId) });
  });

  // ── GET /api/maps/:mapId/members — Assignable people ────────────
  //
  // The same rows as /permissions, minus the invite list and the admin
  // gate. The assignee picker needs to know who can be assigned, and an
  // editor who can set an assignee must be able to see the candidates —
  // /permissions is admin-only because it exposes the sharing surface,
  // which is a different question from "who works on this map".
  // Emails only to the map's admins, and each caller their own: view
  // access goes to outsiders, and a name is all the pickers need.
  app.get<{ Params: { mapId: string } }>('/api/maps/:mapId/members', async (req, reply) => {
    const userId = req.userId;
    if (!userId) {
      return reply.status(401).send({
        error: { code: 'UNAUTHORIZED', message: 'Not authenticated' },
      });
    }

    const callerPerm = await permDb.getPermission(req.params.mapId, userId);
    if (!permDb.hasPermission(callerPerm, 'view')) {
      return reply.status(403).send({
        error: { code: 'FORBIDDEN', message: 'No access to this map' },
      });
    }

    const rows = await permDb.listPermissions(req.params.mapId);
    return reply.send({
      members: rows.map((r) => ({
        userId: r.userId,
        name: r.userName,
        ...(permDb.maySeeEmail(callerPerm, userId, r.userId) ? { email: r.userEmail } : {}),
        permission: r.permission,
        roleLabel: r.roleLabel ?? null,
        // 'fleet' = a fleet's service user (#481): assignable, but not a person to hand a question to.
        kind: r.userKind ?? 'person',
      })),
    });
  });

  // ── DELETE /api/maps/:mapId/permissions/:userId — Revoke ────────
  app.delete<{ Params: { mapId: string; userId: string } }>(
    '/api/maps/:mapId/permissions/:userId',
    async (req, reply) => {
      const userId = req.userId;
      if (!userId) {
        return reply.status(401).send({
          error: { code: 'UNAUTHORIZED', message: 'Not authenticated' },
        });
      }

      const callerPerm = await permDb.getPermission(req.params.mapId, userId);
      if (!permDb.hasPermission(callerPerm, 'admin')) {
        return reply.status(403).send({
          error: { code: 'FORBIDDEN', message: 'Only admins can revoke permissions' },
        });
      }

      // The fleet's grant follows the connection (#481): disconnect the map instead.
      if (await isFleetUser(req.params.userId)) {
        return reply.status(400).send({
          error: { code: 'FLEET_USER', message: "A fleet's access follows the connection — disconnect the map from the fleet (map Settings → Fleet)" },
        });
      }
      const deleted = await permDb.revokePermission(req.params.mapId, req.params.userId);
      if (!deleted) {
        return reply.status(404).send({
          error: { code: 'PERMISSION_NOT_FOUND', message: 'Permission not found' },
        });
      }

      return reply.status(204).send();
    },
  );

  // ── PUT /api/maps/:mapId/permissions/:userId/idea-giver — My page 1/7 ──
  // { ideaGiver: boolean }: the map's admins mark a member as idea-giver,
  // and the map then opens on My page for them. Access does not change.
  app.put<{ Params: { mapId: string; userId: string } }>(
    '/api/maps/:mapId/permissions/:userId/idea-giver',
    async (req, reply) => {
      const userId = req.userId;
      if (!userId) {
        return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
      }
      const callerPerm = await permDb.getPermission(req.params.mapId, userId);
      if (!permDb.hasPermission(callerPerm, 'admin')) {
        return reply.status(403).send({ error: { code: 'FORBIDDEN', message: 'Only admins can mark idea-givers' } });
      }
      const body = (req.body ?? {}) as { ideaGiver?: unknown };
      if (typeof body.ideaGiver !== 'boolean') {
        return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'ideaGiver must be true or false' } });
      }
      if (await isFleetUser(req.params.userId)) {
        return reply.status(400).send({ error: { code: 'FLEET_USER', message: 'A fleet is not a person — it has no My page' } });
      }
      const updated = await permDb.setIdeaGiver(req.params.mapId, req.params.userId, body.ideaGiver);
      if (!updated) {
        return reply.status(404).send({ error: { code: 'PERMISSION_NOT_FOUND', message: 'Not a member of this map — share the map with them first' } });
      }
      return reply.send(updated);
    },
  );

  // ── PUT /api/maps/:mapId/permissions/:userId/external-docs-source — My page 3/7 ──
  // { externalDocsSource: boolean }: the map's admins name the member its
  // external documents came from (attached files, imported specs). At most
  // one per map — naming one un-names the previous. Access does not change.
  app.put<{ Params: { mapId: string; userId: string } }>(
    '/api/maps/:mapId/permissions/:userId/external-docs-source',
    async (req, reply) => {
      const userId = req.userId;
      if (!userId) {
        return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
      }
      const callerPerm = await permDb.getPermission(req.params.mapId, userId);
      if (!permDb.hasPermission(callerPerm, 'admin')) {
        return reply.status(403).send({ error: { code: 'FORBIDDEN', message: 'Only admins can name the source of external documents' } });
      }
      const body = (req.body ?? {}) as { externalDocsSource?: unknown };
      if (typeof body.externalDocsSource !== 'boolean') {
        return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'externalDocsSource must be true or false' } });
      }
      if (await isFleetUser(req.params.userId)) {
        return reply.status(400).send({ error: { code: 'FLEET_USER', message: 'A fleet is not a person — documents from outside come from people' } });
      }
      const updated = await permDb.setExternalDocsSource(req.params.mapId, req.params.userId, body.externalDocsSource);
      if (!updated) {
        return reply.status(404).send({ error: { code: 'PERMISSION_NOT_FOUND', message: 'Not a member of this map — share the map with them first' } });
      }
      return reply.send(updated);
    },
  );

  // ── DELETE /api/maps/:mapId/invites/:email — Cancel pending invite ──
  app.delete<{ Params: { mapId: string; email: string } }>(
    '/api/maps/:mapId/invites/:email',
    async (req, reply) => {
      const userId = req.userId;
      if (!userId) {
        return reply.status(401).send({
          error: { code: 'UNAUTHORIZED', message: 'Not authenticated' },
        });
      }

      const callerPerm = await permDb.getPermission(req.params.mapId, userId);
      if (!permDb.hasPermission(callerPerm, 'admin')) {
        return reply.status(403).send({
          error: { code: 'FORBIDDEN', message: 'Only admins can cancel invites' },
        });
      }

      const deleted = await permDb.revokePendingInvite(
        req.params.mapId,
        decodeURIComponent(req.params.email),
      );
      if (!deleted) {
        return reply.status(404).send({
          error: { code: 'INVITE_NOT_FOUND', message: 'Pending invite not found' },
        });
      }

      return reply.status(204).send();
    },
  );

  // ── POST /api/maps/:mapId/public-link — Generate public link ────
  app.post<{ Params: { mapId: string } }>(
    '/api/maps/:mapId/public-link',
    async (req, reply) => {
      const userId = req.userId;
      if (!userId) {
        return reply.status(401).send({
          error: { code: 'UNAUTHORIZED', message: 'Not authenticated' },
        });
      }

      const callerPerm = await permDb.getPermission(req.params.mapId, userId);
      if (!permDb.hasPermission(callerPerm, 'admin')) {
        return reply.status(403).send({
          error: { code: 'FORBIDDEN', message: 'Only admins can generate public links' },
        });
      }

      const token = await permDb.generatePublicToken(req.params.mapId);
      if (!token) {
        return reply.status(404).send({
          error: { code: 'MAP_NOT_FOUND', message: `Map ${req.params.mapId} not found` },
        });
      }

      return reply.status(201).send({ publicToken: token });
    },
  );
}
