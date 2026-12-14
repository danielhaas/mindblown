/**
 * Who a map's Slack team channel already reaches (#855). A question for
 * someone whose linked Slack account sits in a channel that hears the
 * map's questions (#692) goes there only: the channel post @-mentions
 * them — Slack notifies them as for a DM — and the DM sweep leaves it out
 * (an open DM of it is closed as "No longer waiting on you"). Someone not
 * in the channel, or a map without one, gets the DM as before.
 *
 * Membership comes from Slack (conversations.members — channels:read /
 * groups:read), kept MEMBERS_TTL_MS. A read that fails counts as "not a
 * member" (fail open: a question is never lost), retried after
 * MEMBERS_ERROR_TTL_MS.
 *
 * Imports no other service: services/slack.ts (the DM sweep) and
 * services/slackChannel.ts (the channel post) both use it.
 */
import { slackChannelOfTarget, webhookHears } from '@mindblown/core';
import * as hookDb from '../db/webhooks.js';
import * as slackDb from '../db/slack.js';
import { userAnswerer } from '../db/answerer.js';
import { channelMembers } from '../lib/slack.js';

export const MEMBERS_TTL_MS = 10 * 60 * 1000;
export const MEMBERS_ERROR_TTL_MS = 60 * 1000;

const cache = new Map<string, { at: number; members: Set<string> | null }>();

/** Tests: forget every channel's members. */
export function resetChannelMembersForTests(): void {
  cache.clear();
}

/** The channel's Slack members; null when Slack would not say (scope missing, bot not in it, …). */
export async function cachedChannelMembers(channel: string, now = Date.now()): Promise<Set<string> | null> {
  const hit = cache.get(channel);
  if (hit && now - hit.at < (hit.members ? MEMBERS_TTL_MS : MEMBERS_ERROR_TTL_MS)) return hit.members;
  const r = await channelMembers(channel);
  if (r.error) console.warn(`[slack-channel] members of ${channel}: ${r.error} — its people get DMs`);
  const members = r.error ? null : new Set(r.members);
  cache.set(channel, { at: now, members });
  return members;
}

/** The Slack channels that hear this map's questions: active `slack:` subscriptions of the map or its workspace. */
export async function questionChannelsOfMap(mapId: string): Promise<string[]> {
  const workspaceId = await hookDb.workspaceOfMap(mapId);
  if (!workspaceId) return [];
  const subs = await hookDb.listForMap(mapId, workspaceId);
  const channels = subs.flatMap((s) => {
    const ch = s.active && webhookHears(s.events, 'node.question') ? slackChannelOfTarget(s.url) : null;
    return ch ? [ch] : [];
  });
  return [...new Set(channels)];
}

/** Is this Slack member in one of the channels that hear the map's questions? False when that cannot be read. */
export async function inQuestionChannel(mapId: string, slackUserId: string): Promise<boolean> {
  for (const ch of await questionChannelsOfMap(mapId)) {
    if ((await cachedChannelMembers(ch))?.has(slackUserId)) return true;
  }
  return false;
}

/** The maps among `mapIds` whose questions reach this Slack member through a team channel. Never throws. */
export async function channelCoveredMaps(slackUserId: string, mapIds: Iterable<string>): Promise<Set<string>> {
  const out = new Set<string>();
  for (const mapId of mapIds) {
    try {
      if (await inQuestionChannel(mapId, slackUserId)) out.add(mapId);
    } catch (e) {
      console.warn(`[slack-channel] channel cover of ${mapId}: ${e instanceof Error ? e.message : e} — DMs as before`);
    }
  }
  return out;
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Whom a question in `channel` @-mentions: the linked Slack accounts of
 * the people filed under `answerer` who are in that channel — the DM sweep
 * leaves them out. Empty when nobody is (or membership cannot be read).
 * Never throws.
 */
export async function channelMentions(channel: string, answerer: string | null): Promise<string[]> {
  if (!answerer?.trim()) return [];
  try {
    const named: string[] = [];
    for (const r of await slackDb.listRecipients()) if (sameName(await userAnswerer(r.userId), answerer)) named.push(r.slackUserId);
    if (named.length === 0) return [];
    const members = await cachedChannelMembers(channel);
    return members ? named.filter((u) => members.has(u)) : [];
  } catch (e) {
    console.warn(`[slack-channel] mentions for ${answerer} in ${channel}: ${e instanceof Error ? e.message : e}`);
    return [];
  }
}
