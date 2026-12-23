/**
 * Daily mail with open questions (#597) and stale pull requests.
 *
 * Once a day, at a fixed local hour (DIGEST_MAIL_HOUR, default 8, in
 * DIGEST_MAIL_TZ, default Europe/Zurich), each person gets one mail listing
 * what waits for them: the open rows of the asks inbox (what the Questions
 * card on the Fleet tab shows — worker asks, blockers, derived asks) and
 * the tickets waiting for approval, on maps they can view — plus the PRs
 * open longer than STALE_PR_DAYS (default 7, bots and drafts left out) on
 * the repo of each map they administer (#499 sat open a month because
 * nothing outside the fleet loop looked at it) — and, to the same admins,
 * merged work a map's deploy probe says is not live past the threshold
 * (services/deployProbe.ts) — and, per map they administer, one
 * plan-hygiene line from the daily self-check (lint/daily.ts):
 * "Navy App: 24 without estimate, 3 oversized", linking to the map's lint
 * panel — and one line per open setup suggestion (#723,
 * services/setupSuggestions) — and, to a map's admins, one line per
 * reader suggestion waiting on its showcase (Showcase tab → Review) —
 * and, to a map's admins, one line per doc change written from a reader's
 * question that merged on its own since the last day (Showcase 15,
 * services/askDocs.ts), with the review's Revert one click away.
 * And, to a map's deciders (owner or edit), one line for the proposals
 * waiting there (Contributions 4/5): "3 new proposals on Navy, 1 with 4
 * supporters" — a proposal never pings on its own, this line is its
 * notification. And, to a person an ask was routed to (Onboarding 3/6,
 * services/askRouting.ts), one "Can you help?" line per routed ask they
 * have not heard about — once; the ask is not listed again after that.
 * The same for a question on a wiki page asked of them
 * (services/wikiQuestions.ts), and one line per map to its editors when
 * somebody asked could not answer, or an answer waits to go into its page.
 * Nothing open and no hygiene line, no mail.
 * Fleet service users get none; a person can switch it off
 * (routes/digestMail.ts).
 *
 * The first tick at or after the hour takes the day per person
 * (db/digestMails claimDigestDay) — a second tick or a restart that day
 * sends nothing, and a question arriving later waits for tomorrow's mail.
 * A send that fails gives the day back (releaseDigestDay) so the next tick
 * tries again, up to DIGEST_MAX_ATTEMPTS per day (#602).
 * Without SMTP_HOST no mail goes.
 *
 * Slack (#712): a person with a verified Slack link and "Daily digest in
 * Slack" on gets the same content as one DM (buildDigestSlack), from the
 * same tick at the same hour — whether their mail is on or off. Its day
 * is taken on slack_links (db/slack claimDigestDay), separately from the
 * mail's, with the same retry rule; maps muted for Slack DMs are left out
 * of it. Without SLACK_BOT_TOKEN no DM goes.
 */
import { ADDITIVE_DB_REASON, docChangeLabel, isNoQuestion, lintDigestLine, notLiveLabel, proposalDigestLine, showcaseSuggestionLabel, slackEscape, slackSafeUrl, slackShorten, SLACK_TEXT_MAX } from '@mindblown/core';
import type { AskRow, DocChange, LintRun, MergeReview, OpenProposal, PendingApproval, SlackMessage, SuggestionView } from '@mindblown/core';
import { paginateGitHub } from '@mindblown/integrations';
import * as digestDb from '../db/digestMails.js';
import * as slackDb from '../db/slack.js';
import { postDm, slackConfigured } from '../lib/slack.js';
import * as mapDb from '../db/maps.js';
import * as lintRunsDb from '../db/lintRuns.js';
import * as mergeReviewDb from '../db/mergeReviews.js';
import * as showcaseDb from '../db/showcase.js';
import * as docChangesDb from '../db/docChanges.js';
import { emailConfigured, escapeHtml, sendEmail } from '../lib/email.js';
import { getGitHubContextForMap, type ForgeMapContext } from '../lib/githubContext.js';
import { checkMapAccess } from '../lib/mapAccess.js';
import { listPendingApprovals } from './approvals.js';
import { listOpenProposals } from './proposals.js';
import { fleetInbox } from './asksInbox.js';
import { markRoutedNotified, pendingRoutedAsks, wikiUrl } from './askRouting.js';
import { markWikiQuestionNotified, wikiAnswersToSettle, wikiQuestionsForDigest, wikiQuestionsReturned } from './wikiQuestions.js';
import { listFleetsForUser } from './fleets.js';
import { latestProbeResult, overThreshold } from './deployProbe.js';
import type { DeployDrift } from './deployDrift.js';
import { waitingMaps } from '../lib/waitingMaps.js';
import { listSuggestions } from './setupSuggestions.js';
import { localDay, localHour } from '../lib/localDay.js';

const FRONTEND_URL = process.env.FRONTEND_URL ?? 'http://localhost:5180';

export interface DigestConfig {
  /** Local hour (0–23) from which the day's mail goes out. */
  hour: number;
  timeZone: string;
}

