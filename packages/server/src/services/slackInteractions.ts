/**
 * Clicks in the Slack DMs (#691) and team channels (#692, #714): answer an
 * ask, put it off, approve or reject a ticket — without opening MindBlown.
 *
 * A click acts as the MindBlown person the clicking Slack account is
 * verified for (slack_links, #690), with that person's rights at click
 * time: the same checks and the same writes as the web app
 * (resolveFleetAnswer + answerAsk, approveTicket / rejectTicket). Never the
 * map owner, never a fleet user. Unlinked, no right, already answered,
 * ticket changed since the DM: a reply only the clicker sees, nothing
 * written.
 *
 * Slack wants an answer within three seconds: the route acks first, then
 * runs `after` — the write, then the DM rewritten to who did what.
 */
import {
  approvalSlackItems,
  BLOCKER_ASK_OPTIONS,
  blockerAskId,
  decodeSlackAction,
  parseSlackAnswerContext,
  parseSlackMergeContext,
  SLACK_ACTION,
  SLACK_ANSWER_VIEW,
  SLACK_MERGE_VIEW,
  SLACK_SEND_BACK_VIEW,
  SLACK_WITHDRAW_NOTE_VIEW,
  slackMergeView,
  slackSendBackView,
  slackWithdrawNoteView,
  slackOffersWhenCiPasses,
  slackTime,
  slackEscape,
  slackAnswerView,
  slackDoneMessage,
  slackItemMessage,
  type AskAnswerInput,
  type SlackActionValue,
  type SlackMessage,
} from '@mindblown/core';
import type * as asksDb from '../db/asks.js';
import * as slackDb from '../db/slack.js';
import * as channelDb from '../db/slackChannel.js';
import { userAnswerer } from '../db/answerer.js';
import { openView, postEphemeral, updateMessage, updateView } from '../lib/slack.js';
import { answerAsk, AskNotFoundError, AskValidationError, type AnswerAskOutcome } from './asks.js';
import { fleetInbox, resolveFleetAnswer } from './asksInbox.js';
import { approverRefusal, approveTicket, listPendingApprovals, rejectTicket, type ApprovalOutcome } from './approvals.js';
import { fleetGaveUpOnConflict, mergePr, mergerRefusal, prSummary } from './prMerge.js';
import { markDeployedLanded } from './landedCheck.js';
import * as permDb from '../db/permissions.js';
import type { DeployedResult } from '@mindblown/core';
import { forgetSlackPrReads } from './slack.js';
import * as approvalDb from '../db/prMergeApprovals.js';
import { endedBeforeRecordedLine } from './prMergeApprovalDm.js';
import { isCommentError, withdrawFleetNote } from './comments.js';
import { openNotesByNode } from './noteHold.js';
import { broadcast } from '../ws.js';

const FRONTEND_URL = process.env.FRONTEND_URL ?? 'http://localhost:5180';

/** What the route does after a write — broadcasts and forge sync, the same as after a web answer. */
export interface SlackInteractionHooks {
  announceAnswer: (key: asksDb.AskKey, out: AnswerAskOutcome) => Promise<void>;
  announceApproval: (out: ApprovalOutcome) => void;
  /** After "Mark deployed" (#713): what the web button's route does next (the map's viewers refresh their asks). */
  announceDeployed?: (mapId: string, out: DeployedResult) => void;
}

export interface SlackInteractionResult {
  /** The HTTP body Slack gets right away ('' = plain 200). */
  ack: string | Record<string, unknown>;
  /** The work after the ack; null = nothing to do. */
  after: (() => Promise<void>) | null;
}

type Act = 'option' | 'text' | 'later' | 'obsolete' | 'approve' | 'reject' | 'deployed';

export const NOT_LINKED =
  "This Slack account isn't linked to a MindBlown account, so nothing was written. Link it under MindBlown → Settings → Slack.";

const obj = (x: unknown): Record<string, unknown> => (x && typeof x === 'object' ? (x as Record<string, unknown>) : {});
const s = (x: unknown): string | null => (typeof x === 'string' && x.length > 0 ? x : null);

const NOTHING: SlackInteractionResult = { ack: '', after: null };

