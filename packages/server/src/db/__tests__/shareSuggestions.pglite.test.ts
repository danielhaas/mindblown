/**
 * Share suggestions (#847): the people on the maps the inviter
 * administers — never a map where they are only a member — minus the
 * inviter, those already on the map, and fleet service users.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());

import { db } from '../connection.js';
import { users, workspaces, maps } from '../schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { setPermission, shareSuggestions } from '../permissions.js';

const person = async (name: string, kind = 'person') =>
  (await db.insert(users).values({ email: `${name.toLowerCase()}@example.com`, name, kind }).returning())[0];

beforeEach(async () => {
  await truncateAll(db);
});

describe('shareSuggestions', () => {
  it('offers people from maps the inviter administers, not from maps they only belong to', async () => {
    const dan = await person('Dan');
    const maren = await person('Maren');
    const joe = await person('Joe');
    const eve = await person('Eve');
    const ole = await person('Ole');
    const fleet = await person('Fleet', 'fleet');
    const secret = await person('Secret');
    const [ws] = await db.insert(workspaces).values({ name: 'W', slug: `w-${Math.random()}`, ownerId: dan.id }).returning();
    const mk = async (name: string, createdBy: string) => (await db.insert(maps).values({ workspaceId: ws.id, name, createdBy }).returning())[0];
    const sonar = await mk('Sonarpipe', dan.id); // Dan created it
    const shared = await mk('Shared', ole.id); // Dan is admin there
    const foreign = await mk('Foreign', eve.id); // Dan only edits there
    const fresh = await mk('New map', dan.id);
    await setPermission(sonar.id, maren.id, 'edit');
    await setPermission(sonar.id, fleet.id, 'edit');
    await setPermission(shared.id, dan.id, 'admin');
    await setPermission(shared.id, joe.id, 'view');
    await setPermission(foreign.id, dan.id, 'edit');
    await setPermission(foreign.id, secret.id, 'view');

    expect(await shareSuggestions(fresh.id, dan.id)).toEqual([
      { userId: joe.id, name: 'Joe', email: 'joe@example.com', fromMap: 'Shared' },
      { userId: maren.id, name: 'Maren', email: 'maren@example.com', fromMap: 'Sonarpipe' },
      { userId: ole.id, name: 'Ole', email: 'ole@example.com', fromMap: 'Shared' },
    ]);

    // Already on the map: no longer offered.
    await setPermission(fresh.id, maren.id, 'view');
    expect((await shareSuggestions(fresh.id, dan.id)).map((p) => p.name)).toEqual(['Joe', 'Ole']);
  });
});
