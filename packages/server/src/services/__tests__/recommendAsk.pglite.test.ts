/**
 * What a check of an ask found (Questions 3), on a real Postgres (PGlite):
 * the written check comes back on the inbox and in "for me", goes stale when
 * the ask or its ticket changes or after 24 h, and never closes the ask.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
const ws = vi.hoisted(() => ({ broadcast: vi.fn() }));
vi.mock('../../ws.js', () => ws);
const slack = vi.hoisted(() => ({ slackAskRefresh: vi.fn(async (..._a: unknown[]) => 0) }));
vi.mock('../slack.js', () => slack);

import { eq } from 'drizzle-orm';
import type { Ask, AskRow } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { askChecks, asks, fleets, maps, nodes, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { replaceAsks } from '../../db/asks.js';
import { setRoute } from '../../db/askRoutes.js';
import { asksForMe } from '../askRouting.js';
import { inbox } from '../asksInbox.js';
import { clearAskCheck, recommendAsk, requestRecheck } from '../recommendAsk.js';

let s: { ownerId: string; editorId: string; fleetId: string; mapId: string; nodeId: string };

const ask = (over: Partial<Ask> = {}): Ask => ({
  id: 'fleet-q', ticket: 12, requirement: null, title: 'Export', url: null, sources: ['fleet-worker'], question: 'Which format?', question_author: 'worker',
  options: ['CSV', 'XLSX'], answerer: 'Dan', hint: 'decision', priority: null, milestone: null, needs_version: false, idle_hours: null, moot: false,
  unblocks: { node_id: s.nodeId, node_title: 'T', node_status: 'blocked', claimed_by: null, worker: null, pr: null, pr_state: null },
  ...over,
});
const push = (a: Ask) => replaceAsks(s.fleetId, s.mapId, [{ ask: a, mapId: s.mapId }], {});
const key = () => ({ fleetId: s.fleetId, mapId: s.mapId, askId: 'fleet-q' });
const shown = async (): Promise<AskRow> => (await inbox({ fleetId: s.fleetId, mapId: s.mapId }, { status: 'open' }, true)).items.find((r) => r.ask.id === 'fleet-q')!;
const INPUT = { recommendation: 'csv', reason: 'The importer only reads CSV.', evidence: ['importer.ts: parses CSV only'], checkedBy: 'check pass' };

beforeEach(async () => {
  await truncateAll(db);
  vi.clearAllMocks();
  const [owner] = await db.insert(users).values({ email: 'dan@example.com', name: 'Dan' }).returning();
  const [editor] = await db.insert(users).values({ email: 'rita@example.com', name: 'Rita' }).returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: owner.id }).returning();
  const [fleet] = await db.insert(fleets).values({ name: 'F', ownerId: owner.id }).returning();
  const [map] = await db.insert(maps).values({ workspaceId: w.id, name: 'Navy', createdBy: owner.id, fleetId: fleet.id }).returning();
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: 'root', createdBy: owner.id }).returning();
  const [node] = await db.insert(nodes).values({ mapId: map.id, parentId: root.id, text: 'Export', createdBy: owner.id, status: 'todo' }).returning();
  s = { ownerId: owner.id, editorId: editor.id, fleetId: fleet.id, mapId: map.id, nodeId: node.id };
  await push(ask());
  await db.update(asks).set({ firstSeenAt: new Date(Date.now() - 60 * 60_000) });
});

describe('recommendAsk', () => {
  it('round-trips on the inbox and "for me"; the option is spelled as the option; the ask stays open; the next push keeps it', async () => {
    const out = await recommendAsk(s.ownerId, key(), INPUT);
    const want = { verdict: 'recommend', recommendation: 'CSV', reason: INPUT.reason, evidence: INPUT.evidence, checkedBy: 'check pass', stale: null };
    expect(out).toMatchObject(want);
    await push(ask());
    const row = await shown();
    expect(row.status).toBe('open');
    expect(row.check).toMatchObject(want);
    await setRoute({ mapId: s.mapId, askId: 'fleet-q', userId: s.editorId, whoKnows: null, urgent: false, source: 'member', routedBy: null });
    expect((await asksForMe(s.editorId, s.mapId))[0].check).toMatchObject(want);
    expect(ws.broadcast).toHaveBeenCalledWith(s.mapId, { type: 'asks:updated', kind: 'check', askId: 'fleet-q' });
    expect(slack.slackAskRefresh).not.toHaveBeenCalled();
  });

  it('a new check replaces the old one; moot refreshes Slack, so does taking it back', async () => {
    await recommendAsk(s.ownerId, key(), INPUT);
    expect(await recommendAsk(s.ownerId, key(), { moot: true, reason: 'The export was dropped.' })).toMatchObject({ verdict: 'moot', recommendation: null, evidence: [], checkedBy: 'Dan' });
    expect(await db.select().from(askChecks)).toHaveLength(1);
    expect((slack.slackAskRefresh.mock.calls[0][1] as AskRow).check).toMatchObject({ verdict: 'moot' });
    expect(await clearAskCheck(key())).toBe(true);
    expect((slack.slackAskRefresh.mock.calls[1][1] as AskRow).check).toBeNull();
    expect(await clearAskCheck(key())).toBe(false);
  });

  it('stale: the ticket changed, the options changed, or it is a day old', async () => {
    await recommendAsk(s.ownerId, key(), INPUT);
    await db.update(nodes).set({ updatedAt: new Date(Date.now() + 1000) }).where(eq(nodes.id, s.nodeId));
    expect((await shown()).check?.stale).toBe('changed');
    await db.update(nodes).set({ updatedAt: new Date(Date.now() - 48 * 3_600_000) }).where(eq(nodes.id, s.nodeId));
    expect((await shown()).check?.stale).toBeNull();
    await push(ask({ options: ['CSV', 'XLSX', 'both'] }));
    expect((await shown()).check?.stale).toBe('changed');
    await push(ask());
    await db.update(asks).set({ firstSeenAt: new Date(Date.now() - 48 * 3_600_000) });
    expect(await recommendAsk(s.ownerId, key(), { ...INPUT, checkedAt: new Date(Date.now() - 25 * 3_600_000).toISOString() })).toMatchObject({ stale: 'old' });
  });

  it('an ask without a node, and a fleet-level ask, can be checked too', async () => {
    const none = { node_id: null, node_title: null, node_status: null, claimed_by: null, worker: null, pr: null, pr_state: null };
    await replaceAsks(s.fleetId, null, [{ ask: ask({ id: 'whole', unblocks: none }), mapId: null }], {});
    const k = { fleetId: s.fleetId, mapId: null, askId: 'whole' };
    expect(await recommendAsk(s.ownerId, k, INPUT)).toMatchObject({ recommendation: 'CSV', stale: null });
    await recommendAsk(s.ownerId, k, { moot: true, reason: 'Done.' });
    expect(await db.select().from(askChecks)).toHaveLength(1);
  });

  it('a person who does not own the map is recorded with their own name; bad input and an unknown ask are refused', async () => {
    expect(await recommendAsk(s.editorId, key(), INPUT)).toMatchObject({ checkedBy: 'Rita' });
    expect(await recommendAsk(s.ownerId, key(), { recommendation: 'CSV' })).toMatchObject({ status: 400 });
    expect(await recommendAsk(s.ownerId, { ...key(), askId: 'gone' }, INPUT)).toMatchObject({ status: 404 });
  });
});

describe('requestRecheck (Questions 6, Discuss)', () => {
  it('shows on the inbox until the check pass writes a newer check; a newer request replaces the older', async () => {
    await recommendAsk(s.ownerId, key(), { ...INPUT, checkedAt: new Date(Date.now() - 60_000).toISOString() });
    const r = await requestRecheck(s.editorId, key(), '  Is the CSV importer   deployed on support1? ');
    expect(r).toMatchObject({ question: 'Is the CSV importer deployed on support1?', requestedBy: 'Rita' });
    expect((await shown()).recheck).toMatchObject({ question: 'Is the CSV importer deployed on support1?', requestedBy: 'Rita' });
    expect(ws.broadcast).toHaveBeenCalledWith(s.mapId, { type: 'asks:updated', kind: 'check', askId: 'fleet-q' });
    await requestRecheck(s.ownerId, key(), 'Is it live?');
    expect((await shown()).recheck).toMatchObject({ question: 'Is it live?', requestedBy: 'Dan' });
    // The check pass looked again.
    await recommendAsk(s.ownerId, key(), INPUT);
    const row = await shown();
    expect(row.recheck).toBeUndefined();
    expect(row.check).toMatchObject({ recommendation: 'CSV' });
  });

  it('refuses an empty question and an ask that is not open', async () => {
    expect(await requestRecheck(s.ownerId, key(), ' ')).toMatchObject({ status: 400 });
    expect(await requestRecheck(s.ownerId, { ...key(), askId: 'gone' }, 'x')).toMatchObject({ status: 404 });
  });
});
