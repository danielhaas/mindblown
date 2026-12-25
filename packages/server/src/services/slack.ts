/**
 * Slack DMs for what waits on a person (#690). Pure rules: core slack.ts.
 *
 * Linking. A person names their Slack member ID; the bot DMs that account a
 * six-digit code, and the link counts once the code comes back (15 min, 5
 * tries). So nobody can route their MindBlown items to someone else's
 * Slack, and a Slack account links exactly one person — what #691's
 * buttons rely on to know who clicked.
 *
 * The sweep (timer in index.ts, every minute, only with SLACK_BOT_TOKEN).
 * Per verified person: everything that waits on them now, on every map
 * they can view at this moment — open asks filed under their answerer name
 * and tickets they may approve, read through the same inbox and approvals
 * list as the daily mail, so access lost means no more DMs. Then core
 * `planSlackRound`: new items get a DM (oldest first, at most
 * SLACK_POSTS_PER_ROUND, the rest a minute later), items that stopped
 * waiting get their DM edited. The first sweep after linking only records
 * what is already open and sends one "linked" DM — a fresh link must not
 * unload 50 old questions into Slack.
 *
 * A question on a map whose Slack team channel (#692) holds the person
 * (#855 — services/slackChannelCover.ts) is not DMed: the channel post
 * @-mentions them. Left out of what waits, an open DM of it is closed on
 * the sweep like any item that stopped waiting.
 *
 * The ledger (slack_messages) claims an item before its DM goes out, so a
 * second API process or an overlapping tick does not post it twice; a
 * failed post gives the claim back and the next sweep tries again.
 */
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import {
  approvalSlackItems,
  askSlackItems,
  foldBlockerAsksIntoPrs,
  slackDmWorthyAsk,
  planSlackRound,
  prSlackItems,
  deploySlackItems,
  type DeployState,
  slackDoneMessage,
  slackItemMessage,
  slackItemSummary,
  REPLACED_OUTCOME,
  slackLinkedMessage,
  slackResolvedMessage,
  validateSlackCode,
  validateSlackUserId,
  type AskRow,
  type SlackItem,
  type SlackSettings,
} from '@mindblown/core';
import * as channelDb from '../db/slackChannel.js';
import * as slackDb from '../db/slack.js';
import * as mapDb from '../db/maps.js';
import { userAnswerer } from '../db/answerer.js';
import { isFleetUser } from '../db/fleets.js';
import { postDm, slackConfigured, slackInteractive, updateMessage, SLACK_GONE_ERRORS } from '../lib/slack.js';
import { waitingMaps } from '../lib/waitingMaps.js';
import { channelCoveredMaps, channelMentions } from './slackChannelCover.js';
import { listPendingApprovals } from './approvals.js';
import { fleetInbox } from './asksInbox.js';
import { listFleetsForUser } from './fleets.js';
import { mergerRefusal, prsWaiting } from './prMerge.js';
import { deployDriftView, latestProbeResult, overThreshold } from './deployProbe.js';
import { latestDeployDrift } from './deployDrift.js';
import * as permDb from '../db/permissions.js';
import * as checkDb from '../db/reporterChecks.js';
import { landedCheckFor, type LandedCheck } from './landedCheck.js';

const FRONTEND_URL = process.env.FRONTEND_URL ?? 'http://localhost:5180';

export const CODE_TTL_MS = 15 * 60 * 1000;
export const MAX_CODE_ATTEMPTS = 5;
/** Codes per hour, per person and per Slack account — counted whether the DM went out or not. */
export const MAX_STARTS_PER_WINDOW = 3;
export const START_WINDOW_MS = 60 * 60 * 1000;
/** Muted maps a person may keep. */
const MAX_MUTED = 500;

export interface SlackError {
  status: number;
  code: string;
  message: string;
}

const err = (status: number, code: string, message: string): SlackError => ({ status, code, message });

const hashCode = (userId: string, code: string) => createHash('sha256').update(`${userId}:${code}`).digest('hex');

function view(row: slackDb.SlackLinkRow | null): SlackSettings['link'] {
  return row
    ? { slackUserId: row.slackUserId, verifiedAt: row.verifiedAt?.toISOString() ?? null, mutedMapIds: row.mutedMapIds, digest: row.digest }
    : null;
}