/** Dispatch one interaction payload (already signature-checked). */
export function handleSlackInteraction(payload: unknown, hooks: SlackInteractionHooks): SlackInteractionResult {
  const p = obj(payload);
  const slackUser = s(obj(p.user).id);
  if (!slackUser) return NOTHING;

  if (p.type === 'block_actions') {
    const action = obj(Array.isArray(p.actions) ? p.actions[0] : null);
    const actionId = s(action.action_id) ?? '';
    const value = decodeSlackAction(action.value);
    const channel = s(obj(p.channel).id) ?? s(obj(p.container).channel_id);
    const ts = s(obj(p.message).ts) ?? s(obj(p.container).message_ts);
    if (!value || !channel || !ts) return NOTHING;
    if (actionId === SLACK_ACTION.answer) {
      const triggerId = s(p.trigger_id);
      return triggerId ? { ack: '', after: () => openAnswer(slackUser, triggerId, value, channel, ts) } : NOTHING;
    }
    if (actionId === SLACK_ACTION.merge) {
      const triggerId = s(p.trigger_id);
      return triggerId ? { ack: '', after: () => openMerge(slackUser, triggerId, value, channel, ts) } : NOTHING;
    }
    const act: Act | null = actionId.startsWith(SLACK_ACTION.option)
      ? 'option'
      : actionId === SLACK_ACTION.later
        ? 'later'
        : actionId === SLACK_ACTION.obsolete
          ? 'obsolete'
        : actionId === SLACK_ACTION.approve
          ? 'approve'
          : actionId === SLACK_ACTION.reject
            ? 'reject'
            : actionId === SLACK_ACTION.deployed
              ? 'deployed'
            : null;
    if (!act) return NOTHING;
    return { ack: '', after: () => perform(hooks, slackUser, channel, ts, value, act, value.decision) };
  }

  if (p.type === 'view_submission') {
    const view = obj(p.view);
    if (view.callback_id === SLACK_MERGE_VIEW) {
      const ctx = parseSlackMergeContext(view.private_metadata);
      if (!ctx || ctx.value.ref.kind !== 'pr') return NOTHING;
      // The dialog stays open as the progress view: "Merging…" now, the outcome once the forge answers.
      const viewId = s(view.id);
      const doing = ctx.whenCiPasses ? 'Approving' : 'Merging';
      return {
        ack: { response_action: 'update', view: noteView(`⏳ ${doing} PR #${ctx.value.ref.number}…`) },
        after: () => performMerge(slackUser, ctx.channel, ctx.ts, ctx.value, ctx.headSha, viewId, !!ctx.whenCiPasses),
      };
    }
    if (view.callback_id === SLACK_SEND_BACK_VIEW) {
      const ctx = parseSlackMergeContext(view.private_metadata);
      if (!ctx || ctx.value.ref.kind !== 'pr') return NOTHING;
      const viewId = s(view.id);
      return {
        ack: { response_action: 'update', view: noteView(`⏳ Sending PR #${ctx.value.ref.number} back to the fleet…`) },
        after: () => performSendBack(hooks, slackUser, ctx.channel, ctx.ts, ctx.value, viewId),
      };
    }
    if (view.callback_id === SLACK_WITHDRAW_NOTE_VIEW) {
      const ctx = parseSlackMergeContext(view.private_metadata);
      if (!ctx || ctx.value.ref.kind !== 'pr') return NOTHING;
      const viewId = s(view.id);
      return {
        ack: { response_action: 'update', view: noteView(`⏳ Withdrawing the note on PR #${ctx.value.ref.number}…`) },
        after: () => performWithdrawNote(slackUser, ctx.channel, ctx.ts, ctx.value, ctx.noteIds ?? [], viewId),
      };
    }
    if (view.callback_id !== SLACK_ANSWER_VIEW) return NOTHING;
    const ctx = parseSlackAnswerContext(view.private_metadata);
    const text = s(obj(obj(obj(obj(view.state).values).answer).text).value)?.trim();
    if (!ctx) return NOTHING;
    // Slack requires the field; a blank one stays in the modal with a note.
    if (!text) return { ack: { response_action: 'errors', errors: { answer: 'Write an answer, or cancel.' } }, after: null };
    // {} closes the modal; the write and the DM edit follow.
    return { ack: '', after: () => perform(hooks, slackUser, ctx.channel, ctx.ts, ctx.value, 'text', text) };
  }

  return NOTHING;
}

