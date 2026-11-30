import { describe, it, expect } from 'vitest';
import type { AskRow } from '../asks.js';
import type { PendingApproval } from '../approval.js';
import {
  askSlackItems,
  approvalSlackItems,
  planSlackRound,
  slackItemMessage,
  slackResolvedMessage,
  validateSlackCode,
  validateSlackUserId,
  type SlackItem,
  type SlackSentRow,
} from '../slack.js';

const FE = 'https://mb.example';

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
    ({ nodeId, mapId, title: `T ${nodeId}`, canApprove, approval: { at: '2026-11-30T08:00:00Z' } }) as unknown as PendingApproval;

  it('only tickets the person may approve, on live maps', () => {
    const items = approvalSlackItems([p('n1', 'm1', true), p('n2', 'm1', false), p('n3', 'gone', true)], maps, FE);
    expect(items.map((i) => i.key)).toEqual(['approval:n1']);
    expect(items[0]).toMatchObject({ kind: 'approval', groupName: 'Navy', since: '2026-11-30T08:00:00Z' });
  });
});

describe('planSlackRound', () => {
  const item = (key: string, mapId: string | null, since: string | null = null): SlackItem => ({
    key, kind: 'ask', mapId, groupName: 'Navy', question: 'Q?', title: null, options: [], since, url: FE,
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
      key: 'k', kind: 'ask', mapId: 'm1', groupName: 'A & B', question: 'Use <b>?', title: 'x > y', options: ['yes', 'no'], since: null, url: FE,
    });
    const text = (m.blocks[0] as { text: { text: string } }).text.text;
    expect(text).toContain('A &amp; B');
    expect(text).toContain('Use &lt;b&gt;?');
    expect(text).toContain('x &gt; y');
    expect(text).toContain('Options: yes · no');
    expect(text).toContain(`<${FE}|Open in MindBlown>`);
  });

  it('resolved message strikes the summary', () => {
    expect(slackResolvedMessage('Navy: T').text).toBe('No longer waiting on you: Navy: T');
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