async function guard(userId: string): Promise<SlackError | null> {
  if (await isFleetUser(userId)) return err(403, 'FORBIDDEN', 'Fleet users get no Slack DMs');
  return null;
}

export async function getSlackSettings(userId: string): Promise<SlackSettings | SlackError> {
  const denied = await guard(userId);
  if (denied) return denied;
  return { configured: slackConfigured(), link: view(await slackDb.getLink(userId)) };
}

/** Name a Slack account and DM it the code. */
export async function startSlackLink(userId: string, slackUserId: unknown): Promise<SlackSettings | SlackError> {
  const denied = await guard(userId);
  if (denied) return denied;
  if (!slackConfigured()) return err(409, 'SLACK_NOT_CONFIGURED', 'Slack is not set up on this server (SLACK_BOT_TOKEN)');
  const invalid = validateSlackUserId(slackUserId);
  if (invalid) return err(400, 'VALIDATION_ERROR', invalid);
  const id = (slackUserId as string).trim();
  const owner = await slackDb.verifiedOwner(id);
  if (owner && owner !== userId) return err(409, 'SLACK_ACCOUNT_TAKEN', 'That Slack account is linked to another MindBlown user');
  // Each start is a fresh code with fresh tries: without a cap per hour, a
  // loop of start + 5 guesses would brute-force someone else's account
  // and DM them a code every round.
  const starts = await slackDb.recentStarts(userId, id, new Date(Date.now() - START_WINDOW_MS));
  if (starts.byUser >= MAX_STARTS_PER_WINDOW || starts.bySlackUser >= MAX_STARTS_PER_WINDOW) {
    return err(429, 'TOO_MANY_CODES', 'Too many link codes requested — try again in an hour');
  }
  await slackDb.recordStart(userId, id);

  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const sent = await postDm(id, {
    text: `Your MindBlown link code: ${code}`,
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `Your MindBlown link code: *${code}*\nEnter it in MindBlown → Settings → Slack within 15 minutes. If you did not ask for this, ignore this message.`,
        },
      },
    ],
  });
  if (!sent.ok) return err(400, 'SLACK_SEND_FAILED', `Slack did not take the message (${sent.error ?? 'unknown error'}) — check the member ID`);
  await slackDb.startLink(userId, id, hashCode(userId, code), new Date(Date.now() + CODE_TTL_MS));
  return { configured: true, link: view(await slackDb.getLink(userId)) };
}

/** The code back: the link counts from now on. */
export async function verifySlackLink(userId: string, code: unknown): Promise<SlackSettings | SlackError> {
  const denied = await guard(userId);
  if (denied) return denied;
  const invalid = validateSlackCode(code);
  if (invalid) return err(400, 'VALIDATION_ERROR', invalid);
  const link = await slackDb.getLink(userId);
  if (!link) return err(404, 'NOT_LINKED', 'No Slack link started — send a code first');
  if (link.verifiedAt) return { configured: slackConfigured(), link: view(link) };
  if (!link.codeHash || !link.codeExpiresAt || link.codeExpiresAt.getTime() < Date.now()) {
    return err(410, 'CODE_EXPIRED', 'The code expired — send a new one');
  }
  if ((await slackDb.countAttempt(userId)) > MAX_CODE_ATTEMPTS) return err(429, 'TOO_MANY_ATTEMPTS', 'Too many wrong codes — send a new one');
  const given = Buffer.from(hashCode(userId, (code as string).trim()));
  if (!timingSafeEqual(given, Buffer.from(link.codeHash))) return err(400, 'WRONG_CODE', 'That is not the code Slack sent you');
  try {
    await slackDb.markVerified(userId);
  } catch (e) {
    if ((e as { code?: string }).code === '23505') return err(409, 'SLACK_ACCOUNT_TAKEN', 'That Slack account is linked to another MindBlown user');
    throw e;
  }
  return { configured: slackConfigured(), link: view(await slackDb.getLink(userId)) };
}

