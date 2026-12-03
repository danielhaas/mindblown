/**
 * Proposals (Contributions 1/5) end to end on PGlite: a view-only reader
 * proposes (a proposed node under "Proposals", reported by them — and
 * proposed even when a trusted person files it), comments and +1s once;
 * a person with edit accepts (an approved ticket the pull queue offers),
 * merges into a ticket (the target keeps the supporters; the stage follows
 * the target) or declines with a reason. The stage is derived throughout.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
const broadcast = vi.hoisted(() => vi.fn());
vi.mock('../../ws.js', () => ({ broadcast }));
vi.mock('../slackChannel.js', () => ({ slackChannelDecided: vi.fn(async () => {}) }));
const sendPush = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../../lib/pushover.js', () => ({ pushoverConfigured: () => true, sendPush }));

import { JUST_FILED_GRACE_MS, PROPOSAL_TAG, PROPOSALS_PARENT } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { mapPermissions, maps, nodes, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import * as nodeDb from '../../db/nodes.js';
import { readyNodes } from '../orchestration.js';
import {
  type ProposalError,
  commentOnProposal,
  decideProposal,
  getProposal,
  listOpenProposals,
  listProposals,
  mergeTargets,
  propose,
  supportProposal,
} from '../proposals.js';
import { listPendingApprovals } from '../approvals.js';
import { runApprovalNotifications } from '../approvalNotifications.js';

let owner: string;
let editor: string;
let reader: string;
let fleetKey: string;
let mapId: string;
let otherMap: string;
let rootId: string;

const anchor = { docPath: 'docs/glossary.md', quote: 'A node is a task.' };
/** ready_nodes read past the just-filed grace, so a ticket filed in the test is listed. */
const readyLater = (id: string) => readyNodes(id, { sprint: 'all', now: new Date(Date.now() + JUST_FILED_GRACE_MS) });

beforeEach(async () => {
  await truncateAll(db);
  vi.clearAllMocks();
  const [o] = await db.insert(users).values({ email: 'o@test.invalid', name: 'Owner' }).returning();
  const [e] = await db.insert(users).values({ email: 'e@test.invalid', name: 'Eda' }).returning();
  const [r] = await db.insert(users).values({ email: 'r@test.invalid', name: 'Maren' }).returning();
  const [f] = await db.insert(users).values({ email: 'f@test.invalid', name: 'Fleet', kind: 'fleet' }).returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: o.id }).returning();
  const [m] = await db.insert(maps).values({ name: 'Navy', createdBy: o.id, workspaceId: w.id }).returning();
  const [m2] = await db.insert(maps).values({ name: 'Other', createdBy: o.id, workspaceId: w.id }).returning();
  await db.insert(mapPermissions).values([
    { mapId: m.id, userId: o.id, permission: 'admin' },
    { mapId: m.id, userId: e.id, permission: 'edit' },
    { mapId: m.id, userId: r.id, permission: 'view' },
    { mapId: m.id, userId: f.id, permission: 'edit' },
  ]);
  const [root] = await db.insert(nodes).values({ mapId: m.id, text: 'Navy', createdBy: o.id }).returning();
  await db.insert(nodes).values({ mapId: m2.id, text: 'Other', createdBy: o.id });
  owner = o.id;
  editor = e.id;
  reader = r.id;
  fleetKey = f.id;
  mapId = m.id;
  otherMap = m2.id;
  rootId = root.id;
});

const row = async (id: string) => (await db.select().from(nodes).where(eq(nodes.id, id)))[0];
const ok = <T extends object>(x: T): Exclude<T, ProposalError> => {
  if ('code' in x && 'status' in x) throw new Error(`refused: ${(x as unknown as ProposalError).message}`);
  return x as Exclude<T, ProposalError>;
};

