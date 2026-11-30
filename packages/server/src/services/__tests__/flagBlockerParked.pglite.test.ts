/**
 * #701 — a question on a parked node goes nowhere (#655: derived asks skip
 * parked branches), and flag_blocker must say so instead of promising an
 * ask. The tool-kit round trip: flag_blocker through the chat backend onto
 * PGlite, the held-while-parked answer, then update_node parked:false and
 * the ask is on the card. Only the forge and the socket are stubbed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../db/connection.js', async () =>
  (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
vi.mock('../../routes/nodes.js', async (orig) => ({ ...(await orig<object>()), syncNodeToGitHub: vi.fn(async () => {}) }));
vi.mock('../../lib/githubContext.js', async (orig) => ({ ...(await orig<object>()), getGitHubContextForMap: vi.fn(async () => null) }));

import { allTools } from '@mindblown/tool-kit';
import { db } from '../../db/connection.js';
import { users, workspaces, maps, nodes } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { createChatBackend } from '../../ai/backend.js';
import { derivedAskRows } from '../derivedAsks.js';

const tool = (name: string) => allTools.find((t) => t.name === name)!;
const flagBlockerTool = tool('flag_blocker');
const updateNodeTool = tool('update_node');

async function seed() {
  const [user] = await db.insert(users).values({ email: 'dan@example.com', name: 'Dan Haas' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: user.id }).returning();
  const [map] = await db.insert(maps).values({ workspaceId: ws.id, name: 'M', createdBy: user.id }).returning();
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: 'root', createdBy: user.id }).returning();
  const [later] = await db.insert(nodes).values({ mapId: map.id, parentId: root.id, text: 'Later ideas', createdBy: user.id, parked: true }).returning();
  const [ticket] = await db
    .insert(nodes)
    .values({ mapId: map.id, parentId: later.id, text: 'Payment page', createdBy: user.id, status: 'todo', approval: { state: 'approved' } })
    .returning();
  const [free] = await db
    .insert(nodes)
    .values({ mapId: map.id, parentId: root.id, text: 'Login page', createdBy: user.id, status: 'todo', approval: { state: 'approved' } })
    .returning();
  return { user, map, later, ticket, free };
}

describe('flag_blocker on a parked branch (#701)', () => {
  beforeEach(async () => {
    await truncateAll(db);
    vi.clearAllMocks();
  });

  it('a question under a parked parent says it is held; un-parking puts the ask on the card', async () => {
    const { user, map, later, ticket } = await seed();
    const backend = createChatBackend(user.id);
    const out = await flagBlockerTool.handler(backend, { mapId: map.id, nodeId: ticket.id, reason: 'Stripe or Adyen?', kind: 'question' } as never);
    expect(out).toContain('held off the Questions card');
    expect(out).not.toContain('asked on the Questions card');
    expect(out).toContain(`Held while parked: "Later ideas" (${later.id}) is parked`);
    expect(out).toContain(`update_node parked:false on ${later.id}`);
    // The hold itself is unchanged: no ask while parked.
    expect((await derivedAskRows([map.id])).some((r) => r.ask.id === `question-${ticket.id}`)).toBe(false);

    await updateNodeTool.handler(backend, { mapId: map.id, nodeId: later.id, parked: false } as never);
    const q = (await derivedAskRows([map.id])).find((r) => r.ask.id === `question-${ticket.id}`);
    expect(q?.ask.question).toBe('Stripe or Adyen?');
  });

  it('a parked node itself names itself; a node outside any parked branch gets no hold line', async () => {
    const { user, map, later, free } = await seed();
    const backend = createChatBackend(user.id);
    const own = await flagBlockerTool.handler(backend, { mapId: map.id, nodeId: later.id, reason: 'Keep it?', kind: 'question' } as never);
    expect(own).toContain(`update_node parked:false on ${later.id}`);
    const plain = await flagBlockerTool.handler(backend, { mapId: map.id, nodeId: free.id, reason: 'Which IdP?', kind: 'question' } as never);
    expect(plain).toContain('asked on the Questions card');
    expect(plain).not.toContain('Held while parked');
  });
});
