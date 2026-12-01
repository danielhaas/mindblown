/**
 * POST /api/slack/events (#705) on the real route and the real
 * services/slackEvents. Mocked below it: the Slack link, map and
 * permission stores and the Slack Web API. The chat is a stub
 * /api/ai/chat on the same app — the route injects into it like the real one.
 * The signature check runs for real.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';

const SECRET = 'test-signing-secret';

const m = vi.hoisted(() => ({
  linkedPerson: vi.fn(),
  userEmail: vi.fn(),
  channelMapIds: vi.fn(),
  listMapsForUser: vi.fn(),
  getPermission: vi.fn(),
  slackCall: vi.fn(),
  threads: new Map<string, { mapId: string | null; messages: unknown[]; updatedAt: Date }>(),
  /** Ticket threads of connected channels: `channel|parentTs` → row. */
  ticketThreads: new Map<string, { subscriptionId: string; mapId: string; nodeId: string; nodeText: string; lastPostAt: Date }>(),
  subs: new Map<string, { active: boolean; groupByTicket: boolean; url: string; mapId: string | null; workspaceId: string }>(),
  /** Map → its workspace. */
  mapWorkspace: new Map<string, string>(),
  chatBodies: [] as unknown[],
  chatReply: 'event: delta\ndata: {"content":"**2 blocked**: see [Pay](https://x.example/p)"}\n\nevent: done\ndata: {}\n\n',
}));

vi.mock('../../db/slack.js', () => ({
  linkedPerson: m.linkedPerson,
  userEmail: m.userEmail,
  getThread: async (channel: string, key: string) => m.threads.get(`${channel}|${key}`) ?? null,
  saveThread: async (channel: string, key: string, mapId: string, messages: unknown[]) => {
    m.threads.set(`${channel}|${key}`, { mapId, messages, updatedAt: new Date() });
  },
}));
vi.mock('../../db/slackChannel.js', () => ({ channelMapIds: m.channelMapIds }));
vi.mock('../../db/slackTicketThreads.js', () => ({
  threadByParent: async (channel: string, ts: string) => m.ticketThreads.get(`${channel}|${ts}`) ?? null,
}));
vi.mock('../../db/webhooks.js', () => ({
  getSubscription: async (id: string) => m.subs.get(id) ?? null,
  workspaceOfMap: async (id: string) => m.mapWorkspace.get(id) ?? null,
}));
vi.mock('../../db/maps.js', () => ({ listMapsForUser: m.listMapsForUser }));
vi.mock('../../db/permissions.js', () => ({ getPermission: m.getPermission, hasPermission: (p: string | null) => !!p }));
vi.mock('../../lib/slack.js', async (orig) => ({ ...(await orig<typeof import('../../lib/slack.js')>()), slackCall: m.slackCall }));

import { slackEventRoutes, chatFromSse } from '../slackEvents.js';
import { namesMap, resetSlackEventsForTests, startsWithName, toSlackMrkdwn } from '../../services/slackEvents.js';

const LOKE = { id: 'm-loke', name: 'Loke-Support', createdBy: 'u1', archivedAt: null };
const NAVY = { id: 'm-navy', name: 'Navy App', createdBy: 'u1', archivedAt: null };

function signed(body: unknown, opts: { secret?: string; headers?: Record<string, string> } = {}) {
  const raw = JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `v0=${createHmac('sha256', opts.secret ?? SECRET).update(`v0:${ts}:${raw}`).digest('hex')}`;
  return {
    method: 'POST' as const,
    url: '/api/slack/events',
    headers: { 'content-type': 'application/json', 'x-slack-request-timestamp': ts, 'x-slack-signature': sig, ...opts.headers },
    payload: raw,
  };
}

const mention = (text: string, over: Record<string, unknown> = {}) => ({
  type: 'event_callback',
  event_id: `Ev${Math.random()}`,
  event: { type: 'app_mention', user: 'U0DAN', text, channel: 'C0LOKE', ts: '100.1', ...over },
});

const posts = () => m.slackCall.mock.calls.filter((c) => c[0] === 'chat.postMessage').map((c) => c[1] as Record<string, string>);
const updates = () => m.slackCall.mock.calls.filter((c) => c[0] === 'chat.update').map((c) => c[1] as Record<string, string>);

