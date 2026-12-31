/**
 * Obsolete questions found automatically, on a real Postgres (PGlite):
 *   1. a newer ask of the same ticket and source closes the older one as
 *      replaced (MindBlown's Obsolete answer), and its DM / channel post is
 *      edited to "Replaced by a newer question"; a different source on the
 *      same ticket stays open;
 *   2. the AI check: a probably_obsolete verdict sets the badge without
 *      closing; an unchanged ticket is not asked again; AI off → no badge.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
vi.mock('../../lib/githubContext.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/githubContext.js')>()),
  getGitHubContextForMap: vi.fn(async () => null),
}));
const slackApi = vi.hoisted(() => ({ updateMessage: vi.fn(async () => ({ ok: true })) }));
vi.mock('../../lib/slack.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/slack.js')>()),
  slackConfigured: () => true,
  slackInteractive: () => true,
  updateMessage: slackApi.updateMessage,
}));

import { and, eq } from 'drizzle-orm';
import { showcaseQuestionAskId, showcaseQuestionAskMapId, type Ask, type AskRow } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { users, workspaces, maps, nodes, fleets, asks, slackMessages, slackChannelPosts, webhookSubscriptions } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { replaceAsks } from '../../db/asks.js';
import { slackDmsReplaced } from '../slack.js';
import { slackChannelAnswered } from '../slackChannel.js';
import { fleetInbox, inbox, resolveFleetAnswer } from '../asksInbox.js';
import { answerAsk } from '../asks.js';
import { upsertShowcase } from '../../db/showcase.js';
import { checkAskObsoleteNow, clearStaleObsoleteBadges, OBSOLETE_FAILURE_BACKOFF_MS, runAskObsoleteChecks, type ObsoleteCheckDeps } from '../askObsoleteCheck.js';

function ask(id: string, nodeId: string, sources: string[], question = 'Which?'): Ask {
  return {
    id, ticket: 12, requirement: null, title: `Ask ${id}`, url: null, sources, question, question_author: 'worker',
    options: ['A', 'B'], answerer: 'Dan', hint: 'decision', priority: null, milestone: null, needs_version: false, idle_hours: null, moot: false,
    unblocks: { node_id: nodeId, node_title: 'T', node_status: 'blocked', claimed_by: null, worker: null, pr: null, pr_state: null },
  };
}

async function seed() {
  const [owner] = await db.insert(users).values({ email: 'dan@example.com', name: 'Dan' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: 'W', slug: `w-${Math.random()}`, ownerId: owner.id }).returning();
  const [fleet] = await db.insert(fleets).values({ name: 'F', ownerId: owner.id }).returning();
  const [map] = await db.insert(maps).values({ workspaceId: ws.id, name: 'Navy App', createdBy: owner.id, fleetId: fleet.id }).returning();
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: 'root', createdBy: owner.id }).returning();
  const [node] = await db.insert(nodes).values({ mapId: map.id, parentId: root.id, text: 'Export to CSV', createdBy: owner.id, status: 'todo' }).returning();
  const [other] = await db.insert(nodes).values({ mapId: map.id, parentId: root.id, text: 'Login page', createdBy: owner.id, status: 'todo' }).returning();
  return { owner, ws, fleet, map, node, other };
}

const row = async (fleetId: string, askId: string) => (await db.select().from(asks).where(and(eq(asks.fleetId, fleetId), eq(asks.askId, askId))))[0];
const ageAll = (ms: number) => db.update(asks).set({ firstSeenAt: new Date(Date.now() - ms) });

let s: Awaited<ReturnType<typeof seed>>;
beforeEach(async () => {
  await truncateAll(db);
  slackApi.updateMessage.mockClear();
  s = await seed();
});

describe('Obsolete on a showcase draft question', () => {
  it('the open row is found by its id, closed, and stays closed', async () => {
    await upsertShowcase(s.map.id, { openQuestions: ['Rule: is AI still only used to pick the rule?'] });
    const open = async () => {
      const r = await fleetInbox(s.owner.id, s.fleet.id, { status: 'open' });
      if ('status' in r) throw new Error(r.message);
      return r.items.filter((i) => showcaseQuestionAskMapId(i.ask.id));
    };
    const [q] = await open();
    const key = await resolveFleetAnswer(s.owner.id, s.fleet.id, q.ask.id, s.map.id);
    expect(key).toEqual({ fleetId: s.fleet.id, mapId: s.map.id, askId: q.ask.id });
    if ('status' in key) return;
    expect((await answerAsk(key, { action: 'obsolete', by: 'Dan' }, s.owner.id)).ok).toBe(true);
    expect(await open()).toEqual([]);
  });

  it("another fleet's map is not found", async () => {
    const [stranger] = await db.insert(users).values({ email: 'x@example.com', name: 'X' }).returning();
    const [other] = await db.insert(fleets).values({ name: 'G', ownerId: stranger.id }).returning();
    expect(await resolveFleetAnswer(stranger.id, other.id, showcaseQuestionAskId(s.map.id, 'Q?'), s.map.id)).toMatchObject({ code: 'ASK_NOT_FOUND' });
  });
});

describe('a newer question replaces the older one', () => {
  it('same ticket, same source: the older ask is closed as replaced by MindBlown; its DM and channel post say so, without buttons', async () => {
    const meta = { sources_read: ['fleet-worker@host-a'] };
    const item = (a: Ask) => ({ ask: a, mapId: s.map.id });
    await replaceAsks(s.fleet.id, s.map.id, [item(ask('fleet-old', s.node.id, ['fleet-worker']))], meta);
    await ageAll(60 * 60_000);
    // A DM and a channel post went out for the old question.
    const key = `ask:${s.map.id}:fleet-old`;
    await db.insert(slackMessages).values({ userId: s.owner.id, itemKey: key, summary: 'Navy App: Ask fleet-old', channel: 'D1', ts: '1.1' });
    const [sub] = await db.insert(webhookSubscriptions).values({ workspaceId: s.ws.id, mapId: s.map.id, url: 'slack:C1', secret: 'x' }).returning();
    await db.insert(slackChannelPosts).values({ subscriptionId: sub.id, itemKey: key, channel: 'C1', ts: '2.2', summary: 'Navy App: Ask fleet-old' });

    const res = await replaceAsks(
      s.fleet.id,
      s.map.id,
      [item(ask('fleet-old', s.node.id, ['fleet-worker'])), item(ask('fleet-new', s.node.id, ['fleet-worker'], 'And now?'))],
      meta,
    );
    expect(res.opened.map((o) => o.ask.id)).toEqual(['fleet-new']);
    expect(res.replaced.map((r) => r.askId)).toEqual(['fleet-old']);

    const old = await row(s.fleet.id, 'fleet-old');
    const date = new Date().toISOString().slice(0, 10);
    expect(old.status).toBe('answered');
    expect(old.answeredBy).toBe('MindBlown');
    expect(old.answer).toMatchObject({ action: 'obsolete', by: 'MindBlown', decision: `Replaced by a newer question — ${date}`, replacedBy: 'fleet-new' });
    expect((await row(s.fleet.id, 'fleet-new')).status).toBe('open');
    // The node is not touched: the newer question is its blocker now.
    expect((await db.select().from(nodes).where(eq(nodes.id, s.node.id)))[0].description).toBeNull();

    await slackChannelAnswered(s.map.id, 'fleet-old', res.replaced[0].row);
    expect(await slackDmsReplaced(s.fleet.id, s.map.id, 'fleet-old')).toBe(1);
    const edits = slackApi.updateMessage.mock.calls as unknown as Array<[string, string, { text: string; blocks: Array<{ type: string }> }]>;
    expect(edits.map((c) => c[0]).sort()).toEqual(['C1', 'D1']);
    for (const [, , msg] of edits) {
      expect(msg.text).toContain('Replaced by a newer question');
      expect(msg.blocks.some((b) => b.type === 'actions')).toBe(false);
    }
    // The DM is closed in the ledger: the sweep does not edit it again.
    expect((await db.select().from(slackMessages).where(eq(slackMessages.itemKey, key)))[0].resolvedAt).not.toBeNull();

    // The collector keeps sending the old one: it stays replaced, and is not "replaced" twice.
    const again = await replaceAsks(s.fleet.id, s.map.id, [item(ask('fleet-old', s.node.id, ['fleet-worker'])), item(ask('fleet-new', s.node.id, ['fleet-worker'], 'And now?'))], meta);
    expect(again.replaced).toEqual([]);
    expect((await row(s.fleet.id, 'fleet-old')).status).toBe('answered');
  });

  it('a different source on the same ticket stays open; so does a question of another ticket', async () => {
    const meta = { sources_read: ['leidang-asks-collect@host-a'] };
    const item = (a: Ask) => ({ ask: a, mapId: s.map.id });
    await replaceAsks(s.fleet.id, s.map.id, [item(ask('collector-q', s.node.id, ['pending-notes'])), item({ ...ask('fleet-other', s.other.id, ['fleet-worker']), ticket: 99 })], meta);
    await ageAll(60 * 60_000);
    const res = await replaceAsks(
      s.fleet.id,
      s.map.id,
      [item(ask('collector-q', s.node.id, ['pending-notes'])), item({ ...ask('fleet-other', s.other.id, ['fleet-worker']), ticket: 99 }), item(ask('fleet-new', s.node.id, ['fleet-worker']))],
      meta,
    );
    expect(res.replaced).toEqual([]);
    for (const id of ['collector-q', 'fleet-other', 'fleet-new']) expect((await row(s.fleet.id, id)).status).toBe('open');
  });

  it('the same forge ticket on two different nodes: both stay open', async () => {
    const meta = { sources_read: ['fleet-worker@host-a'] };
    const item = (a: Ask) => ({ ask: a, mapId: s.map.id });
    // Both ask() rows carry ticket 12 — a split-off node kept the original issue.
    await replaceAsks(s.fleet.id, s.map.id, [item(ask('fleet-b', s.other.id, ['fleet-worker']))], meta);
    await ageAll(60 * 60_000);
    const res = await replaceAsks(s.fleet.id, s.map.id, [item(ask('fleet-b', s.other.id, ['fleet-worker'])), item(ask('fleet-a', s.node.id, ['fleet-worker']))], meta);
    expect(res.replaced).toEqual([]);
    for (const id of ['fleet-a', 'fleet-b']) expect((await row(s.fleet.id, id)).status).toBe('open');
  });

  it('collector items of different sources on one node both stay open, also when a rollup item comes back after a missed tick', async () => {
    const meta = { sources_read: ['leidang-asks-collect@host-a'] };
    const item = (a: Ask) => ({ ask: a, mapId: s.map.id });
    const blocker = ask('node:11111111', s.node.id, ['github', 'pending-notes']);
    const worker = ask('q:Which build?', s.node.id, ['rollup:host-a'], 'Which build?');
    await replaceAsks(s.fleet.id, s.map.id, [item(blocker), item(worker)], meta);
    await ageAll(60 * 60_000);
    // The rollup fetch misses a tick: the worker item vanishes, then comes back with a fresh first_seen_at.
    await replaceAsks(s.fleet.id, s.map.id, [item(blocker)], meta);
    const back = await replaceAsks(s.fleet.id, s.map.id, [item(blocker), item(worker)], meta);
    expect(back.opened.map((o) => o.ask.id)).toEqual(['q:Which build?']);
    expect(back.replaced).toEqual([]);
    for (const id of ['node:11111111', 'q:Which build?']) expect((await row(s.fleet.id, id)).status).toBe('open');
  });

  it('a replaced row opens again when the row that replaced it disappears from the push', async () => {
    const meta = { sources_read: ['leidang-asks-collect@host-a'] };
    const item = (a: Ask) => ({ ask: a, mapId: s.map.id });
    const older = ask('node:aaaa', s.node.id, ['github']);
    const newer = ask('node:bbbb', s.node.id, ['github'], 'And now?');
    await replaceAsks(s.fleet.id, s.map.id, [item(older)], meta);
    await ageAll(60 * 60_000);
    const firstSeen = (await row(s.fleet.id, 'node:aaaa')).firstSeenAt.getTime();
    const r1 = await replaceAsks(s.fleet.id, s.map.id, [item(older), item(newer)], meta);
    expect(r1.replaced.map((r) => r.askId)).toEqual(['node:aaaa']);

    const r2 = await replaceAsks(s.fleet.id, s.map.id, [item(older)], meta);
    expect(r2.opened.map((o) => o.ask.id)).toEqual(['node:aaaa']);
    expect(r2.kept).toBe(0);
    const again = await row(s.fleet.id, 'node:aaaa');
    expect(again).toMatchObject({ status: 'open', answer: null, answeredBy: null, answeredAt: null });
    expect(again.firstSeenAt.getTime()).toBe(firstSeen);
    // Sent again unchanged: it stays open, nothing is opened twice.
    const r3 = await replaceAsks(s.fleet.id, s.map.id, [item(older)], meta);
    expect(r3.opened).toEqual([]);
    expect((await row(s.fleet.id, 'node:aaaa')).status).toBe('open');
  });

  it('an unnamed push replaces nothing (rows with no pushed_by included)', async () => {
    const item = (a: Ask) => ({ ask: a, mapId: s.map.id });
    await replaceAsks(s.fleet.id, s.map.id, [item(ask('fleet-old', s.node.id, ['fleet-worker']))], {});
    await ageAll(60 * 60_000);
    const res = await replaceAsks(s.fleet.id, s.map.id, [item(ask('fleet-old', s.node.id, ['fleet-worker'])), item(ask('fleet-new', s.node.id, ['fleet-worker'], 'And now?'))], {});
    expect(res.opened.map((o) => o.ask.id)).toEqual(['fleet-new']);
    expect(res.replaced).toEqual([]);
    for (const id of ['fleet-old', 'fleet-new']) expect((await row(s.fleet.id, id)).status).toBe('open');
  });
});

describe('the AI check (suggestion only)', () => {
  const open = async (): Promise<AskRow[]> => (await inbox({ fleetId: s.fleet.id, mapId: s.map.id }, { status: 'open' }, true)).items;
  const deps = (over: Partial<ObsoleteCheckDeps> = {}) => {
    const judge = vi.fn(async () => ({ verdict: 'probably_obsolete' as const, reason: 'The PR that adds the export merged.', provider: 'ollama' }));
    const refreshSlack = vi.fn(async () => 0);
    return { judge, refreshSlack, deps: { aiOn: async () => true, judge, refreshSlack, ...over } as ObsoleteCheckDeps };
  };

  beforeEach(async () => {
    await replaceAsks(s.fleet.id, s.map.id, [{ ask: ask('fleet-q', s.node.id, ['fleet-worker']), mapId: s.map.id }], {});
    await ageAll(25 * 60 * 60_000);
  });

  it('probably_obsolete: the badge shows (provider as it answered), the ask stays open; Slack is re-rendered', async () => {
    const d = deps();
    const r = await runAskObsoleteChecks(new Date(), d.deps);
    expect(r).toMatchObject({ asked: 1, flagged: 1, errors: [] });
    const prompt = (d.judge.mock.calls[0] as unknown as [string, string])[1];
    expect(prompt).toContain('Which?');
    expect(prompt).toContain('Title: Export to CSV');
    const [q] = await open();
    expect(q.status).toBe('open');
    expect(q.check).toMatchObject({ verdict: 'moot', reason: 'The PR that adds the export merged.', checkedBy: 'AI check (ollama)', stale: null });
    expect((await row(s.fleet.id, 'fleet-q')).status).toBe('open');
    const refreshed = (d.refreshSlack.mock.calls[0] as unknown as [unknown, AskRow])[1];
    expect(refreshed.check?.reason).toBe('The PR that adds the export merged.');
  });

  it('an unchanged ticket is not asked again; a change to it is; the badge goes with the change', async () => {
    const d = deps();
    await runAskObsoleteChecks(new Date(), d.deps);
    const again = await runAskObsoleteChecks(new Date(), d.deps);
    expect(again).toMatchObject({ asked: 0, cached: 1 });
    expect(d.judge).toHaveBeenCalledTimes(1);

    await db.update(nodes).set({ text: 'Export to CSV and XLSX', updatedAt: new Date(Date.now() + 1000) }).where(eq(nodes.id, s.node.id));
    expect((await open())[0].check ?? null).toBeNull();
    const relevant = deps({ judge: vi.fn(async () => ({ verdict: 'relevant' as const, reason: '', provider: 'anthropic' })) });
    const third = await runAskObsoleteChecks(new Date(), relevant.deps);
    expect(third).toMatchObject({ asked: 1, flagged: 0 });
    expect((await open())[0].check ?? null).toBeNull();
    // The old badge is taken off the Slack messages.
    expect((relevant.refreshSlack.mock.calls[0] as unknown as [unknown, AskRow])[1].check).toBeNull();
  });

  // #844: a question answered in another ticket the ticket mentions as #N.
  it('reads the tickets the ticket mentions; a change there reads the question again, an unchanged one stays cached', async () => {
    const link = (n: number) => ({ provider: 'github', externalId: `o/r#${n}`, url: `https://github.com/o/r/issues/${n}` });
    await db.update(nodes).set({ description: 'Format: see #13.', externalLinks: [link(12)] }).where(eq(nodes.id, s.node.id));
    await db.update(nodes).set({ text: 'Export format decision', description: 'Decided: CSV only.', externalLinks: [link(13)] }).where(eq(nodes.id, s.other.id));
    const d = deps();
    expect(await runAskObsoleteChecks(new Date(), d.deps)).toMatchObject({ asked: 1 });
    const prompt = (d.judge.mock.calls[0] as unknown as [string, string])[1];
    expect(prompt).toContain('<linked-ticket ref="#13">');
    expect(prompt).toContain('Decided: CSV only.');
    expect(await runAskObsoleteChecks(new Date(), d.deps)).toMatchObject({ asked: 0, cached: 1 });

    // Only the linked ticket changes — the question's own ticket does not.
    await db.update(nodes).set({ description: 'Decided: CSV and XLSX.' }).where(eq(nodes.id, s.other.id));
    expect(await runAskObsoleteChecks(new Date(), d.deps)).toMatchObject({ asked: 1 });
    expect((d.judge.mock.calls[1] as unknown as [string, string])[1]).toContain('Decided: CSV and XLSX.');
  });

  it('the badge goes when a linked ticket changes, though the ask\'s own ticket did not', async () => {
    const link = (n: number) => ({ provider: 'github', externalId: `o/r#${n}`, url: `https://github.com/o/r/issues/${n}` });
    await db.update(nodes).set({ description: 'Format: see #13.', externalLinks: [link(12)] }).where(eq(nodes.id, s.node.id));
    await db.update(nodes).set({ description: 'Decided: CSV only.', externalLinks: [link(13)] }).where(eq(nodes.id, s.other.id));
    const d = deps();
    await runAskObsoleteChecks(new Date(), d.deps);
    expect((await open())[0].check).toBeTruthy();
    await db.update(nodes).set({ description: 'Withdrawn: format still open.' }).where(eq(nodes.id, s.other.id));
    expect((await open())[0].check ?? null).toBeNull();
    expect(await clearStaleObsoleteBadges(d.refreshSlack, new Date())).toBe(1);
  });

  it('AI off: nothing is asked, no badge; AI failing: no badge either', async () => {
    const off = deps({ aiOn: async () => false });
    expect(await runAskObsoleteChecks(new Date(), off.deps)).toMatchObject({ asked: 0, flagged: 0 });
    expect(off.judge).not.toHaveBeenCalled();
    expect((await open())[0].check ?? null).toBeNull();

    const failing = deps({ judge: vi.fn(async () => { throw new Error('backend down'); }) });
    const r = await runAskObsoleteChecks(new Date(), failing.deps);
    expect(r.errors).toHaveLength(1);
    expect((await open())[0].check ?? null).toBeNull();
    expect((await row(s.fleet.id, 'fleet-q')).status).toBe('open');
  });

  it('failing reads back off: after two failures the ask is skipped for three days, so the cap moves on to younger asks', async () => {
    await replaceAsks(s.fleet.id, s.map.id, [{ ask: ask('fleet-q', s.node.id, ['fleet-worker']), mapId: s.map.id }, { ask: ask('fleet-young', s.other.id, ['fleet-worker']), mapId: s.map.id }], {});
    await db.update(asks).set({ firstSeenAt: new Date(Date.now() - 30 * 60 * 60_000) }).where(eq(asks.askId, 'fleet-q'));
    await db.update(asks).set({ firstSeenAt: new Date(Date.now() - 26 * 60 * 60_000) }).where(eq(asks.askId, 'fleet-young'));
    const prompts: string[] = [];
    const judge = vi.fn(async (_m: string, p: string) => {
      prompts.push(p);
      if (p.includes('Export to CSV')) throw new Error('backend down');
      return { verdict: 'relevant' as const, reason: '', provider: 'ollama' };
    });
    const d = deps({ judge });
    const now = new Date();
    // Cap 1: the oldest (failing) ask takes it twice.
    expect(await runAskObsoleteChecks(now, d.deps, 1)).toMatchObject({ asked: 1, backedOff: 0 });
    expect(await runAskObsoleteChecks(now, d.deps, 1)).toMatchObject({ asked: 1, backedOff: 0 });
    expect(prompts.every((p) => p.includes('Export to CSV'))).toBe(true);
    // Then it is skipped, and the younger ask is read.
    const third = await runAskObsoleteChecks(now, d.deps, 1);
    expect(third).toMatchObject({ asked: 1, backedOff: 1, errors: [] });
    expect(prompts[2]).toContain('Login page');
    // Three days later it is tried again.
    const later = new Date(now.getTime() + OBSOLETE_FAILURE_BACKOFF_MS + 60_000);
    prompts.length = 0;
    expect(await runAskObsoleteChecks(later, d.deps, 1)).toMatchObject({ asked: 1, backedOff: 0 });
    expect(prompts[0]).toContain('Export to CSV');
  });

  it('a stale badge comes off Slack on the Slack round: the node changed, or the question did', async () => {
    await runAskObsoleteChecks(new Date(), deps().deps);
    const refresh = vi.fn(async () => 0);
    // Still current: nothing to do.
    expect(await clearStaleObsoleteBadges(refresh)).toBe(0);
    expect(refresh).not.toHaveBeenCalled();

    await db.update(nodes).set({ text: 'Export to CSV and XLSX', updatedAt: new Date(Date.now() + 1000) }).where(eq(nodes.id, s.node.id));
    expect(await clearStaleObsoleteBadges(refresh)).toBe(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    const [fleet, r] = refresh.mock.calls[0] as unknown as [{ id: string }, AskRow];
    expect(fleet.id).toBe(s.fleet.id);
    expect(r.ask.id).toBe('fleet-q');
    expect(r.status).toBe('open');
    expect(r.check).toBeNull();
    // Done once: the next round leaves it alone.
    expect(await clearStaleObsoleteBadges(refresh)).toBe(0);
    expect(refresh).toHaveBeenCalledTimes(1);

    // A new verdict, then the question's text changes under the same id.
    await runAskObsoleteChecks(new Date(), deps().deps);
    expect((await open())[0].check).toBeTruthy();
    await db.update(asks).set({ payload: { ...ask('fleet-q', s.node.id, ['fleet-worker']), question: 'Which one now?' } }).where(eq(asks.askId, 'fleet-q'));
    expect(await clearStaleObsoleteBadges(refresh)).toBe(1);
    expect((refresh.mock.calls[1] as unknown as [unknown, AskRow])[1].check).toBeNull();
  });

  it('a question open less than a day is not read; the cap holds', async () => {
    await db.update(asks).set({ firstSeenAt: new Date() });
    const d = deps();
    expect(await runAskObsoleteChecks(new Date(), d.deps)).toMatchObject({ asked: 0 });
    await ageAll(25 * 60 * 60_000);
    expect(await runAskObsoleteChecks(new Date(), d.deps, 0)).toMatchObject({ asked: 0 });
  });

  it('"Check again" in Slack (checkAskObsoleteNow): a question open under a day is read now; the cache holds; AI off reads nothing', async () => {
    await db.update(asks).set({ firstSeenAt: new Date() });
    const fleet = { id: s.fleet.id, name: 'F' };
    const d = deps();
    const [q] = await open();
    const first = await checkAskObsoleteNow(fleet, q, 'Navy App', new Date(), d.deps);
    expect(first).toMatchObject({ read: 'asked', check: { verdict: 'moot', reason: 'The PR that adds the export merged.', checkedBy: 'AI check (ollama)' } });
    expect(d.judge).toHaveBeenCalledTimes(1);
    expect(d.refreshSlack).toHaveBeenCalledTimes(1);
    // Never closes it: a suggestion only.
    expect((await row(s.fleet.id, 'fleet-q')).status).toBe('open');
    // Ticket and question unchanged: the stored verdict, no second read.
    const second = await checkAskObsoleteNow(fleet, q, 'Navy App', new Date(), d.deps);
    expect(second).toMatchObject({ read: 'cached', check: { reason: 'The PR that adds the export merged.' } });
    expect(d.judge).toHaveBeenCalledTimes(1);
    const off = deps({ aiOn: async () => false });
    expect(await checkAskObsoleteNow(fleet, q, 'Navy App', new Date(), off.deps)).toEqual({ read: 'off', check: null });
    expect(off.judge).not.toHaveBeenCalled();
  });
});
