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
    expect(s).toMatchObject({ key: 'slack-link', audience: 'person', action: { kind: 'open-settings', anchor: 'slack', href: '/?settings=slack' }, confirm: null });
    expect(s.message).toBe('1 question waited over a day for you. Get them in Slack?');
  });

  it('is one per person: questions across maps add up, the maps named', () => {
    const s = slackLinkSuggestion({ ...base, questionsSince: [hoursAgo(30), hoursAgo(40)], mapNames: ['Shop', 'CRM'] }, now)!;
    expect(s.key).toBe('slack-link');
    expect(s.message).toBe('2 questions waited over a day for you (on Shop, CRM). Get them in Slack?');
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
    expect(s.action).toEqual({ kind: 'open-settings', anchor: 'deploy-probe', href: '/?map=m1&settings=deploy-probe' });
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
  const base = { mapId: 'm1', waitingDeploySince: [hoursAgo(80), hoursAgo(73), hoursAgo(10)], notLive: null, forge: 'GitHub', landedCheck: true, selfDeploy: false };

  it('fires for finished tickets waiting for a deploy over 3 days, with a confirm that says what it does', () => {
    const s = markDeployedSuggestion(base, now)!;
    expect(s.message).toBe('2 finished tickets wait for a deploy. Mark deployed?');
    expect(s.action).toEqual({ kind: 'mark-deployed' });
    expect(s.confirm).toBe('Mark this map deployed?\n\nThis asks 3 reporters on GitHub to check their fix — only for work whose merge is live.');
    expect(markDeployedSuggestion({ ...base, notLive: 0 }, now)!.action).toEqual({ kind: 'mark-deployed' });
  });

  it('with no deploy signal (no landed check) the confirm says every reporter is asked on your word (#731)', () => {
    const s = markDeployedSuggestion({ ...base, landedCheck: false }, now)!;
    expect(s.confirm).toBe('Mark this map deployed?\n\nThis asks all 3 reporters on GitHub to check their fix — you are saying it is live.');
    expect(s.confirm).not.toContain('only for work whose merge is live');
  });

  it('one reporter is "the reporter", never "all 1 reporter"', () => {
    const one = { ...base, waitingDeploySince: [base.waitingDeploySince[0]] };
    expect(markDeployedSuggestion({ ...one, landedCheck: false }, now)!.confirm).toContain('This asks the reporter on GitHub');
    expect(markDeployedSuggestion(one, now)!.confirm).toContain('This asks the reporter on GitHub');
  });

  it('the not-live notice says reporters are asked by the deploy itself only on the own-repo map (#731)', () => {
    expect(markDeployedSuggestion({ ...base, notLive: 4, selfDeploy: true }, now)!.actionLabel).toBe('Nothing to click: deploy, and the reporters are asked then.');
    const probe = markDeployedSuggestion({ ...base, notLive: 4, selfDeploy: false }, now)!;
    expect(probe.actionLabel).toBe('Nothing to click yet: once it is deployed, Mark deployed asks the reporters.');
    expect(probe.actionLabel).not.toMatch(/asked then/);
  });

  it('where merged commits are known not live: says so, with nothing to click', () => {
    const s = markDeployedSuggestion({ ...base, notLive: 4 }, now)!;
    expect(s.key).toBe('mark-deployed');
    expect(s.action).toEqual({ kind: 'none' });
    expect(s.confirm).toBeNull();
    expect(s.message).toBe('4 merged commits are not live yet: 2 finished tickets wait for that deploy.');
  });

  it('does not fire under 3 days', () => {
    expect(markDeployedSuggestion({ ...base, waitingDeploySince: [hoursAgo(71)] }, now)).toBeNull();
    expect(markDeployedSuggestion({ ...base, waitingDeploySince: [] }, now)).toBeNull();
  });
});

