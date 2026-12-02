/**
 * A reader's question the showcase chat could not answer, sent to the map
 * owner (services/showcaseQuestion): a ticket under "Reader questions"
 * with a question blocker → a question row on the Questions card to the
 * owner; the owner's answer is written on the ticket and the ticket is
 * done, never back in the queue. End to end on PGlite.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () =>
  (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
vi.mock('../../routes/nodes.js', () => ({ syncNodeToGitHub: vi.fn(async () => {}) }));
vi.mock('../../lib/githubContext.js', () => ({ getGitHubContextForMap: vi.fn(async () => null) }));

import { READER_QUESTION_TAG } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { users, workspaces, maps, nodes, fleets } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { askOwner, ShowcaseQuestionError } from '../showcaseQuestion.js';
import { derivedAskRows } from '../derivedAsks.js';
import { answerAsk } from '../asks.js';

async function seed() {
  const [owner] = await db.insert(users).values({ email: 'dan@example.com', name: 'Dan Haas' }).returning();
  const [reader] = await db.insert(users).values({ email: 'rita@example.com', name: 'Rita' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: owner.id }).returning();
  const [fleet] = await db.insert(fleets).values({ name: 'F', ownerId: owner.id }).returning();
  const [map] = await db.insert(maps).values({ workspaceId: ws.id, name: 'M', createdBy: owner.id, fleetId: fleet.id }).returning();
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: 'root', createdBy: owner.id }).returning();
  return { owner, reader, fleet, map, root };
}

const row = async (id: string) => (await db.select().from(nodes).where(eq(nodes.id, id)))[0];

describe('askOwner', () => {
  beforeEach(async () => {
    await truncateAll(db);
    vi.clearAllMocks();
  });

  it('files the question for the owner; the answer lands on the ticket, which is then done', async () => {
    const { owner, reader, fleet, map, root } = await seed();
    const out = await askOwner(map.id, reader.id, { question: 'Who are the first customers?', context: 'No doc names them.' });
    expect(out.answerer).toBe('Dan');
    expect(out.onQuestionsCard).toBe(true);
    expect(out.node.text).toBe('Reader question: Who are the first customers?');

    const ticket = await row(out.node.id);
    expect(ticket.tags).toContain(READER_QUESTION_TAG);
    expect(ticket.blockedReason).toBe('Who are the first customers?');
    const parent = await row(ticket.parentId!);
    expect(parent.text).toBe('Reader questions');
    expect(parent.parentId).toBe(root.id);
    expect(String(ticket.description)).toContain('> Who are the first customers?');
    expect(String(ticket.description)).toContain('No doc names them.');

    // On the Questions card, to the owner.
    const q = (await derivedAskRows([map.id])).find((r) => r.ask.id === `question-${ticket.id}`);
    expect(q?.ask.question).toBe('Who are the first customers?');
    expect(q?.ask.answerer).toBe('Dan');

    // A second question reuses the parent.
    const second = await askOwner(map.id, reader.id, { question: 'Is there an API?' });
    expect((await row(second.node.id)).parentId).toBe(parent.id);

    const ans = await answerAsk({ fleetId: fleet.id, mapId: map.id, askId: `question-${ticket.id}` }, { action: 'answered', decision: 'Two clinics in Basel.', by: 'Dan' }, owner.id);
    expect(ans.ok).toBe(true);
    const after = await row(ticket.id);
    expect(after.blockedReason).toBeNull();
    expect(after.status).toBe('done');
    expect(after.percentComplete).toBe(100);
    expect(String(after.description)).toMatch(/^\*\*Decision \(Dan, \d{4}-\d{2}-\d{2}\): Two clinics in Basel\.\*\*/);
  });

  it('refuses an empty question, and a map without a root', async () => {
    const { reader, map, root } = await seed();
    await expect(askOwner(map.id, reader.id, { question: '  ' })).rejects.toBeInstanceOf(ShowcaseQuestionError);
    await db.delete(nodes).where(eq(nodes.id, root.id));
    await expect(askOwner(map.id, reader.id, { question: 'x' })).rejects.toMatchObject({ status: 409 });
  });
});
