/**
 * POST /api/slack/interactions (#691) on the real route and the real
 * services/slackInteractions, with what sits below mocked: the answer and
 * approval services, the Slack link ledger, and the Slack Web API calls.
 * The signature check (lib/slack verifySlackSignature) runs for real.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { encodeSlackAction, SLACK_ACTION, SLACK_ANSWER_VIEW, SLACK_MERGE_VIEW, SLACK_SEND_BACK_VIEW, SLACK_WITHDRAW_NOTE_VIEW, type SlackActionValue } from '@mindblown/core';

const SECRET = 'test-signing-secret';

const m = vi.hoisted(() => ({
  answerAsk: vi.fn(),
  resolveFleetAnswer: vi.fn(),
  approveTicket: vi.fn(),
  rejectTicket: vi.fn(),
  linkedPerson: vi.fn(),
  sentSummary: vi.fn(),
  markResolved: vi.fn(),
  fleetInbox: vi.fn(),
  listPendingApprovals: vi.fn(),
  approverRefusal: vi.fn(),
  reopenItem: vi.fn(),
  postSummary: vi.fn(),
  resolvePost: vi.fn(),
  reopenPost: vi.fn(),
  userAnswerer: vi.fn(),
  postEphemeral: vi.fn(),
  updateMessage: vi.fn(),
  openView: vi.fn(),
  announceAnswer: vi.fn(),
  announceApproval: vi.fn(),
  updateView: vi.fn(),
  mergePr: vi.fn(),
  mergerRefusal: vi.fn(),
  prSummary: vi.fn(),
  fleetGaveUpOnConflict: vi.fn(),
  forgetSlackPrReads: vi.fn(),
  markDeployed: vi.fn(),
  getPermission: vi.fn(),
  broadcast: vi.fn(),
  setApprovalSlack: vi.fn(),
  endedLine: vi.fn(),
  withdrawFleetNote: vi.fn(),
  openNotesByNode: vi.fn(),
  getAsk: vi.fn(),
  getFleet: vi.fn(),
  listFleetMaps: vi.fn(),
  getMapAiPolicy: vi.fn(),
  checkAskObsoleteNow: vi.fn(),
}));

vi.mock('../../services/asks.js', () => {
  class AskNotFoundError extends Error {}
  class AskValidationError extends Error {}
  return { answerAsk: m.answerAsk, AskNotFoundError, AskValidationError };
});
vi.mock('../../services/asksInbox.js', () => ({ resolveFleetAnswer: m.resolveFleetAnswer, fleetInbox: m.fleetInbox }));
vi.mock('../../services/approvals.js', () => ({ approveTicket: m.approveTicket, rejectTicket: m.rejectTicket, listPendingApprovals: m.listPendingApprovals, approverRefusal: m.approverRefusal }));
vi.mock('../../db/slack.js', () => ({ linkedPerson: m.linkedPerson, sentSummary: m.sentSummary, markResolved: m.markResolved, reopenItem: m.reopenItem }));
vi.mock('../../db/slackChannel.js', () => ({ postSummary: m.postSummary, resolvePost: m.resolvePost, reopenPost: m.reopenPost }));
vi.mock('../../db/answerer.js', () => ({ userAnswerer: m.userAnswerer }));
vi.mock('../../lib/slack.js', async (orig) => ({
  ...(await orig<typeof import('../../lib/slack.js')>()),
  postEphemeral: m.postEphemeral,
  updateMessage: m.updateMessage,
  openView: m.openView,
  updateView: m.updateView,
}));
vi.mock('../../services/prMerge.js', () => ({ mergePr: m.mergePr, mergerRefusal: m.mergerRefusal, prSummary: m.prSummary, fleetGaveUpOnConflict: m.fleetGaveUpOnConflict }));
vi.mock('../../services/slack.js', () => ({ forgetSlackPrReads: m.forgetSlackPrReads }));
vi.mock('../../db/prMergeApprovals.js', () => ({ setSlackMessage: m.setApprovalSlack }));
vi.mock('../../services/prMergeApprovalDm.js', () => ({ endedBeforeRecordedLine: m.endedLine }));
// Every Mark deployed goes through the one landed check (#731).
vi.mock('../../services/landedCheck.js', () => ({ markDeployedLanded: m.markDeployed }));
vi.mock('../../db/permissions.js', () => ({ getPermission: m.getPermission, hasPermission: (p: string | null, need: string) => !!p && (need !== 'edit' || p !== 'view') }));
vi.mock('../../ws.js', () => ({ broadcast: m.broadcast }));
vi.mock('../../services/comments.js', () => ({
  withdrawFleetNote: m.withdrawFleetNote,
  isCommentError: (v: unknown) => typeof v === 'object' && v !== null && 'status' in v && 'code' in v,
}));
vi.mock('../../services/noteHold.js', () => ({ openNotesByNode: m.openNotesByNode }));
vi.mock('../../db/asks.js', () => ({ getAsk: m.getAsk }));
vi.mock('../../db/fleets.js', () => ({ getFleet: m.getFleet, listFleetMaps: m.listFleetMaps }));
vi.mock('../../ai/policy.js', () => ({ getMapAiPolicy: m.getMapAiPolicy }));
vi.mock('../../services/askObsoleteCheck.js', () => ({ checkAskObsoleteNow: m.checkAskObsoleteNow }));
vi.mock('../asks.js', () => ({ announceAnswer: m.announceAnswer }));
vi.mock('../approvals.js', () => ({ announceApproval: m.announceApproval }));

import { slackInteractionRoutes } from '../slackInteractions.js';
import { resetSlackChecksForTests } from '../../services/slackInteractions.js';

const ASK: SlackActionValue = { key: 'ask:m1:q1', ref: { kind: 'ask', fleetId: 'f1', mapId: 'm1', askId: 'q1' } };
const APPROVAL: SlackActionValue = { key: 'approval:n1', ref: { kind: 'approval', mapId: 'm1', nodeId: 'n1', revision: 3 } };
const KEY = { fleetId: 'f1', mapId: 'm1', askId: 'q1' };

function clicked(actionId: string, value: SlackActionValue, user = 'U0SLACK1') {
  return {
    type: 'block_actions',
    user: { id: user },
    trigger_id: 'trig-1',
    channel: { id: 'D0DM' },
    message: { ts: '111.222' },
    actions: [{ action_id: actionId, value: encodeSlackAction(value) }],
  };
}

function signed(payload: unknown, opts: { ts?: number; secret?: string } = {}) {
  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  const ts = String(opts.ts ?? Math.floor(Date.now() / 1000));
  const sig = `v0=${createHmac('sha256', opts.secret ?? SECRET).update(`v0:${ts}:${body}`).digest('hex')}`;
  return {
    method: 'POST' as const,
    url: '/api/slack/interactions',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': ts, 'x-slack-signature': sig },
    payload: body,
  };
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(slackInteractionRoutes);
  return app;
}

/** The write runs after the ack: wait until the click's last step (a DM edit or a reply to the clicker). */
const settled = () => vi.waitFor(() => expect(m.updateMessage.mock.calls.length + m.postEphemeral.mock.calls.length + m.openView.mock.calls.length).toBeGreaterThan(0));

