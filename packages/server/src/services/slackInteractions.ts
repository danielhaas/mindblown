/**
 * Clicks in the Slack DMs (#691): answer an ask, put it off, approve or
 * reject a ticket — without opening MindBlown.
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
  decodeSlackAction,
  isDerivedAsk,
  parseSlackAnswerContext,
  SLACK_ACTION,
  SLACK_ANSWER_VIEW,
  slackAnswerView,
  slackDoneMessage,
  type AskAnswerInput,
  type SlackActionValue,
} from '@mindblown/core';
import * as asksDb from '../db/asks.js';
import * as slackDb from '../db/slack.js';
import { userAnswerer } from '../db/answerer.js';
import { openView, postEphemeral, updateMessage } from '../lib/slack.js';
import { answerAsk, AskNotFoundError, AskValidationError, type AnswerAskOutcome } from './asks.js';
import { resolveFleetAnswer } from './asksInbox.js';
import { approveTicket, rejectTicket, type ApprovalOutcome } from './approvals.js';

/** What the route does after a write — broadcasts and forge sync, the same as after a web answer. */
export interface SlackInteractionHooks {
  announceAnswer: (key: asksDb.AskKey, out: AnswerAskOutcome) => Promise<void>;
  announceApproval: (out: ApprovalOutcome) => void;
}

export interface SlackInteractionResult {
  /** The HTTP body Slack gets right away ('' = plain 200). */
  ack: string | Record<string, unknown>;
  /** The work after the ack; null = nothing to do. */
  after: (() => Promise<void>) | null;
}

type Act = 'option' | 'text' | 'later' | 'approve' | 'reject';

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
    const act: Act | null = actionId.startsWith(SLACK_ACTION.option)
      ? 'option'
      : actionId === SLACK_ACTION.later
        ? 'later'
        : actionId === SLACK_ACTION.approve
          ? 'approve'
          : actionId === SLACK_ACTION.reject
            ? 'reject'
            : null;
    if (!act) return NOTHING;
    return { ack: '', after: () => perform(hooks, slackUser, channel, ts, value, act, value.decision) };
  }

  if (p.type === 'view_submission') {
    const view = obj(p.view);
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
  const summary = (await slackDb.sentSummary(userId, value.key)) ?? 'this question';
  const res = await openView(triggerId, slackAnswerView({ value: { key: value.key, ref: value.ref }, channel, ts }, summary));
  if (!res.ok) await postEphemeral(channel, slackUser, `Couldn't open the answer form (${res.error}). Answer in MindBlown instead.`);
}

/** The write a click asks for: the outcome line for the DM, or why not. */
type Outcome = { line: string } | { refused: string };

async function writeAsk(hooks: SlackInteractionHooks, userId: string, value: SlackActionValue, act: Act, decision: string | undefined): Promise<Outcome> {
  if (value.ref.kind !== 'ask') return { refused: 'That button does not fit this item.' };
  const { fleetId, mapId, askId } = value.ref;
  const key = await resolveFleetAnswer(userId, fleetId, askId, mapId ?? '');
  if ('status' in key) return { refused: key.message };
  if (!isDerivedAsk({ id: askId })) {
    const row = await asksDb.getAsk(key);
    if (row && row.status !== 'open') return { refused: `Already ${row.status}${row.answeredBy ? ` by ${row.answeredBy}` : ''} — nothing written.` };
  }
  const by = await userAnswerer(userId);
  const input: AskAnswerInput = act === 'later' ? { action: 'later', by } : { action: 'answered', decision: decision ?? '', by };
  let out: AnswerAskOutcome;
  try {
    out = await answerAsk(key, input, userId);
  } catch (err) {
    if (err instanceof AskNotFoundError || err instanceof AskValidationError) return { refused: err.message };
    throw err;
  }
  await hooks.announceAnswer(key, out);
  const line = act === 'later' ? `${by}: later` : `${by} answered: ${decision}`;
  return { line: out.ok ? line : `${line} (not every write landed — check MindBlown)` };
}

async function writeApproval(hooks: SlackInteractionHooks, userId: string, value: SlackActionValue, act: Act): Promise<Outcome> {
  if (value.ref.kind !== 'approval') return { refused: 'That button does not fit this item.' };
  const { mapId, nodeId, revision } = value.ref;
  // The revision the DM showed: a ticket edited since is not approved unseen.
  const out = act === 'approve' ? await approveTicket(userId, mapId, nodeId, { expectedRevision: revision }) : await rejectTicket(userId, mapId, nodeId, {});
  if ('status' in out) return { refused: out.message };
  hooks.announceApproval(out);
  const by = await userAnswerer(userId);
  return { line: `${by} ${act === 'approve' ? 'approved' : 'rejected'} the ticket` };
}

/** One click (or modal submit), start to end. Never throws: a failure becomes a reply to the clicker. */
async function perform(
  hooks: SlackInteractionHooks,
  slackUser: string,
  channel: string,
  ts: string,
  value: SlackActionValue,
  act: Act,
  decision: string | undefined,
): Promise<void> {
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
    const out = act === 'approve' || act === 'reject' ? await writeApproval(hooks, userId, value, act) : await writeAsk(hooks, userId, value, act, decision);
    if ('refused' in out) {
      await postEphemeral(channel, slackUser, `Nothing written: ${out.refused}`);
      return;
    }
    const summary = (await slackDb.sentSummary(userId, value.key)) ?? 'MindBlown';
    // Closed first, so the sweep doesn't rewrite it to "no longer waiting" over this.
    await slackDb.markResolved(userId, value.key);
    const res = await updateMessage(channel, ts, slackDoneMessage(summary, out.line));
    if (!res.ok) console.warn(`[slack] ${value.key}: written, but the DM edit failed: ${res.error}`);
  } catch (err) {
    console.error(`[slack] interaction on ${value.key} failed:`, err);
    await postEphemeral(channel, slackUser, 'Something went wrong — check MindBlown before trying again.').catch(() => {});
  }
}
