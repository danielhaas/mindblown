/**
 * Deciding on proposed tickets (#494): approve, edit & approve, approve &
 * ask (the AI read's open questions go on the issue as the work starts),
 * reject.
 *
 * Who may decide: a person with edit or admin on the map — the trusted
 * list (trust_policy trustedUserIds) as before, and every editor (Dan's
 * decision 03.12.2026). The list still alone decides auto-approval at
 * filing (#492). A fleet service user (users.kind = 'fleet') never
 * decides, even when an admin put it on the list — a worker key must not
 * let its own follow-ups through; nor does an API key (routes/approvals).
 *
 * The stamp records who, with which right and when (`by` = the user id,
 * `role` = trusted / admin / editor). A reject leaves
 * the node where it is — the queue holds rejected work — and posts the
 * note on the linked forge issue; the issue stays open unless asked.
 */
import { eq, inArray } from 'drizzle-orm';
import { approvalHints, buildIsDonePredicate, isForgeLink, MAX_AI_NOTE_LENGTH, MAX_ASK_QUESTIONS, nextStepOf, proseMirrorToPlainText, trustLevel } from '@mindblown/core';
import type { ApprovalAiNote, ApproveInput, ApproverRole, AskReporterInput, NodeApproval, SetAiNoteInput, Node as CoreNode, PendingApproval, PendingApprovalList, RejectInput } from '@mindblown/core';
import { closeGitHubIssue, commentOnGitHubIssue, parseExternalId } from '@mindblown/integrations';
import { db } from '../db/connection.js';
import { maps, users } from '../db/schema.js';
import * as mapDb from '../db/maps.js';
import * as nodeDb from '../db/nodes.js';
import * as permDb from '../db/permissions.js';
import { proposalNodeIds } from '../db/proposals.js';
import { recordEvent, recordFieldChanges } from '../db/events.js';
import { getGitHubContextForMap } from '../lib/githubContext.js';
import { getFleetForUser } from './fleets.js';
import { productMapIds } from './products.js';
import { waitingMaps } from '../lib/waitingMaps.js';
import { loadTrustContext } from './trustPolicy.js';
import { currentReviews, reviewTextHash } from './approvalReview.js';
import { listAiNotes, markReporterAsked, setAiNote as saveAiNote } from '../db/approvalReviews.js';
import { OUTSIDE_AUTHOR_HOLD_TAG } from '../lib/forgeTrust.js';

export interface ApprovalError {
  status: 400 | 403 | 404 | 409;
  code: string;
  message: string;
}

/** What one decision wrote: the node, and the forge writes with their outcome. */
export interface ApprovalOutcome {
  node: CoreNode;
  changedFields: string[];
  writes: Array<{ kind: 'comment' | 'close'; target: string; done: boolean; error?: string }>;
}

/**
 * May this user decide on this map's proposals, and with which right? A
 * person with edit or admin on the map (Dan's decision 03.12.2026) — the
 * trusted list no longer gates deciding, it only names the right on the
 * stamp. No permission row = no decision.
 */
export async function approverRight(userId: string, mapId: string): Promise<{ role: ApproverRole } | ApprovalError> {
  // 'fleet' and 'fleet_retired' service users, agents; anything not a person.
  const [user] = await db.select({ kind: users.kind }).from(users).where(eq(users.id, userId));
  if (user?.kind !== 'person') return { status: 403, code: 'NOT_TRUSTED', message: 'A fleet key cannot approve or reject tickets' };
  const permission = await permDb.getPermission(mapId, userId);
  if (!permDb.hasPermission(permission, 'edit')) {
    return { status: 403, code: 'FORBIDDEN', message: 'Approving or rejecting tickets needs edit access to the map — ask a map admin' };
  }
  const ctx = await loadTrustContext(mapId);
  if (!ctx) return { status: 404, code: 'MAP_NOT_FOUND', message: `Map ${mapId} not found` };
  return { role: ctx.policy.trustedUserIds.includes(userId) ? 'trusted' : permission === 'admin' ? 'admin' : 'editor' };
}

/** May this user decide on this map's proposals? null = yes, else why not. */
export async function approverRefusal(userId: string, mapId: string): Promise<ApprovalError | null> {
  const right = await approverRight(userId, mapId);
  return 'code' in right ? right : null;
}

/**
 * Which maps a list covers: one map, a fleet's maps the reader can view, or
 * all of the reader's maps. A list over several maps leaves archived maps
 * out (lib/waitingMaps) unless `includeArchived`; a named map
 * answers even when archived, flagged `archived`.
 */
