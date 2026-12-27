/**
 * "Your step" / "Done means" (Questions 11) on a real Postgres (PGlite): the
 * job that drafts them (the model is stubbed) and the edit through the real
 * route onto the description. Stub data only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
const ai = vi.hoisted(() => ({ structured: true, reply: '', prompts: [] as string[] }));
vi.mock('../../ai/policy.js', async (orig) => ({
  ...(await orig<typeof import('../../ai/policy.js')>()),
  capabilitiesForMap: async () => ({ structured: ai.structured }),
  resolveProviderForMap: async () => ({
    name: 'local',
    complete: async (o: { parts: Array<{ text: string }> }) => {
      ai.prompts.push(o.parts[0].text);
      return ai.reply;
    },
  }),
}));
const forge = vi.hoisted(() => ({ getPullRequest: vi.fn(async () => ({ title: 'Remember permission answers' })) }));
vi.mock('../../lib/githubContext.js', async (orig) => ({
  ...(await orig<typeof import('../../lib/githubContext.js')>()),
  getGitHubContextForMap: async () => ({ owner: 'o', repo: 'r', forge }),
}));

import { db } from '../../db/connection.js';
import { comments, fleets, mapPermissions, maps, nodes, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { asksRoutes } from '../../routes/asks.js';
import { parseStepReply, runStepDrafts, __resetStepDraftFailures } from '../stepDrafts.js';

const STATUS = 'Stage 1a · evidence tier S · built as described.';
const REPLY = '```json\n{"isAction": false, "step": "Open the app and answer a prompt.", "done": "The answer is remembered."}\n```';
let s: { owner: string; reader: string; mapId: string; node: string };
let app: FastifyInstance;
let as: string;

const describeAs = (description: string | null) => db.update(nodes).set({ description }).where(eq(nodes.id, s.node));
const text = async () => (await db.select().from(nodes).where(eq(nodes.id, s.node)))[0].description;
const listed = async () => (await app.inject({ method: 'GET', url: `/api/maps/${s.mapId}/asks` })).json().items.find((x: { ask: { id: string } }) => x.ask.id === `step-${s.node}`)?.ask;
const edit = (payload: object) => app.inject({ method: 'PUT', url: `/api/maps/${s.mapId}/asks/step-${s.node}/step`, payload });

beforeEach(async () => {
  await truncateAll(db);
  vi.clearAllMocks();
  __resetStepDraftFailures();
  Object.assign(ai, { structured: true, reply: REPLY, prompts: [] });
  const [owner, reader] = await db.insert(users).values([{ email: 'owner@example.com', name: 'Olga Owner' }, { email: 'vera@example.com', name: 'Vera Viewer' }]).returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: owner.id }).returning();
  const [fleet] = await db.insert(fleets).values({ name: 'F', ownerId: owner.id }).returning();
  const [map] = await db.insert(maps).values({ workspaceId: w.id, name: 'Harbour', createdBy: owner.id, fleetId: fleet.id }).returning();
  await db.insert(mapPermissions).values([{ mapId: map.id, userId: owner.id, permission: 'admin' }, { mapId: map.id, userId: reader.id, permission: 'view' }]);
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: 'root', createdBy: owner.id }).returning();
  const link = { provider: 'github', externalId: 'o/r#7', url: 'https://github.com/o/r/pull/7', syncEnabled: false, lastSyncedAt: null, isPullRequest: true };
  const [node] = await db
    .insert(nodes)
    .values({ mapId: map.id, parentId: root.id, text: 'Permission live test', createdBy: owner.id, status: 'todo', tags: ['needs-human'], externalLinks: [link] })
    .returning();
  await db.update(nodes).set({ childrenOrder: [node.id] }).where(eq(nodes.id, root.id));
  await db.update(maps).set({ rootNodeId: root.id }).where(eq(maps.id, map.id));
  s = { owner: owner.id, reader: reader.id, mapId: map.id, node: node.id };
  as = owner.id;
  app = Fastify({ logger: false });
  app.addHook('preHandler', async (req) => {
    Object.assign(req, { userId: as });
  });
  await app.register(asksRoutes);
});
afterEach(() => app.close());

describe('drafting', () => {
  it('no step line: both lines drafted in one run from title, comments and PR title, marked, the ticket unchanged; once per description', async () => {
    await db.insert(comments).values({ nodeId: s.node, userId: s.owner, text: 'Only the restart is left to try.' });
    expect((await listed()).question).toBe('Unclear what is left — Discuss or open the ticket');
    expect(await runStepDrafts()).toEqual({ drafted: 1, unclear: 0, errors: [] });
    for (const t of ['Permission live test', 'Only the restart is left to try.', 'Pull request: Remember permission answers']) expect(ai.prompts[0]).toContain(t);
    expect((await listed()).step).toEqual({ yourStep: 'Open the app and answer a prompt.', doneMeans: 'The answer is remembered.', draft: { yourStep: true, doneMeans: true }, about: null });
    expect(await text()).toBeNull();
    await runStepDrafts();
    expect(ai.prompts).toHaveLength(1);
    await describeAs('Now with a second prompt.');
    expect((await listed()).step.yourStep).toBeNull();
    await runStepDrafts();
    expect(ai.prompts).toHaveLength(2);
  });

  it('a real action stays, whatever the AI says: only Done means is drafted; with both lines nothing is asked', async () => {
    await describeAs('**Next step (a person): check it on a phone**');
    await runStepDrafts();
    expect((await listed()).step).toMatchObject({ yourStep: 'check it on a phone', doneMeans: 'The answer is remembered.', draft: { yourStep: false, doneMeans: true } });
    await describeAs('**Next step (a person): check it on a phone**\n\n**Done means: it fits**');
    await runStepDrafts();
    expect(ai.prompts).toHaveLength(1);
  });

  it('a status line gives way to the draft; a line the AI finds to be an action stays', async () => {
    await describeAs(`**Next step (a person): ${STATUS}**`);
    await runStepDrafts();
    expect((await listed()).step).toMatchObject({ yourStep: 'Open the app and answer a prompt.', about: STATUS });
    await describeAs('**Next step (a person): Smoke the new build**');
    ai.reply = '{"isAction": true, "step": "Something else", "done": "It starts."}';
    await runStepDrafts();
    expect((await listed()).step).toMatchObject({ yourStep: 'Smoke the new build', doneMeans: 'It starts.', draft: { yourStep: false } });
  });

  it('the AI cannot tell: stored, the row says unclear, not asked again', async () => {
    ai.reply = '{"isAction": false, "step": null, "done": null}';
    expect(await runStepDrafts()).toEqual({ drafted: 0, unclear: 1, errors: [] });
    await runStepDrafts();
    expect(ai.prompts).toHaveLength(1);
    expect(await listed()).toMatchObject({ question: 'Unclear what is left — Discuss or open the ticket', step: { yourStep: null } });
  });

  it('no AI, no hold tag, drafts switched off or a done step: not asked; a bad reply waits before the next try', async () => {
    ai.structured = false;
    await runStepDrafts();
    ai.structured = true;
    await db.update(maps).set({ aiBriefDrafts: false }).where(eq(maps.id, s.mapId));
    await runStepDrafts();
    await db.update(maps).set({ aiBriefDrafts: true }).where(eq(maps.id, s.mapId));
    await db.update(nodes).set({ tags: ['ui'] }).where(eq(nodes.id, s.node));
    await runStepDrafts();
    await db.update(nodes).set({ tags: ['needs-kim'], percentComplete: 100 }).where(eq(nodes.id, s.node));
    await runStepDrafts();
    expect(ai.prompts).toHaveLength(0);
    await db.update(nodes).set({ percentComplete: 0 }).where(eq(nodes.id, s.node));
    ai.reply = 'I cannot.';
    expect((await runStepDrafts()).errors).toHaveLength(1);
    await runStepDrafts();
    expect(ai.prompts).toHaveLength(1);
    ai.reply = REPLY;
    expect(await runStepDrafts(new Date(Date.now() + 31 * 60_000))).toMatchObject({ drafted: 1 });
  });

  it('reads a reply with labels or "null" as text', () => {
    expect(parseStepReply('{"isAction": true, "step": "Your step: Do it", "done": "null"}')).toEqual({ statusOnly: false, step: 'Do it', doneMeans: null });
    expect(parseStepReply('{"answer": 1}')).toBeNull();
  });
});

describe('correcting in place', () => {
  it('writes the person\'s lines to the description; the draft marker goes and the AI is not asked again', async () => {
    await describeAs(`**Next step (a person): ${STATUS}**\n\nBody.`);
    await runStepDrafts();
    const r = await edit({ step: 'Restart the app twice', doneMeans: 'No second prompt' });
    expect(r.json()).toEqual({ step: { yourStep: 'Restart the app twice', doneMeans: 'No second prompt', draft: { yourStep: false, doneMeans: false }, about: null } });
    expect(await text()).toBe(`**Next step (a person): Restart the app twice**\n\n**Done means: No second prompt**\n\n${STATUS}\n\nBody.`);
    expect((await listed()).step).toEqual(r.json().step);
    await runStepDrafts();
    expect(ai.prompts).toHaveLength(1);
  });

  it('a new next step from Discuss (next = mine) is Your step, with its Done means; the old one\'s goes', async () => {
    await describeAs('**Next step (a person): check A**\n\n**Done means: A works**');
    const answer = (extra: object) => app.inject({ method: 'POST', url: `/api/maps/${s.mapId}/asks/step-${s.node}/answer`, payload: { action: 'answered', next: 'mine', by: 'Olga', ...extra } });
    await answer({ decision: 'check B' });
    expect((await listed()).step).toMatchObject({ yourStep: 'check B', doneMeans: null });
    await answer({ decision: 'check C', doneMeans: 'C works' });
    expect((await listed()).step).toMatchObject({ yourStep: 'check C', doneMeans: 'C works' });
  });

  it('refuses a reader it is not routed to, an empty step, and a ticket that is no step', async () => {
    as = s.reader;
    expect((await edit({ step: 'x' })).statusCode).toBe(403);
    as = s.owner;
    expect((await edit({ step: ' ' })).statusCode).toBe(400);
    expect((await edit({})).statusCode).toBe(400);
    await db.update(nodes).set({ tags: [] }).where(eq(nodes.id, s.node));
    expect((await edit({ step: 'x' })).statusCode).toBe(404);
  });
});