describe('proposals (PGlite)', () => {
  it('a reader proposes: a proposed node under "Proposals", reported by them; the parent never holds it back', async () => {
    const p = ok(await propose(mapId, reader, { kind: 'change', title: 'Call it a goal', description: 'Goals read better.', anchor }));
    expect(p).toMatchObject({ kind: 'change', anchor, stage: 'proposed', proposer: { kind: 'user', userId: reader }, proposerName: 'Maren', supporters: [], commentCount: 0 });
    const node = await row(p.nodeId);
    expect((node.approval as { state: string }).state).toBe('proposed');
    expect(node.reportedBy).toEqual({ kind: 'user', userId: reader });
    expect(node.tags).toContain(PROPOSAL_TAG);
    // The fleet's brief names the paragraph.
    expect(p.description).toContain('Goals read better.');
    expect(p.description).toContain('docs/glossary.md');
    expect(p.description).toContain('> A node is a task.');
    const parent = await row(node.parentId!);
    expect(parent).toMatchObject({ text: PROPOSALS_PARENT, parentId: rootId });
    expect((parent.approval as { state: string }).state).toBe('approved');
    // The broadcast carries the proposed stamp: the approval notifications hang off node:created.
    expect(broadcast).toHaveBeenCalledWith(mapId, expect.objectContaining({ type: 'node:created', node: expect.objectContaining({ id: p.nodeId, approval: expect.objectContaining({ state: 'proposed' }) }) }));

    // A second proposal reuses the parent.
    const q = ok(await propose(mapId, owner, { kind: 'addition', title: 'Export as PDF' }));
    expect((await row(q.nodeId)).parentId).toBe(node.parentId);
    // Proposed even from a trusted person: a proposal waits for a decision.
    expect(q.stage).toBe('proposed');
    expect(q.anchor).toBeNull();
    expect((await listProposals(mapId)).map((x) => x.nodeId)).toEqual([p.nodeId, q.nodeId]);
    expect(await listProposals(otherMap)).toEqual([]);
  });

  it('refuses a change without its paragraph and an addition with one', async () => {
    expect(await propose(mapId, reader, { kind: 'change', title: 'x' })).toMatchObject({ status: 400 });
    expect(await propose(mapId, reader, { kind: 'addition', title: 'x', anchor })).toMatchObject({ status: 400 });
  });

  it('comments and one +1 per user; the discussion shows on the proposal', async () => {
    const p = ok(await propose(mapId, reader, { kind: 'addition', title: 'Export as PDF' }));
    const c = ok(await commentOnProposal(mapId, p.nodeId, editor, '  See https://example.com/pdf  '));
    expect(c).toMatchObject({ text: 'See https://example.com/pdf', userId: editor, userName: 'Eda', kind: 'comment' });
    expect(await commentOnProposal(mapId, p.nodeId, editor, ' ')).toMatchObject({ status: 400 });

    ok(await supportProposal(mapId, p.nodeId, editor, true));
    const twice = ok(await supportProposal(mapId, p.nodeId, editor, true));
    expect(twice.supporters.map((s) => s.userId)).toEqual([editor]);
    const two = ok(await supportProposal(mapId, p.nodeId, owner, true));
    expect(two.supporters.map((s) => s.userName)).toEqual(['Eda', 'Owner']);
    const back = ok(await supportProposal(mapId, p.nodeId, owner, false));
    expect(back.supporters.map((s) => s.userId)).toEqual([editor]);

    const detail = ok(await getProposal(mapId, p.nodeId));
    expect(detail.commentCount).toBe(1);
    expect(detail.comments.map((x) => x.text)).toEqual(['See https://example.com/pdf']);
  });

  it('a proposal of another map, or a plain ticket, is not found', async () => {
    const p = ok(await propose(mapId, reader, { kind: 'addition', title: 'Export as PDF' }));
    expect(await getProposal(otherMap, p.nodeId)).toMatchObject({ status: 404 });
    expect(await supportProposal(otherMap, p.nodeId, owner, true)).toMatchObject({ status: 404 });
    expect(await commentOnProposal(mapId, rootId, owner, 'hi')).toMatchObject({ status: 404 });
  });

  it('only a person with edit decides', async () => {
    const p = ok(await propose(mapId, reader, { kind: 'addition', title: 'Export as PDF' }));
    expect(await decideProposal(mapId, p.nodeId, reader, { decision: 'accept' })).toMatchObject({ status: 403 });
    expect(await decideProposal(mapId, p.nodeId, fleetKey, { decision: 'accept' })).toMatchObject({ status: 403 });
    expect(await decideProposal(mapId, p.nodeId, editor, { decision: 'decline' })).toMatchObject({ status: 400 });
    expect((await row(p.nodeId)).approval).toMatchObject({ state: 'proposed' });
  });

  it('accept: an approved ticket the pull queue offers — while proposed it waits under "Awaiting approval"', async () => {
    const p = ok(await propose(mapId, reader, { kind: 'addition', title: 'Export the map as PDF', description: 'One page per branch.' }));
    let ready = await readyLater(mapId);
    expect(ready.ready.map((n) => n.id)).not.toContain(p.nodeId);
    expect(ready.awaitingApproval.map((n) => n.id)).toContain(p.nodeId);

    const out = ok(await decideProposal(mapId, p.nodeId, editor, { decision: 'accept' }));
    expect(out.proposal.stage).toBe('accepted');
    expect(out.node.approval).toMatchObject({ state: 'approved', by: editor });
    ready = await readyLater(mapId);
    expect(ready.ready.map((n) => n.id)).toContain(p.nodeId);
    expect(ready.awaitingApproval.map((n) => n.id)).not.toContain(p.nodeId);
    expect(broadcast).toHaveBeenCalledWith(mapId, expect.objectContaining({ type: 'node:updated', nodeId: p.nodeId, fields: ['approval'] }));

    // Decided once: a second decision is a 409.
    expect(await decideProposal(mapId, p.nodeId, editor, { decision: 'decline', reason: 'x' })).toMatchObject({ status: 409 });

    // The stage follows the node's status.
    await nodeDb.updateNode(p.nodeId, { status: 'in_progress' });
    expect(ok(await getProposal(mapId, p.nodeId)).stage).toBe('in_progress');
    await nodeDb.updateNode(p.nodeId, { status: 'done' });
    expect(ok(await getProposal(mapId, p.nodeId)).stage).toBe('done');
  });

  it('decline with a reason: never offered to the fleet, the reason shows', async () => {
    const p = ok(await propose(mapId, reader, { kind: 'addition', title: 'Export the map as PDF', description: 'One page per branch.' }));
    const out = ok(await decideProposal(mapId, p.nodeId, owner, { decision: 'decline', reason: '  Print to PDF does it.  ' }));
    expect(out.proposal).toMatchObject({ stage: 'declined', declineReason: 'Print to PDF does it.', mergedInto: null });
    const ready = await readyLater(mapId);
    expect(ready.ready.map((n) => n.id)).not.toContain(p.nodeId);
  });

  it('merge into a ticket: the stage follows the target; a proposal target keeps the supporters', async () => {
    const ticket = await nodeDb.createNode({ mapId, parentId: rootId, text: 'PDF export', createdBy: owner, reportedBy: { kind: 'user', userId: owner } });
    const a = ok(await propose(mapId, reader, { kind: 'addition', title: 'Export as PDF' }));
    const b = ok(await propose(mapId, editor, { kind: 'addition', title: 'PDF please' }));
    ok(await supportProposal(mapId, b.nodeId, owner, true));

    expect(await decideProposal(mapId, a.nodeId, editor, { decision: 'merge', mergedInto: a.nodeId })).toMatchObject({ status: 400 });
    const foreign = (await db.select().from(nodes).where(eq(nodes.mapId, otherMap)))[0];
    expect(await decideProposal(mapId, a.nodeId, editor, { decision: 'merge', mergedInto: foreign.id })).toMatchObject({ status: 404 });

    // b into a: a keeps b's supporter and gets b's proposer.
    const merged = ok(await decideProposal(mapId, b.nodeId, owner, { decision: 'merge', mergedInto: a.nodeId }));
    expect(merged.proposal).toMatchObject({ stage: 'merged', mergedInto: { nodeId: a.nodeId, title: 'Export as PDF' } });
    expect(ok(await getProposal(mapId, a.nodeId)).supporters.map((s) => s.userId).sort()).toEqual([owner, editor].sort());
    // A merged proposal is closed: nothing merges into it.
    expect(await decideProposal(mapId, a.nodeId, owner, { decision: 'merge', mergedInto: b.nodeId })).toMatchObject({ status: 400 });

    // a into the ticket: merged into #N, then in progress and done with it.
    ok(await decideProposal(mapId, a.nodeId, owner, { decision: 'merge', mergedInto: ticket.id }));
    expect(ok(await getProposal(mapId, a.nodeId)).stage).toBe('merged');
    await nodeDb.updateNode(ticket.id, { status: 'in_progress' });
    expect(ok(await getProposal(mapId, a.nodeId)).stage).toBe('in_progress');
    await nodeDb.updateNode(ticket.id, { status: 'done' });
    const done = ok(await getProposal(mapId, a.nodeId));
    expect(done).toMatchObject({ stage: 'done', mergedInto: { nodeId: ticket.id, title: 'PDF export' } });
  });
});