/** Replace the muted-map list. */
export async function setSlackMuted(userId: string, mapIds: unknown): Promise<SlackSettings | SlackError> {
  const denied = await guard(userId);
  if (denied) return denied;
  if (!Array.isArray(mapIds) || mapIds.some((m) => typeof m !== 'string' || !/^[0-9a-f-]{36}$/i.test(m))) {
    return err(400, 'VALIDATION_ERROR', 'mutedMapIds must be a list of map ids');
  }
  const ids = [...new Set(mapIds as string[])];
  if (ids.length > MAX_MUTED) return err(400, 'VALIDATION_ERROR', `At most ${MAX_MUTED} muted maps`);
  if (!(await slackDb.getLink(userId))) return err(404, 'NOT_LINKED', 'No Slack link');
  await slackDb.setMuted(userId, ids);
  return { configured: slackConfigured(), link: view(await slackDb.getLink(userId)) };
}

/** The daily digest as one DM (#712), on or off — independent of the mail. */
export async function setSlackDigest(userId: string, digest: unknown): Promise<SlackSettings | SlackError> {
  const denied = await guard(userId);
  if (denied) return denied;
  if (typeof digest !== 'boolean') return err(400, 'VALIDATION_ERROR', 'digest must be true or false');
  if (!(await slackDb.getLink(userId))) return err(404, 'NOT_LINKED', 'No Slack link');
  await slackDb.setDigest(userId, digest);
  return { configured: slackConfigured(), link: view(await slackDb.getLink(userId)) };
}

export async function unlinkSlack(userId: string): Promise<SlackSettings | SlackError> {
  const denied = await guard(userId);
  if (denied) return denied;
  await slackDb.deleteLink(userId);
  return { configured: slackConfigured(), link: null };
}

/**
 * Everything that waits on this person now, on the live maps they can
 * view — muted maps included (planSlackRound skips posting those).
 * Throws when a source refuses: a read that failed is not "nothing
 * waits" — that would mark every DM of it resolved, then re-send them.
 *
 * PRs waiting on a person (#711) go to whoever may merge them (the map's
 * trusted list, with edit — prMerge.mergerRefusal). Reading them may ask
 * the forge, so the list is read at most every PR_READ_EVERY_MS per person;
 * a read that fails keeps the last list.
 */
export async function openSlackItemsForUser(userId: string, landedCheck: (mapId: string) => Promise<LandedCheck> = freshLandedCheck): Promise<SlackItem[]> {
  const live = new Map(waitingMaps(await mapDb.listMapsForUser(userId)).map((m) => [m.id, m.name]));
  const answerer = await userAnswerer(userId);
  const link = await slackDb.getLink(userId);
  const items: SlackItem[] = [];
  for (const fleet of await listFleetsForUser(userId)) {
    const inbox = await fleetInbox(userId, fleet.id, { status: 'open' });
    if ('status' in inbox) throw new Error(`fleet ${fleet.id} inbox: ${inbox.status} ${inbox.message}`);
    const asks = askSlackItems(inbox.items, live, fleet, answerer, FRONTEND_URL);
    const worthy = new Set(inbox.items.filter((r) => slackDmWorthyAsk(r.ask)).map((r) => r.ask.id));
    // In the map's team channel (#855): the channel post @-mentions them — no DM; an open one is closed.
    const covered = link?.verifiedAt
      ? await channelCoveredMaps(link.slackUserId, new Set(asks.flatMap((a) => (a.mapId ? [a.mapId] : []))))
      : new Set<string>();
    for (const a of asks) {
      if (a.mapId && covered.has(a.mapId)) continue;
      // Steps, daily-check findings and the gate question go to the digest only (#752). A DM sent for one
      // before stays as it is (a hold): it is still true, and closes when the ask does.
      items.push(a.ref.kind === 'ask' && !worthy.has(a.ref.askId) ? { ...a, holdPrefix: a.key } : a);
    }
  }
  const approvals = await listPendingApprovals(userId, {});
  if ('status' in approvals) throw new Error(`approvals: ${approvals.status} ${approvals.message}`);
  items.push(...approvalSlackItems(approvals.items, live, FRONTEND_URL));
  items.push(...(await prItemsFor(userId, live)));
  items.push(...(await deployItemsFor(userId, live, new Date(), landedCheck)));
  // One ask id may come through two fleets sharing a map: one DM. A blocker that only repeats a PR DM is left out (#752).
  return foldBlockerAsksIntoPrs([...new Map(items.map((i) => [i.key, i])).values()]);
}

