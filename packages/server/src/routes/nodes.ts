import type { FastifyInstance } from 'fastify';
import * as nodeDb from '../db/nodes.js';
import { DependencyValidationError, DoneProgressConflictError, ParentValidationError, PhaseIdValidationError, RequirementIdConflictError, RevisionConflictError, TagsModeConflictError, WorkerNoteOnContainerError } from '../db/nodes.js';
import * as mapDb from '../db/maps.js';
import * as events from '../db/events.js';
import { unblockNode, UnblockNotFoundError } from '../services/unblock.js';
import { flagBlocker, FlagBlockerError, type FlagBlockerInput } from '../services/flagBlocker.js';
import { broadcast } from '../ws.js';
import { scheduleEmbedNode } from '../ai/embeddings.js';
import { updateGitHubIssue, getGitHubIssue } from '@mindblown/integrations';
import { getGitHubContextForMap } from './integrations.js';
import type { ExternalLink, DependencyType, FlagBlockerKind, Node as CoreNode } from '@mindblown/core';
import { FLAG_BLOCKER_KINDS, isForgeLink, isStepFollowUp, userReporter } from '@mindblown/core';

// ── Auto-link helper (#58) ──────────────────────────────────────
// Titles that begin with `#NNNN` are almost always referencing an existing
// GitHub issue — the planning agent knew which issue this node represents
// but forgot to call link_github_issue. We catch that here so the orphan
// bucket stays empty without per-call discipline. Spec: GitHub issue #58.
//
// The marker pattern itself lives in lib/autoLink.ts so the webhook
// guard in routes/integrations.ts can share it without a routes↔routes
// import cycle. Re-exported here for existing importers.
import { extractAutoLinkIssueNumber } from '../lib/autoLink.js';
import { stampMirrorHash } from '../lib/descriptionMirror.js';
import { discardStoredMedia, mediaDir, storeMediaBytes } from '../lib/media.js';
import { readAttachmentText } from '../lib/attachmentText.js';
import { dependencyErrorForUser, guardMapRoutes, parentErrorForUser } from '../lib/mapAccess.js';
import { issueCloseHeld } from '../db/reporterChecks.js';
import { detectMisfiled, hasMisfiledHold, withMisfiledHold } from '../services/misfiled.js';
import { moveNodeToMap, MoveToMapError } from '../services/moveToMap.js';
import { spamVisibleTo } from '../services/proposalSpam.js';
import { creditDenied, creditNode } from '../services/ideaCredit.js';

/**
 * Ceiling for a file sent inline as base64 (`…/attachments/file`). 8 MB
 * decoded: a screenshot, a PDF report, an export — the things an agent
 * produces and wants to hand back. Base64 costs 4/3, plus the JSON around
 * it, so the body limit sits above the decoded cap with room to spare;
 * the route's own 413 then names the multipart alternative instead of
 * Fastify's bare "body too large".
 */
const ATTACH_FILE_MAX_BYTES = 8 * 1024 * 1024;
const ATTACH_FILE_BODY_LIMIT = 12 * 1024 * 1024;
export { extractAutoLinkIssueNumber };

/**
 * If the title starts with `#NNNN` and the map has a GitHub repo bound to
 * it, verify the issue exists and attach an `externalLink`. Skips silently
 * when:
 *   - the title doesn't match the pattern,
 *   - no GitHub repo is connected,
 *   - the issue lookup returns a non-2xx (404 = the planning-prefix case
 *     where `#NNNN` isn't actually an issue number — common false positive),
 *   - the node already has a GitHub link (caller's explicit link wins),
 *   - another node on the map already carries the issue (#314).
 *
 * Fire-and-forget side of the create/update routes: errors are logged but
 * never propagate; the node creation/update itself has already succeeded.
 *
 * Returns the attached ExternalLink, or null when no link was attached.
 */
async function autoLinkNodeFromTitle(
  nodeId: string,
  mapId: string,
  title: string,
): Promise<ExternalLink | null> {
  const issueNumber = extractAutoLinkIssueNumber(title);
  if (issueNumber === null) return null;

  // Re-fetch node to see current externalLinks state (race with concurrent
  // link_github_issue is extremely unlikely on the create-path, but cheap
  // to check). For update-path the caller has already gated on "no existing
  // link" via shouldAutoLinkOnUpdate, but we double-check defensively.
  const node = await nodeDb.getNode(nodeId);
  if (!node) return null;
  const alreadyHasGithub = node.externalLinks.some((l) => isForgeLink(l));
  if (alreadyHasGithub) return null;

  const ghCtx = await getGitHubContextForMap(mapId);
  if (!ghCtx) return null;

  // One issue, one node (#314): when another node on the map already
  // carries this issue, a "#NNNN …" title is a follow-up or a note about
  // it, not the issue itself — leave the link where it is.
  const externalIdForTitle = `${ghCtx.owner}/${ghCtx.repo}#${issueNumber}`;
  if ((await nodeDb.findMapNodesLinkingIssue(mapId, externalIdForTitle)).some((n) => n.id !== nodeId)) return null;

  // Verify issue exists. 404 is a legit "this is a planning prefix, not an
  // issue" signal — skip silently. Any other error is logged but also
  // swallowed; we never want auto-link failure to bubble up.
  let issue: Awaited<ReturnType<typeof getGitHubIssue>>;
  try {
    issue = await getGitHubIssue(ghCtx.owner, ghCtx.repo, issueNumber, ghCtx.forge);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Don't spam logs for 404s — that's the "not really an issue ref" case.
    if (!/404/.test(msg)) {
      console.warn(
        `[github-autolink] Issue lookup failed for ${ghCtx.owner}/${ghCtx.repo}#${issueNumber}:`,
        msg,
      );
    }
    return null;
  }

  // "Mirror wrote nothing": auto-link attaches to an existing node
  // without writing its description — stamp so the issues.edited guard
  // treats the node-authored description as curated (see
  // lib/descriptionMirror.ts).
  const externalLink: ExternalLink = stampMirrorHash(
    {
      provider: ghCtx.forge.endpoint.kind,
      externalId: `${ghCtx.owner}/${ghCtx.repo}#${issueNumber}`,
      url: issue.html_url,
      syncEnabled: true,
      lastSyncedAt: new Date().toISOString(),
      state: issue.state,
    },
    null,
  );

  const updated = await nodeDb.updateNode(nodeId, {
    externalLinks: [...node.externalLinks, externalLink],
  });
  if (updated) {
    broadcast(mapId, {
      type: 'node:updated',
      nodeId,
      fields: ['externalLinks'],
      node: updated,
      source: 'github_autolink',
    });
  }
  return externalLink;
}

