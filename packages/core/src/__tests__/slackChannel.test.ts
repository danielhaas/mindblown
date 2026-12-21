import { describe, it, expect } from 'vitest';
import { slackChannelPost, slackDigestMessage, slackEventLine, slackTicketOf, slackTicketState } from '../slackChannel.js';
import { decodeSlackAction, SLACK_ACTION } from '../slack.js';
import { slackChannelName, slackChannelOfTarget, validateSlackChannelId, type WebhookPayload } from '../webhooks.js';

const FE = 'https://mb.example';
const ctx = { mapName: 'Navy & Co', fleetId: 'f1', frontendUrl: FE, interactive: true, subscriptionId: 'w1' };
const payload = (event: WebhookPayload['event'], data: Record<string, unknown>): WebhookPayload => ({
  id: 'p1', event, occurredAt: '2026-11-30T10:00:00Z', workspaceId: 'ws', mapId: 'm1', data,
});

describe('Slack channel target', () => {
  it('a stored target names its channel; ids are checked', () => {
    expect(slackChannelOfTarget('slack:C0123ABCD')).toBe('C0123ABCD');
    expect(slackChannelOfTarget('https://x.example')).toBeNull();
    expect(validateSlackChannelId('C0123ABCD')).toBeNull();
    expect(validateSlackChannelId('G0123ABCD')).toBeNull();
    expect(validateSlackChannelId('#general')).not.toBeNull();
    expect(validateSlackChannelId('U0123ABCD')).not.toBeNull();
  });
  it('a channel name, with or without #; IDs and junk are not names', () => {
    expect(slackChannelName('#mb_lokesupport')).toBe('mb_lokesupport');
    expect(slackChannelName(' team-ops.eu ')).toBe('team-ops.eu');
    expect(slackChannelName('C0123ABCD')).toBeNull();
    expect(slackChannelName('#')).toBeNull();
    expect(slackChannelName('two words')).toBeNull();
    expect(slackChannelName(42)).toBeNull();
  });
});

describe('slackChannelPost', () => {
  it('a question: its own message, named for the answerer, buttons carrying the subscription', () => {
    const p = slackChannelPost(
      payload('node.question', { askId: 'q1', question: 'Stripe or <Adyen>?', options: ['Stripe', 'Adyen'], answerer: 'Rita', title: 'Payments', node: { id: 'n1', text: 'Payments' } }),
      ctx,
    );
    expect(p.key).toBe('ask:m1:q1');
    expect(p.line).toBeNull();
    expect(p.summary).toBe('Navy & Co: Payments');
    expect(p.message.text).toContain('Question for Rita');
    const section = (p.message.blocks[0] as { text: { text: string } }).text.text;
    expect(section).toContain('Stripe or &lt;Adyen&gt;?');
    expect(section).toContain(`${FE}/?map=m1&node=n1`);
    const buttons = (p.message.blocks[1] as { elements: Array<{ action_id: string; value: string }> }).elements;
    expect(buttons.map((b) => b.action_id)).toEqual(['mb_ask_option_0', 'mb_ask_option_1', SLACK_ACTION.answer, SLACK_ACTION.later, SLACK_ACTION.obsolete, SLACK_ACTION.check]);
    expect(decodeSlackAction(buttons[0].value)).toEqual({
      key: 'ask:m1:q1', ref: { kind: 'ask', fleetId: 'f1', mapId: 'm1', askId: 'q1' }, decision: 'Stripe', sub: 'w1',
    });
  });

  it('a question whose answerer is in the channel @-mentions their linked Slack account (#855)', () => {
    const data = { askId: 'q1', question: 'Stripe?', options: [], answerer: 'Rita', title: 'Payments', node: { id: 'n1', text: 'Payments' } };
    const p = slackChannelPost(payload('node.question', data), { ...ctx, mention: ['U012AB3CD'] });
    expect(p.message.text).toContain('Question for <@U012AB3CD>');
    expect(p.message.text).not.toContain('Rita');
    expect((p.message.blocks[0] as { text: { text: string } }).text.text).toMatch(/^\*Question for <@U012AB3CD>\* · Navy &amp; Co/);
    // Not linked / not in the channel: the name, as before; a malformed id is never put into mrkdwn.
    expect(slackChannelPost(payload('node.question', data), { ...ctx, mention: [] }).message.text).toContain('Question for Rita');
    expect(slackChannelPost(payload('node.question', data), { ...ctx, mention: ['<!channel>'] }).message.text).toContain('Question for Rita');
  });

  it('a ticket waiting for approval: its own message with Approve / Reject at the proposed revision, for the channel', () => {
    const data = {
      node: { id: 'n7', text: 'Export <CSV>' }, revision: 3, description: 'Users want a CSV export.', reportedBy: null,
      proposedAt: '2026-11-30T09:00:00Z', merge: 'pr-only',
    };
    const p = slackChannelPost(payload('ticket.proposed', data), ctx);
    expect(p.key).toBe('approval:m1:n7');
    expect(p.line).toBeNull();
    expect(p.summary).toBe('Navy & Co: Export <CSV>');
    expect(p.message.text).toContain('Ticket waiting for approval:');
    expect(p.message.text).not.toContain('your approval');
    const section = (p.message.blocks[0] as { text: { text: string } }).text.text;
    expect(section).toContain('*Export &lt;CSV&gt;*');
    expect(section).toContain('>Users want a CSV export.');
    const buttons = (p.message.blocks[1] as { elements: Array<{ action_id: string; value: string; confirm?: unknown }> }).elements;
    expect(buttons.map((b) => b.action_id)).toEqual([SLACK_ACTION.approve, SLACK_ACTION.reject]);
    expect(buttons.every((b) => b.confirm)).toBe(true);
    expect(decodeSlackAction(buttons[0].value)).toEqual({
      key: 'approval:m1:n7', ref: { kind: 'approval', mapId: 'm1', nodeId: 'n7', revision: 3 }, sub: 'w1',
    });
    // Approvals need no fleet; without a signing secret: no buttons.
    expect(slackChannelPost(payload('ticket.proposed', data), { ...ctx, fleetId: null }).message.blocks).toHaveLength(2);
    expect(slackChannelPost(payload('ticket.proposed', data), { ...ctx, interactive: false }).message.blocks).toHaveLength(1);
    expect(slackEventLine(payload('ticket.proposed', data), ctx)).toContain('Waiting for approval:');
  });

  it('a question on a map without a fleet, or without a signing secret: no buttons', () => {
    const data = { askId: 'q1', question: 'Q?', options: ['a'], answerer: 'Dan' };
    expect(slackChannelPost(payload('node.question', data), { ...ctx, fleetId: null }).message.blocks).toHaveLength(1);
    expect(slackChannelPost(payload('node.question', data), { ...ctx, interactive: false }).message.blocks).toHaveLength(1);
  });

  it('other events: one line with a link to the node, mergeable into a digest', () => {
    const node = { id: 'n1', text: 'Fix <login>' };
    expect(slackEventLine(payload('node.done', { node }), ctx)).toBe(`✅ Done: <${FE}/?map=m1&node=n1|Fix &lt;login&gt;>`);
    expect(slackEventLine(payload('node.blocked', { node, reason: 'waiting on legal' }), ctx)).toContain('⛔ Blocked:');
    expect(slackEventLine(payload('queue.empty', {}), ctx)).toBe('📭 Nothing left to pick up on Navy &amp; Co');
    expect(
      slackEventLine(payload('fleet.waiting_on_human', { fleetName: 'claudia', person: 'Dan', decisions: 2, steps: 0, prs: 1, approvals: 0 }), ctx),
    ).toBe('⏳ Fleet claudia stands idle, waiting on Dan: 2 decisions, 1 PR to merge');
    const p = slackChannelPost(payload('node.done', { node }), ctx);
    expect(p.key).toBeNull();
    expect(p.line).toContain('Done:');
    expect(p.message.text).toBe('✅ Done: Fix &lt;login&gt;');
  });

  it('a digest lists every line under one header', () => {
    const m = slackDigestMessage(['a', 'b', 'c']);
    expect(m.text).toBe('3 updates from MindBlown');
    expect((m.blocks[1] as { text: { text: string } }).text.text).toBe('a\nb\nc');
  });
});