export async function mapsInScope(
  userId: string,
  scope: ApprovalScope,
  opts: { includeArchived?: boolean } = {},
): Promise<Array<{ id: string; name: string; archived: boolean }> | ApprovalError> {
  const all = await unfilteredMapsInScope(userId, scope, opts);
  if (!scope.productId || 'status' in all) return all;
  // Products 3/7: only the product's maps the reader can view; an unreadable product is a 404.
  const ids = await productMapIds(userId, scope.productId);
  if ('status' in ids) return ids;
  return all.filter((m) => ids.has(m.id));
}

/** Which maps a cross-map read covers: one map, a fleet's, (neither) every viewable map — and then only a product's. */
export interface ApprovalScope {
  mapId?: string;
  fleetId?: string;
  productId?: string;
}

async function unfilteredMapsInScope(
  userId: string,
  scope: ApprovalScope,
  opts: { includeArchived?: boolean },
): Promise<Array<{ id: string; name: string; archived: boolean }> | ApprovalError> {
  if (scope.mapId) {
    if (!permDb.hasPermission(await permDb.getPermission(scope.mapId, userId), 'view')) {
      return { status: 403, code: 'FORBIDDEN', message: 'View access required' };
    }
    const [map] = await db.select({ id: maps.id, name: maps.name, archivedAt: maps.archivedAt }).from(maps).where(eq(maps.id, scope.mapId));
    if (!map) return { status: 404, code: 'MAP_NOT_FOUND', message: `Map ${scope.mapId} not found` };
    return [{ id: map.id, name: map.name, archived: map.archivedAt != null }];
  }
  let all: Array<{ id: string; name: string; archivedAt: string | Date | null }>;
  if (scope.fleetId) {
    const view = await getFleetForUser(userId, scope.fleetId);
    if ('status' in view) return { status: view.status === 403 ? 403 : 404, code: view.code, message: view.message };
    all = view.maps;
  } else {
    all = await mapDb.listMapsForUser(userId);
  }
  return (opts.includeArchived ? all : waitingMaps(all)).map((m) => ({ id: m.id, name: m.name, archived: m.archivedAt != null }));
}

function issueOf(node: CoreNode): PendingApproval['issue'] {
  const link = node.externalLinks.find((l) => isForgeLink(l) && !l.isPullRequest);
  return link ? { ref: link.externalId, url: link.url } : null;
}

/** The proposed tickets in scope (proposals left out — services/proposals listOpenProposals), each with its reporter and whether the reader may decide. */
export async function listPendingApprovals(userId: string, scope: ApprovalScope): Promise<PendingApprovalList | ApprovalError> {
  const inScope = await mapsInScope(userId, scope);
  if ('status' in inScope) return inScope;
  // Done by the map's own workflow (category or name), as the pull queue reads it.
  const isDone = new Map<string, (status: string | null) => boolean>();
  const nodes: CoreNode[] = [];
  const proposed = await nodeDb.listProposedNodes(inScope.map((m) => m.id));
  // Proposals (Contributions 4/5) wait in their own section — decided by anyone with edit, batched in the daily mail.
  const proposals = await proposalNodeIds(proposed.map((n) => n.id));
  for (const n of proposed) {
    if (proposals.has(n.id)) continue;
    if (!isDone.has(n.mapId)) isDone.set(n.mapId, buildIsDonePredicate((await mapDb.getStatusWorkflow(n.mapId)) ?? []));
    if (n.status !== 'done' && n.status !== 'cancelled' && !isDone.get(n.mapId)!(n.status)) nodes.push(n);
  }
  const names = new Map(inScope.map((m) => [m.id, m.name]));
  const reporterIds = [...new Set(nodes.flatMap((n) => (n.reportedBy?.kind === 'user' ? [n.reportedBy.userId] : [])))];
  const userNames = new Map(
    reporterIds.length === 0
      ? []
      : (await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, reporterIds))).map((u) => [u.id, u.name]),
  );
  const items: PendingApproval[] = [];
  const mayDecide = new Map<string, boolean>();
  const trusted = new Map<string, boolean>();
  const reviews = await currentReviews(nodes);
  const notes = await listAiNotes(nodes.map((n) => n.id));
  for (const node of nodes) {
    const ctx = await loadTrustContext(node.mapId);
    if (!ctx || !node.approval) continue;
    if (!mayDecide.has(node.mapId)) {
      const right = await approverRight(userId, node.mapId);
      mayDecide.set(node.mapId, !('code' in right));
      trusted.set(node.mapId, !('code' in right) && right.role === 'trusted');
    }
    const r = node.reportedBy;
    const description = proseMirrorToPlainText(node.description);
    items.push({
      mapId: node.mapId,
      mapName: names.get(node.mapId) ?? '',
      nodeId: node.id,
      revision: node.revision,
      title: node.text,
      description,
      reportedBy: r,
      reporterLabel: !r ? 'unknown' : r.kind === 'forge' ? `${r.provider}:${r.login}` : (userNames.get(r.userId) ?? 'a deleted user'),
      trustLevel: trustLevel(node, ctx.policy, ctx.memberIds, ctx.forgeUsers),
      approval: node.approval,
      issue: issueOf(node),
      hints: approvalHints(`${node.text}\n${description}`),
      review: reviews.get(node.id) ?? null,
      aiNote: aiNoteOf(notes.get(node.id)),
      canApprove: mayDecide.get(node.mapId)!,
      canAutoMerge: trusted.get(node.mapId)!,
      createdAt: node.createdAt,
    });
  }
  return { items, now: new Date().toISOString() };
}