// Fields that should trigger outbound GitHub sync
const SYNC_FIELDS = new Set([
  'text', 'description', 'percentComplete', 'status', 'tags', 'priority',
]);

/**
 * Fire-and-forget outbound sync to GitHub for linked nodes.
 * Runs async — does not block the API response.
 *
 * Pushes: title, body, state (open/closed), labels.
 * `origin` names what caused the write (e.g. `ask <id>`) in the failure log.
 */
export async function syncNodeToGitHub(node: CoreNode, changedFields: string[], origin?: string): Promise<void> {
  // Only sync if relevant fields changed
  if (!changedFields.some((f) => SYNC_FIELDS.has(f))) return;

  // Find GitHub links with sync enabled
  const githubLinks = node.externalLinks.filter(
    (l) => isForgeLink(l) && l.syncEnabled,
  );
  if (githubLinks.length === 0) return;

  // Resolve the map's GitHub context (App token preferred, PAT fallback).
  const ghCtx = await getGitHubContextForMap(node.mapId);
  if (!ghCtx) return;

  for (const link of githubLinks) {
    try {
      const result = await updateGitHubIssue(node, link, ghCtx.forge, { holdClose: await issueCloseHeld(node.id) });
      if (result.holdReason) {
        console.log(
          `[github-sync] node ${node.id} → ${link.externalId}: issue state held (${result.holdReason})` +
            // Without this, every hold caused by a rate limit, a 404, a
            // truncated scan or a shape change reads as the same one
            // word, and a hold nobody can diagnose is a hold nobody
            // will fix.
            (result.holdError ? ` — ${result.holdError}` : ''),
        );
      }
      // Update lastSyncedAt on the link. Re-read the node AFTER the
      // GitHub round-trip and patch the FRESH links: writing back the
      // pre-await snapshot silently reverted any concurrent link write
      // (webhook mirror-hash stamp, close-snapshot capture) that landed
      // during the network call — a lost update measured in whole
      // request latencies instead of microseconds.
      const fresh = await nodeDb.getNode(node.id);
      if (!fresh) continue;
      const updatedLinks = fresh.externalLinks.map((l) =>
        l.provider === link.provider && l.externalId === link.externalId
          ? {
              ...l,
              lastSyncedAt: new Date().toISOString(),
              // Persist what the landing probe cost us to learn, so the
              // next done-sync closes on local evidence instead of
              // paying for the timeline walk again.
              ...(result.mergeCommitSha && !l.mergeCommitSha
                ? {
                    mergeCommitSha: result.mergeCommitSha,
                    mergedPrNumber: result.mergedPrNumber,
                  }
                : {}),
            }
          : l,
      );
      await nodeDb.updateNode(node.id, { externalLinks: updatedLinks });
    } catch (err) {
      // Log but don't fail — outbound sync is best-effort
      console.error(`[github-sync] Failed to sync node ${node.id} → ${link.externalId}${origin ? ` (${origin})` : ''}:`, err);
    }
  }
}

