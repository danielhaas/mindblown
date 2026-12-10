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
import type { Ask, AskRow } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { users, workspaces, maps, nodes, fleets, asks, slackMessages, slackChannelPosts, webhookSubscriptions } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { replaceAsks } from '../../db/asks.js';
import { slackDmsReplaced } from '../slack.js';
import { slackChannelAnswered } from '../slackChannel.js';
import { inbox } from '../asksInbox.js';
import { runAskObsoleteChecks, type ObsoleteCheckDeps } from '../askObsoleteCheck.js';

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
    const item = (a: Ask) => ({ ask: a, mapId: s.map.id });
    await replaceAsks(s.fleet.id, s.map.id, [item(ask('collector-q', s.node.id, ['pending-notes'])), item({ ...ask('fleet-other', s.other.id, ['fleet-worker']), ticket: 99 })], {});
    await ageAll(60 * 60_000);
    const res = await replaceAsks(
      s.fleet.id,
      s.map.id,
      [item(ask('collector-q', s.node.id, ['pending-notes'])), item({ ...ask('fleet-other', s.other.id, ['fleet-worker']), ticket: 99 }), item(ask('fleet-new', s.node.id, ['fleet-worker']))],
      {},
    );
    expect(res.replaced).toEqual([]);
    for (const id of ['collector-q', 'fleet-other', 'fleet-new']) expect((await row(s.fleet.id, id)).status).toBe('open');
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
    expect(q.obsoleteHint).toMatchObject({ reason: 'The PR that adds the export merged.', provider: 'ollama' });
    expect((await row(s.fleet.id, 'fleet-q')).status).toBe('open');
    const refreshed = (d.refreshSlack.mock.calls[0] as unknown as [unknown, AskRow])[1];
    expect(refreshed.obsoleteHint?.reason).toBe('The PR that adds the export merged.');
  });

  it('an unchanged ticket is not asked again; a change to it is; the badge goes with the change', async () => {
    const d = deps();
    await runAskObsoleteChecks(new Date(), d.deps);
    const again = await runAskObsoleteChecks(new Date(), d.deps);
    expect(again).toMatchObject({ asked: 0, cached: 1 });
    expect(d.judge).toHaveBeenCalledTimes(1);

    await db.update(nodes).set({ text: 'Export to CSV and XLSX', updatedAt: new Date(Date.now() + 1000) }).where(eq(nodes.id, s.node.id));
    expect((await open())[0].obsoleteHint ?? null).toBeNull();
    const relevant = deps({ judge: vi.fn(async () => ({ verdict: 'relevant' as const, reason: '', provider: 'anthropic' })) });
    const third = await runAskObsoleteChecks(new Date(), relevant.deps);
    expect(third).toMatchObject({ asked: 1, flagged: 0 });
    expect((await open())[0].obsoleteHint ?? null).toBeNull();
    // The old badge is taken off the Slack messages.
    expect((relevant.refreshSlack.mock.calls[0] as unknown as [unknown, AskRow])[1].obsoleteHint).toBeNull();
  });

  it('AI off: nothing is asked, no badge; AI failing: no badge either', async () => {
    const off = deps({ aiOn: async () => false });
    expect(await runAskObsoleteChecks(new Date(), off.deps)).toMatchObject({ asked: 0, flagged: 0 });
    expect(off.judge).not.toHaveBeenCalled();
    expect((await open())[0].obsoleteHint ?? null).toBeNull();

    const failing = deps({ judge: vi.fn(async () => { throw new Error('backend down'); }) });
    const r = await runAskObsoleteChecks(new Date(), failing.deps);
    expect(r.errors).toHaveLength(1);
    expect((await open())[0].obsoleteHint ?? null).toBeNull();
    expect((await row(s.fleet.id, 'fleet-q')).status).toBe('open');
  });

  it('a question open less than a day is not read; the cap holds', async () => {
    await db.update(asks).set({ firstSeenAt: new Date() });
    const d = deps();
    expect(await runAskObsoleteChecks(new Date(), d.deps)).toMatchObject({ asked: 0 });
    await ageAll(25 * 60 * 60_000);
    expect(await runAskObsoleteChecks(new Date(), d.deps, 0)).toMatchObject({ asked: 0 });
  });
});
