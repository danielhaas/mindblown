/**
 * slack_channel_posts (#692): a question posted to a Slack channel target.
 * The rules live in services/slackChannel.ts.
 */
import { and, asc, eq, isNotNull, isNull } from 'drizzle-orm';
import { db } from './connection.js';
import { maps, slackChannelPosts, webhookSubscriptions } from './schema.js';

/** Maps connected to this Slack channel (active map-scoped targets) — the context of a question asked there (#705). */
export async function channelMapIds(channel: string): Promise<string[]> {
  const rows = await db
    .select({ mapId: webhookSubscriptions.mapId })
    .from(webhookSubscriptions)
    .where(and(eq(webhookSubscriptions.url, `slack:${channel}`), eq(webhookSubscriptions.active, true), isNotNull(webhookSubscriptions.mapId)));
  return [...new Set(rows.map((r) => r.mapId!))];
}

export interface ChannelPost {
  subscriptionId: string;
  itemKey: string;
  channel: string;
  ts: string;
  summary: string;
}

/** Record (or re-record, the question opened again) where a question went. */
export async function recordPost(p: ChannelPost): Promise<void> {
  await db
    .insert(slackChannelPosts)
    .values(p)
    .onConflictDoUpdate({
      target: [slackChannelPosts.subscriptionId, slackChannelPosts.itemKey],
      set: { channel: p.channel, ts: p.ts, summary: p.summary, postedAt: new Date(), resolvedAt: null },
    });
}

/** Live posts of this question, in every channel it went to. */
export async function openPosts(itemKey: string): Promise<ChannelPost[]> {
  return db
    .select({
      subscriptionId: slackChannelPosts.subscriptionId,
      itemKey: slackChannelPosts.itemKey,
      channel: slackChannelPosts.channel,
      ts: slackChannelPosts.ts,
      summary: slackChannelPosts.summary,
    })
    .from(slackChannelPosts)
    .where(and(eq(slackChannelPosts.itemKey, itemKey), isNull(slackChannelPosts.resolvedAt)));
}

/** Live posts of every channel — for the sweep that closes those whose question went away. All of them: a cap would stall on the oldest. */
export async function listOpenPosts(): Promise<Array<ChannelPost & { postedAt: Date }>> {
  return db
    .select({
      subscriptionId: slackChannelPosts.subscriptionId,
      itemKey: slackChannelPosts.itemKey,
      channel: slackChannelPosts.channel,
      ts: slackChannelPosts.ts,
      summary: slackChannelPosts.summary,
      postedAt: slackChannelPosts.postedAt,
    })
    .from(slackChannelPosts)
    .where(isNull(slackChannelPosts.resolvedAt))
    .orderBy(asc(slackChannelPosts.postedAt));
}

export async function postSummary(subscriptionId: string, itemKey: string): Promise<string | null> {
  const [row] = await db
    .select({ summary: slackChannelPosts.summary })
    .from(slackChannelPosts)
    .where(and(eq(slackChannelPosts.subscriptionId, subscriptionId), eq(slackChannelPosts.itemKey, itemKey)));
  return row?.summary ?? null;
}

/**
 * Close a live post; true when this caller closed it — the lock between a
 * click and an answer elsewhere. With `ts`: only that message (the sweep —
 * the question may have been posted anew since it read the row).
 */
export async function resolvePost(subscriptionId: string, itemKey: string, ts?: string): Promise<boolean> {
  const rows = await db
    .update(slackChannelPosts)
    .set({ resolvedAt: new Date() })
    .where(
      and(
        eq(slackChannelPosts.subscriptionId, subscriptionId),
        eq(slackChannelPosts.itemKey, itemKey),
        isNull(slackChannelPosts.resolvedAt),
        ...(ts ? [eq(slackChannelPosts.ts, ts)] : []),
      ),
    )
    .returning({ key: slackChannelPosts.itemKey });
  return rows.length > 0;
}

export async function reopenPost(subscriptionId: string, itemKey: string): Promise<void> {
  await db
    .update(slackChannelPosts)
    .set({ resolvedAt: null })
    .where(and(eq(slackChannelPosts.subscriptionId, subscriptionId), eq(slackChannelPosts.itemKey, itemKey)));
}

export async function mapName(mapId: string): Promise<string> {
  const [row] = await db.select({ name: maps.name }).from(maps).where(eq(maps.id, mapId));
  return row?.name ?? 'a map';
}