export function digestConfig(env: NodeJS.ProcessEnv = process.env): DigestConfig {
  const hour = Number.parseInt(env.DIGEST_MAIL_HOUR ?? '', 10);
  return {
    hour: Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 8,
    timeZone: env.DIGEST_MAIL_TZ || 'Europe/Zurich',
  };
}

export { localDay, localHour };

/** Is today's mail still to go for someone last sent on `lastSentOn`? Pure; the clock comes in as `now`. */
export function digestDue(now: Date, lastSentOn: string | null, cfg: DigestConfig): boolean {
  return localHour(now, cfg.timeZone) >= cfg.hour && lastSentOn !== localDay(now, cfg.timeZone);
}

/** One line of the mail. */
export interface DigestItem {
  /** The map, or `fleet:<id>` for a fleet-level question. */
  groupId: string;
  groupName: string;
  question: string;
  title: string | null;
  /** Waiting since (ISO); null = unknown. */
  since: string | null;
  url: string;
  /** An ask routed to this person (Onboarding 3/6): marked told once the digest went out. */
  routed?: { mapId: string; askId: string };
  /** A question on a wiki page asked of this person: marked told the same way. */
  wikiQuestionId?: string;
}

const fleetTab = (mapId: string) => `${FRONTEND_URL}/?map=${mapId}&view=fleet`;

/**
 * The open questions of one fleet inbox the reader may see: open, a real
 * question (not already-decided / parked), on a live map in `maps` — or
 * fleet-level, which the inbox only hands to readers of every map.
 */
export function askItems(rows: AskRow[], maps: Map<string, string>, fleet: { id: string; name: string }): DigestItem[] {
  const out: DigestItem[] = [];
  for (const r of rows) {
    if (r.status !== 'open' || isNoQuestion(r.ask)) continue;
    const mapId = r.mapId ?? null;
    if (mapId && !maps.has(mapId)) continue;
    out.push({
      groupId: mapId ?? `fleet:${fleet.id}`,
      groupName: mapId ? maps.get(mapId)! : fleet.name,
      question: r.ask.question,
      title: r.ask.title ?? r.ask.unblocks.node_title,
      since: r.firstSeenAt ?? null,
      url: mapId ? fleetTab(mapId) : (r.ask.url ?? `${FRONTEND_URL}/`),
    });
  }
  return out;
}

/**
 * Asks routed to this person they have not heard about (Onboarding 3/6):
 * one line each, "Can you help?", linking to the wiki where they answer.
 * After the digest goes out they are marked told — never in a digest again.
 */
export function routedItems(list: Array<{ row: AskRow; mapName: string; route: { mapId: string; askId: string } }>, maps: Map<string, string>): DigestItem[] {
  return list
    .filter((x) => maps.has(x.route.mapId) && x.row.status === 'open')
    .map((x) => ({
      groupId: x.route.mapId,
      groupName: maps.get(x.route.mapId)!,
      question: `Can you help? ${x.row.ask.question}`,
      title: x.row.ask.title ?? x.row.ask.unblocks.node_title,
      since: x.row.firstSeenAt ?? null,
      url: wikiUrl(x.route.mapId),
      routed: { mapId: x.route.mapId, askId: x.route.askId },
    }));
}

/** Questions on wiki pages asked of this person (services/wikiQuestions already left out what they can't open): one line each, once. */
export function wikiQuestionItems(list: Awaited<ReturnType<typeof wikiQuestionsForDigest>>, maps: Map<string, string>): DigestItem[] {
  return list
    .filter((q) => maps.has(q.mapId))
    .map((q) => ({
      groupId: q.mapId,
      groupName: maps.get(q.mapId)!,
      question: `Can you help? ${q.question}`,
      title: `${q.docPath}, ${q.section}`,
      since: q.since,
      url: `${wikiUrl(q.mapId)}&page=${encodeURIComponent(q.docPath)}`,
      wikiQuestionId: q.id,
    }));
}

/** One line per map to its editors: answers whose change to the page they approve, or make themselves. */
export function answersToSettleItems(list: Array<{ mapId: string; count: number }>, maps: Map<string, string>): DigestItem[] {
  return list
    .filter((r) => maps.has(r.mapId))
    .map((r) => ({
      groupId: r.mapId,
      groupName: maps.get(r.mapId)!,
      question: `${r.count === 1 ? 'A question on a wiki page was answered' : `${r.count} questions on wiki pages were answered`}. Look at what changes on the page.`,
      title: null,
      since: null,
      url: wikiUrl(r.mapId),
    }));
}

/** One line per map to its editors: somebody asked could not answer. */
export function returnedQuestionItems(list: Array<{ mapId: string; count: number }>, maps: Map<string, string>): DigestItem[] {
  return list
    .filter((r) => maps.has(r.mapId))
    .map((r) => ({
      groupId: r.mapId,
      groupName: maps.get(r.mapId)!,
      question: `${r.count === 1 ? 'A question on a wiki page came' : `${r.count} questions on wiki pages came`} back: the person asked could not answer. Who knows?`,
      title: null,
      since: null,
      url: wikiUrl(r.mapId),
    }));
}

