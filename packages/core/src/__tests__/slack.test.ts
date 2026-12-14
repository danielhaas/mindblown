import { describe, it, expect } from 'vitest';
import type { AskRow } from '../asks.js';
import type { PendingApproval } from '../approval.js';
import {
  askSlackItems,
  approvalSlackItems,
  decodeSlackAction,
  parseSlackAnswerContext,
  planSlackRound,
  SLACK_ACTION,
  SLACK_ANSWER_VIEW,
  slackAnswerView,
  slackCheckAgainBlocks,
  slackDoneMessage,
  slackItemMessage,
  slackResolvedMessage,
  validateSlackCode,
  validateSlackUserId,
  type SlackItem,
  type SlackSentRow,
} from '../slack.js';

const FE = 'https://mb.example';
const ASK_REF = { kind: 'ask' as const, fleetId: 'f1', mapId: 'm1', askId: 'q1' };

function row(id: string, over: Partial<AskRow['ask']> = {}, rowOver: Partial<AskRow> = {}): AskRow {
  return {
    ask: {
      id,
      ticket: null,
      requirement: null,
      title: `Ticket ${id}`,
      url: null,
      sources: ['x'],
      question: `Question ${id}?`,
      question_author: null,
      options: [],
      answerer: 'Dan',
      hint: 'decision',
      priority: null,
      milestone: null,
      needs_version: false,
      idle_hours: null,
      unblocks: { node_id: null, node_title: null, node_status: null, claimed_by: null, worker: null, pr: null, pr_state: null },
      moot: false,
      ...over,
    },
    mapId: 'm1',
    status: 'open',
    pushedAt: '2026-11-30T00:00:00Z',
    firstSeenAt: '2026-11-29T10:00:00Z',
    answer: null,
    answeredBy: null,
    answeredAt: null,
    writes: [],
    workerPending: false,
    ...rowOver,
  };
}

const maps = new Map([['m1', 'Navy'], ['m2', 'Roadmap']]);
const fleet = { id: 'f1', name: 'claudia' };

describe('askSlackItems', () => {
  it('keeps open real questions filed under the person, case-insensitively', () => {
    const items = askSlackItems(
      [
        row('a1'),
        row('a2', { answerer: 'dan' }),
        row('a3', { answerer: 'Rita' }),
        row('a4', { hint: 'already-decided' }),
        row('a5', {}, { status: 'answered' }),
        row('a6', {}, { mapId: 'hidden' }),
      ],
      maps,
      fleet,
      'Dan',
      FE,
    );
    expect(items.map((i) => i.key)).toEqual(['ask:m1:a1', 'ask:m1:a2']);
    expect(items[0]).toMatchObject({ kind: 'ask', mapId: 'm1', groupName: 'Navy', url: `${FE}/?map=m1&view=fleet` });
  });

  it('keys a fleet-level ask by the fleet, so one ask id on two maps stays two items', () => {
    const items = askSlackItems([row('a1', {}, { mapId: null }), row('a1', {}, { mapId: 'm2' })], maps, fleet, 'Dan', FE);
    expect(items.map((i) => i.key)).toEqual(['ask:fleet:f1:a1', 'ask:m2:a1']);
    expect(items[0].groupName).toBe('claudia');
  });

  it("a fleet-level ask's own URL is used only when it cannot break the Slack link", () => {
    const urls = askSlackItems(
      [
        row('a1', { url: 'https://github.com/o/r/issues/1' }, { mapId: null }),
        row('a2', { url: 'https://x.example/a|evil' }, { mapId: null }),
        row('a3', { url: 'javascript:alert(1)' }, { mapId: null }),
      ],
      maps,
      fleet,
      'Dan',
      FE,
    ).map((i) => i.url);
    expect(urls).toEqual(['https://github.com/o/r/issues/1', `${FE}/`, `${FE}/`]);
  });
});

describe('approvalSlackItems', () => {
  const p = (nodeId: string, mapId: string, canApprove: boolean) =>
    ({ nodeId, mapId, title: `T ${nodeId}`, description: 'Body', revision: 4, canApprove, approval: { at: '2026-11-30T08:00:00Z' } }) as unknown as PendingApproval;

  it('only tickets the person may approve, on live maps', () => {
    const items = approvalSlackItems([p('n1', 'm1', true), p('n2', 'm1', false), p('n3', 'gone', true)], maps, FE);
    expect(items.map((i) => i.key)).toEqual(['approval:n1']);
    expect(items[0]).toMatchObject({
      kind: 'approval',
      groupName: 'Navy',
      since: '2026-11-30T08:00:00Z',
      detail: 'Body',
      ref: { kind: 'approval', mapId: 'm1', nodeId: 'n1', revision: 4 },
    });
  });
});