/** "Answer…": the modal, once the account is known to be linked. */
async function openAnswer(slackUser: string, triggerId: string, value: SlackActionValue, channel: string, ts: string): Promise<void> {
  const userId = await slackDb.linkedPerson(slackUser);
  if (!userId) {
    await postEphemeral(channel, slackUser, NOT_LINKED);
    return;
  }
  const summary = (await ledgerFor(userId, value).summary()) ?? 'this question';
  const res = await openView(triggerId, slackAnswerView({ value: { key: value.key, ref: value.ref, ...(value.sub ? { sub: value.sub } : {}) }, channel, ts }, summary));
  if (!res.ok) await postEphemeral(channel, slackUser, `Couldn't open the answer form (${res.error}). Answer in MindBlown instead.`);
}

/** A dialog that says only `text` — while the PR is read, or why it can't be merged. */
function noteView(text: string): Record<string, unknown> {
  return {
    type: 'modal',
    title: { type: 'plain_text', text: 'Merge PR' },
    close: { type: 'plain_text', text: 'Close' },
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }],
  };
}

/**
 * "Review & merge…" (#711): opened at once (Slack's trigger lasts three
 * seconds; the forge may take longer), then filled with the PR as it is now
 * — or with why it can't be merged by this person.
 */
async function openMerge(slackUser: string, triggerId: string, value: SlackActionValue, channel: string, ts: string): Promise<void> {
  if (value.ref.kind !== 'pr') return;
  const userId = await slackDb.linkedPerson(slackUser);
  if (!userId) {
    await postEphemeral(channel, slackUser, NOT_LINKED);
    return;
  }
  const opened = await openView(triggerId, noteView('_Reading the PR from the forge…_'));
  const viewId = (opened.data as { view?: { id?: string } } | undefined)?.view?.id;
  if (!opened.ok || !viewId) {
    await postEphemeral(channel, slackUser, `Couldn't open the merge dialog (${opened.error}). Merge in MindBlown instead.`);
    return;
  }
  const { mapId, nodeId, number } = value.ref;
  // A person who may merge has edit — what a withdrawal needs too.
  const who = await mergerRefusal(userId, mapId);
  if (who) {
    await updateView(viewId, noteView(`Can't merge: ${who.message}`));
    return;
  }
  const pr = await prSummary(mapId, nodeId);
  if ('code' in pr) {
    await updateView(viewId, noteView(`Can't read the PR: ${pr.message}`));
    return;
  }
  if (pr.number !== number || pr.state !== 'open') {
    await updateView(viewId, noteView(`PR #${number} is no longer the open PR of this ticket (now: #${pr.number}, ${pr.state}). Look in MindBlown.`));
    return;
  }
  // On hold for a note to the agent: the note and what ends the hold instead of Merge — the fleet's push, or
  // Withdraw note (any person with edit, as on the card). mergeRefusal stays the guard of every merge.
  if (pr.hold) {
    await updateView(viewId, slackWithdrawNoteView({ value: { key: value.key, ref: value.ref }, channel, ts, headSha: pr.headSha, noteIds: pr.hold.noteIds ?? [] }, pr, pr.hold.message));
    return;
  }
  // A conflict refuses every submit: say so instead of offering Merge. mergeRefusal stays the guard (the head can move);
  // null (the forge is still computing) opens the dialog as before.
  if (pr.mergeable === false) {
    // The fleet gave up (its conflict blocker, no fix run): offer to send it back. While it still fixes: no second run on top.
    if (pr.worker && (await fleetGaveUpOnConflict(mapId, nodeId, number))) {
      await updateView(viewId, slackSendBackView({ value: { key: value.key, ref: value.ref }, channel, ts, headSha: pr.headSha }, pr));
      return;
    }
    const next = pr.worker
      ? 'The fleet resolves them by itself (its conflict fix run); a new message comes once the PR can be merged again.'
      : 'Resolve the conflicts on the branch, or close the PR.';
    await updateView(viewId, noteView(`PR #${number} has merge conflicts with its base \`${pr.base}\` — it can't be merged.\n${next}`));
    return;
  }
  // CI still running: the submit approves this head ("Merge when CI passes") instead of being refused.
  const later = slackOffersWhenCiPasses(pr);
  await updateView(viewId, slackMergeView({ value: { key: value.key, ref: value.ref }, channel, ts, headSha: pr.headSha, ...(later ? { whenCiPasses: true } : {}) }, pr));
}

