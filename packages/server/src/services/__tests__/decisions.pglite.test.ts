/**
 * The wiki's Decisions page (Onboarding 4/6) on PGlite — the Navy scenario:
 * the owner declines Maren's change to a glossary paragraph with a reason,
 * answers an ask on a ticket («Decision (Rita, date): …» on the node), and
 * takes a doc change back with a reason. All three show, newest first; the
 * glossary page lists its decision; Maren's new suggestion on the same
 * paragraph meets the earlier decline before she files. A reader sees
 * nothing about a page hidden from readers, nor an ask off the map's tickets.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
vi.mock('../slackChannel.js', () => ({ slackChannelDecided: vi.fn(async () => {}) }));
vi.mock('../../routes/nodes.js', () => ({ syncNodeToGitHub: vi.fn(async () => {}) }));
vi.mock('../../lib/email.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../lib/email.js')>()), sendEmail: vi.fn(async () => ({ ok: true as const })) }));
vi.mock('../../lib/githubContext.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/githubContext.js')>()),
  getForgeContextForMap: async () => null,
  getGitHubContextForMap: async () => null,
}));

import { pageDecisions, searchDecisions, type Ask } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { fleets, maps, mapPermissions, nodes, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { replaceAsks } from '../../db/asks.js';
import * as docChangesDb from '../../db/docChanges.js';
import { _resetRepoDocsCacheForTests } from '../repoDocs.js';
import { decideProposal, propose, type ProposalError } from '../proposals.js';
import { answerAsk } from '../asks.js';
import { draftProposal } from '../proposalIntake.js';
import { collectDecisions, listDecisions } from '../decisions.js';

const PAGE = 'docs/glossary.md';
const PARA = 'A node is a task. It has no estimate.';

let mapId: string;
let fleetId: string;
let owner: string;
let maren: string;
let ticketId: string;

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
  vi.clearAllMocks();
  _resetRepoDocsCacheForTests();
  const [o] = await db.insert(users).values({ email: 'o@test.invalid', name: 'Owner' }).returning();
  const [r] = await db.insert(users).values({ email: 'maren@test.invalid', name: 'Maren' }).returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: o.id }).returning();
  const [f] = await db.insert(fleets).values({ name: 'claudia', ownerId: o.id }).returning();
  // No repo reachable: the reader gate goes by the path rules (deploy/ is hidden by default).
  const [m] = await db.insert(maps).values({ name: 'Navy', createdBy: o.id, workspaceId: w.id, fleetId: f.id, aiPolicy: 'none' }).returning();
  await db.insert(mapPermissions).values([
    { mapId: m.id, userId: o.id, permission: 'admin' },
    { mapId: m.id, userId: r.id, permission: 'view' },
  ]);
  const [root] = await db.insert(nodes).values({ mapId: m.id, text: 'Navy', createdBy: o.id }).returning();
  const [t] = await db.insert(nodes).values({ mapId: m.id, parentId: root.id, text: 'Billing import', createdBy: o.id, status: 'todo' }).returning();
  mapId = m.id;
  fleetId = f.id;
  owner = o.id;
  maren = r.id;
  ticketId = t.id;
});

async function seedNavy() {
  const declined = ok(await propose(mapId, maren, { kind: 'change', title: 'Rename tasks to goals', description: 'Goals read better.', anchor: { docPath: PAGE, quote: PARA } }));
  ok(await decideProposal(mapId, declined.nodeId, owner, { decision: 'decline', reason: 'Tasks is the word our customers use' }));
  const hidden = ok(await propose(mapId, maren, { kind: 'change', title: 'Deploy on Fridays', anchor: { docPath: 'deploy/README.md', quote: 'Never on Fridays.' } }));
  ok(await decideProposal(mapId, hidden.nodeId, owner, { decision: 'decline', reason: 'Ops rule' }));
  const waiting = ok(await propose(mapId, maren, { kind: 'addition', title: 'Dark mode' }));

  await replaceAsks(
    fleetId,
    mapId,
    [
      { ask: ask('ticket-42', { title: 'Billing import', doc_path: 'docs/billing.md', unblocks: { node_id: ticketId, node_title: 'Billing import', node_status: 'todo', claimed_by: null, worker: null, pr: null, pr_state: null } }), mapId },
      { ask: ask('fleet-1', { title: 'Which region for the fleet?' }), mapId },
    ],
    {} as never,
  );
  await answerAsk({ fleetId, mapId, askId: 'ticket-42' }, { action: 'answered', decision: 'skip the old invoices', by: 'Rita' }, owner);
  await answerAsk({ fleetId, mapId, askId: 'fleet-1' }, { action: 'answered', decision: 'eu-west', by: 'Dan' }, owner);

  const change = await docChangesDb.insertDocChange({
    mapId, askedBy: maren, topic: 'Describe the API', path: 'docs/api.md', heading: 'REST API', created: false, section: '## REST API', sources: [], status: 'merged', check: null, reasons: [],
    prNumber: 1, prUrl: 'https://web.example/o/r/pull/1', mergedAt: new Date('2026-03-01T00:00:00Z'),
  });
  await docChangesDb.updateDocChange(change.id, { revertPrNumber: 2, revertPrUrl: 'https://web.example/o/r/pull/2', revertReason: 'The API page already says it', revertedBy: owner, revertedAt: new Date('2026-03-02T00:00:00Z') });
  return { declined, hidden, waiting, change };
}

describe('the Decisions page (Onboarding 4/6, PGlite)', () => {
  it('collects a declined proposal, an answered ask and a revert — each with who, why and its link', async () => {
    const { declined, waiting } = await seedNavy();
    const all = await collectDecisions(mapId);

    const decline = all.find((e) => e.nodeId === declined.nodeId)!;
    expect(decline).toMatchObject({ source: 'proposal', outcome: 'declined', title: 'Rename tasks to goals', reason: 'Tasks is the word our customers use', by: 'Owner', docPath: PAGE, quote: PARA });
    expect(all.some((e) => e.nodeId === waiting.nodeId)).toBe(false);

    // The answer landed as «Decision (Rita, date): …» on the ticket; the ask folds into that line.
    const answered = all.find((e) => e.nodeId === ticketId)!;
    expect(answered).toMatchObject({ source: 'ask', outcome: 'decided', title: 'Billing import', decision: 'skip the old invoices', by: 'Rita', askId: 'ticket-42', docPath: 'docs/billing.md' });
    expect(all.filter((e) => e.nodeId === ticketId)).toHaveLength(1);
    expect(all.find((e) => e.askId === 'fleet-1')).toMatchObject({ nodeId: null, decision: 'eu-west', by: 'Dan' });

    expect(all.find((e) => e.source === 'revert')).toMatchObject({
      title: '“REST API” in docs/api.md', reason: 'The API page already says it', by: 'Owner', at: '2026-03-02T00:00:00.000Z', docPath: 'docs/api.md',
      link: { label: 'Revert PR #2', url: 'https://web.example/o/r/pull/2' },
    });
    // Newest first: the revert (March) is last.
    expect(all.at(-1)!.source).toBe('revert');
  });

  it('visibility: the reader gets nothing about a hidden page, no ask off the tickets; the owner gets everything', async () => {
    const { hidden } = await seedNavy();
    const forOwner = await listDecisions(mapId, owner);
    const forMaren = await listDecisions(mapId, maren);
    expect(forOwner.some((e) => e.nodeId === hidden.nodeId)).toBe(true);
    expect(forOwner.some((e) => e.askId === 'fleet-1')).toBe(true);
    expect(forMaren.some((e) => e.nodeId === hidden.nodeId)).toBe(false);
    expect(forMaren.some((e) => e.title === 'Which region for the fleet?')).toBe(false);
    expect(forMaren.find((e) => e.nodeId === ticketId)).toMatchObject({ decision: 'skip the old invoices', askId: null });
    expect(forOwner.length - forMaren.length).toBe(2);
  });

  it('the page lists its decision; search finds it by the reason', async () => {
    const { declined } = await seedNavy();
    const items = await listDecisions(mapId, maren);
    expect(pageDecisions(items, PAGE).map((e) => e.nodeId)).toEqual([declined.nodeId]);
    expect(searchDecisions(items, 'customers').map((e) => e.nodeId)).toEqual([declined.nodeId]);
  });

  it('a new suggestion on the same paragraph shows the earlier decline before filing', async () => {
    const { declined } = await seedNavy();
    const out = await draftProposal(mapId, maren, { kind: 'change', text: 'Call it a goal instead', anchor: { docPath: PAGE, quote: PARA } }, { pages: async () => [] });
    if ('code' in out) throw new Error(out.message);
    expect(out.decisions?.map((e) => e.nodeId)).toEqual([declined.nodeId]);
    expect(out.decisions?.[0]).toMatchObject({ outcome: 'declined', reason: 'Tasks is the word our customers use' });
    // An idea on the same topic, no anchor: found by its words.
    const idea = await draftProposal(mapId, maren, { kind: 'addition', text: 'Rename tasks to goals in the app' }, { pages: async () => [] });
    if ('code' in idea) throw new Error(idea.message);
    expect(idea.decisions?.map((e) => e.nodeId)).toEqual([declined.nodeId]);
  });
});