describe('planSlackRound', () => {
  const item = (key: string, mapId: string | null, since: string | null = null): SlackItem => ({
    key, kind: 'ask', ref: { kind: 'ask', fleetId: 'f1', mapId, askId: key }, mapId, groupName: 'Navy', question: 'Q?', title: null, options: [], since, url: FE,
  });
  const sent = (key: string, resolvedAt: string | null = null, channel: string | null = 'D1'): SlackSentRow => ({
    key, channel, ts: channel ? '1.2' : null, summary: key, resolvedAt,
  });

  it('posts new items oldest first, skips ones already DMd', () => {
    const plan = planSlackRound(
      [item('b', 'm1', '2026-11-30T10:00:00Z'), item('a', 'm1', '2026-11-29T10:00:00Z'), item('c', 'm1')],
      [sent('c')],
      [],
    );
    expect(plan.post.map((i) => i.key)).toEqual(['a', 'b']);
    expect(plan.resolve).toEqual([]);
  });

  it('re-posts an item that re-opened after it was resolved', () => {
    expect(planSlackRound([item('a', 'm1')], [sent('a', '2026-11-30T00:00:00Z')], []).post.map((i) => i.key)).toEqual(['a']);
  });

  it('resolves live rows whose item is gone — seeded rows too', () => {
    const plan = planSlackRound([item('a', 'm1')], [sent('a'), sent('gone'), sent('seeded', null, null), sent('old', '2026-11-01T00:00:00Z')], []);
    expect(plan.resolve.map((r) => r.key)).toEqual(['gone', 'seeded']);
  });

  it('a muted map: not posted, and its earlier DM is not resolved', () => {
    const plan = planSlackRound([item('a', 'm1'), item('b', 'm2')], [sent('a')], ['m1']);
    expect(plan.post.map((i) => i.key)).toEqual(['b']);
    expect(plan.resolve).toEqual([]);
  });

  it('caps posts per round and counts the rest', () => {
    const plan = planSlackRound(['a', 'b', 'c'].map((k) => item(k, 'm1')), [], [], 2);
    expect(plan.post.map((i) => i.key)).toEqual(['a', 'b']);
    expect(plan.deferred).toBe(1);
  });
});

