/**
 * Every blocker reaches a person or resolves itself (19.11.2026). Free-text
 * blockers held tickets out of the queue but never reached the Questions
 * card. End to end on PGlite: flag_blocker's service with each kind, the
 * hourly classification of unkinded blockers, the derived rows on the card
 * and answer_ask on them. Only the forge and the socket are stubbed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () =>
  (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
vi.mock('../../routes/nodes.js', () => ({ syncNodeToGitHub: vi.fn(async () => {}) }));
vi.mock('../../lib/githubContext.js', () => ({ getGitHubContextForMap: vi.fn(async () => null) }));

import { db } from '../../db/connection.js';
import { users, workspaces, maps, nodes, fleets, products } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import * as nodeDb from '../../db/nodes.js';
import { flagBlocker, classifyUnkindedBlockers, FlagBlockerError, mapOwnerAnswerer } from '../flagBlocker.js';
import { setAnswerer } from '../../db/answerer.js';
import { derivedAskRows } from '../derivedAsks.js';
import { mapInbox } from '../asksInbox.js';
import { sessionTickets } from '../sessionTickets.js';
import { answerAsk } from '../asks.js';

const HOUR = 3_600_000;
/** Past the just-filed grace (core JUST_FILED_GRACE_MS), so the pull sees the leaf. */
const FILED_LONG_AGO = new Date('2026-01-01T00:00:00Z');
const link = (n: number, pr = false) => [
  { provider: 'github', externalId: `o/r#${n}`, url: `https://github.com/o/r/${pr ? 'pull' : 'issues'}/${n}`, syncEnabled: false, lastSyncedAt: null, isPullRequest: pr },
];

async function seed() {
  const [user] = await db.insert(users).values({ email: 'dan@example.com', name: 'Dan Haas' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: user.id }).returning();
  const [fleet] = await db.insert(fleets).values({ name: 'F', ownerId: user.id }).returning();
  const [map] = await db.insert(maps).values({ workspaceId: ws.id, name: 'M', createdBy: user.id, maxActiveClaims: 2 }).returning();
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: 'root', createdBy: user.id }).returning();
  const leaf = async (text: string, extra: Partial<typeof nodes.$inferInsert> = {}) =>
    (await db.insert(nodes).values({ mapId: map.id, parentId: root.id, text, createdBy: user.id, status: 'todo', approval: { state: 'approved' }, createdAt: FILED_LONG_AGO, ...extra }).returning())[0];
  const ticket = await leaf('Ship the payment page', { description: 'Build it.' });
  const api = await leaf('Merge the API PR', { externalLinks: link(62, true) });
  const done = await leaf('Old migration', { externalLinks: link(7), status: 'done', percentComplete: 100 });
  return { user, fleet, map, ticket, api, done };
}

async function row(id: string) {
  const [r] = await db.select().from(nodes).where(eq(nodes.id, id));
  return r;
}

