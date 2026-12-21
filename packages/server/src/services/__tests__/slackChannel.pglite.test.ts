/**
 * Slack channel targets (#692) end to end on PGlite: a subscription in the
 * real table, events from the real sources (a collector push, node:updated
 * broadcasts), delivery through a stubbed Slack Web API.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () =>
  (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
// The DM sweep reads waiting PRs per map: no forge here.
vi.mock('../../lib/githubContext.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/githubContext.js')>()),
  getGitHubContextForMap: vi.fn(async () => null),
}));
// setParent spied on: a test makes it fail once.
vi.mock('../../db/slackTicketThreads.js', async (orig) => {
  const actual = await orig<typeof import('../../db/slackTicketThreads.js')>();
  return { ...actual, setParent: vi.fn(actual.setParent) };
});

import { db } from '../../db/connection.js';
import { users, workspaces, maps, nodes, fleets, slackChannelPosts, slackLinks, slackTicketThreads, webhookSubscriptions, mapPermissions } from '../../db/schema.js';
import { claimThread, setParent } from '../../db/slackTicketThreads.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { dbNodeToCore } from '../../db/helpers.js';
import { replaceAsks, setAnswer } from '../../db/asks.js';
import {
  backfillOpenQuestions,
  createWebhook,
  deleteWebhook,
  emitOpenedAsks,
  handleBroadcast,
  listWebhooks,
  noteQueueState,
  pingWebhook,
  resetWebhooksForTests,
  runDerivedQuestionSweep,
  startWebhooks,
  updateWebhook,
  WebhookForbiddenError,
  WebhookValidationError,
} from '../webhooks.js';
import { resetChannelMembersForTests } from '../slackChannelCover.js';
import { runSlackRound, openSlackItemsForUser, resetSlackPrReadsForTests } from '../slack.js';
import { setSlackChannelPauseForTests, slackChannelAnswered, slackChannelQueueLength, sweepChannelPosts } from '../slackChannel.js';
// Loaded up front: the sweeps import these lazily, and a channel create starts a backfill that imports them
// at the same moment — vitest's SSR loader can hand one of them out half-initialised (TDZ); Node's ESM loader does not.
import '../asksInbox.js';
import '../derivedAsks.js';
import { announceApproval } from '../../routes/approvals.js';
import type { Ask, Node as CoreNode, NodeApproval } from '@mindblown/core';

interface Call {
  method: string;
  body: {
    channel?: string;
    ts?: string;
    text?: string;
    thread_ts?: string;
    reply_broadcast?: boolean;
    blocks?: Array<{ type: string; elements?: Array<{ value?: string }> }>;
  };
  /** The ts Slack answered with. */
  ts?: string;
}
let calls: Call[] = [];
let reply: Record<string, unknown> = {};
/** Per call: a Slack answer of its own, or undefined for the default. */
let replyFor: (method: string, body: Call['body']) => Record<string, unknown> | undefined = () => undefined;
let ts = 0;
const fetchMock = vi.fn(async (url: string, init: { body: string }) => {
  const method = url.replace('https://slack.com/api/', '');
  const body = init.body.startsWith('{') ? JSON.parse(init.body) : Object.fromEntries(new URLSearchParams(init.body));
  const r = (replyFor(method, body) ?? reply[method] ?? { ok: true, channel: body.channel, ts: `${++ts}.0001` }) as { ts?: string };
  calls.push({ method, body, ts: r.ts });
  return new Response(JSON.stringify(r), { status: 200, headers: { 'content-type': 'application/json' } });
});
const posts = () => calls.filter((c) => c.method === 'chat.postMessage');

async function seed() {
  const [owner] = await db.insert(users).values({ email: 'o@example.com', name: 'Dan Owner', isAdmin: true }).returning();
  const [rita] = await db.insert(users).values({ email: 'r@example.com', name: 'Rita' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: 'W', slug: `w-${Math.random()}`, ownerId: owner.id }).returning();
  const [fleet] = await db.insert(fleets).values({ name: 'F', ownerId: owner.id }).returning();
  const [map] = await db.insert(maps).values({ workspaceId: ws.id, name: 'Navy App', createdBy: owner.id, fleetId: fleet.id }).returning();
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: 'root', createdBy: owner.id }).returning();
  const leaf = async (text: string) => {
    const [n] = await db.insert(nodes).values({ mapId: map.id, parentId: root.id, text, createdBy: owner.id, status: 'done' }).returning();
    return dbNodeToCore(n as unknown as Record<string, unknown>);
  };
  return { owner, rita, fleet, map, leaf };
}

const ask = (id: string) =>
  ({
    id, ticket: 12, requirement: null, title: 'Payments', url: null, sources: ['fleet-worker'],
    question: 'Stripe or Adyen?', question_author: 'worker', options: ['Stripe', 'Adyen'], answerer: 'Dan', hint: 'decision',
    priority: null, milestone: null, needs_version: false, idle_hours: null, moot: false,
    unblocks: { node_id: 'n-1', node_title: 'Payments', node_status: 'blocked', claimed_by: null, worker: null, pr: null, pr_state: null },
  }) as unknown as Ask;

