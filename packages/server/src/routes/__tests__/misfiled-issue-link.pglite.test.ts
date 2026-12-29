/**
 * Wrong-map guard and issue links, through the real REST routes on PGlite:
 * a link to an issue in the map's own repo ends the `misfiled?` hold in the
 * same write, whoever links it; a link elsewhere, or none, keeps it.
 * Only the forge itself is stubbed.
 */
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { MISFILED_TAG } from '@mindblown/core';

const h = vi.hoisted(() => ({ createIssue: vi.fn() }));

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
vi.mock('../../lib/githubContext.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/githubContext.js')>()),
  getGitHubContextForMap: async () => ({ owner: 'org', repo: 'engine', forge: { endpoint: { kind: 'github' } } }),
}));
vi.mock('@mindblown/integrations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@mindblown/integrations')>()),
  getGitHubIssue: async (owner: string, repo: string, number: number) => {
    if (number === 404) throw new Error('404 Not Found');
    return { number, html_url: `https://github.com/${owner}/${repo}/issues/${number}`, state: 'open', title: 't', labels: [] };
  },
  createGitHubIssue: h.createIssue,
}));

import { db } from '../../db/connection.js';
import { maps, nodes, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { syncIssueLabelsToNodes } from '../../sync/githubIngest.js';
import { integrationRoutes } from '../integrations.js';
import { lintRoutes } from '../lint.js';
import { nodeRoutes } from '../nodes.js';
import { orchestrationRoutes } from '../orchestration.js';

const TITLE = 'helpdesk: tag each ticket with the rule the engine picked';
let app: FastifyInstance;
let owner: string;
let mapId: string;
let helpdeskMap: string;
let rootId: string;

beforeAll(async () => {
  app = Fastify({ logger: false });
  app.addHook('onRequest', async (req) => {
    Object.assign(req, { userId: req.headers['x-user'] });
  });
  await app.register(nodeRoutes);
  await app.register(integrationRoutes);
  await app.register(lintRoutes);
  await app.register(orchestrationRoutes);
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  await truncateAll(db);
  h.createIssue.mockReset();
  h.createIssue.mockResolvedValue({
    issue: { number: 12, html_url: 'https://github.com/org/engine/issues/12', title: TITLE },
    externalLink: { provider: 'github', externalId: 'org/engine#12', url: 'https://github.com/org/engine/issues/12', syncEnabled: true, lastSyncedAt: null },
  });
  const [o] = await db.insert(users).values({ email: 'o@test.invalid', name: 'Owner' }).returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: o.id }).returning();
  const bind = (name: string) => ({ name, createdBy: o.id, workspaceId: w.id, githubInstallationId: `i-${name}`, githubRepoOwner: 'org', githubRepoName: name });
  const [m] = await db.insert(maps).values({ ...bind('engine'), maxActiveClaims: 3 }).returning();
  const [b] = await db.insert(maps).values(bind('helpdesk')).returning();
  const [r] = await db.insert(nodes).values({ mapId: m.id, text: 'Engine', createdBy: o.id }).returning();
  owner = o.id;
  mapId = m.id;
  helpdeskMap = b.id;
  rootId = r.id;
});

const call = (method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api/maps/${mapId}${url}`, headers: { 'x-user': owner }, ...(payload !== undefined ? { payload: payload as object } : {}) });
const create = async (over: object = {}) => {
  const res = await call('POST', '/nodes', { parentId: rootId, text: TITLE, description: 'Engine classes.', tags: ['fleet'], effortEstimate: 1, ...over });
  expect(res.statusCode).toBe(201);
  return res.json();
};
const link = (id: string, repo: string, issueNumber = 7) => call('POST', `/nodes/${id}/github/link`, { owner: 'org', repo, issueNumber });
const flagged = async () => {
  const res = await call('GET', '/lint');
  expect(res.statusCode).toBe(200);
  const rule = res.json().rules.find((r: { ruleId: string }) => r.ruleId === 'misfiled-repo');
  expect(rule.skipped).toBeUndefined();
  return rule.findings.map((f: { nodeId: string }) => f.nodeId);
};
const ready = async () => {
  const res = await call('GET', '/nodes/ready?sprint=all');
  expect(res.statusCode).toBe(200);
  return res.json().ready.map((n: { id: string }) => n.id);
};

describe('an issue link into the own repo ends the misfiled? hold', () => {
  it('link_issue on a held node: tag off, plan_lint quiet, ready for the fleet', async () => {
    const node = await create();
    // Past the other gates: approved, and not just filed. Only the hold is left.
    await db.update(nodes).set({ approval: { state: 'approved' } as never, createdAt: new Date('2026-12-20T00:00:00Z') }).where(eq(nodes.id, node.id));
    expect(node.misfiled).toMatchObject({ repo: 'org/helpdesk', suggestedMapId: helpdeskMap });
    expect(node.tags).toEqual(['fleet', MISFILED_TAG]);
    expect(await flagged()).toEqual([node.id]);
    expect(await ready()).toEqual([]);

    const res = await link(node.id, 'engine');
    expect(res.statusCode).toBe(200);
    expect(res.json().node.tags).toEqual(['fleet']);
    expect(await flagged()).toEqual([]);
    expect(await ready()).toEqual([node.id]);

    const fix = await call('POST', '/lint/fix', { ruleId: 'misfiled-repo', nodeId: node.id, action: 'move-to-map' });
    expect(fix.statusCode).toBe(409);
    expect(fix.json().error.code).toBe('NOT_MISFILED');
  });

  it("a link into the other map's repo keeps the hold and the finding", async () => {
    const node = await create();
    const res = await link(node.id, 'helpdesk');
    expect(res.json().node.tags).toEqual(['fleet', MISFILED_TAG]);
    expect(await flagged()).toEqual([node.id]);
  });

  it('create_issue_from_node: tag off, and it does not become a label of the issue', async () => {
    const node = await create();
    const res = await call('POST', `/nodes/${node.id}/github/create`, {});
    expect(res.statusCode).toBeLessThan(300);
    expect(res.json().node.tags).toEqual(['fleet']);
    expect(h.createIssue.mock.calls[0][0].tags).toEqual(['fleet']);
  });

  it('create_node with a "#7 …" title that links the own repo: answered without tag and hint', async () => {
    const node = await create({ text: '#7 Tag each ticket', description: 'Repo: org/helpdesk' });
    expect(node.misfiled).toBeUndefined();
    expect(node.tags).toEqual(['fleet']);
    expect(node.externalLinks).toMatchObject([{ externalId: 'org/engine#7' }]);
  });

  it('a "#404 …" title with no such issue, or links in the create body, keep the hold', async () => {
    const noIssue = await create({ text: '#404 Tag each ticket', description: 'Repo: org/helpdesk' });
    expect(noIssue.misfiled).toBeDefined();
    expect(noIssue.tags).toContain(MISFILED_TAG);
    const claimed = await create({ externalLinks: [{ provider: 'github', externalId: 'org/engine#7', url: '' }] });
    expect(claimed.misfiled).toBeDefined();
    expect(claimed.tags).toContain(MISFILED_TAG);
  });

  it('a stale misfiled? label on the issue does not bring the hold back', async () => {
    const node = await create();
    await link(node.id, 'engine');
    await syncIssueLabelsToNodes('org/engine#7', [{ name: 'fleet' }, { name: 'bug' }, { name: MISFILED_TAG }], { user: { login: 'org' } });
    const [row] = await db.select({ tags: nodes.tags }).from(nodes).where(eq(nodes.id, node.id));
    expect(row.tags).toEqual(['bug', 'fleet']);
  });
});
