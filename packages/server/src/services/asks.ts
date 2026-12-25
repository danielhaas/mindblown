/**
 * Answering an ask — the server-side twin of claude-fleet
 * `bin/leidang-asks-apply`, so the browser round and the terminal round
 * write the same things to the same places:
 *
 *   ticket  → «Decision (by, date): …» comment (+ milestone / NEEDS-VERSION
 *             off when that was the question and a milestone came along)
 *   node    → decision at the top of the description, blockedReason null,
 *             `blocked` tag off, status → todo unless done / claimed / noRequeue
 *             (status rule: core `planUnblock`, the same one the Fleet tab uses);
 *             an option that closes the ticket or keeps it a person's
 *             (`option_next`, or the answer's `next`) → done / needs-human,
 *             never todo (core `followUpPatch`)
 *   worker  → NOT written here. A PROMPT-BLOCKED worker gets its note from
 *             claudia (tmux is not reachable from the server); the row is
 *             flagged workerPending and the next orchestrator tick delivers.
 *
 * `obsolete` (the question no longer applies) writes «Obsolete — by, date»
 * where a decision goes and clears the blocker, but never touches the status;
 * the worker's note says to carry on without an answer.
 *
 * `later` and `delegate` only record. A moot ask (the PR behind the
 * worker's dialog is merged/closed) writes nothing, exactly like apply.
 * Every write is recorded on the row (`writes`) — the ledger.
 */
import { decisionLine, followUpPatch, isDerivedAsk, isStepFollowUp, OBSOLETE_WORKER_NOTE, obsoleteLine, planAskWrites, planUnblock, prependDecision } from '@mindblown/core';
import type { AskAnswerInput, AskNodeState, AskRow, AskWrite, AskWritePlan, Node as CoreNode } from '@mindblown/core';
import { commentOnGitHubIssue, setGitHubIssueMilestone } from '@mindblown/integrations';
import * as asksDb from '../db/asks.js';
import * as nodeDb from '../db/nodes.js';
import * as mapDb from '../db/maps.js';
import { recordClaimTransition, recordFieldChanges } from '../db/events.js';
import { getGitHubContextForMap } from '../lib/githubContext.js';
import { answerDerivedAsk } from './derivedAsks.js';

export class AskNotFoundError extends Error {
  constructor(askId: string) {
    super(`Ask ${askId} not found`);
    this.name = 'AskNotFoundError';
  }
}

/**
 * An ask MindBlown derived itself that is gone because its cause is settled
 * (the PR closed, the ticket is done, the blocker was cleared). Nothing was
 * written. The routes turn it into a plain 200 (`alreadyResolvedAnswer`); a
 * caller that only knows AskNotFoundError still refuses, with this message.
 */
export class AskAlreadyResolvedError extends AskNotFoundError {
  constructor(askId: string, readonly why: string) {
    super(askId);
    this.message = `Already resolved: ${why}. Nothing was written.`;
    this.name = 'AskAlreadyResolvedError';
  }
}

/** The answer response for an ask that was already resolved — REST and the chat backend alike. */
export function alreadyResolvedAnswer(err: AskAlreadyResolvedError) {
  return { alreadyResolved: err.why, ok: true as const, ask: null, plan: null, node: null };
}

export class AskValidationError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'AskValidationError';
  }
}

export interface AnswerAskOutcome {
  row: AskRow;
  plan: AskWritePlan;
  /** True when every planned write landed. */
  ok: boolean;
  /** The node after its update, for broadcast/GitHub-sync fan-out. */
  node: CoreNode | null;
  changedFields: string[];
}

const NEEDS_VERSION_LABEL = 'NEEDS-VERSION';

