/**
 * Onboarding 1/6: an invite's role label lands on the membership — straight
 * away for an existing user, on sign-up for a pending invite — with who
 * invited them; the one-line welcome shows until dismissed, once per
 * person per map. The role label never changes access.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());

import { db } from '../connection.js';
import { users, workspaces, maps } from '../schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { createPendingInvite, getMyAccess, markWelcomeSeen, resolvePendingInvites, setPermission, listPermissions, setIdeaGiver } from '../permissions.js';
import { listPeople } from '../people.js';

async function seed() {
  const [dan] = await db.insert(users).values({ email: 'dan@example.com', name: 'Dan' }).returning();
  const [anna] = await db.insert(users).values({ email: 'anna@example.com', name: 'Anna' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: 'W', slug: `w-${Math.random()}`, ownerId: dan.id }).returning();
  const [map] = await db.insert(maps).values({ workspaceId: ws.id, name: 'Navy', createdBy: dan.id }).returning();
  return { dan, anna, map };
}

beforeEach(async () => {
  await truncateAll(db);
});

describe('invite membership', () => {
  it('an existing user: role label and inviter on the membership, welcome until dismissed', async () => {
    const { dan, anna, map } = await seed();
    const res = await setPermission(map.id, anna.id, 'view', { roleLabel: 'Contributor', invitedBy: dan.id });
    expect(res).toMatchObject({ permission: 'view', roleLabel: 'Contributor' });

    expect(await getMyAccess(map.id, anna.id)).toEqual({ permission: 'view', roleLabel: 'Contributor', invitedByName: 'Dan', welcome: true, ideaGiver: false });
    expect((await listPermissions(map.id))[0]).toMatchObject({ roleLabel: 'Contributor', permission: 'view' });

    await markWelcomeSeen(map.id, anna.id);
    expect((await getMyAccess(map.id, anna.id)).welcome).toBe(false);

    // A later level change keeps the label and the dismissal.
    await setPermission(map.id, anna.id, 'edit');
    expect(await getMyAccess(map.id, anna.id)).toEqual({ permission: 'edit', roleLabel: 'Contributor', invitedByName: 'Dan', welcome: false, ideaGiver: false });
  });

  it('a pending invite carries the role label and inviter onto the membership at sign-up', async () => {
    const { dan, map } = await seed();
    await createPendingInvite(map.id, 'Neo@Example.com', 'view', dan.id, 'Reviewer');
    const [neo] = await db.insert(users).values({ email: 'neo@example.com', name: 'Neo' }).returning();
    expect(await resolvePendingInvites('neo@example.com', neo.id)).toBe(1);
    expect(await getMyAccess(map.id, neo.id)).toEqual({ permission: 'view', roleLabel: 'Reviewer', invitedByName: 'Dan', welcome: true, ideaGiver: false });
  });

  it('no welcome for the creator or for members nobody invited', async () => {
    const { dan, anna, map } = await seed();
    expect(await getMyAccess(map.id, dan.id)).toEqual({ permission: 'admin', roleLabel: null, invitedByName: null, welcome: false, ideaGiver: false });
    await setPermission(map.id, anna.id, 'edit');
    expect((await getMyAccess(map.id, anna.id)).welcome).toBe(false);
  });

  it('My page 1/7: the idea-giver flag round-trips on a membership and leaves access alone', async () => {
    const { anna, map } = await seed();
    expect(await setIdeaGiver(map.id, anna.id, true)).toBeNull(); // not a member yet
    await setPermission(map.id, anna.id, 'view');
    expect(await setIdeaGiver(map.id, anna.id, true)).toEqual({ mapId: map.id, userId: anna.id, ideaGiver: true });
    expect(await getMyAccess(map.id, anna.id)).toMatchObject({ permission: 'view', ideaGiver: true });
    expect((await listPermissions(map.id)).find((p) => p.userId === anna.id)?.ideaGiver).toBe(true);
    expect((await listPeople(map.id)).find((p) => p.userId === anna.id)?.ideaGiver).toBe(true);
    // A level change keeps the flag.
    await setPermission(map.id, anna.id, 'edit');
    expect(await getMyAccess(map.id, anna.id)).toMatchObject({ permission: 'edit', ideaGiver: true });
    await setIdeaGiver(map.id, anna.id, false);
    expect((await getMyAccess(map.id, anna.id)).ideaGiver).toBe(false);
  });
});
