/**
 * The write side of the plan linter: apply one of the fixes a finding
 * offers (core LINT_ACTIONS). Same shape as services/unblock.ts and
 * services/intakeActions.ts — every node write goes through nodeDb +
 * change events (field changes AND the claim trail) + broadcast + outbound
 * sync, so a fix looks exactly like the same edit made by hand: the issue
 * follows the node, the panel and the fleet see the change, the history
 * says who did it.
 *
 * Issue-side fixes (close / reopen the issue) write to the forge directly,
 * stamp the stored link state so the finding clears immediately instead
 * of after the next catch-up poll, and leave an `issueState` change event.
 */
import { BLOCKED_TAG, buildTodoIds, doneMeansLine, isDispatchSkipTag, FLEET_CHECK_TAG, FLEET_FIX_TAG, NEEDS_BRIEF_TAG, nextStepLine, prependDecision, proseMirrorToPlainText, replaceNextStep, type AskWrite, type LintActionId, type Node as CoreNode } from '@mindblown/core';
import * as nodeDb from '../db/nodes.js';
import * as mapDb from '../db/maps.js';
import { recordClaimTransition, recordEvent, recordFieldChanges } from '../db/events.js';
import { broadcast } from '../ws.js';
import { syncNodeToGitHub } from '../routes/nodes.js';
import { getGitHubContextForMap } from '../lib/githubContext.js';
import { unblockNode, UnblockNotFoundError } from '../services/unblock.js';
import { issueLinkOf } from '../services/issueLabels.js';
import { buildDonePredicate } from './engine.js';
import { detectMisfiled } from '../services/misfiled.js';
import { moveNodeToMap } from '../services/moveToMap.js';

export type LintFixErrorCode = 'NODE_NOT_FOUND' | 'NO_FORGE_LINK' | 'NO_FORGE' | 'BAD_ACTION' | 'NOT_MISFILED';

export class LintFixError extends Error {
  constructor(
    public readonly code: LintFixErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'LintFixError';
  }
}

export interface LintFixOutcome {
  action: LintActionId;
  node: CoreNode;
  /** Fields the fix touched on the node (empty for a pure issue-side fix). */
  changedFields: string[];
  /** Set when the fix wrote to the forge. */
  issue?: { externalId: string; state: 'open' | 'closed' };
  /** clear-blocker: the `blocked` label taken off the linked issue (#622). */
  labelWrite?: AskWrite;
  /** move-to-map: where the node went and what did not come along. */
  moved?: { toMapId: string; toMapName: string; movedIds: string[]; notes: string[] };
}

const PARK_REASON = 'Parked from Plan health';
const NEEDS_HUMAN_TAG = 'needs-human';

export { issueLinkOf } from '../services/issueLabels.js';

/** The hand-edit fan-out: history, claim trail, live update, outbound sync. */
async function fanOut(
  mapId: string,
  userId: string | null,
  before: CoreNode,
  updated: CoreNode,
  changedFields: string[],
  claim: { reason: 'done' | 'blocked' | 'release'; note?: string | null },
): Promise<void> {
  await recordFieldChanges(mapId, updated.id, userId, before, updated).catch(() => {});
  await recordClaimTransition(mapId, updated.id, userId, before, updated, claim).catch(() => {});
  broadcast(mapId, { type: 'node:updated', nodeId: updated.id, fields: changedFields, node: updated });
  // The issue follows the node (close on done, reopen on todo) — best effort.
  syncNodeToGitHub(updated, changedFields).catch(() => {});
}

