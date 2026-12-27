/**
 * A review step (Delegate 3/3) on a real Postgres (PGlite), through the real
 * routes: Confirm closes it and the idea counts as built; Correction files a
 * ticket credited to the reviewer and the step waits for it. Plus the job
 * that drafts the three sections (the model is stubbed).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { and, eq, isNotNull } from 'drizzle-orm';
import { dispatchHold, myIdeas } from '@mindblown/core';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
const ws = vi.hoisted(() => ({ broadcast: vi.fn() }));
vi.mock('../../ws.js', () => ws);
const ai = vi.hoisted(() => ({ structured: true, reply: '', calls: 0 }));
vi.mock('../../ai/policy.js', async (orig) => ({
  ...(await orig<typeof import('../../ai/policy.js')>()),
  capabilitiesForMap: async () => ({ structured: ai.structured }),
  resolveProviderForMap: async () => ({
    name: 'local',
    complete: async () => {
      ai.calls++;
      return ai.reply;
    },
  }),
}));

import { db } from '../../db/connection.js';
import { fleets, mapPermissions, maps, nodes, reviewDrafts, users, workspaces } from '../../db/schema.js';
import { getMap } from '../../db/maps.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { asksRoutes } from '../../routes/asks.js';
import { routeAsk } from '../askRouting.js';
import { runReviewDrafts, __resetReviewDraftFailures } from '../reviewDrafts.js';

const TEXT = '**Next step (a person): compare it with your idea**\n\n## Your idea\nA lamp that dims.\n\n## What we built\nA dimmer.\n\n## How it was tested\nOn the bench.';
let s: { owner: string; reader: string; mapId: string; review: string };
let app: FastifyInstance;
let as: string;

const node = async (id: string) => (await db.select().from(nodes).where(eq(nodes.id, id)))[0];
const children = () => db.select().from(nodes).where(and(eq(nodes.parentId, s.review), isNotNull(nodes.parentId)));
const listed = async () => {
  const r = await app.inject({ method: 'GET', url: `/api/maps/${s.mapId}/asks?notYet=1` });
  return r.json().items.find((x: { ask: { id: string } }) => x.ask.id === `step-${s.review}`)?.ask;
};
const answer = (decision: string, extra = {}) => app.inject({ method: 'POST', url: `/api/maps/${s.mapId}/asks/step-${s.review}/answer`, payload: { action: 'answered', decision, by: 'Olga', ...extra } });

beforeEach(async () => {
  await truncateAll(db);
  vi.clearAllMocks();
  __resetReviewDraftFailures();
  Object.assign(ai, { structured: true, reply: '', calls: 0 });
  const [owner, reader] = await db.insert(users).values([{ email: 'owner@example.com', name: 'Olga Owner' }, { email: 'vera@example.com', name: 'Vera Viewer' }]).returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: owner.id }).returning();
  const [fleet] = await db.insert(fleets).values({ name: 'F', ownerId: owner.id }).returning();
  const workflow = [{ id: 'todo', name: 'Todo', category: 'todo', color: '', position: 0 }, { id: 'done', name: 'Done', category: 'done', color: '', position: 1 }];
  const [map] = await db.insert(maps).values({ workspaceId: w.id, name: 'Harbour', createdBy: owner.id, fleetId: fleet.id, statusWorkflow: workflow }).returning();
  await db.insert(mapPermissions).values([{ mapId: map.id, userId: owner.id, permission: 'admin' }, { mapId: map.id, userId: reader.id, permission: 'view' }]);
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: 'root', createdBy: owner.id }).returning();
  const [review] = await db
    .insert(nodes)
    .values({ mapId: map.id, parentId: root.id, text: 'Check the lamp', description: TEXT, createdBy: owner.id, status: 'todo', priority: 'P2', tags: ['needs-human', 'review'], reportedBy: { kind: 'user', userId: reader.id }, approval: { state: 'approved', merge: 'auto', by: null, at: '2026-12-01T00:00:00Z' } })
    .returning();
  await db.update(nodes).set({ childrenOrder: [review.id] }).where(eq(nodes.id, root.id));
  await db.update(maps).set({ rootNodeId: root.id }).where(eq(maps.id, map.id));
  s = { owner: owner.id, reader: reader.id, mapId: map.id, review: review.id };
  as = s.owner;
  app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    Object.assign(req, { userId: as });
  });
  await app.register(asksRoutes);
  await routeAsk(s.owner, s.mapId, `step-${s.review}`, { userId: s.reader });
  as = s.reader;
});
afterEach(() => app.close());

describe('answering a review', () => {
  it('the reviewer sees the three sections; Confirm closes the step under their name and the idea is built', async () => {
    expect(await listed()).toMatchObject({ options: ['Confirm', 'Correction'], review: { idea: 'A lamp that dims.', built: 'A dimmer.', tested: 'On the bench.', source: 'text' } });
    expect((await answer('Confirm')).json()).toMatchObject({ ok: true, node: { status: 'done' } });
    const n = await node(s.review);
    expect(n).toMatchObject({ status: 'done', percentComplete: 100 });
    expect(n.description).toMatch(/^\*\*Confirmed \(Vera Viewer, \d{4}-\d\d-\d\d\)\*\*\n\n## Your idea/);
    const { nodes: all, map } = (await getMap(s.mapId))!;
    expect(myIdeas(all, s.reader, { statusWorkflow: map.statusWorkflow, versions: [] }).map((i) => i.state)).toEqual(['built']);
    expect(await listed()).toBeUndefined();
  });

  it('Correction files a ticket credited to the reviewer; the step waits for it, then asks again, then Confirm', async () => {
    const r = await answer('Correction: It must be red.\nNot blue.');
    expect(r.json()).toMatchObject({ ok: true, node: null });
    const [c, ...more] = await children();
    expect(more).toEqual([]);
    expect(c).toMatchObject({ text: 'Correction: It must be red.', tags: ['correction'], priority: 'P2', createdBy: s.reader, reportedBy: { kind: 'user', userId: s.reader } });
    expect(c.description).toContain('Not blue.');
    // The map's trust policy stamped it, as any new ticket of this person.
    expect(['approved', 'proposed']).toContain((c.approval as { state: string }).state);
    expect(ws.broadcast).toHaveBeenCalledWith(s.mapId, expect.objectContaining({ type: 'node:created' }));

    expect(await node(s.review)).toMatchObject({ status: 'todo', tags: ['needs-human', 'review'], description: TEXT });
    expect((await listed()).waitingFor).toEqual([{ nodeId: c.id, title: c.text, mapId: null, correction: true }]);
    expect((await answer('Confirm')).statusCode).toBe(400);

    // Once approved, the review's needs-human does not hold it.
    await db.update(nodes).set({ approval: { state: 'approved', merge: 'auto', by: null, at: '' } }).where(eq(nodes.id, c.id));
    const all = (await getMap(s.mapId))!.nodes;
    const nodeMap = new Map(all.map((n) => [n.id, n]));
    expect(dispatchHold(nodeMap.get(c.id)!, { nodeMap, isDone: (x) => x === 'done' })).toBeNull();

    await db.update(nodes).set({ status: 'done', percentComplete: 100 }).where(eq(nodes.id, c.id));
    expect((await listed()).waitingFor).toBeUndefined();
    expect((await answer('Confirm')).json()).toMatchObject({ ok: true });
    const after = (await getMap(s.mapId))!;
    expect(myIdeas(after.nodes, s.reader, { statusWorkflow: after.map.statusWorkflow, versions: [] }).map((i) => i.state)).toEqual(['built', 'built']);
  });

  it('bare text and an empty correction are refused and write nothing', async () => {
    for (const d of ['Correct, all good', 'Correction', 'Correction: ']) expect((await answer(d)).statusCode).toBe(400);
    expect(await children()).toEqual([]);
    expect(await node(s.review)).toMatchObject({ status: 'todo', description: TEXT });
  });

  it('Later, Fleet can do it and text with a next work as on any step', async () => {
    as = s.owner;
    expect((await answer('Look at the lid first', { next: 'mine' })).json()).toMatchObject({ ok: true });
    expect((await node(s.review)).description).toContain('Next step (a person): Look at the lid first');
    expect((await answer('Fleet can do it')).json()).toMatchObject({ ok: true });
    expect((await node(s.review)).tags).toEqual(['review']);
  });
});

describe('drafting the sections', () => {
  const describeAs = (description: string) => db.update(nodes).set({ description }).where(eq(nodes.id, s.review));

  it('a description without sections is drafted once, marked, and left as it is; a new description is drafted again', async () => {
    await describeAs('We made the lamp dim. Kim turned the knob.');
    ai.reply = '```json\n{"idea": null, "built": "The lamp dims.", "tested": "Kim turned the knob."}\n```';
    expect(await runReviewDrafts()).toEqual({ drafted: 1, errors: [] });
    expect((await listed()).review).toEqual({ idea: null, built: 'The lamp dims.', tested: 'Kim turned the knob.', source: 'ai', text: 'We made the lamp dim. Kim turned the knob.' });
    expect((await node(s.review)).description).toBe('We made the lamp dim. Kim turned the knob.');
    await runReviewDrafts();
    expect(ai.calls).toBe(1);
    await describeAs('We made it blink instead.');
    expect((await listed()).review).toMatchObject({ source: null, text: 'We made it blink instead.' });
    await runReviewDrafts();
    expect(ai.calls).toBe(2);
  });

  it('nothing to draft: stored, not asked again, the description shows', async () => {
    await describeAs('See the folder.');
    ai.reply = '{"idea": null, "built": null, "tested": null}';
    expect(await runReviewDrafts()).toEqual({ drafted: 0, errors: [] });
    await runReviewDrafts();
    expect(ai.calls).toBe(1);
    expect((await listed()).review).toMatchObject({ source: null, text: 'See the folder.' });
  });

  it('no AI, own sections, or a done step: the model is not asked; a bad reply waits before the next try', async () => {
    await runReviewDrafts();
    await describeAs('See the folder.');
    ai.structured = false;
    await runReviewDrafts();
    expect(ai.calls).toBe(0);
    ai.structured = true;
    ai.reply = 'I cannot.';
    expect((await runReviewDrafts()).errors).toHaveLength(1);
    await runReviewDrafts();
    expect(ai.calls).toBe(1);
    await runReviewDrafts(new Date(Date.now() + 31 * 60_000));
    expect(ai.calls).toBe(2);
    expect(await db.select().from(reviewDrafts)).toEqual([]);
  });
});
