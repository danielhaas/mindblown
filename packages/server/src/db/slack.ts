/**
 * slack_links + slack_messages (#690): a person's Slack link and the DM
 * ledger. The rules live in services/slack.ts.
 */
import { and, eq, gte, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import type { SlackSentRow } from '@mindblown/core';
import { db } from './connection.js';
import { slackLinkStarts, slackLinks, slackMessages, slackThreads, users } from './schema.js';

export type SlackLinkRow = typeof slackLinks.$inferSelect;

/** A closed row may be re-posted (its item waits again) only this long after it was closed. */
export const REOPEN_AFTER_MS = 2 * 60 * 1000;

/** A person's email — the token a Slack question runs the chat with carries it (#705). */
export async function userEmail(userId: string): Promise<string | null> {
  const [u] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId));
  return u?.email ?? null;
}

/** The person (never a fleet user) a Slack account is verified for — whom a click in Slack acts as. */
export async function linkedPerson(slackUserId: string): Promise<string | null> {
  const [row] = await db
    .select({ userId: slackLinks.userId })
    .from(slackLinks)
    .innerJoin(users, eq(users.id, slackLinks.userId))
    .where(and(eq(slackLinks.slackUserId, slackUserId), isNotNull(slackLinks.verifiedAt), eq(users.kind, 'person')));
  return row?.userId ?? null;
}

export async function getLink(userId: string): Promise<SlackLinkRow | null> {
  const [row] = await db.select().from(slackLinks).where(eq(slackLinks.userId, userId));
  return row ?? null;
}

/** The person a Slack account is verified for, if any. */
export async function verifiedOwner(slackUserId: string): Promise<string | null> {
  const [row] = await db
    .select({ userId: slackLinks.userId })
    .from(slackLinks)
    .where(and(eq(slackLinks.slackUserId, slackUserId), isNotNull(slackLinks.verifiedAt)));
  return row?.userId ?? null;
}

/**
 * Start (or restart) a link: unverified, a fresh code, nothing seeded. The
 * mute list carries over; the old ledger goes — its DMs live in whatever
 * account was linked before.
 */
export async function startLink(userId: string, slackUserId: string, codeHash: string, codeExpiresAt: Date): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .insert(slackLinks)
      .values({ userId, slackUserId, codeHash, codeExpiresAt })
      .onConflictDoUpdate({
        target: slackLinks.userId,
        set: { slackUserId, codeHash, codeExpiresAt, codeAttempts: 0, verifiedAt: null, seededAt: null },
      });
    await tx.delete(slackMessages).where(eq(slackMessages.userId, userId));
  });
}

/**
 * Codes sent since `since`: by this person, and to this Slack account by
 * anyone. The per-account count caps guesses however many MindBlown
 * accounts try; the price is that someone requesting codes to your account
 * can hold off your own link for an hour — visible, since each code is a
 * DM to you.
 */
export async function recentStarts(userId: string, slackUserId: string, since: Date): Promise<{ byUser: number; bySlackUser: number }> {
  const [row] = await db
    .select({
      byUser: sql<number>`count(*) FILTER (WHERE ${slackLinkStarts.userId} = ${userId})::int`,
      bySlackUser: sql<number>`count(*) FILTER (WHERE ${slackLinkStarts.slackUserId} = ${slackUserId})::int`,
    })
    .from(slackLinkStarts)
    .where(and(gte(slackLinkStarts.at, since), or(eq(slackLinkStarts.userId, userId), eq(slackLinkStarts.slackUserId, slackUserId))));
  return { byUser: Number(row?.byUser ?? 0), bySlackUser: Number(row?.bySlackUser ?? 0) };
}

/** Log one code sent; rows older than a day go. */
export async function recordStart(userId: string, slackUserId: string): Promise<void> {
  await db.delete(slackLinkStarts).where(lt(slackLinkStarts.at, new Date(Date.now() - 24 * 60 * 60 * 1000)));
  await db.insert(slackLinkStarts).values({ userId, slackUserId });
}

/** Count one code attempt; returns the attempts so far. */
export async function countAttempt(userId: string): Promise<number> {
  const [row] = await db
    .update(slackLinks)
    .set({ codeAttempts: sql`${slackLinks.codeAttempts} + 1` })
    .where(eq(slackLinks.userId, userId))
    .returning({ attempts: slackLinks.codeAttempts });
  return row?.attempts ?? 0;
}

/** Verified now. Throws a unique violation (23505) when the Slack account was verified for someone else meanwhile. */
export async function markVerified(userId: string): Promise<void> {
  await db
    .update(slackLinks)
    .set({ verifiedAt: new Date(), codeHash: null, codeExpiresAt: null, codeAttempts: 0, seededAt: null })
    .where(eq(slackLinks.userId, userId));
}

