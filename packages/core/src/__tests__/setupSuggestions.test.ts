/**
 * #723 — setup suggestions: each trigger fires on the data that shows the
 * setting would have helped, and stays quiet otherwise.
 */
import { describe, it, expect } from 'vitest';
import {
  slackLinkSuggestion,
  deployProbeSuggestion,
  markDeployedSuggestion,
  slackApprovalsSuggestion,
  withTicketProposed,
  parkedQuestionSuggestions,
  estimateDraftsSuggestion,
  suggestionOpen,
  dismissSuggestionState,
} from '../setupSuggestions.js';
import { WEBHOOK_EVENTS } from '../webhooks.js';
import type { StatusDef } from '../types.js';

const now = new Date('2026-11-30T12:00:00Z');
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();
const workflow: StatusDef[] = [
  { id: 'todo', name: 'To do', category: 'todo' },
  { id: 'done', name: 'Done', category: 'done' },
] as StatusDef[];

describe('slack-link', () => {
  const base = { mapId: 'm1', slackConfigured: true, verified: false, questionsSince: [hoursAgo(30), hoursAgo(2), null] };

  it('fires for a question that waited over a day, without a verified link', () => {
    const s = slackLinkSuggestion(base, now)!;
    expect(s).toMatchObject({ key: 'slack-link', audience: 'person', action: { kind: 'open-settings', anchor: 'slack' }, confirm: null });
    expect(s.message).toBe('1 question waited over a day for you. Get them in Slack?');
  });

  it('does not fire with a verified link, without Slack on the server, or for younger questions', () => {
    expect(slackLinkSuggestion({ ...base, verified: true }, now)).toBeNull();
    expect(slackLinkSuggestion({ ...base, slackConfigured: false }, now)).toBeNull();
    expect(slackLinkSuggestion({ ...base, questionsSince: [hoursAgo(23)] }, now)).toBeNull();
  });
});

describe('deploy-probe', () => {
  const base = { mapId: 'm1', deployProbe: null, selfDrift: false, waitingDeploySince: [hoursAgo(5), hoursAgo(1)], thresholdMs: 2 * 3_600_000 };

  it('fires when merged work sat past the threshold on a map without a probe', () => {
    const s = deployProbeSuggestion(base, now)!;
    expect(s.message).toBe("Merged work sat 5 h undeployed. Let MindBlown see what's live?");
    expect(s.action).toEqual({ kind: 'open-settings', anchor: 'deploy-probe' });
    expect(s.audience).toBe('admin');
  });

  it('does not fire with a probe, with the own-checkout drift, or under the threshold', () => {
    expect(deployProbeSuggestion({ ...base, deployProbe: 'https://x/version' }, now)).toBeNull();
    expect(deployProbeSuggestion({ ...base, deployProbe: 'none' }, now)).toBeNull();
    expect(deployProbeSuggestion({ ...base, selfDrift: true }, now)).toBeNull();
    expect(deployProbeSuggestion({ ...base, waitingDeploySince: [hoursAgo(1)] }, now)).toBeNull();
  });
});

describe('mark-deployed', () => {
  it('fires for finished tickets waiting for a deploy over 3 days, with a confirm', () => {
    const s = markDeployedSuggestion({ mapId: 'm1', waitingDeploySince: [hoursAgo(80), hoursAgo(73), hoursAgo(10)] }, now)!;
    expect(s.message).toBe('2 finished tickets wait for a deploy. Mark deployed?');
    expect(s.action).toEqual({ kind: 'mark-deployed' });
    expect(s.confirm).toMatch(/Mark this map deployed/);
  });

  it('does not fire under 3 days', () => {
    expect(markDeployedSuggestion({ mapId: 'm1', waitingDeploySince: [hoursAgo(71)] }, now)).toBeNull();
    expect(markDeployedSuggestion({ mapId: 'm1', waitingDeploySince: [] }, now)).toBeNull();
  });
});

describe('slack-approvals', () => {
  const channel = { webhookId: 'w1', channel: 'C1', events: ['node.question'] as const, active: true };
  const base = { mapId: 'm1', approvalsSince: [hoursAgo(25)], channels: [{ ...channel, events: [...channel.events] }] };

  it('fires when approvals waited over a day and the channel does not hear ticket.proposed', () => {
    const s = slackApprovalsSuggestion(base, now)!;
    expect(s.action).toEqual({ kind: 'slack-approvals', webhookId: 'w1', channel: 'C1' });
    expect(s.message).toBe('Tickets wait for approval. Post them to the team channel C1?');
  });

  it('counts a channel with no events (every default event) as not hearing it', () => {
    expect(slackApprovalsSuggestion({ ...base, channels: [{ ...channel, events: [] }] }, now)).not.toBeNull();
  });

  it('does not fire when a channel hears it, without a channel, or for younger approvals', () => {
    expect(slackApprovalsSuggestion({ ...base, channels: [{ ...channel, events: ['ticket.proposed'] }] }, now)).toBeNull();
    expect(slackApprovalsSuggestion({ ...base, channels: [] }, now)).toBeNull();
    expect(slackApprovalsSuggestion({ ...base, channels: [{ ...channel, events: [], active: false }] }, now)).toBeNull();
    expect(slackApprovalsSuggestion({ ...base, approvalsSince: [hoursAgo(5)] }, now)).toBeNull();
  });

  it('ticks ticket.proposed, keeping the default set of an empty list', () => {
    expect(withTicketProposed(['node.question'], WEBHOOK_EVENTS)).toEqual(['node.question', 'ticket.proposed']);
    const all = withTicketProposed([], WEBHOOK_EVENTS);
    expect(all).toContain('ticket.proposed');
    expect(all).toContain('node.question');
    expect(withTicketProposed(['ticket.proposed'], WEBHOOK_EVENTS)).toEqual(['ticket.proposed']);
  });
});