/**
 * The dialog's Merge (#711): as the linked person, pinned to the head the
 * dialog showed. The DM's ledger row is the lock (a second submit finds it
 * closed); a refusal (head moved, CI, conflicts, protected branch) opens it
 * again and tells the person why — in the dialog, which stays open as the
 * progress view (an ephemeral only when it can't be updated).
 * `whenCiPasses` (the dialog said "Merge when CI passes"): while CI runs the
 * submit stores an approval of this head (services/prMergeApprovals.ts merges
 * it once CI is green) and the DM says so, without buttons.
 */
async function performMerge(
  slackUser: string,
  channel: string,
  ts: string,
  value: SlackActionValue,
  headSha: string,
  viewId: string | null,
  whenCiPasses = false,
): Promise<void> {
  if (value.ref.kind !== 'pr') return;
  // A merge needs no fallback: the DM edit says it.
  const tell = dialogTeller(slackUser, channel, value, viewId);
  let claimed = false;
  try {
    const userId = await slackDb.linkedPerson(slackUser);
    if (!userId) {
      await tell(NOT_LINKED);
      return;
    }
    const summary = await slackDb.sentSummary(userId, value.key);
    if (summary === null) {
      await tell('This message is out of date — nothing merged. Merge in MindBlown.');
      return;
    }
    if (!(await slackDb.markResolved(userId, value.key))) {
      await tell('Already handled — nothing merged.');
      return;
    }
    claimed = true;
    const { mapId, nodeId } = value.ref;
    const out = await mergePr(userId, mapId, nodeId, { expectedHeadSha: headSha, ...(whenCiPasses ? { whenCiPasses: true } : {}) });
    if ('merged' in out && out.approved) {
      claimed = false;
      forgetSlackPrReads(userId);
      const by = await userAnswerer(userId);
      const at = slackTime(out.approvedAt);
      const head = `${by} approved PR #${out.number} at `;
      const tail = ' — merges when CI passes';
      await tell(`✅ Approved — PR #${out.number} merges when CI passes`, false);
      // The DM says "approved" first, then is recorded on the approval: a run that carries it out (or lets
      // it lapse) from then on rewrites it after us. Not recorded = the approval already ended in between
      // (a check_suite webhook was quicker) with no DM to tell — so this says how it ended, not "approved".
      const res = await updateMessage(channel, ts, slackDoneMessage(summary, { text: `${head}${at.plain}${tail}`, mrkdwn: `${slackEscape(head)}${at.mrkdwn}${tail}` }));
      if (!res.ok) console.warn(`[slack] ${value.key}: approved, but the DM edit failed: ${res.error}`);
      const recorded = await approvalDb.setSlackMessage(nodeId, out.headSha, { channel, ts, summary }).catch((err) => {
        console.warn(`[slack] ${value.key}: approved, but the DM was not recorded on it:`, err);
        return true; // unknown: leave the DM as it is
      });
      if (!recorded) {
        const line = await endedBeforeRecordedLine({ mapId, prNumber: out.number, headSha: out.headSha, userId, approvedAt: new Date(out.approvedAt) });
        const again = await updateMessage(channel, ts, slackDoneMessage(summary, line));
        if (!again.ok) console.warn(`[slack] ${value.key}: the approval ended before its DM was recorded, and the DM edit failed: ${again.error}`);
      }
      return;
    }
    if (!('merged' in out) || !out.merged) {
      await slackDb.reopenItem(userId, value.key);
      claimed = false;
      await tell(`Not merged: ${out.message}`);
      return;
    }
    claimed = false;
    forgetSlackPrReads(userId);
    const by = await userAnswerer(userId);
    const where = out.landedOnDefault ? '' : ' (not into the default branch)';
    const line = `${by} merged PR #${out.number}${where}`;
    await tell(`✅ Merged PR #${out.number}${where}`, false);
    const res = await updateMessage(channel, ts, slackDoneMessage(summary, line));
    if (!res.ok) console.warn(`[slack] ${value.key}: merged, but the DM edit failed: ${res.error}`);
  } catch (err) {
    console.error(`[slack] merge of ${value.key} failed${claimed ? ' (row left closed)' : ''}:`, err);
    await tell('Something went wrong — check the PR before trying again.').catch(() => {});
  }
}

