/**
 * The wiki's People page (Onboarding 6/6) on PGlite — the Navy scenario:
 * Dan (owner) and Rita (invited as Reviewer, view). Rita says what she
 * knows about; her proposal is accepted, she answers an ask, Dan declines
 * another proposal. The page lists both people with role, knows about and
 * contribution links; the fleet's service user is not a person, the fleet
 * shows under Agents with the ticket it finished. Rita hides her list:
 * Dan no longer sees it, she does. Her "knows about" routes an ask to her.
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

import { buildReleasedEvent, type Ask } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { fleets, maps, mapPermissions, nodes, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { replaceAsks } from '../../db/asks.js';
import { recordReleased } from '../../db/events.js';
import { _resetRepoDocsCacheForTests } from '../repoDocs.js';
import { decideProposal, propose, type ProposalError } from '../proposals.js';
import { answerAsk } from '../asks.js';
import { suggestForAsk } from '../askRouting.js';
import { peoplePage, setMyProfile } from '../people.js';

let mapId: string;
let fleetId: string;
let dan: string;
let rita: string;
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
  const [o] = await db.insert(users).values({ email: 'dan@test.invalid', name: 'Daniel Haas', answererName: 'Dan' }).returning();
  const [r] = await db.insert(users).values({ email: 'rita@test.invalid', name: 'Rita Reader' }).returning();
  const [svc] = await db.insert(users).values({ email: 'fleet@test.invalid', name: 'claudia fleet', kind: 'fleet' }).returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: o.id }).returning();
  const [f] = await db.insert(fleets).values({ name: 'claudia', ownerId: o.id, serviceUserId: svc.id }).returning();
  const [m] = await db.insert(maps).values({ name: 'Navy', createdBy: o.id, workspaceId: w.id, fleetId: f.id, aiPolicy: 'none' }).returning();
  await db.insert(mapPermissions).values([
    { mapId: m.id, userId: r.id, permission: 'view', roleLabel: 'Reviewer', invitedBy: o.id },
    { mapId: m.id, userId: svc.id, permission: 'edit' },
  ]);
  const [root] = await db.insert(nodes).values({ mapId: m.id, text: 'Navy', createdBy: o.id }).returning();
  const [t] = await db.insert(nodes).values({ mapId: m.id, parentId: root.id, text: 'Billing import', createdBy: o.id, status: 'done' }).returning();
  mapId = m.id;
  fleetId = f.id;
  dan = o.id;
  rita = r.id;
  ticketId = t.id;
});

async function seedNavy() {
  const accepted = ok(await propose(mapId, rita, { kind: 'addition', title: 'A glossary page' }));
  ok(await decideProposal(mapId, accepted.nodeId, dan, { decision: 'accept' }));
  const declined = ok(await propose(mapId, rita, { kind: 'addition', title: 'Dark mode' }));
  ok(await decideProposal(mapId, declined.nodeId, dan, { decision: 'decline', reason: 'Not now' }));
  await replaceAsks(
    fleetId,
    mapId,
    [{ ask: ask('ticket-42', { title: 'Billing import', unblocks: { node_id: ticketId, node_title: 'Billing import', node_status: 'todo', claimed_by: null, worker: null, pr: null, pr_state: null } }), mapId }],
    {} as never,
  );
  await answerAsk({ fleetId, mapId, askId: 'ticket-42' }, { action: 'answered', decision: 'skip the old invoices', by: 'Rita' }, dan);
  await recordReleased(mapId, ticketId, null, { ...buildReleasedEvent('claudia:slot1:fleet-worker', null, 'done', null), fleetId });
  return { accepted, declined };
}

describe('the People page (Onboarding 6/6, PGlite)', () => {
  it('lists Dan and Rita with role, knows about and contribution links; the fleet apart under Agents', async () => {
    const { accepted, declined } = await seedNavy();
    expect(await setMyProfile(mapId, rita, { knowsAbout: '  billing and  the Stripe import ' })).toMatchObject({ knowsAbout: 'billing and the Stripe import', hideContributions: false });

    const page = await peoplePage(mapId, dan);
    expect(page.people.map((p) => [p.name, p.role, p.permission])).toEqual([
      ['Daniel Haas', 'Owner', 'admin'],
      ['Rita Reader', 'Reviewer', 'view'],
    ]);
    const r = page.people[1];
    expect(r.knowsAbout).toBe('billing and the Stripe import');
    expect(r.contributions!.proposalsAccepted.map((x) => x.proposalId)).toEqual([accepted.nodeId]);
    expect(r.contributions!.proposalsDeclined.map((x) => x.proposalId)).toEqual([declined.nodeId]);
    expect(r.contributions!.asksAnswered).toEqual([expect.objectContaining({ title: 'Billing import', nodeId: ticketId })]);
    const d = page.people[0];
    expect(d.you).toBe(true);
    expect(d.contributions!.decisions.map((x) => x.proposalId).sort()).toEqual([accepted.nodeId, declined.nodeId].sort());

    expect(page.agents).toEqual([
      { fleetId, name: 'claudia', hosts: ['claudia'], built: [expect.objectContaining({ nodeId: ticketId, title: 'Billing import' })], builtCount: 1 },
    ]);
    expect(JSON.stringify(page)).not.toMatch(/test\.invalid/);
  });

  it('a reader sees the page; hidden contributions show only to their owner', async () => {
    await seedNavy();
    expect((await peoplePage(mapId, rita)).people.map((p) => p.name)).toEqual(['Daniel Haas', 'Rita Reader']);
    await setMyProfile(mapId, rita, { hideContributions: true });
    const forDan = (await peoplePage(mapId, dan)).people.find((p) => p.userId === rita)!;
    expect(forDan).toMatchObject({ hidden: true, contributions: null });
    const forRita = (await peoplePage(mapId, rita)).people.find((p) => p.userId === rita)!;
    expect(forRita.contributions!.proposalsAccepted).toHaveLength(1);
    // Turning it back on keeps what she said she knows about.
    await setMyProfile(mapId, rita, { knowsAbout: 'billing' });
    await setMyProfile(mapId, rita, { hideContributions: false });
    expect((await peoplePage(mapId, dan)).people.find((p) => p.userId === rita)).toMatchObject({ knowsAbout: 'billing', hidden: false });
  });

  it('ideas credited to a person count on their row — live nodes only, her proposals as proposals, hidden with the rest', async () => {
    const { accepted } = await seedNavy();
    const [root] = await db.select().from(nodes).where((await import('drizzle-orm')).isNull(nodes.parentId));
    const by = { kind: 'user', userId: rita };
    const ideas = await db
      .insert(nodes)
      .values(['Bulk export', 'Dark invoices', 'Reminders'].map((text) => ({ mapId, parentId: root.id, text, createdBy: dan, reportedBy: by })))
      .returning();
    await db.insert(nodes).values({ mapId, parentId: root.id, text: 'Trashed idea', createdBy: dan, reportedBy: by, deletedAt: new Date() });

    const r = (await peoplePage(mapId, dan)).people.find((p) => p.userId === rita)!;
    expect(r.contributions!.ideasCredited.map((x) => x.nodeId).sort()).toEqual(ideas.map((n) => n.id).sort());
    expect(r.contributions!.ideasCredited.map((x) => x.nodeId)).not.toContain(accepted.nodeId);
    expect(r.contributions!.ideasCredited[0]).toMatchObject({ proposalId: null, docPath: null, url: null });
    expect((await peoplePage(mapId, dan)).people.find((p) => p.userId === dan)!.contributions!.ideasCredited).toEqual([]);

    await setMyProfile(mapId, rita, { hideContributions: true });
    expect((await peoplePage(mapId, dan)).people.find((p) => p.userId === rita)!.contributions).toBeNull();
  });

  it('refuses a fleet identity, someone off the map and bad input', async () => {
    const [svc] = await db.select().from(users).where((await import('drizzle-orm')).eq(users.kind, 'fleet'));
    expect(await setMyProfile(mapId, svc.id, { knowsAbout: 'x' })).toMatchObject({ status: 403, code: 'NOT_A_PERSON' });
    const [x] = await db.insert(users).values({ email: 'x@test.invalid', name: 'X' }).returning();
    expect(await setMyProfile(mapId, x.id, { knowsAbout: 'x' })).toMatchObject({ status: 403 });
    expect(await setMyProfile(mapId, rita, { hideContributions: 'yes' })).toMatchObject({ status: 400 });
  });

  it('"knows about" suggests her for a matching ask', async () => {
    await setMyProfile(mapId, rita, { knowsAbout: 'Stripe, invoices' });
    await replaceAsks(fleetId, mapId, [{ ask: ask('fleet-9', { question: 'Which Stripe account do the invoices go to?' }), mapId }], {} as never);
    const out = await suggestForAsk(mapId, 'fleet-9', dan);
    if ('code' in out) throw new Error(out.message);
    expect(out.suggestions).toEqual([expect.objectContaining({ userId: rita, why: 'says they know about this' })]);
  });
});