describe('Slack channel targets', () => {
  beforeEach(async () => {
    await truncateAll(db);
    resetWebhooksForTests();
    startWebhooks({ sweepMs: 0 });
    vi.stubEnv('SLACK_BOT_TOKEN', 'xoxb-test');
    vi.stubEnv('SLACK_SIGNING_SECRET', 'sig');
    calls = [];
    reply = {};
    replyFor = () => undefined;
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
    setSlackChannelPauseForTests(async () => {});
    resetChannelMembersForTests();
    resetSlackPrReadsForTests();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetWebhooksForTests();
  });

  it('create: a channel id instead of a URL; refused without a bot token, with both, or with a bad id', async () => {
    const { owner, map } = await seed();
    const sub = await createWebhook(map.id, { groupByTicket: false, slackChannel: 'C0123ABCD', events: ['node.question'] }, owner.id);
    expect(sub).toMatchObject({ url: 'slack:C0123ABCD', slackChannel: 'C0123ABCD' });
    expect((await listWebhooks(map.id))[0]).toMatchObject({ slackChannel: 'C0123ABCD' });

    await expect(createWebhook(map.id, { groupByTicket: false, slackChannel: 'U0123ABCD' }, owner.id)).rejects.toThrow(WebhookValidationError);
    await expect(createWebhook(map.id, { groupByTicket: false, slackChannel: 'C0123ABCD', url: 'https://x.example' }, owner.id)).rejects.toThrow(/not both/);
    const moved = await updateWebhook(sub, { slackChannel: 'C0999ZZZZ' }, owner.id);
    expect(moved?.slackChannel).toBe('C0999ZZZZ');
    vi.stubEnv('SLACK_BOT_TOKEN', '');
    await expect(createWebhook(map.id, { groupByTicket: false, slackChannel: 'C0123ABCD' }, owner.id)).rejects.toThrow(/not configured/);
  });

  it('create by channel name: a system admin gets the name looked up to its ID, with nothing left in the channel', async () => {
    const { owner, rita, map } = await seed();
    replyFor = (method, body) =>
      method === 'chat.scheduleMessage'
        ? (body as { channel?: string }).channel === 'mb_team'
          ? { ok: true, channel: 'C0TEAM0001', scheduled_message_id: 'Q1' }
          : { ok: false, error: 'channel_not_found' }
        : method === 'chat.deleteScheduledMessage'
          ? { ok: true }
          : undefined;
    const sub = await createWebhook(map.id, { slackChannel: '#mb_team', events: ['node.done'] }, owner.id);
    expect(sub).toMatchObject({ url: 'slack:C0TEAM0001', slackChannel: 'C0TEAM0001' });
    expect(calls.find((c) => c.method === 'chat.scheduleMessage')!.body).toMatchObject({ channel: 'mb_team' });
    expect(calls.find((c) => c.method === 'chat.deleteScheduledMessage')!.body).toMatchObject({ channel: 'C0TEAM0001', scheduled_message_id: 'Q1' });
    expect(posts()).toHaveLength(0);

    await expect(updateWebhook(sub, { slackChannel: 'mb_private' }, owner.id)).rejects.toThrow(/private channel .*channel ID/);
    replyFor = (method) => (method === 'chat.scheduleMessage' ? { ok: false, error: 'not_in_channel' } : undefined);
    await expect(createWebhook(map.id, { slackChannel: 'mb_team' }, owner.id)).rejects.toThrow(/\/invite @MindBlown/);

    // Not a system admin: asked for the ID, and Slack is never asked.
    await db.insert(mapPermissions).values({ mapId: map.id, userId: rita.id, permission: 'admin' });
    calls = [];
    await expect(createWebhook(map.id, { slackChannel: 'mb_team' }, rita.id)).rejects.toThrow(/needs a system admin/);
    expect(calls).toHaveLength(0);
  });

  it('node.question posts once with answer buttons for the channel; edited once answered, from anywhere', async () => {
    const { owner, fleet, map } = await seed();
    const sub = await createWebhook(map.id, { groupByTicket: false, slackChannel: 'C0123ABCD', events: ['node.question'] }, owner.id);

    const pushed = await replaceAsks(fleet.id, map.id, [{ ask: ask('q1'), mapId: map.id }], {} as never);
    await emitOpenedAsks(pushed.opened);
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    const post = posts()[0].body;
    expect(post.channel).toBe('C0123ABCD');
    expect(post.text).toContain('Question for Dan');
    const buttons = post.blocks!.find((b) => b.type === 'actions')!.elements!.map((e) => JSON.parse(e.value!));
    expect(buttons[0]).toEqual({
      key: `ask:${map.id}:q1`,
      ref: { kind: 'ask', fleetId: fleet.id, mapId: map.id, askId: 'q1' },
      decision: 'Stripe',
      sub: sub.id,
    });
    await vi.waitFor(async () => {
      const [row] = await db.select().from(slackChannelPosts).where(eq(slackChannelPosts.subscriptionId, sub.id));
      expect(row).toMatchObject({ itemKey: `ask:${map.id}:q1`, channel: 'C0123ABCD', summary: 'Navy App: Payments', resolvedAt: null });
    });
    await vi.waitFor(async () => {
      const [s] = await db.select().from(webhookSubscriptions).where(eq(webhookSubscriptions.id, sub.id));
      expect(s.lastStatus).toBe(200);
    });

    // The same push again: the dedupe ledger holds it back.
    const again = await replaceAsks(fleet.id, map.id, [{ ask: ask('q1'), mapId: map.id }], {} as never);
    await emitOpenedAsks(again.opened);
    expect(posts()).toHaveLength(1);

    // Answered on the web (or MCP, or a DM): the channel message says so, once.
    await slackChannelAnswered(map.id, 'q1', { status: 'answered', answeredBy: 'Dan', answer: { action: 'answered', decision: 'Stripe' } });
    const edits = calls.filter((c) => c.method === 'chat.update');
    expect(edits).toHaveLength(1);
    expect(edits[0].body).toMatchObject({ channel: 'C0123ABCD', ts: '1.0001', text: 'Dan answered: Stripe — Navy App: Payments' });
    await slackChannelAnswered(map.id, 'q1', { status: 'answered', answeredBy: 'Dan', answer: { action: 'answered', decision: 'Stripe' } });
    expect(calls.filter((c) => c.method === 'chat.update')).toHaveLength(1);
  });

  it('a channel question carries an Obsolete button; marked obsolete anywhere, the post reads "<name> marked this obsolete"', async () => {
    const { owner, fleet, map } = await seed();
    await createWebhook(map.id, { groupByTicket: false, slackChannel: 'C0123ABCD', events: ['node.question'] }, owner.id);
    const pushed = await replaceAsks(fleet.id, map.id, [{ ask: ask('q1'), mapId: map.id }], {} as never);
    await emitOpenedAsks(pushed.opened);
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    const ids = posts()[0].body.blocks!.find((b) => b.type === 'actions')!.elements!.map((e) => (e as { action_id?: string }).action_id);
    expect(ids).toContain('mb_ask_obsolete');
    await vi.waitFor(async () => {
      const [row] = await db.select().from(slackChannelPosts).where(eq(slackChannelPosts.itemKey, `ask:${map.id}:q1`));
      expect(row?.ts).toBeTruthy();
    });
    await slackChannelAnswered(map.id, 'q1', { status: 'answered', answeredBy: 'Rita', answer: { action: 'obsolete', by: 'Rita' } });
    const edits = calls.filter((c) => c.method === 'chat.update');
    expect(edits).toHaveLength(1);
    expect(edits[0].body).toMatchObject({ text: 'Rita marked this obsolete — Navy App: Payments' });
    expect((edits[0].body.blocks ?? []).some((b) => b.type === 'actions')).toBe(false);
  });

  it('a burst of plain events in one channel goes out as one digest; the first goes alone', async () => {
    const { owner, map, leaf } = await seed();
    await createWebhook(map.id, { groupByTicket: false, slackChannel: 'C0123ABCD', events: ['node.done'] }, owner.id);
    let release!: () => void;
    setSlackChannelPauseForTests(() => new Promise<void>((r) => (release = r)));
    const done = await Promise.all(['A', 'B', 'C', 'D'].map((t) => leaf(t)));
    for (const n of done) await handleBroadcast(map.id, { type: 'node:updated', nodeId: n.id, fields: ['status'], node: n });
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0].body.text).toContain('Done: A');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await vi.waitFor(() => expect(slackChannelQueueLength('C0123ABCD')).toBe(3));
    release();
    await vi.waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[1].body.text).toBe('3 updates from MindBlown');
    const digest = JSON.stringify(posts()[1].body.blocks);
    for (const t of ['B', 'C', 'D']) expect(digest).toContain(`|${t}>`);
    expect(digest).not.toContain('|A>');
  });

  it('who may connect a channel: a system admin, or a linked member of that channel — map admin alone is not enough', async () => {
    const { rita, map } = await seed();
    await db.insert(mapPermissions).values({ mapId: map.id, userId: rita.id, permission: 'admin' });
    await expect(createWebhook(map.id, { groupByTicket: false, slackChannel: 'C0123ABCD' }, rita.id)).rejects.toThrow(/Link your Slack account/);

    await db.insert(slackLinks).values({ userId: rita.id, slackUserId: 'U0RITA001', verifiedAt: new Date() });
    reply['conversations.members'] = { ok: true, members: ['U0OTHER01'], response_metadata: { next_cursor: '' } };
    await expect(createWebhook(map.id, { groupByTicket: false, slackChannel: 'C0123ABCD' }, rita.id)).rejects.toThrow(WebhookForbiddenError);
    expect(calls.find((c) => c.method === 'conversations.members')!.body).toMatchObject({ channel: 'C0123ABCD' });

    reply['conversations.members'] = { ok: false, error: 'missing_scope' };
    await expect(createWebhook(map.id, { groupByTicket: false, slackChannel: 'C0123ABCD' }, rita.id)).rejects.toThrow(/missing_scope/);

    reply['conversations.members'] = { ok: true, members: ['U0OTHER01', 'U0RITA001'] };
    const sub = await createWebhook(map.id, { groupByTicket: false, slackChannel: 'C0123ABCD' }, rita.id);
    expect(sub.slackChannel).toBe('C0123ABCD');
    // Moving it to another channel checks again.
    reply['conversations.members'] = { ok: true, members: ['U0OTHER01'] };
    await expect(updateWebhook(sub, { slackChannel: 'C0999ZZZZ' }, rita.id)).rejects.toThrow(WebhookForbiddenError);
  });

  it('the sweep closes a channel question answered past announceAnswer at once, one gone from the push once it stays gone; back, it is posted again', async () => {
    const { owner, fleet, map } = await seed();
    const sub = await createWebhook(map.id, { groupByTicket: false, slackChannel: 'C0123ABCD', events: ['node.question'] }, owner.id);
    const pushed = await replaceAsks(fleet.id, map.id, [{ ask: ask('q1'), mapId: map.id }, { ask: ask('q2'), mapId: map.id }], {} as never);
    await emitOpenedAsks(pushed.opened);
    await vi.waitFor(async () => expect(await db.select().from(slackChannelPosts)).toHaveLength(2));

    expect(await sweepChannelPosts()).toBe(0); // both still open
    await setAnswer({ fleetId: fleet.id, mapId: map.id, askId: 'q1' }, {
      status: 'answered', answer: { action: 'answered', decision: 'Adyen', by: 'Rita' }, answeredBy: 'Rita', answeredAt: new Date(), writes: [], workerPending: false,
    });
    await replaceAsks(fleet.id, map.id, [{ ask: ask('q1'), mapId: map.id }], {} as never); // q2 dropped from the push
    expect(await sweepChannelPosts()).toBe(1);
    expect(calls.filter((c) => c.method === 'chat.update').map((c) => c.body.text)).toEqual(['Rita answered: Adyen — Navy App: Payments']);

    // Gone for one pass may be a blip; gone for 10 min is closed (the DM sweep closes its DM at once).
    expect(await sweepChannelPosts(new Date(Date.now() + 5 * 60_000))).toBe(0);
    expect(await sweepChannelPosts(new Date(Date.now() + 11 * 60_000))).toBe(1);
    expect(calls.filter((c) => c.method === 'chat.update').at(-1)!.body.text).toBe('No longer open — Navy App: Payments');
    const left = await db.select().from(slackChannelPosts).where(eq(slackChannelPosts.subscriptionId, sub.id));
    expect(left.every((r) => r.resolvedAt !== null)).toBe(true);

    // q2 comes back with a later push: news again, not held by the 24 h dedupe ledger.
    const before = posts().length;
    const back = await replaceAsks(fleet.id, map.id, [{ ask: ask('q1'), mapId: map.id }, { ask: ask('q2'), mapId: map.id }], {} as never);
    await emitOpenedAsks(back.opened);
    await vi.waitFor(() => expect(posts()).toHaveLength(before + 1));
    await vi.waitFor(async () => {
      const [q2] = await db.select().from(slackChannelPosts).where(eq(slackChannelPosts.itemKey, `ask:${map.id}:q2`));
      expect(q2.resolvedAt).toBeNull();
    });
  });

  it('a pushed question back within the grace keeps its post open', async () => {
    const { owner, fleet, map } = await seed();
    await createWebhook(map.id, { groupByTicket: false, slackChannel: 'C0123ABCD', events: ['node.question'] }, owner.id);
    const pushed = await replaceAsks(fleet.id, map.id, [{ ask: ask('q1'), mapId: map.id }], {} as never);
    await emitOpenedAsks(pushed.opened);
    await vi.waitFor(async () => expect(await db.select().from(slackChannelPosts)).toHaveLength(1));

    await replaceAsks(fleet.id, map.id, [], {} as never); // a partial push
    expect(await sweepChannelPosts()).toBe(0);
    await replaceAsks(fleet.id, map.id, [{ ask: ask('q1'), mapId: map.id }], {} as never);
    expect(await sweepChannelPosts(new Date(Date.now() + 5 * 60_000))).toBe(0);
    // The clock restarts: back and gone again is a fresh 10 min.
    await replaceAsks(fleet.id, map.id, [], {} as never);
    expect(await sweepChannelPosts(new Date(Date.now() + 12 * 60_000))).toBe(0);
    expect(await sweepChannelPosts(new Date(Date.now() + 23 * 60_000))).toBe(1);
  });

  it('a blocker question MindBlown derives: posted, kept past 24 h and past an older answer, closed at once when it stops waiting (#696)', async () => {
    const { owner, fleet, map } = await seed();
    await createWebhook(map.id, { groupByTicket: false, slackChannel: 'C0123ABCD', events: ['node.question'] }, owner.id);
    const [root] = await db.select().from(nodes).where(eq(nodes.mapId, map.id));
    const [n] = await db
      .insert(nodes)
      .values({ mapId: map.id, parentId: root.id, text: 'Pick a DB', createdBy: owner.id, status: 'todo', blockedReason: 'Which DB?', blockedAt: new Date(), blockerInfo: { kind: 'question', options: ['pg'] } })
      .returning();
    const askId = `question-${n.id}`;
    // An answer from an earlier time this question was open.
    await setAnswer({ fleetId: fleet.id, mapId: map.id, askId }, {
      status: 'answered', answer: { action: 'answered', decision: 'sqlite' }, answeredBy: 'Dan', answeredAt: new Date(Date.now() - 3_600_000), writes: [], workerPending: false,
    });

    expect(await runDerivedQuestionSweep()).toBe(1);
    await vi.waitFor(async () => expect(await db.select().from(slackChannelPosts)).toHaveLength(1));
    expect(JSON.stringify(posts()[0].body.blocks)).toContain('Which DB?');
    expect(await sweepChannelPosts()).toBe(0);
    expect(await sweepChannelPosts(new Date(Date.now() + 24 * 3_600_000 + 60_000))).toBe(0);

    await db.update(nodes).set({ blockedReason: null, blockerInfo: null }).where(eq(nodes.id, n.id));
    expect(await sweepChannelPosts()).toBe(0); // one pass gone may be a blip
    expect(await sweepChannelPosts(new Date(Date.now() + 11 * 60_000))).toBe(1);
    expect(calls.filter((c) => c.method === 'chat.update').map((c) => c.body.text)).toEqual(['No longer open — Navy App: Pick a DB']);
  });

  it('a channel connected late gets the questions already open; pause/resume adds none twice; a move posts them in the new channel (#702)', async () => {
    const { owner, fleet, map } = await seed();
    // An earlier subscriber heard q1 already: the per-map ledger holds it.
    await createWebhook(map.id, { url: 'https://hub.example/ask', events: ['node.question'] }, owner.id);
    const pushed = await replaceAsks(fleet.id, map.id, [{ ask: ask('q1'), mapId: map.id }], {} as never);
    await emitOpenedAsks(pushed.opened);
    expect(posts()).toHaveLength(0);

    const sub = await createWebhook(map.id, { groupByTicket: false, slackChannel: 'C0123ABCD', events: ['node.question'] }, owner.id);
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0].body.channel).toBe('C0123ABCD');
    await vi.waitFor(async () => expect(await db.select().from(slackChannelPosts)).toHaveLength(1));

    await updateWebhook(sub, { active: false }, owner.id);
    const resumed = await updateWebhook({ ...sub, active: false }, { active: true }, owner.id);
    expect(await backfillOpenQuestions(sub.id, map.id)).toBe(0); // already shown there
    expect(posts()).toHaveLength(1);

    // Moved: the old channel's message says so and loses its buttons; the question goes to the new one.
    const moved = await updateWebhook(resumed!, { slackChannel: 'C0999ZZZZ' }, owner.id);
    await vi.waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[1].body.channel).toBe('C0999ZZZZ');
    const edits = () => calls.filter((c) => c.method === 'chat.update');
    expect(edits()[0].body).toMatchObject({ channel: 'C0123ABCD', text: 'Moved to another channel — Navy App: Payments' });

    // Paused: a backfill (one still running, too) posts nothing more.
    const paused = await updateWebhook(moved!, { active: false }, owner.id);
    expect(await backfillOpenQuestions(sub.id, map.id)).toBe(0);

    // Removed: its open question in the channel is closed first.
    await deleteWebhook(paused!, owner.id);
    expect(edits().at(-1)!.body).toMatchObject({ channel: 'C0999ZZZZ', text: 'Channel disconnected from MindBlown — Navy App: Payments' });
  });

  it('ticket.proposed: posted once with Approve / Reject; edited when decided elsewhere; a re-proposal is news again (#714)', async () => {
    const { owner, map } = await seed();
    const sub = await createWebhook(map.id, { groupByTicket: false, slackChannel: 'C0123ABCD', events: ['ticket.proposed'] }, owner.id);
    await createWebhook(map.id, { url: 'https://hub.example/hook', events: ['ticket.proposed'] }, owner.id);
    const [root] = await db.select().from(nodes).where(eq(nodes.mapId, map.id));
    const proposed: NodeApproval = { state: 'proposed', merge: 'pr-only', by: null, at: new Date().toISOString() };
    const [row] = await db
      .insert(nodes)
      .values({ mapId: map.id, parentId: root.id, text: 'Export CSV', createdBy: owner.id, status: 'todo', approval: proposed })
      .returning();
    const n = dbNodeToCore(row as unknown as Record<string, unknown>);
    const hooks = () => calls.filter((c) => c.method === 'https://hub.example/hook');

    await handleBroadcast(map.id, { type: 'node:created', node: n });
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0].body.text).toContain('Ticket waiting for approval: Navy App: Export CSV');
    const buttons = posts()[0].body.blocks!.find((b) => b.type === 'actions')!.elements!.map((e) => JSON.parse(e.value!));
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toEqual({ key: `approval:${map.id}:${n.id}`, ref: { kind: 'approval', mapId: map.id, nodeId: n.id, revision: n.revision }, sub: sub.id });
    await vi.waitFor(() => expect(hooks()).toHaveLength(1));
    expect(JSON.parse(JSON.stringify(hooks()[0].body))).toMatchObject({ event: 'ticket.proposed', data: { node: { id: n.id }, revision: n.revision } });
    await vi.waitFor(async () => {
      const [p] = await db.select().from(slackChannelPosts).where(eq(slackChannelPosts.subscriptionId, sub.id));
      expect(p).toMatchObject({ itemKey: `approval:${map.id}:${n.id}`, summary: 'Navy App: Export CSV', resolvedAt: null });
    });

    // Once per proposal: the same node broadcast again (an unrelated edit, a moved card) stays quiet.
    await handleBroadcast(map.id, { type: 'node:created', node: n });
    await handleBroadcast(map.id, { type: 'node:updated', nodeId: n.id, fields: ['approval'], node: n });
    await new Promise((r) => setTimeout(r, 20));
    expect(posts()).toHaveLength(1);
    expect(hooks()).toHaveLength(1);

    // Approved on the web (or in a DM): the channel message says who, without buttons.
    const approved = { ...n, approval: { state: 'approved', merge: 'pr-only', by: owner.id, at: new Date().toISOString() } } as CoreNode;
    await db.update(nodes).set({ approval: approved.approval }).where(eq(nodes.id, n.id));
    announceApproval({ node: approved, changedFields: ['approval'], writes: [] });
    await vi.waitFor(() => expect(calls.filter((c) => c.method === 'chat.update')).toHaveLength(1));
    const edit = calls.find((c) => c.method === 'chat.update')!.body;
    const [shown] = await db.select().from(slackChannelPosts).where(eq(slackChannelPosts.subscriptionId, sub.id));
    expect(edit).toMatchObject({ channel: 'C0123ABCD', ts: shown.ts, text: 'Dan approved the ticket — Navy App: Export CSV' });
    expect(shown.resolvedAt).not.toBeNull();
    expect(JSON.stringify(edit.blocks)).not.toContain('mb_approve');
    expect(await sweepChannelPosts()).toBe(0); // already closed

    // The decision broadcast forgets the proposal; sent back for approval later, it is news again.
    await handleBroadcast(map.id, { type: 'node:updated', nodeId: n.id, fields: ['approval'], node: approved });
    const back = { ...n, revision: n.revision + 1, approval: { ...proposed, at: new Date().toISOString() } } as CoreNode;
    await db.update(nodes).set({ approval: back.approval, revision: back.revision }).where(eq(nodes.id, n.id));
    await handleBroadcast(map.id, { type: 'node:updated', nodeId: n.id, fields: ['approval'], node: back });
    await vi.waitFor(() => expect(posts()).toHaveLength(2));
    await vi.waitFor(() => expect(hooks()).toHaveLength(2));
    const again = posts()[1].body.blocks!.find((b) => b.type === 'actions')!.elements!.map((e) => JSON.parse(e.value!));
    expect(again[0].ref.revision).toBe(n.revision + 1);
  });

  it('ticket.proposed is opt-in: subscriptions to "every event" (empty list), channel or URL, do not get it (#714)', async () => {
    const { owner, map } = await seed();
    await createWebhook(map.id, { groupByTicket: false, slackChannel: 'C0123ABCD' }, owner.id);
    await createWebhook(map.id, { url: 'https://hub.example/all' }, owner.id);
    await createWebhook(map.id, { groupByTicket: false, slackChannel: 'C0999ZZZZ', events: ['ticket.proposed'] }, owner.id);
    const [root] = await db.select().from(nodes).where(eq(nodes.mapId, map.id));
    const [row] = await db
      .insert(nodes)
      .values({ mapId: map.id, parentId: root.id, text: 'Export CSV', createdBy: owner.id, status: 'todo', approval: { state: 'proposed', merge: 'pr-only', by: null, at: new Date().toISOString() } })
      .returning();
    await handleBroadcast(map.id, { type: 'node:created', node: dbNodeToCore(row as unknown as Record<string, unknown>) });
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(posts().map((c) => c.body.channel)).toEqual(['C0999ZZZZ']);
    expect(calls.filter((c) => c.method === 'https://hub.example/all')).toHaveLength(0);
  });

  it('the sweep closes the old map\'s approval post when the ticket moved to another map — its buttons name the old one (#714)', async () => {
    const { owner, map } = await seed();
    await createWebhook(map.id, { groupByTicket: false, slackChannel: 'C0123ABCD', events: ['ticket.proposed'] }, owner.id);
    const [root] = await db.select().from(nodes).where(eq(nodes.mapId, map.id));
    const [row] = await db
      .insert(nodes)
      .values({ mapId: map.id, parentId: root.id, text: 'Export CSV', createdBy: owner.id, status: 'todo', approval: { state: 'proposed', merge: 'pr-only', by: null, at: new Date().toISOString() } })
      .returning();
    await handleBroadcast(map.id, { type: 'node:created', node: dbNodeToCore(row as unknown as Record<string, unknown>) });
    await vi.waitFor(async () => expect(await db.select().from(slackChannelPosts)).toHaveLength(1));

    const [other] = await db.insert(maps).values({ workspaceId: map.workspaceId, name: 'Other', createdBy: owner.id }).returning();
    await db.update(nodes).set({ mapId: other.id }).where(eq(nodes.id, row.id));
    expect(await sweepChannelPosts()).toBe(1);
    expect(calls.filter((c) => c.method === 'chat.update').map((c) => c.body.text)).toEqual(['Moved to another map — Navy App: Export CSV']);
    const [post] = await db.select().from(slackChannelPosts);
    expect(post.resolvedAt).not.toBeNull();
  });

  it('the sweep closes an approval post whose ticket stopped waiting past announceApproval: decided, finished, deleted (#714)', async () => {
    const { owner, map } = await seed();
    await createWebhook(map.id, { groupByTicket: false, slackChannel: 'C0123ABCD', events: ['ticket.proposed'] }, owner.id);
    const [root] = await db.select().from(nodes).where(eq(nodes.mapId, map.id));
    const proposed: NodeApproval = { state: 'proposed', merge: 'pr-only', by: null, at: new Date().toISOString() };
    const make = async (text: string) => {
      const [row] = await db.insert(nodes).values({ mapId: map.id, parentId: root.id, text, createdBy: owner.id, status: 'todo', approval: proposed }).returning();
      const n = dbNodeToCore(row as unknown as Record<string, unknown>);
      await handleBroadcast(map.id, { type: 'node:created', node: n });
      return n;
    };
    const [a, b, c, d] = [await make('A'), await make('B'), await make('C'), await make('D')];
    await vi.waitFor(async () => expect(await db.select().from(slackChannelPosts)).toHaveLength(4));

    expect(await sweepChannelPosts()).toBe(0); // all still waiting
    await db.update(nodes).set({ approval: { state: 'rejected', merge: 'pr-only', by: owner.id, at: new Date().toISOString() } }).where(eq(nodes.id, a.id));
    await db.update(nodes).set({ status: 'done' }).where(eq(nodes.id, b.id));
    await db.update(nodes).set({ deletedAt: new Date() }).where(eq(nodes.id, c.id));
    expect(await sweepChannelPosts()).toBe(3);
    expect(calls.filter((c2) => c2.method === 'chat.update').map((c2) => c2.body.text).sort()).toEqual([
      'Dan rejected the ticket — Navy App: A',
      'No longer waiting for approval — Navy App: B',
      'No longer waiting for approval — Navy App: C',
    ]);
    const open = await db.select().from(slackChannelPosts).where(eq(slackChannelPosts.itemKey, `approval:${map.id}:${d.id}`));
    expect(open[0].resolvedAt).toBeNull();
  });

  it('a very long question still fits Slack\'s 3000-character section', async () => {
    const { owner, fleet, map } = await seed();
    await createWebhook(map.id, { groupByTicket: false, slackChannel: 'C0123ABCD', events: ['node.question'] }, owner.id);
    const long = { ...ask('q9'), question: '<x>'.repeat(2000) } as Ask;
    await emitOpenedAsks((await replaceAsks(fleet.id, map.id, [{ ask: long, mapId: map.id }], {} as never)).opened);
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    const section = (posts()[0].body.blocks![0] as unknown as { text: { text: string } }).text.text;
    expect(section.length).toBeLessThanOrEqual(3000);
    expect(section).toMatch(/Open in MindBlown>$/);
  });

  it('ping posts a "connected" message; a channel the bot is not in fails with Slack\'s reason', async () => {
    const { owner, map } = await seed();
    const sub = await createWebhook(map.id, { groupByTicket: false, slackChannel: 'C0123ABCD' }, owner.id);
    const ok = await pingWebhook(sub.id, map.id);
    expect(ok).toMatchObject({ ok: true, status: 200 });
    expect(posts()[0].body).toMatchObject({ channel: 'C0123ABCD' });
    expect(posts()[0].body.text).toContain('MindBlown is connected');

    reply['chat.postMessage'] = { ok: false, error: 'not_in_channel' };
    const bad = await pingWebhook(sub.id, map.id);
    expect(bad).toMatchObject({ ok: false, retry: false, error: 'slack: not_in_channel' });
  });
});