export async function nodeRoutes(app: FastifyInstance): Promise<void> {
  // Every route here names the map in the path. 401 without a user, 403
  // without view (reads) / edit (writes), 404 for a node that hangs on a
  // different map than the URL claims (#403).
  guardMapRoutes(app, { nodeMapId: nodeDb.getNodeMapId });

  // ── POST /api/maps/:id/nodes — Create a node ─────────────────
  app.post<{ Params: { id: string } }>('/api/maps/:id/nodes', async (req, reply) => {
    const body = req.body as {
      parentId: string;
      text: string;
      createdBy?: string;
      position?: number;
      x?: number;
      y?: number;
      effortEstimate?: number;
      estimateSource?: 'ai' | null;
      descriptionSource?: 'ai' | null;
      /** How what was built differs from the idea, and why (My page 2/7). */
      ideaOutcomeNote?: string | null;
      ideaOutcomeNoteSource?: 'ai' | null;
      percentComplete?: number;
      status?: string;
      priority?: 'P0' | 'P1' | 'P2' | 'P3';
      startDate?: string;
      dueDate?: string;
      expectedDoneAt?: string | null;
      leadTime?: number | null;
      requestedAt?: string | null;
      waitingOn?: string | null;
      autoProgress?: 'off' | 'children';
      /** Parked branch (#655): kept in the map, out of the schedule and the fleet's pull. */
      parked?: boolean;
      priorityRank?: number | null;
      requirementId?: string | null;
      requirementPriority?: 'must' | 'should' | 'could' | null;
      requirementText?: string | null;
      phaseId?: string | null;
      verificationText?: string | null;
      verificationUrl?: string | null;
      verificationVideoUrl?: string | null;
      verificationVideoPosterUrl?: string | null;
      assigneeIds?: string[];
      description?: unknown;
      tags?: string[];
      scopes?: string[];
      /** 'ai' = the scopes are an AI draft (the brief-draft job); a person's scopes are null. */
      scopesSource?: 'ai' | null;
      versionId?: string | null;
      cycleId?: string | null;
      /**
       * Set to `true` when the caller wants to disable the `^#NNNN`
       * auto-link backstop (#58). Useful when the leading `#NNNN` is
       * planning syntax unrelated to a real issue and the caller
       * doesn't want the issue-existence ping.
       */
      skipAutoLink?: boolean;
      /**
       * The caller's session (as in claim_node). A fleet worker adding a
       * child under its own claim keeps the claim (nodeDb.createNode).
       */
      sessionId?: string;
    };
    const userId = req.userId ?? body.createdBy ?? 'system';

    if (!body.parentId || !body.text) {
      return reply.status(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'parentId and text are required' },
      });
    }

    if (!isValidExpectedDoneAt(body.expectedDoneAt)) {
      return reply.status(400).send({ error: EXPECTED_DONE_AT_ERROR });
    }
    const leadTimeError = leadTimeFieldsError(body);
    if (leadTimeError) {
      return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: leadTimeError } });
    }

    // `skipAutoLink` is not a column on the nodes table — strip it before
    // forwarding to the DB layer.
    const { skipAutoLink, sessionId, ...nodeFields } = body;
    // Wrong-map guard: a ticket naming the repo another map plans is still
    // created, but held from the fleet and the answer says where it belongs.
    // Text and description only: a create stores no links, so links in the
    // body must not argue the hold away.
    let misfiled = await detectMisfiled({ text: body.text, description: body.description }, req.params.id, req.userId).catch(() => null);
    if (misfiled) nodeFields.tags = withMisfiledHold(nodeFields.tags);
    let node: CoreNode;
    try {
      node = await nodeDb.createNode({
        ...nodeFields,
        mapId: req.params.id,
        createdBy: userId,
        // The authenticated caller, never the body (#490) — the spread
        // above would otherwise forward a client-supplied reportedBy.
        reportedBy: userReporter(req.userId),
      }, undefined, { creatorSession: typeof sessionId === 'string' ? sessionId : null });
    } catch (err) {
      if (err instanceof ParentValidationError) {
        const e = await parentErrorForUser(err, req.userId);
        return reply.status(e.status).send({ error: { code: e.code, message: e.message } });
      }
      if (err instanceof RequirementIdConflictError) {
        return reply.status(400).send({
          error: { code: 'REQUIREMENT_ID_CONFLICT', message: err.message },
        });
      }
      if (err instanceof PhaseIdValidationError) {
        return reply.status(400).send({
          error: { code: 'UNKNOWN_PHASE_ID', message: err.message },
        });
      }
      if (err instanceof DoneProgressConflictError) {
        return reply.status(400).send({
          error: { code: 'DONE_PROGRESS_CONFLICT', message: err.message },
        });
      }
      throw err;
    }

    // Broadcast to connected clients
    broadcast(req.params.id, { type: 'node:created', node });
    // Its parent was a claimed leaf: the claim went (nodeDb.releasedParentOf).
    const releasedParent = nodeDb.releasedParentOf(node);
    if (releasedParent) {
      broadcast(req.params.id, { type: 'node:updated', nodeId: releasedParent.id, fields: ['claimedBySession', 'claimedAt', 'blockedReason', 'tags'], node: releasedParent });
    }

    // Schedule a background embedding for semantic search
    scheduleEmbedNode(node.id);

    // Auto-link to GitHub issue when title starts with `#NNNN` (#58).
    // Fire-and-forget — the node creation itself has succeeded and the
    // caller already has the response. Concurrent clients see the link
    // appear via WebSocket once it lands. Except for a node held as
    // misfiled: a link into the map's own repo ends the hold, so the answer
    // waits for it instead of giving a hint that no longer holds.
    let answer = node;
    if (!skipAutoLink && body.text) {
      const autoLink = autoLinkNodeFromTitle(node.id, req.params.id, body.text).catch((err) => {
        console.warn('[github-autolink] create_node autolink failed:', err);
        return null;
      });
      if (misfiled && (await autoLink)) {
        answer = (await nodeDb.getNode(node.id).catch(() => null)) ?? node;
        if (!hasMisfiledHold(answer.tags)) misfiled = null;
      }
    }

    // Change history (fire-and-forget)
    events
      .recordEvent({
        mapId: req.params.id,
        nodeId: node.id,
        userId: req.userId ?? null,
        eventType: 'node.created',
        newValue: {
          parentId: node.parentId,
          text: node.text,
          effortEstimate: node.effortEstimate ?? null,
          priority: node.priority ?? null,
          // Explicit tag only; inherited membership is resolved from
          // parentId by readers (Overview scope card, #333).
          versionId: node.versionId ?? null,
        },
      })
      .catch(() => {});

    // The gate default (nodeDb.versionDefaultOf): the answer says "added to V1".
    const versionDefault = nodeDb.versionDefaultOf(node);
    return reply.status(201).send({ ...answer, ...(misfiled ? { misfiled } : {}), ...(versionDefault ? { versionDefault } : {}) });
  });

  // ── POST /api/maps/:id/nodes/:nodeId/move-to-map ─────────────
  // Body: { toMapId, parentId? } — re-home a node (and its subtree) in
  // another map of the same workspace (services/moveToMap.ts). The guard
  // checks edit on this map; the service checks edit on the target.
  // `targetMapId` is read as toMapId: the claude-fleet worker's wrong-repo
  // move sends that name, and a 400 here turned every such move into a
  // "Move it to map X?" ask that came back after each answer (23.11.2026).
  app.post<{ Params: { id: string; nodeId: string }; Body: { toMapId?: unknown; targetMapId?: unknown; parentId?: unknown } }>(
    '/api/maps/:id/nodes/:nodeId/move-to-map',
    async (req, reply) => {
      const { parentId } = req.body ?? {};
      const toMapId = req.body?.toMapId ?? req.body?.targetMapId;
      if (typeof toMapId !== 'string' || toMapId === '') {
        return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'toMapId is required' } });
      }
      if (parentId != null && typeof parentId !== 'string') {
        return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'parentId must be a string' } });
      }
      try {
        const result = await moveNodeToMap({
          nodeId: req.params.nodeId,
          fromMapId: req.params.id,
          toMapId,
          parentId: (parentId as string | null | undefined) ?? null,
          userId: req.userId ?? null,
        });
        return reply.send(result);
      } catch (err) {
        if (err instanceof MoveToMapError) {
          return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }
    },
  );

  // ── PUT /api/maps/:id/nodes/reorder — Reorder children ───────
  // NOTE: Must be registered BEFORE the parametric /:nodeId routes
  // so that "reorder" is matched as a static segment, not a param.
  app.put<{ Params: { id: string } }>(
    '/api/maps/:id/nodes/reorder',
    async (req, reply) => {
      const body = req.body as { parentId: string; childrenIds: string[] };

      if (!body.parentId || !Array.isArray(body.childrenIds)) {
        return reply.status(400).send({
          error: { code: 'VALIDATION_ERROR', message: 'parentId and childrenIds are required' },
        });
      }

      let success: boolean;
      try {
        success = await nodeDb.reorderChildren(req.params.id, body.parentId, body.childrenIds);
      } catch (err) {
        if (err instanceof ParentValidationError) {
          const e = await parentErrorForUser(err, req.userId);
          return reply.status(e.status).send({ error: { code: e.code, message: e.message } });
        }
        throw err;
      }
      if (!success) {
        return reply.status(400).send({
          error: { code: 'REORDER_FAILED', message: 'Invalid parent or children IDs' },
        });
      }

      broadcast(req.params.id, {
        type: 'node:reordered',
        parentId: body.parentId,
        childrenIds: body.childrenIds,
      });

      return reply.send({ success: true });
    },
  );

  // ── GET /api/maps/:id/nodes/:nodeId — Fetch a single node ────
  // Counterpart to GET /api/maps/:id?omit=…: clients that load the
  // slimmed map payload fetch the full node (description, links) on
  // demand when a detail view opens.
  app.get<{ Params: { id: string; nodeId: string } }>(
    '/api/maps/:id/nodes/:nodeId',
    async (req, reply) => {
      const node = await nodeDb.getNode(req.params.nodeId);
      // A spam proposal is not there for anyone below edit (services/proposalSpam).
      if (!node || node.mapId !== req.params.id || !(await spamVisibleTo(req.params.id, req.userId, node))) {
        return reply.status(404).send({
          error: { code: 'NODE_NOT_FOUND', message: `Node ${req.params.nodeId} not found` },
        });
      }
      return reply.send(node);
    },
  );

  // ── PUT /api/maps/:id/nodes/:nodeId — Update a node ──────────
  app.put<{ Params: { id: string; nodeId: string } }>(
    '/api/maps/:id/nodes/:nodeId',
    async (req, reply) => {
      // expectedRevision is an optional sibling of the patch fields. When
      // present, the DB layer enforces optimistic locking and throws on
      // mismatch.
      const { expectedRevision, ...body } = req.body as nodeDb.UpdateNodeInput & {
        expectedRevision?: number;
      };
      const result = await applyNodeUpdate(req.params.id, req.params.nodeId, body, expectedRevision, req.userId ?? null);
      if (!result.ok) return reply.status(result.status).send({ error: result.error });
      return reply.send(result.node);
    },
  );

  // ── PATCH /api/maps/:id/nodes/bulk — several node updates, one request (#115)
  //
  // Each item runs through exactly the single-node PUT path
  // (applyNodeUpdate: optimistic lock, broadcast, change history, claim
  // trail, outbound sync), so the two cannot drift. Items are independent:
  // one failing (revision conflict, validation, node of another map) does
  // not stop the rest — the response carries a result per item, in order.
  app.patch<{ Params: { id: string } }>('/api/maps/:id/nodes/bulk', async (req, reply) => {
    const items = (req.body as { updates?: unknown } | null)?.updates;
    if (!Array.isArray(items) || items.length === 0 || items.length > BULK_UPDATE_MAX) {
      return reply.status(400).send({
        error: { code: 'VALIDATION_ERROR', message: `updates must be an array of 1–${BULK_UPDATE_MAX} items` },
      });
    }
    const results: Array<
      | { id: string; ok: true; node: CoreNode }
      | { id: string; ok: false; status: number; error: { code: string; message: string; current?: unknown } }
    > = [];
    for (const raw of items as Array<{ id?: unknown; fields?: unknown; expectedRevision?: unknown }>) {
      const id = typeof raw?.id === 'string' ? raw.id : '';
      if (!id || typeof raw.fields !== 'object' || raw.fields === null || Array.isArray(raw.fields)) {
        results.push({ id, ok: false, status: 400, error: { code: 'VALIDATION_ERROR', message: 'each item needs an id and a fields object' } });
        continue;
      }
      // The map guard checked THIS map; every node must belong to it.
      if ((await nodeDb.getNodeMapId(id)) !== req.params.id) {
        results.push({ id, ok: false, status: 404, error: { code: 'NODE_NOT_FOUND', message: `Node ${id} not found` } });
        continue;
      }
      const expectedRevision = typeof raw.expectedRevision === 'number' ? raw.expectedRevision : undefined;
      // Same shape as PUT: the lock lives next to the fields, not in them.
      const { expectedRevision: _ignored, ...fields } = raw.fields as nodeDb.UpdateNodeInput & { expectedRevision?: unknown };
      try {
        const result = await applyNodeUpdate(req.params.id, id, fields, expectedRevision, req.userId ?? null);
        results.push(result.ok ? { id, ok: true, node: result.node } : { id, ok: false, status: result.status, error: result.error });
      } catch (err) {
        // Earlier items are committed and broadcast — an unexpected error on
        // one item must not turn the whole answer into a 500 the client
        // would read as "nothing happened".
        req.log.error({ err, nodeId: id }, 'bulk node update failed');
        results.push({ id, ok: false, status: 500, error: { code: 'INTERNAL_ERROR', message: 'Update failed' } });
      }
    }
    const failed = results.filter((r) => !r.ok).length;
    return reply.send({ results, updated: results.length - failed, failed });
  });

  // ── POST /api/maps/:id/nodes/:nodeId/dependencies — Add a dependency ──
  app.post<{ Params: { id: string; nodeId: string } }>(
    '/api/maps/:id/nodes/:nodeId/dependencies',
    async (req, reply) => {
      const body = req.body as {
        targetNodeId: string;
        type: DependencyType;
        lag?: number;
      };

      if (!body.targetNodeId || !body.type) {
        return reply.status(400).send({
          error: { code: 'VALIDATION_ERROR', message: 'targetNodeId and type are required' },
        });
      }

      try {
        const updated = await nodeDb.addDependency(
          req.params.nodeId,
          body.targetNodeId,
          body.type,
          body.lag ?? 0,
        );

        broadcast(req.params.id, {
          type: 'node:updated',
          nodeId: req.params.nodeId,
          fields: ['dependencies'],
          node: updated,
        });

        return reply.status(201).send(updated);
      } catch (err) {
        if (err instanceof DependencyValidationError) {
          return reply.status(400).send({
            error: { code: 'DEPENDENCY_VALIDATION_ERROR', message: await dependencyErrorForUser(err, req.userId) },
          });
        }
        throw err;
      }
    },
  );

  // ── POST /api/maps/:id/nodes/:nodeId/attachments — Hang a file or link ──
  //
  // A sub-resource rather than a field on PUT, for the same reason
  // dependencies are: adding one attachment shouldn't mean sending the
  // whole array back, where two people adding at once each overwrite the
  // other's entry with the list they last read. `addAttachment` then does
  // the append as jsonb concat in one statement, so the narrower race that
  // remains at this level is closed in the database rather than argued
  // away — see the note there.
  app.post<{ Params: { id: string; nodeId: string } }>(
    '/api/maps/:id/nodes/:nodeId/attachments',
    async (req, reply) => {
      const body = (req.body ?? {}) as {
        kind?: 'file' | 'link';
        url?: string;
        title?: string;
        mimeType?: string | null;
        sizeBytes?: number | null;
      };

      if (!body.url || !body.kind) {
        return reply.status(400).send({
          error: { code: 'VALIDATION_ERROR', message: 'kind and url are required' },
        });
      }

      try {
        const updated = await nodeDb.addAttachment(
          req.params.nodeId,
          {
            kind: body.kind,
            url: body.url,
            title: body.title,
            mimeType: body.mimeType,
            sizeBytes: body.sizeBytes,
          },
          (req as { userId?: string }).userId ?? null,
        );

        broadcast(req.params.id, {
          type: 'node:updated',
          nodeId: req.params.nodeId,
          fields: ['attachments'],
          node: updated,
        });

        return reply.status(201).send(updated);
      } catch (err) {
        if (err instanceof nodeDb.AttachmentValidationError) {
          return reply.status(400).send({
            error: { code: 'ATTACHMENT_VALIDATION_ERROR', message: err.message },
          });
        }
        throw err;
      }
    },
  );

  // ── POST /api/maps/:id/nodes/:nodeId/attachments/file — Upload + hang, in one ──
  //
  // The door for callers that hold the whole file in memory and cannot
  // speak multipart: an MCP tool handler receives its arguments as JSON,
  // so an agent attaching a report sends the bytes as base64. Small by
  // construction — the ceiling below is a fraction of the streaming
  // route's — and anything bigger is pointed at `POST /api/media` with
  // curl and an API key, which already works for them.
  //
  // Store first, then attach; if the attach is refused (no such node, the
  // per-node ceiling) the stored file is removed again, so a rejected
  // request leaves nothing behind — same guarantee the streaming route
  // gives for a rejected upload.
  app.post<{ Params: { id: string; nodeId: string } }>(
    '/api/maps/:id/nodes/:nodeId/attachments/file',
    { bodyLimit: ATTACH_FILE_BODY_LIMIT },
    async (req, reply) => {
      const body = (req.body ?? {}) as {
        filename?: string;
        contentType?: string;
        contentBase64?: string;
      };
      if (!body.filename || typeof body.contentBase64 !== 'string' || body.contentBase64.length === 0) {
        return reply.status(400).send({
          error: { code: 'VALIDATION_ERROR', message: 'filename and contentBase64 are required' },
        });
      }
      // Buffer's base64 decoder skips anything it does not understand
      // rather than complaining, so a body of junk would "decode" to a
      // few bytes and get stored. Reject what is not base64 up front.
      if (!/^[A-Za-z0-9+/=\s]+$/.test(body.contentBase64)) {
        return reply.status(400).send({
          error: { code: 'VALIDATION_ERROR', message: 'contentBase64 is not base64' },
        });
      }
      const bytes = Buffer.from(body.contentBase64, 'base64');
      if (bytes.length === 0) {
        return reply.status(400).send({
          error: { code: 'VALIDATION_ERROR', message: 'The file is empty' },
        });
      }
      if (bytes.length > ATTACH_FILE_MAX_BYTES) {
        return reply.status(413).send({
          error: {
            code: 'FILE_TOO_LARGE',
            message: `Inline uploads are capped at ${Math.floor(ATTACH_FILE_MAX_BYTES / (1024 * 1024))} MB. Upload larger files with multipart: curl -H "Authorization: Bearer <api key>" -F file=@<path> <base>/api/media, then attach the returned url with POST …/attachments.`,
            maxBytes: ATTACH_FILE_MAX_BYTES,
          },
        });
      }
      const contentType =
        (body.contentType ?? '').split(';')[0].trim().toLowerCase() || 'application/octet-stream';

      const root = mediaDir();
      const stored = await storeMediaBytes(root, body.filename, contentType, bytes);
      try {
        const updated = await nodeDb.addAttachment(
          req.params.nodeId,
          {
            kind: 'file',
            url: stored.url,
            title: stored.displayName,
            mimeType: stored.contentType,
            sizeBytes: stored.size,
          },
          (req as { userId?: string }).userId ?? null,
        );
        broadcast(req.params.id, {
          type: 'node:updated',
          nodeId: req.params.nodeId,
          fields: ['attachments'],
          node: updated,
        });
        return reply.status(201).send(updated);
      } catch (err) {
        await discardStoredMedia(root, stored.id);
        if (err instanceof nodeDb.AttachmentValidationError) {
          return reply.status(400).send({
            error: { code: 'ATTACHMENT_VALIDATION_ERROR', message: err.message },
          });
        }
        throw err;
      }
    },
  );

  // ── DELETE /api/maps/:id/nodes/:nodeId/attachments/:attachmentId ──
  app.delete<{ Params: { id: string; nodeId: string; attachmentId: string } }>(
    '/api/maps/:id/nodes/:nodeId/attachments/:attachmentId',
    async (req, reply) => {
      const updated = await nodeDb.removeAttachment(
        req.params.nodeId,
        req.params.attachmentId,
      );

      if (!updated) {
        // `removeAttachment` answers null for both "no such node" and "no
        // such attachment"; say so rather than asserting the second, which
        // sends someone hunting for an attachment on a node that isn't
        // there.
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Node or attachment not found' },
        });
      }

      broadcast(req.params.id, {
        type: 'node:updated',
        nodeId: req.params.nodeId,
        fields: ['attachments'],
        node: updated,
      });

      return reply.send(updated);
    },
  );

  // ── GET /api/maps/:id/nodes/:nodeId/attachments/:attachmentId/text ──
  //
  // One page of a stored file's contents as text — the read path the
  // `read_attachment` tool and the in-app chat sit on. Unlike the file's
  // own capability URL this needs view on the map, and the node must hang
  // on it — both enforced by the plugin's map guard, like every route
  // here. File contents are where the 160-bit id stops being enough of a
  // boundary.
  //
  // A file that cannot be read as text (a link, an image, a file stored
  // elsewhere) is a 200 with `readable: false` and a reason, not an error:
  // the request was answered, and the caller wants the reason verbatim
  // to pass on. 404 is reserved for a node or attachment that isn't there.
  app.get<{
    Params: { id: string; nodeId: string; attachmentId: string };
    Querystring: { offset?: string; limit?: string };
  }>(
    '/api/maps/:id/nodes/:nodeId/attachments/:attachmentId/text',
    async (req, reply) => {
      const node = await nodeDb.getNode(req.params.nodeId);
      const attachment = node?.attachments?.find((a) => a.id === req.params.attachmentId);
      if (!node || !attachment) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Node or attachment not found' },
        });
      }
      const offset = Number.parseInt(req.query.offset ?? '', 10);
      const limit = Number.parseInt(req.query.limit ?? '', 10);
      const res = await readAttachmentText(attachment, {
        offset: Number.isFinite(offset) ? offset : undefined,
        limit: Number.isFinite(limit) ? limit : undefined,
      });
      return reply.send(
        res.readable
          ? { ...res, attachmentId: attachment.id }
          : { ...res, attachmentId: attachment.id, url: attachment.url },
      );
    },
  );

  // ── DELETE /api/maps/:id/nodes/:nodeId — Delete a node ────────
  app.delete<{ Params: { id: string; nodeId: string } }>(
    '/api/maps/:id/nodes/:nodeId',
    async (req, reply) => {
      // Snapshot the node text for the change log before it's soft-deleted
      // (still accessible via getNode since soft-delete preserves the row,
      // but reading it before the mutation keeps the snapshot path stable
      // even if we tighten getNode to filter deleted_at later).
      const deletedBefore = await nodeDb.getNode(req.params.nodeId);
      // Inherited release, resolved while the chain is still walkable —
      // after the delete no client can recover it (#333).
      const deletedVersionId = deletedBefore
        ? await nodeDb.resolveInheritedVersionId(deletedBefore.id)
        : null;

      const { deletedIds, parentChildIndex } = await nodeDb.deleteNode(req.params.nodeId);
      if (deletedIds.length === 0) {
        return reply.status(404).send({
          error: { code: 'NODE_NOT_FOUND', message: `Node ${req.params.nodeId} not found` },
        });
      }

      broadcast(req.params.id, {
        type: 'node:deleted',
        nodeId: req.params.nodeId,
        deletedIds,
      });

      // Change history: one event per deleted node id. Snapshot enough state
      // on the primary (root of deleted subtree) so burnup can reconstruct
      // scope/completed AND restoreNode can splice the subtree back at the
      // original children_order index. Secondary deletions are logged
      // without state — they're only used for audit, not restore.
      for (const id of deletedIds) {
        events
          .recordEvent({
            mapId: req.params.id,
            nodeId: id,
            userId: req.userId ?? null,
            eventType: 'node.deleted',
            oldValue:
              id === req.params.nodeId && deletedBefore
                ? {
                    text: deletedBefore.text,
                    parentId: deletedBefore.parentId,
                    effortEstimate: deletedBefore.effortEstimate ?? null,
                    percentComplete: deletedBefore.percentComplete ?? null,
                    isLeaf: (deletedBefore.childrenIds?.length ?? 0) === 0,
                    parentChildIndex,
                    versionId: deletedVersionId,
                  }
                : null,
          })
          .catch(() => {});
      }

      // Soft-delete intentionally does NOT close linked GitHub issues — the
      // delete is reversible from the Trash. The GC job that hard-deletes
      // rows after the retention window is where we close the linked GH
      // issues as not_planned (see closes #107, open question 1).

      return reply.status(204).send();
    },
  );

  // ── PUT /api/maps/:id/nodes/:nodeId/move — Move a node ───────
  app.put<{ Params: { id: string; nodeId: string } }>(
    '/api/maps/:id/nodes/:nodeId/move',
    async (req, reply) => {
      const body = req.body as { newParentId: string; position?: number };

      if (!body.newParentId) {
        return reply.status(400).send({
          error: { code: 'VALIDATION_ERROR', message: 'newParentId is required' },
        });
      }

      const beforeMove = await nodeDb.getNode(req.params.nodeId);
      let moved: CoreNode | null;
      try {
        moved = await nodeDb.moveNode(req.params.nodeId, body.newParentId, body.position);
      } catch (err) {
        if (err instanceof ParentValidationError) {
          const e = await parentErrorForUser(err, req.userId);
          return reply.status(e.status).send({ error: { code: e.code, message: e.message } });
        }
        throw err;
      }

      if (!moved) {
        return reply.status(404).send({
          error: { code: 'NODE_NOT_FOUND', message: `Node ${req.params.nodeId} not found` },
        });
      }

      broadcast(req.params.id, {
        type: 'node:moved',
        nodeId: req.params.nodeId,
        newParentId: body.newParentId,
        position: body.position,
      });

      if (beforeMove && beforeMove.parentId !== body.newParentId) {
        events
          .recordEvent({
            mapId: req.params.id,
            nodeId: req.params.nodeId,
            userId: req.userId ?? null,
            eventType: 'node.moved',
            oldValue: { parentId: beforeMove.parentId },
            newValue: { parentId: body.newParentId },
          })
          .catch(() => {});
      }

      return reply.send(moved);
    },
  );

  // ── POST /api/maps/:id/nodes/:nodeId/restore — Undelete (#107) ────
  app.post<{ Params: { id: string; nodeId: string } }>(
    '/api/maps/:id/nodes/:nodeId/restore',
    async (req, reply) => {
      const body = (req.body ?? {}) as { recursive?: boolean };
      try {
        const result = await nodeDb.restoreNode(req.params.nodeId, {
          recursive: body.recursive === true,
        });

        // Pull the now-live root so the response carries the same shape as
        // POST /nodes (the optimistic UI replaces its placeholder with this).
        const restoredRoot = await nodeDb.getNode(req.params.nodeId);

        broadcast(req.params.id, {
          type: 'node:restored',
          nodeId: req.params.nodeId,
          restoredIds: result.restoredIds,
          affectedParentIds: result.affectedParentIds,
        });

        events
          .recordEvent({
            mapId: req.params.id,
            nodeId: req.params.nodeId,
            userId: req.userId ?? null,
            eventType: 'node.restored',
            newValue: {
              restoredCount: result.restoredIds.length,
              recursive: body.recursive === true,
            },
          })
          .catch(() => {});

        return reply.status(200).send({
          restoredIds: result.restoredIds,
          affectedParentIds: result.affectedParentIds,
          node: restoredRoot,
        });
      } catch (err) {
        if (err instanceof nodeDb.RestoreError) {
          const status = err.code === 'NOT_FOUND' ? 404 : 409;
          return reply.status(status).send({
            error: { code: err.code, message: err.message },
          });
        }
        throw err;
      }
    },
  );

  // ── GET /api/maps/:id/trash — List soft-deleted subtree roots ────
  app.get<{
    Params: { id: string };
    Querystring: { sinceDays?: string; limit?: string };
  }>('/api/maps/:id/trash', async (req, reply) => {
    const sinceDays = req.query.sinceDays
      ? Math.max(1, Math.min(365, Number(req.query.sinceDays)))
      : undefined;
    const limit = req.query.limit
      ? Math.max(1, Math.min(1000, Number(req.query.limit)))
      : undefined;
    const rows = await nodeDb.listDeleted(req.params.id, { sinceDays, limit });
    return reply.send({ deleted: rows });
  });

  // ── POST /api/maps/:id/nodes/:nodeId/unblock — release a parked ticket ──
  // Undoes the fleet's give-up write (status=blocked + blockedReason + tag)
  // in one call; status rule in core `planUnblock`. Same fan-out as a PUT:
  // change_events, node:updated, GitHub sync.
  app.post<{ Params: { id: string; nodeId: string } }>(
    '/api/maps/:id/nodes/:nodeId/unblock',
    async (req, reply) => {
      try {
        const result = await unblockNode(req.params.id, req.params.nodeId, req.userId ?? null);
        broadcast(req.params.id, {
          type: 'node:updated',
          nodeId: req.params.nodeId,
          fields: result.changedFields,
          node: result.node,
        });
        syncNodeToGitHub(result.node, result.changedFields).catch(() => {});
        return reply.send({
          node: result.node,
          statusReset: result.statusReset,
          ...(result.labelWrite?.error ? { labelError: result.labelWrite.error } : {}),
        });
      } catch (err) {
        if (err instanceof UnblockNotFoundError) {
          return reply.status(404).send({ error: { code: 'NODE_NOT_FOUND', message: err.message } });
        }
        throw err;
      }
    },
  );

  // ── POST /api/maps/:id/nodes/:nodeId/flag-blocker — a blocker with a kind ──
  // Every blocker reaches a person or resolves itself: question → an ask on
  // the Questions card, person-step → needs-human, session → the session
  // tag, external → re-checked on a date, waits-on → a dependency
  // (services/flagBlocker.ts). No kind = a plain blockedReason, classified
  // after an hour.
  app.post<{ Params: { id: string; nodeId: string }; Body: Record<string, unknown> | null }>(
    '/api/maps/:id/nodes/:nodeId/flag-blocker',
    async (req, reply) => {
      const parsed = parseFlagBlockerBody(req.body);
      if ('error' in parsed) return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: parsed.error } });
      try {
        const r = await flagBlocker(req.params.id, req.params.nodeId, parsed, req.userId ?? null);
        return reply.send({ node: r.node, kind: r.kind, ...(r.dependsOn ? { dependsOn: r.dependsOn } : {}), ...(r.heldByParked ? { heldByParked: r.heldByParked } : {}) });
      } catch (err) {
        if (err instanceof FlagBlockerError) {
          const status = err.code === 'NODE_NOT_FOUND' ? 404 : 400;
          return reply.status(status).send({ error: { code: err.code, message: err.message } });
        }
        if (err instanceof DependencyValidationError) {
          return reply.status(400).send({ error: { code: 'DEPENDENCY_INVALID', message: await dependencyErrorForUser(err, req.userId) } });
        }
        if (err instanceof WorkerNoteOnContainerError) {
          return reply.status(409).send({ error: { code: 'WORKER_NOTE_ON_CONTAINER', message: err.message } });
        }
        throw err;
      }
    },
  );

  // ── GET /api/maps/:mapId/changes — Query the change log ─────
  app.get<{
    Params: { id: string };
    Querystring: { nodeId?: string; eventType?: string; fieldName?: string; sinceDays?: string; limit?: string };
  }>('/api/maps/:id/changes', async (req, reply) => {
    const { nodeId, eventType, fieldName, sinceDays, limit } = req.query;
    const since =
      sinceDays && !Number.isNaN(Number(sinceDays))
        ? new Date(Date.now() - Number(sinceDays) * 86_400_000)
        : undefined;
    // `eventType` takes a comma-separated list (the claim trail reads all
    // three claim types in one query); a single value keeps working.
    const types = (eventType ?? '')
      .split(',')
      .map((t) => t.trim())
      .filter((t) => t.length > 0) as events.EventType[];
    const rows = await events.listEvents({
      mapId: req.params.id,
      nodeId,
      eventType: types.length === 1 ? types[0] : undefined,
      eventTypes: types.length > 1 ? types : undefined,
      fieldName,
      since,
      limit: limit ? Math.min(1000, Math.max(1, Number(limit))) : 200,
    });
    return reply.send({ events: rows });
  });

  // ── Who last touched each node (Workload view) ────────────────
  //
  // Returns one entry per live node of the map. The Workload view uses it
  // as the last fallback for "whose work is this?", behind assigneeIds and
  // claimedBySession — see `computeWorkloads`.
  app.get<{ Params: { id: string } }>('/api/maps/:id/nodes/actors', async (req, reply) => {
    const actors = await events.getLastActorByNode(req.params.id);
    return reply.send({ actors });
  });
}