export async function applyLintFix(
  mapId: string,
  nodeId: string,
  action: LintActionId,
  userId: string | null,
  /**
   * note: the text a fix carries (needs-human's next step, write-brief's brief).
   * doneMeans: with needs-human, the new step's "Done means" line.
   * decision: a "Decision (by, date): …" line that takes the place of the
   * step's next-step lines — with mark-done and to-fleet (#619); with
   * fleet-fix and fleet-check it goes on top (a blocker answer's note).
   */
  opts: { note?: string; decision?: string; doneMeans?: string } = {},
): Promise<LintFixOutcome> {
  const before = await nodeDb.getNode(nodeId);
  if (!before || before.mapId !== mapId) throw new LintFixError('NODE_NOT_FOUND', `Node ${nodeId} not found`);
  const isLeaf = (before.childrenIds?.length ?? 0) === 0;

  if (action === 'clear-blocker') {
    try {
      const r = await unblockNode(mapId, nodeId, userId);
      broadcast(mapId, { type: 'node:updated', nodeId, fields: r.changedFields, node: r.node });
      syncNodeToGitHub(r.node, r.changedFields).catch(() => {});
      return { action, node: r.node, changedFields: r.changedFields, ...(r.labelWrite ? { labelWrite: r.labelWrite } : {}) };
    } catch (err) {
      if (err instanceof UnblockNotFoundError) throw new LintFixError('NODE_NOT_FOUND', err.message);
      throw err;
    }
  }

  if (action === 'move-to-map') {
    // Detected again now: the finding may be stale, and the target is the
    // map that plans the named repo as the mover sees it. Refusals of the
    // move itself (no edit on the target, an agent running) propagate as
    // MoveToMapError.
    const hit = await detectMisfiled(before, mapId, userId);
    if (!hit) throw new LintFixError('NOT_MISFILED', `"${before.text}" no longer names the repo another map plans`);
    const r = await moveNodeToMap({ nodeId, fromMapId: mapId, toMapId: hit.suggestedMapId, userId });
    return {
      action,
      node: r.node,
      changedFields: ['mapId'],
      moved: { toMapId: r.toMapId, toMapName: r.toMapName, movedIds: r.movedIds, notes: r.notes },
    };
  }

  if (action === 'close-issue' || action === 'reopen-issue') {
    const link = issueLinkOf(before);
    if (!link) throw new LintFixError('NO_FORGE_LINK', `Node ${nodeId} has no linked issue`);
    const m = /#(\d+)$/.exec(link.externalId);
    if (!m) throw new LintFixError('NO_FORGE_LINK', `Cannot read an issue number from ${link.externalId}`);
    const ctx = await getGitHubContextForMap(mapId);
    if (!ctx) throw new LintFixError('NO_FORGE', 'No repository is connected to this map');
    const state = action === 'close-issue' ? 'closed' : 'open';

    // Closing the issue asserts the work is finished, so a leaf still below
    // 100 % is brought to 100 first. This also keeps the forge's `closed`
    // webhook echo on our side of its "already done here" gate (which reads
    // percentComplete === 100), so the echo cannot rewrite the node.
    let node = before;
    const changedFields: string[] = [];
    if (state === 'closed' && isLeaf && (before.percentComplete ?? 0) < 100) {
      const updated = await nodeDb.updateNode(nodeId, { percentComplete: 100 });
      if (!updated) throw new LintFixError('NODE_NOT_FOUND', `Node ${nodeId} vanished`);
      node = updated;
      changedFields.push('percentComplete');
      await recordFieldChanges(mapId, nodeId, userId, before, updated).catch(() => {});
    }

    await ctx.forge.updateIssue(ctx.owner, ctx.repo, Number(m[1]), {
      state,
      state_reason: state === 'closed' ? 'completed' : 'reopened',
    });
    await nodeDb.setExternalLinkState(nodeId, link.externalId, state);
    await recordEvent({
      mapId,
      nodeId,
      userId,
      eventType: 'node.field_changed',
      fieldName: 'issueState',
      oldValue: link.state ?? null,
      newValue: `${link.externalId} ${state}`,
    });
    node = (await nodeDb.getNode(nodeId)) ?? node;
    broadcast(mapId, { type: 'node:updated', nodeId, fields: [...changedFields, 'externalLinks'], node });
    return { action, node, changedFields, issue: { externalId: link.externalId, state } };
  }

  const workflow = (await mapDb.getStatusWorkflow(mapId)) ?? [];
  const isDoneStatus = buildDonePredicate(workflow);
  let input: nodeDb.UpdateNodeInput;
  let changedFields: string[];
  let claimReason: 'done' | 'blocked' | 'release' = 'release';
  switch (action) {
    case 'mark-done': {
      // A node already in a done-category status keeps it — only the
      // number was wrong. Parents compute their progress, so only a leaf
      // gets the 100 written.
      input = {};
      changedFields = [];
      if (!isDoneStatus(before.status)) {
        input.status = workflow.find((s) => s.category === 'done')?.id ?? 'done';
        changedFields.push('status');
      }
      if (isLeaf) {
        input.percentComplete = 100;
        changedFields.push('percentComplete');
      }
      claimReason = 'done';
      break;
    }
    case 'reopen': {
      const todoId = [...buildTodoIds(workflow)][0] ?? 'todo';
      input = { status: todoId, completedAt: null };
      changedFields = ['status'];
      if (isLeaf) {
        input.percentComplete = 0;
        changedFields.push('percentComplete');
      }
      break;
    }
    case 'park': {
      // Mirrors the fleet's blocked.sh: status + reason + tag + claim
      // released, so the queue skips it and the cockpit explains why.
      const reason = before.blockedReason?.trim() || `${PARK_REASON}${opts.note ? `: ${opts.note}` : ''}`;
      input = { status: 'blocked', blockedReason: reason, tagsAppend: ['blocked'], claimedBySession: null };
      changedFields = ['status', 'blockedReason', 'tags', 'claimedBySession'];
      claimReason = 'blocked';
      break;
    }
    case 'requeue': {
      // Back to the pull queue as it stands: todo, progress kept — unlike
      // reopen, which says "start over".
      const todoId = [...buildTodoIds(workflow)][0] ?? 'todo';
      input = { status: todoId, claimedBySession: null };
      changedFields = ['status', 'claimedBySession'];
      break;
    }
    case 'needs-human': {
      // A person's next step, not a wait: the queue skips needs-human, the
      // blocker text (and a note) becomes the step at the top of the
      // description, and the blocker goes — "blocked" means waiting on an
      // answer or another ticket. A status named "blocked" goes with it.
      input = { tagsAppend: [NEEDS_HUMAN_TAG], claimedBySession: null };
      changedFields = ['tags', 'claimedBySession'];
      let description: unknown = before.description;
      const reason = before.blockedReason?.trim();
      // The Block choices send the blocker text itself as the step: one line, not two.
      const steps = [...new Set([reason, opts.note?.trim()])].filter((s): s is string => !!s);
      steps.forEach((s, i) => {
        // "Done means" belongs to the current step, the one on top.
        if (i === steps.length - 1 && opts.doneMeans?.trim()) description = prependDecision(description, doneMeansLine(opts.doneMeans.trim()));
        description = prependDecision(description, nextStepLine(s));
      });
      if (description !== before.description) {
        input.description = description as nodeDb.UpdateNodeInput['description'];
        changedFields.push('description');
      }
      if (reason) {
        input.blockedReason = null;
        input.tagsRemove = [BLOCKED_TAG];
        changedFields.push('blockedReason');
      }
      if ((before.status ?? '').toLowerCase() === BLOCKED_TAG) {
        const category = (before.percentComplete ?? 0) > 0 ? 'in_progress' : 'todo';
        input.status = workflow.find((s) => s.category === category)?.id ?? category;
        changedFields.push('status');
      }
      break;
    }
    case 'fleet-fix': {
      // The worker's own PR is red or conflicted: blocker off, the tag on,
      // claim and progress kept — the worker that holds it sees the tag on
      // its next PR check, reworks the branch and drops the tag.
      input = { blockedReason: null, tagsAppend: [FLEET_FIX_TAG], tagsRemove: [BLOCKED_TAG] };
      changedFields = ['blockedReason', 'tags'];
      if ((before.status ?? '').toLowerCase() === BLOCKED_TAG) {
        input.status = workflow.find((s) => s.category === 'in_progress')?.id ?? 'in_progress';
        changedFields.push('status');
      }
      break;
    }
    case 'fleet-check': {
      // Any other blocker: the tag puts it at the head of the queue (the
      // pull clears blocker and tag on the grant), so until then the board
      // still says why it was blocked.
      input = { tagsAppend: [FLEET_CHECK_TAG] };
      changedFields = ['tags'];
      break;
    }
    case 'to-fleet': {
      // "Fleet can do it": every skip tag and the blocker off and back to
      // the queue as it stands (todo, progress kept), so the next pull may
      // take it. A blocker left on would keep it out of the queue (#619).
      const skips = before.tags.filter((t) => isDispatchSkipTag(t) || t.toLowerCase() === BLOCKED_TAG);
      const todoId = [...buildTodoIds(workflow)][0] ?? 'todo';
      input = { tagsRemove: skips, status: todoId, claimedBySession: null };
      changedFields = ['tags', 'status', 'claimedBySession'];
      if (before.blockedReason) {
        input.blockedReason = null;
        changedFields.push('blockedReason');
      }
      break;
    }
    case 'write-brief': {
      // The answer is the brief: it becomes the description, and the
      // needs-brief trace the pull left goes with it. A description written
      // since the row was read is kept, the answer on top.
      const text = opts.note?.trim();
      if (!text) throw new LintFixError('BAD_ACTION', 'A brief needs text');
      const empty = proseMirrorToPlainText(before.description).trim() === '';
      input = { description: (empty ? text : prependDecision(before.description, text)) as nodeDb.UpdateNodeInput['description'], tagsRemove: [NEEDS_BRIEF_TAG] };
      changedFields = ['description', 'tags'];
      break;
    }
    default:
      throw new LintFixError('BAD_ACTION', `Unknown fix "${String(action)}"`);
  }

  if (opts.decision?.trim() && (action === 'mark-done' || action === 'to-fleet')) {
    input.description = replaceNextStep(before.description, opts.decision.trim()) as nodeDb.UpdateNodeInput['description'];
    changedFields.push('description');
  } else if (opts.decision?.trim() && (action === 'fleet-fix' || action === 'fleet-check')) {
    // "Fleet can fix it — <note>": the note on top, where the worker reads it.
    input.description = prependDecision(before.description, opts.decision.trim()) as nodeDb.UpdateNodeInput['description'];
    changedFields.push('description');
  }

  if (changedFields.length === 0) return { action, node: before, changedFields };
  const updated = await nodeDb.updateNode(nodeId, input);
  if (!updated) throw new LintFixError('NODE_NOT_FOUND', `Node ${nodeId} vanished`);
  await fanOut(mapId, userId, before, updated, changedFields, {
    reason: claimReason,
    note: claimReason === 'blocked' ? updated.blockedReason : null,
  });
  return { action, node: updated, changedFields };
}