describe('flag_blocker with a kind', () => {
  beforeEach(async () => {
    await truncateAll(db);
    vi.clearAllMocks();
  });

  it('question → an ask on the Questions card to the map owner; answering it unblocks', async () => {
    const { user, fleet, map, ticket } = await seed();
    const out = await flagBlocker(map.id, ticket.id, { kind: 'question', reason: 'Stripe or Adyen?', options: ['Stripe', 'Adyen'] }, user.id);
    expect(out.node.blockedReason).toBe('Stripe or Adyen?');
    expect(out.node.blockerInfo).toEqual({ kind: 'question', answerer: 'Dan', options: ['Stripe', 'Adyen'] });
    expect(out.node.blockedAt).toBeTruthy();

    const rows = await derivedAskRows([map.id]);
    const q = rows.find((r) => r.ask.id === `question-${ticket.id}`);
    expect(q?.ask.question).toBe('Stripe or Adyen?');
    expect(q?.ask.answerer).toBe('Dan');
    expect(q?.ask.options).toEqual(['Stripe', 'Adyen']);
    // Not also a blocker row on Your steps.
    expect(rows.some((r) => r.ask.id === `blocker-${ticket.id}`)).toBe(false);

    const ans = await answerAsk({ fleetId: fleet.id, mapId: map.id, askId: `question-${ticket.id}` }, { action: 'answered', decision: 'Stripe', by: 'Dan' }, user.id);
    expect(ans.ok).toBe(true);
    const after = await row(ticket.id);
    expect(after.blockedReason).toBeNull();
    expect(after.blockerInfo).toBeNull();
    expect(after.blockedAt).toBeNull();
    expect(after.status).toBe('todo');
    expect(String(after.description)).toMatch(/^\*\*Decision \(Dan, \d{4}-\d{2}-\d{2}\): Stripe\*\*\n\nBuild it\.$/);
    expect((await derivedAskRows([map.id])).some((r) => r.ask.id === `question-${ticket.id}`)).toBe(false);
  });

  it('owner "Daniel Haas" with answerer name "Dan" → question and gate asks (and lint, same lookup) go to Dan, not Daniel', async () => {
    const { user, map, ticket } = await seed();
    await db.update(users).set({ name: 'Daniel Haas' }).where(eq(users.id, user.id));
    expect(await mapOwnerAnswerer(map)).toBe('Daniel');
    await setAnswerer(user.id, 'Dan');
    expect(await mapOwnerAnswerer(map)).toBe('Dan');
    const out = await flagBlocker(map.id, ticket.id, { kind: 'question', reason: 'Stripe or Adyen?' }, user.id);
    expect(out.node.blockerInfo).toEqual({ kind: 'question', answerer: 'Dan' });
    const rows = await derivedAskRows([map.id]);
    expect(rows.find((r) => r.ask.id === `question-${ticket.id}`)?.ask.answerer).toBe('Dan');
    // The gate ask: a ready ticket outside the map's gate.
    await db.update(maps).set({ dispatchGate: ['00000000-0000-4000-8000-000000000000'] }).where(eq(maps.id, map.id));
    const gate = (await derivedAskRows([map.id])).find((r) => r.ask.id.startsWith('gate-'));
    expect(gate?.ask.answerer).toBe('Dan');
    expect((await derivedAskRows([map.id])).every((r) => r.ask.answerer !== 'Daniel')).toBe(true);
  });

  it('question with an answerer keeps it', async () => {
    const { user, map, ticket } = await seed();
    const out = await flagBlocker(map.id, ticket.id, { kind: 'question', reason: 'Which logo?', answerer: 'Rita' }, user.id);
    expect(out.node.blockerInfo).toEqual({ kind: 'question', answerer: 'Rita' });
  });

  it('person-step → needs-human, the text the next step on Your steps, no blocker', async () => {
    const { user, map, ticket } = await seed();
    await flagBlocker(map.id, ticket.id, { kind: 'person-step', reason: 'Upload the build to the store', doneMeans: 'The store lists it' }, user.id);
    const after = await row(ticket.id);
    expect(after.blockedReason).toBeNull();
    expect(after.tags).toContain('needs-human');
    expect(String(after.description)).toMatch(/^\*\*Next step \(a person\): Upload the build to the store\*\*\n\n\*\*Done means: The store lists it\*\*/);
    const rows = await derivedAskRows([map.id]);
    expect(rows.find((r) => r.ask.id === `step-${ticket.id}`)?.ask.question).toBe('Next step: Upload the build to the store');
  });

  it('session → the session tag, the work on top, no blocker and no to-do; a needs-human ticket is no person\'s step any more', async () => {
    const { user, fleet, map, ticket } = await seed();
    await db.update(maps).set({ fleetId: fleet.id }).where(eq(maps.id, map.id));
    await flagBlocker(map.id, ticket.id, { kind: 'person-step', reason: 'Make the screenshots' }, user.id);
    await nodeDb.updateNode(ticket.id, { blockedReason: 'needs the iMac', status: 'blocked', tagsAppend: ['blocked'] });
    const out = await flagBlocker(map.id, ticket.id, { kind: 'session', reason: 'Run deploy/store-screenshots.sh ios on the iMac' }, user.id);
    expect(out.kind).toBe('session');
    const after = await row(ticket.id);
    expect(after).toMatchObject({ blockedReason: null, blockerInfo: null, tags: ['session'], status: 'todo' });
    expect(after.description).toBe('**Next step (a session): Run deploy/store-screenshots.sh ios on the iMac**\n\nBuild it.');
    expect((await derivedAskRows([map.id])).filter((r) => r.ask.unblocks.node_id === ticket.id)).toEqual([]);
    const listed = { mapId: map.id, nodeId: ticket.id, title: ticket.text, step: 'Run deploy/store-screenshots.sh ios on the iMac', claimedBy: null };
    expect(await sessionTickets([map.id])).toEqual([listed]);
    // The Questions page and list_asks read them with the lists that fold; a plain read does not carry them.
    const inbox = await mapInbox(user.id, map.id, { notYet: true });
    expect(inbox.sessions).toEqual([listed]);
    expect(inbox.items.some((r) => r.ask.unblocks.node_id === ticket.id)).toBe(false);
    expect((await mapInbox(user.id, map.id, {})).sessions).toBeUndefined();
    // Parked is "later", done is done.
    await nodeDb.updateNode(ticket.id, { parked: true });
    expect(await sessionTickets([map.id])).toEqual([]);
    await nodeDb.updateNode(ticket.id, { parked: false, status: 'done', percentComplete: 100 });
    expect(await sessionTickets([map.id])).toEqual([]);
  });

  it('a decision next to the session\'s work stays a question, in either order', async () => {
    const { user, map, ticket, api } = await seed();
    await flagBlocker(map.id, ticket.id, { kind: 'question', reason: 'Blue or red?' }, user.id);
    await flagBlocker(map.id, ticket.id, { kind: 'session', reason: 'Build it on the iMac' }, user.id);
    await flagBlocker(map.id, api.id, { kind: 'session', reason: 'Build it on the iMac' }, user.id);
    await flagBlocker(map.id, api.id, { kind: 'question', reason: 'Blue or red?' }, user.id);
    for (const id of [ticket.id, api.id]) {
      expect(await row(id)).toMatchObject({ blockedReason: 'Blue or red?', blockerInfo: { kind: 'question', answerer: 'Dan' }, tags: ['session'] });
    }
    expect((await derivedAskRows([map.id])).map((r) => r.ask.id).filter((id) => /^(question|step|blocker)-/.test(id)).sort()).toEqual([`question-${ticket.id}`, `question-${api.id}`].sort());
  });

  it('person-step without doneMeans still tags here: only the agent tools ask for it (fleet worker, web app)', async () => {
    const { user, map, ticket } = await seed();
    await flagBlocker(map.id, ticket.id, { kind: 'person-step', reason: 'Upload the build to the store' }, user.id);
    const after = await row(ticket.id);
    expect(after.tags).toContain('needs-human');
    expect(String(after.description)).toBe('**Next step (a person): Upload the build to the store**\n\nBuild it.');
  });

  it('person-step with the blocker text itself: one step line, not two', async () => {
    const { user, map, ticket } = await seed();
    await flagBlocker(map.id, ticket.id, { reason: 'Upload the build' }, user.id);
    await flagBlocker(map.id, ticket.id, { kind: 'person-step', reason: 'Upload the build', doneMeans: 'The store lists it' }, user.id);
    expect(String((await row(ticket.id)).description)).toBe('**Next step (a person): Upload the build**\n\n**Done means: The store lists it**\n\nBuild it.');
  });

  it('external → kept with a re-check date; asked again once it has come; "Still waiting" moves it on', async () => {
    const { user, fleet, map, ticket } = await seed();
    const now = new Date();
    const out = await flagBlocker(map.id, ticket.id, { kind: 'external', reason: 'LOKE sends the keys' }, user.id, now);
    const recheck = Date.parse(out.node.blockerInfo!.recheckAt!);
    expect(recheck - now.getTime()).toBe(7 * 24 * HOUR);
    // Before the date: nothing on the card, no blocker row either.
    expect((await derivedAskRows([map.id], now)).filter((r) => r.ask.unblocks.node_id === ticket.id)).toEqual([]);

    const later = new Date(recheck + HOUR);
    const due = (await derivedAskRows([map.id], later)).find((r) => r.ask.id === `external-${ticket.id}`);
    expect(due?.ask.question).toBe('Still waiting? LOKE sends the keys');
    expect(due?.ask.options).toEqual(['Still waiting', 'Unblocked']);

    vi.useFakeTimers({ now: later, toFake: ['Date'] });
    try {
      await answerAsk({ fleetId: fleet.id, mapId: map.id, askId: `external-${ticket.id}` }, { action: 'answered', decision: 'Still waiting' }, user.id);
    } finally {
      vi.useRealTimers();
    }
    const after = await row(ticket.id);
    expect(after.blockedReason).toBe('LOKE sends the keys');
    expect(Date.parse((after.blockerInfo as { recheckAt: string }).recheckAt)).toBe(later.getTime() + 7 * 24 * HOUR);
  });

  it('external with recheckDays', async () => {
    const { user, map, ticket } = await seed();
    const now = new Date();
    const out = await flagBlocker(map.id, ticket.id, { kind: 'external', reason: 'Vendor SLA', recheckDays: 2 }, user.id, now);
    expect(Date.parse(out.node.blockerInfo!.recheckAt!) - now.getTime()).toBe(2 * 24 * HOUR);
  });

  it('waits-on → a dependency on the ticket, no blocker', async () => {
    const { user, map, ticket, api } = await seed();
    const out = await flagBlocker(map.id, ticket.id, { kind: 'waits-on', reason: '', waitsOn: '#62' }, user.id);
    expect(out.dependsOn).toEqual({ id: api.id, text: 'Merge the API PR' });
    const after = await row(ticket.id);
    expect(after.blockedReason).toBeNull();
    expect(after.dependencies).toEqual([{ targetNodeId: api.id, type: 'FS', lag: 0 }]);
  });

  it('waits-on finds the ticket the reason names, or says it needs one', async () => {
    const { user, map, ticket, api } = await seed();
    const out = await flagBlocker(map.id, ticket.id, { kind: 'waits-on', reason: 'until o/r PR #62 is merged' }, user.id);
    expect(out.dependsOn?.id).toBe(api.id);
    await expect(flagBlocker(map.id, ticket.id, { kind: 'waits-on', reason: 'something else' }, user.id)).rejects.toBeInstanceOf(FlagBlockerError);
  });
});