/** Upper bound on one bulk request — a drag-renumber or multi-select edit, not a migration. */
export const BULK_UPDATE_MAX = 500;

type NodeUpdateResult =
  | { ok: true; node: CoreNode }
  | { ok: false; status: number; error: { code: string; message: string; current?: unknown } };

/**
 * expectedDoneAt is an ETA: omitted, null (clear) or an ISO 8601 date-time
 * with Z or an offset — the shape the MCP tools' zod datetime() accepts.
 * The round trip through Date rejects calendar rollovers (Feb 30).
 */
const ISO_DATETIME = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
function isValidExpectedDoneAt(v: unknown): boolean {
  if (v === undefined || v === null) return true;
  if (typeof v !== 'string') return false;
  const m = ISO_DATETIME.exec(v);
  if (!m) return false;
  const day = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return day.getUTCMonth() === +m[2] - 1 && day.getUTCDate() === +m[3];
}

/**
 * Lead-time fields (#654): leadTime a non-negative number, requestedAt a
 * calendar date (YYYY-MM-DD), waitingOn text — each may be null (clear) or
 * omitted. Returns the problem, or null when they are fine.
 */
/** flag-blocker's body, checked: kind one of FLAG_BLOCKER_KINDS (or none), reason text, the kind's own fields. */
export function parseFlagBlockerBody(body: unknown): FlagBlockerInput | { error: string } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const out: FlagBlockerInput = { reason: typeof b.reason === 'string' ? b.reason : '' };
  if (b.kind !== undefined && b.kind !== null) {
    if (typeof b.kind !== 'string' || !(FLAG_BLOCKER_KINDS as readonly string[]).includes(b.kind)) {
      return { error: `kind must be one of ${FLAG_BLOCKER_KINDS.join(', ')}` };
    }
    out.kind = b.kind as FlagBlockerKind;
  }
  if (b.reason !== undefined && typeof b.reason !== 'string') return { error: 'reason must be a string' };
  if (out.kind !== 'waits-on' && !out.reason.trim()) return { error: 'reason is required' };
  if (b.answerer != null) {
    if (typeof b.answerer !== 'string') return { error: 'answerer must be a string' };
    out.answerer = b.answerer;
  }
  if (b.options != null) {
    if (!Array.isArray(b.options) || b.options.some((o) => typeof o !== 'string')) return { error: 'options must be an array of strings' };
    out.options = b.options as string[];
  }
  if (b.optionNext != null) {
    if (typeof b.optionNext !== 'object' || Array.isArray(b.optionNext) || !Object.values(b.optionNext).every(isStepFollowUp)) {
      return { error: 'optionNext must map an option to fleet, done or mine' };
    }
    out.optionNext = b.optionNext as FlagBlockerInput['optionNext'];
  }
  if (b.recheckDays != null) {
    if (typeof b.recheckDays !== 'number' || !Number.isFinite(b.recheckDays) || b.recheckDays < 0) return { error: 'recheckDays must be a number ≥ 0' };
    out.recheckDays = b.recheckDays;
  }
  if (b.doneMeans != null) {
    if (typeof b.doneMeans !== 'string') return { error: 'doneMeans must be a string' };
    out.doneMeans = b.doneMeans;
  }
  if (b.waitsOn != null) {
    if (typeof b.waitsOn !== 'string') return { error: 'waitsOn must be a string' };
    out.waitsOn = b.waitsOn;
  }
  return out;
}

