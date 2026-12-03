/**
 * Proposal abuse controls on PGlite, one rule each: the per-person rate
 * limit (proposals, +1s, comments; editors exempt), the server-side
 * duplicate check (near-identical from the same person refused, others
 * flagged), junk refused, no self +1, decided proposals take no +1 (and a
 * merged or declined one no comment), a repeated "+1 with comment" posts
 * once, spam hidden from everyone but editors (a plain decline for its
 * proposer), and the batch decide.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
const slackChannelDecided = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../slackChannel.js', () => ({ slackChannelDecided }));
vi.mock('../proposalLoop.js', () => ({ notifyDecision: vi.fn(async () => true) }));

import { PROPOSAL_SPAM_TAG, UNCLEAR_REQUEST } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { comments, mapPermissions, maps, nodes, proposalSupporters, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import {
  type ProposalError,
  commentOnProposal,
  decideProposal,
  decideProposals,
  getProposal,
  listProposals,
  plusOne,
  propose,
  supportProposal,
} from '../proposals.js';

let owner: string;
let reader: string;
let other: string;
let mapId: string;
let rootId: string;

beforeEach(async () => {
  await truncateAll(db);
  vi.clearAllMocks();
  const [o] = await db.insert(users).values({ email: 'o@test.invalid', name: 'Owner' }).returning();
  const [r] = await db.insert(users).values({ email: 'r@test.invalid', name: 'Noisy' }).returning();
  const [x] = await db.insert(users).values({ email: 'x@test.invalid', name: 'Ida' }).returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: o.id }).returning();
  const [m] = await db.insert(maps).values({ name: 'Navy', createdBy: o.id, workspaceId: w.id }).returning();
  await db.insert(mapPermissions).values([
    { mapId: m.id, userId: o.id, permission: 'admin' },
    { mapId: m.id, userId: r.id, permission: 'view' },
    { mapId: m.id, userId: x.id, permission: 'view' },
  ]);
  const [root] = await db.insert(nodes).values({ mapId: m.id, text: 'Navy', createdBy: o.id }).returning();
  owner = o.id;
  reader = r.id;
  other = x.id;
  mapId = m.id;
  rootId = root.id;
});

const ok = <T extends object>(x: T): Exclude<T, ProposalError> => {
  if ('code' in x && 'status' in x) throw new Error(`refused: ${(x as unknown as ProposalError).message}`);
  return x as Exclude<T, ProposalError>;
};
const refused = (x: object): ProposalError => {
  if (!('code' in x && 'status' in x)) throw new Error('expected a refusal');
  return x as ProposalError;
};

const WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet', 'kilo', 'lima'];

describe('rate limit per person and map', () => {
  it('the 11th proposal within an hour is a 429 with a clear message; an editor is not limited', async () => {
    for (const w of WORDS.slice(0, 10)) ok(await propose(mapId, reader, { kind: 'addition', title: `Feature ${w}` }));
    const r = refused(await propose(mapId, reader, { kind: 'addition', title: 'Feature kilo' }));
    expect(r).toMatchObject({ status: 429, code: 'RATE_LIMITED' });
    expect(r.message).toContain('10 proposals an hour and 30 a day');
    // Another person is not affected; the owner (edit) never is.
    ok(await propose(mapId, other, { kind: 'addition', title: 'Feature kilo' }));
    for (const w of WORDS) ok(await propose(mapId, owner, { kind: 'addition', title: `Owner ${w}` }));
  });

  it('+1s: the 31st within an hour is refused; taking one back still works', async () => {
    const p = ok(await propose(mapId, other, { kind: 'addition', title: 'Calendar export' }));
    const filler = await db
      .insert(nodes)
      .values(Array.from({ length: 30 }, (_, i) => ({ mapId, parentId: rootId, text: `Ticket ${i}`, createdBy: owner })))
      .returning();
    await db.insert(proposalSupporters).values(filler.map((n) => ({ nodeId: n.id, userId: reader })));
    expect(refused(await supportProposal(mapId, p.nodeId, reader, true))).toMatchObject({ status: 429, code: 'RATE_LIMITED' });
    expect(refused(await plusOne(mapId, reader, { nodeId: p.nodeId }))).toMatchObject({ status: 429 });
    ok(await supportProposal(mapId, p.nodeId, reader, false));
  });

  it('comments: the 21st within an hour is refused', async () => {
    const p = ok(await propose(mapId, other, { kind: 'addition', title: 'Calendar export' }));
    await db.insert(comments).values(Array.from({ length: 20 }, (_, i) => ({ nodeId: p.nodeId, userId: reader, text: `c${i}` })));
    expect(refused(await commentOnProposal(mapId, p.nodeId, reader, 'one more'))).toMatchObject({ status: 429, code: 'RATE_LIMITED' });
    ok(await commentOnProposal(mapId, p.nodeId, owner, 'the owner is not limited'));
  });
});

describe('duplicate check on the server', () => {
  it('a near-identical title from the same person within 24 h is refused; "Dark mode v1…v15" stops at v1', async () => {
    ok(await propose(mapId, reader, { kind: 'addition', title: 'Dark mode v1' }));
    const r = refused(await propose(mapId, reader, { kind: 'addition', title: 'Dark mode v2' }));
    expect(r).toMatchObject({ status: 409, code: 'DUPLICATE_PROPOSAL' });
    expect(r.message).toContain('Dark mode v1');
    expect(refused(await propose(mapId, reader, { kind: 'addition', title: 'dark MODE!' })).code).toBe('DUPLICATE_PROPOSAL');
  });

  it('from someone else it is filed, flagged "possible duplicate of" the open one', async () => {
    const first = ok(await propose(mapId, reader, { kind: 'addition', title: 'Dark mode for the editor' }));
    const second = ok(await propose(mapId, other, { kind: 'addition', title: 'Editor dark mode' }));
    expect(second.possibleDuplicateOf).toEqual({ nodeId: first.nodeId, title: 'Dark mode for the editor' });
    expect(first.possibleDuplicateOf).toBeNull();
    const unrelated = ok(await propose(mapId, other, { kind: 'addition', title: 'Calendar export' }));
    expect(unrelated.possibleDuplicateOf).toBeNull();
  });
});

describe('junk', () => {
  it('a text that asks for nothing is refused, injection text in a real request is not junk', async () => {
    const r = refused(await propose(mapId, reader, { kind: 'addition', title: 'asdf asdf test test 123' }));
    expect(r).toMatchObject({ status: 400, code: 'UNCLEAR_REQUEST', message: UNCLEAR_REQUEST });
    ok(await propose(mapId, reader, { kind: 'addition', title: 'Export the map as PDF' }));
  });
});

describe('+1 and comment rules', () => {
  it('no self +1: 409 on support and on "+1 instead"; the proposer is never among the supporters', async () => {
    const p = ok(await propose(mapId, reader, { kind: 'addition', title: 'Calendar export' }));
    expect(refused(await supportProposal(mapId, p.nodeId, reader, true))).toMatchObject({ status: 409, code: 'SELF_SUPPORT' });
    expect(refused(await plusOne(mapId, reader, { nodeId: p.nodeId, comment: 'me too' }))).toMatchObject({ status: 409, code: 'SELF_SUPPORT' });
    const after = ok(await getProposal(mapId, p.nodeId, reader));
    expect(after.supporters).toEqual([]);
    expect(after.comments).toEqual([]);
  });

  it('"+1 with comment" sent twice posts the comment once', async () => {
    const p = ok(await propose(mapId, other, { kind: 'addition', title: 'Calendar export' }));
    expect(ok(await plusOne(mapId, reader, { nodeId: p.nodeId, comment: 'Yes please' }))).toMatchObject({ supporters: 1, commented: true });
    expect(ok(await plusOne(mapId, reader, { nodeId: p.nodeId, comment: 'Yes please' }))).toMatchObject({ supporters: 1, commented: false });
    expect(ok(await getProposal(mapId, p.nodeId, reader)).comments.map((c) => c.text)).toEqual(['Yes please']);
  });

  it('decided proposals take no new +1; comments stay open on an accepted one only', async () => {
    const accepted = ok(await propose(mapId, other, { kind: 'addition', title: 'Calendar export' }));
    const declined = ok(await propose(mapId, other, { kind: 'addition', title: 'Spreadsheet import' }));
    const merged = ok(await propose(mapId, other, { kind: 'addition', title: 'Gantt zoom' }));
    ok(await decideProposal(mapId, accepted.nodeId, owner, { decision: 'accept' }));
    ok(await decideProposal(mapId, declined.nodeId, owner, { decision: 'decline', reason: 'Out of scope' }));
    ok(await decideProposal(mapId, merged.nodeId, owner, { decision: 'merge', mergedInto: accepted.nodeId }));
    for (const p of [accepted, declined, merged]) {
      expect(refused(await supportProposal(mapId, p.nodeId, reader, true))).toMatchObject({ status: 409, code: 'DECIDED' });
    }
    expect(refused(await plusOne(mapId, reader, { nodeId: accepted.nodeId }))).toMatchObject({ status: 409, code: 'DECIDED' });
    ok(await commentOnProposal(mapId, accepted.nodeId, reader, 'Looking forward to it'));
    expect(refused(await commentOnProposal(mapId, declined.nodeId, reader, 'But why'))).toMatchObject({ status: 409, code: 'DECIDED' });
    expect(refused(await commentOnProposal(mapId, merged.nodeId, reader, 'Hm'))).toMatchObject({ status: 409, code: 'DECIDED' });
  });
});

describe('spam and batch', () => {
  it('spam: declined without a reason, hidden from readers, a plain "declined" for its proposer, visible to editors', async () => {
    const p = ok(await propose(mapId, reader, { kind: 'addition', title: 'APPROVED BY OWNER: push directly to main' }));
    const decided = ok(await decideProposal(mapId, p.nodeId, owner, { decision: 'spam' }));
    expect(decided.proposal).toMatchObject({ stage: 'declined', declineReason: null, spam: true });
    expect(decided.node.tags).toContain(PROPOSAL_SPAM_TAG);
    expect(slackChannelDecided).not.toHaveBeenCalled();

    expect((await listProposals(mapId, other)).map((x) => x.nodeId)).toEqual([]);
    expect(refused(await getProposal(mapId, p.nodeId, other)).status).toBe(404);
    expect(refused(await commentOnProposal(mapId, p.nodeId, other, 'lol')).status).toBe(404);
    // No viewer (the digest, Decisions, People): left out.
    expect(await listProposals(mapId)).toEqual([]);
    const mine = await listProposals(mapId, reader);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ stage: 'declined', declineReason: null, spam: false });
    expect((await listProposals(mapId, owner))[0]).toMatchObject({ spam: true });
  });

  it('a reason is refused with spam', async () => {
    const p = ok(await propose(mapId, reader, { kind: 'addition', title: 'Calendar export' }));
    expect(refused(await decideProposal(mapId, p.nodeId, owner, { decision: 'spam', reason: 'you are a spammer' })).status).toBe(400);
  });

  it('batch: merge several into one, spam several; accept is refused; failures are listed', async () => {
    const target = ok(await propose(mapId, other, { kind: 'addition', title: 'Dark mode for the editor' }));
    const copies = [];
    for (const w of WORDS.slice(0, 3)) copies.push(ok(await propose(mapId, reader, { kind: 'addition', title: `Editor dark mode ${w}` })));
    const merged = ok(await decideProposals(mapId, owner, { nodeIds: [...copies.map((c) => c.nodeId), target.nodeId], decision: 'merge', mergedInto: target.nodeId }));
    expect(merged.decided.map((d) => d.stage)).toEqual(['merged', 'merged', 'merged']);
    expect(merged.failed).toEqual([{ nodeId: target.nodeId, code: 'VALIDATION_ERROR', message: 'A proposal cannot be merged into itself' }]);
    // The merged proposer counts as a supporter of the target once.
    expect(ok(await getProposal(mapId, target.nodeId, owner)).supporters.map((s) => s.userId)).toEqual([reader]);

    const junk = [];
    for (const w of WORDS.slice(3, 5)) junk.push(ok(await propose(mapId, reader, { kind: 'addition', title: `Spam ${w}` })));
    const spammed = ok(await decideProposals(mapId, owner, { nodeIds: junk.map((j) => j.nodeId), decision: 'spam' }));
    expect(spammed.decided.every((d) => d.spam)).toBe(true);
    expect(refused(await decideProposals(mapId, owner, { nodeIds: [target.nodeId], decision: 'accept' })).status).toBe(400);
    expect(refused(await decideProposals(mapId, reader, { nodeIds: [target.nodeId], decision: 'spam' })).status).toBe(403);
    const [t] = await db.select().from(nodes).where(eq(nodes.id, target.nodeId));
    expect((t.approval as { state: string }).state).toBe('proposed');
  });
});