describe('messages', () => {
  it('escapes Slack markup in user text', () => {
    const m = slackItemMessage({
      key: 'k', kind: 'ask', ref: ASK_REF, mapId: 'm1', groupName: 'A & B', question: 'Use <b>?', title: 'x > y', options: ['yes', 'no'], since: null, url: FE,
    });
    expect(m.blocks).toHaveLength(1);
    const text = (m.blocks[0] as { text: { text: string } }).text.text;
    expect(text).toContain('A &amp; B');
    expect(text).toContain('Use &lt;b&gt;?');
    expect(text).toContain('x &gt; y');
    expect(text).toContain('Options: yes · no');
    expect(text).toContain(`<${FE}|Open in MindBlown>`);
  });

  const askItem: SlackItem = {
    key: 'ask:m1:q1', kind: 'ask', ref: ASK_REF, mapId: 'm1', groupName: 'Navy', question: 'Stripe or Adyen?', title: 'Payments',
    options: ['Stripe', 'Adyen'], since: null, url: FE,
  };
  type Btn = { action_id: string; value: string; text: { text: string }; confirm?: unknown };
  const buttons = (m: { blocks: unknown[] }): Btn[] => (m.blocks[1] as { elements: Btn[] }).elements;

  it('interactive ask: a button per option, then Answer… and Later; options not repeated as text', () => {
    const m = slackItemMessage(askItem, { interactive: true });
    const b = buttons(m);
    expect(b.map((x) => x.action_id)).toEqual(['mb_ask_option_0', 'mb_ask_option_1', SLACK_ACTION.answer, SLACK_ACTION.later, SLACK_ACTION.obsolete, SLACK_ACTION.check]);
    expect(decodeSlackAction(b[1].value)).toEqual({ key: 'ask:m1:q1', ref: ASK_REF, decision: 'Adyen' });
    expect(decodeSlackAction(b[2].value)).toEqual({ key: 'ask:m1:q1', ref: ASK_REF });
    expect((m.blocks[0] as { text: { text: string } }).text.text).not.toContain('Options:');
  });

  it('a step row is headed "Step for you" / "Step for X", a question row "Question for you" / "Question for X" (#853)', () => {
    const [step, question] = askSlackItems(
      [row('step-n1', { hint: 'ops-task', question: 'Next step: Restore test', options: ['Done', 'Fleet can do it'] }), row('question-n2')],
      maps,
      fleet,
      'Dan',
      FE,
    );
    expect(step.step).toBe(true);
    expect(question.step).toBeUndefined();
    const head = (m: { text: string }) => m.text.split(':')[0];
    expect(head(slackItemMessage(step))).toBe('Step for you');
    expect(head(slackItemMessage(step, { channel: { sub: 'c', answerer: 'Rita' } }))).toBe('Step for Rita');
    expect(head(slackItemMessage(question))).toBe('Question for you');
    expect(head(slackItemMessage(question, { channel: { sub: 'c', answerer: 'Rita' } }))).toBe('Question for Rita');
    // The step's answers are its buttons: Done / Fleet can do it.
    expect(buttons(slackItemMessage(step, { interactive: true })).slice(0, 2).map((x) => x.text.text)).toEqual(['Done', 'Fleet can do it']);
  });

  it('a question with no options still has Answer… and Later', () => {
    const ids = buttons(slackItemMessage({ ...askItem, options: [] }, { interactive: true })).map((x) => x.action_id);
    expect(ids.slice(0, 2)).toEqual([SLACK_ACTION.answer, SLACK_ACTION.later]);
  });

  it('every question with buttons gets Check again, after Obsolete — in a DM and in a channel; it carries the item, no decision', () => {
    const dm = buttons(slackItemMessage({ ...askItem, options: [] }, { interactive: true }));
    expect(dm.map((x) => x.text.text)).toEqual(['Answer…', 'Later', 'Obsolete', 'Check again']);
    expect(decodeSlackAction(dm[3].value)).toEqual({ key: 'ask:m1:q1', ref: ASK_REF });
    const ch = buttons(slackItemMessage(askItem, { interactive: true, channel: { sub: 'sub-1', answerer: 'Dan' } }));
    const check = ch.find((x) => x.action_id === SLACK_ACTION.check)!;
    expect(check.text.text).toBe('Check again');
    expect(check.confirm).toBeUndefined();
    expect(decodeSlackAction(check.value)).toEqual({ key: 'ask:m1:q1', ref: ASK_REF, sub: 'sub-1' });
    // Not on approvals, PRs or deploys: they have their own ways.
    const approval = slackItemMessage(
      { ...askItem, key: 'approval:n1', kind: 'approval', ref: { kind: 'approval', mapId: 'm1', nodeId: 'n1', revision: 1 }, options: [] },
      { interactive: true },
    );
    expect(JSON.stringify(approval)).not.toContain(SLACK_ACTION.check);
  });

  it('the merge dialog\'s Check again carries the dialog\'s DM, and an optional "Checked" line', () => {
    const ctx = { value: { key: 'pr:n1:12', ref: { kind: 'pr' as const, mapId: 'm1', nodeId: 'n1', number: 12 } }, channel: 'D1', ts: '1.2' };
    const [actions, line] = slackCheckAgainBlocks(ctx, 'Checked 12:00 — still in conflict.') as Array<{ type: string; elements: Array<{ action_id?: string; value?: string; text: string | { text: string } }> }>;
    expect(actions.elements[0].action_id).toBe(SLACK_ACTION.mergeCheck);
    expect(parseSlackAnswerContext(actions.elements[0].value)).toEqual(ctx);
    expect(line.type).toBe('context');
    expect(slackCheckAgainBlocks(ctx)).toHaveLength(1);
  });

  it('interactive approval: Approve / Reject with a confirm, carrying the revision shown; ticket text quoted', () => {
    const item: SlackItem = {
      key: 'approval:n1', kind: 'approval', ref: { kind: 'approval', mapId: 'm1', nodeId: 'n1', revision: 7 }, detail: 'Line 1\nLine 2',
      mapId: 'm1', groupName: 'Navy', question: 'Approve this ticket?', title: 'Fix', options: [], since: null, url: FE,
    };
    const m = slackItemMessage(item, { interactive: true });
    const b = buttons(m);
    expect(b.map((x) => x.action_id)).toEqual([SLACK_ACTION.approve, SLACK_ACTION.reject]);
    expect(b.every((x) => x.confirm)).toBe(true);
    expect(decodeSlackAction(b[0].value)?.ref).toEqual({ kind: 'approval', mapId: 'm1', nodeId: 'n1', revision: 7 });
    expect((m.blocks[0] as { text: { text: string } }).text.text).toContain('>Line 1\n>Line 2');
  });

  it('long option labels are cut to Slack\'s 75 characters; the value keeps the whole answer', () => {
    const long = 'x'.repeat(120);
    const b = buttons(slackItemMessage({ ...askItem, options: [long] }, { interactive: true }));
    expect(b[0].text.text.length).toBeLessThanOrEqual(75);
    expect(decodeSlackAction(b[0].value)?.decision).toBe(long);
  });

  it('options that do not all fit as buttons are also listed as text', () => {
    const six = ['a', 'b', 'c', 'd', 'e', 'f'];
    const m = slackItemMessage({ ...askItem, options: six }, { interactive: true });
    expect(buttons(m).filter((x) => x.action_id.startsWith(SLACK_ACTION.option))).toHaveLength(5);
    expect((m.blocks[0] as { text: { text: string } }).text.text).toContain('Options: a · b · c · d · e · f');
  });

  it('an approval whose text was cut says so in the Approve confirm', () => {
    const long = approvalSlackItems(
      [{ nodeId: 'n1', mapId: 'm1', title: 'T', description: 'x'.repeat(600), revision: 1, canApprove: true, approval: { at: null } } as unknown as PendingApproval],
      new Map([['m1', 'Navy']]),
      FE,
    )[0];
    expect(long.detailCut).toBe(true);
    expect(long.detail!.length).toBeLessThanOrEqual(500);
    const approve = buttons(slackItemMessage(long, { interactive: true }))[0] as Btn & { confirm: { text: { text: string } } };
    expect(approve.confirm.text.text).toMatch(/only the start/);
  });

  it('decodeSlackAction refuses anything malformed', () => {
    expect(decodeSlackAction('not json')).toBeNull();
    expect(decodeSlackAction(JSON.stringify({ key: 'k', ref: { kind: 'ask', fleetId: 'f' } }))).toBeNull();
    expect(decodeSlackAction(JSON.stringify({ key: 'k', ref: { kind: 'approval', mapId: 'm', nodeId: 'n', revision: '3' } }))).toBeNull();
    expect(decodeSlackAction(JSON.stringify({ key: 'k', ref: { kind: 'nope' } }))).toBeNull();
    expect(decodeSlackAction(42)).toBeNull();
  });

  it('the Answer… modal round-trips its context', () => {
    const view = slackAnswerView({ value: { key: 'k', ref: ASK_REF }, channel: 'D1', ts: '1.2' }, 'Navy: Payments');
    expect(view.callback_id).toBe(SLACK_ANSWER_VIEW);
    expect(parseSlackAnswerContext(view.private_metadata)).toEqual({ value: { key: 'k', ref: ASK_REF }, channel: 'D1', ts: '1.2' });
    expect(parseSlackAnswerContext('{"channel":"D1"}')).toBeNull();
  });

  it('done message names who did what', () => {
    expect(slackDoneMessage('Navy: Payments', 'Dan answered: Stripe').text).toBe('Dan answered: Stripe — Navy: Payments');
  });

  it('resolved message strikes the summary', () => {
    expect(slackResolvedMessage('Navy: T').text).toBe('No longer waiting on you: Navy: T');
    // A long question still fits Slack's 3000-character context element (msg_too_long otherwise).
    const long = slackResolvedMessage('x'.repeat(5200)) as { text: string; blocks: Array<{ elements: Array<{ text: string }> }> };
    expect(long.blocks[0].elements[0].text.length).toBeLessThanOrEqual(3000);
    expect(long.text.length).toBeLessThanOrEqual(3000);
  });
});

