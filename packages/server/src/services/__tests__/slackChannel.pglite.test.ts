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

import { db } from '../../db/connection.js';
import { users, workspaces, maps, nodes, fleets, slackChannelPosts, webhookSubscriptions } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { dbNodeToCore } from '../../db/helpers.js';
import { replaceAsks } from '../../db/asks.js';
import {
  createWebhook,
  emitOpenedAsks,
  handleBroadcast,
  listWebhooks,
  pingWebhook,
  resetWebhooksForTests,
  startWebhooks,
  updateWebhook,
  WebhookValidationError,
} from '../webhooks.js';
import { setSlackChannelPauseForTests, slackChannelAnswered, slackChannelQueueLength } from '../slackChannel.js';
import type { Ask } from '@mindblown/core';

interface Call {
  method: string;
  body: { channel?: string; ts?: string; text?: string; blocks?: Array<{ type: string; elements?: Array<{ value?: string }> }> };
}
let calls: Call[] = [];
let reply: Record<string, unknown> = {};
let ts = 0;
const fetchMock = vi.fn(async (url: string, init: { body: string }) => {
  const method = url.replace('https://slack.com/api/', '');
  calls.push({ method, body: JSON.parse(init.body) });
  const r = reply[method] ?? { ok: true, channel: JSON.parse(init.body).channel, ts: `${++ts}.0001` };
  return new Response(JSON.stringify(r), { status: 200, headers: { 'content-type': 'application/json' } });
});
const posts = () => calls.filter((c) => c.method === 'chat.postMessage');

async function seed() {
  const [owner] = await db.insert(users).values({ email: 'o@example.com', name: 'Dan Owner' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: 'W', slug: `w-${Math.random()}`, ownerId: owner.id }).returning();
  const [fleet] = await db.insert(fleets).values({ name: 'F', ownerId: owner.id }).returning();
  const [map] = await db.insert(maps).values({ workspaceId: ws.id, name: 'Navy App', createdBy: owner.id, fleetId: fleet.id }).returning();
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: 'root', createdBy: owner.id }).returning();
  const leaf = async (text: string) => {
    const [n] = await db.insert(nodes).values({ mapId: map.id, parentId: root.id, text, createdBy: owner.id, status: 'done' }).returning();
    return dbNodeToCore(n as unknown as Record<string, unknown>);
  };
  return { owner, fleet, map, leaf };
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
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
    setSlackChannelPauseForTests(async () => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetWebhooksForTests();
  });

  it('create: a channel id instead of a URL; refused without a bot token, with both, or with a bad id', async () => {
    const { owner, map } = await seed();
    const sub = await createWebhook(map.id, { slackChannel: 'C0123ABCD', events: ['node.question'] }, owner.id);
    expect(sub).toMatchObject({ url: 'slack:C0123ABCD', slackChannel: 'C0123ABCD' });
    expect((await listWebhooks(map.id))[0]).toMatchObject({ slackChannel: 'C0123ABCD' });

    await expect(createWebhook(map.id, { slackChannel: '#general' }, owner.id)).rejects.toThrow(WebhookValidationError);
    await expect(createWebhook(map.id, { slackChannel: 'C0123ABCD', url: 'https://x.example' }, owner.id)).rejects.toThrow(/not both/);
    const moved = await updateWebhook(sub, { slackChannel: 'C0999ZZZZ' }, owner.id);
    expect(moved?.slackChannel).toBe('C0999ZZZZ');
    vi.stubEnv('SLACK_BOT_TOKEN', '');
    await expect(createWebhook(map.id, { slackChannel: 'C0123ABCD' }, owner.id)).rejects.toThrow(/not configured/);
  });

  it('node.question posts once with answer buttons for the channel; edited once answered, from anywhere', async () => {
    const { owner, fleet, map } = await seed();
    const sub = await createWebhook(map.id, { slackChannel: 'C0123ABCD', events: ['node.question'] }, owner.id);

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

  it('a burst of plain events in one channel goes out as one digest; the first goes alone', async () => {
    const { owner, map, leaf } = await seed();
    await createWebhook(map.id, { slackChannel: 'C0123ABCD', events: ['node.done'] }, owner.id);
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

  it('ping posts a "connected" message; a channel the bot is not in fails with Slack\'s reason', async () => {
    const { owner, map } = await seed();
    const sub = await createWebhook(map.id, { slackChannel: 'C0123ABCD' }, owner.id);
    const ok = await pingWebhook(sub.id, map.id);
    expect(ok).toMatchObject({ ok: true, status: 200 });
    expect(posts()[0].body).toMatchObject({ channel: 'C0123ABCD' });
    expect(posts()[0].body.text).toContain('MindBlown is connected');

    reply['chat.postMessage'] = { ok: false, error: 'not_in_channel' };
    const bad = await pingWebhook(sub.id, map.id);
    expect(bad).toMatchObject({ ok: false, retry: false, error: 'slack: not_in_channel' });
  });
});