/**
 * How often one person's waiting PRs are read (the read may ask the forge
 * per fleet PR). Below the ledger's REOPEN_AFTER_MS: a closed DM is never
 * re-claimed from a list older than its close.
 */
export const PR_READ_EVERY_MS = 90_000;
const prReads = new Map<string, { at: number; items: SlackItem[] }>();
/** userId → when a merge from Slack last invalidated their list: a read started before it is not cached. */
const prForgotAt = new Map<string, number>();

export function resetSlackPrReadsForTests(): void {
  prReads.clear();
  prForgotAt.clear();
}

/** A PR this person just merged must not come back from the cached list as "still waiting". */
export function forgetSlackPrReads(userId: string): void {
  prReads.delete(userId);
  prForgotAt.set(userId, Date.now());
}

async function prItemsFor(userId: string, live: Map<string, string>): Promise<SlackItem[]> {
  const last = prReads.get(userId);
  if (last && Date.now() - last.at < PR_READ_EVERY_MS) return last.items.filter((i) => i.mapId && live.has(i.mapId));
  const started = Date.now();
  // Only maps whose PRs this person may merge — decided before the read, so no forge call is spent on the others.
  const mergeable = new Map<string, string>();
  for (const [mapId, name] of live) if (!(await mergerRefusal(userId, mapId))) mergeable.set(mapId, name);
  const waiting = [];
  for (const mapId of mergeable.keys()) {
    const list = await prsWaiting(userId, { mapId });
    if ('status' in list) {
      // A failed read is not "nothing waits": keep what was read last, else throw (as the other sources do).
      if (last) return last.items.filter((i) => i.mapId && live.has(i.mapId));
      throw new Error(`PRs on ${mapId}: ${list.status} ${list.message}`);
    }
    waiting.push(...list.items);
  }
  const items = prSlackItems(waiting, mergeable, FRONTEND_URL);
  // A merge from Slack while this read ran: the list may still hold that PR — use it now, don't keep it.
  if ((prForgotAt.get(userId) ?? 0) < started) prReads.set(userId, { at: Date.now(), items });
  return items;
}

/** The click's landed check (services/landedCheck.ts): the probe read fresh (3 s, the last tick as fallback). */
const freshLandedCheck = (mapId: string): Promise<LandedCheck> => landedCheckFor(mapId, undefined, undefined, { fresh: true });

/**
 * One landed check per map for a whole Slack round, shared by everyone it
 * DMs: the same fresh read as the click (a DM offers Mark deployed only
 * when the click would ask), at most once per map per round — one probe
 * read and one forge context per map, not per person.
 */
export function roundLandedCheck(check: (mapId: string) => Promise<LandedCheck> = freshLandedCheck): (mapId: string) => Promise<LandedCheck> {
  const memo = new Map<string, Promise<LandedCheck>>();
  return (mapId) => {
    let p = memo.get(mapId);
    if (!p) memo.set(mapId, (p = check(mapId)));
    return p;
  };
}

/**
 * Deploy state for the maps this person administers (#713) — what goes to
 * Pushover and the daily mail today: merged work not live past the alert
 * threshold (probe, or this server's own checkout), and finished outside
 * tickets waiting for "Mark deployed". Drift lives in memory: not read yet
 * since a restart, or a probe / fetch that failed, is unknown — the map's
 * open drift DMs are held, not closed as if the work were live.
 */