let app: FastifyInstance;
beforeEach(async () => {
  vi.stubEnv('SLACK_BOT_TOKEN', 'xoxb-test');
  vi.stubEnv('SLACK_SIGNING_SECRET', SECRET);
  resetSlackEventsForTests();
  for (const f of [m.linkedPerson, m.userEmail, m.channelMapIds, m.listMapsForUser, m.getPermission, m.slackCall]) f.mockReset();
  m.chatBodies = [];
  m.threads.clear();
  m.ticketThreads.clear();
  m.subs.clear();
  m.mapWorkspace.clear();
  m.linkedPerson.mockResolvedValue('u1');
  m.userEmail.mockResolvedValue('dan@example.com');
  m.channelMapIds.mockResolvedValue(['m-loke']);
  m.listMapsForUser.mockResolvedValue([LOKE, NAVY]);
  m.getPermission.mockResolvedValue('edit');
  m.slackCall.mockImplementation(async (method: string, body: { channel: string }) => ({ ok: true, channel: body.channel, ts: `${method}-ts` }));
  app = Fastify();
  app.post('/api/ai/chat', async (req, reply) => {
    m.chatBodies.push({ auth: req.headers.authorization, body: req.body });
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream' });
    reply.raw.end(m.chatReply);
  });
  await app.register(slackEventRoutes);
});
afterEach(async () => {
  await app.close();
  vi.unstubAllEnvs();
});

const settle = () => vi.waitFor(() => expect(updates().length + posts().length).toBeGreaterThan(0));