/** The node on this map, refusing anything a decision can't apply to. */
async function decidable(userId: string, mapId: string, nodeId: string): Promise<{ node: CoreNode; role: ApproverRole } | ApprovalError> {
  const right = await approverRight(userId, mapId);
  if ('code' in right) return right;
  const node = await nodeDb.getNode(nodeId);
  if (!node || node.mapId !== mapId) return { status: 404, code: 'NODE_NOT_FOUND', message: `Node ${nodeId} not found on this map` };
  return { node, role: right.role };
}

/**
 * Write the stamp only if the node still carries the state the decision
 * was made on — two devices deciding at once: the second gets a 409, `by`
 * does not move. `note` (a reject's) goes into the change log with it.
 * Also a proposal's decision (services/proposals.ts).
 */
export async function writeStamp(userId: string, node: CoreNode, approval: NodeApproval, note?: string): Promise<CoreNode | ApprovalError> {
  const saved = await nodeDb.setApproval(node.id, approval, node.approval?.state ?? null);
  if (!saved) return { status: 409, code: 'DECIDED_ELSEWHERE', message: 'Someone decided on this ticket in the meantime — reload' };
  const newValue = note ? { ...approval, note } : approval;
  await recordEvent({ mapId: node.mapId, nodeId: node.id, userId, eventType: 'node.field_changed', fieldName: 'approval', oldValue: node.approval, newValue });
  return saved;
}

/**
 * Approve a proposed (or rejected) ticket. With `description` the text is
 * written first — "edit & approve". `expectedRevision` = the revision the
 * person read: a ticket whose text changed since (a reporter's edit came
 * in through the forge) is a 409, so a yes never covers text nobody saw.
 */