export async function deployItemsFor(
  userId: string,
  live: Map<string, string>,
  now: Date = new Date(),
  landedCheck: (mapId: string) => Promise<LandedCheck> = freshLandedCheck,
): Promise<SlackItem[]> {
  const admin = new Map<string, string>();
  for (const [mapId, name] of live) if (permDb.hasPermission(await permDb.getPermission(mapId, userId), 'admin')) admin.set(mapId, name);
  if (admin.size === 0) return [];
  const states: DeployState[] = [];
  const holds: SlackItem[] = [];
  for (const mapId of admin.keys()) {
    const view = await deployDriftView(mapId);
    const unknown = view.probeError !== null || (!latestProbeResult(mapId) && latestDeployDrift() === null);
    if (unknown && !view.drift) {
      holds.push({ key: `hold:deploy:${mapId}`, holdPrefix: `deploy:drift:${mapId}:`, kind: 'deploy', ref: { kind: 'deploy', mapId }, mapId, groupName: admin.get(mapId)!, question: '', title: null, options: [], since: null, url: '' });
      continue;
    }
    const commits = view.drift?.commits ?? [];
    if (commits.length > 0 && overThreshold({ sha: view.drift!.sha, repo: null, undeployed: commits, checkedAt: view.drift!.checkedAt }, now)) {
      states.push({ mapId, undeployed: commits });
    }
  }
  const waiting = new Map<string, number>();
  for (const row of await checkDb.listOpenChecks([...admin.keys()])) {
    if (row.state === 'waiting-deploy') waiting.set(row.mapId, (waiting.get(row.mapId) ?? 0) + 1);
  }
  for (const [mapId, n] of waiting) {
    // The button would be refused while what is live is unknown (#731): no new DM, and one already sent stays as it is.
    const landed = await landedCheck(mapId).catch((e): LandedCheck => ({ kind: 'unknown', error: e instanceof Error ? e.message : String(e) }));
    if (landed.kind === 'unknown') {
      holds.push({ key: `hold:deploy-mark:${mapId}`, holdPrefix: `deploy:mark:${mapId}`, kind: 'deploy', ref: { kind: 'deploy', mapId }, mapId, groupName: admin.get(mapId)!, question: '', title: null, options: [], since: null, url: '' });
      continue;
    }
    states.push({ mapId, waitingDeploy: n });
  }
  return [...deploySlackItems(states, admin, FRONTEND_URL, now), ...holds];
}

export interface SlackRoundResult {
  people: number;
  posted: number;
  resolved: number;
  deferred: number;
  errors: string[];
}

export interface SlackRoundDeps {
  /** `landedCheck`: the round's one landed check per map (roundLandedCheck). */
  openItems: (userId: string, landedCheck: (mapId: string) => Promise<LandedCheck>) => Promise<SlackItem[]>;
  /** Pause between two DMs to one person (Slack: ~1 message/s per channel). */
  pause: () => Promise<void>;
}

const defaultDeps: SlackRoundDeps = {
  openItems: openSlackItemsForUser,
  pause: () => new Promise((r) => setTimeout(r, 1100)),
};