describe('merging duplicates in the wiki (Contributions 3/5, PGlite)', () => {
  it('two readers +1 and comment; merged into another proposal, the target holds both supporters once each and the discussion', async () => {
    const [second] = await db.insert(users).values({ email: 'k@test.invalid', name: 'Kai' }).returning();
    await db.insert(mapPermissions).values({ mapId, userId: second.id, permission: 'view' });
    const target = ok(await propose(mapId, editor, { kind: 'change', title: 'Paginate the list', anchor }));
    const dup = ok(await propose(mapId, owner, { kind: 'change', title: 'Pages for the list', anchor }));

    ok(await supportProposal(mapId, dup.nodeId, reader, true));
    ok(await supportProposal(mapId, dup.nodeId, second.id, true));
    ok(await commentOnProposal(mapId, dup.nodeId, reader, 'Yes, 500 rows is too many'));
    ok(await commentOnProposal(mapId, dup.nodeId, second.id, 'Same here'));
    // Already behind the target: counted once. The target's proposer backs the duplicate: not their own supporter.
    ok(await supportProposal(mapId, target.nodeId, reader, true));
    ok(await supportProposal(mapId, dup.nodeId, editor, true));

    const merged = ok(await decideProposal(mapId, dup.nodeId, editor, { decision: 'merge', mergedInto: target.nodeId }));
    expect(merged.proposal).toMatchObject({ stage: 'merged', mergedInto: { nodeId: target.nodeId, title: 'Paginate the list', ref: null } });

    const after = ok(await getProposal(mapId, target.nodeId));
    const ids = after.supporters.map((s) => s.userId);
    expect(ids.sort()).toEqual([reader, second.id, owner].sort());
    expect(new Set(ids).size).toBe(ids.length);
    expect(after.comments.map((c) => [c.userId, c.text])).toEqual([
      [reader, '(on “Pages for the list”, merged here) Yes, 500 rows is too many'],
      [second.id, '(on “Pages for the list”, merged here) Same here'],
    ]);
    // The merged one stays readable: its own thread and supporters are still there.
    const old = ok(await getProposal(mapId, dup.nodeId));
    expect(old.comments).toHaveLength(2);
    expect(old.supporters).toHaveLength(3);
  });

  it('merged into a ticket: supporters move, comments stay off the ticket, the ticket\'s issue is #N', async () => {
    const ticket = await nodeDb.createNode({ mapId, parentId: rootId, text: 'Pagination', createdBy: owner });
    await db.update(nodes).set({ externalLinks: [{ provider: 'github', externalId: 'acme/navy#42', url: 'https://github.com/acme/navy/issues/42', isPullRequest: false }] as never }).where(eq(nodes.id, ticket.id));
    const p = ok(await propose(mapId, reader, { kind: 'addition', title: 'Pages please' }));
    ok(await supportProposal(mapId, p.nodeId, editor, true));
    ok(await commentOnProposal(mapId, p.nodeId, editor, 'Agreed'));
    const merged = ok(await decideProposal(mapId, p.nodeId, owner, { decision: 'merge', mergedInto: ticket.id }));
    expect(merged.proposal.mergedInto).toMatchObject({ nodeId: ticket.id, ref: '#42' });
    const { listSupporters } = await import('../../db/proposals.js');
    expect((await listSupporters([ticket.id])).map((s) => s.userId).sort()).toEqual([editor, reader].sort());
    const { listComments } = await import('../../db/comments.js');
    expect(await listComments(ticket.id)).toHaveLength(0);
  });
});