export function leadTimeFieldsError(body: { leadTime?: unknown; requestedAt?: unknown; waitingOn?: unknown }): string | null {
  const { leadTime, requestedAt, waitingOn } = body;
  if (leadTime != null && (typeof leadTime !== 'number' || !Number.isFinite(leadTime) || leadTime < 0)) {
    return 'leadTime must be a non-negative number or null';
  }
  if (requestedAt != null) {
    const m = typeof requestedAt === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(requestedAt) : null;
    const day = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
    if (!m || !day || day.getUTCMonth() !== +m[2] - 1 || day.getUTCDate() !== +m[3]) {
      return 'requestedAt must be a date (YYYY-MM-DD) or null';
    }
  }
  if (waitingOn != null && typeof waitingOn !== 'string') return 'waitingOn must be text or null';
  return null;
}

const EXPECTED_DONE_AT_ERROR = {
  code: 'VALIDATION_ERROR',
  message: 'expectedDoneAt must be an ISO 8601 timestamp or null',
};

/**
 * One node update with everything the PUT route does around the write:
 * optimistic lock, root-text → map name, broadcast, re-embed, outbound
 * forge sync, title auto-link, change history and claim trail. Shared by
 * PUT /nodes/:nodeId and PATCH /nodes/bulk (#115).
 */