export async function approveTicket(userId: string, mapId: string, nodeId: string, input: ApproveInput): Promise<ApprovalOutcome | ApprovalError> {
  if (input.merge !== undefined && input.merge !== 'auto' && input.merge !== 'pr-only') {
    return { status: 400, code: 'VALIDATION_ERROR', message: 'merge must be "auto" or "pr-only"' };
  }
  if (input.description !== undefined && typeof input.description !== 'string') {
    return { status: 400, code: 'VALIDATION_ERROR', message: 'description must be a string' };
  }
  if (input.expectedRevision !== undefined && !Number.isInteger(input.expectedRevision)) {
    return { status: 400, code: 'VALIDATION_ERROR', message: 'expectedRevision must be an integer' };
  }
  let askQuestions: string[] | null = null;
  if (input.askQuestions !== undefined) {
    // Approve & ask: the mark lands on the review of the text the person read.
    if (!Number.isInteger(input.expectedRevision)) return { status: 400, code: 'VALIDATION_ERROR', message: 'expectedRevision (the revision you read) is required with askQuestions' };
    if (input.description !== undefined) return { status: 400, code: 'VALIDATION_ERROR', message: 'Edit & approve and approve & ask are separate steps' };
    const q = cleanQuestions(input.askQuestions);
    if ('code' in q) return q;
    askQuestions = q;
  }
  const found = await decidable(userId, mapId, nodeId);
  if ('code' in found) return found;
  const { node, role } = found;
  if (node.approval?.state === 'approved') return { status: 409, code: 'ALREADY_APPROVED', message: 'This ticket is already approved' };
  // Editors approve; only the trusted list lets the fleet merge on its own. A merge mode the policy already gave the ticket stays.
  if (role !== 'trusted' && input.merge === 'auto' && (node.approval?.merge ?? 'pr-only') !== 'auto') {
    return { status: 403, code: 'AUTO_MERGE_NEEDS_TRUST', message: "Only people on the map's trusted list can let the fleet merge on its own — approve it to stop at the PR" };
  }
  if (input.expectedRevision !== undefined && node.revision !== input.expectedRevision) {
    return { status: 409, code: 'TEXT_CHANGED', message: 'The ticket changed since you read it — reload and read it again' };
  }
  // Refused before the stamp: a yes that was meant to come with questions must not go out without them.
  const target = askQuestions ? await askTarget(node) : null;
  if (target && 'code' in target) return target;

  const changedFields: string[] = [];
  let current = node;
  if (input.description !== undefined && input.description.trim() !== proseMirrorToPlainText(node.description).trim()) {
    let edited: CoreNode | null;
    try {
      edited = await nodeDb.updateNode(node.id, { description: input.description.trim() || null }, node.revision);
    } catch (err) {
      if (err instanceof nodeDb.RevisionConflictError) return { status: 409, code: 'TEXT_CHANGED', message: 'The ticket changed while you edited it — reload' };
      throw err;
    }
    if (!edited) return { status: 404, code: 'NODE_NOT_FOUND', message: `Node ${node.id} not found` };
    // Who rewrote the ticket just before letting it through belongs in the trail.
    await recordFieldChanges(mapId, node.id, userId, node, edited);
    current = edited;
    changedFields.push('description');
  }
  const stamp: NodeApproval = {
    state: 'approved',
    merge: input.merge ?? node.approval?.merge ?? 'pr-only',
    by: userId,
    role,
    at: new Date().toISOString(),
  };
  let saved = await writeStamp(userId, current, stamp);
  if ('code' in saved) return saved;
  changedFields.push('approval');
  const released = await releaseIngestHold(userId, saved);
  if (released) {
    saved = released;
    changedFields.push('tags');
  }
  const writes = askQuestions && target ? [await postQuestions(userId, node, target, askQuestions, 'approved')] : [];
  return { node: saved, changedFields, writes };
}

/**
 * An issue from an outside author lands with the `needs-human` hold
 * (lib/forgeTrust.ts, older than the approval gate) as well as proposed.
 * The approval is the decision that hold waits for — keeping the tag
 * would leave an approved ticket skipped as human-only. Only on a ticket
 * a forge author reported, and not when a person made the ticket theirs
 * ("Next step (a person): …", written with every deliberate needs-human):
 * that hold is a person's, not the ingest's. Remove-only, so a tag edit
 * landing at the same moment survives. Best effort: the approval stands
 * if this write fails.
 */
async function releaseIngestHold(userId: string, node: CoreNode): Promise<CoreNode | null> {
  if (node.reportedBy?.kind !== 'forge' || nextStepOf(node.description) !== null) return null;
  const hold = node.tags.filter((t) => t.toLowerCase() === OUTSIDE_AUTHOR_HOLD_TAG);
  if (hold.length === 0) return null;
  try {
    const updated = await nodeDb.updateNode(node.id, { tagsRemove: hold });
    if (updated) await recordFieldChanges(node.mapId, node.id, userId, node, updated);
    return updated;
  } catch (err) {
    console.warn(`[approve] ${node.id} approved, but the needs-human hold could not be removed:`, err);
    return null;
  }
}

function rejectLine(by: string, note: string): string {
  return `Rejected (${by}, ${new Date().toISOString().slice(0, 10)}): ${note}`;
}

/**
 * Reject a proposed ticket: the queue never runs it. Only proposed — an
 * approved ticket may already be claimed, and rejecting would not stop
 * its worker. The note goes into the change log and on the forge issue.
 */