describe('validation', () => {
  it('Slack member ids', () => {
    expect(validateSlackUserId('U012AB3CD')).toBeNull();
    expect(validateSlackUserId('W012AB3CD')).toBeNull();
    expect(validateSlackUserId('u012ab3cd')).not.toBeNull();
    expect(validateSlackUserId('@dan')).not.toBeNull();
    expect(validateSlackUserId(42)).not.toBeNull();
  });

  it('six-digit codes', () => {
    expect(validateSlackCode('012345')).toBeNull();
    expect(validateSlackCode('12345')).not.toBeNull();
    expect(validateSlackCode(123456)).not.toBeNull();
  });
});

import { foldBlockerAsksIntoPrs, slackDmWorthyAsk, askSlackItems as askItems2, prSlackItems as prItems, slackItemMessage as itemMessage, decodeSlackAction as decodeAction, encodeSlackAction as encodeAction, slackMergeView, slackOffersWhenCiPasses, slackTime, parseSlackMergeContext, slackSendBackView, slackWithdrawNoteView, SLACK_SEND_BACK_VIEW, SLACK_ACTION as ACTION } from '../slack.js';
import type { PrWaiting, PrSummary } from '../prMerge.js';

describe('PRs waiting on a person (#711)', () => {
  const waiting = (over: Partial<PrWaiting> = {}): PrWaiting => ({
    mapId: 'm1', mapName: 'Navy', nodeId: 'n1', ticket: 'Payments', repo: 'o/r', number: 12, url: 'https://github.com/o/r/pull/12',
    title: 'Retry expired cards', ci: 'success', waits: 'Needs a human merge', since: '2026-11-30T08:00:00Z', ...over,
  });
  const maps = new Map([['m1', 'Navy']]);

  it('one item per PR on a map in the list; Review & merge only where a merge can go through', () => {
    const [ok, red] = prItems([waiting(), waiting({ nodeId: 'n2', number: 13, waits: 'CI red', ci: 'failure' }), waiting({ mapId: 'other' })], maps, 'https://mb');
    expect(red.key).toBe('pr:n2:13:fix');
    expect(ok).toMatchObject({ key: 'pr:n1:12:merge', kind: 'pr', ref: { kind: 'pr', mapId: 'm1', nodeId: 'n1', number: 12 }, mergeable: true, title: 'Retry expired cards', detail: 'Ticket: Payments' });
    expect(red.mergeable).toBe(false);
    const actions = (m: { blocks: unknown[] }) => JSON.stringify(m.blocks.find((b) => (b as { type: string }).type === 'actions') ?? null);
    expect(actions(itemMessage(ok, { interactive: true }))).toContain(ACTION.merge);
    expect(actions(itemMessage(ok, { interactive: true }))).toContain('https://github.com/o/r/pull/12');
    expect(actions(itemMessage(red, { interactive: true }))).not.toContain(ACTION.merge);
    expect(itemMessage(ok, { interactive: true }).text).toBe('PR waiting for you: Navy: Retry expired cards');
    expect(decodeAction(encodeAction({ key: ok.key, ref: ok.ref }))).toEqual({ key: 'pr:n1:12:merge', ref: ok.ref });
  });

  it('a PR with a merge conflict: no Review & merge, but Review… — the dialog says who resolves it, or offers "Send back to the fleet"', () => {
    const [conflict, red] = prItems([waiting({ waits: 'Merge conflict' }), waiting({ nodeId: 'n2', number: 13, waits: 'CI red', ci: 'failure' })], maps, 'https://mb');
    expect(conflict).toMatchObject({ key: 'pr:n1:12:fix', mergeable: false, conflict: true, question: 'PR o/r#12 — Merge conflict · CI green' });
    const actions = (m: { blocks: unknown[] }) => (m.blocks.find((b) => (b as { type: string }).type === 'actions') as { elements: Array<{ action_id: string; text: { text: string }; style?: string }> }).elements;
    const msg = itemMessage(conflict, { interactive: true });
    expect(JSON.stringify(msg.blocks)).not.toContain('Review & merge');
    expect(JSON.stringify(msg.blocks)).toContain('Merge conflict');
    const review = actions(msg).find((e) => e.action_id === ACTION.merge)!;
    expect(review.text.text).toBe('Review…');
    expect(review.style).toBeUndefined();
    // CI red has no such button: the blocker's own answer carries it.
    expect(red.conflict).toBeUndefined();
    expect(JSON.stringify(actions(itemMessage(red, { interactive: true })))).not.toContain(ACTION.merge);
  });

  it('a PR on hold for a note to the agent: Review… — its dialog offers Withdraw note', () => {
    const message = 'Changes were requested from the fleet (note by Dan, 2026-12-10 11:11 UTC) — wait for its new commit, or withdraw the note (on the ticket card, or here)';
    const [held] = prItems([waiting({ waits: "Waiting on the fleet's fixes", hold: { code: 'NOTE_PENDING', message } })], maps, 'https://mb');
    expect(held).toMatchObject({ mergeable: false, held: true });
    const msg = itemMessage(held, { interactive: true });
    expect(JSON.stringify(msg.blocks)).not.toContain('Review & merge');
    expect(JSON.stringify(msg.blocks)).toContain('Review…');
  });

  it('the send-back dialog: the fleet gave up, submit "Send back to the fleet", the merge dialog\'s context', () => {
    const ctx = { value: { key: 'pr:n1:12:fix', ref: { kind: 'pr' as const, mapId: 'm1', nodeId: 'n1', number: 12 } }, channel: 'D1', ts: '1.2', headSha: 'abc' };
    const view = slackSendBackView(ctx, { number: 12, base: 'main' }) as { callback_id: string; submit: { text: string }; private_metadata: string };
    expect(view.callback_id).toBe(SLACK_SEND_BACK_VIEW);
    expect(view.submit.text).toBe('Send back to the fleet');
    expect(JSON.stringify(view)).toContain('The fleet gave up on resolving the conflicts');
    expect(JSON.stringify(view)).toContain('PR #12 has merge conflicts with its base `main`');
    expect(parseSlackMergeContext(view.private_metadata)).toEqual(ctx);
  });

  it('a PR closing several tickets is one DM listing them; one not mergeable holds the button (#752)', () => {
    const items = prItems([waiting(), waiting({ nodeId: 'n2', ticket: 'Refunds' }), waiting({ nodeId: 'n3', ticket: 'Invoices', waits: 'CI red', ci: 'failure' })], maps, 'https://mb');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ key: 'pr:o/r#12:fix', mergeable: false, nodeIds: ['n1', 'n2', 'n3'], ref: { nodeId: 'n3' } });
    expect(items[0].detail).toContain('Tickets: Payments; Refunds; Invoices');
    const two = prItems([waiting(), waiting({ nodeId: 'n2', ticket: 'Refunds' })], maps, 'https://mb');
    expect(two).toMatchObject([{ key: 'pr:o/r#12:merge', mergeable: true, title: 'Retry expired cards' }]);
    // No repo known (a fleet row without a forge context): per ticket, as before.
    expect(prItems([waiting({ repo: '' }), waiting({ repo: '', nodeId: 'n2' })], maps, 'https://mb').map((i) => i.key)).toEqual(['pr:n1:12:merge', 'pr:n2:12:merge']);
    // Tickets on two maps: one DM per map (mute and the link follow the map).
    expect(prItems([waiting(), waiting({ nodeId: 'n2', mapId: 'm2' })], new Map([['m1', 'Navy'], ['m2', 'Roadmap']]), 'https://mb').map((i) => [i.key, i.mapId])).toEqual([['pr:n1:12:merge', 'm1'], ['pr:n2:12:merge', 'm2']]);
  });

  it('the merge dialog shows head, checks and files, and carries the head it showed', () => {
    const pr = {
      repo: 'o/r', number: 12, url: 'https://github.com/o/r/pull/12', title: 'Fix <script>', author: null, base: 'main', head: 'fix/x', headSha: 'abc1234def',
      draft: false, mergeable: true, checks: [{ name: 'test', state: 'failure', url: null }], files: [{ path: 'a.ts', additions: 1, deletions: 0 }], filesTotal: 1, additions: 1, deletions: 0,
    } as unknown as PrSummary;
    const ctx = { value: { key: 'pr:n1:12', ref: { kind: 'pr' as const, mapId: 'm1', nodeId: 'n1', number: 12 } }, channel: 'D1', ts: '1.2', headSha: 'abc1234def' };
    const view = slackMergeView(ctx, pr);
    const text = JSON.stringify(view);
    expect(text).toContain('abc1234');
    expect(text).toContain('❌ test');
    expect(text).toContain('Fix &lt;script&gt;');
    expect(parseSlackMergeContext((view as { private_metadata: string }).private_metadata)).toEqual(ctx);
  });
});