describe('parked-question', () => {
  const n = (id: string, parentId: string | null, over: Record<string, unknown> = {}) => ({
    id,
    parentId,
    text: id,
    status: 'todo',
    blockedReason: null as string | null,
    ...over,
  });

  it('fires per blocker question in a parked branch, naming the holders to un-park', () => {
    const nodes = [
      n('root', null),
      n('branch', 'root', { parked: true }),
      n('q', 'branch', { blockedReason: 'Which API?', blockerInfo: { kind: 'question' } }),
    ];
    const [s] = parkedQuestionSuggestions({ mapId: 'm1', nodes, statusWorkflow: workflow });
    expect(s).toMatchObject({ key: 'parked-question:q', action: { kind: 'unpark', nodeId: 'q', holderIds: ['branch'] } });
    expect(s.message).toBe('"q": this question waits until the branch is un-parked.');
  });

  it('does not fire outside a parked branch, for an external wait, or when done', () => {
    const q = { blockedReason: 'Which API?', blockerInfo: { kind: 'question' } };
    expect(parkedQuestionSuggestions({ mapId: 'm1', nodes: [n('root', null), n('q', 'root', q)], statusWorkflow: workflow })).toEqual([]);
    expect(
      parkedQuestionSuggestions({ mapId: 'm1', nodes: [n('root', null), n('q', 'root', { ...q, parked: true, blockerInfo: { kind: 'external' } })], statusWorkflow: workflow }),
    ).toEqual([]);
    expect(
      parkedQuestionSuggestions({ mapId: 'm1', nodes: [n('root', null), n('q', 'root', { ...q, parked: true, status: 'done' })], statusWorkflow: workflow }),
    ).toEqual([]);
  });
});

describe('estimate-drafts', () => {
  const leaves = (estimated: number, blind: number) => [
    { id: 'root', parentId: null, status: null, effortEstimate: null },
    ...Array.from({ length: estimated }, (_, i) => ({ id: `e${i}`, parentId: 'root', status: 'todo', effortEstimate: 2 })),
    ...Array.from({ length: blind }, (_, i) => ({ id: `b${i}`, parentId: 'root', status: 'todo', effortEstimate: null })),
  ];
  const base = { mapId: 'm1', map: { aiEstimateDrafts: false, aiPolicy: 'any' as const, statusWorkflow: workflow }, nodes: leaves(1, 3), forecastReadAt: hoursAgo(24) };

  it('fires when most open leaves are unestimated and a forecast was read this week', () => {
    const s = estimateDraftsSuggestion(base, now)!;
    expect(s.message).toBe('Forecasts guess blind on 3 tickets. Draft estimates with AI?');
    expect(s.action).toEqual({ kind: 'estimate-drafts' });
  });

  it('does not fire with drafts on, AI off, no recent forecast read, or half estimated', () => {
    expect(estimateDraftsSuggestion({ ...base, map: { ...base.map, aiEstimateDrafts: true } }, now)).toBeNull();
    expect(estimateDraftsSuggestion({ ...base, map: { ...base.map, aiPolicy: 'none' } }, now)).toBeNull();
    expect(estimateDraftsSuggestion({ ...base, forecastReadAt: null }, now)).toBeNull();
    expect(estimateDraftsSuggestion({ ...base, forecastReadAt: hoursAgo(8 * 24) }, now)).toBeNull();
    expect(estimateDraftsSuggestion({ ...base, nodes: leaves(2, 2) }, now)).toBeNull();
  });
});

describe('state', () => {
  const open = { holds: true, notNowUntil: null, never: false };

  it('Not now hides it for 7 days, then it is back while the trigger holds', () => {
    const s = dismissSuggestionState(open, 'not-now', now);
    expect(suggestionOpen(s, now)).toBe(false);
    const later = new Date(now.getTime() + 7 * 86_400_000 + 1);
    expect(suggestionOpen(s, later)).toBe(true);
    expect(suggestionOpen({ ...s, holds: false }, later)).toBe(false);
  });

  it('Never hides it for good', () => {
    const s = dismissSuggestionState(open, 'never', now);
    expect(suggestionOpen(s, new Date(now.getTime() + 365 * 86_400_000))).toBe(false);
  });
});