describe('slack-approvals', () => {
  const channel = { webhookId: 'w1', channel: 'C1', events: ['node.question'] as const, active: true };
  const base = { mapId: 'm1', slackConfigured: true, workspaceHears: false, approvalsSince: [hoursAgo(25)], channels: [{ ...channel, events: [...channel.events] }] };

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

  it('does not fire without Slack on the server, or when a workspace-wide channel already hears it', () => {
    expect(slackApprovalsSuggestion({ ...base, slackConfigured: false }, now)).toBeNull();
    expect(slackApprovalsSuggestion({ ...base, workspaceHears: true }, now)).toBeNull();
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

  it('fires once per parked branch, listing its questions, with a confirm naming what it releases', () => {
    const q = (id: string, parentId: string) => n(id, parentId, { blockedReason: 'Which API?', blockerInfo: { kind: 'question' } });
    const nodes = [
      n('root', null),
      n('later', 'root', { parked: true, text: 'Later' }),
      q('q1', 'later'),
      n('epic', 'later'),
      q('q2', 'epic'),
      n('t1', 'epic'),
      n('t2', 'epic'),
      n('t3', 'epic', { status: 'done' }),
      // A branch parked on its own inside: un-parking «Later» does not release it.
      n('inner', 'later', { parked: true }),
      n('t4', 'inner'),
    ];
    const out = parkedQuestionSuggestions({ mapId: 'm1', nodes, statusWorkflow: workflow });
    expect(out).toHaveLength(1);
    const [s] = out;
    expect(s).toMatchObject({ key: 'parked-question:later', action: { kind: 'unpark', nodeId: 'later', holderIds: ['later'], questionIds: ['q1', 'q2'] } });
    // q1, q2, t1, t2 are open leaves that become pullable; t3 is done, t4 stays parked.
    expect(s.confirm).toBe('Un-park «Later» — 4 tickets become pullable by the fleet?');
    expect(s.message).toBe('2 questions wait on the parked branch «Later» until it is un-parked: "q1", "q2". Un-parking it: 4 tickets become pullable by the fleet.');
    expect(s.actionLabel).toBe('Un-park «Later»');
  });

  it('a question under nested parked branches: one suggestion for the outer one, un-parking both', () => {
    const nodes = [
      n('root', null),
      n('later', 'root', { parked: true, text: 'Later' }),
      n('inner', 'later', { parked: true }),
      n('q', 'inner', { blockedReason: 'Which API?', blockerInfo: { kind: 'question' } }),
    ];
    const [s, more] = parkedQuestionSuggestions({ mapId: 'm1', nodes, statusWorkflow: workflow });
    expect(more).toBeUndefined();
    expect(s.key).toBe('parked-question:later');
    expect(s.action).toMatchObject({ holderIds: ['inner', 'later'] });
    expect(s.confirm).toBe('Un-park «Later» (and 1 parked branch inside it) — 1 ticket becomes pullable by the fleet?');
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
  const base = {
    mapId: 'm1',
    available: true,
    candidates: 3,
    map: { aiEstimateDrafts: false, aiPolicy: 'any' as const, statusWorkflow: workflow },
    nodes: leaves(1, 3),
    forecastReadAt: hoursAgo(24),
  };

  it('fires when most open leaves are unestimated and a forecast was read this week', () => {
    const s = estimateDraftsSuggestion(base, now)!;
    expect(s.message).toBe('Forecasts guess blind: 3 committed tickets have no estimate. Draft estimates with AI?');
    expect(s.action).toEqual({ kind: 'estimate-drafts' });
  });

  it('does not fire with drafts on, AI off, no recent forecast read, or half estimated', () => {
    expect(estimateDraftsSuggestion({ ...base, map: { ...base.map, aiEstimateDrafts: true } }, now)).toBeNull();
    expect(estimateDraftsSuggestion({ ...base, map: { ...base.map, aiPolicy: 'none' } }, now)).toBeNull();
    expect(estimateDraftsSuggestion({ ...base, forecastReadAt: null }, now)).toBeNull();
    expect(estimateDraftsSuggestion({ ...base, forecastReadAt: hoursAgo(8 * 24) }, now)).toBeNull();
    expect(estimateDraftsSuggestion({ ...base, nodes: leaves(2, 2) }, now)).toBeNull();
  });

  it('does not fire when the drafts cannot run, or when they would draft nothing (no committed work)', () => {
    expect(estimateDraftsSuggestion({ ...base, available: false }, now)).toBeNull();
    expect(estimateDraftsSuggestion({ ...base, candidates: 0 }, now)).toBeNull();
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
