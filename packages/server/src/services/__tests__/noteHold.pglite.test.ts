/**
 * A PR on hold for a note to the agent (core noteHold.ts), end to end on
 * PGlite: real comments, nodes, approvals and change events; the forge is a
 * double behind the real GitHub client. On 10.12 a person merged #835 from
 * Slack one minute after the review's fixes went to the fleet as a note —
 * every person's merge path now holds the PR until the fleet's new commit:
 *
 *   mergePr (REST, MCP merge_pr, the Slack dialog's Merge) refuses NOTE_PENDING
 *   merge when CI passes: no approval while on hold; a note lapses a standing one
 *   prSummary / prsWaiting / the Slack PR DM: waiting on the fleet's fixes, no Merge
 *   withdrawing the note ends the hold (recorded in the ticket's history)
 *   a merge while a note was not picked up → the follow-up ask to its author
 *     (only a note written after the ticket's claim — older ones no worker reads)
 *   a note picked up 6 h ago with no push since → its author is asked, once
 *   the sweep and mergePr read the head's push time alike; a person's PR is not held
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { and, eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () =>
  (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
vi.mock('../../lib/githubContext.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/githubContext.js')>()),
  getGitHubContextForMap: vi.fn(),
}));

import { createForgeClient, type ForgeFetch } from '@mindblown/integrations';
import { NOTE_HOLD_WAIT, missedNoteAskId, prSlackItems, stuckNoteAskId, type LinkedPrState } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { users, workspaces, maps, nodes, fleets, changeEvents, comments, prMergeApprovals } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import * as commentDb from '../../db/comments.js';
import * as approvalDb from '../../db/prMergeApprovals.js';
import { recordPrMerged } from '../../db/events.js';
import { getGitHubContextForMap } from '../../lib/githubContext.js';
import { mergePr, prSummary, prsWaiting } from '../prMerge.js';
import { lapseForNote, runMergeApprovals } from '../prMergeApprovals.js';
import { ackFleetNote, listCommentsForAgent, withdrawFleetNote } from '../comments.js';
import { derivedAskRows, answerDerivedAsk } from '../derivedAsks.js';
import { resolveFleetAnswer } from '../asksInbox.js';
import { runStuckNoteChecks } from '../stuckNotes.js';

const SHA = '0cd8f910799de3b216d420a490c541cf575b18f6';
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

function prWire(over: Record<string, unknown> = {}) {
  return {
    number: 12, title: 'Dark mode', body: 'Closes #5', state: 'open', merged: false, draft: false,
    html_url: 'https://github.com/o/r/pull/12', user: { login: 'fleet-bot' },
    base: { ref: 'main' }, head: { ref: 'fleet/dark', sha: SHA }, mergeable: true,
    additions: 12, deletions: 2, changed_files: 2, merge_commit_sha: null, merged_at: null, created_at: 'x', updated_at: 'x',
    ...over,
  };
}

/** GitHub with PR #12 on o/r; `commitAt` = the head commit's date. */
function github(opts: { commitAt: string; ci?: 'success' | 'pending'; branch?: string }) {
  let merged = false;
  const calls: string[] = [];
  const head = { ref: opts.branch ?? 'fleet/dark', sha: SHA };
  const routes: Record<string, () => { status: number; body?: unknown }> = {
    'GET /repos/o/r/pulls/12': () => ({ status: 200, body: merged ? prWire({ state: 'closed', merged: true, merge_commit_sha: 'm1', head }) : prWire({ head }) }),
    'GET /repos/o/r/pulls/12/files': () => ({ status: 200, body: [{ filename: 'a.ts', additions: 2, deletions: 1 }] }),
    [`GET /repos/o/r/commits/${SHA}`]: () => ({ status: 200, body: { sha: SHA, commit: { committer: { date: opts.commitAt } } } }),
    [`GET /repos/o/r/commits/${SHA}/check-runs`]: () => ({
      status: 200,
      body: { check_runs: [opts.ci === 'pending' ? { name: 'test', status: 'in_progress', conclusion: null } : { name: 'test', status: 'completed', conclusion: 'success' }] },
    }),
    [`GET /repos/o/r/commits/${SHA}/status`]: () => ({ status: 200, body: { statuses: [] } }),
    [`GET /repos/o/r/compare/main...${SHA}`]: () => ({ status: 200, body: { behind_by: 0 } }),
    'GET /repos/o/r': () => ({ status: 200, body: { default_branch: 'main' } }),
    'PUT /repos/o/r/pulls/12/merge': () => {
      merged = true;
      return { status: 200, body: { merged: true, sha: 'm1' } };
    },
  };
  const base = 'https://api.github.com';
  const fetchImpl: ForgeFetch = async (url, init) => {
    const path = url.slice(base.length).split('?')[0];
    calls.push(`${init.method} ${path}`);
    const h = routes[`${init.method} ${path}`];
    const res = h ? h() : { status: 404, body: { message: 'not found' } };
    const text = res.body === undefined ? '' : JSON.stringify(res.body);
    return { status: res.status, ok: res.status >= 200 && res.status < 300, headers: { get: () => null }, json: async () => JSON.parse(text || 'null'), text: async () => text };
  };
  const forge = createForgeClient({ kind: 'github', token: 't' }, fetchImpl);
  vi.mocked(getGitHubContextForMap).mockResolvedValue({ owner: 'o', repo: 'r', token: 't', forge });
  return calls;
}

