/**
 * db/setupSuggestions.ts on a real Postgres (#727): the rows behind setup
 * suggestions (#723). Pins what only SQL decides — listForUser skips
 * archived maps; upsertFound's conflict target is (user, map, key), so a
 * re-found suggestion refreshes its row and keeps Not now / Never; the
 * person filter for who may get suggestions.
 */
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type { Suggestion } from '@mindblown/core';

vi.mock('../connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());

import { db } from '../connection.js';
import { maps, setupSuggestions, users, workspaces } from '../schema.js';
import * as suggestionDb from '../setupSuggestions.js';
import { truncateAll } from '../../test/pgliteDb.js';

const sug = (mapId: string, over: Partial<Suggestion> = {}): Suggestion => ({
  key: 'mark-deployed',
  id: 'mark-deployed',
  mapId,
  audience: 'admin',
  message: '2 finished tickets wait for a deploy. Mark deployed?',
  actionLabel: 'Mark deployed',
  action: { kind: 'mark-deployed' },
  confirm: 'Mark this map deployed?',
  ...over,
});

let person: string;
let bot: string;
let live: string;
let archived: string;

beforeEach(async () => {
  await truncateAll(db);
  const [u] = await db.insert(users).values({ email: 'p@test.invalid', name: 'P' }).returning();
  const [b] = await db.insert(users).values({ email: 'bot@test.invalid', name: 'Bot', kind: 'fleet' }).returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: u.id }).returning();
  const [m1] = await db.insert(maps).values({ name: 'Shop', createdBy: u.id, workspaceId: w.id }).returning();
  const [m2] = await db.insert(maps).values({ name: 'Old', createdBy: u.id, workspaceId: w.id, archivedAt: new Date('2026-01-01') }).returning();
  person = u.id;
  bot = b.id;
  live = m1.id;
  archived = m2.id;
});

describe('setup_suggestions (PGlite)', () => {
  it('listForUser leaves out rows on archived maps, and names the map', async () => {
    await suggestionDb.upsertFound(person, sug(live));
    await suggestionDb.upsertFound(person, sug(archived));
    const rows = await suggestionDb.listForUser(person);
    expect(rows.map((r) => [r.mapId, r.mapName, r.key])).toEqual([[live, 'Shop', 'mark-deployed']]);
    expect(await suggestionDb.listForUser(person, archived)).toEqual([]);
    expect((await suggestionDb.listForUser(person, live))[0].suggestion).toEqual(sug(live));
  });

  it('upsertFound: one row per (user, map, key) — found again, it refreshes the text and holds, Never stays', async () => {
    await suggestionDb.upsertFound(person, sug(live));
    await suggestionDb.setHolds(person, live, 'mark-deployed', false);
    expect(await suggestionDb.setDismissal(person, live, 'mark-deployed', { never: true })).toBe(true);
    const again = sug(live, { message: '3 finished tickets wait for a deploy. Mark deployed?' });
    await suggestionDb.upsertFound(person, again);
    const rows = await db.select().from(setupSuggestions).where(eq(setupSuggestions.userId, person));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ holds: true, never: true, suggestion: again });
    // Another key on the same map is its own row.
    await suggestionDb.upsertFound(person, sug(live, { key: 'deploy-probe', id: 'deploy-probe' }));
    expect(await db.select().from(setupSuggestions)).toHaveLength(2);
  });

  it('listHolding lists only rows whose trigger held, with the suggestion id', async () => {
    await suggestionDb.upsertFound(person, sug(live));
    await suggestionDb.upsertFound(person, sug(live, { key: 'parked-question:n1', id: 'parked-question' }));
    await suggestionDb.setHolds(person, live, 'mark-deployed', false);
    expect(await suggestionDb.listHolding()).toEqual([{ userId: person, mapId: live, key: 'parked-question:n1', id: 'parked-question' }]);
  });

  it('isPerson / listPersonIds: fleet and service users are not people', async () => {
    expect(await suggestionDb.isPerson(person)).toBe(true);
    expect(await suggestionDb.isPerson(bot)).toBe(false);
    expect(await suggestionDb.isPerson('00000000-0000-4000-8000-00000000dead')).toBe(false);
    expect(await suggestionDb.listPersonIds()).toEqual([person]);
  });
});