describe('a blocker without a kind', () => {
  beforeEach(async () => {
    await truncateAll(db);
    vi.clearAllMocks();
  });

  it('is left alone for an hour, then becomes a question to the map owner', async () => {
    const { map, ticket } = await seed();
    await nodeDb.updateNode(ticket.id, { blockedReason: 'Waiting on Dan: which domain?' });
    const set = await row(ticket.id);
    expect(set.blockedAt).toBeTruthy();
    expect(set.blockerInfo).toBeNull();

    const soon = new Date(set.blockedAt!.getTime() + 30 * 60_000);
    expect(await classifyUnkindedBlockers({ mapIds: [map.id], now: soon })).toEqual([]);

    const hourLater = new Date(set.blockedAt!.getTime() + HOUR + 1000);
    const [m] = await classifyUnkindedBlockers({ mapIds: [map.id], now: hourLater });
    expect(m.items).toEqual([{ nodeId: ticket.id, text: ticket.text, reason: 'Waiting on Dan: which domain?', plan: { kind: 'question', answerer: 'Dan' } }]);
    const after = await row(ticket.id);
    expect(after.blockerInfo).toEqual({ kind: 'question', answerer: 'Dan', auto: true });
    expect(after.blockedAt?.getTime()).toBe(set.blockedAt!.getTime());
    expect((await derivedAskRows([map.id], hourLater)).find((r) => r.ask.id === `question-${ticket.id}`)?.ask.question).toBe('Waiting on Dan: which domain?');
  });

  it('becomes a dependency when it names an open ticket of the map — the blocker goes', async () => {
    const { map, ticket, api } = await seed();
    await nodeDb.updateNode(ticket.id, { blockedReason: 'Waiting on Dan: merge o/r PR #62 first' });
    const [m] = await classifyUnkindedBlockers({ mapIds: [map.id], now: new Date(Date.now() + 2 * HOUR) });
    expect(m.items[0].plan).toEqual({ kind: 'waits-on', targetNodeId: api.id, targetText: 'Merge the API PR' });
    const after = await row(ticket.id);
    expect(after.blockedReason).toBeNull();
    expect(after.dependencies).toEqual([{ targetNodeId: api.id, type: 'FS', lag: 0 }]);
  });

  describe('naming a ticket of a sibling map of the product (Products 7/7)', () => {
    /** A second map "api" (acme/api) in a product with the seeded map: #42 open, #9 done. */
    async function seedSibling() {
      const base = await seed();
      const [product] = await db.insert(products).values({ workspaceId: base.map.workspaceId, name: 'P', ownerId: base.user.id }).returning();
      await db.update(maps).set({ productId: product.id, githubRepoOwner: 'o', githubRepoName: 'r' }).where(eq(maps.id, base.map.id));
      const [apiMap] = await db
        .insert(maps)
        .values({ workspaceId: base.map.workspaceId, name: 'API', createdBy: base.user.id, productId: product.id, githubRepoOwner: 'acme', githubRepoName: 'api' })
        .returning();
      const [root] = await db.insert(nodes).values({ mapId: apiMap.id, text: 'root', createdBy: base.user.id }).returning();
      const ext = (n: number, pr = false) => [
        { provider: 'github', externalId: `acme/api#${n}`, url: `https://github.com/acme/api/${pr ? 'pull' : 'issues'}/${n}`, syncEnabled: false, lastSyncedAt: null, isPullRequest: pr },
      ];
      const add = async (text: string, extra: Partial<typeof nodes.$inferInsert>) =>
        (await db.insert(nodes).values({ mapId: apiMap.id, parentId: root.id, text, createdBy: base.user.id, status: 'todo', ...extra }).returning())[0];
      const open = await add('Add the refund endpoint', { externalLinks: ext(42) });
      const pr = await add('Refund endpoint PR', { externalLinks: ext(17, true), status: 'in_progress' });
      const done = await add('Old endpoint', { externalLinks: ext(9), status: 'done', percentComplete: 100 });
      return { ...base, apiMap, open, pr, done };
    }

    it('"api#42" / "api PR #17" → a dependency on that map\'s node, the blocker goes', async () => {
      const { map, ticket, api, open, pr } = await seedSibling();
      await nodeDb.updateNode(ticket.id, { blockedReason: 'waiting for api#42' });
      await nodeDb.updateNode(api.id, { blockedReason: 'needs the API change in api PR #17' });
      const [m] = await classifyUnkindedBlockers({ mapIds: [map.id], now: new Date(Date.now() + 2 * HOUR) });
      expect(m.items.find((i) => i.nodeId === ticket.id)?.plan).toEqual({ kind: 'waits-on', targetNodeId: open.id, targetText: 'Add the refund endpoint' });
      expect(m.items.find((i) => i.nodeId === api.id)?.plan).toEqual({ kind: 'waits-on', targetNodeId: pr.id, targetText: 'Refund endpoint PR' });
      expect(m.items.every((i) => !i.error)).toBe(true);
      const after = await row(ticket.id);
      expect(after.blockedReason).toBeNull();
      expect(after.blockerInfo).toBeNull();
      expect(after.dependencies).toEqual([{ targetNodeId: open.id, type: 'FS', lag: 0 }]);
      expect((await row(api.id)).dependencies).toEqual([{ targetNodeId: pr.id, type: 'FS', lag: 0 }]);
    });

    it('a repo outside the product → a question to the owner, as before', async () => {
      const { map, ticket } = await seedSibling();
      await nodeDb.updateNode(ticket.id, { blockedReason: 'waiting for other/api#42 — still needed?' });
      const [m] = await classifyUnkindedBlockers({ mapIds: [map.id], now: new Date(Date.now() + 2 * HOUR) });
      expect(m.items[0].plan).toEqual({ kind: 'question', answerer: 'Dan' });
      const after = await row(ticket.id);
      expect(after.dependencies).toEqual([]);
      expect(after.blockerInfo).toEqual({ kind: 'question', answerer: 'Dan', auto: true });
    });

    it('a closed/done target → no dependency', async () => {
      const { map, ticket } = await seedSibling();
      await nodeDb.updateNode(ticket.id, { blockedReason: 'acme/api#9 — still needed?' });
      const [m] = await classifyUnkindedBlockers({ mapIds: [map.id], now: new Date(Date.now() + 2 * HOUR) });
      expect(m.items[0].plan.kind).toBe('question');
      expect((await row(ticket.id)).dependencies).toEqual([]);
    });

    it('a map in no product: the sibling repo is not looked at', async () => {
      const { map, ticket } = await seedSibling();
      await db.update(maps).set({ productId: null }).where(eq(maps.id, map.id));
      await nodeDb.updateNode(ticket.id, { blockedReason: 'waiting for api#42?' });
      const [m] = await classifyUnkindedBlockers({ mapIds: [map.id], now: new Date(Date.now() + 2 * HOUR) });
      expect(m.items[0].plan.kind).toBe('question');
    });
  });

  describe('waiting only for a ticket on another map outside the product', () => {
    const WAIT = 'Waits for acme/api#42 (side panel, see #7) to merge; Claude clears this then';
    async function seedElsewhere(owner?: string) {
      const base = await seed();
      const [apiMap] = await db
        .insert(maps)
        .values({ workspaceId: base.map.workspaceId, name: 'API', createdBy: owner ?? base.user.id, githubRepoOwner: 'acme', githubRepoName: 'api' })
        .returning();
      const [target] = await db
        .insert(nodes)
        .values({ mapId: apiMap.id, text: 'Side panel', createdBy: base.user.id, status: 'todo', externalLinks: [{ ...link(42)[0], externalId: 'acme/api#42' }] })
        .returning();
      return { ...base, target };
    }
    const at = (h: number) => new Date(Date.now() + h * HOUR);

    it('open → a quiet external wait; done → the blocker goes, no person asked', async () => {
      const { map, ticket, target } = await seedElsewhere();
      await nodeDb.updateNode(ticket.id, { blockedReason: WAIT });
      const [m] = await classifyUnkindedBlockers({ mapIds: [map.id], now: at(2) });
      expect(m.items[0].plan).toEqual({ kind: 'waits-elsewhere' });
      const held = await row(ticket.id);
      expect(held.blockedReason).toBe(WAIT);
      expect(held.tags).not.toContain('needs-human');
      expect((await derivedAskRows([map.id], at(2))).filter((r) => r.ask.unblocks.node_id === ticket.id)).toEqual([]);

      // Past the re-check date and still open: the date moves, still nobody asked.
      expect((await classifyUnkindedBlockers({ mapIds: [map.id], now: at(8 * 24) })).flatMap((x) => x.items)).toEqual([]);
      expect((await derivedAskRows([map.id], at(8 * 24))).filter((r) => r.ask.unblocks.node_id === ticket.id)).toEqual([]);

      await nodeDb.updateNode(target.id, { status: 'done' });
      const [over] = await classifyUnkindedBlockers({ mapIds: [map.id], now: at(3) });
      expect(over.items[0]).toMatchObject({ nodeId: ticket.id, plan: { kind: 'wait-over' } });
      expect(over.items[0].error).toBeUndefined();
      const after = await row(ticket.id);
      expect(after.blockedReason).toBeNull();
      expect(after.blockerInfo).toBeNull();
      expect(after.status).toBe('todo');
      expect(after.tags).not.toContain('needs-human');
      expect(after.description).toBe('Build it.');
    });

    it('done within the first hour (loke-helpdesk#126) → the blocker goes at the first run', async () => {
      const { map, ticket, target } = await seedElsewhere();
      await nodeDb.updateNode(ticket.id, { blockedReason: WAIT });
      await nodeDb.updateNode(target.id, { status: 'done' });
      const [m] = await classifyUnkindedBlockers({ mapIds: [map.id], now: at(2) });
      expect(m.items[0].plan).toEqual({ kind: 'wait-over' });
      expect((await row(ticket.id)).blockedReason).toBeNull();
    });

    it("done before the blocker was set, more than a wait, or another owner's map → a person's step, as before", async () => {
      const { user, map, ticket, api, target } = await seedElsewhere();
      await nodeDb.updateNode(target.id, { status: 'done' });
      await db.update(nodes).set({ completedAt: FILED_LONG_AGO }).where(eq(nodes.id, target.id));
      await nodeDb.updateNode(ticket.id, { blockedReason: WAIT });
      await nodeDb.updateNode(api.id, { blockedReason: 'Waits for acme/api#42 to be deployed' });
      const [m] = await classifyUnkindedBlockers({ mapIds: [map.id], now: at(2) });
      expect(m.items.map((i) => i.plan.kind)).toEqual(['person-step', 'person-step']);

      await truncateAll(db);
      const [other] = await db.insert(users).values({ email: 'eve@example.com', name: 'Eve' }).returning();
      expect(other.id).not.toBe(user.id);
      const b = await seedElsewhere(other.id);
      await nodeDb.updateNode(b.ticket.id, { blockedReason: WAIT });
      const [n] = await classifyUnkindedBlockers({ mapIds: [b.map.id], now: at(2) });
      expect(n.items[0].plan.kind).toBe('person-step');
    });
  });

  it('naming only a finished ticket: a question only when the text asks one', async () => {
    const { map, ticket } = await seed();
    await nodeDb.updateNode(ticket.id, { blockedReason: 'Blocked by #7 — still needed?' });
    const [m] = await classifyUnkindedBlockers({ mapIds: [map.id], now: new Date(Date.now() + 2 * HOUR) });
    expect(m.items[0].plan.kind).toBe('question');
  });

  it('a to-do / status note (no "?", no choice) becomes a person-step: needs-human, the next step, no blocker (#853)', async () => {
    const { map, ticket } = await seed();
    const note = 'Stop-gap done 13 Dec. Still needs AWS: 1. bucket 2. Restore test';
    await nodeDb.updateNode(ticket.id, { blockedReason: note });
    const later = new Date(Date.now() + 2 * HOUR);
    const [m] = await classifyUnkindedBlockers({ mapIds: [map.id], now: later });
    expect(m.items).toEqual([{ nodeId: ticket.id, text: ticket.text, reason: note, plan: { kind: 'person-step' } }]);
    const after = await row(ticket.id);
    expect(after.blockedReason).toBeNull();
    expect(after.blockerInfo).toBeNull();
    expect(after.tags).toContain('needs-human');
    expect(String(after.description)).toMatch(/^\*\*Next step \(a person\): Stop-gap done 13 Dec\./);
    const rows = await derivedAskRows([map.id], later);
    expect(rows.find((r) => r.ask.id === `question-${ticket.id}`)).toBeUndefined();
    expect(rows.find((r) => r.ask.id === `step-${ticket.id}`)?.ask).toMatchObject({ hint: 'ops-task', options: ['Done', 'Fleet can do it'] });
  });

  const IMAC = "The fleet can't reach the iMac (`ssh imac`). Run `deploy/store-screenshots.sh ios` in your own shell.";

  it.each([
    ['free text', IMAC],
    ["a fleet worker's note", `Fleet worker claudia:slot1: needs a decision: ${IMAC}`],
  ])('work only a session has the access for (%s, fe23acda): the session tag, no to-do', async (_, reason) => {
    const { map, ticket } = await seed();
    await nodeDb.updateNode(ticket.id, { blockedReason: reason });
    const later = new Date(Date.now() + 2 * HOUR);
    const [m] = await classifyUnkindedBlockers({ mapIds: [map.id], now: later });
    expect(m.items).toEqual([{ nodeId: ticket.id, text: ticket.text, reason, plan: { kind: 'session', work: IMAC, question: null } }]);
    const after = await row(ticket.id);
    expect(after).toMatchObject({ blockedReason: null, blockerInfo: null, tags: ['session'] });
    expect(String(after.description)).toBe(`**Next step (a session): ${IMAC}**\n\nBuild it.`);
    expect((await derivedAskRows([map.id], later)).filter((r) => r.ask.unblocks.node_id === ticket.id)).toEqual([]);
    expect(await classifyUnkindedBlockers({ mapIds: [map.id], now: later })).toEqual([]);
  });

  it('… with a decision in the text: the work to the session, only the decision to the owner; the answer leaves the ticket to the session', async () => {
    const { user, fleet, map, ticket } = await seed();
    await nodeDb.updateNode(ticket.id, { blockedReason: `${IMAC} Should the old ones be deleted?` });
    await classifyUnkindedBlockers({ mapIds: [map.id], now: new Date(Date.now() + 2 * HOUR) });
    expect(await row(ticket.id)).toMatchObject({ blockedReason: 'Should the old ones be deleted?', blockerInfo: { kind: 'question', answerer: 'Dan', auto: true }, tags: ['session'] });
    await answerAsk({ fleetId: fleet.id, mapId: map.id, askId: `question-${ticket.id}` }, { action: 'answered', decision: 'Yes', by: 'Dan' }, user.id);
    expect(await row(ticket.id)).toMatchObject({ blockedReason: null, tags: ['session'] });
    expect((await sessionTickets([map.id])).map((s) => s.step)).toEqual([IMAC]);
  });

  it("a person's step stays one: Associated Domains on developer.apple.com", async () => {
    const { map, ticket } = await seed();
    await nodeDb.updateNode(ticket.id, { blockedReason: 'Tick Associated Domains on developer.apple.com' });
    const [m] = await classifyUnkindedBlockers({ mapIds: [map.id], now: new Date(Date.now() + 2 * HOUR) });
    expect(m.items[0].plan).toEqual({ kind: 'person-step' });
    expect((await row(ticket.id)).tags).toEqual(['needs-human']);
  });

  it("leaves a fleet worker's own note alone", async () => {
    const { map, ticket } = await seed();
    await nodeDb.updateNode(ticket.id, { blockedReason: 'Fleet worker claudia: CI failed on PR #62 — fixing' });
    expect(await classifyUnkindedBlockers({ mapIds: [map.id], now: new Date(Date.now() + 2 * HOUR) })).toEqual([]);
    expect((await row(ticket.id)).blockerInfo).toBeNull();
  });

  it('a blocker from before blocked_at: only the one-time run takes it, and its dry run writes nothing', async () => {
    const { map, ticket } = await seed();
    await db.update(nodes).set({ blockedReason: 'needs a design choice from Dan' }).where(eq(nodes.id, ticket.id));
    expect(await classifyUnkindedBlockers({ mapIds: [map.id] })).toEqual([]);

    const [dry] = await classifyUnkindedBlockers({ mapIds: [map.id], legacy: true, dryRun: true });
    expect(dry.items.map((i) => i.plan.kind)).toEqual(['question']);
    expect((await row(ticket.id)).blockerInfo).toBeNull();

    await classifyUnkindedBlockers({ mapIds: [map.id], legacy: true });
    expect((await row(ticket.id)).blockerInfo).toEqual({ kind: 'question', answerer: 'Dan', auto: true });
  });

  it('the same text written again keeps the kind and the clock; a new text clears the kind', async () => {
    const { user, map, ticket } = await seed();
    await flagBlocker(map.id, ticket.id, { kind: 'question', reason: 'Which domain?' }, user.id);
    const first = await row(ticket.id);
    await nodeDb.updateNode(ticket.id, { blockedReason: 'Which domain?' });
    const same = await row(ticket.id);
    expect(same.blockerInfo).toEqual(first.blockerInfo);
    expect(same.blockedAt?.getTime()).toBe(first.blockedAt!.getTime());

    await nodeDb.updateNode(ticket.id, { blockedReason: 'Something else now' });
    expect((await row(ticket.id)).blockerInfo).toBeNull();
    await nodeDb.updateNode(ticket.id, { blockedReason: null });
    const cleared = await row(ticket.id);
    expect(cleared.blockedAt).toBeNull();
    expect(cleared.blockerInfo).toBeNull();
  });
});