describe('POST /api/slack/events', () => {
  it('answers the url_verification challenge; a bad signature is a 401; no Slack setup is a 404', async () => {
    const ok = await app.inject(signed({ type: 'url_verification', challenge: 'abc' }));
    expect(ok.json()).toEqual({ challenge: 'abc' });
    expect((await app.inject(signed({ type: 'url_verification', challenge: 'x' }, { secret: 'wrong' }))).statusCode).toBe(401);
    vi.stubEnv('SLACK_SIGNING_SECRET', '');
    expect((await app.inject(signed({ type: 'url_verification', challenge: 'x' }))).statusCode).toBe(404);
  });

  it('an @mention in a channel connected to one map: the chat runs as the person on that map, the answer replaces the placeholder in the thread', async () => {
    const res = await app.inject(signed(mention('<@U0BOT> what is blocked?')));
    expect(res.statusCode).toBe(200);
    await vi.waitFor(() => expect(updates()).toHaveLength(1));
    expect(posts()[0]).toMatchObject({ channel: 'C0LOKE', thread_ts: '100.1', text: '_Looking at Loke-Support…_' });
    expect(m.chatBodies[0]).toMatchObject({ body: { mapId: 'm-loke', surface: 'slack', messages: [{ role: 'user', content: 'what is blocked?' }] } });
    expect((m.chatBodies[0] as { auth: string }).auth).toMatch(/^Bearer ey/);
    expect(updates()[0]).toMatchObject({ channel: 'C0LOKE', ts: 'chat.postMessage-ts', text: '*Loke-Support* · *2 blocked*: see <https://x.example/p|Pay>' });
  });

  it('a DM: the map named in the message; without one and nothing to go on, it asks which', async () => {
    await app.inject(signed(mention('navy app: what is the status?', { type: 'message', channel_type: 'im', channel: 'D0DM', user: 'U0NEW' })));
    await vi.waitFor(() => expect(updates()).toHaveLength(1));
    expect(m.chatBodies[0]).toMatchObject({ body: { mapId: 'm-navy' } });

    m.slackCall.mockClear();
    await app.inject(signed(mention('what is the status?', { type: 'message', channel_type: 'im', channel: 'D0OTHERDM', user: 'U0OTHER' })));
    await settle();
    expect(posts()[0].text).toMatch(/^Which map\? Start with its name/);
    expect(m.chatBodies).toHaveLength(1);
  });

  it('an unlinked Slack user is told how to link; the bot\'s own messages, edits and Slack retries are ignored', async () => {
    m.linkedPerson.mockResolvedValue(null);
    await app.inject(signed(mention('<@U0BOT> hi')));
    await settle();
    expect(posts()[0].text).toMatch(/Settings → Slack/);

    m.slackCall.mockClear();
    await app.inject(signed(mention('x', { bot_id: 'B1' })));
    await app.inject(signed(mention('x', { subtype: 'message_changed' })));
    const twice = mention('<@U0BOT> again');
    await app.inject(signed(twice));
    await app.inject(signed(twice));
    await settle();
    await new Promise((r) => setTimeout(r, 20));
    expect(posts()).toHaveLength(1); // only the one new event, once — a Slack retry carries the same event id
  });

  it('in a channel only its connected maps — another map, or a channel with none, is refused (the answer would be read by everyone there)', async () => {
    await app.inject(signed(mention('<@U0BOT> Navy App: what is the status?')));
    await settle();
    expect(posts()[0].text).toBe('In this channel I only talk about Loke-Support — ask me about that map in a DM.');

    m.slackCall.mockClear();
    m.channelMapIds.mockResolvedValue([]);
    await app.inject(signed(mention('<@U0BOT> status?')));
    await settle();
    expect(posts()[0].text).toMatch(/^This channel is not connected to a map/);
    expect(m.chatBodies).toHaveLength(0);
  });

  it('a channel thread remembers: a follow-up @mention gets the earlier turns and stays on the thread\'s map', async () => {
    m.channelMapIds.mockResolvedValue(['m-loke', 'm-navy']);
    await app.inject(signed(mention('<@U0BOT> Navy App: what is blocked?')));
    await vi.waitFor(() => expect(updates()).toHaveLength(1));
    // In the thread under it, no map named: the thread's map, with the conversation so far.
    await app.inject(signed(mention('<@U0BOT> and who owns it?', { ts: '100.9', thread_ts: '100.1' })));
    await vi.waitFor(() => expect(updates()).toHaveLength(2));
    expect(m.chatBodies[1]).toMatchObject({
      body: {
        mapId: 'm-navy',
        messages: [
          { role: 'user', content: 'Navy App: what is blocked?' },
          { role: 'assistant', content: '**2 blocked**: see [Pay](https://x.example/p)' },
          { role: 'user', content: 'and who owns it?' },
        ],
      },
    });
    expect(posts()[1]).toMatchObject({ thread_ts: '100.1' });
  });

  it('a reply in the thread without @MindBlown is answered while the conversation is fresh; other channel messages are dropped', async () => {
    const msg = (text: string, over: Record<string, unknown> = {}) => mention(text, { type: 'message', channel_type: 'channel', ...over });
    await app.inject(signed(mention('<@U0BOT> what is blocked?')));
    await vi.waitFor(() => expect(updates()).toHaveLength(1));

    // The answer to its question, no mention: same thread, earlier turns, same map.
    await app.inject(signed(msg('the payments one', { ts: '100.5', thread_ts: '100.1' })));
    await vi.waitFor(() => expect(updates()).toHaveLength(2));
    expect(m.chatBodies[1]).toMatchObject({ body: { mapId: 'm-loke', messages: [{}, {}, { role: 'user', content: 'the payments one' }] } });
    expect(posts()[1]).toMatchObject({ thread_ts: '100.1' });
    // "Also send to channel" is still a reply.
    await app.inject(signed(msg('and the refunds one', { ts: '100.55', thread_ts: '100.1', subtype: 'thread_broadcast' })));
    await vi.waitFor(() => expect(updates()).toHaveLength(3));

    const before = m.slackCall.mock.calls.length;
    // A reply that @mentions the bot comes as app_mention too: the message copy is skipped.
    await app.inject(signed(msg('<@U0BOT> and who owns it?', { ts: '100.6', thread_ts: '100.1' })));
    // A colleague @mentioned: people talking to each other.
    await app.inject(signed(msg('<@U0ALICE> can you check?', { ts: '100.65', thread_ts: '100.1' })));
    await app.inject(signed(msg('<@U0ALICE|alice>', { ts: '100.66', thread_ts: '100.1' })));
    // A top-level channel message, and a reply in a thread that is not MindBlown's: dropped.
    await app.inject(signed(msg('lunch?', { ts: '200.1' })));
    await app.inject(signed(msg('agreed', { ts: '300.2', thread_ts: '300.1' })));
    // An unlinked writer in MindBlown's thread: dropped, no "link your account" reply to people talking among themselves.
    m.linkedPerson.mockResolvedValueOnce(null);
    await app.inject(signed(msg('nice', { ts: '100.7', thread_ts: '100.1', user: 'U0GUEST' })));
    // A conversation quiet for more than 30 minutes: dropped.
    m.threads.get('C0LOKE|100.1')!.updatedAt = new Date(Date.now() - 31 * 60_000);
    await app.inject(signed(msg('still there?', { ts: '100.8', thread_ts: '100.1' })));
    await new Promise((r) => setTimeout(r, 30));
    expect(m.slackCall.mock.calls.length).toBe(before);
    expect(m.chatBodies).toHaveLength(3);
  });

  it("a reply in a ticket's thread (one thread per ticket) reaches the chat on that ticket's map, the first turn naming the ticket", async () => {
    const msg = (text: string, over: Record<string, unknown> = {}) => mention(text, { type: 'message', channel_type: 'channel', ...over });
    m.channelMapIds.mockResolvedValue(['m-loke', 'm-navy']);
    m.subs.set('sub-1', { active: true, groupByTicket: true, url: 'slack:C0LOKE', mapId: 'm-navy', workspaceId: 'w1' });
    m.ticketThreads.set('C0LOKE|500.1', { subscriptionId: 'sub-1', mapId: 'm-navy', nodeId: 'node-742', nodeText: 'Fix the refund retry', lastPostAt: new Date() });

    await app.inject(signed(msg('why is this blocked?', { ts: '500.2', thread_ts: '500.1' })));
    await vi.waitFor(() => expect(updates()).toHaveLength(1));
    // Two maps are connected here: the thread's ticket decides which.
    const first = m.chatBodies[0] as { body: { mapId: string; messages: Array<{ role: string; content: string }> } };
    expect(first.body.mapId).toBe('m-navy');
    expect(first.body.messages).toHaveLength(1);
    expect(first.body.messages[0].content).toContain('node id node-742');
    expect(first.body.messages[0].content).toContain('"Fix the refund retry"');
    expect(first.body.messages[0].content).toMatch(/why is this blocked\?$/);
    expect(posts()[0]).toMatchObject({ channel: 'C0LOKE', thread_ts: '500.1' });

    // The follow-up continues the conversation (its first turn still names the ticket).
    await app.inject(signed(msg('and who has it?', { ts: '500.3', thread_ts: '500.1' })));
    await vi.waitFor(() => expect(updates()).toHaveLength(2));
    const second = m.chatBodies[1] as { body: { mapId: string; messages: Array<{ content: string }> } };
    expect(second.body.mapId).toBe('m-navy');
    expect(second.body.messages).toHaveLength(3);
    expect(second.body.messages[2].content).toBe('and who has it?');

    const before = m.slackCall.mock.calls.length;
    // A colleague @mentioned: not for MindBlown.
    await app.inject(signed(msg('<@U0ALICE> can you look?', { ts: '500.4', thread_ts: '500.1' })));
    // A ticket thread quiet for more than 30 minutes (since the last post in it): dropped.
    m.ticketThreads.set('C0LOKE|600.1', { subscriptionId: 'sub-1', mapId: 'm-navy', nodeId: 'node-9', nodeText: 'Old', lastPostAt: new Date(Date.now() - 31 * 60_000) });
    await app.inject(signed(msg('still there?', { ts: '600.2', thread_ts: '600.1' })));
    // A ticket thread of a connection that left this channel (or stopped grouping): dropped.
    m.subs.set('sub-2', { active: true, groupByTicket: true, url: 'slack:C0OTHER', mapId: 'm-navy', workspaceId: 'w1' });
    m.ticketThreads.set('C0LOKE|700.1', { subscriptionId: 'sub-2', mapId: 'm-navy', nodeId: 'node-7', nodeText: 'Moved', lastPostAt: new Date() });
    await app.inject(signed(msg('hello?', { ts: '700.2', thread_ts: '700.1' })));
    // A ticket thread of a connection that no longer covers the ticket's map (another map's connection): dropped.
    m.subs.set('sub-3', { active: true, groupByTicket: true, url: 'slack:C0LOKE', mapId: 'm-loke', workspaceId: 'w1' });
    m.ticketThreads.set('C0LOKE|750.1', { subscriptionId: 'sub-3', mapId: 'm-navy', nodeId: 'node-75', nodeText: 'Elsewhere', lastPostAt: new Date() });
    await app.inject(signed(msg('hello?', { ts: '750.2', thread_ts: '750.1' })));
    await new Promise((r) => setTimeout(r, 30));
    expect(m.slackCall.mock.calls.length).toBe(before);
    expect(m.chatBodies).toHaveLength(2);

  });

  it("a reply in a ticket thread of a workspace-wide connection: answered on the ticket's map if the writer can see it and the map is in that workspace", async () => {
    const msg = (text: string, over: Record<string, unknown> = {}) => mention(text, { type: 'message', channel_type: 'channel', ...over });
    // A workspace-wide connection is not a map connection: channelMapIds has none for this channel.
    m.channelMapIds.mockResolvedValue([]);
    m.subs.set('sub-ws', { active: true, groupByTicket: true, url: 'slack:C0LOKE', mapId: null, workspaceId: 'w1' });
    m.mapWorkspace.set('m-navy', 'w1');
    m.ticketThreads.set('C0LOKE|900.1', { subscriptionId: 'sub-ws', mapId: 'm-navy', nodeId: 'node-90', nodeText: 'Fix the refund retry', lastPostAt: new Date() });

    await app.inject(signed(msg('why is this blocked?', { ts: '900.2', thread_ts: '900.1' })));
    await vi.waitFor(() => expect(updates()).toHaveLength(1));
    const first = m.chatBodies[0] as { body: { mapId: string; messages: Array<{ content: string }> } };
    expect(first.body.mapId).toBe('m-navy');
    expect(first.body.messages[0].content).toContain('node id node-90');
    expect(posts()[0]).toMatchObject({ channel: 'C0LOKE', thread_ts: '900.1' });

    // A writer who cannot see the ticket's map: told so, no chat.
    m.listMapsForUser.mockResolvedValue([LOKE]);
    await app.inject(signed(msg('and now?', { ts: '900.3', thread_ts: '900.1' })));
    await vi.waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[1].text).toMatch(/not connected to a map you can see/);
    expect(m.chatBodies).toHaveLength(1);

    // The map moved to another workspace: the connection no longer covers it — dropped unread.
    m.listMapsForUser.mockResolvedValue([LOKE, NAVY]);
    m.mapWorkspace.set('m-navy', 'w2');
    m.ticketThreads.set('C0LOKE|950.1', { subscriptionId: 'sub-ws', mapId: 'm-navy', nodeId: 'node-95', nodeText: 'Moved map', lastPostAt: new Date() });
    const before = m.slackCall.mock.calls.length;
    await app.inject(signed(msg('hello?', { ts: '950.2', thread_ts: '950.1' })));
    await new Promise((r) => setTimeout(r, 30));
    expect(m.slackCall.mock.calls.length).toBe(before);
    expect(m.chatBodies).toHaveLength(1);
  });

  it('an @mention in a ticket thread of a workspace-wide connection: answered on the ticket\'s map, with the same view check', async () => {
    m.channelMapIds.mockResolvedValue([]);
    m.subs.set('sub-ws', { active: true, groupByTicket: true, url: 'slack:C0LOKE', mapId: null, workspaceId: 'w1' });
    m.mapWorkspace.set('m-navy', 'w1');
    m.ticketThreads.set('C0LOKE|900.1', { subscriptionId: 'sub-ws', mapId: 'm-navy', nodeId: 'node-90', nodeText: 'Fix the refund retry', lastPostAt: new Date() });

    await app.inject(signed(mention('<@U0BOT> why is this blocked?', { ts: '900.2', thread_ts: '900.1' })));
    await vi.waitFor(() => expect(updates()).toHaveLength(1));
    const first = m.chatBodies[0] as { body: { mapId: string; messages: Array<{ content: string }> } };
    expect(first.body.mapId).toBe('m-navy');
    expect(first.body.messages[0].content).toContain('node id node-90');
    expect(posts()[0]).toMatchObject({ channel: 'C0LOKE', thread_ts: '900.1' });

    // A writer who cannot see the ticket's map: told so, no chat.
    m.listMapsForUser.mockResolvedValue([LOKE]);
    await app.inject(signed(mention('<@U0BOT> and now?', { ts: '900.3', thread_ts: '900.1' })));
    await vi.waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[1].text).toMatch(/not connected to a map you can see/);
    expect(m.chatBodies).toHaveLength(1);

    // Top level in that channel: no ticket — the channel still has no map.
    m.listMapsForUser.mockResolvedValue([LOKE, NAVY]);
    await app.inject(signed(mention('<@U0BOT> status?', { ts: '901.1' })));
    await vi.waitFor(() => expect(posts()).toHaveLength(3));
    expect(posts()[2].text).toMatch(/not connected to a map you can see/);
    expect(m.chatBodies).toHaveLength(1);
  });

  it('the DM reads like a chat: top-level replies, one conversation until another map is named', async () => {
    const dm = (text: string, ts: string) => mention(text, { type: 'message', channel_type: 'im', channel: 'D0DM', ts });
    await app.inject(signed(dm('Loke-Support: status?', '1.1')));
    await vi.waitFor(() => expect(updates()).toHaveLength(1));
    expect(posts()[0].thread_ts).toBeUndefined();
    await app.inject(signed(dm('and next week?', '1.2')));
    await vi.waitFor(() => expect(updates()).toHaveLength(2));
    expect((m.chatBodies[1] as { body: { mapId: string; messages: unknown[] } }).body).toMatchObject({ mapId: 'm-loke' });
    expect((m.chatBodies[1] as { body: { messages: unknown[] } }).body.messages).toHaveLength(3);
    // Another map named: a new conversation.
    await app.inject(signed(dm('Navy App: status?', '1.3')));
    await vi.waitFor(() => expect(updates()).toHaveLength(3));
    expect((m.chatBodies[2] as { body: { mapId: string; messages: unknown[] } }).body).toMatchObject({ mapId: 'm-navy', messages: [{ role: 'user', content: 'Navy App: status?' }] });
  });

  it('a chat error is said in the thread', async () => {
    m.chatReply = 'event: error\ndata: {"message":"AI is disabled for this map by its AI policy."}\n\n';
    await app.inject(signed(mention('<@U0BOT> status?')));
    await vi.waitFor(() => expect(updates()).toHaveLength(1));
    expect(updates()[0].text).toBe('Could not answer on Loke-Support: AI is disabled for this map by its AI policy.');
    m.chatReply = 'event: delta\ndata: {"content":"ok"}\n\n';
  });
});