const snapshot = (over: Partial<LinkedPrState> = {}): LinkedPrState => ({
  number: 12, repo: 'o/r', url: 'https://github.com/o/r/pull/12', head: 'fleet/dark', base: 'main', author: 'fleet-bot',
  draft: false, state: 'open', mergeable: true, changedFiles: ['a.ts'], reviews: [],
  checks: { state: 'success', failures: [] }, headSha: SHA, lastSyncedAt: new Date().toISOString(), ...over,
});

async function seed() {
  const [owner] = await db.insert(users).values({ email: 'dan@example.com', name: 'Dan' }).returning();
  const [fleetUser] = await db.insert(users).values({ email: 'fleet-x@fleets.invalid', name: 'Fleet: x', kind: 'fleet' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: 'W', slug: `w-${Math.random()}`, ownerId: owner.id }).returning();
  const [fleet] = await db.insert(fleets).values({ name: 'F', ownerId: owner.id, serviceUserId: fleetUser.id }).returning();
  const [map] = await db.insert(maps).values({ workspaceId: ws.id, name: 'Navy App', createdBy: owner.id, fleetId: fleet.id }).returning();
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: 'root', createdBy: owner.id }).returning();
  const [n] = await db
    .insert(nodes)
    .values({
      mapId: map.id, parentId: root.id, text: 'Dark mode', createdBy: owner.id, status: 'in_progress', percentComplete: 80,
      externalLinks: [{ provider: 'github', externalId: 'o/r#5', url: 'https://github.com/o/r/issues/5', syncEnabled: true, lastSyncedAt: null }],
      linkedPr: snapshot(),
    })
    .returning();
  return { owner, map, node: n };
}

/** The review's fixes, sent to the fleet as a note to the agent. */
async function note(s: Awaited<ReturnType<typeof seed>>, at = new Date()) {
  return commentDb.createComment({ nodeId: s.node.id, userId: s.owner.id, text: 'Fix the review findings', kind: 'fleet-note', at });
}

const HOLD = /^Changes were requested from the fleet \(note by Dan, \d{4}-\d\d-\d\d \d\d:\d\d UTC\) — wait for its new commit, or withdraw the note \(on the ticket card, or here\)$/;