export async function rejectTicket(userId: string, mapId: string, nodeId: string, input: RejectInput): Promise<ApprovalOutcome | ApprovalError> {
  if (input.note !== undefined && typeof input.note !== 'string') return { status: 400, code: 'VALIDATION_ERROR', message: 'note must be a string' };
  const found = await decidable(userId, mapId, nodeId);
  if ('code' in found) return found;
  const { node, role } = found;
  if (node.approval?.state !== 'proposed') {
    return { status: 409, code: 'NOT_PROPOSED', message: `Only a proposed ticket can be rejected (this one is ${node.approval?.state ?? 'unstamped'})` };
  }

  const note = input.note?.trim() ?? '';
  const stamp: NodeApproval = { state: 'rejected', merge: node.approval.merge, by: userId, role, at: new Date().toISOString() };
  const saved = await writeStamp(userId, node, stamp, note || undefined);
  if ('code' in saved) return saved;

  const writes: ApprovalOutcome['writes'] = [];
  const link = node.externalLinks.find((l) => isForgeLink(l) && !l.isPullRequest);
  if (link && (note || input.closeIssue)) {
    const ctx = await getGitHubContextForMap(mapId);
    const parsed = parseExternalId(link.externalId);
    const fail = (kind: 'comment' | 'close', error: string) => writes.push({ kind, target: link.externalId, done: false, error });
    if (note) {
      if (!ctx || !parsed) fail('comment', 'map has no issue tracker connected — note not posted');
      else {
        const [me] = await db.select({ name: users.name }).from(users).where(eq(users.id, userId));
        try {
          await commentOnGitHubIssue(parsed.owner, parsed.repo, parsed.issueNumber, rejectLine(me?.name.split(/\s+/)[0] || 'a trusted user', note), ctx.forge);
          writes.push({ kind: 'comment', target: link.externalId, done: true });
        } catch (err) {
          fail('comment', err instanceof Error ? err.message : String(err));
        }
      }
    }
    if (input.closeIssue) {
      if (!ctx) fail('close', 'map has no issue tracker connected — issue left open');
      else {
        try {
          await closeGitHubIssue(link, ctx.forge, 'not_planned');
          writes.push({ kind: 'close', target: link.externalId, done: true });
        } catch (err) {
          fail('close', err instanceof Error ? err.message : String(err));
        }
      }
    }
  }
  return { node: saved, changedFields: ['approval'], writes };
}

export function askReporterComment(by: string, questions: string[], approved = false): string {
  const date = new Date().toISOString().slice(0, 10);
  return [
    approved
      ? `Approved — work on this starts now. A few open points (${by}, ${date}); until you answer, the agent picks a sensible default for each and says so in the pull request:`
      : `Before this can be approved, a few questions (${by}, ${date}):`,
    '',
    ...questions.map((q) => `- ${q}`),
    '',
    approved ? 'Please answer here.' : 'Please answer here or edit the issue description.',
  ].join('\n');
}

/** The questions as posted: trimmed, deduplicated, 1–MAX_ASK_QUESTIONS of up to 500 characters. */
function cleanQuestions(raw: unknown): string[] | ApprovalError {
  if (!Array.isArray(raw)) return { status: 400, code: 'VALIDATION_ERROR', message: 'questions must be a list of strings' };
  const questions = [...new Set(raw.filter((q): q is string => typeof q === 'string').map((q) => q.replace(/\s+/g, ' ').trim()).filter(Boolean))];
  if (questions.length === 0) return { status: 400, code: 'VALIDATION_ERROR', message: 'At least one question is required' };
  if (questions.length > MAX_ASK_QUESTIONS || questions.some((q) => q.length > 500)) {
    return { status: 400, code: 'VALIDATION_ERROR', message: `At most ${MAX_ASK_QUESTIONS} questions of up to 500 characters` };
  }
  return questions;
}

interface AskTarget {
  ref: string;
  issue: NonNullable<ReturnType<typeof parseExternalId>>;
  forge: NonNullable<Awaited<ReturnType<typeof getGitHubContextForMap>>>['forge'];
}

/** Where the questions go: the linked issue on the map's connected forge. */
async function askTarget(node: CoreNode): Promise<AskTarget | ApprovalError> {
  const link = node.externalLinks.find((l) => isForgeLink(l) && !l.isPullRequest);
  const issue = link ? parseExternalId(link.externalId) : null;
  if (!link || !issue) return { status: 400, code: 'NO_ISSUE', message: 'This ticket has no linked issue to ask on' };
  const ctx = await getGitHubContextForMap(node.mapId);
  if (!ctx) return { status: 400, code: 'NO_ISSUE', message: 'The map has no issue tracker connected' };
  return { ref: link.externalId, issue, forge: ctx.forge };
}