/** Tickets waiting for approval on a live map in `maps`. */
export function approvalItems(list: PendingApproval[], maps: Map<string, string>): DigestItem[] {
  return list
    .filter((p) => maps.has(p.mapId))
    .map((p) => ({
      groupId: p.mapId,
      groupName: maps.get(p.mapId)!,
      question: 'Approve this ticket?',
      title: p.title,
      since: p.approval.at ?? null,
      url: `${FRONTEND_URL}/?approvals`,
    }));
}

/**
 * Proposals waiting on live maps in `maps` where the reader decides: one
 * line per map (core proposalDigestLine), never one per proposal.
 */
export function proposalItems(list: OpenProposal[], maps: Map<string, string>, now: Date): DigestItem[] {
  const byMap = new Map<string, OpenProposal[]>();
  for (const p of list) {
    if (!p.canDecide || p.stage !== 'proposed' || !maps.has(p.mapId)) continue;
    byMap.set(p.mapId, [...(byMap.get(p.mapId) ?? []), p]);
  }
  const out: DigestItem[] = [];
  for (const [mapId, ps] of byMap) {
    const line = proposalDigestLine(maps.get(mapId)!, ps.map((p) => ({ createdAt: p.createdAt, supporters: p.supporters.length })), now);
    if (!line) continue;
    out.push({
      groupId: mapId,
      groupName: maps.get(mapId)!,
      question: `${line} — accept, merge or decline?`,
      title: null,
      since: ps.map((p) => p.createdAt).sort()[0] ?? null,
      url: `${FRONTEND_URL}/?approvals`,
    });
  }
  return out;
}

const DAY_MS = 86_400_000;

/** Days a PR may stay open before the mail names it (env STALE_PR_DAYS, default 7). */
export function stalePrDays(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number.parseInt(env.STALE_PR_DAYS ?? '', 10);
  return Number.isInteger(n) && n > 0 ? n : 7;
}

/** The fields of an open PR (GitHub and Gitea list rows) the mail needs. */
export interface OpenPrRow {
  number: number;
  title: string;
  created_at: string;
  html_url: string;
  draft?: boolean;
  /** GitHub sets `type: 'Bot'` for app accounts; Gitea has no type. */
  user?: { login?: string; type?: string } | null;
}

/** Bot accounts that run as plain users on Gitea (no `type` there). */
const BOT_LOGINS = new Set(['renovate', 'renovate-bot', 'dependabot']);

/** Dependency bots open PRs nobody owns; the mail does not chase them. */
export function isBotPr(pr: OpenPrRow): boolean {
  const login = pr.user?.login?.toLowerCase() ?? '';
  return pr.user?.type === 'Bot' || login.endsWith('[bot]') || BOT_LOGINS.has(login);
}

/** Open, non-draft, human-authored PRs created more than `days` days before `now`, as items of `map`. */
export function stalePrItems(prs: OpenPrRow[], map: { id: string; name: string }, now: Date, days: number): DigestItem[] {
  const out: DigestItem[] = [];
  for (const pr of prs) {
    if (pr.draft === true || isBotPr(pr)) continue;
    const ageMs = now.getTime() - Date.parse(pr.created_at);
    if (!(ageMs > days * DAY_MS)) continue;
    const age = Math.floor(ageMs / DAY_MS);
    out.push({
      groupId: map.id,
      groupName: map.name,
      question: `PR #${pr.number} has been open ${age} days — merge, update or close it?`,
      title: pr.title,
      since: pr.created_at,
      url: pr.html_url,
    });
  }
  return out;
}

/** Pages of open PRs read per repo (oldest first, so the stale ones come first). */
const STALE_PR_MAX_PAGES = 2;
/**
 * Deadline for one repo's whole PR walk. Recipients go one after another,
 * so a forge that hangs (a Gitea mid-reboot) must not hold up the run.
 */
export const STALE_PR_FETCH_TIMEOUT_MS = 15_000;

/**
 * One digest run's forge reads, shared by every recipient: each map's
 * binding is resolved once and each repo listed once, however many maps
 * bind it and however many people share those maps. A failed read is
 * remembered as `null` — logged once, skipped for everyone.
 */
export interface DigestRunCache {
  contexts: Map<string, Promise<ForgeMapContext | null>>;
  repos: Map<string, Promise<OpenPrRow[] | null>>;
}

export function newDigestRunCache(): DigestRunCache {
  return { contexts: new Map(), repos: new Map() };
}

async function fetchOpenPrs(ctx: ForgeMapContext): Promise<OpenPrRow[]> {
  const rows: OpenPrRow[] = [];
  const ac = new AbortController();
  const timer = setTimeout(
    () => ac.abort(new Error(`timed out after ${STALE_PR_FETCH_TIMEOUT_MS / 1000} s`)),
    STALE_PR_FETCH_TIMEOUT_MS,
  );
  // The race backs up the signal: a request that ignores it still lets go.
  const aborted = new Promise<never>((_, reject) => {
    ac.signal.addEventListener('abort', () => reject(ac.signal.reason));
  });
  try {
    await Promise.race([
      paginateGitHub<OpenPrRow>(
        ctx.forge.pullRequestsListPath(ctx.owner, ctx.repo, { state: 'open', sort: 'created', direction: 'asc', perPage: 100 }),
        ctx.forge,
        {
          maxPages: STALE_PR_MAX_PAGES,
          signal: ac.signal,
          onPage: (page) => {
            rows.push(...page);
            return page.length > 0;
          },
        },
      ),
      aborted,
    ]);
  } finally {
    clearTimeout(timer);
  }
  return rows;
}