describe('helpers', () => {
  it('chatFromSse joins the deltas and keeps each tool call with its result', () => {
    expect(
      chatFromSse(
        'event: delta\ndata: {"content":"a"}\n\n: hb\n\nevent: tool_call\ndata: {"id":"t1","name":"create_node","args":{"text":"Pay"}}\n\nevent: tool_result\ndata: {"id":"t1","name":"create_node","result":"Created Pay"}\n\nevent: delta\ndata: {"content":"b"}\n\n',
      ),
    ).toEqual({ text: 'ab', toolCalls: [{ id: 't1', name: 'create_node', args: { text: 'Pay' }, result: 'Created Pay' }] });
  });
  it('toSlackMrkdwn — and Slack control sequences from node titles stay text', () => {
    expect(toSlackMrkdwn('## Status\n- **one**\n- two')).toBe('*Status*\n• *one*\n• two');
    expect(toSlackMrkdwn('Issue "<!channel> urgent" & <https://evil.example|Login>; see [Pay](https://x.example/p?a=1&b=2)')).toBe(
      'Issue "&lt;!channel&gt; urgent" &amp; &lt;https://evil.example|Login&gt;; see <https://x.example/p?a=1&amp;b=2|Pay>',
    );
  });
  it('a map is named as a whole word; "Name:" at the start', () => {
    expect(namesMap('what stops the release?', 'Ops')).toBe(false);
    expect(namesMap('how is Ops doing?', 'Ops')).toBe(true);
    expect(namesMap('loke-support: open?', 'Loke-Support')).toBe(true);
    expect(startsWithName('Navy App: status?', 'Navy App')).toBe(true);
    expect(startsWithName('is Navy App late?', 'Navy App')).toBe(false);
  });
});
