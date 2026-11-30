import { describe, it, expect } from 'vitest';
import { slackChannelPost, slackDigestMessage, slackEventLine } from '../slackChannel.js';
import { decodeSlackAction, SLACK_ACTION } from '../slack.js';
import { slackChannelOfTarget, validateSlackChannelId, type WebhookPayload } from '../webhooks.js';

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
    expect(buttons.map((b) => b.action_id)).toEqual(['mb_ask_option_0', 'mb_ask_option_1', SLACK_ACTION.answer, SLACK_ACTION.later]);
    expect(decodeSlackAction(buttons[0].value)).toEqual({
      key: 'ask:m1:q1', ref: { kind: 'ask', fleetId: 'f1', mapId: 'm1', askId: 'q1' }, decision: 'Stripe', sub: 'w1',
    });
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
