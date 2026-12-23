import type { FastifyInstance } from 'fastify';
import { isTokenRevoked, verifyToken } from './auth.js';
import { db } from './db/connection.js';
import { users } from './db/schema.js';
import { eq } from 'drizzle-orm';
import { resolveViewAs } from './lib/viewAs.js';

/** Minimal WebSocket interface matching what we need. */
interface WS {
  readyState: number;
  send(data: string): void;
  on(event: string, cb: (...args: unknown[]) => void): void;
  ping(): void;
  terminate(): void;
}

interface ConnectedClient {
  ws: WS;
  userId: string | null;
  userName: string | null;
  /** Set true on every pong; cleared by the sweeper before each ping. A
   * client that doesn't pong within one HEARTBEAT_INTERVAL_MS window is
   * declared dead and force-closed via terminate(). */
  isAlive: boolean;
}

const HEARTBEAT_INTERVAL_MS = 30_000;

/**
 * Map of mapId -> Set of connected clients.
 */
const rooms = new Map<string, Set<ConnectedClient>>();

/** In-process subscribers to every broadcast, viewers or not (outgoing webhooks). */
const listeners = new Set<(mapId: string, message: unknown) => void>();

/** Hear every broadcast; returns the unsubscribe. */
export function onBroadcast(listener: (mapId: string, message: unknown) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Broadcast a message to all clients connected to a specific map.
 */
export function broadcast(mapId: string, message: unknown, excludeWs?: WS): void {
  for (const listener of listeners) {
    try {
      listener(mapId, message);
    } catch {
      // A listener never costs the viewers their update.
    }
  }
  const clients = rooms.get(mapId);
  if (!clients) return;

  const payload = JSON.stringify(message);

  for (const client of clients) {
    if (client.ws.readyState === 1 && client.ws !== excludeWs) { // WebSocket.OPEN
      client.ws.send(payload);
    }
  }
}

/** The signed-in users with an open socket on the map, once each. */
export function connectedUserIds(mapId: string): string[] {
  const ids = new Set<string>();
  for (const client of rooms.get(mapId) ?? []) if (client.userId) ids.add(client.userId);
  return [...ids];
}

/**
 * Broadcast where what a client may see depends on who it is: `pick`
 * chooses each open client's message (null = nothing). In-process
 * listeners (outgoing webhooks) hear `forListeners`.
 */
export function broadcastPerViewer(mapId: string, forListeners: unknown, pick: (userId: string | null) => unknown | null): void {
  for (const listener of listeners) {
    try {
      listener(mapId, forListeners);
    } catch {
      // A listener never costs the viewers their update.
    }
  }
  for (const client of rooms.get(mapId) ?? []) {
    if (client.ws.readyState !== 1) continue; // WebSocket.OPEN
    const message = pick(client.userId);
    if (message !== null) client.ws.send(JSON.stringify(message));
  }
}

/**
 * Register the WebSocket endpoint: /ws/maps/:id
 * Supports optional authentication via ?token=xxx query param.
 */
export async function registerWebSocket(app: FastifyInstance): Promise<void> {
  app.get<{ Params: { id: string }; Querystring: { token?: string } }>(
    '/ws/maps/:id',
    { websocket: true },
    async (socket, req) => {
      const mapId = req.params.id;
      const ws = socket as unknown as WS;
      const token = req.query.token;

      // Authenticate if token provided
      let userId: string | null = null;
      let userName: string | null = null;
      // An admin viewing as someone: hears the map's updates as an anonymous
      // listener — the person must not appear present — and sends nothing.
      const viewAs = token ? (await resolveViewAs(token)) !== null : false;

      if (token && !viewAs) {
        try {
          const payload = verifyToken(token) as ReturnType<typeof verifyToken> & { iat?: number };
          // A session ended by a password change stays anonymous here (#315).
          if (await isTokenRevoked(payload.userId, payload.iat)) throw new Error('revoked');
          userId = payload.userId;

          // Fetch user name
          const [user] = await db
            .select({ name: users.name })
            .from(users)
            .where(eq(users.id, payload.userId))
            .limit(1);

          userName = user?.name ?? null;
        } catch {
          // Invalid token - allow connection but as anonymous
          console.log(`[ws] Invalid token for map ${mapId}, connecting as anonymous`);
        }
      }

      const client: ConnectedClient = { ws, userId, userName, isAlive: true };
      ws.on('pong', () => {
        client.isAlive = true;
      });

      // Join the room
      if (!rooms.has(mapId)) {
        rooms.set(mapId, new Set());
      }
      rooms.get(mapId)!.add(client);

      console.log(`[ws] Client connected to map ${mapId} (${rooms.get(mapId)!.size} clients)${userId ? ` user=${userId}` : ' anonymous'}`);

      // Broadcast user:join if authenticated
      if (userId) {
        broadcast(mapId, {
          type: 'user:join',
          userId,
          name: userName,
        }, ws);
      }

      // Handle incoming messages
      ws.on('message', (data: unknown) => {
        if (viewAs) return;
        const clients = rooms.get(mapId);
        if (!clients) return;

        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = JSON.parse(String(data));
        } catch {
          // Not JSON, ignore
          return;
        }

        if (!parsed) return;

        // Handle cursor presence
        if (parsed.type === 'cursor' && userId) {
          const cursorMsg = JSON.stringify({
            type: 'cursor',
            userId,
            name: userName,
            x: parsed.x,
            y: parsed.y,
          });

          for (const c of clients) {
            if (c.ws !== ws && c.ws.readyState === 1) {
              c.ws.send(cursorMsg);
            }
          }
          return;
        }

        // Viewport / focus presence (for follow mode). Stamp userId/name
        // server-side so clients can't impersonate.
        if (parsed.type === 'presence:viewport' && userId) {
          const msg = JSON.stringify({
            type: 'presence:viewport',
            userId,
            name: userName,
            cx: parsed.cx,
            cy: parsed.cy,
            zoom: parsed.zoom,
            focusNodeId: parsed.focusNodeId ?? null,
          });

          for (const c of clients) {
            if (c.ws !== ws && c.ws.readyState === 1) {
              c.ws.send(msg);
            }
          }
          return;
        }

        // Forward other messages to other clients in the room
        for (const c of clients) {
          if (c.ws !== ws && c.ws.readyState === 1) {
            c.ws.send(String(data));
          }
        }
      });

      // Clean up on disconnect
      ws.on('close', () => {
        const clients = rooms.get(mapId);
        if (clients) {
          clients.delete(client);

          // Broadcast user:leave if authenticated
          if (userId) {
            broadcast(mapId, {
              type: 'user:leave',
              userId,
            });
          }

          if (clients.size === 0) {
            rooms.delete(mapId);
          }
          console.log(`[ws] Client disconnected from map ${mapId} (${clients.size} remaining)`);
        }
      });
    },
  );

  // Heartbeat sweeper. Without this, half-open TCP connections (browser
  // tab killed, NAT dropped the flow, network changed) never fire `close`
  // on the server side, and rooms accumulate ghost clients monotonically.
  // Each broadcast then iterates every ghost and tries to write — wasted
  // work that blocks the event loop. Observed in prod 2026-06-08:
  // 511 connects vs 2 disconnects in 18 min → 256 ghosts in a single map.
  //
  // Pattern: mark dead → ping → next tick checks if pong arrived; if not,
  // terminate (forces RST → `close` listener runs → room cleanup).
  const sweeper = setInterval(() => {
    for (const clients of rooms.values()) {
      for (const client of clients) {
        if (!client.isAlive) {
          client.ws.terminate();
          continue;
        }
        client.isAlive = false;
        try {
          client.ws.ping();
        } catch {
          client.ws.terminate();
        }
      }
    }
  }, HEARTBEAT_INTERVAL_MS);

  app.addHook('onClose', async () => {
    clearInterval(sweeper);
  });
}