/** One sweep: DM new items, edit resolved ones, for every verified person. */
export async function runSlackRound(deps: SlackRoundDeps = defaultDeps): Promise<SlackRoundResult> {
  const out: SlackRoundResult = { people: 0, posted: 0, resolved: 0, deferred: 0, errors: [] };
  if (!slackConfigured()) return out;
  const landedCheck = roundLandedCheck();
  for (const r of await slackDb.listRecipients()) {
    out.people++;
    try {
      const open = await deps.openItems(r.userId, landedCheck);
      if (!r.seededAt) {
        // Linked since the last sweep: record what is open, say hello once.
        const real = open.filter((i) => !i.holdPrefix);
        await slackDb.seed(r.userId, real.map((i) => ({ key: i.key, summary: slackItemSummary(i) })));
        const hello = await postDm(r.slackUserId, slackLinkedMessage(real.length, FRONTEND_URL));
        if (!hello.ok) out.errors.push(`user ${r.userId}: linked DM failed: ${hello.error}`);
        continue;
      }
      // Hold markers (#713): a source that could not be read keeps its open DMs as they are.
      const holds = open.flatMap((i) => (i.holdPrefix ? [i.holdPrefix] : []));
      const sent = (await slackDb.listSent(r.userId)).filter((row) => row.resolvedAt || !holds.some((h) => row.key.startsWith(h)));
      const plan = planSlackRound(
        open.filter((i) => !i.holdPrefix),
        sent,
        r.mutedMapIds,
      );
      out.deferred += plan.deferred;
      let first = true;
      // Buttons only when the server can verify Slack's clicks (#691).
      const interactive = slackInteractive();
      for (const item of plan.post) {
        const summary = slackItemSummary(item);
        if (!(await slackDb.claimItem(r.userId, item.key, summary))) continue;
        if (!first) await deps.pause();
        first = false;
        const res = await postDm(r.slackUserId, slackItemMessage(item, { interactive }));
        if (res.ok && res.channel && res.ts) {
          await slackDb.setPosted(r.userId, item.key, res.channel, res.ts);
          out.posted++;
        } else {
          await slackDb.releaseItem(r.userId, item.key);
          out.errors.push(`user ${r.userId}: DM for ${item.key} failed: ${res.error}`);
          if (res.error === 'ratelimited') break;
        }
      }
      for (const row of plan.resolve) {
        // Closed first: a click in Slack that closed it meanwhile wrote its own "Dan answered" — leave that.
        if (!(await slackDb.markResolved(r.userId, row.key))) continue;
        if (row.channel && row.ts) {
          const res = await updateMessage(row.channel, row.ts, slackResolvedMessage(row.summary));
          if (!res.ok && !SLACK_GONE_ERRORS.has(res.error ?? '')) {
            await slackDb.reopenItem(r.userId, row.key);
            out.errors.push(`user ${r.userId}: edit of ${row.key} failed, retry next sweep: ${res.error}`);
            continue;
          }
        }
        out.resolved++;
      }
    } catch (e) {
      out.errors.push(`user ${r.userId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}

/** The DM ledger's key of an ask (core askSlackItems). */
export function askSlackKey(fleetId: string, mapId: string | null, askId: string): string {
  return `ask:${mapId ?? `fleet:${fleetId}`}:${askId}`;
}

/**
 * A newer question replaced this ask (core askObsolete.ts): its open DMs
 * say so, without buttons. Closed first, as the sweep does, so a click or
 * the sweep that got there first keeps its own line. Never throws.
 */
export async function slackDmsReplaced(fleetId: string, mapId: string | null, askId: string): Promise<number> {
  if (!slackConfigured()) return 0;
  const key = askSlackKey(fleetId, mapId, askId);
  let edited = 0;
  try {
    for (const row of await slackDb.openSentByKey(key)) {
      if (!(await slackDb.markResolved(row.userId, key))) continue;
      if (!row.channel || !row.ts) continue;
      const res = await updateMessage(row.channel, row.ts, slackDoneMessage(row.summary, REPLACED_OUTCOME));
      if (res.ok) edited++;
      else console.warn(`[slack] ${key}: replaced edit failed: ${res.error}`);
    }
  } catch (e) {
    console.warn(`[slack] replaced ${key}: ${e instanceof Error ? e.message : e}`);
  }
  return edited;
}

/**
 * Re-render the open DMs and channel posts of one open ask as it is now —
 * the "Probably obsolete" line (a moot row.check) added or changed. The buttons
 * stay. A fleet-level ask (no map) is left as it is. Never throws.
 */
export async function slackAskRefresh(fleet: { id: string; name: string }, row: AskRow, mapName: string): Promise<number> {
  if (!slackConfigured() || !row.mapId || row.status !== 'open') return 0;
  const [item] = askSlackItems([row], new Map([[row.mapId, mapName]]), fleet, String(row.ask.answerer ?? ''), FRONTEND_URL);
  if (!item) return 0;
  const interactive = slackInteractive();
  let edited = 0;
  try {
    for (const dm of await slackDb.openSentByKey(item.key)) {
      if (!dm.channel || !dm.ts) continue;
      const res = await updateMessage(dm.channel, dm.ts, slackItemMessage(item, { interactive }));
      if (res.ok) edited++;
      else console.warn(`[slack] ${item.key}: badge edit failed: ${res.error}`);
    }
    for (const p of await channelDb.openPosts(item.key)) {
      const answerer = String(row.ask.answerer ?? '') || null;
      const msg = slackItemMessage(item, { interactive, channel: { sub: p.subscriptionId, answerer, mention: await channelMentions(p.channel, answerer) } });
      const res = await updateMessage(p.channel, p.ts, msg);
      if (res.ok) edited++;
      else console.warn(`[slack-channel] ${item.key}: badge edit in ${p.channel} failed: ${res.error}`);
    }
  } catch (e) {
    console.warn(`[slack] refreshing ${item.key}: ${e instanceof Error ? e.message : e}`);
  }
  return edited;
}