describe('Slack channel targets: one thread per ticket', () => {
  beforeEach(async () => {
    await truncateAll(db);
    resetWebhooksForTests();
    startWebhooks({ sweepMs: 0 });
    vi.stubEnv('SLACK_BOT_TOKEN', 'xoxb-test');
    vi.stubEnv('SLACK_SIGNING_SECRET', 'sig');
    calls = [];
    reply = {};
    replyFor = () => undefined;
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
    setSlackChannelPauseForTests(async () => {});
    resetChannelMembersForTests();
    resetSlackPrReadsForTests();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetWebhooksForTests();
  });

  const parents = () => posts().filter((c) => !c.body.thread_ts);
  const replies = () => posts().filter((c) => c.body.thread_ts);
  const edits = () => calls.filter((c) => c.method === 'chat.update');
  const threads = () => db.select().from(slackTicketThreads);

  async function ticket(map: { id: string }, owner: { id: string }, text = 'Fix the refund retry') {
    const [root] = await db.select().from(nodes).where(eq(nodes.mapId, map.id));
    const [row] = await db.insert(nodes).values({ mapId: map.id, parentId: root.id, text, createdBy: owner.id, status: 'todo' }).returning();
    return dbNodeToCore(row as unknown as Record<string, unknown>);
  }
  const update = (mapId: string, node: CoreNode, fields: string[]) => handleBroadcast(mapId, { type: 'node:updated', nodeId: node.id, fields, node });

  it('the first event posts a parent with the live state; later events are thread replies; the parent is edited as the state changes; done ends it; a reopen starts a new parent', async () => {
    const { owner, map } = await seed();
    const sub = await createWebhook(map.id, { slackChannel: 'C0123ABCD', events: ['node.claimed', 'node.blocked', 'node.done', 'node.released'] }, owner.id);
    expect(sub.groupByTicket).toBe(true); // on for a new connection
    const n = await ticket(map, owner);

    await update(map.id, { ...n, claimedBySession: 'w-1' }, ['claimedBySession']);
    await vi.waitFor(() => expect(replies()).toHaveLength(1));
    expect(parents()).toHaveLength(1);
    const parent = parents()[0];
    expect(parent.body.text).toBe('▶️ Fix the refund retry — in progress');
    expect(JSON.stringify(parent.body.blocks)).toContain(`node=${n.id}|Fix the refund retry>`);
    expect(replies()[0].body).toMatchObject({ channel: 'C0123ABCD', thread_ts: parent.ts });
    expect(replies()[0].body.text).toContain('Started: Fix the refund retry');
    expect(replies()[0].body.reply_broadcast).toBeUndefined();
    expect(edits()).toHaveLength(0); // posted with its state: nothing to edit

    // Blocked: a reply in the same thread, the parent says so.
    await update(map.id, { ...n, claimedBySession: 'w-1', blockedReason: 'Waiting for the API key' }, ['blockedReason']);
    await vi.waitFor(() => expect(replies()).toHaveLength(2));
    expect(parents()).toHaveLength(1);
    expect(replies()[1].body).toMatchObject({ thread_ts: parent.ts });
    expect(replies()[1].body.text).toContain('Blocked: Fix the refund retry — Waiting for the API key');
    await vi.waitFor(() => expect(edits()).toHaveLength(1));
    expect(edits()[0].body).toMatchObject({ channel: 'C0123ABCD', ts: parent.ts, text: '⛔ Fix the refund retry — blocked' });

    // A PR opened (no event of its own): the parent shows it, the thread says so.
    await update(map.id, { ...n, claimedBySession: 'w-1', linkedPr: { number: 742, state: 'open', url: 'https://gh.example/pr/742' } as CoreNode['linkedPr'] }, ['linkedPr']);
    await vi.waitFor(() => expect(edits()).toHaveLength(2));
    expect(edits()[1].body.text).toBe('🔀 Fix the refund retry — PR #742 open');
    expect(replies()).toHaveLength(3);
    // The same PR state again: nothing new.
    await update(map.id, { ...n, claimedBySession: 'w-1', linkedPr: { number: 742, state: 'open', url: 'https://gh.example/pr/742' } as CoreNode['linkedPr'] }, ['linkedPr']);
    await new Promise((r) => setTimeout(r, 20));
    expect(replies()).toHaveLength(3);

    // Done: the last reply, the parent's final state, the thread over.
    await update(map.id, { ...n, status: 'done' }, ['status']);
    await vi.waitFor(() => expect(edits().map((e) => e.body.text)).toContain('✅ Fix the refund retry — done'));
    expect(parents()).toHaveLength(1);
    expect(replies().at(-1)!.body.thread_ts).toBe(parent.ts);
    await vi.waitFor(async () => expect((await threads())[0].closedAt).not.toBeNull());

    // Reopened and picked up again: a new parent, not a reply in the finished thread.
    await update(map.id, { ...n, status: 'todo', claimedBySession: 'w-2' }, ['claimedBySession']);
    await vi.waitFor(() => expect(parents()).toHaveLength(2));
    await vi.waitFor(() => expect(replies().at(-1)!.body.thread_ts).toBe(parents()[1].ts));
    expect(parents()[1].body.text).toBe('▶️ Fix the refund retry — in progress');
    const rows = await threads();
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.closedAt === null)).toHaveLength(1);
  });

  it('the events of one finish arriving apart go into the thread they ended — no second parent (Loke #357, 01.12.2026)', async () => {
    const { owner, map } = await seed();
    await createWebhook(map.id, { slackChannel: 'C0123ABCD', events: ['node.status_changed', 'node.done'] }, owner.id);
    const n = await ticket(map, owner);

    // Done twice, apart (status → done, then the done signal again): one parent, its thread holds both.
    await update(map.id, { ...n, status: 'done', percentComplete: 100 }, ['status']);
    await vi.waitFor(async () => expect((await threads())[0]?.closedAt).toBeTruthy());
    const before = replies().length;
    await update(map.id, { ...n, status: 'done', percentComplete: 100 }, ['status', 'percentComplete']);
    await vi.waitFor(() => expect(replies().length).toBeGreaterThan(before));
    expect(parents()).toHaveLength(1);
    expect(replies().every((r) => r.body.thread_ts === parents()[0].ts)).toBe(true);
    expect(await threads()).toHaveLength(1);

    // Reopened: a new parent as before — the finished thread only takes the same final state.
    await update(map.id, { ...n, status: 'in_progress', percentComplete: 20 }, ['status']);
    await vi.waitFor(() => expect(parents()).toHaveLength(2));
  });

  it('a question is a thread reply also sent to the channel, with its buttons; the ledger holds that reply, edited once answered', async () => {
    const { owner, fleet, map } = await seed();
    const sub = await createWebhook(map.id, { slackChannel: 'C0123ABCD', events: ['node.question'] }, owner.id);
    const n = await ticket(map, owner, 'Payments');
    const q = { ...ask('q1'), unblocks: { ...ask('q1').unblocks, node_id: n.id, node_title: 'Payments' } } as Ask;

    await emitOpenedAsks((await replaceAsks(fleet.id, map.id, [{ ask: q, mapId: map.id }], {} as never)).opened);
    await vi.waitFor(() => expect(replies()).toHaveLength(1));
    expect(parents()).toHaveLength(1);
    expect(parents()[0].body.text).toBe('❓ Payments — waiting on a person');
    const question = replies()[0];
    expect(question.body).toMatchObject({ thread_ts: parents()[0].ts, reply_broadcast: true });
    const buttons = question.body.blocks!.find((b) => b.type === 'actions')!.elements!.map((e) => JSON.parse(e.value!));
    expect(buttons[0]).toMatchObject({ key: `ask:${map.id}:q1`, decision: 'Stripe', sub: sub.id });
    await vi.waitFor(async () => {
      const [row] = await db.select().from(slackChannelPosts).where(eq(slackChannelPosts.subscriptionId, sub.id));
      expect(row).toMatchObject({ itemKey: `ask:${map.id}:q1`, ts: question.ts, resolvedAt: null });
    });

    // A broadcast reply is one message (one ts) in the thread and the channel: one edit changes both.
    await slackChannelAnswered(map.id, 'q1', { status: 'answered', answeredBy: 'Dan', answer: { action: 'answered', decision: 'Stripe' } });
    expect(edits()).toHaveLength(1);
    expect(edits()[0].body).toMatchObject({ channel: 'C0123ABCD', ts: question.ts, text: 'Dan answered: Stripe — Navy App: Payments' });
  });

  it('two simultaneous first events of a ticket post one parent; the thread is claimed before its parent is posted', async () => {
    const { owner, map } = await seed();
    const sub = await createWebhook(map.id, { slackChannel: 'C0123ABCD', events: ['node.claimed', 'node.blocked'] }, owner.id);
    const n = await ticket(map, owner);
    await Promise.all([
      update(map.id, { ...n, claimedBySession: 'w-1' }, ['claimedBySession']),
      update(map.id, { ...n, blockedReason: 'No key' }, ['blockedReason']),
    ]);
    await vi.waitFor(() => expect(replies().length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 30));
    expect(parents()).toHaveLength(1);
    expect(replies().every((r) => r.body.thread_ts === parents()[0].ts)).toBe(true);
    expect(await threads()).toHaveLength(1);

    // Another server process racing for a new ticket's thread: only one claim wins.
    const m = await ticket(map, owner, 'Other');
    const claim = () => claimThread({ subscriptionId: sub.id, mapId: map.id, nodeId: m.id, nodeText: 'Other', channel: 'C0123ABCD', stateLine: 'x' });
    const [a, b] = await Promise.all([claim(), claim()]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
  });

  it('a burst of one ticket is one thread reply; events of no ticket stay top-level', async () => {
    const { owner, map } = await seed();
    await createWebhook(map.id, { slackChannel: 'C0123ABCD', events: ['node.claimed', 'node.blocked', 'node.status_changed', 'queue.empty'] }, owner.id);
    const n = await ticket(map, owner);
    let release!: () => void;
    setSlackChannelPauseForTests(() => new Promise<void>((r) => (release = r)));
    await update(map.id, { ...n, claimedBySession: 'w-1' }, ['claimedBySession']);
    await vi.waitFor(() => expect(replies()).toHaveLength(1));
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await update(map.id, { ...n, claimedBySession: 'w-1', blockedReason: 'No key' }, ['blockedReason']);
    await update(map.id, { ...n, claimedBySession: 'w-1', blockedReason: 'No key', status: 'review' }, ['status']);
    await vi.waitFor(() => expect(slackChannelQueueLength('C0123ABCD')).toBe(2));
    release();
    await vi.waitFor(() => expect(replies()).toHaveLength(2));
    expect(replies()[1].body.text).toBe('2 updates from MindBlown');
    setSlackChannelPauseForTests(async () => {});

    await noteQueueState(map.id, true);
    await vi.waitFor(() => expect(parents()).toHaveLength(2));
    expect(parents()[1].body.text).toContain('Nothing left to pick up');
  });

  it('a deleted ticket ends its thread; removing the connection ends the rest', async () => {
    const { owner, map } = await seed();
    const sub = await createWebhook(map.id, { slackChannel: 'C0123ABCD', events: ['node.claimed'] }, owner.id);
    const a = await ticket(map, owner, 'Alpha');
    const b = await ticket(map, owner, 'Beta');
    await update(map.id, { ...a, claimedBySession: 'w-1' }, ['claimedBySession']);
    await update(map.id, { ...b, claimedBySession: 'w-2' }, ['claimedBySession']);
    await vi.waitFor(() => expect(replies()).toHaveLength(2));
    const [pa, pb] = parents();

    await handleBroadcast(map.id, { type: 'node:deleted', nodeId: a.id, deletedIds: [a.id] });
    await vi.waitFor(() => expect(edits()).toHaveLength(1));
    expect(edits()[0].body).toMatchObject({ ts: pa.ts, text: '🗑️ Alpha — deleted or moved off the map' });

    await deleteWebhook(sub, owner.id);
    expect(edits()).toHaveLength(2);
    expect(edits()[1].body).toMatchObject({ ts: pb.ts, text: '▶️ Beta — in progress · Channel disconnected from MindBlown' });
  });

  it('a parent deleted in Slack: the thread ends, the event opens a new parent and is its first reply — not a failure for 24 h', async () => {
    const { owner, map } = await seed();
    await createWebhook(map.id, { slackChannel: 'C0123ABCD', events: ['node.claimed', 'node.blocked'] }, owner.id);
    const n = await ticket(map, owner);
    await update(map.id, { ...n, claimedBySession: 'w-1' }, ['claimedBySession']);
    await vi.waitFor(() => expect(replies()).toHaveLength(1));
    const gone = parents()[0].ts;

    // Someone deleted the parent: a reply under it is refused.
    replyFor = (method, body) => (method === 'chat.postMessage' && body.thread_ts === gone ? { ok: false, error: 'thread_not_found' } : undefined);
    await update(map.id, { ...n, claimedBySession: 'w-1', blockedReason: 'No key' }, ['blockedReason']);
    await vi.waitFor(() => expect(parents()).toHaveLength(2));
    await vi.waitFor(() => expect(replies().at(-1)!.body.thread_ts).toBe(parents()[1].ts));
    expect(replies().at(-1)!.body.text).toContain('Blocked: Fix the refund retry — No key');
    expect(parents()[1].body.text).toBe('⛔ Fix the refund retry — blocked');
    await vi.waitFor(async () => {
      const rows = await threads();
      expect(rows).toHaveLength(2);
      expect(rows.find((r) => r.parentTs === gone)!.closedAt).not.toBeNull();
      expect(rows.find((r) => r.parentTs === parents()[1].ts)!.closedAt).toBeNull();
    });
  });

  it('the rejoin is only for a finish: a thread quiet for a day starts a new parent even in the same state', async () => {
    const { owner, map } = await seed();
    await createWebhook(map.id, { slackChannel: 'C0123ABCD', events: ['node.claimed', 'node.blocked'] }, owner.id);
    const n = await ticket(map, owner);
    await update(map.id, { ...n, claimedBySession: 'w-1' }, ['claimedBySession']);
    await vi.waitFor(() => expect(replies()).toHaveLength(1));
    // A day and more of quiet, then the same state again (another worker picks it up).
    await db.update(slackTicketThreads).set({ lastPostAt: new Date(Date.now() - 25 * 3_600_000) });
    await update(map.id, { ...n, claimedBySession: 'w-2' }, ['claimedBySession']);
    await vi.waitFor(() => expect(parents()).toHaveLength(2));
    await vi.waitFor(() => expect(replies().at(-1)!.body.thread_ts).toBe(parents()[1].ts));
  });

  it('a finished ticket whose parent was deleted: the rest of the finish opens a new parent, not the dead one', async () => {
    const { owner, map } = await seed();
    await createWebhook(map.id, { slackChannel: 'C0123ABCD', events: ['node.status_changed', 'node.done'] }, owner.id);
    const n = await ticket(map, owner);
    await update(map.id, { ...n, status: 'done', percentComplete: 100 }, ['status']);
    await vi.waitFor(async () => expect((await threads())[0]?.closedAt).toBeTruthy());
    const gone = parents()[0].ts;
    replyFor = (method, body) => (method === 'chat.postMessage' && body.thread_ts === gone ? { ok: false, error: 'thread_not_found' } : undefined);
    await update(map.id, { ...n, status: 'done', percentComplete: 100 }, ['status', 'percentComplete']);
    await vi.waitFor(() => expect(parents()).toHaveLength(2));
    await vi.waitFor(() => expect(replies().at(-1)!.body.thread_ts).toBe(parents()[1].ts));
  });

  it('recording the parent fails once: retried — the next event replies under the same parent, no second one', async () => {
    const { owner, map } = await seed();
    await createWebhook(map.id, { slackChannel: 'C0123ABCD', events: ['node.claimed', 'node.blocked'] }, owner.id);
    const n = await ticket(map, owner);
    vi.mocked(setParent).mockRejectedValueOnce(new Error('connection reset'));
    await update(map.id, { ...n, claimedBySession: 'w-1' }, ['claimedBySession']);
    await vi.waitFor(() => expect(replies()).toHaveLength(1));
    expect(replies()[0].body.thread_ts).toBe(parents()[0].ts);
    expect((await threads())[0].parentTs).toBe(parents()[0].ts);

    await update(map.id, { ...n, claimedBySession: 'w-1', blockedReason: 'No key' }, ['blockedReason']);
    await vi.waitFor(() => expect(replies()).toHaveLength(2));
    expect(parents()).toHaveLength(1);
    expect(replies()[1].body.thread_ts).toBe(parents()[0].ts);
  });

  it('recording the parent gives up: the ts is kept on the claim — after a restart the next event records it and replies under the same parent', async () => {
    const { owner, map } = await seed();
    await createWebhook(map.id, { slackChannel: 'C0123ABCD', events: ['node.claimed', 'node.blocked'] }, owner.id);
    const n = await ticket(map, owner);
    for (let i = 0; i < 5; i++) vi.mocked(setParent).mockRejectedValueOnce(new Error('connection reset'));
    await update(map.id, { ...n, claimedBySession: 'w-1' }, ['claimedBySession']);
    await vi.waitFor(() => expect(replies()).toHaveLength(1));
    expect(replies()[0].body.thread_ts).toBe(parents()[0].ts);
    expect((await threads())[0]).toMatchObject({ parentTs: null, pendingParentTs: parents()[0].ts });

    // A restart: nothing of this process's state is left; the claim is past stale.
    setSlackChannelPauseForTests(async () => {});
    await db.update(slackTicketThreads).set({ openedAt: new Date(Date.now() - 3_600_000) });

    await update(map.id, { ...n, claimedBySession: 'w-1', blockedReason: 'No key' }, ['blockedReason']);
    await vi.waitFor(() => expect(replies()).toHaveLength(2));
    expect(parents()).toHaveLength(1);
    expect(replies()[1].body.thread_ts).toBe(parents()[0].ts);
    expect((await threads())[0]).toMatchObject({ parentTs: parents()[0].ts, pendingParentTs: null });
  });

  it("a ticket's question waiting in the queue keeps its place: later plain events of that ticket are not grouped ahead of it", async () => {
    const { owner, fleet, map } = await seed();
    await createWebhook(map.id, { slackChannel: 'C0123ABCD', events: ['node.claimed', 'node.blocked', 'node.status_changed', 'node.question'] }, owner.id);
    const n = await ticket(map, owner, 'Payments');
    let hold = true;
    let release: (() => void) | undefined;
    setSlackChannelPauseForTests(() => (hold ? new Promise<void>((r) => (release = r)) : Promise.resolve()));
    await update(map.id, { ...n, claimedBySession: 'w-1' }, ['claimedBySession']);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    // Queued behind it, in this order: blocked, a question of the ticket, a status change.
    await update(map.id, { ...n, claimedBySession: 'w-1', blockedReason: 'No key' }, ['blockedReason']);
    await vi.waitFor(() => expect(slackChannelQueueLength('C0123ABCD')).toBe(1));
    const q = { ...ask('q1'), unblocks: { ...ask('q1').unblocks, node_id: n.id, node_title: 'Payments' } } as Ask;
    await emitOpenedAsks((await replaceAsks(fleet.id, map.id, [{ ask: q, mapId: map.id }], {} as never)).opened);
    await vi.waitFor(() => expect(slackChannelQueueLength('C0123ABCD')).toBe(2));
    await update(map.id, { ...n, claimedBySession: 'w-1', blockedReason: 'No key', status: 'review' }, ['status']);
    await vi.waitFor(() => expect(slackChannelQueueLength('C0123ABCD')).toBe(3));
    hold = false;
    release!();
    await vi.waitFor(() => expect(replies()).toHaveLength(4));
    const texts = replies().map((r) => r.body.text ?? '');
    expect(texts[1]).toContain('Blocked: Payments');
    expect(replies()[2].body.reply_broadcast).toBe(true); // the question, in its place
    expect(texts[3]).not.toContain('Blocked');
    expect(replies().every((r) => r.body.thread_ts === parents()[0].ts)).toBe(true);
  });

  it('the toggle: off is one top-level message per event, as before; REST round-trips it', async () => {
    const { owner, map } = await seed();
    const sub = await createWebhook(map.id, { slackChannel: 'C0123ABCD', events: ['node.claimed'], groupByTicket: false }, owner.id);
    expect(sub.groupByTicket).toBe(false);
    expect((await listWebhooks(map.id))[0].groupByTicket).toBe(false);
    const n = await ticket(map, owner);
    await update(map.id, { ...n, claimedBySession: 'w-1' }, ['claimedBySession']);
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0].body.thread_ts).toBeUndefined();
    expect(posts()[0].body.text).toContain('Started: Fix the refund retry');
    expect(await threads()).toHaveLength(0);

    const on = await updateWebhook(sub, { groupByTicket: true }, owner.id);
    expect(on?.groupByTicket).toBe(true);
    await expect(updateWebhook(sub, { groupByTicket: 'yes' }, owner.id)).rejects.toThrow(WebhookValidationError);
    // A URL target: off unless asked.
    expect((await createWebhook(map.id, { url: 'https://hub.example/x' }, owner.id)).groupByTicket).toBe(false);
  });
});