describe('"Merge when CI passes" in Slack', () => {
  const ctx = { value: { key: 'pr:n1:12', ref: { kind: 'pr' as const, mapId: 'm1', nodeId: 'n1', number: 12 } }, channel: 'D1', ts: '1.2', headSha: 'abc1234def' };
  const pr = {
    repo: 'o/r', number: 12, url: 'https://x', title: 'T', author: null, base: 'main', head: 'h', headSha: 'abc1234def', state: 'open',
    draft: false, mergeable: true, ci: 'pending', checks: [{ name: 'test', state: 'pending', url: null }], files: [], filesTotal: 0, additions: 0, deletions: 0,
  } as unknown as PrSummary;

  it('offered only while CI runs and nothing else refuses', () => {
    expect(slackOffersWhenCiPasses(pr)).toBe(true);
    expect(slackOffersWhenCiPasses({ ...pr, ci: 'success' })).toBe(false);
    expect(slackOffersWhenCiPasses({ ...pr, ci: 'failure' })).toBe(false);
    expect(slackOffersWhenCiPasses({ ...pr, mergeable: false })).toBe(false);
    expect(slackOffersWhenCiPasses({ ...pr, draft: true })).toBe(false);
    expect(slackOffersWhenCiPasses({ ...pr, mergeable: null })).toBe(true);
  });

  it('the dialog submit says it, and the flag survives the round trip through private_metadata', () => {
    const view = slackMergeView({ ...ctx, whenCiPasses: true }, pr) as { submit: { text: string }; private_metadata: string };
    expect(view.submit.text).toBe('Merge when CI passes');
    expect(JSON.stringify(view)).toContain('MindBlown merges it as you once CI is green');
    expect(parseSlackMergeContext(view.private_metadata)).toEqual({ ...ctx, whenCiPasses: true });
    expect((slackMergeView(ctx, pr) as { submit: { text: string } }).submit.text).toBe('Merge');
  });

  it('Withdraw note: the shown notes survive the round trip through private_metadata, and older ones are named', () => {
    const view = slackWithdrawNoteView({ ...ctx, noteIds: ['c-1', 'c-2'] }, pr, 'Changes were requested from the fleet (note by Dan, 2026-12-10 11:11 UTC)') as { private_metadata: string };
    expect(parseSlackMergeContext(view.private_metadata)).toEqual({ ...ctx, noteIds: ['c-1', 'c-2'] });
    expect(JSON.stringify(view)).toContain('and 1 older note, withdrawn with it');
  });

  it('a PR with a standing approval gets no DM (it waits on CI, not a person)', () => {
    const approval = { userId: 'u1', by: 'Dan', headSha: 'abc1234def', approvedAt: 'x', expiresAt: 'y', method: null };
    const row: PrWaiting = { mapId: 'm1', mapName: 'Navy', nodeId: 'n1', ticket: 'T', repo: 'o/r', number: 12, url: null, title: null, ci: 'pending', waits: 'Needs a human merge', since: null };
    expect(prItems([{ ...row, approval }], new Map([['m1', 'Navy']]), 'https://mb')).toEqual([]);
    expect(prItems([{ ...row, approval: null }], new Map([['m1', 'Navy']]), 'https://mb')).toHaveLength(1);
  });

  it('slackTime: each reader\'s own clock, a UTC fallback', () => {
    expect(slackTime('2026-12-09T08:30:00.000Z')).toEqual({ mrkdwn: `<!date^${Date.parse('2026-12-09T08:30:00Z') / 1000}^{time}|08:30 UTC>`, plain: '08:30 UTC' });
  });
});