/**
 * The outcome goes into the dialog, which stays open as the progress view;
 * an ephemeral only when that fails (closed already: not_found, expected)
 * and `fallback` is on.
 */
function dialogTeller(slackUser: string, channel: string, value: SlackActionValue, viewId: string | null) {
  return async (text: string, fallback = true): Promise<void> => {
    if (viewId) {
      const res = await updateView(viewId, noteView(text));
      if (res.ok) return;
      if (res.error !== 'not_found') console.warn(`[slack] ${value.key}: merge dialog update failed: ${res.error}`);
    }
    if (fallback) await postEphemeral(channel, slackUser, text);
  };
}

/**
 * "Send back to the fleet" on a conflicted fleet PR the fleet gave up on:
 * the answer "Fleet can fix it" on the worker's conflict blocker, through
 * the same ask answer as the blocker's own button (writeAsk — the same
 * person checks, the same writes). The DM's ledger row is the lock, as for
 * a merge; the dialog stays open as the progress view.
 */
async function performSendBack(
  hooks: SlackInteractionHooks,
  slackUser: string,
  channel: string,
  ts: string,
  value: SlackActionValue,
  viewId: string | null,
): Promise<void> {
  if (value.ref.kind !== 'pr') return;
  const tell = dialogTeller(slackUser, channel, value, viewId);
  let claimed = false;
  try {
    const userId = await slackDb.linkedPerson(slackUser);
    if (!userId) {
      await tell(NOT_LINKED);
      return;
    }
    const summary = await slackDb.sentSummary(userId, value.key);
    if (summary === null) {
      await tell('This message is out of date — nothing sent. Look in MindBlown.');
      return;
    }
    const { mapId, nodeId, number } = value.ref;
    const gaveUp = await fleetGaveUpOnConflict(mapId, nodeId, number);
    if (!gaveUp) {
      await tell(`Nothing sent: the fleet is on PR #${number} again, or its blocker changed. Look in MindBlown.`);
      return;
    }
    const ask: SlackActionValue = { key: value.key, ref: { kind: 'ask', fleetId: gaveUp.fleetId, mapId, askId: blockerAskId(nodeId) } };
    // The clicker's right first: a refused submit must not hold the lock.
    const denied = await refusal(userId, ask);
    if (denied) {
      await tell(`Nothing sent: ${denied}`);
      return;
    }
    if (!(await slackDb.markResolved(userId, value.key))) {
      await tell('Already handled — nothing sent.');
      return;
    }
    claimed = true;
    const out = await writeAsk(hooks, userId, ask, 'option', BLOCKER_ASK_OPTIONS[0], (by) => `${by} sent PR #${number} back to the fleet (merge conflict)`);
    if ('refused' in out) {
      await slackDb.reopenItem(userId, value.key);
      claimed = false;
      await tell(`Nothing sent: ${out.refused}`);
      return;
    }
    claimed = false;
    await tell('✅ Sent back to the fleet — a new message comes once the fixed PR can be merged', false);
    const res = await updateMessage(channel, ts, slackDoneMessage(summary, out.line));
    if (!res.ok) console.warn(`[slack] ${value.key}: sent back, but the DM edit failed: ${res.error}`);
  } catch (err) {
    console.error(`[slack] send-back of ${value.key} failed${claimed ? ' (row left closed)' : ''}:`, err);
    await tell('Something went wrong — check MindBlown before trying again.').catch(() => {});
  }
}

/**
 * "Withdraw note" on a PR on hold for a note to the agent: as the linked
 * person, the same withdrawal as the card's Withdraw (withdrawFleetNote —
 * edit on the map, recorded in the ticket's history), for the notes the
 * dialog showed (`shown`) that still hold the PR. A note written since the
 * dialog opened is kept: nobody saw it — the dialog says it holds the PR now.
 * The dialog and the DM say who withdrew it; the DM closes once the hold is
 * over (it was about the hold) and a new one comes once the PR waits on a person.
 */