describe('contributor follow-through (PGlite)', () => {
  it('a waiting proposal names its deciders: the owner and editors, never a fleet or a reader', async () => {
    const p = ok(await propose(mapId, reader, { kind: 'addition', title: 'Export as PDF' }));
    expect(ok(await getProposal(mapId, p.nodeId)).deciders?.sort()).toEqual(['Eda', 'Owner']);
    ok(await decideProposal(mapId, p.nodeId, owner, { decision: 'accept' }));
    expect(ok(await getProposal(mapId, p.nodeId)).deciders).toBeUndefined();
  });

  it('an accepted proposal shows the ticket it is: where it sits, status, version, sprint, who is on it', async () => {
    const p = ok(await propose(mapId, reader, { kind: 'addition', title: 'Export as PDF' }));
    expect(ok(await getProposal(mapId, p.nodeId)).ticket).toBeNull();
    ok(await decideProposal(mapId, p.nodeId, owner, { decision: 'accept' }));
    const { createVersion } = await import('../../db/versions.js');
    const { createCycle } = await import('../../db/cycles.js');
    const v = await createVersion({ mapId, name: 'V2' });
    const c = await createCycle(mapId, 'Sprint 4', '2026-12-01', '2026-12-14', v.id);
    await nodeDb.updateNode(p.nodeId, { status: 'in_progress', versionId: v.id, cycleId: c.id, assigneeIds: [editor] });
    const t = ok(await getProposal(mapId, p.nodeId)).ticket!;
    expect(t).toMatchObject({ nodeId: p.nodeId, title: 'Export as PDF', version: 'V2', sprint: 'Sprint 4', assignees: ['Eda'] });
    expect(t.status).toBeTruthy();
    // Below the root, outermost first: accepted proposals move into the map's inbox.
    const parent = await row((await row(p.nodeId)).parentId!);
    expect(t.path).toEqual([parent.text]);
  });

  it('merged into a plan node: the target is no proposal, the ticket is the target, the merge note is kept', async () => {
    const area = await nodeDb.createNode({ mapId, parentId: rootId, text: 'Reports', createdBy: owner });
    const target = await nodeDb.createNode({ mapId, parentId: area.id, text: 'Export', createdBy: owner });
    const p = ok(await propose(mapId, reader, { kind: 'addition', title: 'CSV and PDF' }));
    const out = ok(await decideProposal(mapId, p.nodeId, owner, { decision: 'merge', mergedInto: target.id, note: '  PDF is its own ticket now.  ' }));
    expect(out.proposal).toMatchObject({ stage: 'merged', mergedInto: { nodeId: target.id, isProposal: false }, mergeNote: 'PDF is its own ticket now.' });
    const d = ok(await getProposal(mapId, p.nodeId));
    expect(d.ticket).toMatchObject({ nodeId: target.id, title: 'Export', path: ['Reports'], assignees: [] });
    expect(d.mergeNote).toBe('PDF is its own ticket now.');
  });

  it('merged into another proposal: the target is a proposal (opened in the proposal viewer), no ticket yet', async () => {
    const a = ok(await propose(mapId, editor, { kind: 'addition', title: 'Export as PDF' }));
    const b = ok(await propose(mapId, reader, { kind: 'addition', title: 'PDF please' }));
    ok(await decideProposal(mapId, b.nodeId, owner, { decision: 'merge', mergedInto: a.nodeId }));
    const d = ok(await getProposal(mapId, b.nodeId));
    expect(d.mergedInto).toMatchObject({ nodeId: a.nodeId, isProposal: true });
    expect(d.mergeNote).toBeNull();
    expect(d.ticket).toBeNull();
  });
});

