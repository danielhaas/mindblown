/**
 * An ask answered with an option that ends the ticket ("I'll test it myself,
 * close") must not put it back in the queue (23.12.2026: loke-support #2 went
 * to todo and the fleet would have pulled it again). The tool-kit round trip
 * — answer_ask through the chat backend onto PGlite — for both kinds of ask:
 * one a collector pushed (option_next) and a blocker question (flag_blocker
 * optionNext). Only the forge and the socket are stubbed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () =>
  (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
vi.mock('../../routes/nodes.js', async (orig) => ({ ...(await orig<object>()), syncNodeToGitHub: vi.fn(async () => {}) }));
vi.mock('../../lib/githubContext.js', async (orig) => ({ ...(await orig<object>()), getGitHubContextForMap: vi.fn(async () => null) }));

import { parseAskDocument } from '@mindblown/core';
import { allTools } from '@mindblown/tool-kit';
import { db } from '../../db/connection.js';
import { users, workspaces, maps, nodes, fleets } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { createChatBackend } from '../../ai/backend.js';
import { replaceAsks } from '../../db/asks.js';
import { derivedAskRows } from '../derivedAsks.js';

const call = (name: string, backend: unknown, args: object) => allTools.find((t) => t.name === name)!.handler(backend as never, args as never);

const CLOSE = "I'll test it myself, close";
const MINE = 'I do it, keep it open';
const FLEET = 'Fleet can do it';
const OPTIONS = [CLOSE, MINE, FLEET];
const NEXT = { [CLOSE]: 'done', [MINE]: 'mine' };

async function seed() {
  const [user] = await db.insert(users).values({ email: 'dan@example.com', name: 'Dan Haas' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: user.id }).returning();
  const [fleet] = await db.insert(fleets).values({ name: 'F', ownerId: user.id }).returning();
  const [map] = await db.insert(maps).values({ workspaceId: ws.id, name: 'M', createdBy: user.id, fleetId: fleet.id }).returning();
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: 'root', createdBy: user.id }).returning();
  const [ticket] = await db
    .insert(nodes)
    .values({ mapId: map.id, parentId: root.id, text: 'Test the support form', description: 'Body.', createdBy: user.id, status: 'in_progress', approval: { state: 'approved' } })
    .returning();
  return { fleet, map, ticket, backend: createChatBackend(user.id) };
}

const row = async (id: string) => (await db.select().from(nodes).where(eq(nodes.id, id)))[0];

type Seed = Awaited<ReturnType<typeof seed>>;

/** Put the question up; returns its ask id. */
const ASKED: Record<string, (s: Seed, optionNext: object) => Promise<string>> = {
  'a collector ask': async ({ fleet, map, ticket }, optionNext) => {
    await db.update(nodes).set({ status: 'blocked', blockedReason: 'Who tests it?', tags: ['blocked'], claimedBySession: null }).where(eq(nodes.id, ticket.id));
    const doc = parseAskDocument({ items: [{ id: 'ask-2', question: 'Who tests it?', options: OPTIONS, option_next: optionNext, unblocks: { node_id: ticket.id } }] })!;
    await replaceAsks(fleet.id, map.id, doc.items.map((ask) => ({ ask, mapId: map.id })), doc.meta);
    return 'ask-2';
  },
  'a blocker question': async ({ map, ticket, backend }, optionNext) => {
    await call('flag_blocker', backend, { mapId: map.id, nodeId: ticket.id, kind: 'question', reason: 'Who tests it?', options: OPTIONS, optionNext });
    return `question-${ticket.id}`;
  },
};

describe.each(Object.keys(ASKED))('answer_ask on %s', (kind) => {
  beforeEach(async () => {
    await truncateAll(db);
    vi.clearAllMocks();
  });

  async function answered(decision: string, extra: object = {}, optionNext: object = NEXT) {
    const s = await seed();
    const askId = await ASKED[kind](s, optionNext);
    const out = await call('answer_ask', s.backend, { mapId: s.map.id, askId, action: 'answered', decision, ...extra });
    expect(out).not.toContain('FAILED');
    return { ...s, out, after: await row(s.ticket.id) };
  }

  it('a closing option → done, not todo', async () => {
    const { after, out } = await answered(CLOSE);
    expect(after).toMatchObject({ status: 'done', percentComplete: 100, blockedReason: null });
    expect(after.completedAt).toBeTruthy();
    expect(String(after.description)).toContain(`): ${CLOSE}**`);
    expect(out).toContain('status now done');
  });

  it("an option that keeps it a person's → needs-human on Your steps, not todo", async () => {
    const { after, map, ticket } = await answered(MINE);
    expect(after.status).not.toBe('todo');
    expect(after.status).not.toBe('done');
    expect(after.tags).toEqual(['needs-human']);
    expect(after.blockedReason).toBeNull();
    expect((await derivedAskRows([map.id])).map((r) => r.ask.id)).toContain(`step-${ticket.id}`);
  });

  it('"Fleet can do it" → todo as before', async () => {
    expect(await answered(FLEET).then((r) => r.after)).toMatchObject({ status: 'todo', blockedReason: null, tags: [] });
  });

  it('an unmarked option: next done closes it; without next the wording decides nothing', async () => {
    expect((await answered(CLOSE, { next: 'done' }, {})).after.status).toBe('done');
    await truncateAll(db);
    expect((await answered(CLOSE, {}, {})).after.status).toBe('todo');
  });

  it('noRequeue leaves the status alone', async () => {
    const { after } = await answered(FLEET, { noRequeue: true });
    expect(after.status).toBe(kind === 'a collector ask' ? 'blocked' : 'in_progress');
  });

  it('refuses an unknown next instead of requeueing', async () => {
    const s = await seed();
    const askId = await ASKED[kind](s, NEXT);
    await expect(s.backend.answerAsk(s.map.id, askId, { action: 'answered', decision: 'x', next: 'close' as never })).rejects.toThrow('next must be');
  });
});

describe('flag_blocker optionNext', () => {
  it('refuses a follow-up for a text that is not an option', async () => {
    await truncateAll(db);
    const { map, ticket, backend } = await seed();
    await expect(
      call('flag_blocker', backend, { mapId: map.id, nodeId: ticket.id, kind: 'question', reason: 'x?', options: ['close'], optionNext: { clsoe: 'done' } }),
    ).rejects.toThrow('names no offered option: "clsoe"');
  });
});