async function performWithdrawNote(slackUser: string, channel: string, ts: string, value: SlackActionValue, shown: string[], viewId: string | null): Promise<void> {
  if (value.ref.kind !== 'pr') return;
  const tell = dialogTeller(slackUser, channel, value, viewId);
  try {
    const userId = await slackDb.linkedPerson(slackUser);
    if (!userId) {
      await tell(NOT_LINKED);
      return;
    }
    const { mapId, nodeId, number } = value.ref;
    if (!permDb.hasPermission(await permDb.getPermission(mapId, userId), 'edit')) {
      await tell('Nothing withdrawn: edit access to the map is required to withdraw a note to the agent.');
      return;
    }
    // The hold as it is now: the notes that hold it may have changed since the dialog opened.
    const pr = await prSummary(mapId, nodeId);
    if ('code' in pr) {
      await tell(`Nothing withdrawn: can't read the PR (${pr.message})`);
      return;
    }
    if (pr.number !== number || pr.state !== 'open') {
      await tell(`Nothing withdrawn: PR #${number} is no longer the open PR of this ticket. Look in MindBlown.`);
      return;
    }
    const holding = pr.hold?.noteIds ?? [];
    const ids = holding.filter((id) => shown.includes(id));
    const unseen = holding.filter((id) => !shown.includes(id));
    const newer = unseen.length > 0 ? await newerNotesLine(nodeId, unseen) : null;
    if (ids.length === 0) {
      await tell(
        newer
          ? `Nothing withdrawn: the note you saw no longer holds PR #${number} — ${newer}. Open Review… again to see it.`
          : `Nothing withdrawn: PR #${number} is no longer on hold for a note — the fleet pushed since, or the note was withdrawn.`,
      );
      return;
    }
    for (const id of ids) {
      const out = await withdrawFleetNote(mapId, nodeId, id, userId);
      if (isCommentError(out)) {
        await tell(`Not withdrawn: ${out.message}`);
        return;
      }
      broadcast(mapId, { type: 'comment:updated', nodeId, comment: out });
    }
    forgetSlackPrReads(userId);
    const by = await userAnswerer(userId);
    const notes = ids.length === 1 ? 'the note' : `${ids.length} notes`;
    if (newer) {
      // Still on hold: the DM stays open — it is about the hold.
      await tell(`✅ ${by} withdrew ${notes} to the agent on PR #${number}. But ${newer} — it was kept; withdraw it on the ticket card, or open Review… again.`, false);
      return;
    }
    const line = `${by} withdrew ${notes} to the agent on PR #${number} — it can be merged again`;
    await tell(`✅ ${line}. A new message comes once it waits on you.`, false);
    const summary = await slackDb.sentSummary(userId, value.key);
    if (summary !== null && (await slackDb.markResolved(userId, value.key))) {
      const res = await updateMessage(channel, ts, slackDoneMessage(summary, line));
      if (!res.ok) console.warn(`[slack] ${value.key}: note withdrawn, but the DM edit failed: ${res.error}`);
    }
  } catch (err) {
    console.error(`[slack] note withdrawal on ${value.key} failed:`, err);
    await tell('Something went wrong — check the ticket in MindBlown before trying again.').catch(() => {});
  }
}

/** "a newer note by Ann holds it now" — the notes the Withdraw note dialog did not show. */
async function newerNotesLine(nodeId: string, ids: string[]): Promise<string> {
  const notes = ((await openNotesByNode([nodeId])).get(nodeId) ?? []).filter((n) => n.id && ids.includes(n.id));
  const by = [...new Set(notes.map((n) => n.by ?? 'someone'))].join(', ') || 'someone';
  return ids.length === 1 ? `a newer note by ${by} holds it now` : `${ids.length} newer notes (by ${by}) hold it now`;
}

/**
 * The ledger row behind the clicked message: the clicker's own DM
 * (slack_messages), or a team channel's post (slack_channel_posts, #692)
 * — there anyone may click, as themselves.
 */
function ledgerFor(userId: string, value: SlackActionValue) {
  const sub = value.sub;
  return sub
    ? {
        summary: () => channelDb.postSummary(sub, value.key),
        claim: () => channelDb.resolvePost(sub, value.key),
        reopen: () => channelDb.reopenPost(sub, value.key),
      }
    : {
        summary: () => slackDb.sentSummary(userId, value.key),
        claim: () => slackDb.markResolved(userId, value.key),
        reopen: () => slackDb.reopenItem(userId, value.key),
      };
}

