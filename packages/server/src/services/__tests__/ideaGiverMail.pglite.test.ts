/**
 * My page 7/7 — the idea-giver's short mail on PGlite. Rita is the Navy
 * map's idea-giver (view-only). The same day an ask is routed to her and an
 * idea of hers is marked done: exactly one mail, three lines, its button on
 * My page. A second tick that day sends nothing; a quiet next day sends
 * nothing; her switch and the daily mail's switch hold; a member who is not
 * an idea-giver gets none.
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
vi.mock('../../lib/githubContext.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/githubContext.js')>()),
  getForgeContextForMap: async () => null,
  getGitHubContextForMap: async () => null,
}));

import { and, eq } from 'drizzle-orm';
import type { Ask } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { fleets, maps, mapPermissions, nodes, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { replaceAsks } from '../../db/asks.js';
import * as routesDb from '../../db/askRoutes.js';
import * as ideaDb from '../../db/ideaGiverMails.js';
import * as digestMailsDb from '../../db/digestMails.js';
import { previewIdeaGiverMail, runIdeaGiverMails } from '../ideaGiverMail.js';
import { myWeekly } from '../weeklyDigest.js';

const CFG = { hour: 0, timeZone: 'Europe/Zurich' };
const DAY = 86_400_000;

let mapId: string;
let fleetId: string;
let owner: string;
let rita: string;
let root: string;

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
  const [o] = await db.insert(users).values({ email: 'o@test.invalid', name: 'Owner' }).returning();
  const [r] = await db.insert(users).values({ email: 'rita@test.invalid', name: 'Rita' }).returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: o.id }).returning();
  const [f] = await db.insert(fleets).values({ name: 'claudia', ownerId: o.id }).returning();
  const [m] = await db.insert(maps).values({ name: 'Navy', createdBy: o.id, workspaceId: w.id, fleetId: f.id, aiPolicy: 'none' }).returning();
  await db.insert(mapPermissions).values([
    { mapId: m.id, userId: o.id, permission: 'admin' },
    { mapId: m.id, userId: r.id, permission: 'view', ideaGiver: true },
  ]);
  const [n] = await db.insert(nodes).values({ mapId: m.id, text: 'Navy', createdBy: o.id }).returning();
  mapId = m.id;
  fleetId = f.id;
  owner = o.id;
  rita = r.id;
  root = n.id;
  // Older history: an idea of hers built last week — not news today.
  await db.insert(nodes).values({ mapId, parentId: root, text: 'Old export', createdBy: owner, status: 'done', percentComplete: 100, completedAt: new Date(Date.now() - 7 * DAY), reportedBy: { kind: 'user', userId: rita } });
});

/** The same day: an ask routed to Rita, and an idea of hers marked done. */
async function busyDay() {
  await replaceAsks(fleetId, mapId, [{ ask: ask('ask-1', { question: 'Which invoices count as old?' }), mapId }], {} as never);
  await routesDb.setRoute({ mapId, askId: 'ask-1', userId: rita, whoKnows: null, urgent: false, source: 'member', routedBy: owner });
  await db.insert(nodes).values({ mapId, parentId: root, text: 'CSV export', createdBy: owner, status: 'done', percentComplete: 100, completedAt: new Date(), reportedBy: { kind: 'user', userId: rita } });
  return new Date(Date.now() + 1000);
}