export function validateAnswer(input: AskAnswerInput): void {
  if (!['answered', 'later', 'delegate', 'obsolete'].includes(input.action)) {
    throw new AskValidationError('action must be answered | later | delegate | obsolete');
  }
  if (input.action === 'answered' && !(input.decision ?? '').trim()) {
    throw new AskValidationError('answered needs a decision — never write an empty decision');
  }
  if (input.action === 'delegate' && !(input.delegateTo ?? '').trim()) {
    throw new AskValidationError('delegate needs delegateTo');
  }
  // A misspelt `done` must not fall through to the default and requeue the ticket.
  if (input.next != null && !isStepFollowUp(input.next)) {
    throw new AskValidationError('next must be fleet | done | mine');
  }
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

/** The node an ask unblocks — only on the ask's own map; a fleet-level ask (map null) has none. */
async function nodeState(mapId: string | null, nodeId: string | null): Promise<{ node: CoreNode | null; state: AskNodeState | null }> {
  if (!nodeId || !mapId) return { node: null, state: null };
  const node = await nodeDb.getNode(nodeId);
  if (!node || node.mapId !== mapId) return { node: null, state: null };
  const workflow = (await mapDb.getStatusWorkflow(mapId)) ?? [];
  const def = node.status === null ? undefined : workflow.find((s) => s.id === node.status || s.name.toLowerCase() === node.status!.toLowerCase());
  return { node, state: { status: node.status, claimedBySession: node.claimedBySession, isDone: def?.category === 'done' } };
}

/**
 * Answer one ask, identified by its key (#479: fleet, map, id). The ticket
 * and node writes go to the ask's map; a fleet-level ask records the
 * answer and flags the worker, nothing else.
 */
export async function answerAsk(key: asksDb.AskKey, input: AskAnswerInput, userId: string | null): Promise<AnswerAskOutcome> {
  validateAnswer(input);
  const { mapId, askId } = key;
  // MindBlown's own rows (stalled questions, steps) write through the lint fixes, not the collector's plan.
  if (isDerivedAsk({ id: askId })) return answerDerivedAsk(key, input, userId);
  const row = await asksDb.getAsk(key);
  if (!row) throw new AskNotFoundError(askId);
  const ask = row.ask;
  const by = input.by?.trim() || 'Dan';
  const date = todayIso();
  const answeredAt = new Date();
  const obsolete = input.action === 'obsolete';
  // An obsolete answer's decision is the worker's note: the fleet delivers it as any answer.
  const answer: AskAnswerInput = obsolete ? { action: 'obsolete', by, decision: OBSOLETE_WORKER_NOTE } : { ...input, by };
  const writes: AskWrite[] = [];

  if (input.action !== 'answered' && !obsolete) {
    writes.push({ kind: 'ledger-only', target: ask.id, detail: input.action + (input.delegateTo ? ` → ${input.delegateTo}` : ''), done: true });
    const saved = await asksDb.setAnswer(key, {
      status: input.action === 'later' ? 'later' : 'delegated',
      answer,
      answeredBy: by,
      answeredAt,
      writes,
      workerPending: false,
    });
    return { row: saved ?? row, plan: planAskWrites(ask, answer, null, date), ok: true, node: null, changedFields: [] };
  }

  const { node, state } = await nodeState(mapId, ask.unblocks.node_id);
  const plan = planAskWrites(ask, answer, state, date);
  const line = obsolete ? obsoleteLine(by, date) : decisionLine(by, (input.decision ?? '').trim(), date);
  let updated: CoreNode | null = null;
  const changedFields: string[] = [];

  if (plan.skip) {
    writes.push({ kind: 'moot-skip', target: ask.id, detail: plan.skip, done: true });
  }

  if (plan.github) {
    const target = `#${plan.github.ticket}`;
    const w: AskWrite = { kind: 'gh-comment', target, detail: line, done: false };
    writes.push(w);
    const ctx = mapId ? await getGitHubContextForMap(mapId) : null;
    if (!ctx) {
      w.error = mapId ? 'map has no issue tracker connected — comment not posted' : 'fleet-level ask names no project — comment not posted';
    } else {
      try {
        await commentOnGitHubIssue(ctx.owner, ctx.repo, plan.github.ticket, plan.github.body, ctx.forge);
        w.done = true;
      } catch (err) {
        w.error = err instanceof Error ? err.message : String(err);
      }
      if (plan.github.milestone) {
        const e: AskWrite = { kind: 'gh-edit', target, detail: `--milestone ${plan.github.milestone} --remove-label ${NEEDS_VERSION_LABEL}`, done: false };
        writes.push(e);
        try {
          await setGitHubIssueMilestone(ctx.owner, ctx.repo, plan.github.ticket, plan.github.milestone, NEEDS_VERSION_LABEL, ctx.forge);
          e.done = true;
        } catch (err) {
          e.error = err instanceof Error ? err.message : String(err);
        }
      }
    }
  }

  if (plan.node) {
    const short = plan.node.nodeId.slice(0, 8);
    if (!node) {
      writes.push({ kind: 'mb-skip', target: short, detail: 'node not found on this map', done: true });
    } else if (state?.isDone || node.status === 'cancelled') {
      writes.push({ kind: 'mb-skip', target: short, detail: plan.node.why, done: true });
    } else {
      const w: AskWrite = {
        kind: 'mb-put',
        target: short,
        detail: `blockedReason=null, tag blocked removed, decision in description; ${plan.node.why}`,
        done: false,
      };
      writes.push(w);
      try {
        // nodeState only finds a node on the ask's own map — node.mapId is that map.
        const workflow = (await mapDb.getStatusWorkflow(node.mapId)) ?? [];
        const unblock = planUnblock(node, workflow);
        const patch: nodeDb.UpdateNodeInput = {
          blockedReason: null,
          description: prependDecision(node.description, line),
        };
        changedFields.push('blockedReason', 'description');
        if (unblock.tagsRemove.length > 0) {
          patch.tagsRemove = unblock.tagsRemove;
          changedFields.push('tags');
        }
        if (plan.node.next) {
          const { tagsAppend, ...fields } = followUpPatch(node, workflow, plan.node.next);
          Object.assign(patch, fields, tagsAppend ? { tagsAppend } : {});
          changedFields.push(...Object.keys(fields));
          if (tagsAppend && !changedFields.includes('tags')) changedFields.push('tags');
        } else if (plan.node.requeue && unblock.status !== undefined) {
          patch.status = unblock.status;
          changedFields.push('status');
        }
        updated = await nodeDb.updateNode(node.id, patch);
        if (!updated) throw new Error('node vanished during update');
        await recordFieldChanges(node.mapId, node.id, userId, node, updated);
        if (plan.node.next) {
          await recordClaimTransition(node.mapId, node.id, userId, node, updated, { reason: plan.node.next === 'done' ? 'done' : 'release' }).catch(() => {});
        }
        w.done = true;
      } catch (err) {
        w.error = err instanceof Error ? err.message : String(err);
      }
    }
  }

  let workerPending = false;
  if (plan.worker) {
    workerPending = true;
    writes.push({
      kind: 'worker-note',
      target: plan.worker.worker,
      detail: 'pending — the next orchestrator tick delivers the note to the ops session',
      done: false,
    });
  }

  const saved = await asksDb.setAnswer(key, { status: 'answered', answer, answeredBy: by, answeredAt, writes, workerPending });
  const ok = writes.every((w) => w.done || w.kind === 'worker-note');
  return { row: saved ?? row, plan, ok, node: updated, changedFields };
}