/** Why this person may not act on this item at all (no right on the map), checked before the lock; null = go on. */
async function refusal(userId: string, value: SlackActionValue): Promise<string | null> {
  if (value.ref.kind === 'approval') return (await approverRefusal(userId, value.ref.mapId))?.message ?? null;
  if (value.ref.kind === 'pr') return 'That button does not fit this item.';
  if (value.ref.kind === 'deploy') {
    // The web button's rule (route guard): edit on the map.
    return permDb.hasPermission(await permDb.getPermission(value.ref.mapId, userId), 'edit') ? null : 'Edit access to the map required to mark it deployed.';
  }
  const key = await resolveFleetAnswer(userId, value.ref.fleetId, value.ref.askId, value.ref.mapId ?? '');
  return 'status' in key ? key.message : null;
}

/** The write a click asks for: the outcome line for the DM, or why not (and, for a changed ticket, its DM afresh). */
type Outcome = { line: string } | { refused: string; refresh?: SlackMessage };

async function writeAsk(
  hooks: SlackInteractionHooks,
  userId: string,
  value: SlackActionValue,
  act: Act,
  decision: string | undefined,
  /** The DM's outcome line, if not "<who> answered: <decision>". */
  said?: (by: string) => string,
): Promise<Outcome> {
  if (value.ref.kind !== 'ask') return { refused: 'That button does not fit this item.' };
  const { fleetId, mapId, askId } = value.ref;
  const key = await resolveFleetAnswer(userId, fleetId, askId, mapId ?? '');
  if ('status' in key) return { refused: key.message };
  // Still open right now, in the live inbox — stored asks and MindBlown's own (derived) ones alike.
  const inbox = await fleetInbox(userId, fleetId, { status: 'open' });
  if ('status' in inbox) return { refused: inbox.message };
  if (!inbox.items.some((r) => r.ask.id === askId && (r.mapId ?? null) === mapId)) {
    return { refused: 'This question is no longer open — it was answered elsewhere or went away.' };
  }
  const by = await userAnswerer(userId);
  const input: AskAnswerInput =
    act === 'later' ? { action: 'later', by } : act === 'obsolete' ? { action: 'obsolete', by } : { action: 'answered', decision: decision ?? '', by };
  let out: AnswerAskOutcome;
  try {
    out = await answerAsk(key, input, userId);
  } catch (err) {
    if (err instanceof AskNotFoundError || err instanceof AskValidationError) return { refused: err.message };
    throw err;
  }
  await hooks.announceAnswer(key, out);
  const line = said ? said(by) : act === 'later' ? `${by}: later` : act === 'obsolete' ? `${by} marked this obsolete` : `${by} answered: ${decision}`;
  return { line: out.ok ? line : `${line} (not every write landed — check MindBlown)` };
}

/**
 * The approval message as it would be sent now — current text, current
 * revision — or null when it no longer waits on this person. `sub` = a
 * team channel's message (#714): it stays the channel's, for everyone there.
 */
async function freshApproval(userId: string, mapId: string, nodeId: string, key: string, sub: string | undefined): Promise<SlackMessage | null> {
  const list = await listPendingApprovals(userId, { mapId });
  if ('status' in list) return null;
  const maps = new Map(list.items.map((p) => [p.mapId, p.mapName]));
  const item = approvalSlackItems(list.items, maps, FRONTEND_URL).find((i) => i.ref.kind === 'approval' && i.ref.nodeId === nodeId);
  // The clicked message's own key: a channel post's carries the map (core slackChannelApprovalKey).
  return item ? slackItemMessage({ ...item, key }, { interactive: true, ...(sub ? { channel: { sub, answerer: null } } : {}) }) : null;
}

async function writeApproval(hooks: SlackInteractionHooks, userId: string, value: SlackActionValue, act: Act): Promise<Outcome> {
  if (value.ref.kind !== 'approval') return { refused: 'That button does not fit this item.' };
  const { mapId, nodeId, revision } = value.ref;
  // The revision the DM showed: a ticket edited since is not approved unseen.
  const out = act === 'approve' ? await approveTicket(userId, mapId, nodeId, { expectedRevision: revision }) : await rejectTicket(userId, mapId, nodeId, {});
  if ('status' in out) {
    if (out.code !== 'TEXT_CHANGED') return { refused: out.message };
    const refresh = await freshApproval(userId, mapId, nodeId, value.key, value.sub);
    return refresh
      ? { refused: 'The ticket changed since this message was sent. The message now shows it as it is — read it, then decide again.', refresh }
      : { refused: out.message };
  }
  hooks.announceApproval(out);
  const by = await userAnswerer(userId);
  return { line: `${by} ${act === 'approve' ? 'approved' : 'rejected'} the ticket` };
}