describe('PR DMs show the merge risk (#740)', () => {
  const base: PrWaiting = {
    mapId: 'm1', mapName: 'Navy', nodeId: 'n1', ticket: 'Payments', repo: 'o/r', number: 12, url: null,
    title: 'Payments', ci: 'success', waits: 'Needs a human merge', since: null,
  };
  it('the DM names the level and up to four reasons, escaped', () => {
    const reasons = ['database migration: db/<x>.sql', 'CI workflow: .github/workflows/ci.yml', 'r3', 'r4', 'r5'];
    const [item] = prItems([{ ...base, risk: { tier: 'high', reasons, headSha: 'abc' } }], new Map([['m1', 'Navy']]), 'https://mb');
    expect(item.detail).toBe('Merge risk high (head abc): database migration: db/<x>.sql; CI workflow: .github/workflows/ci.yml; r3; r4 (+1 more)');
    expect(JSON.stringify(itemMessage(item, { interactive: true }).blocks)).toContain('db/&lt;x&gt;.sql');
  });
  it('the merge dialog lists every reason and the review', () => {
    const pr = {
      repo: 'o/r', number: 12, url: 'https://x', title: 'T', author: null, base: 'main', head: 'h', headSha: 'abc1234def',
      draft: false, mergeable: true, checks: [], files: [], filesTotal: 0, additions: 0, deletions: 0,
      risk: { tier: 'high', reasons: ['agent settings: .claude/settings.json'], summary: 'Opens <all> tools', decision: 'wait-approval', headSha: 'abc1234def', reviewedAt: 'x' },
    } as unknown as PrSummary;
    const ctx = { value: { key: 'pr:n1:12', ref: { kind: 'pr' as const, mapId: 'm1', nodeId: 'n1', number: 12 } }, channel: 'D1', ts: '1.2', headSha: 'abc1234def' };
    const text = JSON.stringify(slackMergeView(ctx, pr));
    expect(text).toContain('*Merge risk: high*');
    expect(text).toContain('• agent settings: .claude/settings.json');
    expect(text).toContain('Opens &lt;all&gt; tools');
  });
});