describe("the answerer in the map's channel gets no DM — the channel post @-mentions them (#855)", () => {
  beforeEach(async () => {
    await truncateAll(db);
    resetWebhooksForTests();
    startWebhooks({ sweepMs: 0 });
    vi.stubEnv('SLACK_BOT_TOKEN', 'xoxb-test');
    vi.stubEnv('SLACK_SIGNING_SECRET', 'sig');
    calls = [];
    reply = {};
    replyFor = () => undefined;
    vi.stubGlobal('fetch', fetchMock);
    setSlackChannelPauseForTests(async () => {});
    resetChannelMembersForTests();
    resetSlackPrReadsForTests();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetWebhooksForTests();
  });

  const round = () => runSlackRound({ openItems: openSlackItemsForUser, pause: async () => {} });
  const dmsTo = (u: string) => posts().filter((c) => c.body.channel === u);

  /** Dan (the owner, answerer "Dan") linked as U0DAN0001; the map's channel hears its questions; q1 asked of Dan. */
  async function setup() {
    const s = await seed();
    await db.insert(slackLinks).values({ userId: s.owner.id, slackUserId: 'U0DAN0001', verifiedAt: new Date(), seededAt: new Date() });
    await createWebhook(s.map.id, { groupByTicket: false, slackChannel: 'C0123ABCD', events: ['node.question'] }, s.owner.id);
    const ask1 = async () => {
      const pushed = await replaceAsks(s.fleet.id, s.map.id, [{ ask: ask('q1'), mapId: s.map.id }], {} as never);
      await emitOpenedAsks(pushed.opened);
      await vi.waitFor(async () => expect(await db.select().from(slackChannelPosts)).toHaveLength(1));
      return posts().find((c) => c.body.channel === 'C0123ABCD')!.body;
    };
    return { ...s, ask1 };
  }

  it('in the channel: the post @-mentions them, no DM', async () => {
    const { ask1 } = await setup();
    reply['conversations.members'] = { ok: true, members: ['U0OTHER01', 'U0DAN0001'] };
    const post = await ask1();
    expect(post.text).toContain('Question for <@U0DAN0001>');
    const r = await round();
    expect(r.errors).toEqual([]);
    expect(dmsTo('U0DAN0001')).toEqual([]);
    // Membership is read once and kept (10 min): the post and the sweep share it.
    expect(calls.filter((c) => c.method === 'conversations.members')).toHaveLength(1);
  });

  it('not in the channel: named in the post, DMed as before', async () => {
    const { ask1 } = await setup();
    reply['conversations.members'] = { ok: true, members: ['U0OTHER01'] };
    const post = await ask1();
    expect(post.text).toContain('Question for Dan');
    expect(post.text).not.toContain('<@');
    await round();
    expect(dmsTo('U0DAN0001').map((c) => c.body.text)).toEqual([expect.stringContaining('Question for you')]);
  });

  it('membership cannot be read (scope missing): DMed — a question is never lost', async () => {
    const { ask1 } = await setup();
    reply['conversations.members'] = { ok: false, error: 'missing_scope' };
    const post = await ask1();
    expect(post.text).toContain('Question for Dan');
    await round();
    expect(dmsTo('U0DAN0001')).toHaveLength(1);
  });

  it('an open DM of a question the channel now covers is closed on the sweep', async () => {
    const { ask1 } = await setup();
    reply['conversations.members'] = { ok: false, error: 'missing_scope' };
    await ask1();
    await round();
    const [dm] = dmsTo('U0DAN0001');
    expect(dm).toBeDefined();

    // The scope is granted: Dan is in the channel — his DM is closed, no new one.
    resetChannelMembersForTests();
    reply['conversations.members'] = { ok: true, members: ['U0DAN0001'] };
    const r = await round();
    expect(r.resolved).toBe(1);
    expect(dmsTo('U0DAN0001')).toHaveLength(1);
    const edit = calls.filter((c) => c.method === 'chat.update').at(-1)!;
    expect(edit.body).toMatchObject({ channel: 'U0DAN0001', ts: dm.ts });
    expect(edit.body.text).toContain('No longer waiting on you');
  });
});
