/**
 * A ticket set filed in steps (03.12.2026): create_node, then the children
 * and the dependencies a minute later. In between the fleet pulled the epic
 * (a childless leaf) and tickets whose dependencies did not exist yet.
 *
 *   - a leaf filed less than 2 minutes ago is not handed out, then is;
 *     ready_nodes lists it apart with the seconds left
 *   - a fleet-claimed leaf that gets its first child from someone else is
 *     released ("became a container") and a fleet worker's blocker on it
 *     goes; a person's stays. The claimer adding a child keeps its claim,
 *     and a session that is not a fleet worker keeps it whoever adds one.
 *   - a worker note written after the release (15.12.2026: the worker's
 *     write raced it) is refused on the container; a person's blocker is
 *     stored. update_node / PUT and flag_blocker alike.
 *
 * Real createNode / getNextTicket / readyNodes on PGlite; only the
 * websocket fan-out is stubbed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { and, eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () =>
  (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));

import { BLOCKED_TAG, JUST_FILED_GRACE_MS } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { users, workspaces, maps, nodes, changeEvents } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { createNode, getNode, releasedParentOf, updateNode, WorkerNoteOnContainerError } from '../../db/nodes.js';
import { flagBlocker } from '../flagBlocker.js';
import { getNextTicket, readyNodes } from '../orchestration.js';

const brief = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Build it.' }] }] };

async function seed() {
  const [user] = await db.insert(users).values({ email: 'a@example.com', name: 'A' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: user.id }).returning();
  const [map] = await db.insert(maps).values({ workspaceId: ws.id, name: 'M', createdBy: user.id, maxActiveClaims: 3 }).returning();
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: 'root', createdBy: user.id }).returning();
  const file = (parentId: string, text: string, creatorSession?: string) =>
    createNode(
      { mapId: map.id, parentId, text, createdBy: user.id, description: brief, reportedBy: { kind: 'user', userId: user.id } },
      undefined,
      { creatorSession },
    );
  return { map, root, file };
}

describe('just filed: the fleet waits 2 minutes (PGlite)', () => {
  beforeEach(async () => {
    await truncateAll(db);
  });

  it('a leaf from create_node is not handed out for 2 minutes, then is', async () => {
    const { map, root, file } = await seed();
    const t = await file(root.id, 'Onboarding 1');
    expect(t.approval?.state).toBe('approved');

    const first = await getNextTicket(map.id, 'host:worker-1:default');
    expect(first.granted).toBe(false);

    const ready = await readyNodes(map.id, { sprint: 'all' });
    expect(ready.ready).toEqual([]);
    expect(ready.justFiled).toHaveLength(1);
    expect(ready.justFiled![0]).toMatchObject({ id: t.id, text: 'Onboarding 1' });
    expect(ready.justFiled![0].pullableInSeconds).toBeGreaterThan(100);
    expect(ready.justFiled![0].pullableInSeconds).toBeLessThanOrEqual(120);

    const later = await readyNodes(map.id, { sprint: 'all', now: new Date(Date.now() + JUST_FILED_GRACE_MS) });
    expect(later.ready.map((n) => n.id)).toEqual([t.id]);
    expect(later.justFiled).toEqual([]);

    // Two minutes on, the pull grants it.
    await db.update(nodes).set({ createdAt: new Date(Date.now() - JUST_FILED_GRACE_MS) }).where(eq(nodes.id, t.id));
    const second = await getNextTicket(map.id, 'host:worker-1:default');
    expect(second.granted).toBe(true);
    expect(second.ticket?.id).toBe(t.id);
  });

  it('a fleet claim on a leaf that gets its first child from someone else is released and its fleet blocker cleared', async () => {
    const { map, root, file } = await seed();
    const epic = await file(root.id, 'Team onboarding');
    await updateNode(epic.id, {
      claimedBySession: 'host:slot2:fleet-worker',
      claimedAt: new Date(Date.now() - 60_000).toISOString(),
      blockedReason: 'Fleet worker host:slot2:fleet-worker: nothing to build yet',
      tags: [BLOCKED_TAG],
    });

    const child = await file(epic.id, 'Onboarding 2', 'laptop:claude-code-7');
    const after = (await getNode(epic.id))!;
    expect(after.claimedBySession).toBeNull();
    expect(after.claimedAt).toBeNull();
    expect(after.blockedReason).toBeNull();
    expect(after.tags).not.toContain(BLOCKED_TAG);
    expect(releasedParentOf(child)?.id).toBe(epic.id);

    const released = await db
      .select()
      .from(changeEvents)
      .where(and(eq(changeEvents.nodeId, epic.id), eq(changeEvents.eventType, 'node.released')));
    expect(released).toHaveLength(1);
    expect(released[0].newValue).toMatchObject({ session: 'host:slot2:fleet-worker', reason: 'container' });

    // A second child changes nothing more.
    const second = await file(epic.id, 'Onboarding 3');
    expect(releasedParentOf(second)).toBeNull();
    expect(map.id).toBe(after.mapId);
  });

  it('a blocker a person wrote stays; the claim still goes', async () => {
    const { root, file } = await seed();
    const epic = await file(root.id, 'Payments');
    await updateNode(epic.id, { claimedBySession: 'host:slot3:fleet-worker', claimedAt: new Date().toISOString(), blockedReason: 'Waiting on the bank contract' });

    await file(epic.id, 'Card form');
    const after = (await getNode(epic.id))!;
    expect(after.claimedBySession).toBeNull();
    expect(after.blockedReason).toBe('Waiting on the bank contract');
  });

  it('a fleet worker adding a child under its own claimed leaf keeps the claim', async () => {
    const { root, file } = await seed();
    const ticket = await file(root.id, 'Import CSV');
    const claimedAt = new Date(Date.now() - 60_000).toISOString();
    await updateNode(ticket.id, { claimedBySession: 'host:slot5:fleet-worker', claimedAt });

    const child = await file(ticket.id, 'Parse the header', 'host:slot5:fleet-worker');
    expect(releasedParentOf(child)).toBeNull();
    const after = (await getNode(ticket.id))!;
    expect(after.claimedBySession).toBe('host:slot5:fleet-worker');
    expect(after.claimedAt).toBe(claimedAt);
  });

  it('a session that is not a fleet worker keeps its claim when its ticket gets a child', async () => {
    const { root, file } = await seed();
    const ticket = await file(root.id, 'Export PDF');
    await updateNode(ticket.id, { claimedBySession: 'laptop:claude-code-42', claimedAt: new Date().toISOString() });

    // Its own breakdown (create_node under its own claim) …
    const own = await file(ticket.id, 'Page layout', 'laptop:claude-code-42');
    expect(releasedParentOf(own)).toBeNull();
    // … and a child someone else adds alike.
    const other = await file(ticket.id, 'Fonts');
    expect(releasedParentOf(other)).toBeNull();
    expect((await getNode(ticket.id))!.claimedBySession).toBe('laptop:claude-code-42');
  });

  it('an unclaimed leaf that gets a child is left alone', async () => {
    const { root, file } = await seed();
    const parent = await file(root.id, 'Reports');
    await updateNode(parent.id, { blockedReason: 'Fleet worker host:worker-4:default: CI failed on PR #9' });
    const child = await file(parent.id, 'CSV export');
    expect(releasedParentOf(child)).toBeNull();
    expect((await getNode(parent.id))!.blockedReason).toBe('Fleet worker host:worker-4:default: CI failed on PR #9');
  });

  it('a worker note written after the release does not come back on the container (15.12.2026)', async () => {
    const { map, root, file } = await seed();
    const session = 'gamora-loke:slot1:fleet-worker';
    const note = `Fleet worker ${session}: no CI reported on PR #734 … Merge it by hand.`;
    const ticket = await file(root.id, 'Ship the operator');
    await updateNode(ticket.id, { claimedBySession: session, claimedAt: new Date().toISOString(), blockedReason: note, tags: [BLOCKED_TAG] });

    await file(ticket.id, 'Audit action scripts');
    expect((await getNode(ticket.id))!.blockedReason).toBeNull();

    // The worker, still running, writes its note again: update_node / PUT …
    await expect(updateNode(ticket.id, { blockedReason: note, tagsAppend: [BLOCKED_TAG] })).rejects.toBeInstanceOf(WorkerNoteOnContainerError);
    // … and flag_blocker.
    await expect(flagBlocker(map.id, ticket.id, { reason: note }, null)).rejects.toBeInstanceOf(WorkerNoteOnContainerError);
    const after = (await getNode(ticket.id))!;
    expect(after.blockedReason).toBeNull();
    expect(after.tags).not.toContain(BLOCKED_TAG);

    // A person's blocker on the same container is stored.
    await updateNode(ticket.id, { blockedReason: 'Waiting on the LOKE contract' });
    expect((await getNode(ticket.id))!.blockedReason).toBe('Waiting on the LOKE contract');
    const flagged = await flagBlocker(map.id, ticket.id, { reason: 'Legal has to sign off first' }, null);
    expect(flagged.node.blockedReason).toBe('Legal has to sign off first');
  });

  it('a worker note still goes onto a leaf, and onto a container its worker holds the claim on', async () => {
    const { root, file } = await seed();
    const leaf = await file(root.id, 'Leaf');
    const note = 'Fleet worker host:slot1:fleet-worker: CI failed on PR #9';
    expect((await updateNode(leaf.id, { blockedReason: note }))!.blockedReason).toBe(note);

    const own = await file(root.id, 'Own breakdown');
    await updateNode(own.id, { claimedBySession: 'host:slot1:fleet-worker', claimedAt: new Date().toISOString() });
    await file(own.id, 'Part 1', 'host:slot1:fleet-worker');
    expect((await updateNode(own.id, { blockedReason: note }))!.blockedReason).toBe(note);
  });
});