import { deploySlackItems } from '../slack.js';

describe('deploy items for a map\'s admins (#713)', () => {
  const maps = new Map([['m1', 'Navy']]);
  const now = new Date('2026-11-30T12:00:00Z');

  it('merged-not-live: keyed by the oldest commit, no button (the deploy settles it); waiting tickets: Mark deployed', () => {
    const [drift, mark] = deploySlackItems(
      [
        { mapId: 'm1', undeployed: [{ sha: 'aaaaaaa1', at: '2026-11-29T17:00:00Z', subject: 'Fix <login>' }, { sha: 'bbbbbbb2', at: '2026-11-30T09:00:00Z', subject: 'Docs' }] },
        { mapId: 'm1', waitingDeploy: 3 },
        { mapId: 'other', waitingDeploy: 1 },
      ],
      maps,
      'https://mb',
      now,
    );
    expect(drift).toMatchObject({ key: 'deploy:drift:m1:aaaaaaa1', title: '2 merged commits are not live', question: 'Waiting 19 h — oldest: Fix <login>' });
    expect(mark).toMatchObject({ key: 'deploy:mark:m1', markable: true, title: '3 finished tickets wait for a deploy' });
    const actions = (i: typeof drift) => itemMessage(i, { interactive: true }).blocks.find((b) => (b as { type: string }).type === 'actions');
    expect(actions(drift)).toBeUndefined();
    expect(JSON.stringify(actions(mark))).toContain(ACTION.deployed);
    expect(JSON.stringify(itemMessage(drift, { interactive: true }).blocks)).toContain('Fix &lt;login&gt;');
    expect(decodeAction(encodeAction({ key: mark.key, ref: mark.ref }))).toEqual({ key: 'deploy:mark:m1', ref: { kind: 'deploy', mapId: 'm1' } });
  });
});