beforeEach(() => {
  vi.stubEnv('SLACK_BOT_TOKEN', 'xoxb-test');
  vi.stubEnv('SLACK_SIGNING_SECRET', SECRET);
  for (const f of Object.values(m)) f.mockReset();
  resetSlackChecksForTests();
  m.linkedPerson.mockResolvedValue('u1');
  m.resolveFleetAnswer.mockResolvedValue(KEY);
  m.fleetInbox.mockResolvedValue({ items: [{ ask: { id: 'q1' }, mapId: 'm1', status: 'open' }] });
  m.markResolved.mockResolvedValue(true);
  m.postSummary.mockResolvedValue('Navy: Payments');
  m.resolvePost.mockResolvedValue(true);
  m.userAnswerer.mockResolvedValue('Dan');
  m.sentSummary.mockResolvedValue('MindBlown: Payments');
  m.answerAsk.mockResolvedValue({ row: { status: 'answered' }, ok: true, node: null, changedFields: [], plan: {} });
  m.postEphemeral.mockResolvedValue({ ok: true });
  m.updateMessage.mockResolvedValue({ ok: true });
  m.openView.mockResolvedValue({ ok: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('POST /api/slack/interactions', () => {
  it('a bad signature is a 401 and nothing runs', async () => {
    const app = await buildApp();
    const res = await app.inject(signed(clicked(`${SLACK_ACTION.option}0`, { ...ASK, decision: 'Yes' }), { secret: 'wrong' }));
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('BAD_SIGNATURE');
    expect(m.linkedPerson).not.toHaveBeenCalled();
    expect(m.answerAsk).not.toHaveBeenCalled();
  });

  it('a timestamp more than five minutes off is a 401', async () => {
    const app = await buildApp();
    const res = await app.inject(signed(clicked(`${SLACK_ACTION.option}0`, { ...ASK, decision: 'Yes' }), { ts: Math.floor(Date.now() / 1000) - 6 * 60 }));
    expect(res.statusCode).toBe(401);
    expect(res.json().error.message).toMatch(/too old/);
    expect(m.answerAsk).not.toHaveBeenCalled();
  });

  it('without a signing secret the route is off (404)', async () => {
    vi.stubEnv('SLACK_SIGNING_SECRET', '');
    const app = await buildApp();
    const res = await app.inject(signed(clicked(SLACK_ACTION.later, ASK)));
    expect(res.statusCode).toBe(404);
  });

  it('an unlinked Slack account: a reply only they see, nothing written', async () => {
    m.linkedPerson.mockResolvedValue(null);
    const app = await buildApp();
    const res = await app.inject(signed(clicked(`${SLACK_ACTION.option}0`, { ...ASK, decision: 'Yes' }, 'U0STRANGER')));
    expect(res.statusCode).toBe(200);
    await settled();
    expect(m.postEphemeral).toHaveBeenCalledWith('D0DM', 'U0STRANGER', expect.stringMatching(/isn't linked/));
    expect(m.resolveFleetAnswer).not.toHaveBeenCalled();
    expect(m.answerAsk).not.toHaveBeenCalled();
    expect(m.updateMessage).not.toHaveBeenCalled();
  });

  it('an option click answers the ask with that option, as the clicker, then rewrites the DM', async () => {
    const app = await buildApp();
    const res = await app.inject(signed(clicked(`${SLACK_ACTION.option}1`, { ...ASK, decision: 'Adyen' })));
    expect(res.statusCode).toBe(200);
    await settled();
    expect(m.linkedPerson).toHaveBeenCalledWith('U0SLACK1');
    expect(m.resolveFleetAnswer).toHaveBeenCalledWith('u1', 'f1', 'q1', 'm1');
    expect(m.answerAsk).toHaveBeenCalledWith(KEY, { action: 'answered', decision: 'Adyen', by: 'Dan' }, 'u1');
    expect(m.announceAnswer).toHaveBeenCalledWith(KEY, expect.objectContaining({ ok: true }));
    expect(m.markResolved).toHaveBeenCalledWith('u1', 'ask:m1:q1');
    expect(m.updateMessage).toHaveBeenCalledWith('D0DM', '111.222', expect.objectContaining({ text: 'Dan answered: Adyen — MindBlown: Payments' }));
    expect(m.postEphemeral).not.toHaveBeenCalled();
  });

  it('no edit right on the map at click time: refused, nothing written', async () => {
    m.resolveFleetAnswer.mockResolvedValue({ status: 403, code: 'FORBIDDEN', message: "Edit access to the ask's map required" });
    const app = await buildApp();
    await app.inject(signed(clicked(`${SLACK_ACTION.option}0`, { ...ASK, decision: 'Yes' })));
    await settled();
    expect(m.postEphemeral).toHaveBeenCalledWith('D0DM', 'U0SLACK1', expect.stringMatching(/Edit access/));
    expect(m.answerAsk).not.toHaveBeenCalled();
    expect(m.markResolved).not.toHaveBeenCalled(); // refused before the lock: an answer elsewhere still edits the DM
  });

  it('an ask no longer open (answered elsewhere, derived ones too): refused, the row opened again for the sweep', async () => {
    m.fleetInbox.mockResolvedValue({ items: [] });
    const app = await buildApp();
    await app.inject(signed(clicked(`${SLACK_ACTION.option}0`, { ...ASK, decision: 'Yes' })));
    await settled();
    expect(m.fleetInbox).toHaveBeenCalledWith('u1', 'f1', { status: 'open' });
    expect(m.postEphemeral).toHaveBeenCalledWith('D0DM', 'U0SLACK1', expect.stringMatching(/no longer open/));
    expect(m.answerAsk).not.toHaveBeenCalled();
    expect(m.reopenItem).toHaveBeenCalledWith('u1', 'ask:m1:q1');
  });

  it('a double click: the second finds the row closed and writes nothing', async () => {
    m.markResolved.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const app = await buildApp();
    await app.inject(signed(clicked(`${SLACK_ACTION.option}0`, { ...ASK, decision: 'Yes' })));
    await app.inject(signed(clicked(`${SLACK_ACTION.option}0`, { ...ASK, decision: 'Yes' })));
    await vi.waitFor(() => expect(m.postEphemeral).toHaveBeenCalledWith('D0DM', 'U0SLACK1', expect.stringMatching(/Already handled/)));
    await vi.waitFor(() => expect(m.updateMessage).toHaveBeenCalledTimes(1));
    expect(m.answerAsk).toHaveBeenCalledTimes(1);
  });

  it('a DM with no ledger row (sent before a re-link): nothing written', async () => {
    m.sentSummary.mockResolvedValue(null);
    const app = await buildApp();
    await app.inject(signed(clicked(SLACK_ACTION.later, ASK)));
    await settled();
    expect(m.postEphemeral).toHaveBeenCalledWith('D0DM', 'U0SLACK1', expect.stringMatching(/out of date/));
    expect(m.markResolved).not.toHaveBeenCalled();
    expect(m.answerAsk).not.toHaveBeenCalled();
  });

  it('Approve on a ticket edited since the DM: refused, and the DM is rewritten with the current text and revision', async () => {
    m.approveTicket.mockResolvedValue({ status: 409, code: 'TEXT_CHANGED', message: 'The ticket changed since you read it — reload and read it again' });
    m.listPendingApprovals.mockResolvedValue({
      items: [{ mapId: 'm1', mapName: 'Navy', nodeId: 'n1', revision: 5, title: 'Fix', description: 'New text', canApprove: true, approval: { at: null } }],
    });
    const app = await buildApp();
    await app.inject(signed(clicked(SLACK_ACTION.approve, APPROVAL)));
    await settled();
    await vi.waitFor(() => expect(m.postEphemeral).toHaveBeenCalled());
    expect(m.listPendingApprovals).toHaveBeenCalledWith('u1', { mapId: 'm1' });
    const msg = m.updateMessage.mock.calls[0][2] as { blocks: Array<{ type: string; elements?: Array<{ value: string }>; text?: { text: string } }> };
    expect(msg.blocks[0].text!.text).toContain('New text');
    expect(JSON.parse(msg.blocks[1].elements![0].value).ref.revision).toBe(5);
    expect(m.postEphemeral).toHaveBeenCalledWith('D0DM', 'U0SLACK1', expect.stringMatching(/changed since this message/));
    expect(m.reopenItem).toHaveBeenCalledWith('u1', 'approval:n1');
    expect(m.announceApproval).not.toHaveBeenCalled();
  });

  it('Later records later', async () => {
    m.answerAsk.mockResolvedValue({ row: { status: 'later' }, ok: true, node: null, changedFields: [], plan: {} });
    const app = await buildApp();
    await app.inject(signed(clicked(SLACK_ACTION.later, ASK)));
    await settled();
    expect(m.answerAsk).toHaveBeenCalledWith(KEY, { action: 'later', by: 'Dan' }, 'u1');
    expect(m.updateMessage).toHaveBeenCalledWith('D0DM', '111.222', expect.objectContaining({ text: expect.stringMatching(/^Dan: later/) }));
  });

  it('Obsolete marks the ask obsolete as the clicker; the DM reads "<name> marked this obsolete", no buttons', async () => {
    m.answerAsk.mockResolvedValue({ row: { status: 'answered', answer: { action: 'obsolete' } }, ok: true, node: null, changedFields: [], plan: {} });
    const app = await buildApp();
    await app.inject(signed(clicked(SLACK_ACTION.obsolete, ASK)));
    await settled();
    expect(m.markResolved).toHaveBeenCalledWith('u1', 'ask:m1:q1');
    expect(m.answerAsk).toHaveBeenCalledWith(KEY, { action: 'obsolete', by: 'Dan' }, 'u1');
    const [, , msg] = m.updateMessage.mock.calls[0] as [string, string, { text: string; blocks: Array<{ type: string }> }];
    expect(msg.text).toMatch(/^Dan marked this obsolete/);
    expect(msg.blocks.some((b) => b.type === 'actions')).toBe(false);
  });

  it('Obsolete without edit on the map at click time: refused like any answer, nothing written', async () => {
    m.resolveFleetAnswer.mockResolvedValue({ status: 403, code: 'FORBIDDEN', message: "Edit access to the ask's map required" });
    const app = await buildApp();
    await app.inject(signed(clicked(SLACK_ACTION.obsolete, ASK)));
    await settled();
    expect(m.postEphemeral).toHaveBeenCalledWith('D0DM', 'U0SLACK1', expect.stringMatching(/Edit access/));
    expect(m.answerAsk).not.toHaveBeenCalled();
    expect(m.markResolved).not.toHaveBeenCalled();
  });

  it('Answer… opens the modal; its submit answers with the typed text', async () => {
    const app = await buildApp();
    await app.inject(signed(clicked(SLACK_ACTION.answer, ASK)));
    await settled();
    expect(m.openView).toHaveBeenCalledWith('trig-1', expect.objectContaining({ callback_id: SLACK_ANSWER_VIEW }));
    expect(m.answerAsk).not.toHaveBeenCalled();

    const view = m.openView.mock.calls[0][1] as { private_metadata: string };
    m.openView.mockClear();
    const submit = {
      type: 'view_submission',
      user: { id: 'U0SLACK1' },
      view: { callback_id: SLACK_ANSWER_VIEW, private_metadata: view.private_metadata, state: { values: { answer: { text: { value: '  Stripe, but ask legal  ' } } } } },
    };
    const res = await app.inject(signed(submit));
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('');
    await settled();
    expect(m.answerAsk).toHaveBeenCalledWith(KEY, { action: 'answered', decision: 'Stripe, but ask legal', by: 'Dan' }, 'u1');
    expect(m.updateMessage).toHaveBeenCalledWith('D0DM', '111.222', expect.anything());
  });

  it('a blank modal answer stays in the modal with an error', async () => {
    const app = await buildApp();
    const ctx = JSON.stringify({ value: ASK, channel: 'D0DM', ts: '111.222' });
    const res = await app.inject(
      signed({ type: 'view_submission', user: { id: 'U0SLACK1' }, view: { callback_id: SLACK_ANSWER_VIEW, private_metadata: ctx, state: { values: { answer: { text: { value: '   ' } } } } } }),
    );
    expect(res.json()).toEqual({ response_action: 'errors', errors: { answer: 'Write an answer, or cancel.' } });
    expect(m.answerAsk).not.toHaveBeenCalled();
  });

  it('Approve without trust: refused, nothing announced, DM left as it is', async () => {
    m.approverRefusal.mockResolvedValue({ status: 403, code: 'NOT_TRUSTED', message: "Only people on the map's trusted list may approve or reject tickets" });
    const app = await buildApp();
    await app.inject(signed(clicked(SLACK_ACTION.approve, APPROVAL)));
    await settled();
    expect(m.approverRefusal).toHaveBeenCalledWith('u1', 'm1');
    expect(m.approveTicket).not.toHaveBeenCalled();
    expect(m.postEphemeral).toHaveBeenCalledWith('D0DM', 'U0SLACK1', expect.stringMatching(/trusted list/));
    expect(m.announceApproval).not.toHaveBeenCalled();
    expect(m.updateMessage).not.toHaveBeenCalled();
    expect(m.markResolved).not.toHaveBeenCalled(); // refused before the lock
  });

  it('Approve with trust approves the revision the DM showed; Reject rejects', async () => {
    const outcome = { node: { id: 'n1', mapId: 'm1' }, changedFields: ['approval'], writes: [] };
    m.approveTicket.mockResolvedValue(outcome);
    m.rejectTicket.mockResolvedValue(outcome);
    const app = await buildApp();
    await app.inject(signed(clicked(SLACK_ACTION.approve, APPROVAL)));
    await settled();
    expect(m.announceApproval).toHaveBeenCalledWith(outcome);
    expect(m.updateMessage).toHaveBeenCalledWith('D0DM', '111.222', expect.objectContaining({ text: expect.stringMatching(/^Dan approved the ticket/) }));

    m.updateMessage.mockClear();
    await app.inject(signed(clicked(SLACK_ACTION.reject, APPROVAL)));
    await settled();
    expect(m.rejectTicket).toHaveBeenCalledWith('u1', 'm1', 'n1', {});
    expect(m.updateMessage).toHaveBeenCalledWith('D0DM', '111.222', expect.objectContaining({ text: expect.stringMatching(/^Dan rejected the ticket/) }));
  });

  it('a click in a team channel (#692): acts as the clicker, claims the channel post, not a DM row', async () => {
    const app = await buildApp();
    const value = { ...ASK, decision: 'Adyen', sub: 'w1' };
    const p = clicked(`${SLACK_ACTION.option}1`, value, 'U0RITA01');
    p.channel = { id: 'C0TEAM01' };
    await app.inject(signed(p));
    await settled();
    expect(m.linkedPerson).toHaveBeenCalledWith('U0RITA01');
    expect(m.resolvePost).toHaveBeenCalledWith('w1', 'ask:m1:q1');
    expect(m.markResolved).not.toHaveBeenCalled();
    expect(m.answerAsk).toHaveBeenCalledWith(KEY, { action: 'answered', decision: 'Adyen', by: 'Dan' }, 'u1');
    expect(m.updateMessage).toHaveBeenCalledWith('C0TEAM01', '111.222', expect.objectContaining({ text: 'Dan answered: Adyen — Navy: Payments' }));
  });

  it('a channel click on a post already answered elsewhere: nothing written, reply only to the clicker', async () => {
    m.resolvePost.mockResolvedValue(false);
    const app = await buildApp();
    const p = clicked(`${SLACK_ACTION.option}0`, { ...ASK, decision: 'Yes', sub: 'w1' }, 'U0RITA01');
    p.channel = { id: 'C0TEAM01' };
    await app.inject(signed(p));
    await settled();
    expect(m.postEphemeral).toHaveBeenCalledWith('C0TEAM01', 'U0RITA01', expect.stringMatching(/Already handled/));
    expect(m.answerAsk).not.toHaveBeenCalled();
  });

  it('Approve in a team channel (#714): the clicker with the approval right approves; the channel post is claimed and rewritten', async () => {
    const outcome = { node: { id: 'n1', mapId: 'm1' }, changedFields: ['approval'], writes: [] };
    m.approveTicket.mockResolvedValue(outcome);
    const app = await buildApp();
    const p = clicked(SLACK_ACTION.approve, { ...APPROVAL, key: 'approval:m1:n1', sub: 'w1' }, 'U0RITA01');
    p.channel = { id: 'C0TEAM01' };
    await app.inject(signed(p));
    await settled();
    expect(m.linkedPerson).toHaveBeenCalledWith('U0RITA01');
    expect(m.approverRefusal).toHaveBeenCalledWith('u1', 'm1');
    expect(m.resolvePost).toHaveBeenCalledWith('w1', 'approval:m1:n1');
    expect(m.markResolved).not.toHaveBeenCalled();
    expect(m.approveTicket).toHaveBeenCalledWith('u1', 'm1', 'n1', { expectedRevision: 3 });
    expect(m.announceApproval).toHaveBeenCalledWith(outcome);
    expect(m.updateMessage).toHaveBeenCalledWith('C0TEAM01', '111.222', expect.objectContaining({ text: 'Dan approved the ticket — Navy: Payments' }));
    expect(m.postEphemeral).not.toHaveBeenCalled();
  });

  it('Approve in a team channel by someone without the approval right: a reply only they see; nothing written, the post stays', async () => {
    m.approverRefusal.mockResolvedValue({ status: 403, code: 'NOT_TRUSTED', message: "Only people on the map's trusted list may approve or reject tickets" });
    const app = await buildApp();
    const p = clicked(SLACK_ACTION.reject, { ...APPROVAL, key: 'approval:m1:n1', sub: 'w1' }, 'U0GUEST1');
    p.channel = { id: 'C0TEAM01' };
    await app.inject(signed(p));
    await settled();
    expect(m.postEphemeral).toHaveBeenCalledWith('C0TEAM01', 'U0GUEST1', expect.stringMatching(/trusted list/));
    expect(m.resolvePost).not.toHaveBeenCalled();
    expect(m.rejectTicket).not.toHaveBeenCalled();
    expect(m.announceApproval).not.toHaveBeenCalled();
    expect(m.updateMessage).not.toHaveBeenCalled();
  });

  it('Approve in a team channel on a ticket edited since: the message is refreshed and stays the channel\'s', async () => {
    m.approveTicket.mockResolvedValue({ status: 409, code: 'TEXT_CHANGED', message: 'The ticket changed since you read it' });
    m.listPendingApprovals.mockResolvedValue({
      items: [{ mapId: 'm1', mapName: 'Navy', nodeId: 'n1', revision: 5, title: 'Fix', description: 'New text', canApprove: true, approval: { at: null } }],
    });
    const app = await buildApp();
    const p = clicked(SLACK_ACTION.approve, { ...APPROVAL, key: 'approval:m1:n1', sub: 'w1' }, 'U0RITA01');
    p.channel = { id: 'C0TEAM01' };
    await app.inject(signed(p));
    await vi.waitFor(() => expect(m.postEphemeral).toHaveBeenCalled());
    const msg = m.updateMessage.mock.calls[0][2] as { text: string; blocks: Array<{ elements?: Array<{ value: string }> }> };
    expect(msg.text).toMatch(/^Ticket waiting for approval:/);
    expect(JSON.parse(msg.blocks[1].elements![0].value)).toMatchObject({ key: 'approval:m1:n1', sub: 'w1', ref: { revision: 5 } });
    expect(m.reopenPost).toHaveBeenCalledWith('w1', 'approval:m1:n1');
  });

  it('a tampered button value (not ours) is acked and ignored', async () => {
    const app = await buildApp();
    const p = clicked(SLACK_ACTION.later, ASK);
    p.actions[0].value = '{"key":"x"}';
    const res = await app.inject(signed(p));
    expect(res.statusCode).toBe(200);
    expect(m.linkedPerson).not.toHaveBeenCalled();
  });
});

describe('merging a PR from a DM (#711)', () => {
  const PR: SlackActionValue = { key: 'pr:n1:12', ref: { kind: 'pr', mapId: 'm1', nodeId: 'n1', number: 12 } };
  const summary = {
    mapId: 'm1', nodeId: 'n1', ticket: 'Payments', forge: 'github', repo: 'o/r', number: 12, url: 'https://github.com/o/r/pull/12',
    title: 'Retry expired cards', author: 'bot', worker: null, base: 'main', head: 'fix/x', headSha: 'abc1234def', state: 'open', draft: false,
    mergeable: true, ci: 'success', checks: [{ name: 'check', state: 'success', url: null }], reviews: [], waits: 'Needs a human merge',
    files: [{ path: 'src/a.ts', additions: 3, deletions: 1 }], filesTotal: 1, additions: 3, deletions: 1, readAt: '',
  };

  it('"Review & merge…" opens the dialog at once, then shows the PR as it is now, pinned to its head', async () => {
    m.openView.mockResolvedValue({ ok: true, data: { view: { id: 'V1' } } });
    m.mergerRefusal.mockResolvedValue(null);
    m.prSummary.mockResolvedValue(summary);
    m.updateView.mockResolvedValue({ ok: true });
    const app = await buildApp();
    await app.inject(signed(clicked(SLACK_ACTION.merge, PR)));
    await vi.waitFor(() => expect(m.updateView).toHaveBeenCalled());
    expect(JSON.stringify(m.openView.mock.calls[0][1])).toContain('Reading the PR');
    const view = m.updateView.mock.calls[0][1] as { callback_id: string; private_metadata: string };
    expect(m.updateView.mock.calls[0][0]).toBe('V1');
    expect(view.callback_id).toBe(SLACK_MERGE_VIEW);
    expect(JSON.parse(view.private_metadata)).toMatchObject({ headSha: 'abc1234def', channel: 'D0DM', ts: '111.222', value: { key: 'pr:n1:12' } });
    expect(JSON.stringify(view)).toContain('src/a.ts');
  });

  it('a PR with merge conflicts: the dialog says why and offers no Merge — the fleet fixes its own, others are told what to do', async () => {
    m.openView.mockResolvedValue({ ok: true, data: { view: { id: 'V1' } } });
    m.mergerRefusal.mockResolvedValue(null);
    m.updateView.mockResolvedValue({ ok: true });
    const app = await buildApp();
    const shown = async (over: { worker?: string | null; mergeable?: boolean | null }) => {
      m.updateView.mockClear();
      m.prSummary.mockResolvedValue({ ...summary, mergeable: false, waits: 'Merge conflict', ...over });
      await app.inject(signed(clicked(SLACK_ACTION.merge, PR)));
      await vi.waitFor(() => expect(m.updateView).toHaveBeenCalled());
      return m.updateView.mock.calls[0][1] as { callback_id?: string; submit?: unknown; private_metadata?: string };
    };
    // The fleet is still on it (fleetGaveUpOnConflict: null — no conflict blocker, or a fix run going): today's note, no submit.
    m.fleetGaveUpOnConflict.mockResolvedValue(null);
    const fleet = await shown({ worker: 'w-1' });
    expect(m.fleetGaveUpOnConflict).toHaveBeenCalledWith('m1', 'n1', 12);
    expect(fleet.submit).toBeUndefined();
    expect(fleet.callback_id).toBeUndefined();
    expect(fleet.private_metadata).toBeUndefined();
    expect(JSON.stringify(fleet)).toContain('PR #12 has merge conflicts with its base');
    expect(JSON.stringify(fleet)).toContain('The fleet resolves them by itself');
    // Outside the fleet the gave-up check does not count: the fleet does not push to other people's branches.
    m.fleetGaveUpOnConflict.mockResolvedValue({ fleetId: 'f1' });
    const outside = await shown({ worker: null });
    expect(outside.submit).toBeUndefined();
    expect(JSON.stringify(outside)).toContain('Resolve the conflicts on the branch, or close the PR.');
    expect(JSON.stringify(outside)).not.toContain('fleet');
    // Still computing (null): the dialog opens as before; a submit may say "try again".
    const computing = await shown({ mergeable: null });
    expect(computing.callback_id).toBe(SLACK_MERGE_VIEW);
  });

  describe('Withdraw note: a PR on hold for a note to the agent', () => {
    const message = 'Changes were requested from the fleet (note by Dan, 2026-12-10 11:11 UTC) — wait for its new commit, or withdraw the note (on the ticket card, or here)';
    const hold = { code: 'NOTE_PENDING', message, noteIds: ['c-1'] };
    const ctx = JSON.stringify({ value: PR, channel: 'D0DM', ts: '111.222', headSha: 'abc1234def', noteIds: ['c-1'] });
    const submit = () => signed({ type: 'view_submission', user: { id: 'U0SLACK1' }, view: { id: 'V9', callback_id: SLACK_WITHDRAW_NOTE_VIEW, private_metadata: ctx } });

    beforeEach(() => {
      m.updateView.mockResolvedValue({ ok: true });
      m.getPermission.mockResolvedValue('edit');
      m.openNotesByNode.mockResolvedValue(new Map([['n1', [
        { id: 'c-1', by: 'Dan', at: '2026-12-10T11:11:00.000Z' },
        { id: 'c-2', by: 'Ann', at: '2026-12-10T11:20:00.000Z' },
      ]]]));
    });

    it('the dialog shows the note, how the hold ends, and offers Withdraw note instead of Merge to an editor', async () => {
      m.openView.mockResolvedValue({ ok: true, data: { view: { id: 'V1' } } });
      m.mergerRefusal.mockResolvedValue(null);
      m.prSummary.mockResolvedValue({ ...summary, worker: 'w-1', waits: "Waiting on the fleet's fixes", hold });
      const app = await buildApp();
      await app.inject(signed(clicked(SLACK_ACTION.merge, PR)));
      await vi.waitFor(() => expect(m.updateView).toHaveBeenCalled());
      const view = m.updateView.mock.calls[0][1] as { callback_id: string; submit: { text: string }; private_metadata: string };
      expect(view.callback_id).toBe(SLACK_WITHDRAW_NOTE_VIEW);
      expect(view.submit.text).toBe('Withdraw note');
      const text = JSON.stringify(view);
      expect(text).toContain("PR #12 can't be merged now. Changes were requested from the fleet (note by Dan, 2026-12-10 11:11 UTC).");
      expect(text).toContain('Or withdraw the note (on the ticket card, or here)');
      // The notes it showed travel with the dialog: the submit withdraws only these.
      expect(JSON.parse(view.private_metadata)).toMatchObject({ channel: 'D0DM', ts: '111.222', value: { key: 'pr:n1:12' }, noteIds: ['c-1'] });
      expect(m.mergePr).not.toHaveBeenCalled();
    });

    it('the submit withdraws the holding notes as the person; the dialog and the DM say who — the hold is over', async () => {
      m.prSummary.mockResolvedValue({ ...summary, worker: 'w-1', waits: "Waiting on the fleet's fixes", hold });
      m.withdrawFleetNote.mockResolvedValue({ id: 'c-1', nodeId: 'n1', withdrawnAt: new Date(), withdrawnBy: 'u1' });
      const app = await buildApp();
      const res = await app.inject(submit());
      const ack = res.json() as { response_action: string; view: unknown };
      expect(ack.response_action).toBe('update');
      expect(JSON.stringify(ack.view)).toContain('Withdrawing the note on PR #12');
      await vi.waitFor(() => expect(m.updateMessage).toHaveBeenCalled());
      // The same withdrawal as the card's: the same service, as the linked person.
      expect(m.withdrawFleetNote).toHaveBeenCalledWith('m1', 'n1', 'c-1', 'u1');
      expect(m.broadcast).toHaveBeenCalledWith('m1', expect.objectContaining({ type: 'comment:updated', nodeId: 'n1' }));
      expect(m.updateView.mock.calls[0][0]).toBe('V9');
      expect(JSON.stringify(m.updateView.mock.calls[0][1])).toContain('✅ Dan withdrew the note to the agent on PR #12 — it can be merged again');
      expect(m.markResolved).toHaveBeenCalledWith('u1', 'pr:n1:12');
      expect(JSON.stringify(m.updateMessage.mock.calls[0][2])).toContain('Dan withdrew the note to the agent on PR #12');
      expect(m.mergePr).not.toHaveBeenCalled();

      // The hold is over: the next "Review…" opens the normal merge dialog.
      m.updateView.mockClear();
      m.openView.mockResolvedValue({ ok: true, data: { view: { id: 'V2' } } });
      m.mergerRefusal.mockResolvedValue(null);
      m.prSummary.mockResolvedValue({ ...summary, hold: null });
      await app.inject(signed(clicked(SLACK_ACTION.merge, PR)));
      await vi.waitFor(() => expect(m.updateView).toHaveBeenCalled());
      expect((m.updateView.mock.calls[0][1] as { callback_id: string }).callback_id).toBe(SLACK_MERGE_VIEW);
    });

    it('a note added after the dialog opened is kept: only the shown note is withdrawn, and the dialog says who holds it now', async () => {
      m.prSummary.mockResolvedValue({ ...summary, worker: 'w-1', waits: "Waiting on the fleet's fixes", hold: { ...hold, noteIds: ['c-1', 'c-2'] } });
      m.withdrawFleetNote.mockResolvedValue({ id: 'c-1', nodeId: 'n1', withdrawnAt: new Date(), withdrawnBy: 'u1' });
      const app = await buildApp();
      await app.inject(submit());
      await vi.waitFor(() => expect(m.updateView).toHaveBeenCalled());
      expect(m.withdrawFleetNote).toHaveBeenCalledTimes(1);
      expect(m.withdrawFleetNote).toHaveBeenCalledWith('m1', 'n1', 'c-1', 'u1');
      const said = JSON.stringify(m.updateView.mock.calls[0][1]);
      expect(said).toContain('Dan withdrew the note to the agent on PR #12');
      expect(said).toContain('a newer note by Ann holds it now');
      // Still on hold: the DM stays open.
      expect(m.markResolved).not.toHaveBeenCalled();
      expect(m.updateMessage).not.toHaveBeenCalled();
    });

    it('the shown note no longer holds, a newer one does: nothing withdrawn', async () => {
      m.prSummary.mockResolvedValue({ ...summary, worker: 'w-1', waits: "Waiting on the fleet's fixes", hold: { ...hold, noteIds: ['c-2'] } });
      const app = await buildApp();
      await app.inject(submit());
      await vi.waitFor(() => expect(m.updateView).toHaveBeenCalled());
      expect(JSON.stringify(m.updateView.mock.calls[0][1])).toContain('Nothing withdrawn: the note you saw no longer holds PR #12 — a newer note by Ann holds it now');
      expect(m.withdrawFleetNote).not.toHaveBeenCalled();
    });

    it('a person without edit: nothing withdrawn', async () => {
      m.getPermission.mockResolvedValue('view');
      const app = await buildApp();
      await app.inject(submit());
      await vi.waitFor(() => expect(m.updateView).toHaveBeenCalled());
      expect(JSON.stringify(m.updateView.mock.calls[0][1])).toContain('Nothing withdrawn: edit access');
      expect(m.withdrawFleetNote).not.toHaveBeenCalled();
      expect(m.updateMessage).not.toHaveBeenCalled();
    });

    it('no longer on hold (the fleet pushed since): nothing withdrawn', async () => {
      m.prSummary.mockResolvedValue({ ...summary, hold: null });
      const app = await buildApp();
      await app.inject(submit());
      await vi.waitFor(() => expect(m.updateView).toHaveBeenCalled());
      expect(JSON.stringify(m.updateView.mock.calls[0][1])).toContain('is no longer on hold for a note');
      expect(m.withdrawFleetNote).not.toHaveBeenCalled();
    });
  });

  describe('Send back to the fleet: a conflicted fleet PR the fleet gave up on', () => {
    const ctx = JSON.stringify({ value: PR, channel: 'D0DM', ts: '111.222', headSha: 'abc1234def' });
    const submit = () => signed({ type: 'view_submission', user: { id: 'U0SLACK1' }, view: { id: 'V9', callback_id: SLACK_SEND_BACK_VIEW, private_metadata: ctx } });
    const BLOCKER = { fleetId: 'f1', mapId: 'm1', askId: 'blocker-n1' };

    beforeEach(() => {
      m.updateView.mockResolvedValue({ ok: true });
      m.fleetGaveUpOnConflict.mockResolvedValue({ fleetId: 'f1' });
      m.resolveFleetAnswer.mockResolvedValue(BLOCKER);
      m.fleetInbox.mockResolvedValue({ items: [{ ask: { id: 'blocker-n1' }, mapId: 'm1', status: 'open' }] });
    });

    it('the dialog says the fleet gave up and offers "Send back to the fleet" instead of Merge', async () => {
      m.openView.mockResolvedValue({ ok: true, data: { view: { id: 'V1' } } });
      m.mergerRefusal.mockResolvedValue(null);
      m.prSummary.mockResolvedValue({ ...summary, worker: 'w-1', mergeable: false, waits: 'Merge conflict' });
      const app = await buildApp();
      await app.inject(signed(clicked(SLACK_ACTION.merge, PR)));
      await vi.waitFor(() => expect(m.updateView).toHaveBeenCalled());
      const view = m.updateView.mock.calls[0][1] as { callback_id: string; submit: { text: string }; private_metadata: string };
      expect(view.callback_id).toBe(SLACK_SEND_BACK_VIEW);
      expect(view.submit.text).toBe('Send back to the fleet');
      expect(JSON.stringify(view)).toContain('The fleet gave up on resolving the conflicts');
      expect(JSON.parse(view.private_metadata)).toMatchObject({ channel: 'D0DM', ts: '111.222', value: { key: 'pr:n1:12' } });
    });

    it('the submit answers the blocker "Fleet can fix it" as the person, the dialog says sent back, the DM is edited without buttons', async () => {
      const app = await buildApp();
      const res = await app.inject(submit());
      const ack = res.json() as { response_action: string; view: unknown };
      expect(ack.response_action).toBe('update');
      expect(JSON.stringify(ack.view)).toContain('Sending PR #12 back to the fleet');
      await vi.waitFor(() => expect(m.updateMessage).toHaveBeenCalled());
      // The same answer as the blocker's own button: the same service, the same person checks.
      expect(m.resolveFleetAnswer).toHaveBeenCalledWith('u1', 'f1', 'blocker-n1', 'm1');
      expect(m.answerAsk).toHaveBeenCalledWith(BLOCKER, { action: 'answered', decision: 'Fleet can fix it', by: 'Dan' }, 'u1');
      expect(m.announceAnswer).toHaveBeenCalledWith(BLOCKER, expect.anything());
      expect(m.markResolved).toHaveBeenCalledWith('u1', 'pr:n1:12');
      expect(m.updateView.mock.calls[0][0]).toBe('V9');
      expect(JSON.stringify(m.updateView.mock.calls[0][1])).toContain('✅ Sent back to the fleet — a new message comes once the fixed PR can be merged');
      const dm = m.updateMessage.mock.calls[0][2] as { text: string; blocks: Array<{ type: string }> };
      expect(dm.text).toBe('Dan sent PR #12 back to the fleet (merge conflict) — MindBlown: Payments');
      expect(dm.blocks.some((b) => b.type === 'actions')).toBe(false);
      expect(m.postEphemeral).not.toHaveBeenCalled();
    });

    it('someone not allowed is refused with the reason, nothing written, the row not taken', async () => {
      m.resolveFleetAnswer.mockResolvedValue({ status: 403, code: 'FORBIDDEN', message: "Edit access to the ask's map required" });
      const app = await buildApp();
      await app.inject(submit());
      await vi.waitFor(() => expect(m.updateView).toHaveBeenCalledTimes(1));
      expect(JSON.stringify(m.updateView.mock.calls[0][1])).toContain("Nothing sent: Edit access to the ask's map required");
      expect(m.answerAsk).not.toHaveBeenCalled();
      expect(m.markResolved).not.toHaveBeenCalled();
      expect(m.updateMessage).not.toHaveBeenCalled();
    });

    it('an unlinked Slack account is told so; nothing is checked or written', async () => {
      m.linkedPerson.mockResolvedValue(null);
      const app = await buildApp();
      await app.inject(submit());
      await vi.waitFor(() => expect(m.updateView).toHaveBeenCalledTimes(1));
      expect(JSON.stringify(m.updateView.mock.calls[0][1])).toContain("isn't linked");
      expect(m.answerAsk).not.toHaveBeenCalled();
    });

    it('the fleet took it up again since the dialog opened: nothing sent', async () => {
      m.fleetGaveUpOnConflict.mockResolvedValue(null);
      const app = await buildApp();
      await app.inject(submit());
      await vi.waitFor(() => expect(m.updateView).toHaveBeenCalledTimes(1));
      expect(JSON.stringify(m.updateView.mock.calls[0][1])).toContain('Nothing sent: the fleet is on PR #12 again');
      expect(m.answerAsk).not.toHaveBeenCalled();
      expect(m.markResolved).not.toHaveBeenCalled();
    });

    it('a blocker answered elsewhere in the meantime: refused, the row opened again, the DM as it was', async () => {
      m.fleetInbox.mockResolvedValue({ items: [] });
      const app = await buildApp();
      await app.inject(submit());
      await vi.waitFor(() => expect(m.updateView).toHaveBeenCalledTimes(1));
      expect(JSON.stringify(m.updateView.mock.calls[0][1])).toContain('Nothing sent: This question is no longer open');
      expect(m.reopenItem).toHaveBeenCalledWith('u1', 'pr:n1:12');
      expect(m.updateMessage).not.toHaveBeenCalled();
    });
  });

  it('someone not allowed to merge sees why in the dialog, and the PR is not read', async () => {
    m.openView.mockResolvedValue({ ok: true, data: { view: { id: 'V1' } } });
    m.mergerRefusal.mockResolvedValue({ code: 'FORBIDDEN', message: "Only people on the map's trusted list may merge its PRs." });
    const app = await buildApp();
    await app.inject(signed(clicked(SLACK_ACTION.merge, PR)));
    await vi.waitFor(() => expect(m.updateView).toHaveBeenCalled());
    expect(JSON.stringify(m.updateView.mock.calls[0][1])).toContain('trusted list');
    expect(m.prSummary).not.toHaveBeenCalled();
  });

  it('Merge in the dialog keeps it open as the progress view: "Merging…" at once, then "Merged" and the DM edited', async () => {
    const ctx = JSON.stringify({ value: PR, channel: 'D0DM', ts: '111.222', headSha: 'abc1234def' });
    m.updateView.mockResolvedValue({ ok: true });
    m.mergePr.mockResolvedValueOnce({ merged: true, repo: 'o/r', number: 12, url: 'u', method: 'squash', mergeCommitSha: 's', nodeStatus: 'done', landedOnDefault: true });
    const app = await buildApp();
    const res = await app.inject(signed({ type: 'view_submission', user: { id: 'U0SLACK1' }, view: { id: 'V9', callback_id: SLACK_MERGE_VIEW, private_metadata: ctx } }));
    const ack = res.json() as { response_action: string; view: { submit?: unknown } };
    expect(ack.response_action).toBe('update');
    expect(JSON.stringify(ack.view)).toContain('Merging PR #12');
    expect(ack.view.submit).toBeUndefined();
    await settled();
    expect(m.mergePr).toHaveBeenCalledWith('u1', 'm1', 'n1', { expectedHeadSha: 'abc1234def' });
    expect(m.updateView.mock.calls[0][0]).toBe('V9');
    expect(JSON.stringify(m.updateView.mock.calls[0][1])).toContain('Merged PR #12');
    expect(m.updateMessage.mock.calls[0][2]).toMatchObject({ text: 'Dan merged PR #12 — MindBlown: Payments' });
    expect(m.forgetSlackPrReads).toHaveBeenCalledWith('u1');
    expect(m.postEphemeral).not.toHaveBeenCalled();
  });

  it('a refused merge says why in the dialog and reopens the row; the DM stays as it was', async () => {
    const ctx = JSON.stringify({ value: PR, channel: 'D0DM', ts: '111.222', headSha: 'abc1234def' });
    m.updateView.mockResolvedValue({ ok: true });
    m.mergePr.mockResolvedValueOnce({ merged: false, code: 'HEAD_MOVED', message: "PR #12's head moved since you looked." });
    const app = await buildApp();
    await app.inject(signed({ type: 'view_submission', user: { id: 'U0SLACK1' }, view: { id: 'V9', callback_id: SLACK_MERGE_VIEW, private_metadata: ctx } }));
    await vi.waitFor(() => expect(m.updateView).toHaveBeenCalled());
    expect(m.updateView.mock.calls[0][0]).toBe('V9');
    expect(JSON.stringify(m.updateView.mock.calls[0][1])).toContain("Not merged: PR #12's head moved since you looked.");
    expect(m.reopenItem).toHaveBeenCalledWith('u1', 'pr:n1:12');
    expect(m.updateMessage).not.toHaveBeenCalled();
    expect(m.postEphemeral).not.toHaveBeenCalled();
  });

  it('when the dialog is gone (closed: not_found), the outcome comes as an ephemeral instead', async () => {
    const ctx = JSON.stringify({ value: PR, channel: 'D0DM', ts: '111.222', headSha: 'abc1234def' });
    m.updateView.mockResolvedValue({ ok: false, error: 'not_found' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    m.mergePr.mockResolvedValueOnce({ merged: false, code: 'HEAD_MOVED', message: "PR #12's head moved since you looked." });
    const app = await buildApp();
    await app.inject(signed({ type: 'view_submission', user: { id: 'U0SLACK1' }, view: { id: 'V9', callback_id: SLACK_MERGE_VIEW, private_metadata: ctx } }));
    await vi.waitFor(() => expect(m.postEphemeral).toHaveBeenCalled());
    expect(m.postEphemeral).toHaveBeenCalledWith('D0DM', 'U0SLACK1', "Not merged: PR #12's head moved since you looked.");
    expect(m.reopenItem).toHaveBeenCalledWith('u1', 'pr:n1:12');
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('CI still running: the dialog\'s submit says "Merge when CI passes" and the dialog carries it', async () => {
    m.openView.mockResolvedValue({ ok: true, data: { view: { id: 'V1' } } });
    m.mergerRefusal.mockResolvedValue(null);
    m.updateView.mockResolvedValue({ ok: true });
    m.prSummary.mockResolvedValue({ ...summary, ci: 'pending', checks: [{ name: 'check', state: 'pending', url: null }] });
    const app = await buildApp();
    await app.inject(signed(clicked(SLACK_ACTION.merge, PR)));
    await vi.waitFor(() => expect(m.updateView).toHaveBeenCalled());
    const view = m.updateView.mock.calls[0][1] as { submit: { text: string }; private_metadata: string };
    expect(view.submit.text).toBe('Merge when CI passes');
    expect(JSON.parse(view.private_metadata)).toMatchObject({ headSha: 'abc1234def', whenCiPasses: true });
    // Green CI (the first test) keeps plain "Merge"; red CI too — that submit is refused as before.
    m.updateView.mockClear();
    m.prSummary.mockResolvedValue({ ...summary, ci: 'failure', checks: [{ name: 'check', state: 'failure', url: null }] });
    await app.inject(signed(clicked(SLACK_ACTION.merge, PR)));
    await vi.waitFor(() => expect(m.updateView).toHaveBeenCalled());
    const red = m.updateView.mock.calls[0][1] as { submit: { text: string }; private_metadata: string };
    expect(red.submit.text).toBe('Merge');
    expect(JSON.parse(red.private_metadata).whenCiPasses).toBeUndefined();
  });

  it('"Merge when CI passes" submitted: approved, the dialog says so, the DM says who approved when — no buttons — and the approval knows the DM', async () => {
    const ctx = JSON.stringify({ value: PR, channel: 'D0DM', ts: '111.222', headSha: 'abc1234def', whenCiPasses: true });
    m.updateView.mockResolvedValue({ ok: true });
    m.setApprovalSlack.mockResolvedValue(true);
    m.mergePr.mockResolvedValueOnce({
      merged: false, approved: true, repo: 'o/r', number: 12, url: 'u', headSha: 'abc1234def',
      approvedAt: '2026-12-09T08:30:00.000Z', expiresAt: '2026-12-10T08:30:00.000Z',
    });
    const app = await buildApp();
    const res = await app.inject(signed({ type: 'view_submission', user: { id: 'U0SLACK1' }, view: { id: 'V9', callback_id: SLACK_MERGE_VIEW, private_metadata: ctx } }));
    expect(JSON.stringify((res.json() as { view: unknown }).view)).toContain('Approving PR #12');
    await settled();
    expect(m.mergePr).toHaveBeenCalledWith('u1', 'm1', 'n1', { expectedHeadSha: 'abc1234def', whenCiPasses: true });
    expect(JSON.stringify(m.updateView.mock.calls[0][1])).toContain('✅ Approved — PR #12 merges when CI passes');
    const dm = m.updateMessage.mock.calls[0][2] as { text: string; blocks: Array<{ type: string; text?: { text: string } }> };
    expect(dm.text).toBe('Dan approved PR #12 at 08:30 UTC — merges when CI passes — MindBlown: Payments');
    expect(dm.blocks[0].text?.text).toContain(`<!date^${Date.parse('2026-12-09T08:30:00.000Z') / 1000}^{time}|08:30 UTC>`);
    expect(dm.blocks.some((b) => b.type === 'actions')).toBe(false);
    await vi.waitFor(() => expect(m.setApprovalSlack).toHaveBeenCalledWith('n1', 'abc1234def', { channel: 'D0DM', ts: '111.222', summary: 'MindBlown: Payments' }));
    // Recorded: the run that carries it out rewrites the DM from here; nothing more now.
    expect(m.endedLine).not.toHaveBeenCalled();
    expect(m.updateMessage).toHaveBeenCalledTimes(1);
    expect(m.reopenItem).not.toHaveBeenCalled();
    expect(m.postEphemeral).not.toHaveBeenCalled();
  });

  it('"Merge when CI passes" carried out by a webhook before the DM was recorded: the DM ends on the merged line, not "approved"', async () => {
    const ctx = JSON.stringify({ value: PR, channel: 'D0DM', ts: '111.222', headSha: 'abc1234def', whenCiPasses: true });
    m.updateView.mockResolvedValue({ ok: true });
    // The approval row is gone by the time the DM is recorded: the check_suite run merged it with no DM to edit.
    m.setApprovalSlack.mockResolvedValue(false);
    m.endedLine.mockResolvedValue('Dan merged PR #12 (approved 08:30 UTC, merged when CI passed)');
    m.mergePr.mockResolvedValueOnce({
      merged: false, approved: true, repo: 'o/r', number: 12, url: 'u', headSha: 'abc1234def',
      approvedAt: '2026-12-09T08:30:00.000Z', expiresAt: '2026-12-10T08:30:00.000Z',
    });
    const app = await buildApp();
    await app.inject(signed({ type: 'view_submission', user: { id: 'U0SLACK1' }, view: { id: 'V9', callback_id: SLACK_MERGE_VIEW, private_metadata: ctx } }));
    await vi.waitFor(() => expect(m.updateMessage).toHaveBeenCalledTimes(2));
    expect(m.endedLine).toHaveBeenCalledWith({ mapId: 'm1', prNumber: 12, headSha: 'abc1234def', userId: 'u1', approvedAt: new Date('2026-12-09T08:30:00.000Z') });
    // "approved" first, then — as the last word — merged.
    expect((m.updateMessage.mock.calls[0][2] as { text: string }).text).toMatch(/^Dan approved PR #12/);
    expect((m.updateMessage.mock.calls[1][2] as { text: string }).text).toBe('Dan merged PR #12 (approved 08:30 UTC, merged when CI passed) — MindBlown: Payments');
  });

  it('an early exit (already handled) shows in the dialog too', async () => {
    const ctx = JSON.stringify({ value: PR, channel: 'D0DM', ts: '111.222', headSha: 'abc1234def' });
    m.updateView.mockResolvedValue({ ok: true });
    m.markResolved.mockResolvedValue(false);
    const app = await buildApp();
    await app.inject(signed({ type: 'view_submission', user: { id: 'U0SLACK1' }, view: { id: 'V9', callback_id: SLACK_MERGE_VIEW, private_metadata: ctx } }));
    await vi.waitFor(() => expect(m.updateView).toHaveBeenCalled());
    expect(JSON.stringify(m.updateView.mock.calls[0][1])).toContain('Already handled');
    expect(m.mergePr).not.toHaveBeenCalled();
    expect(m.postEphemeral).not.toHaveBeenCalled();
  });
});

describe('Mark deployed from a DM (#713)', () => {
  const DEPLOY: SlackActionValue = { key: 'deploy:mark:m1', ref: { kind: 'deploy', mapId: 'm1' } };

  it('marks the map deployed as the person, says who and how many reporters were asked, refreshes the map', async () => {
    m.getPermission.mockResolvedValue('admin');
    m.markDeployed.mockResolvedValue({ result: { asked: [{ nodeId: 'n1', issue: 'o/r#1' }, { nodeId: 'n2', issue: 'o/r#2' }], notLanded: [], failed: [] }, check: { kind: 'none' } });
    const app = await buildApp();
    await app.inject(signed(clicked(SLACK_ACTION.deployed, DEPLOY)));
    await settled();
    expect(m.markDeployed).toHaveBeenCalledWith('m1');
    expect(m.updateMessage.mock.calls[0][2]).toMatchObject({ text: 'Dan marked it deployed · 2 reporters asked to check — MindBlown: Payments' });
    expect(m.broadcast).toHaveBeenCalledWith('m1', { type: 'asks:updated', kind: 'reporter-check' });
  });

  it('without edit on the map nothing is marked', async () => {
    m.getPermission.mockResolvedValue('view');
    const app = await buildApp();
    await app.inject(signed(clicked(SLACK_ACTION.deployed, DEPLOY)));
    await settled();
    expect(m.markDeployed).not.toHaveBeenCalled();
    expect(m.postEphemeral.mock.calls[0][2]).toMatch(/Edit access/);
  });

  it('while what is live is unknown (the probe failed): refused, the DM row opened again, nobody asked', async () => {
    m.getPermission.mockResolvedValue('admin');
    m.markDeployed.mockResolvedValue({ unknown: 'Not marked deployed: what is live on this map is not known (the deploy probe failed: HTTP 502).' });
    const app = await buildApp();
    await app.inject(signed(clicked(SLACK_ACTION.deployed, DEPLOY)));
    await settled();
    expect(m.postEphemeral.mock.calls[0][2]).toMatch(/^Nothing written: Not marked deployed: .*the deploy probe failed/);
    expect(m.reopenItem).toHaveBeenCalled();
    expect(m.updateMessage).not.toHaveBeenCalled();
    expect(m.broadcast).not.toHaveBeenCalled();
  });
});

describe('Check again in the merge dialog', () => {
  const PR: SlackActionValue = { key: 'pr:n1:12', ref: { kind: 'pr', mapId: 'm1', nodeId: 'n1', number: 12 } };
  const green = {
    mapId: 'm1', nodeId: 'n1', ticket: 'Payments', forge: 'github', repo: 'o/r', number: 12, url: 'https://github.com/o/r/pull/12',
    title: 'Retry expired cards', author: 'bot', worker: null, base: 'main', head: 'fix/x', headSha: 'abc1234def', state: 'open', draft: false,
    mergeable: true, ci: 'success', checks: [{ name: 'check', state: 'success', url: null }], reviews: [], waits: 'Needs a human merge',
    files: [{ path: 'src/a.ts', additions: 3, deletions: 1 }], filesTotal: 1, additions: 3, deletions: 1, readAt: '',
  };
  type View = { callback_id?: string; submit?: { text: string }; blocks: Array<{ type: string; elements?: Array<{ action_id?: string; value?: string; text?: unknown }> }> };
  const checkButton = (view: View) => view.blocks.flatMap((b) => (b.type === 'actions' ? b.elements ?? [] : [])).find((e) => e.action_id === SLACK_ACTION.mergeCheck);
  /** A click on the dialog's Check again: Slack sends the view, not a channel or message. */
  const checkAgain = (value: string) =>
    signed({ type: 'block_actions', user: { id: 'U0SLACK1' }, container: { type: 'view', view_id: 'V9' }, view: { id: 'V9' }, actions: [{ action_id: SLACK_ACTION.mergeCheck, value }] });

  beforeEach(() => {
    m.updateView.mockResolvedValue({ ok: true });
    m.mergerRefusal.mockResolvedValue(null);
  });

  it('turns a CI-running note into the Merge dialog, in place, once CI is green', async () => {
    // The refused merge: CI still ran, and the dialog said so — with Check again.
    const ctx = JSON.stringify({ value: PR, channel: 'D0DM', ts: '111.222', headSha: 'abc1234def' });
    m.mergePr.mockResolvedValueOnce({ merged: false, code: 'CI_PENDING', message: 'CI is still running on PR #12.' });
    const app = await buildApp();
    await app.inject(signed({ type: 'view_submission', user: { id: 'U0SLACK1' }, view: { id: 'V9', callback_id: SLACK_MERGE_VIEW, private_metadata: ctx } }));
    await vi.waitFor(() => expect(m.updateView).toHaveBeenCalled());
    const note = m.updateView.mock.calls[0][1] as View;
    expect(JSON.stringify(note)).toContain('Not merged: CI is still running on PR #12.');
    expect(note.submit).toBeUndefined();
    const button = checkButton(note)!;
    expect(button).toBeDefined();
    // CI went green since: Check again re-reads the PR and offers Merge in the same dialog.
    m.updateView.mockClear();
    m.prSummary.mockResolvedValue(green);
    const res = await app.inject(checkAgain(button.value!));
    expect(res.statusCode).toBe(200);
    await vi.waitFor(() => expect(m.updateView).toHaveBeenCalled());
    expect(m.linkedPerson).toHaveBeenCalledWith('U0SLACK1');
    expect(m.mergerRefusal).toHaveBeenCalledWith('u1', 'm1');
    expect(m.prSummary).toHaveBeenCalledWith('m1', 'n1');
    expect(m.updateView.mock.calls[0][0]).toBe('V9');
    const view = m.updateView.mock.calls[0][1] as View & { private_metadata: string };
    expect(view.callback_id).toBe(SLACK_MERGE_VIEW);
    expect(view.submit?.text).toBe('Merge');
    expect(JSON.parse(view.private_metadata)).toMatchObject({ headSha: 'abc1234def', channel: 'D0DM', ts: '111.222', value: { key: 'pr:n1:12' } });
    expect(m.openView).not.toHaveBeenCalled();
    expect(m.mergePr).toHaveBeenCalledTimes(1);
  });

  it('keeps the note with "Checked … — still …" when nothing changed, and a click within 10 s answers "Just checked" without reading the PR', async () => {
    m.openView.mockResolvedValue({ ok: true, data: { view: { id: 'V9' } } });
    m.prSummary.mockResolvedValue({ ...green, mergeable: false, waits: 'Merge conflict' });
    const app = await buildApp();
    // Opened: the conflict note, with Check again.
    await app.inject(signed(clicked(SLACK_ACTION.merge, PR)));
    await vi.waitFor(() => expect(m.updateView).toHaveBeenCalled());
    const button = checkButton(m.updateView.mock.calls[0][1] as View)!;
    expect(button).toBeDefined();
    expect(JSON.stringify(m.updateView.mock.calls[0][1])).not.toContain('Checked');
    // Right after opening: debounced — the opening was the last read.
    m.updateView.mockClear();
    await app.inject(checkAgain(button.value!));
    await vi.waitFor(() => expect(m.updateView).toHaveBeenCalled());
    expect(JSON.stringify(m.updateView.mock.calls[0][1])).toContain('Just checked');
    expect(m.prSummary).toHaveBeenCalledTimes(1);
    // Past the debounce: read again — still conflicted, the note again with when it was checked.
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 11_000);
    m.updateView.mockClear();
    await app.inject(checkAgain(button.value!));
    await vi.waitFor(() => expect(m.updateView).toHaveBeenCalled());
    expect(m.prSummary).toHaveBeenCalledTimes(2);
    const again = JSON.stringify(m.updateView.mock.calls[0][1]);
    expect(m.updateView.mock.calls[0][0]).toBe('V9');
    expect(again).toContain('PR #12 has merge conflicts');
    expect(again).toMatch(/Checked <!date\^\d+\^\{time\}\|\d\d:\d\d UTC> — still in conflict with its base\./);
    expect(checkButton(m.updateView.mock.calls[0][1] as View)).toBeDefined();
    // And a second click at once: "Just checked", no forge call.
    m.updateView.mockClear();
    await app.inject(checkAgain(button.value!));
    await vi.waitFor(() => expect(m.updateView).toHaveBeenCalled());
    expect(JSON.stringify(m.updateView.mock.calls[0][1])).toContain('Just checked');
    expect(JSON.stringify(m.updateView.mock.calls[0][1])).toContain('PR #12 has merge conflicts');
    expect(m.prSummary).toHaveBeenCalledTimes(2);
    clock.mockRestore();
  });

  it('the same person checks as opening it: someone who may not merge sees why, the PR is not read', async () => {
    m.mergerRefusal.mockResolvedValue({ code: 'FORBIDDEN', message: "Only people on the map's trusted list may merge its PRs." });
    const app = await buildApp();
    await app.inject(checkAgain(JSON.stringify({ value: PR, channel: 'D0DM', ts: '111.222' })));
    await vi.waitFor(() => expect(m.updateView).toHaveBeenCalled());
    expect(JSON.stringify(m.updateView.mock.calls[0][1])).toContain('trusted list');
    expect(m.prSummary).not.toHaveBeenCalled();
  });
});

describe('Check again on a question', () => {
  const row = (over: Record<string, unknown> = {}) => ({
    ask: { id: 'q1', question: 'Stripe or Adyen?', answerer: 'Dan', options: ['Stripe', 'Adyen'], hint: 'decision', unblocks: { node_id: 'n1', node_title: 'Payments' } },
    mapId: 'm1', status: 'open', firstSeenAt: '2026-12-08T08:00:00.000Z', ...over,
  });
  const MOOT = { verdict: 'moot', recommendation: null, reason: 'The PR that settles it was merged.', evidence: [], checkedAt: '2026-12-10T08:00:00.000Z', checkedBy: 'AI check (Claude)', stale: null };
  type Msg = { text: string; blocks: Array<{ type: string; elements?: Array<{ action_id?: string; text?: string }> }> };
  const lastMessage = () => m.updateMessage.mock.calls.at(-1)![2] as Msg;
  const contextText = (msg: Msg) => msg.blocks.filter((b) => b.type === 'context').map((b) => b.elements?.map((e) => e.text).join(' ')).join('\n');

  beforeEach(() => {
    m.fleetInbox.mockResolvedValue({ items: [row()] });
    m.getFleet.mockResolvedValue({ id: 'f1', name: 'Navy' });
    m.listFleetMaps.mockResolvedValue([{ id: 'm1', name: 'MindBlown', archivedAt: null }]);
    m.getMapAiPolicy.mockResolvedValue('any');
  });

  it('a question answered elsewhere: the message is closed with who answered, and its ledger row with it', async () => {
    m.fleetInbox.mockResolvedValue({ items: [] });
    m.getAsk.mockResolvedValue({ ...row(), status: 'answered', answeredBy: 'Ann', answer: { action: 'answered', decision: 'Stripe' } });
    const app = await buildApp();
    await app.inject(signed(clicked(SLACK_ACTION.check, ASK)));
    await settled();
    expect(m.resolveFleetAnswer).toHaveBeenCalledWith('u1', 'f1', 'q1', 'm1');
    expect(m.markResolved).toHaveBeenCalledWith('u1', 'ask:m1:q1');
    expect(m.updateMessage).toHaveBeenCalledWith('D0DM', '111.222', expect.objectContaining({ text: 'Ann answered: Stripe — MindBlown: Payments' }));
    expect(m.checkAskObsoleteNow).not.toHaveBeenCalled();
    expect(m.answerAsk).not.toHaveBeenCalled();
  });

  it('a question gone (its blocker cleared, no row): "No longer waiting on you", as the round says', async () => {
    m.fleetInbox.mockResolvedValue({ items: [] });
    m.getAsk.mockResolvedValue(null);
    const app = await buildApp();
    await app.inject(signed(clicked(SLACK_ACTION.check, ASK)));
    await settled();
    expect(m.markResolved).toHaveBeenCalledWith('u1', 'ask:m1:q1');
    expect(lastMessage().text).toBe('No longer waiting on you: MindBlown: Payments');
    expect(JSON.stringify(lastMessage())).not.toContain('"actions"');
  });

  it('an open question gets the AI check now, and its message the badge and "Checked … — still open", buttons kept; nothing written', async () => {
    m.checkAskObsoleteNow.mockResolvedValue({ read: 'asked', check: MOOT });
    const app = await buildApp();
    await app.inject(signed(clicked(SLACK_ACTION.check, ASK)));
    await settled();
    expect(m.checkAskObsoleteNow).toHaveBeenCalledWith({ id: 'f1', name: 'Navy' }, expect.objectContaining({ mapId: 'm1', ask: expect.objectContaining({ id: 'q1' }) }), 'MindBlown', expect.any(Date));
    const msg = lastMessage();
    expect(m.updateMessage.mock.calls.at(-1)!.slice(0, 2)).toEqual(['D0DM', '111.222']);
    expect(contextText(msg)).toContain('⚠ Probably obsolete: The PR that settles it was merged.');
    expect(contextText(msg)).toMatch(/Checked <!date\^\d+\^\{time\}\|\d\d:\d\d UTC> — still open/);
    const ids = msg.blocks.find((b) => b.type === 'actions')!.elements!.map((e) => e.action_id);
    expect(ids).toEqual(expect.arrayContaining([SLACK_ACTION.answer, SLACK_ACTION.later, SLACK_ACTION.obsolete, SLACK_ACTION.check]));
    expect(m.markResolved).not.toHaveBeenCalled();
    expect(m.answerAsk).not.toHaveBeenCalled();
    expect(m.postEphemeral).not.toHaveBeenCalled();
  });

  it('at most one AI read per ask per 15 minutes: a sooner click checks only the open state, and says so', async () => {
    m.checkAskObsoleteNow.mockResolvedValue({ read: 'asked', check: null });
    const app = await buildApp();
    await app.inject(signed(clicked(SLACK_ACTION.check, ASK)));
    await settled();
    expect(m.checkAskObsoleteNow).toHaveBeenCalledTimes(1);
    expect(contextText(lastMessage())).not.toContain('Probably obsolete');
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 10 * 60 * 1000);
    m.updateMessage.mockClear();
    await app.inject(signed(clicked(SLACK_ACTION.check, ASK)));
    await settled();
    expect(m.fleetInbox).toHaveBeenCalledTimes(2);
    expect(m.checkAskObsoleteNow).toHaveBeenCalledTimes(1);
    expect(contextText(lastMessage())).toMatch(/still open \(the AI checked it at <!date\^\d+\^\{time\}\|\d\d:\d\d UTC> — again after <!date\^\d+\^\{time\}\|\d\d:\d\d UTC>\)/);
    expect(contextText(lastMessage())).not.toContain('&lt;');
    // Past the 15 minutes: read again.
    clock.mockReturnValue(now + 16 * 60 * 1000);
    m.updateMessage.mockClear();
    await app.inject(signed(clicked(SLACK_ACTION.check, ASK)));
    await settled();
    expect(m.checkAskObsoleteNow).toHaveBeenCalledTimes(2);
    clock.mockRestore();
  });

  it("the map's AI policy none: only the state check — no AI read, no badge", async () => {
    m.getMapAiPolicy.mockResolvedValue('none');
    const app = await buildApp();
    await app.inject(signed(clicked(SLACK_ACTION.check, ASK)));
    await settled();
    expect(m.getMapAiPolicy).toHaveBeenCalledWith('m1');
    expect(m.checkAskObsoleteNow).not.toHaveBeenCalled();
    const ctx = contextText(lastMessage());
    expect(ctx).toContain('still open');
    expect(ctx).not.toContain('Probably obsolete');
  });

  it('someone who may not answer it: told why, nothing checked or edited', async () => {
    m.resolveFleetAnswer.mockResolvedValue({ status: 403, code: 'FORBIDDEN', message: "Edit access to the ask's map required" });
    const app = await buildApp();
    await app.inject(signed(clicked(SLACK_ACTION.check, ASK)));
    await settled();
    expect(m.postEphemeral).toHaveBeenCalledWith('D0DM', 'U0SLACK1', expect.stringMatching(/Edit access/));
    expect(m.fleetInbox).not.toHaveBeenCalled();
    expect(m.updateMessage).not.toHaveBeenCalled();
  });
});