describe("the idea-giver's short mail (My page 7/7, PGlite)", () => {
  it('one mail after an ask is routed to her and an idea of hers is done the same day — three lines, the button opens My page', async () => {
    const now = await busyDay();
    const r = await runIdeaGiverMails(now, CFG);
    expect(r.errors).toEqual([]);
    expect(r.sent).toBe(1);
    expect(mail.send).toHaveBeenCalledTimes(1);
    const m = mail.send.mock.calls[0][0];
    expect(m.to).toBe('rita@test.invalid');
    expect(m.subject).toBe('Navy: 1 decision waiting, 1 idea finished');
    expect(m.text).toContain('1 decision waiting · 1 idea finished: CSV export');
    expect(m.text).not.toContain('Old export');
    expect(m.text).toContain(`?map=${mapId}&view=me`);
    expect(m.html).toContain(`?map=${mapId}&amp;view=me`);
    expect(m.text.trim().split('\n').filter((l) => l.trim()).length).toBeLessThanOrEqual(3);

    // A second tick that day: nothing.
    mail.send.mockClear();
    expect((await runIdeaGiverMails(new Date(now.getTime() + 60_000), CFG)).checked).toBe(0);
    expect(mail.send).not.toHaveBeenCalled();

    // The next day is quiet (the ask still waits, but it is not new): nothing.
    const r2 = await runIdeaGiverMails(new Date(now.getTime() + DAY), CFG);
    expect(r2).toMatchObject({ checked: 1, empty: 1, sent: 0 });
    expect(mail.send).not.toHaveBeenCalled();
  });

  it('a quiet day sends nothing', async () => {
    const r = await runIdeaGiverMails(new Date(), CFG);
    expect(r).toMatchObject({ checked: 1, empty: 1, sent: 0 });
    expect(mail.send).not.toHaveBeenCalled();
    expect((await previewIdeaGiverMail(mapId, rita))!.wouldSend).toBe(false);
  });

  it('a dropped idea is news too', async () => {
    await db.insert(nodes).values({ mapId, parentId: root, text: 'Dark mode', createdBy: owner, deletedAt: new Date(), reportedBy: { kind: 'user', userId: rita } });
    await runIdeaGiverMails(new Date(Date.now() + 1000), CFG);
    expect(mail.send.mock.calls[0][0].text).toContain('1 idea dropped: Dark mode');
  });

  it('her switch holds, and so does switching the daily mail off', async () => {
    let now = await busyDay();
    await ideaDb.setPersonEnabled(rita, mapId, false);
    expect((await runIdeaGiverMails(now, CFG)).checked).toBe(0);
    expect((await previewIdeaGiverMail(mapId, rita, now))!).toMatchObject({ optedOut: true, wouldSend: false });

    await ideaDb.setPersonEnabled(rita, mapId, true);
    await digestMailsDb.setDigestMailEnabled(rita, false);
    now = new Date(now.getTime() + 1000);
    expect((await runIdeaGiverMails(now, CFG)).checked).toBe(0);
    expect(mail.send).not.toHaveBeenCalled();
  });

  it('only idea-givers get it', async () => {
    const now = await busyDay();
    await db.update(mapPermissions).set({ ideaGiver: false }).where(and(eq(mapPermissions.mapId, mapId), eq(mapPermissions.userId, rita)));
    expect((await runIdeaGiverMails(now, CFG)).checked).toBe(0);
    expect(mail.send).not.toHaveBeenCalled();
  });

  it('a failed send gives the day back, and the next tick tells it', async () => {
    const now = await busyDay();
    mail.send.mockImplementationOnce(async () => ({ ok: false, error: 'smtp down' }) as never);
    const r = await runIdeaGiverMails(now, CFG);
    expect(r.errors[0]).toContain('retry next tick');
    const r2 = await runIdeaGiverMails(new Date(now.getTime() + 60_000), CFG);
    expect(r2.sent).toBe(1);
    expect(mail.send.mock.calls[1][0].text).toContain('CSV export');
  });

  it("her own list carries the idea-giver flag and the switch", async () => {
    expect(await myWeekly(rita)).toEqual([expect.objectContaining({ mapId, ideaGiver: true, ideaMail: true })]);
    await ideaDb.setPersonEnabled(rita, mapId, false);
    expect(await myWeekly(rita)).toEqual([expect.objectContaining({ ideaMail: false })]);
    expect(await myWeekly(owner)).toEqual([expect.objectContaining({ ideaGiver: false })]);
  });
});