describe('only urgent asks are DMs; a blocker rides in its PR DM (#752)', () => {
  it('steps, daily-check findings and the gate question are not DMs; decisions, blockers, stalled are', () => {
    expect(slackDmWorthyAsk({ id: 'fleet-1a2b', hint: 'decision' })).toBe(true);
    expect(slackDmWorthyAsk({ id: 'blocker-n1', hint: 'decision' })).toBe(true);
    expect(slackDmWorthyAsk({ id: 'stalled-n1', hint: 'decision' })).toBe(true);
    expect(slackDmWorthyAsk({ id: 'step-n1', hint: 'ops-task' })).toBe(false);
    expect(slackDmWorthyAsk({ id: 'step-n1', hint: 'decision' })).toBe(false);
    expect(slackDmWorthyAsk({ id: 'x', hint: 'ops-task' })).toBe(false);
    expect(slackDmWorthyAsk({ id: 'lint-done-parent-open-child-n1', hint: 'decision' })).toBe(false);
    expect(slackDmWorthyAsk({ id: 'gate-m1-abc', hint: 'decision' })).toBe(false);
  });

  it("a blocker that only repeats its ticket's PR DM is left out; any other ask stays", () => {
    const node = (id: string) => ({ node_id: id, node_title: null, node_status: null, claimed_by: null, worker: null, pr: null, pr_state: null });
    const asks = askItems2(
      [
        row('blocker-n1', { unblocks: node('n1'), question: 'Fleet worker claudia:slot1:fleet-worker: PR #12 is high risk (auth). Review it and merge it by hand.' }),
        row('blocker-n2', { unblocks: node('n2'), question: 'Fleet worker claudia:slot1:fleet-worker: could not get the code of o/r' }),
        row('blocker-n3', { unblocks: node('n3'), question: 'PR #120 waits' }),
        row('fleet-n1', { unblocks: node('n1') }),
      ],
      maps, fleet, 'Dan', 'https://mb',
    );
    const w = (nodeId: string): PrWaiting => ({ mapId: 'm1', mapName: 'Navy', nodeId, ticket: nodeId, repo: 'o/r', number: 12, url: null, title: null, ci: 'success', waits: 'Needs a human merge', since: null });
    const out = foldBlockerAsksIntoPrs([...asks, ...prItems([w('n1'), w('n2'), w('n3')], maps, 'https://mb')]);
    expect(out.map((i) => i.key)).toEqual(['ask:m1:blocker-n2', 'ask:m1:blocker-n3', 'ask:m1:fleet-n1', 'pr:o/r#12:merge']);
  });

  it('the worker\'s conflict blocker: on its own a DM with the "Fleet can fix it" button; with the PR DM, folded into it — which has Review… (send back from the dialog)', () => {
    const node = { node_id: 'n1', node_title: null, node_status: null, claimed_by: null, worker: null, pr: null, pr_state: null };
    const question = 'Blocked: Fleet worker claudia:slot1: PR #12 has merge conflicts with its base main';
    const [blocker] = askItems2([row('blocker-n1', { unblocks: node, question, options: ['Fleet can fix it', 'Unblocked', 'Done'] })], maps, fleet, 'Dan', 'https://mb');
    const buttons = (i: Parameters<typeof itemMessage>[0]) =>
      (itemMessage(i, { interactive: true }).blocks.find((b) => (b as { type: string }).type === 'actions') as { elements: Array<{ action_id: string; text: { text: string } }> }).elements;
    expect(buttons(blocker).map((e) => e.text.text)).toContain('Fleet can fix it');
    const pr = prItems([{ mapId: 'm1', mapName: 'Navy', nodeId: 'n1', ticket: 'n1', repo: 'o/r', number: 12, url: null, title: null, ci: 'success', waits: 'Merge conflict', since: null }], maps, 'https://mb');
    const out = foldBlockerAsksIntoPrs([blocker, ...pr]);
    expect(out.map((i) => i.key)).toEqual(['pr:n1:12:fix']);
    expect(buttons(out[0]).map((e) => [e.action_id, e.text.text])).toEqual([[ACTION.merge, 'Review…']]);
  });
});