/** "Mark deployed" (#713): the web button's call, as the clicking person. */
async function writeDeployed(hooks: SlackInteractionHooks, userId: string, value: SlackActionValue): Promise<Outcome> {
  if (value.ref.kind !== 'deploy') return { refused: 'That button does not fit this item.' };
  const r = await markDeployedLanded(value.ref.mapId);
  if ('unknown' in r) return { refused: r.unknown };
  if ('failed' in r) return { refused: r.failed };
  const out = r.result;
  hooks.announceDeployed?.(value.ref.mapId, out);
  const by = await userAnswerer(userId);
  const parts = [`${by} marked it deployed`];
  if (out.asked.length) parts.push(`${out.asked.length} reporter${out.asked.length === 1 ? '' : 's'} asked to check`);
  if (out.notLanded.length) parts.push(`${out.notLanded.length} not in the deploy yet`);
  if (out.failed.length) parts.push(`${out.failed.length} could not be asked — see MindBlown`);
  return { line: parts.join(' · ') };
}

/**
 * One click (or modal submit), start to end. The DM's ledger row is closed
 * first — the lock: a second click (a double tap) or the sweep finds it
 * closed and backs off, so nothing is written twice. A refusal opens it
 * again. Never throws: a failure becomes a reply to the clicker.
 */
async function perform(
  hooks: SlackInteractionHooks,
  slackUser: string,
  channel: string,
  ts: string,
  value: SlackActionValue,
  act: Act,
  decision: string | undefined,
): Promise<void> {
  let claimed: string | null = null;
  try {
    const userId = await slackDb.linkedPerson(slackUser);
    if (!userId) {
      await postEphemeral(channel, slackUser, NOT_LINKED);
      return;
    }
    if ((act === 'option' || act === 'text') && !decision?.trim()) {
      await postEphemeral(channel, slackUser, 'That answer was empty — nothing written.');
      return;
    }
    const ledger = ledgerFor(userId, value);
    const summary = await ledger.summary();
    if (summary === null) {
      // No ledger row: a DM from before a re-link, or not this person's.
      await postEphemeral(channel, slackUser, 'This message is out of date — nothing written. Answer in MindBlown.');
      return;
    }
    // The clicker's right first: a refused click must not hold the lock while someone answers elsewhere.
    const denied = await refusal(userId, value);
    if (denied) {
      await postEphemeral(channel, slackUser, `Nothing written: ${denied}`);
      return;
    }
    if (!(await ledger.claim())) {
      await postEphemeral(channel, slackUser, 'Already handled — nothing written.');
      return;
    }
    claimed = userId;
    const out =
      act === 'deployed'
        ? await writeDeployed(hooks, userId, value)
        : act === 'approve' || act === 'reject'
          ? await writeApproval(hooks, userId, value, act)
          : await writeAsk(hooks, userId, value, act, decision);
    if ('refused' in out) {
      await ledger.reopen();
      claimed = null;
      if (out.refresh) await updateMessage(channel, ts, out.refresh);
      await postEphemeral(channel, slackUser, `Nothing written: ${out.refused}`);
      return;
    }
    claimed = null;
    const res = await updateMessage(channel, ts, slackDoneMessage(summary, out.line));
    if (!res.ok) console.warn(`[slack] ${value.key}: written, but the DM edit failed: ${res.error}`);
  } catch (err) {
    // A write may have half-landed: the row stays closed, so a second tap on this DM is refused.
    // If the item still waits, the sweep sends a new DM after the cooldown (db REOPEN_AFTER_MS).
    console.error(`[slack] interaction on ${value.key} failed${claimed ? ' (row left closed)' : ''}:`, err);
    await postEphemeral(channel, slackUser, 'Something went wrong — check MindBlown before trying again.').catch(() => {});
  }
}
