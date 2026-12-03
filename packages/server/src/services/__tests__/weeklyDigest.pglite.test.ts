/**
 * The weekly "what changed" message (Onboarding 5/6) on PGlite — the Navy
 * scenario: this week a ticket shipped, a wiki page and a page hidden from
 * readers changed, Maren's proposal was declined with a reason, a new
 * proposal gathered +1s, an ask was routed to Maren. Maren (view-only)
 * gets the sections with wiki links and nothing about the hidden page; an
 * empty week sends nothing; her opt-out and the owner's switch hold.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mail = vi.hoisted(() => ({ send: vi.fn(async (_input: { to: string; subject: string; text: string; html: string }) => ({ ok: true as const })) }));

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
vi.mock('../slackChannel.js', () => ({ slackChannelDecided: vi.fn(async () => {}) }));
vi.mock('../../routes/nodes.js', () => ({ syncNodeToGitHub: vi.fn(async () => {}) }));
vi.mock('../../lib/email.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/email.js')>()),
  emailConfigured: () => true,
  sendEmail: (input: { to: string; subject: string; text: string; html: string }) => mail.send(input),
}));
vi.mock('../../lib/slack.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../lib/slack.js')>()), slackConfigured: () => false }));
vi.mock('../../lib/githubContext.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/githubContext.js')>()),
  getForgeContextForMap: async () => null,
  getGitHubContextForMap: async () => null,
}));

import { eq } from 'drizzle-orm';
import type { Ask } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { fleets, maps, mapPermissions, nodes, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { replaceAsks } from '../../db/asks.js';
import * as routesDb from '../../db/askRoutes.js';
import * as docChangesDb from '../../db/docChanges.js';
import * as weeklyDb from '../../db/weeklyDigests.js';
import { localDay } from '../../lib/localDay.js';
import { _resetRepoDocsCacheForTests } from '../repoDocs.js';
import { decideProposal, propose, supportProposal, type ProposalError } from '../proposals.js';
import { myWeekly, previewWeekly, runWeeklyDigests, weekdayOf } from '../weeklyDigest.js';
import * as digestMailsDb from '../../db/digestMails.js';

const CFG = { hour: 0, timeZone: 'Europe/Zurich' };
const DAY = 86_400_000;

let mapId: string;
let fleetId: string;
let owner: string;
let maren: string;
let root: string;
let now: Date;

const ok = <T extends object>(x: T): Exclude<T, ProposalError> => {
  if ('code' in x && 'status' in x) throw new Error(`refused: ${(x as unknown as ProposalError).message}`);
  return x as Exclude<T, ProposalError>;
};

function ask(id: string, over: Partial<Ask> = {}): Ask {
  return {
    id, ticket: null, requirement: null, title: null, url: null, sources: ['fleet-worker'], question: 'Which?', question_author: 'worker',
    options: [], answerer: 'Dan', hint: 'decision', priority: null, milestone: null, needs_version: false, idle_hours: null, moot: false,
    unblocks: { node_id: null, node_title: null, node_status: null, claimed_by: null, worker: null, pr: null, pr_state: null },
    ...over,
  };
}

beforeEach(async () => {
  await truncateAll(db);
  mail.send.mockClear();
  _resetRepoDocsCacheForTests();
  now = new Date();
  const [o] = await db.insert(users).values({ email: 'o@test.invalid', name: 'Owner' }).returning();
  const [r] = await db.insert(users).values({ email: 'maren@test.invalid', name: 'Maren' }).returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: o.id }).returning();
  const [f] = await db.insert(fleets).values({ name: 'claudia', ownerId: o.id }).returning();
  // No repo reachable: the reader gate goes by the path rules (deploy/ is hidden by default).
  const [m] = await db
    .insert(maps)
    .values({ name: 'Navy', createdBy: o.id, workspaceId: w.id, fleetId: f.id, aiPolicy: 'none', weeklyDigestDay: weekdayOf(localDay(now, CFG.timeZone)) })
    .returning();
  await db.insert(mapPermissions).values([
    { mapId: m.id, userId: o.id, permission: 'admin' },
    { mapId: m.id, userId: r.id, permission: 'view' },
  ]);
  const [n] = await db.insert(nodes).values({ mapId: m.id, text: 'Navy', createdBy: o.id }).returning();
  mapId = m.id;
  fleetId = f.id;
  owner = o.id;
  maren = r.id;
  root = n.id;
});

async function seedWeek() {
  const [area] = await db.insert(nodes).values({ mapId, parentId: root, text: 'Billing', createdBy: owner, status: 'todo' }).returning();
  await db.insert(nodes).values({ mapId, parentId: area.id, text: 'Import old invoices', createdBy: owner, status: 'done', percentComplete: 100, completedAt: new Date(now.getTime() - 2 * DAY) });
  await db.insert(nodes).values({ mapId, parentId: area.id, text: 'Shipped long ago', createdBy: owner, status: 'done', percentComplete: 100, completedAt: new Date(now.getTime() - 20 * DAY) });

  const base = { mapId, askedBy: maren, topic: 't', sources: [], status: 'merged' as const, check: null, reasons: [], section: '## X', prNumber: 1, prUrl: 'https://web.example/o/r/pull/1' };
  await docChangesDb.insertDocChange({ ...base, source: 'fill', path: 'docs/billing.md', heading: 'Import', created: false, mergedAt: new Date(now.getTime() - DAY) });
  await docChangesDb.insertDocChange({ ...base, source: 'fill', path: 'deploy/README.md', heading: 'Secrets', created: false, mergedAt: new Date(now.getTime() - DAY) });

  const declined = ok(await propose(mapId, maren, { kind: 'addition', title: 'Rename tasks to goals' }));
  ok(await decideProposal(mapId, declined.nodeId, owner, { decision: 'decline', reason: 'Tasks is the word our customers use' }));
  const popular = ok(await propose(mapId, owner, { kind: 'addition', title: 'CSV export' }));
  ok(await supportProposal(mapId, popular.nodeId, maren, true));
  const hiddenProposal = ok(await propose(mapId, owner, { kind: 'change', title: 'Rotate deploy keys', anchor: { docPath: 'deploy/README.md', quote: 'Keys.' } }));

  await replaceAsks(fleetId, mapId, [{ ask: ask('ask-1', { question: 'Which invoices count as old?', title: 'Import old invoices' }), mapId }], {} as never);
  await routesDb.setRoute({ mapId, askId: 'ask-1', userId: maren, whoKnows: null, urgent: false, source: 'member', routedBy: owner });
  // The week ends after what was just written.
  now = new Date(Date.now() + 1000);
  return { declined, popular, hiddenProposal };
}

describe('the weekly "what changed" message (Onboarding 5/6, PGlite)', () => {
  it('previews a view-only member\'s week: every section, wiki links, nothing about a page hidden from readers', async () => {
    const { declined, popular, hiddenProposal } = await seedWeek();
    const p = (await previewWeekly(mapId, maren, now))!;
    expect(p.wouldSend).toBe(true);
    expect(p.channel).toBe('mail');
    const by = Object.fromEntries(p.digest.sections.map((s) => [s.key, s]));
    expect(Object.keys(by)).toEqual(['shipped', 'wiki', 'proposals', 'waiting', 'decisions'].filter((k) => k in by));

    expect(by.shipped.lines.map((l) => [l.text, l.detail])).toEqual([['Import old invoices', 'in Billing']]);
    expect(by.wiki.lines.map((l) => l.text)).toEqual(['docs/billing.md']);
    expect(by.wiki.lines[0].url).toContain(`?map=${mapId}&view=wiki&page=docs%2Fbilling.md`);
    expect(by.proposals.lines[0]).toMatchObject({ text: 'Your proposal “Rename tasks to goals”: Declined', detail: 'Reason: Tasks is the word our customers use' });
    expect(by.proposals.lines[0].url).toContain(`view=wiki&proposal=${declined.nodeId}`);
    expect(by.proposals.lines.some((l) => l.text.includes('CSV export') && l.detail === '1 × +1' && l.url.includes(popular.nodeId))).toBe(true);
    expect(by.waiting.lines[0]).toMatchObject({ text: 'Which invoices count as old?' });

    // Hidden from readers: neither the page's change nor the proposal on it.
    expect(p.text).not.toContain('deploy/README.md');
    expect(p.text).not.toContain(hiddenProposal.nodeId);
    expect(p.text).not.toContain('Rotate deploy keys');
    // Every link goes into the wiki.
    for (const url of p.text.match(/https?:\/\/\S+/g)!.filter((u) => u.includes(`map=${mapId}`))) expect(url).toContain('view=wiki');

    // The owner sees the hidden page's change and proposal.
    const o = (await previewWeekly(mapId, owner, now))!;
    expect(o.text).toContain('deploy/README.md');
    expect(o.text).toContain('Rotate deploy keys');
  });

  it('sends one message per member on the map\'s weekday, once', async () => {
    await seedWeek();
    const r = await runWeeklyDigests(now, CFG);
    expect(r.errors).toEqual([]);
    expect(r.sent).toBe(2);
    const toMaren = mail.send.mock.calls.map((c) => c[0]).find((m) => m.to === 'maren@test.invalid')!;
    expect(toMaren.subject).toMatch(/^Navy this week: 1 shipped/);
    expect(toMaren.text).toContain('Settings → Daily mail');
    // A second tick that day sends nothing.
    mail.send.mockClear();
    expect((await runWeeklyDigests(now, CFG)).sent).toBe(0);
    expect(mail.send).not.toHaveBeenCalled();
  });

  it('not on another weekday', async () => {
    await seedWeek();
    await db.update(maps).set({ weeklyDigestDay: (weekdayOf(localDay(now, CFG.timeZone)) + 1) % 7 }).where(eq(maps.id, mapId));
    expect((await runWeeklyDigests(now, CFG)).checked).toBe(0);
    expect(mail.send).not.toHaveBeenCalled();
  });

  it('an empty week sends nothing', async () => {
    const r = await runWeeklyDigests(now, CFG);
    expect(r.checked).toBe(2);
    expect(r.empty).toBe(2);
    expect(mail.send).not.toHaveBeenCalled();
    expect((await previewWeekly(mapId, maren, now))!.wouldSend).toBe(false);
  });

  it('a person\'s opt-out holds for that map; the owner\'s switch stops it for everyone', async () => {
    await seedWeek();
    await weeklyDb.setPersonEnabled(maren, mapId, false);
    await runWeeklyDigests(now, CFG);
    expect(mail.send.mock.calls.map((c) => c[0].to)).toEqual(['o@test.invalid']);
    expect((await previewWeekly(mapId, maren, now))!).toMatchObject({ optedOut: true, wouldSend: false });

    await truncateAll(db);
    mail.send.mockClear();
    // Fresh map, owner switched it off.
    const [o] = await db.insert(users).values({ email: 'o2@test.invalid', name: 'Owner' }).returning();
    const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w2', ownerId: o.id }).returning();
    const [m] = await db.insert(maps).values({ name: 'Off', createdBy: o.id, workspaceId: w.id, weeklyDigest: false, weeklyDigestDay: weekdayOf(localDay(now, CFG.timeZone)) }).returning();
    const [n] = await db.insert(nodes).values({ mapId: m.id, text: 'Off', createdBy: o.id }).returning();
    await db.insert(nodes).values({ mapId: m.id, parentId: n.id, text: 'Done', createdBy: o.id, status: 'done', completedAt: new Date(now.getTime() - DAY) });
    expect((await runWeeklyDigests(now, CFG)).checked).toBe(0);
    expect(mail.send).not.toHaveBeenCalled();
  });

  it("the person's own list names the day and where it goes (their switch in Your notifications)", async () => {
    await seedWeek();
    const mine = await myWeekly(maren);
    expect(mine).toEqual([expect.objectContaining({ mapId, mapEnabled: true, enabled: true, channel: 'mail' })]);
  });

  it('whoever switched the daily mail off gets no weekly one either', async () => {
    await seedWeek();
    await digestMailsDb.setDigestMailEnabled(maren, false);
    const r = await runWeeklyDigests(now, CFG);
    expect(r.errors).toEqual([]);
    expect(mail.send.mock.calls.map((c) => c[0].to)).toEqual(['o@test.invalid']);
    expect((await previewWeekly(mapId, maren, now))!).toMatchObject({ optedOut: true, wouldSend: false });
  });

  it('a failed send gives the day back for the next tick', async () => {
    await seedWeek();
    mail.send.mockImplementation(async () => ({ ok: false, error: 'smtp down' }) as never);
    const r = await runWeeklyDigests(now, CFG);
    expect(r.sent).toBe(0);
    expect(r.errors[0]).toMatch(/retry next tick/);
    mail.send.mockImplementation(async () => ({ ok: true as const }));
    expect((await runWeeklyDigests(now, CFG)).sent).toBe(2);
  });
});
