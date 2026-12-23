/**
 * An admin viewing as someone hears a map's live updates, but the person must
 * not appear present and nothing the admin's tab sends reaches the others.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';

vi.mock('../db/connection.js', async () => (await import('../test/pgliteDb.js')).pgliteConnection());

import { db } from '../db/connection.js';
import { users } from '../db/schema.js';
import { truncateAll } from '../test/pgliteDb.js';
import { signToken, signViewAsToken } from '../auth.js';
import { broadcast, connectedUserIds, registerWebSocket } from '../ws.js';

const MAP = '11111111-1111-4111-8111-111111111111';
let app: FastifyInstance;

beforeEach(async () => {
  await truncateAll(db);
  app = Fastify({ logger: false });
  await app.register(websocket);
  await registerWebSocket(app);
  await app.ready();
});
afterEach(() => app.close());

async function join(token: string) {
  const heard: { type: string }[] = [];
  const ws = await app.injectWS(`/ws/maps/${MAP}?token=${token}`, {}, {
    onInit: (s) => void s.on('message', (d: unknown) => heard.push(JSON.parse(String(d)))),
  });
  return { ws, heard };
}

describe('view as on the map socket', () => {
  it('listens without being present, and sends nothing', async () => {
    const [ada] = await db.insert(users).values({ name: 'Ada', email: 'ada@example.com', isAdmin: true }).returning();
    const [mia] = await db.insert(users).values({ name: 'Mia', email: 'mia@example.com' }).returning();
    const [anna] = await db.insert(users).values({ name: 'Anna', email: 'anna@example.com' }).returning();

    const other = await join(signToken({ userId: anna.id, email: anna.email }));
    await vi.waitFor(() => expect(connectedUserIds(MAP)).toEqual([anna.id]));
    const viewer = await join(signViewAsToken({ userId: mia.id, impersonatedBy: ada.id }));

    // Joined once it hears a broadcast.
    await vi.waitFor(() => {
      broadcast(MAP, { type: 'probe' });
      expect(viewer.heard.some((m) => m.type === 'probe')).toBe(true);
    });
    viewer.ws.send(JSON.stringify({ type: 'cursor', x: 1, y: 2 }));
    viewer.ws.send(JSON.stringify({ type: 'anything' }));
    // A real client's message goes through after them, so theirs would have shown by now.
    other.ws.send(JSON.stringify({ type: 'cursor', x: 3, y: 4 }));
    await vi.waitFor(() => expect(viewer.heard.some((m) => m.type === 'cursor')).toBe(true));
    await new Promise((r) => setTimeout(r, 50));

    expect(connectedUserIds(MAP)).toEqual([anna.id]);
    expect(other.heard.filter((m) => m.type !== 'probe')).toEqual([]);
    viewer.ws.terminate();
    other.ws.terminate();
  });
});