describe('the merge hold for a note to the agent (PGlite)', () => {
  beforeEach(async () => {
    await truncateAll(db);
    vi.mocked(getGitHubContextForMap).mockReset();
  });

  it('mergePr refuses NOTE_PENDING while the note is newer than the head commit — nothing merged', async () => {
    const s = await seed();
    await note(s);
    const calls = github({ commitAt: ago(60) });
    const out = await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA });
    expect(out).toMatchObject({ merged: false, code: 'NOTE_PENDING' });
    expect((out as { message: string }).message).toMatch(HOLD);
    expect(calls).not.toContain('PUT /repos/o/r/pulls/12/merge');
  });

  it("a commit pushed after the note ends the hold: the fleet's new head merges", async () => {
    const s = await seed();
    await note(s, new Date(Date.now() - 30 * 60_000));
    github({ commitAt: ago(5) });
    expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA })).toMatchObject({ merged: true });
  });

  it("the mirror's push time after the note settles it without asking the forge for the commit", async () => {
    const s = await seed();
    await note(s, new Date(Date.now() - 30 * 60_000));
    await db.update(nodes).set({ linkedPr: snapshot({ headSince: ago(5) }) }).where(eq(nodes.id, s.node.id));
    const calls = github({ commitAt: ago(60) });
    expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA })).toMatchObject({ merged: true });
    expect(calls).not.toContain(`GET /repos/o/r/commits/${SHA}`);
  });

  it('merge when CI passes: no approval while on hold', async () => {
    const s = await seed();
    await note(s);
    github({ commitAt: ago(60), ci: 'pending' });
    const out = await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true });
    expect(out).toMatchObject({ merged: false, code: 'NOTE_PENDING' });
    expect(await db.select().from(prMergeApprovals)).toHaveLength(0);
  });

  it('merge when CI passes: a standing approval lapses when a note arrives', async () => {
    const s = await seed();
    github({ commitAt: ago(60), ci: 'pending' });
    expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true })).toMatchObject({ approved: true });
    expect(await db.select().from(prMergeApprovals)).toHaveLength(1);
    const c = await note(s);
    expect(await lapseForNote(s.node.id, { userId: s.owner.id, at: c.createdAt.toISOString() })).toBe(1);
    expect(await approvalDb.approvalsOfNode(s.node.id)).toHaveLength(0);
  });

  it('merge when CI passes: the sweep lets an approval lapse on hold, never merges it', async () => {
    const s = await seed();
    github({ commitAt: ago(60), ci: 'pending' });
    expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true })).toMatchObject({ approved: true });
    await note(s);
    const calls = github({ commitAt: ago(60), ci: 'success' });
    const [out] = await runMergeApprovals();
    expect(out).toMatchObject({ outcome: 'lapsed' });
    expect((out as { reason: string }).reason).toMatch(/^changes were requested from the fleet \(note by Dan/);
    expect(calls).not.toContain('PUT /repos/o/r/pulls/12/merge');
  });

  it("prSummary and prsWaiting: waiting on the fleet's fixes, not on a person — the Slack DM has no Merge", async () => {
    const s = await seed();
    await note(s);
    github({ commitAt: ago(60) });
    const summary = await prSummary(s.map.id, s.node.id);
    expect(summary).toMatchObject({ waits: NOTE_HOLD_WAIT, hold: { code: 'NOTE_PENDING' } });

    const waiting = await prsWaiting(s.owner.id, { mapId: s.map.id });
    if ('status' in waiting) throw new Error(waiting.message);
    expect(waiting.items).toHaveLength(1);
    expect(waiting.items[0]).toMatchObject({ number: 12, waits: NOTE_HOLD_WAIT, hold: { code: 'NOTE_PENDING' } });
    const [dm] = prSlackItems(waiting.items, new Map([[s.map.id, 'Navy App']]), 'https://mb');
    expect(dm.mergeable).toBe(false);
    expect(dm.conflict).toBeUndefined();
    expect(dm.held).toBe(true); // a Review… button: the dialog offers Withdraw note
    expect(dm.question).toContain(NOTE_HOLD_WAIT);
    expect(dm.detail).toMatch(/Changes were requested from the fleet/);
  });

  it('once the new head is pushed (and CI is green) the normal "waits on you" item comes back', async () => {
    const s = await seed();
    await note(s, new Date(Date.now() - 30 * 60_000));
    github({ commitAt: ago(5) });
    const waiting = await prsWaiting(s.owner.id, { mapId: s.map.id });
    if ('status' in waiting) throw new Error(waiting.message);
    expect(waiting.items[0]).toMatchObject({ waits: 'Needs a human merge' });
    expect(waiting.items[0].hold).toBeUndefined();
    expect(prSlackItems(waiting.items, new Map([[s.map.id, 'Navy App']]), 'https://mb')[0].mergeable).toBe(true);
  });

  it("withdrawing the note ends the hold, is in the ticket's history, and the agent no longer gets it", async () => {
    const s = await seed();
    const c = await note(s);
    github({ commitAt: ago(60) });
    expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA })).toMatchObject({ code: 'NOTE_PENDING' });

    const w = await withdrawFleetNote(s.map.id, s.node.id, c.id, s.owner.id);
    expect(w).toMatchObject({ id: c.id, withdrawnBy: s.owner.id });
    const history = await db.select().from(changeEvents).where(and(eq(changeEvents.nodeId, s.node.id), eq(changeEvents.fieldName, 'noteToAgent')));
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ userId: s.owner.id, oldValue: 'Fix the review findings', newValue: 'withdrawn' });
    expect(await listCommentsForAgent(s.map.id, s.node.id, { kind: 'fleet-note' })).toHaveLength(0);

    expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA })).toMatchObject({ merged: true });
  });

  it('withdraw: only a note to the agent on this ticket', async () => {
    const s = await seed();
    const plain = await commentDb.createComment({ nodeId: s.node.id, userId: s.owner.id, text: 'hi' });
    expect(await withdrawFleetNote(s.map.id, s.node.id, plain.id, s.owner.id)).toMatchObject({ status: 409, code: 'NOT_A_FLEET_NOTE' });
    expect(await withdrawFleetNote(s.map.id, s.node.id, '00000000-0000-0000-0000-000000000000', s.owner.id)).toMatchObject({ status: 404 });
  });

  it('a merge while a note was not picked up asks its author for a follow-up; answering closes it', async () => {
    const s = await seed();
    const c = await note(s);
    // The forge merged it directly (the hold can't stop that): the webhook flow records the merge on the ticket.
    await recordPrMerged(s.map.id, s.node.id, null, { prNumber: 12, repo: 'o/r', url: null, mergeCommitSha: 'm1', externalId: 'o/r#5', alreadyDone: false });
    const [row] = await db.select().from(comments).where(eq(comments.id, c.id));
    expect(row.missedByPr).toBe(12);

    const asks = (await derivedAskRows([s.map.id])).filter((r) => r.ask.id === missedNoteAskId(c.id));
    expect(asks).toHaveLength(1);
    expect(asks[0].ask.question).toMatch(/^PR #12 merged before the fleet saw your note — check whether it still needs a follow-up/);
    expect(asks[0].ask.answerer).toBe('Dan');
    expect(asks[0].ask.unblocks.node_id).toBe(s.node.id);
    // Slack and the fleet route find the row by its id.
    const fleetId = (await db.select().from(maps))[0].fleetId!;
    expect(await resolveFleetAnswer(s.owner.id, fleetId, missedNoteAskId(c.id), s.map.id)).toEqual({ fleetId, mapId: s.map.id, askId: missedNoteAskId(c.id) });

    await answerDerivedAsk({ fleetId: (await db.select().from(maps))[0].fleetId!, mapId: s.map.id, askId: missedNoteAskId(c.id) }, { action: 'answered', decision: 'Filed a follow-up', by: 'Dan' }, s.owner.id);
    const { openDerivedAsks } = await import('../derivedAsks.js');
    const open = await openDerivedAsks({ fleetId: (await db.select().from(maps))[0].fleetId!, mapId: s.map.id }, [s.map.id]);
    expect(open.some((r) => r.ask.id === missedNoteAskId(c.id))).toBe(false);
  });

  it('a note the worker picked up, or a withdrawn one, is not flagged by a merge', async () => {
    const s = await seed();
    const picked = await note(s);
    await commentDb.markCommentDelivered(picked.id, new Date());
    const gone = await note(s);
    await commentDb.withdrawComment(gone.id, s.owner.id);
    await recordPrMerged(s.map.id, s.node.id, null, { prNumber: 12, repo: 'o/r', url: null, mergeCommitSha: 'm1', externalId: 'o/r#5', alreadyDone: false });
    const rows = await db.select().from(comments).where(eq(comments.nodeId, s.node.id));
    expect(rows.every((r) => r.missedByPr === null)).toBe(true);
  });

  it("the sweep and mergePr judge the hold alike: the mirror's push time after the note, though the commit is older", async () => {
    const s = await seed();
    github({ commitAt: ago(90), ci: 'pending' });
    expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true })).toMatchObject({ approved: true });
    // The note came after the approval but before the fix's push (its commit dates from before the note).
    await note(s, new Date(Date.now() - 30 * 60_000));
    await db.update(nodes).set({ linkedPr: snapshot({ headSince: ago(5) }) }).where(eq(nodes.id, s.node.id));
    const calls = github({ commitAt: ago(90), ci: 'success' });
    const [out] = await runMergeApprovals();
    expect(out).toMatchObject({ outcome: 'merged' });
    expect(calls).toContain('PUT /repos/o/r/pulls/12/merge');
  });

  it('a push already under way when the worker took the note does not end the hold — in mergePr and the sweep alike', async () => {
    const s = await seed();
    github({ commitAt: ago(90), ci: 'pending' });
    expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true })).toMatchObject({ approved: true });
    const c = await note(s, new Date(Date.now() - 30 * 60_000));
    await db.update(nodes).set({ linkedPr: snapshot({ headSince: ago(20) }) }).where(eq(nodes.id, s.node.id)); // pushed after the note was written…
    await commentDb.markCommentDelivered(c.id, new Date(Date.now() - 10 * 60_000)); // …but before the worker took it
    const calls = github({ commitAt: ago(2), ci: 'success' }); // a commit date never beats the known push time
    expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA })).toMatchObject({ code: 'NOTE_PENDING' });
    const [out] = await runMergeApprovals();
    expect(out).toMatchObject({ outcome: 'lapsed' });
    expect(calls).not.toContain('PUT /repos/o/r/pulls/12/merge');
  });

  it("a person's PR (not a fleet/ branch) is never fixed by the fleet: a note does not hold it", async () => {
    const s = await seed();
    await db.update(nodes).set({ linkedPr: snapshot({ head: 'dan/dark-by-hand' }) }).where(eq(nodes.id, s.node.id));
    await note(s);
    github({ commitAt: ago(60), branch: 'dan/dark-by-hand' });
    expect(await prSummary(s.map.id, s.node.id)).toMatchObject({ hold: null, waits: 'Needs a human merge' });
    const waiting = await prsWaiting(s.owner.id, { mapId: s.map.id });
    if ('status' in waiting) throw new Error(waiting.message);
    expect(waiting.items[0].hold).toBeUndefined();
    expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA })).toMatchObject({ merged: true });
  });

  it('a note picked up 6 h ago with no push since: its author is asked once — gone after a push', async () => {
    const s = await seed();
    const c = await note(s, new Date(Date.now() - 8 * 3600_000));
    await commentDb.markCommentDelivered(c.id, new Date(Date.now() - 7 * 3600_000));
    await db.update(nodes).set({ linkedPr: snapshot({ headSince: ago(9 * 60) }) }).where(eq(nodes.id, s.node.id));
    github({ commitAt: ago(9 * 60) });

    expect(await runStuckNoteChecks()).toEqual({ checked: 1, stuck: 1 });
    expect(await runStuckNoteChecks()).toEqual({ checked: 1, stuck: 0 }); // once per note
    const asks = (await derivedAskRows([s.map.id])).filter((r) => r.ask.id === stuckNoteAskId(c.id));
    expect(asks).toHaveLength(1);
    expect(asks[0].ask.question).toMatch(/^The fleet took your note on PR #12 but pushed nothing — withdraw it to merge, or send another note/);
    expect(asks[0].ask.answerer).toBe('Dan');

    // The fleet pushes after all: the hold ends, and so does the ask.
    await db.update(nodes).set({ linkedPr: snapshot({ headSince: ago(1) }) }).where(eq(nodes.id, s.node.id));
    await runStuckNoteChecks();
    expect((await derivedAskRows([s.map.id])).some((r) => r.ask.id === stuckNoteAskId(c.id))).toBe(false);
  });

  it('a note picked up less than 6 h ago is not asked about yet', async () => {
    const s = await seed();
    const c = await note(s, new Date(Date.now() - 3 * 3600_000));
    await commentDb.markCommentDelivered(c.id, new Date(Date.now() - 2 * 3600_000));
    github({ commitAt: ago(4 * 60) });
    expect(await runStuckNoteChecks()).toEqual({ checked: 0, stuck: 0 });
  });

  it('the safety net ignores a note written before the claim (older than the merged head): no worker reads it', async () => {
    const s = await seed();
    const before = await note(s, new Date(Date.now() - 60 * 60_000));
    await db.insert(changeEvents).values({ mapId: s.map.id, nodeId: s.node.id, eventType: 'node.claimed', createdAt: new Date(Date.now() - 50 * 60_000) });
    const after = await note(s, new Date(Date.now() - 5 * 60_000));
    await recordPrMerged(s.map.id, s.node.id, null, { prNumber: 12, repo: 'o/r', url: null, mergeCommitSha: 'm1', externalId: 'o/r#5', alreadyDone: false });
    const rows = new Map((await db.select().from(comments).where(eq(comments.nodeId, s.node.id))).map((r) => [r.id, r.missedByPr]));
    expect(rows.get(before.id)).toBeNull();
    expect(rows.get(after.id)).toBe(12);
  });

  it("a late webhook's push time of another commit doesn't end the hold: the forge head's commit date decides", async () => {
    const s = await seed();
    await note(s, new Date(Date.now() - 30 * 60_000));
    // The mirror's push time is after the note, but it is of an older commit, not the PR's head now.
    await db.update(nodes).set({ linkedPr: snapshot({ headSince: ago(5), headSha: '1111111111111111111111111111111111111111' }) }).where(eq(nodes.id, s.node.id));
    const calls = github({ commitAt: ago(60) });
    expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA })).toMatchObject({ code: 'NOTE_PENDING' });
    expect(calls).toContain(`GET /repos/o/r/commits/${SHA}`);
    expect(calls).not.toContain('PUT /repos/o/r/pulls/12/merge');
  });

  it('a pickup time reported before the note was written is kept at the writing: the hold does not open early', async () => {
    const s = await seed();
    const c = await note(s, new Date(Date.now() - 30 * 60_000));
    await db.update(nodes).set({ linkedPr: snapshot({ headSince: ago(35) }) }).where(eq(nodes.id, s.node.id)); // pushed before the note
    const acked = await ackFleetNote(s.node.id, c.id, ago(40)); // a worker clock running behind
    expect((acked as { deliveredAt: Date }).deliveredAt.getTime()).toBe(c.createdAt.getTime());
    github({ commitAt: ago(35) });
    expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA })).toMatchObject({ code: 'NOTE_PENDING' });
  });

  it('a pickup time reported in the future is kept at now', async () => {
    const s = await seed();
    const c = await note(s, new Date(Date.now() - 30 * 60_000));
    const acked = await ackFleetNote(s.node.id, c.id, new Date(Date.now() + 3600_000).toISOString());
    expect((acked as { deliveredAt: Date }).deliveredAt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('a stuck ask whose pickup is older than the look-back still clears once the PR gets a push', async () => {
    const s = await seed();
    const c = await note(s, new Date(Date.now() - 16 * 24 * 3600_000));
    await commentDb.markCommentDelivered(c.id, new Date(Date.now() - 15 * 24 * 3600_000));
    await commentDb.setNoteStuck(c.id, 12);
    await db.update(nodes).set({ linkedPr: snapshot({ headSince: ago(1) }) }).where(eq(nodes.id, s.node.id));
    github({ commitAt: ago(1) });
    expect(await runStuckNoteChecks()).toEqual({ checked: 1, stuck: 0 });
    const [row] = await db.select().from(comments).where(eq(comments.id, c.id));
    expect(row.stuckOnPr).toBeNull();
    expect((await derivedAskRows([s.map.id])).some((r) => r.ask.id === stuckNoteAskId(c.id))).toBe(false);
  });

  it("a done ticket's held PR: the sweep still asks the note's author", async () => {
    const s = await seed();
    await db.update(nodes).set({ status: 'done' }).where(eq(nodes.id, s.node.id));
    const c = await note(s, new Date(Date.now() - 8 * 3600_000));
    await commentDb.markCommentDelivered(c.id, new Date(Date.now() - 7 * 3600_000));
    await db.update(nodes).set({ linkedPr: snapshot({ headSince: ago(9 * 60) }) }).where(eq(nodes.id, s.node.id));
    github({ commitAt: ago(9 * 60) });
    expect(await runStuckNoteChecks()).toEqual({ checked: 1, stuck: 1 });
    expect((await derivedAskRows([s.map.id])).some((r) => r.ask.id === stuckNoteAskId(c.id))).toBe(true);
  });

  it("the safety net catches a note from an earlier claim the re-claimed worker never read", async () => {
    const s = await seed();
    await db.insert(changeEvents).values({ mapId: s.map.id, nodeId: s.node.id, eventType: 'node.claimed', createdAt: new Date(Date.now() - 120 * 60_000) });
    const claim1 = await note(s, new Date(Date.now() - 90 * 60_000)); // the worker died before it took it
    await db.insert(changeEvents).values({ mapId: s.map.id, nodeId: s.node.id, eventType: 'node.claimed', createdAt: new Date(Date.now() - 60 * 60_000) });
    await recordPrMerged(s.map.id, s.node.id, null, { prNumber: 12, repo: 'o/r', url: null, mergeCommitSha: 'm1', externalId: 'o/r#5', alreadyDone: false });
    const [row] = await db.select().from(comments).where(eq(comments.id, claim1.id));
    expect(row.missedByPr).toBe(12);
  });

  it("the safety net ignores a note from before the ticket's previous merge", async () => {
    const s = await seed();
    const old = await note(s, new Date(Date.now() - 200 * 60_000));
    await db.insert(changeEvents).values({ mapId: s.map.id, nodeId: s.node.id, eventType: 'node.pr_merged', newValue: { prNumber: 7 }, createdAt: new Date(Date.now() - 150 * 60_000) });
    const fresh = await note(s, new Date(Date.now() - 100 * 60_000)); // no claim since the previous merge: notes since that merge
    await recordPrMerged(s.map.id, s.node.id, null, { prNumber: 12, repo: 'o/r', url: null, mergeCommitSha: 'm1', externalId: 'o/r#5', alreadyDone: false });
    const rows = new Map((await db.select().from(comments).where(eq(comments.nodeId, s.node.id))).map((r) => [r.id, r.missedByPr]));
    expect(rows.get(old.id)).toBeNull();
    expect(rows.get(fresh.id)).toBe(12);
  });
});