describe('one thread per ticket', () => {
  const node = { id: 'n1', text: 'Fix <refund>' };
  const state = (event: string, data: Record<string, unknown>) => slackTicketState(event, data, 'm1', { frontendUrl: FE });

  it('events of a ticket belong to its thread; queue, fleet and ping events do not', () => {
    expect(slackTicketOf(payload('node.claimed', { node }))).toEqual({ nodeId: 'n1' });
    expect(slackTicketOf(payload('node.question', { askId: 'a', node: null }))).toBeNull();
    expect(slackTicketOf(payload('ticket.proposed', { node }))).toEqual({ nodeId: 'n1' });
    expect(slackTicketOf(payload('queue.empty', {}))).toBeNull();
    expect(slackTicketOf(payload('fleet.waiting_on_human', { node }))).toBeNull();
    expect(slackTicketOf(payload('ping', {}))).toBeNull();
  });

  it('the state line: in progress → blocked / waiting on a person → PR open → merged → done', () => {
    const link = `<${FE}/?map=m1&node=n1|Fix &lt;refund&gt;>`;
    expect(state('node.claimed', { node })).toEqual({ line: `▶️ ${link} — in progress`, final: false });
    expect(state('node.blocked', { node, reason: 'x' }).line).toBe(`⛔ ${link} — blocked`);
    expect(state('node.question', { node }).line).toBe(`❓ ${link} — waiting on a person`);
    expect(state('ticket.proposed', { node }).line).toBe(`🗳️ ${link} — waiting for approval`);
    const pr = (st: string) => ({ node: { ...node, claimedBySession: 's', pr: { number: 742, state: st, url: 'u' } } });
    expect(state('refresh', pr('open')).line).toBe(`🔀 ${link} — PR #742 open`);
    expect(state('refresh', pr('merged')).line).toBe(`🔀 ${link} — PR #742 merged`);
    expect(state('refresh', pr('closed')).line).toBe(`▶️ ${link} — in progress`);
    expect(state('node.done', { node, status: 'done' })).toEqual({ line: `✅ ${link} — done`, final: true });
    expect(state('node.status_changed', { node, status: 'shipped', category: 'done' }).final).toBe(true);
    expect(state('node.status_changed', { node, status: 'review', category: 'in_progress' }).line).toBe(`• ${link} — review`);
  });
});