async function applyNodeUpdate(
  mapId: string,
  nodeId: string,
  input: nodeDb.UpdateNodeInput & { reportedBy?: unknown },
  expectedRevision: number | undefined,
  userId: string | null,
): Promise<NodeUpdateResult> {
  // My page 3/7: `reportedBy` (a user id) credits the node to the person the
  // idea came from — the map's owner/admins only, never an agent. Refused
  // before anything is written; the DB's generic update never sees it.
  const { reportedBy, ...body } = input;
  if (reportedBy !== undefined) {
    const denied = await creditDenied(mapId, userId, reportedBy);
    if (denied) return { ok: false, status: denied.status, error: { code: denied.code, message: denied.message } };
  }
  const onlyCredit = reportedBy !== undefined && Object.keys(body).length === 0;
  if (!isValidExpectedDoneAt(body.expectedDoneAt)) {
    return { ok: false, status: 400, error: EXPECTED_DONE_AT_ERROR };
  }
  const leadTimeError = leadTimeFieldsError(body);
  if (leadTimeError) {
    return { ok: false, status: 400, error: { code: 'VALIDATION_ERROR', message: leadTimeError } };
  }

  // Snapshot current values of tracked fields before mutating so we can
  // diff them into the change log.
  const before = await nodeDb.getNode(nodeId);

  let updated: CoreNode | null;
  try {
    updated = onlyCredit ? before : await nodeDb.updateNode(nodeId, body, expectedRevision);
  } catch (err) {
    if (err instanceof DependencyValidationError) {
      return { ok: false, status: 400, error: { code: 'DEPENDENCY_VALIDATION_ERROR', message: await dependencyErrorForUser(err, userId ?? undefined) } };
    }
    if (err instanceof TagsModeConflictError) {
      return { ok: false, status: 400, error: { code: 'TAGS_MODE_CONFLICT', message: err.message } };
    }
    if (err instanceof RequirementIdConflictError) {
      return { ok: false, status: 400, error: { code: 'REQUIREMENT_ID_CONFLICT', message: err.message } };
    }
    if (err instanceof PhaseIdValidationError) {
      return { ok: false, status: 400, error: { code: 'UNKNOWN_PHASE_ID', message: err.message } };
    }
    if (err instanceof DoneProgressConflictError) {
      return { ok: false, status: 400, error: { code: 'DONE_PROGRESS_CONFLICT', message: err.message } };
    }
    if (err instanceof WorkerNoteOnContainerError) {
      return { ok: false, status: 409, error: { code: 'WORKER_NOTE_ON_CONTAINER', message: err.message } };
    }
    if (err instanceof RevisionConflictError) {
      return {
        ok: false,
        status: 409,
        error: {
          code: 'REVISION_CONFLICT',
          message: 'Node was modified by someone else; reload and retry.',
          current: err.current,
        },
      };
    }
    throw err;
  }
  if (!updated) {
    return { ok: false, status: 404, error: { code: 'NODE_NOT_FOUND', message: `Node ${nodeId} not found` } };
  }
  if (reportedBy !== undefined) {
    updated = (await creditNode(mapId, nodeId, reportedBy as string, userId!, { broadcast: false })) ?? updated;
  }

  // If the root node's text changed, keep the map name in sync
  if (body.text !== undefined && updated.parentId === null) {
    await mapDb.updateMap(mapId, { name: body.text });
  }

  // Broadcast the change
  broadcast(mapId, {
    type: 'node:updated',
    nodeId,
    fields: Object.keys(input),
    node: updated,
  });

  // Re-embed if text or description changed (other fields don't affect the vector)
  if (body.text !== undefined || body.description !== undefined) {
    scheduleEmbedNode(nodeId);
  }

  // Fire outbound GitHub sync (non-blocking)
  syncNodeToGitHub(updated, Object.keys(body)).catch(() => {});

  // Auto-link to GitHub when the title was just changed AND the node has
  // no existing GitHub link (#58). The "no existing link" gate is the
  // important one — we must never override an explicit prior link, even
  // if the new title points elsewhere.
  if (body.text !== undefined && before) {
    const hadGithubLink = before.externalLinks.some((l) => isForgeLink(l));
    if (!hadGithubLink) {
      autoLinkNodeFromTitle(nodeId, mapId, updated.text).catch((err) => {
        console.warn('[github-autolink] update_node autolink failed:', err);
      });
    }
  }

  // Change history (fire-and-forget): one event per tracked field that
  // actually changed.
  if (before) {
    events.recordFieldChanges(mapId, nodeId, userId, before, updated).catch(() => {});
    // Claim trail. The DB layer nulls the claim on a move to done; a
    // worker parking a ticket writes status=blocked + claimedBySession
    // null in one PUT; anything else that drops the claim here is a
    // plain release. Same reason vocabulary as release_node / the sweeper.
    const becameDone = updated.completedAt != null && before.completedAt == null;
    // flag_blocker writes only blockedReason and leaves the status alone
    // (blocked_digest / risk_scan key on the reason too) — that is a block
    // as much as status=blocked is.
    const becameBlocked =
      (updated.status === 'blocked' && before.status !== 'blocked') || (updated.blockedReason != null && before.blockedReason == null);
    events
      .recordClaimTransition(mapId, nodeId, userId, before, updated, {
        reason: becameDone ? 'done' : becameBlocked ? 'blocked' : 'release',
        note: becameBlocked ? updated.blockedReason : null,
      })
      .catch(() => {});
  }

  return { ok: true, node: updated };
}