export async function setMuted(userId: string, mapIds: string[]): Promise<void> {
  await db.update(slackLinks).set({ mutedMapIds: mapIds }).where(eq(slackLinks.userId, userId));
}

export async function setDigest(userId: string, digest: boolean): Promise<void> {
  await db.update(slackLinks).set({ digest }).where(eq(slackLinks.userId, userId));
}

export interface SlackDigestRecipient {
  userId: string;
  slackUserId: string;
  mutedMapIds: string[];
  /** Local day of the last digest round (YYYY-MM-DD). */
  lastSentOn: string | null;
}

/** Verified links of people with the daily digest in Slack switched on (#712). */
export async function listDigestRecipients(): Promise<SlackDigestRecipient[]> {
  return db
    .select({ userId: slackLinks.userId, slackUserId: slackLinks.slackUserId, mutedMapIds: slackLinks.mutedMapIds, lastSentOn: slackLinks.digestSentOn })
    .from(slackLinks)
    .innerJoin(users, eq(users.id, slackLinks.userId))
    .where(and(isNotNull(slackLinks.verifiedAt), eq(slackLinks.digest, true), eq(users.kind, 'person')));
}

/**
 * Take `day` for this person's Slack digest: true once per day, false for
 * every later call that day (a second tick, a restart, a second API
 * process), or when the digest is off / the link is gone or unverified.
 */
export async function claimDigestDay(userId: string, day: string): Promise<boolean> {
  const rows = await db
    .update(slackLinks)
    .set({ digestSentOn: day })
    .where(
      and(
        eq(slackLinks.userId, userId),
        eq(slackLinks.digest, true),
        isNotNull(slackLinks.verifiedAt),
        sql`${slackLinks.digestSentOn} IS DISTINCT FROM ${day}::date`,
      ),
    )
    .returning({ userId: slackLinks.userId });
  return rows.length > 0;
}

/**
 * The day's digest DM failed: count it, and below `maxAttempts` give the
 * day back (digest_sent_on → `previous`) so the next tick tries again —
 * the rule of db/digestMails releaseDigestDay.
 */
export async function releaseDigestDay(
  userId: string,
  day: string,
  previous: string | null,
  maxAttempts: number,
): Promise<{ attempts: number; released: boolean }> {
  const attempts = sql`CASE WHEN ${slackLinks.digestFailedOn} = ${day}::date THEN ${slackLinks.digestFailures} + 1 ELSE 1 END`;
  const [row] = await db
    .update(slackLinks)
    .set({
      digestFailures: attempts,
      digestFailedOn: day,
      digestSentOn: sql`CASE WHEN ${attempts} < ${maxAttempts} THEN ${previous}::date ELSE ${slackLinks.digestSentOn} END`,
    })
    .where(eq(slackLinks.userId, userId))
    .returning({ attempts: slackLinks.digestFailures, lastSentOn: slackLinks.digestSentOn });
  if (!row) return { attempts: 0, released: false };
  return { attempts: row.attempts, released: row.lastSentOn !== day };
}

export async function deleteLink(userId: string): Promise<boolean> {
  const rows = await db.transaction(async (tx) => {
    await tx.delete(slackMessages).where(eq(slackMessages.userId, userId));
    return tx.delete(slackLinks).where(eq(slackLinks.userId, userId)).returning({ userId: slackLinks.userId });
  });
  return rows.length > 0;
}

export interface DmRecipient {
  userId: string;
  slackUserId: string;
  mutedMapIds: string[];
  seededAt: Date | null;
}

/** Verified links of people (fleet service users get no DMs). */
export async function listRecipients(): Promise<DmRecipient[]> {
  return db
    .select({ userId: slackLinks.userId, slackUserId: slackLinks.slackUserId, mutedMapIds: slackLinks.mutedMapIds, seededAt: slackLinks.seededAt })
    .from(slackLinks)
    .innerJoin(users, eq(users.id, slackLinks.userId))
    .where(and(isNotNull(slackLinks.verifiedAt), eq(users.kind, 'person')));
}

export async function listSent(userId: string): Promise<SlackSentRow[]> {
  const rows = await db.select().from(slackMessages).where(eq(slackMessages.userId, userId));
  return rows.map((r) => ({ key: r.itemKey, channel: r.channel, ts: r.ts, summary: r.summary, resolvedAt: r.resolvedAt?.toISOString() ?? null }));
}

/** Record what is open at link time without a DM, and mark the link seeded. */
export async function seed(userId: string, items: Array<{ key: string; summary: string }>): Promise<void> {
  await db.transaction(async (tx) => {
    if (items.length > 0) {
      await tx
        .insert(slackMessages)
        .values(items.map((i) => ({ userId, itemKey: i.key, summary: i.summary })))
        .onConflictDoNothing();
    }
    await tx.update(slackLinks).set({ seededAt: new Date() }).where(eq(slackLinks.userId, userId));
  });
}

