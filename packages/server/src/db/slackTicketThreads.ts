/**
 * slack_ticket_threads: a ticket's thread in a Slack channel (a connection
 * with groupByTicket). The rules live in services/slackChannel.ts.
 */
import { and, desc, eq, inArray, isNotNull, isNull, lt, or } from 'drizzle-orm';
import { db } from './connection.js';
import { slackTicketThreads } from './schema.js';

export type TicketThread = typeof slackTicketThreads.$inferSelect;

/** The ticket's open thread for this connection, if any (its parent may still be on its way: parentTs null). */
export async function openThread(subscriptionId: string, nodeId: string): Promise<TicketThread | null> {
  const [row] = await db
    .select()
    .from(slackTicketThreads)
    .where(and(eq(slackTicketThreads.subscriptionId, subscriptionId), eq(slackTicketThreads.nodeId, nodeId), isNull(slackTicketThreads.closedAt)));
  return row ?? null;
}

/** The ticket's most recently ended thread for this connection, if any. */
export async function lastClosedThread(subscriptionId: string, nodeId: string): Promise<TicketThread | null> {
  const [row] = await db
    .select()
    .from(slackTicketThreads)
    .where(and(eq(slackTicketThreads.subscriptionId, subscriptionId), eq(slackTicketThreads.nodeId, nodeId), isNotNull(slackTicketThreads.closedAt)))
    .orderBy(desc(slackTicketThreads.closedAt))
    .limit(1);
  return row ?? null;
}

/**
 * Claim the ticket's thread before its parent is posted: null when another
 * delivery holds it already (the partial unique index on open rows).
 */
export async function claimThread(t: { subscriptionId: string; mapId: string; nodeId: string; nodeText: string; channel: string; stateLine: string }): Promise<TicketThread | null> {
  const rows = await db.insert(slackTicketThreads).values(t).onConflictDoNothing().returning();
  return rows[0] ?? null;
}

/**
 * The parent is posted: its ts on the claim, before setParent — any process
 * (this one after a restart too) that finds the claim takes it up instead
 * of letting it go stale into a second parent.
 */
export async function setPendingParent(id: string, parentTs: string): Promise<void> {
  await db.update(slackTicketThreads).set({ pendingParentTs: parentTs }).where(and(eq(slackTicketThreads.id, id), isNull(slackTicketThreads.parentTs)));
}

export async function setParent(id: string, parentTs: string): Promise<void> {
  await db.update(slackTicketThreads).set({ parentTs, pendingParentTs: null, lastPostAt: new Date() }).where(eq(slackTicketThreads.id, id));
}

/** A claim whose parent could not be posted: gone, so the next event tries again. */
export async function dropClaim(id: string): Promise<void> {
  await db
    .delete(slackTicketThreads)
    .where(and(eq(slackTicketThreads.id, id), isNull(slackTicketThreads.parentTs), isNull(slackTicketThreads.pendingParentTs)));
}

/** A claim left by a delivery that died before posting its parent (older than `before`). */
export async function dropStaleClaim(subscriptionId: string, nodeId: string, before: Date): Promise<void> {
  await db
    .delete(slackTicketThreads)
    .where(
      and(
        eq(slackTicketThreads.subscriptionId, subscriptionId),
        eq(slackTicketThreads.nodeId, nodeId),
        isNull(slackTicketThreads.parentTs),
        isNull(slackTicketThreads.pendingParentTs),
        isNull(slackTicketThreads.closedAt),
        lt(slackTicketThreads.openedAt, before),
      ),
    );
}

export async function noteReply(id: string): Promise<void> {
  await db.update(slackTicketThreads).set({ lastPostAt: new Date() }).where(eq(slackTicketThreads.id, id));
}

export async function setStateLine(id: string, stateLine: string): Promise<void> {
  await db.update(slackTicketThreads).set({ stateLine }).where(eq(slackTicketThreads.id, id));
}

/** End a thread; true when this caller ended it (the lock for its last edit). */
export async function closeThread(id: string, stateLine?: string): Promise<boolean> {
  const rows = await db
    .update(slackTicketThreads)
    .set({ closedAt: new Date(), pendingParentTs: null, ...(stateLine ? { stateLine } : {}) })
    .where(and(eq(slackTicketThreads.id, id), isNull(slackTicketThreads.closedAt)))
    .returning({ id: slackTicketThreads.id });
  return rows.length > 0;
}

/** Open threads of these tickets, any connection. */
export async function openThreadsOfNodes(nodeIds: string[]): Promise<TicketThread[]> {
  if (nodeIds.length === 0) return [];
  return db.select().from(slackTicketThreads).where(and(inArray(slackTicketThreads.nodeId, nodeIds), isNull(slackTicketThreads.closedAt)));
}

/** Open threads of one connection in one channel. */
export async function openThreadsOf(subscriptionId: string, channel: string): Promise<TicketThread[]> {
  return db
    .select()
    .from(slackTicketThreads)
    .where(and(eq(slackTicketThreads.subscriptionId, subscriptionId), eq(slackTicketThreads.channel, channel), isNull(slackTicketThreads.closedAt)));
}

/** The ticket thread under this parent message (open or ended, recorded or still pending), if it is one. */
export async function threadByParent(channel: string, parentTs: string): Promise<TicketThread | null> {
  const [row] = await db
    .select()
    .from(slackTicketThreads)
    .where(
      and(
        eq(slackTicketThreads.channel, channel),
        or(eq(slackTicketThreads.parentTs, parentTs), eq(slackTicketThreads.pendingParentTs, parentTs)),
      ),
    );
  return row ?? null;
}
