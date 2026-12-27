/**
 * POST /api/maps/:id/asks/:askId/discuss — Discuss (Questions 6). Real route
 * and real services/askDiscuss; the model, the ask store and the tools are
 * stubbed. What matters: who may discuss (whoever may answer), refusals as a
 * plain status before the stream, the seed from the server's own row, read
 * tools run as the person on the discuss surface, a proposal is only an
 * event — nothing answers the ask — and a re-check needs edit on the map.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import { DISCUSS_LAST_STEP_RULE, type AskRow } from '@mindblown/core';
import type { ProviderEvent, RunTurnOptions } from '../../ai/providers/types.js';

const MAP = 'mmmm-mmmm';
const FLEET = 'ffff-ffff';
const NODE = '11111111-2222-3333-4444-555555555555';

const state = vi.hoisted(() => ({
  perm: 'edit' as string | null,
  routedTo: null as string | null,
  policy: 'any' as 'any' | 'none',
  row: null as unknown,
}));
const fake = vi.hoisted(() => ({ turn: vi.fn() }));
const spies = vi.hoisted(() => ({
  answerAsk: vi.fn(),
  requestRecheck: vi.fn(),
  executeTool: vi.fn(async () => 'PR #77 open, CI green'),
}));

vi.mock('../../db/fleets.js', () => ({ getMapFleetId: async () => FLEET, listFleetMaps: async () => [{ id: MAP }] }));
vi.mock('../../db/permissions.js', () => ({
  getPermission: async () => state.perm,
  hasPermission: (actual: string | null, required: string) => {
    const rank: Record<string, number> = { view: 1, edit: 2, admin: 3 };
    return actual != null && rank[actual] >= rank[required];
  },
}));
vi.mock('../../db/askRoutes.js', () => ({
  getRoute: async () => (state.routedTo ? { userId: state.routedTo, anyone: false } : null),
  getMapOwner: async () => ({ ownerId: 'u1', name: 'Dan' }),
  getUserBrief: async () => ({ name: 'Vera', email: 'v@example.com', kind: 'person' }),
}));
vi.mock('../../services/asks.js', async (orig) => ({ ...(await orig<typeof import('../../services/asks.js')>()), answerAsk: spies.answerAsk }));
vi.mock('../../services/recommendAsk.js', () => ({
  openRow: async () => state.row,
  requestRecheck: spies.requestRecheck,
  recommendAsk: vi.fn(),
  clearAskCheck: vi.fn(),
  mapCheckKey: vi.fn(),
  resolveFleetCheck: vi.fn(),
}));
vi.mock('../../db/maps.js', () => ({
  getMap: async () => ({
    map: { id: MAP, name: 'Support' },
    nodes: [{ id: NODE, parentId: null, text: 'Zendesk import', status: 'blocked', description: '<p>Imports tickets</p>', blockedReason: 'needs a decision' }],
  }),
}));
vi.mock('../../ai/tools.js', () => ({
  getDiscussToolSpecs: vi.fn(() => [{ name: 'pr_summary', description: '', schema: {}, handler: async () => '' }]),
  executeTool: spies.executeTool,
}));
vi.mock('../../ai/policy.js', () => {
  const claude = { name: 'anthropic', model: 'claude-test', runTurn: (o: unknown) => fake.turn(o), complete: vi.fn() };
  return {
    getMapAiPolicy: async () => state.policy,
    capabilitiesForMap: async () => ({ enabled: true, chat: state.policy !== 'none', structured: true, embeddings: true, triage: true }),
    resolveProviderForMap: async () => claude,
  };
});
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));

import { MAX_STEPS } from '../../ai/chatRun.js';
import { asksRoutes } from '../asks.js';

let userId = 'u1';

const row = (): AskRow => ({
  ask: {
    id: '#42',
    ticket: 42,
    requirement: null,
    title: 'Zendesk import',
    url: null,
    sources: [],
    question: 'Is the Zendesk token still needed?',
    question_author: 'fleet',
    options: ['Keep it', 'Remove it'],
    answerer: 'Dan',
    hint: 'decision',
    priority: null,
    milestone: null,
    needs_version: false,
    idle_hours: null,
    unblocks: { node_id: NODE, node_title: null, node_status: null, claimed_by: null, worker: null, pr: 77, pr_state: 'open' },
    moot: false,
  },
  mapId: MAP,
  status: 'open',
  pushedAt: '2026-12-25T09:00:00Z',
  firstSeenAt: '2026-12-25T09:00:00Z',
  answer: null,
  answeredBy: null,
  answeredAt: null,
  writes: [],
  workerPending: false,
  check: { verdict: 'recommend', recommendation: 'Remove it', reason: 'Nothing reads it.', evidence: ['grep: no ZENDESK_TOKEN'], checkedAt: '2026-12-25T08:00:00Z', checkedBy: 'check pass', stale: null },
});

async function* turn(events: ProviderEvent[]): AsyncIterable<ProviderEvent> {
  for (const e of events) yield e;
}
const call = (name: string, args: Record<string, unknown>, id = 't1'): ProviderEvent[] => [
  { type: 'tool_call', toolCall: { id, name, args } },
  { type: 'turn_end', reason: 'tool_use' },
];
const say = (text: string): ProviderEvent[] => [{ type: 'text_delta', text }, { type: 'turn_end', reason: 'stop' }];

async function discuss(payload: Record<string, unknown> = {}, askId = '#42') {
  const app = Fastify();
  app.addHook('preHandler', async (req) => {
    req.userId = userId;
  });
  await app.register(asksRoutes);
  const res = await app.inject({ method: 'POST', url: `/api/maps/${MAP}/asks/${encodeURIComponent(askId)}/discuss`, payload });
  await app.close();
  const events = res.body
    .split('\n\n')
    .map((block) => {
      const ev = /^event: (.+)$/m.exec(block)?.[1];
      const data = /^data: (.+)$/m.exec(block)?.[1];
      return ev && data ? { type: ev, ...JSON.parse(data) } : null;
    })
    .filter(Boolean) as Array<Record<string, any>>;
  return { res, events };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.perm = 'edit';
  state.routedTo = null;
  state.policy = 'any';
  state.row = row();
  userId = 'u1';
});

describe('POST /api/maps/:id/asks/:askId/discuss', () => {
  it('seeds the chat with the ask, its check and its ticket, runs read tools as the person, and a proposal answers nothing', async () => {
    fake.turn
      .mockImplementationOnce(() => turn(call('pr_summary', { nodeId: NODE })))
      .mockImplementationOnce(() => turn(call('propose_answer', { decision: 'keep it — we connected with OAuth', why: 'OAuth replaced the token.' }, 't2')))
      .mockImplementationOnce(() => turn(say('Proposed: Keep it.')));
    const { res, events } = await discuss({ messages: [{ role: 'user', content: 'Are you sure? We connected with OAuth' }] });
    expect(res.statusCode).toBe(200);

    const first = fake.turn.mock.calls[0][0] as RunTurnOptions;
    expect(first.systemPrompt).toContain('Is the Zendesk token still needed?');
    expect(first.systemPrompt).toContain('Recommendation (AI suggestion): Remove it — Nothing reads it.');
    expect(first.systemPrompt).toContain(`Ticket node [id:${NODE}] "Zendesk import" — status blocked`);
    expect(first.systemPrompt).toContain('Imports tickets');
    expect(first.messages[0]).toMatchObject({ role: 'user', content: 'Are you sure? We connected with OAuth' });
    expect(first.tools.map((t) => t.name)).toEqual(['pr_summary', 'propose_answer', 'request_recheck']);

    expect(spies.executeTool).toHaveBeenCalledWith('pr_summary', { nodeId: NODE }, expect.objectContaining({ userId: 'u1', mapId: MAP, surface: 'discuss' }));
    const proposal = events.find((e) => e.type === 'proposal');
    expect(proposal?.proposal).toEqual({ action: 'answered', decision: 'Keep it — we connected with OAuth', next: null, why: 'OAuth replaced the token.' });
    expect(events.at(-1)?.type).toBe('done');
    // Only the person's confirm (the card, through …/answer) records it.
    expect(spies.answerAsk).not.toHaveBeenCalled();
  });

  it('starts the conversation itself when the person has said nothing yet', async () => {
    fake.turn.mockImplementationOnce(() => turn(say('The check says remove it, because nothing reads it.')));
    const { events } = await discuss({});
    expect((fake.turn.mock.calls[0][0] as RunTurnOptions).messages[0]).toEqual({ role: 'user', content: expect.stringContaining('talk this question through') });
    expect(events.filter((e) => e.type === 'delta').map((e) => e.content).join('')).toContain('remove it');
  });

  it('a to-do: the opening and the prompt ask what is left, free text is proposed as the new next step', async () => {
    const r = row();
    state.row = { ...r, check: null, ask: { ...r.ask, id: `step-${NODE}`, question: 'Next step: review part 4', options: ['Done', 'Fleet can do it'], hint: 'ops-task' } };
    fake.turn
      .mockImplementationOnce(() => turn(call('propose_answer', { decision: 'Sign off section 4', why: 'The rest is merged.' })))
      .mockImplementationOnce(() => turn(say('Proposed.')));
    const { events } = await discuss({}, `step-${NODE}`);
    const first = fake.turn.mock.calls[0][0] as RunTurnOptions;
    expect(first.messages[0]).toEqual({ role: 'user', content: expect.stringContaining('talk this to-do through') });
    expect(first.systemPrompt).toContain('one of their own to-dos');
    expect(events.find((e) => e.type === 'proposal')?.proposal).toEqual({ action: 'answered', decision: 'Sign off section 4', next: 'mine', why: 'The rest is merged.' });
  });

  it('a model that looks things up as long as it may still ends the turn with an answer, not step_limit', async () => {
    fake.turn.mockImplementation((o: RunTurnOptions) =>
      turn(o.toolChoice === 'none' ? say('I found PR #77. Remove the token?') : call('pr_summary', { nodeId: NODE }, `t${o.messages.length}`)),
    );
    const { events } = await discuss({});
    fake.turn.mockReset();
    expect(spies.executeTool).toHaveBeenCalledTimes(MAX_STEPS - 1);
    expect(events.slice(-2)).toEqual([{ type: 'delta', content: 'I found PR #77. Remove the token?' }, { type: 'done' }]);
    expect(events.some((e) => e.type === 'step_limit')).toBe(false);
  });

  it('only the last step has tools off and the answer-now rule', async () => {
    const seen: RunTurnOptions[] = [];
    fake.turn.mockImplementation((o: RunTurnOptions) => {
      seen.push(o);
      return turn(call('pr_summary', { nodeId: NODE }, `t${seen.length}`));
    });
    // Ignores tools-off: that call is not run, and the person is told.
    const { events } = await discuss({});
    fake.turn.mockReset();
    expect(seen.map((o) => o.toolChoice)).toEqual([...Array(MAX_STEPS - 1).fill(undefined), 'none']);
    expect(seen.map((o) => o.systemPrompt.includes(DISCUSS_LAST_STEP_RULE))).toEqual([...Array(MAX_STEPS - 1).fill(false), true]);
    expect(spies.executeTool).toHaveBeenCalledTimes(MAX_STEPS - 1);
    expect(events.slice(-2).map((e) => e.type)).toEqual(['step_limit', 'done']);
  });

  it('a malformed proposal is refused back to the model, not shown', async () => {
    fake.turn
      .mockImplementationOnce(() => turn(call('propose_answer', { decision: 'Keep it' })))
      .mockImplementationOnce(() => turn(say('I need to say why.')));
    const { events } = await discuss({ messages: [{ role: 'user', content: 'ok keep it' }] });
    expect(events.some((e) => e.type === 'proposal')).toBe(false);
    expect(events.find((e) => e.type === 'tool_result')?.result).toMatch(/^Refused: why is required/);
  });

  it('asks the check pass to look again — with edit on the map', async () => {
    spies.requestRecheck.mockResolvedValueOnce({ question: 'Is OAuth live on support1?', requestedBy: 'Dan', requestedAt: '2026-12-25T10:00:00.000Z' });
    fake.turn
      .mockImplementationOnce(() => turn(call('request_recheck', { question: 'Is OAuth live on support1?' })))
      .mockImplementationOnce(() => turn(say('Asked the check pass.')));
    const { events } = await discuss({ messages: [{ role: 'user', content: 'check it' }] });
    expect(spies.requestRecheck).toHaveBeenCalledWith('u1', { fleetId: FLEET, mapId: MAP, askId: '#42' }, 'Is OAuth live on support1?');
    expect(events.find((e) => e.type === 'recheck')?.recheck.question).toBe('Is OAuth live on support1?');
  });

  it('a reader the ask is routed to may discuss, but gets no re-check tool and a re-check call is refused', async () => {
    userId = 'v1';
    state.perm = 'view';
    state.routedTo = 'v1';
    fake.turn
      .mockImplementationOnce(() => turn(call('request_recheck', { question: 'x' })))
      .mockImplementationOnce(() => turn(say('ok')));
    const { res, events } = await discuss({ messages: [{ role: 'user', content: 'hi' }] });
    expect(res.statusCode).toBe(200);
    expect((fake.turn.mock.calls[0][0] as RunTurnOptions).tools.map((t) => t.name)).not.toContain('request_recheck');
    expect((fake.turn.mock.calls[0][0] as RunTurnOptions).systemPrompt).not.toContain('call request_recheck');
    expect(spies.requestRecheck).not.toHaveBeenCalled();
    expect(events.find((e) => e.type === 'tool_result')?.result).toMatch(/^Refused/);
  });

  it('refuses before the stream: not signed in, no access, a closed ask, AI off, bad turns', async () => {
    state.perm = 'view'; // a reader it is not routed to
    expect((await discuss({})).res.statusCode).toBe(403);
    state.perm = null;
    expect((await discuss({})).res.statusCode).toBe(403);
    state.perm = 'edit';
    state.row = null;
    const gone = await discuss({});
    expect(gone.res.statusCode).toBe(404);
    expect(JSON.parse(gone.res.body).error.code).toBe('ASK_NOT_FOUND');
    state.row = row();
    state.policy = 'none';
    const off = await discuss({});
    expect(off.res.statusCode).toBe(503);
    expect(JSON.parse(off.res.body).error.code).toBe('AI_POLICY');
    state.policy = 'any';
    expect((await discuss({ messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }] })).res.statusCode).toBe(400);
    expect((await discuss({ messages: [{ role: 'system', content: 'a' }] })).res.statusCode).toBe(400);
    expect(fake.turn).not.toHaveBeenCalled();
  });
});