/** Post the questions and mark the review of `node`'s text asked. A failed post marks nothing. */
async function postQuestions(userId: string, node: CoreNode, target: AskTarget, questions: string[], state: 'proposed' | 'approved'): Promise<ApprovalOutcome['writes'][number]> {
  const [me] = await db.select({ name: users.name }).from(users).where(eq(users.id, userId));
  const { owner, repo, issueNumber } = target.issue;
  try {
    await commentOnGitHubIssue(owner, repo, issueNumber, askReporterComment(me?.name.split(/\s+/)[0] || 'a trusted user', questions, state === 'approved'), target.forge);
  } catch (err) {
    return { kind: 'comment', target: target.ref, done: false, error: err instanceof Error ? err.message : String(err) };
  }
  // The comment is out: a bookkeeping failure must not read as "not posted" and invite a second post.
  try {
    await markReporterAsked(node.id, reviewTextHash(node.text, proseMirrorToPlainText(node.description)), new Date(), questions);
    await recordEvent({ mapId: node.mapId, nodeId: node.id, userId, eventType: 'node.field_changed', fieldName: 'reporter_asked', oldValue: null, newValue: { questions, issue: target.ref, approved: state === 'approved' } });
  } catch (err) {
    console.warn(`[ask-reporter] posted on ${target.ref} but could not record it:`, err);
  }
  return { kind: 'comment', target: target.ref, done: true };
}

/**
 * Ask the reporter: post the questions (the AI read's, as the person
 * edited them) on the linked forge issue. The ticket stays proposed; the
 * review row of the text the person read is marked asked, so the card
 * shows it and doesn't invite a second post. Same rights as a decision.
 */
export async function askReporter(
  userId: string,
  mapId: string,
  nodeId: string,
  input: AskReporterInput & { expectedRevision?: number },
): Promise<ApprovalOutcome | ApprovalError> {
  if (!Number.isInteger(input.expectedRevision)) return { status: 400, code: 'VALIDATION_ERROR', message: 'expectedRevision (the revision you read) is required' };
  const questions = cleanQuestions(input.questions);
  if ('code' in questions) return questions;
  const found = await decidable(userId, mapId, nodeId);
  if ('code' in found) return found;
  const { node } = found;
  if (node.approval?.state !== 'proposed') {
    return { status: 409, code: 'NOT_PROPOSED', message: `Only a proposed ticket waits for answers (this one is ${node.approval?.state ?? 'unstamped'})` };
  }
  // Required here: the mark lands on the review of the text the person read, never on a newer one.
  if (node.revision !== input.expectedRevision) {
    return { status: 409, code: 'TEXT_CHANGED', message: 'The ticket changed since you read it — reload and read it again' };
  }
  const target = await askTarget(node);
  if ('code' in target) return target;
  return { node, changedFields: [], writes: [await postQuestions(userId, node, target, questions, 'proposed')] };
}

function aiNoteOf(n: { note: string; byName: string; setAt: Date } | undefined): ApprovalAiNote | null {
  return n ? { text: n.note, byName: n.byName || 'a deleted user', at: n.setAt.toISOString() } : null;
}

/**
 * A note for the AI read of a proposed ticket (#844): where the answers
 * are, what to leave out. Same rights as a decision — the note is trusted
 * guidance, so only a person who may decide writes it. An empty note
 * removes it. The caller runs the read again (approvalReview.reviewNow).
 */
export async function setApprovalAiNote(
  userId: string,
  mapId: string,
  nodeId: string,
  input: SetAiNoteInput,
): Promise<{ node: CoreNode; aiNote: ApprovalAiNote | null } | ApprovalError> {
  if (typeof input?.note !== 'string') return { status: 400, code: 'VALIDATION_ERROR', message: 'note must be a string ("" removes it)' };
  const note = input.note.trim();
  if (note.length > MAX_AI_NOTE_LENGTH) return { status: 400, code: 'VALIDATION_ERROR', message: `A note is at most ${MAX_AI_NOTE_LENGTH} characters` };
  const found = await decidable(userId, mapId, nodeId);
  if ('code' in found) return found;
  const { node } = found;
  if (node.approval?.state !== 'proposed') {
    return { status: 409, code: 'NOT_PROPOSED', message: `Only a proposed ticket has an AI read (this one is ${node.approval?.state ?? 'unstamped'})` };
  }
  await saveAiNote(node.id, note || null, userId, new Date());
  await recordEvent({ mapId, nodeId, userId, eventType: 'node.field_changed', fieldName: 'approval_ai_note', oldValue: null, newValue: note || null });
  return { node, aiNote: aiNoteOf((await listAiNotes([node.id])).get(node.id)) };
}