function mapContext(cache: DigestRunCache, mapId: string): Promise<ForgeMapContext | null> {
  let p = cache.contexts.get(mapId);
  if (!p) {
    p = getGitHubContextForMap(mapId).catch((err) => {
      console.warn(`[digest-mail] map ${mapId}: forge binding failed, PRs skipped: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });
    cache.contexts.set(mapId, p);
  }
  return p;
}

const repoKey = (ctx: ForgeMapContext) => `${ctx.owner}/${ctx.repo}`.toLowerCase();

function repoPrs(cache: DigestRunCache, ctx: ForgeMapContext): Promise<OpenPrRow[] | null> {
  const key = repoKey(ctx);
  let p = cache.repos.get(key);
  if (!p) {
    p = fetchOpenPrs(ctx).catch((err) => {
      console.warn(`[digest-mail] ${key}: open PR list failed, skipped: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });
    cache.repos.set(key, p);
  }
  return p;
}

/**
 * Stale PRs on the repos of the live maps this person administers. Only
 * owners/admins: one dead PR should nag the people who decide about it,
 * not every editor every day. A repo bound by several of
 * their maps is listed once, under the first of them.
 */
async function stalePrItemsForUser(
  userId: string,
  liveMaps: Array<{ id: string; name: string }>,
  now: Date,
  cache: DigestRunCache,
): Promise<DigestItem[]> {
  const days = stalePrDays();
  const seen = new Set<string>();
  const items: DigestItem[] = [];
  for (const m of liveMaps) {
    if (await checkMapAccess(userId, m.id, 'admin')) continue;
    const ctx = await mapContext(cache, m.id);
    if (!ctx || seen.has(repoKey(ctx))) continue;
    seen.add(repoKey(ctx));
    const prs = await repoPrs(cache, ctx);
    if (prs) items.push(...stalePrItems(prs, m, now, days));
  }
  return items;
}

/** One map's plan-hygiene line from its newest daily check. */
export interface HygieneLine {
  mapId: string;
  mapName: string;
  line: string;
  url: string;
}

/** A run older than this says nothing about today's map. */
const HYGIENE_MAX_AGE_MS = 2 * DAY_MS;

/** The hygiene lines of these runs (maps by name), runs older than two days left out. */
export function hygieneLines(runs: LintRun[], maps: Map<string, string>, now: Date): HygieneLine[] {
  const out: HygieneLine[] = [];
  for (const run of runs) {
    const name = maps.get(run.mapId);
    if (!name || run.error || now.getTime() - Date.parse(run.ranAt) > HYGIENE_MAX_AGE_MS) continue;
    const line = lintDigestLine(run.digest);
    if (line) out.push({ mapId: run.mapId, mapName: name, line, url: `${FRONTEND_URL}/?map=${run.mapId}&lint=1` });
  }
  return out.sort((a, b) => a.mapName.localeCompare(b.mapName));
}

/** Hygiene lines for the live maps this person administers — the people who decide about the plan, like stale PRs. */
export async function hygieneForUser(userId: string, now: Date = new Date()): Promise<HygieneLine[]> {
  const liveMaps = waitingMaps(await mapDb.listMapsForUser(userId));
  const mine: Array<{ id: string; name: string }> = [];
  for (const m of liveMaps) if (!(await checkMapAccess(userId, m.id, 'admin'))) mine.push(m);
  if (mine.length === 0) return [];
  const runs = await lintRunsDb.latestRuns(mine.map((m) => m.id));
  return hygieneLines([...runs.values()], new Map(mine.map((m) => [m.id, m.name])), now);
}

/** "2 merges not live on Navy for 19 h" — once the oldest is past the alert threshold. */
export function notLiveItem(map: { id: string; name: string }, drift: DeployDrift | undefined, now: Date): DigestItem | null {
  if (!drift || !overThreshold(drift, now)) return null;
  const n = drift.undeployed.length;
  return {
    groupId: map.id,
    groupName: map.name,
    question: `${notLiveLabel(n, map.name, drift.undeployed[0].at, now)} — deploy?`,
    title: drift.undeployed[0].subject,
    since: drift.undeployed[0].at,
    url: fleetTab(map.id),
  };
}

/** Merged, not live, on the live maps this person administers (the deploy is theirs to run). */
/**
 * Low-risk merges (#740): PRs the fleet's review cleared to merge without a
 * person since the last day, for a glance afterwards. Only the newest
 * review of each PR counts (a later head may have gone high). To admins.
 */
export function lowRiskItems(reviews: MergeReview[], maps: Map<string, string>): DigestItem[] {
  const newest = new Map<string, MergeReview>();
  for (const r of reviews) {
    const key = `${r.nodeId}#${r.number}`;
    const seen = newest.get(key);
    if (!seen || seen.reviewedAt < r.reviewedAt) newest.set(key, r);
  }
  const out: DigestItem[] = [];
  for (const r of newest.values()) {
    const name = maps.get(r.mapId);
    if (!name || r.decision !== 'merge-notify') continue;
    // A migration that merged only because it was proven additive says what it added.
    const additive = r.reasons.find((x) => x.startsWith(`${ADDITIVE_DB_REASON}:`));
    out.push({
      groupId: r.mapId,
      groupName: name,
      question: `${r.repo}#${r.number} was cleared to merge without a person (low risk${additive ? `, ${additive}` : ''}) — take a look?`,
      title: r.summary ? r.summary.replace(/\s+/g, ' ').slice(0, 200) : null,
      since: r.reviewedAt,
      url: `${FRONTEND_URL}/?map=${r.mapId}&node=${r.nodeId}`,
    });
  }
  return out;
}

async function lowRiskItemsForUser(userId: string, liveMaps: Array<{ id: string; name: string }>, now: Date): Promise<DigestItem[]> {
  const mine = new Map<string, string>();
  for (const m of liveMaps) if (!(await checkMapAccess(userId, m.id, 'admin'))) mine.set(m.id, m.name);
  if (mine.size === 0) return [];
  return lowRiskItems(await mergeReviewDb.reviewsSince([...mine.keys()], new Date(now.getTime() - DAY_MS)), mine);
}

async function notLiveItemsForUser(userId: string, liveMaps: Array<{ id: string; name: string }>, now: Date): Promise<DigestItem[]> {
  const items: DigestItem[] = [];
  for (const m of liveMaps) {
    const item = notLiveItem(m, latestProbeResult(m.id)?.drift, now);
    if (item && !(await checkMapAccess(userId, m.id, 'admin'))) items.push(item);
  }
  return items;
}

/**
 * One line per open setup suggestion (#723), under its map: the Fleet tab
 * has the Set it up / Not now / Never buttons.
 */
export function suggestionItems(list: SuggestionView[], maps: Map<string, string>): DigestItem[] {
  return list
    .filter((s) => maps.has(s.mapId))
    .map((s) => ({
      groupId: s.mapId,
      groupName: maps.get(s.mapId)!,
      question: `Suggestion: ${s.message}`,
      title: null,
      since: null,
      url: fleetTab(s.mapId),
    }));
}

/** Reader suggestions waiting on a map's showcase, for its admins: one line each, to the Showcase tab. */
export function showcaseItems(list: showcaseDb.PendingShowcaseSuggestion[], maps: Map<string, string>): DigestItem[] {
  return list
    .filter((p) => maps.has(p.mapId))
    .map((p) => ({
      groupId: p.mapId,
      groupName: maps.get(p.mapId)!,
      question: `Showcase suggestion: ${showcaseSuggestionLabel(p.suggestion, p.chapterTitle, p.diveTitle)} — approve, edit or reject?`,
      title: p.suggestion.text ? p.suggestion.text.replace(/\s+/g, ' ').slice(0, 200) : null,
      since: p.suggestion.createdAt,
      url: `${FRONTEND_URL}/?map=${p.mapId}&view=showcase`,
    }));
}

async function showcaseItemsForUser(userId: string, liveMaps: Array<{ id: string; name: string }>): Promise<DigestItem[]> {
  const mine = new Map<string, string>();
  for (const m of liveMaps) if (!(await checkMapAccess(userId, m.id, 'admin'))) mine.set(m.id, m.name);
  if (mine.size === 0) return [];
  return showcaseItems(await showcaseDb.listPendingSuggestionsForMaps([...mine.keys()]), mine);
}

/** Doc changes written from readers' questions or a docs fill (Showcase 16) that merged on their own, for the map's admins: one line each, to the Showcase review. */
export function docChangeItems(list: DocChange[], maps: Map<string, string>): DigestItem[] {
  return list
    .filter((c) => maps.has(c.mapId) && c.status === 'merged')
    .map((c) => ({
      groupId: c.mapId,
      groupName: maps.get(c.mapId)!,
      question: `${c.source === 'fill' ? 'A docs page' : c.source === 'wrong' ? 'A wiki paragraph a reader marked wrong, fixed' : c.source === 'proposal' ? 'A wiki update after a reader\'s proposal shipped' : 'Docs written from a question'}, merged on its own: ${docChangeLabel(c)} — keep it or revert it?`,
      title: null,
      since: c.mergedAt,
      url: `${FRONTEND_URL}/?map=${c.mapId}&view=showcase`,
    }));
}

async function docChangeItemsForUser(userId: string, liveMaps: Array<{ id: string; name: string }>, now: Date): Promise<DigestItem[]> {
  const mine = new Map<string, string>();
  for (const m of liveMaps) if (!(await checkMapAccess(userId, m.id, 'admin'))) mine.set(m.id, m.name);
  if (mine.size === 0) return [];
  return docChangeItems(await docChangesDb.mergedSince([...mine.keys()], new Date(now.getTime() - DAY_MS)), mine);
}

export interface DigestGroup {
  name: string;
  items: DigestItem[];
}

/** By map, maps by name, oldest item first. */
export function groupByMap(items: DigestItem[]): DigestGroup[] {
  const groups = new Map<string, DigestGroup>();
  for (const it of items) {
    const g = groups.get(it.groupId) ?? { name: it.groupName, items: [] };
    g.items.push(it);
    groups.set(it.groupId, g);
  }
  const at = (it: DigestItem) => (it.since ? Date.parse(it.since) : Number.POSITIVE_INFINITY);
  return [...groups.values()]
    .map((g) => ({ ...g, items: [...g.items].sort((a, b) => at(a) - at(b)) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function waitingFor(since: string | null, now: Date): string | null {
  if (!since) return null;
  const hours = Math.floor((now.getTime() - Date.parse(since)) / 3_600_000);
  if (!Number.isFinite(hours)) return null;
  if (hours < 1) return 'under an hour';
  if (hours < 48) return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  return `${Math.floor(hours / 24)} days`;
}

export function buildDigestMail(items: DigestItem[], now: Date, hygiene: HygieneLine[] = []): { subject: string; html: string; text: string } {
  const n = items.length;
  const subject = n > 0 ? `${n} open ${n === 1 ? 'item' : 'items'} in MindBlown` : 'Plan hygiene in MindBlown';
  const settingsUrl = `${FRONTEND_URL}/?settings=account`;
  const groups = groupByMap(items);

  const textLines: string[] = [subject, ''];
  const htmlGroups: string[] = [];
  for (const g of groups) {
    textLines.push(`## ${g.name}`);
    const lis: string[] = [];
    for (const it of g.items) {
      const wait = waitingFor(it.since, now);
      const meta = [it.title, wait ? `waiting ${wait}` : null].filter(Boolean).join(' · ');
      textLines.push(`- ${it.question}`, ...(meta ? [`  ${meta}`] : []), `  ${it.url}`);
      lis.push(
        `<li style="margin:0 0 14px;">` +
          `<div style="font-size:14px;line-height:1.5;white-space:pre-wrap;">${escapeHtml(it.question)}</div>` +
          (meta ? `<div style="font-size:12px;color:#64748b;margin-top:2px;">${escapeHtml(meta)}</div>` : '') +
          `<a href="${escapeHtml(it.url)}" style="font-size:12px;color:#4f46e5;">Open</a>` +
          `</li>`,
      );
    }
    textLines.push('');
    htmlGroups.push(
      `<h2 style="margin:24px 0 10px;font-size:15px;font-weight:700;">${escapeHtml(g.name)}</h2>` +
        `<ul style="margin:0;padding-left:18px;">${lis.join('')}</ul>`,
    );
  }
  if (hygiene.length > 0) {
    textLines.push('## Plan hygiene');
    for (const h of hygiene) textLines.push(`- ${h.mapName}: ${h.line}`, `  ${h.url}`);
    textLines.push('');
    htmlGroups.push(
      `<h2 style="margin:24px 0 10px;font-size:15px;font-weight:700;">Plan hygiene</h2>` +
        `<ul style="margin:0;padding-left:18px;">` +
        hygiene
          .map(
            (h) =>
              `<li style="margin:0 0 8px;font-size:14px;line-height:1.5;"><strong>${escapeHtml(h.mapName)}:</strong> ${escapeHtml(h.line)} ` +
              `<a href="${escapeHtml(h.url)}" style="font-size:12px;color:#4f46e5;">Open</a></li>`,
          )
          .join('') +
        `</ul>`,
    );
  }
  const footer = 'You get this mail once a day while questions, pull requests or plan hygiene in MindBlown wait for you. To turn it off, open Settings → Daily mail';
  textLines.push('--', `${footer}: ${settingsUrl}`);

  const html = `<!DOCTYPE html>
<html>
<body style="margin:0;padding:32px 16px;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1e293b;">
  <div style="max-width:560px;margin:0 auto;background:#fff;border-radius:12px;padding:32px 28px;box-shadow:0 2px 8px rgba(0,0,0,0.04);">
    <h1 style="margin:0 0 8px;font-size:20px;font-weight:700;">${escapeHtml(subject)}</h1>
    ${htmlGroups.join('\n    ')}
    <p style="margin:28px 0 0;font-size:11px;color:#94a3b8;">${escapeHtml(footer)}: <a href="${escapeHtml(settingsUrl)}" style="color:#94a3b8;">${escapeHtml(settingsUrl)}</a></p>
  </div>
</body>
</html>`;
  return { subject, html, text: textLines.join('\n') };
}

/**
 * Everything open for this person, on the maps they can view (archived
 * maps left out). `cache` shares forge reads across one run's recipients.
 */
export async function openItemsForUser(
  userId: string,
  now: Date = new Date(),
  cache: DigestRunCache = newDigestRunCache(),
): Promise<DigestItem[]> {
  const liveMaps = waitingMaps(await mapDb.listMapsForUser(userId));
  const live = new Map(liveMaps.map((m) => [m.id, m.name]));
  const items: DigestItem[] = [];
  for (const fleet of await listFleetsForUser(userId)) {
    const inbox = await fleetInbox(userId, fleet.id, { status: 'open' });
    if ('status' in inbox) continue;
    // An ask routed to this person reaches them once, through routedItems — not again every day.
    items.push(...askItems(inbox.items.filter((r) => r.route?.userId !== userId), live, fleet));
  }
  // Best effort: a failed read leaves them for the next digest.
  items.push(...routedItems(await pendingRoutedAsks(userId).catch(() => []), live));
  items.push(...wikiQuestionItems(await wikiQuestionsForDigest(userId).catch(() => []), live));
  // An hour more than a day: the ticks drift, and twice is better than never.
  items.push(...returnedQuestionItems(await wikiQuestionsReturned(userId, [...live.keys()], new Date(now.getTime() - 25 * 3_600_000)).catch(() => []), live));
  items.push(...answersToSettleItems(await wikiAnswersToSettle(userId, [...live.keys()], new Date(now.getTime() - 25 * 3_600_000)).catch(() => []), live));
  const approvals = await listPendingApprovals(userId, {});
  if (!('status' in approvals)) items.push(...approvalItems(approvals.items, live));
  // Best effort like the suggestions: a failed read leaves the proposals out, not the mail.
  items.push(...proposalItems(await listOpenProposals(userId).catch(() => []), live, now));
  items.push(...(await stalePrItemsForUser(userId, liveMaps, now, cache)));
  items.push(...(await notLiveItemsForUser(userId, liveMaps, now)));
  // Best effort like the suggestions: a failed read leaves them out, not the mail.
  items.push(...(await lowRiskItemsForUser(userId, liveMaps, now).catch(() => [])));
  // Best effort: a failed read of the suggestions leaves them out, not the mail.
  const suggestions = await listSuggestions(userId, {}, now).catch(() => ({ items: [] }));
  items.push(...suggestionItems(suggestions.items, live));
  items.push(...(await showcaseItemsForUser(userId, liveMaps)));
  // Best effort like the low-risk merges: a failed read leaves them out, not the mail.
  items.push(...(await docChangeItemsForUser(userId, liveMaps, now).catch(() => [])));
  return items;
}

/** Sends tried per person and day before a failing mail waits for tomorrow (#602). */
export const DIGEST_MAX_ATTEMPTS = 3;

/** Blocks in the Slack digest (Slack allows 50): header, sections, an overflow line, the footer. */
export const SLACK_DIGEST_MAX_BLOCKS = 45;
/** One digest line's question or meta, before escaping. */
const SLACK_LINE_MAX = 300;

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const slackLink = (url: string, text: string) => {
  const safe = slackSafeUrl(url);
  return safe ? `<${safe}|${text}>` : text;
};

/**
 * The daily digest as one Slack message (#712): the mail's groups and
 * hygiene lines in mrkdwn, each question linked to MindBlown. A group's
 * lines are packed into sections of at most SLACK_TEXT_MAX characters;
 * past SLACK_DIGEST_MAX_BLOCKS the rest is one "and N more" line.
 */
export function buildDigestSlack(items: DigestItem[], now: Date, hygiene: HygieneLine[] = []): SlackMessage {
  const n = items.length;
  const head = n > 0 ? `${n} open ${n === 1 ? 'item' : 'items'} in MindBlown` : 'Plan hygiene in MindBlown';
  // Sections to send, each with how many lines it carries (for the overflow count).
  const chunks: Array<{ text: string; lines: number }> = [];
  const pack = (title: string, lines: string[]) => {
    let cur = title;
    let count = 0;
    for (const line of lines) {
      const next = `${cur}\n${line}`;
      if (next.length > SLACK_TEXT_MAX && count > 0) {
        // A single over-long line (a long collector URL) is cut too — Slack refuses the whole message for one section over the limit.
        chunks.push({ text: slackShorten(cur, SLACK_TEXT_MAX), lines: count });
        cur = `${title} (cont.)\n${line}`;
        count = 1;
      } else {
        cur = next;
        count++;
      }
    }
    if (count > 0) chunks.push({ text: slackShorten(cur, SLACK_TEXT_MAX), lines: count });
  };
  for (const g of groupByMap(items)) {
    pack(
      `*${slackEscape(oneLine(g.name))}*`,
      g.items.map((it) => {
        const wait = waitingFor(it.since, now);
        const meta = [it.title ? oneLine(it.title) : null, wait ? `waiting ${wait}` : null].filter(Boolean).join(' · ');
        const q = slackLink(it.url, slackEscape(slackShorten(oneLine(it.question), SLACK_LINE_MAX)));
        return `• ${q}${meta ? `\n      _${slackEscape(slackShorten(meta, SLACK_LINE_MAX))}_` : ''}`;
      }),
    );
  }
  if (hygiene.length > 0) {
    pack(
      '*Plan hygiene*',
      hygiene.map((h) => `• *${slackEscape(oneLine(h.mapName))}:* ${slackEscape(h.line)} ${slackLink(h.url, 'Open')}`),
    );
  }

  const room = SLACK_DIGEST_MAX_BLOCKS - 3; // header, overflow line, footer
  const blocks: unknown[] = [
    { type: 'header', text: { type: 'plain_text', text: head } },
    ...chunks.slice(0, room).map((c) => ({ type: 'section', text: { type: 'mrkdwn', text: c.text } })),
  ];
  const hidden = chunks.slice(room).reduce((sum, c) => sum + c.lines, 0);
  if (hidden > 0) {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `…and ${hidden} more — ${slackLink(`${FRONTEND_URL}/`, 'open MindBlown')}` } });
  }
  blocks.push({
    type: 'context',
    elements: [{ type: 'mrkdwn', text: `Your daily MindBlown digest. To turn it off: ${slackLink(`${FRONTEND_URL}/?settings=account`, 'Settings → Slack')}` }],
  });
  return { text: head, blocks };
}

export interface DigestRunResult {
  /** People whose day this tick took (mail, Slack or both). */
  checked: number;
  /** Mails sent. */
  sent: number;
  /** Slack digest DMs sent (#712). */
  slackSent: number;
  errors: string[];
}

interface DigestPerson {
  mail?: digestDb.DigestRecipient;
  slack?: slackDb.SlackDigestRecipient;
}

/**
 * One tick (timer in index.ts): today's digest to every person it is due
 * for — by mail, by Slack DM, or both. What is open is read once per person.
 */
export async function runDigestMails(now: Date = new Date(), cfg: DigestConfig = digestConfig()): Promise<DigestRunResult> {
  const out: DigestRunResult = { checked: 0, sent: 0, slackSent: 0, errors: [] };
  const mail = emailConfigured();
  const slack = slackConfigured();
  if ((!mail && !slack) || localHour(now, cfg.timeZone) < cfg.hour) return out;
  const day = localDay(now, cfg.timeZone);
  const cache = newDigestRunCache();

  const people = new Map<string, DigestPerson>();
  if (mail) {
    for (const r of await digestDb.listDigestRecipients()) if (digestDue(now, r.lastSentOn, cfg)) people.set(r.id, { mail: r });
  }
  if (slack) {
    for (const r of await slackDb.listDigestRecipients()) {
      if (digestDue(now, r.lastSentOn, cfg)) people.set(r.userId, { ...people.get(r.userId), slack: r });
    }
  }

  for (const [userId, p] of people) {
    let items: DigestItem[];
    let hygiene: HygieneLine[];
    try {
      items = await openItemsForUser(userId, now, cache);
      // Best effort: without the daily check's runs the digest still goes.
      hygiene = await hygieneForUser(userId, now).catch(() => []);
    } catch (err) {
      out.errors.push(`user ${userId}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    const delivered = out.sent + out.slackSent;
    const mailTaken = p.mail ? await mailDigest(p.mail, day, items, hygiene, now, out) : false;
    const slackTaken = p.slack ? await slackDigest(p.slack, day, items, hygiene, now, out) : false;
    if (mailTaken || slackTaken) out.checked++;
    // Their one message about each routed ask went out (Onboarding 3/6).
    if (out.sent + out.slackSent > delivered) {
      for (const i of items) {
        if (i.routed) await markRoutedNotified(i.routed.mapId, i.routed.askId).catch(() => false);
        if (i.wikiQuestionId) await markWikiQuestionNotified(i.wikiQuestionId).catch(() => {});
      }
    }
  }
  return out;
}

/** The day's mail to one person; true when this call took their day. */
async function mailDigest(
  r: digestDb.DigestRecipient,
  day: string,
  items: DigestItem[],
  hygiene: HygieneLine[],
  now: Date,
  out: DigestRunResult,
): Promise<boolean> {
  try {
    // Taken even when nothing is open: the day's round is done for them.
    if (!(await digestDb.claimDigestDay(r.id, day))) return false;
    if (items.length === 0 && hygiene.length === 0) return true;
    const res = await sendEmail({ to: r.email, ...buildDigestMail(items, now, hygiene) });
    if (res.ok) {
      out.sent++;
      return true;
    }
    const { attempts, released } = await digestDb.releaseDigestDay(r.id, day, r.lastSentOn, DIGEST_MAX_ATTEMPTS);
    out.errors.push(
      `user ${r.id}: send failed (attempt ${attempts}/${DIGEST_MAX_ATTEMPTS}${released ? ', retry next tick' : ', giving up for today'}): ${res.error}`,
    );
    return true;
  } catch (err) {
    out.errors.push(`user ${r.id}: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/** The day's Slack digest DM to one person (#712), muted maps left out; true when this call took their day. */
async function slackDigest(
  r: slackDb.SlackDigestRecipient,
  day: string,
  items: DigestItem[],
  hygiene: HygieneLine[],
  now: Date,
  out: DigestRunResult,
): Promise<boolean> {
  try {
    if (!(await slackDb.claimDigestDay(r.userId, day))) return false;
    const muted = new Set(r.mutedMapIds);
    const mine = items.filter((i) => !muted.has(i.groupId));
    const hy = hygiene.filter((h) => !muted.has(h.mapId));
    if (mine.length === 0 && hy.length === 0) return true;
    const res = await postDm(r.slackUserId, buildDigestSlack(mine, now, hy));
    if (res.ok) {
      out.slackSent++;
      return true;
    }
    const { attempts, released } = await slackDb.releaseDigestDay(r.userId, day, r.lastSentOn, DIGEST_MAX_ATTEMPTS);
    out.errors.push(
      `user ${r.userId}: Slack digest failed (attempt ${attempts}/${DIGEST_MAX_ATTEMPTS}${released ? ', retry next tick' : ', giving up for today'}): ${res.error}`,
    );
    return true;
  } catch (err) {
    out.errors.push(`user ${r.userId}: Slack digest: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}