/**
 * Take an item before its DM goes out: true when this caller may post it
 * (no row, or a resolved one — the item re-opened). A second API process
 * or an overlapping tick gets false.
 */
export async function claimItem(userId: string, itemKey: string, summary: string): Promise<boolean> {
  const rows = await db
    .insert(slackMessages)
    .values({ userId, itemKey, summary })
    .onConflictDoUpdate({
      target: [slackMessages.userId, slackMessages.itemKey],
      set: { channel: null, ts: null, summary, postedAt: new Date(), resolvedAt: null },
      // Not a row closed moments ago: a click in Slack closes it before its write lands (#691),
      // and the item still looks open until then — re-taking it would re-open the click's lock.
      setWhere: and(isNotNull(slackMessages.resolvedAt), lt(slackMessages.resolvedAt, new Date(Date.now() - REOPEN_AFTER_MS))),
    })
    .returning({ key: slackMessages.itemKey });
  return rows.length > 0;
}

export async function setPosted(userId: string, itemKey: string, channel: string, ts: string): Promise<void> {
  await db
    .update(slackMessages)
    .set({ channel, ts })
    .where(and(eq(slackMessages.userId, userId), eq(slackMessages.itemKey, itemKey)));
}

/** The post failed: give the item back so the next sweep tries again. */
export async function releaseItem(userId: string, itemKey: string): Promise<void> {
  await db
    .delete(slackMessages)
    .where(and(eq(slackMessages.userId, userId), eq(slackMessages.itemKey, itemKey), isNull(slackMessages.channel)));
}

/** The one-line summary the ledger keeps for this DM, if it was sent to this person. */
export async function sentSummary(userId: string, itemKey: string): Promise<string | null> {
  const [row] = await db
    .select({ summary: slackMessages.summary })
    .from(slackMessages)
    .where(and(eq(slackMessages.userId, userId), eq(slackMessages.itemKey, itemKey)));
  return row?.summary ?? null;
}

/**
 * Close a live row; true when this caller closed it. The compare-and-set
 * is the lock between the sweep and a click in Slack (#691), and between
 * two clicks: whoever closes the row handles the DM, the other backs off.
 */
export async function markResolved(userId: string, itemKey: string): Promise<boolean> {
  const rows = await db
    .update(slackMessages)
    .set({ resolvedAt: new Date() })
    .where(and(eq(slackMessages.userId, userId), eq(slackMessages.itemKey, itemKey), isNull(slackMessages.resolvedAt)))
    .returning({ key: slackMessages.itemKey });
  return rows.length > 0;
}

/** Live DMs of one item, to everyone it went to — a replaced or re-badged question is edited in place. */
export async function openSentByKey(itemKey: string): Promise<Array<{ userId: string; channel: string | null; ts: string | null; summary: string }>> {
  return db
    .select({ userId: slackMessages.userId, channel: slackMessages.channel, ts: slackMessages.ts, summary: slackMessages.summary })
    .from(slackMessages)
    .where(and(eq(slackMessages.itemKey, itemKey), isNull(slackMessages.resolvedAt)));
}

/** Undo a markResolved whose DM edit or write did not happen: the row is live again. */
export async function reopenItem(userId: string, itemKey: string): Promise<void> {
  await db
    .update(slackMessages)
    .set({ resolvedAt: null })
    .where(and(eq(slackMessages.userId, userId), eq(slackMessages.itemKey, itemKey)));
}

/** One turn of a Slack conversation with the bot (#707). */
export interface SlackTurn {
  role: 'user' | 'assistant';
  content: string;
  /** An answer's tool calls with their results — replayed so the chat sees what it already did (and does not do it again). */
  toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown>; result: string }>;
}

export interface SlackThread {
  mapId: string | null;
  messages: SlackTurn[];
  updatedAt: Date;
}

export async function getThread(channel: string, threadKey: string): Promise<SlackThread | null> {
  const [r] = await db.select().from(slackThreads).where(and(eq(slackThreads.channel, channel), eq(slackThreads.threadKey, threadKey)));
  return r ? { mapId: r.mapId, messages: (r.messages as SlackTurn[]) ?? [], updatedAt: r.updatedAt } : null;
}

export async function saveThread(channel: string, threadKey: string, mapId: string, messages: SlackTurn[]): Promise<void> {
  const now = new Date();
  await db
    .insert(slackThreads)
    .values({ channel, threadKey, mapId, messages, updatedAt: now })
    .onConflictDoUpdate({ target: [slackThreads.channel, slackThreads.threadKey], set: { mapId, messages, updatedAt: now } });
}

/** Conversations idle this long are dropped (the tick): nobody follows up a week later. */
export async function pruneThreads(olderThan: Date): Promise<number> {
  const rows = await db.delete(slackThreads).where(lt(slackThreads.updatedAt, olderThan)).returning({ c: slackThreads.channel });
  return rows.length;
}
