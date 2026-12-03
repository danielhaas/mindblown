/**
 * Proposals over MCP (Contributions 1/5), end to end: an MCP client calls
 * the real MindBlown MCP server (tool-kit tools → the HTTP backend), which
 * injects into the real proposal routes, which run the real service on
 * PGlite. A view-only reader proposes, comments and +1s; an editor's agent
 * merges and declines; accepting over MCP is refused (#606).
 */
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn(), broadcastPerViewer: vi.fn(), connectedUserIds: () => [] }));
vi.mock('../../services/slackChannel.js', () => ({ slackChannelDecided: vi.fn(async () => {}) }));

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMindblownMcpServer, runWithApiContext, type Injector } from '@mindblown/mcp';
import { db } from '../../db/connection.js';
import { mapPermissions, maps, nodes, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { proposalRoutes } from '../proposals.js';

let app: FastifyInstance;
let client: Client;
let mapId: string;
let otherMap: string;
const tokens = new Map<string, string>();

beforeAll(async () => {
  app = Fastify({ logger: false });
  // The MCP surface is an agent: the token names the user, the request is an API key's.
  app.addHook('preHandler', async (req) => {
    const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    Object.assign(req, { userId: tokens.get(token), authSource: 'api-key' });
  });
  await app.register(proposalRoutes);
  const server = createMindblownMcpServer();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
});

afterAll(async () => {
  await client.close();
  await app.close();
});

beforeEach(async () => {
  await truncateAll(db);
  const [o] = await db.insert(users).values({ email: 'o@test.invalid', name: 'Owner' }).returning();
  const [r] = await db.insert(users).values({ email: 'r@test.invalid', name: 'Maren' }).returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: o.id }).returning();
  const [m] = await db.insert(maps).values({ name: 'Navy', createdBy: o.id, workspaceId: w.id }).returning();
  const [m2] = await db.insert(maps).values({ name: 'Other', createdBy: o.id, workspaceId: w.id }).returning();
  await db.insert(mapPermissions).values([
    { mapId: m.id, userId: o.id, permission: 'admin' },
    { mapId: m.id, userId: r.id, permission: 'view' },
    { mapId: m2.id, userId: o.id, permission: 'admin' },
  ]);
  await db.insert(nodes).values([{ mapId: m.id, text: 'Navy', createdBy: o.id }, { mapId: m2.id, text: 'Other', createdBy: o.id }]);
  tokens.clear();
  tokens.set('owner', o.id);
  tokens.set('reader', r.id);
  mapId = m.id;
  otherMap = m2.id;
});

async function call(as: string, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const injector: Injector = async ({ method, url, headers, payload }) => {
    const res = await app.inject({ method: method as 'GET', url, headers, payload: payload as string });
    return { statusCode: res.statusCode, body: res.body, headers: res.headers as Record<string, string> };
  };
  const res = await runWithApiContext({ baseUrl: 'http://unused.invalid', token: as, injector }, () => client.callTool({ name, arguments: args }));
  const content = res.content as Array<{ type: string; text: string }>;
  return { text: content.map((c) => c.text).join('\n'), isError: res.isError === true };
}

const idOf = (text: string) => /- ([0-9a-f-]{36}) ·/.exec(text)![1];

describe('proposals over MCP', () => {
  it('a reader proposes, comments and +1s; the owner\'s agent merges and declines but cannot accept', async () => {
    const proposed = await call('reader', 'propose', {
      mapId,
      kind: 'change',
      title: 'Call it a goal',
      description: 'Goals read better.',
      anchor: { docPath: 'docs/glossary.md', quote: 'A node is a task.' },
    });
    expect(proposed.isError).toBe(false);
    expect(proposed.text).toContain('Proposed. It waits for a decision.');
    expect(proposed.text).toContain('proposed — waiting for a decision · by Maren');
    const a = idOf(proposed.text);
    const b = idOf((await call('reader', 'propose', { mapId, kind: 'addition', title: 'Export as PDF' })).text);

    expect((await call('reader', 'comment_on_proposal', { mapId, nodeId: a, text: 'See https://example.com/goals' })).text).toContain('Maren: See https://example.com/goals');
    expect((await call('owner', 'support_proposal', { mapId, nodeId: a })).text).toContain('1 +1');
    expect((await call('owner', 'support_proposal', { mapId, nodeId: a })).text).toContain('1 +1');

    const one = await call('reader', 'list_proposals', { mapId, nodeId: a });
    expect(one.text).toContain('about docs/glossary.md: «A node is a task.»');
    expect(one.text).toContain('+1: Owner');
    expect(one.text).toContain('Maren: See https://example.com/goals');

    // The reader may not decide, nor propose on a map they cannot see.
    const refused = await call('reader', 'decide_proposal', { mapId, nodeId: a, decision: 'decline', reason: 'no' });
    expect(refused.isError).toBe(true);
    expect((await call('reader', 'propose', { mapId: otherMap, kind: 'addition', title: 'x' })).isError).toBe(true);

    // Accepting needs a person on the Approvals page.
    const accept = await call('owner', 'decide_proposal', { mapId, nodeId: a, decision: 'accept' });
    expect(accept.isError).toBe(true);
    expect(accept.text).toMatch(/web session/);

    const merged = await call('owner', 'decide_proposal', { mapId, nodeId: b, decision: 'merge', mergedInto: a });
    expect(merged.text).toContain(`merged into ${a} «Call it a goal»`);
    const declined = await call('owner', 'decide_proposal', { mapId, nodeId: a, decision: 'decline', reason: 'We keep "task".' });
    expect(declined.text).toContain('declined because: We keep "task".');

    const list = await call('reader', 'list_proposals', { mapId });
    expect(list.text).toContain('Proposals: 2');
    expect((await call('reader', 'list_proposals', { mapId, stage: 'proposed' })).text).toBe('No proposals at stage proposed.');
  });

  it('the abuse controls hold over MCP: no self +1, no +1 on a decided one, no repeat, no junk, the rate limit', async () => {
    const a = idOf((await call('reader', 'propose', { mapId, kind: 'addition', title: 'Dark mode v1' })).text);
    const self = await call('reader', 'support_proposal', { mapId, nodeId: a });
    expect(self.isError).toBe(true);
    expect(self.text).toContain('your own +1 does not count');

    const again = await call('reader', 'propose', { mapId, kind: 'addition', title: 'Dark mode v2' });
    expect(again.isError).toBe(true);
    expect(again.text).toContain('less than 24 hours ago');
    const junk = await call('reader', 'propose', { mapId, kind: 'addition', title: 'asdf asdf test test 123' });
    expect(junk.isError).toBe(true);
    expect(junk.text).toContain("I can't tell what you want changed");

    expect((await call('owner', 'decide_proposal', { mapId, nodeId: a, decision: 'spam' })).isError).toBe(false);
    // Spam is gone for everyone else, and the owner can no longer +1 it.
    const decided = await call('owner', 'support_proposal', { mapId, nodeId: a });
    expect(decided.isError).toBe(true);
    expect(decided.text).toContain('decided already');

    for (const w of ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india']) {
      expect((await call('reader', 'propose', { mapId, kind: 'addition', title: `Feature ${w}` })).isError).toBe(false);
    }
    const limited = await call('reader', 'propose', { mapId, kind: 'addition', title: 'Feature juliet' });
    expect(limited.isError).toBe(true);
    expect(limited.text).toContain('10 proposals an hour and 30 a day');
  });
});