describe("the decider's inbox (Contributions 4/5, PGlite)", () => {
  it('lists waiting proposals across maps, apart from the approvals; deciders are the owner and editors', async () => {
    const a = ok(await propose(mapId, reader, { kind: 'addition', title: 'Export as PDF' }));
    const b = ok(await propose(mapId, reader, { kind: 'change', title: 'Call it a goal', anchor }));
    ok(await supportProposal(mapId, b.nodeId, editor, true));
    const plain = await nodeDb.createNode({ mapId, parentId: rootId, text: 'From outside', createdBy: owner, reportedBy: { kind: 'forge', provider: 'github', login: 'stranger' } });

    const forEditor = await listOpenProposals(editor);
    expect(forEditor.map((p) => [p.nodeId, p.mapName, p.canDecide])).toEqual([[a.nodeId, 'Navy', true], [b.nodeId, 'Navy', true]]);
    expect(forEditor[1].supporters.map((s) => s.userId)).toEqual([editor]);
    expect((await listOpenProposals(owner)).every((p) => p.canDecide)).toBe(true);
    // A reader sees them and may not decide; a fleet key never decides.
    expect((await listOpenProposals(reader)).map((p) => p.canDecide)).toEqual([false, false]);
    expect((await listOpenProposals(fleetKey)).map((p) => p.canDecide)).toEqual([false, false]);

    // Proposals are not approval rows (decided by edit, batched in the mail); a plain proposed ticket still is.
    const approvals = await listPendingApprovals(owner, {});
    if ('status' in approvals) throw new Error('approvals refused');
    const ids = approvals.items.map((i) => i.nodeId);
    expect(ids).not.toContain(a.nodeId);
    expect(ids).not.toContain(b.nodeId);
    if ((await row(plain.id)).approval) expect(ids).toContain(plain.id);

    // Decided ones leave the list.
    ok(await decideProposal(mapId, a.nodeId, editor, { decision: 'decline', reason: 'Print does it.' }));
    expect((await listOpenProposals(editor)).map((p) => p.nodeId)).toEqual([b.nodeId]);
  });

  it('accept files the node in the map\'s inbox, the place issue ingest files new tickets', async () => {
    await db.update(maps).set({ rootNodeId: rootId }).where(eq(maps.id, mapId));
    const p = ok(await propose(mapId, reader, { kind: 'addition', title: 'Export the map as PDF', description: 'One page per branch.' }));
    const proposalsParent = (await row(p.nodeId)).parentId;
    // A container made before Contributions 4/5, without the epic hold, gets it once emptied.
    await nodeDb.updateNode(proposalsParent!, { tagsRemove: ['epic'] });
    const out = ok(await decideProposal(mapId, p.nodeId, editor, { decision: 'accept' }));
    const [map] = await db.select().from(maps).where(eq(maps.id, mapId));
    expect(map.githubInboxNodeId).toBeTruthy();
    const moved = await row(p.nodeId);
    expect(moved.parentId).toBe(map.githubInboxNodeId);
    expect(moved.parentId).not.toBe(proposalsParent);
    expect(out.node.parentId).toBe(map.githubInboxNodeId);
    const inbox = await row(map.githubInboxNodeId!);
    expect(inbox.parentId).toBe(rootId);
    expect(broadcast).toHaveBeenCalledWith(mapId, expect.objectContaining({ type: 'node:moved', nodeId: p.nodeId, newParentId: map.githubInboxNodeId }));
    // Normal work the fleet can pick up — the inbox does not hold it back.
    const ready = await readyLater(mapId);
    // The emptied "Proposals" container is no work for the fleet.
    expect(ready.ready.map((n) => n.id)).not.toContain(proposalsParent);
    expect(ready.ready.map((n) => n.id)).toContain(p.nodeId);

    // A second accept reuses the inbox.
    const q = ok(await propose(mapId, reader, { kind: 'addition', title: 'Dark mode' }));
    ok(await decideProposal(mapId, q.nodeId, owner, { decision: 'accept' }));
    expect((await row(q.nodeId)).parentId).toBe(map.githubInboxNodeId);
    expect((await row(proposalsParent!)).tags).toContain('epic');
  });

  it('"Merge into…" offers open tickets and other waiting proposals — not itself, the container, or declined ones', async () => {
    const ticket = await nodeDb.createNode({ mapId, parentId: rootId, text: 'PDF export', createdBy: owner, reportedBy: { kind: 'user', userId: owner } });
    const finished = await nodeDb.createNode({ mapId, parentId: rootId, text: 'Old thing', createdBy: owner, reportedBy: { kind: 'user', userId: owner } });
    await nodeDb.updateNode(finished.id, { status: 'done' });
    const a = ok(await propose(mapId, reader, { kind: 'addition', title: 'Export as PDF' }));
    const b = ok(await propose(mapId, reader, { kind: 'addition', title: 'PDF please' }));
    const c = ok(await propose(mapId, reader, { kind: 'addition', title: 'Nope' }));
    ok(await decideProposal(mapId, c.nodeId, owner, { decision: 'decline', reason: 'no' }));

    const targets = await mergeTargets(mapId, a.nodeId);
    if ('code' in targets) throw new Error(targets.message);
    expect(targets.map((t) => [t.title, t.isProposal])).toEqual(expect.arrayContaining([['PDF export', false], ['PDF please', true]]));
    const ids = targets.map((t) => t.nodeId);
    expect(ids).toContain(ticket.id);
    expect(ids).toContain(b.nodeId);
    expect(ids).not.toContain(a.nodeId);
    expect(ids).not.toContain(c.nodeId);
    expect(ids).not.toContain(finished.id);
    expect(ids).not.toContain(rootId);
    expect(targets.some((t) => t.title === PROPOSALS_PARENT)).toBe(false);
    expect(await mergeTargets(otherMap, a.nodeId)).toMatchObject({ status: 404 });
  });

  it('"Merge into…" puts the duplicate check\'s matches first, with their reason', async () => {
    for (let i = 0; i < 5; i++) await nodeDb.createNode({ mapId, parentId: rootId, text: `Epic ${i}`, createdBy: owner, reportedBy: { kind: 'user', userId: owner } });
    const twin = await nodeDb.createNode({ mapId, parentId: rootId, text: 'Export the mindmap as PDF', createdBy: owner, reportedBy: { kind: 'user', userId: owner } });
    const a = ok(await propose(mapId, reader, { kind: 'addition', title: 'PDF export of the mindmap', description: 'So I can print it.' }));
    const targets = await mergeTargets(mapId, a.nodeId);
    if ('code' in targets) throw new Error(targets.message);
    expect(targets[0]).toMatchObject({ nodeId: twin.id, match: expect.stringMatching(/^Same words: /) });
    expect(targets.filter((t) => t.match)).toHaveLength(1);
    expect(targets.find((t) => t.title === 'Epic 0')?.match).toBeNull();
  });

  it('filing three proposals sends no push — they wait for the daily mail', async () => {
    for (const title of ['One', 'Two', 'Three']) ok(await propose(mapId, reader, { kind: 'addition', title }));
    const later = new Date(Date.now() + 2 * 60 * 60 * 1000);
    const out = await runApprovalNotifications(later);
    expect(out).toEqual({ pushed: 0, errors: [] });
    expect(sendPush).not.toHaveBeenCalled();
  });
});
