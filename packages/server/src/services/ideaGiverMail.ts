/**
 * My page 7/7 — the idea-giver's short mail (line and subject in core
 * ideaGiverMail.ts). For people who don't use Slack and won't open
 * MindBlown on their own: one mail per map and day, at most, when since the
 * last check a decision newly waits for them (an ask routed to them, a
 * proposal they may decide — My page 5/7) or one of their ideas was
 * finished or dropped (My page 2/7). No mail when nothing changed.
 *
 * Who: members flagged idea-giver (My page 1/7), by mail only. Each turns
 * it off per map (Settings → Daily mail, or next to "you" on the People
 * page); switching the daily mail off stops it too.
 *
 * Rides the daily mail's tick and hour (DIGEST_MAIL_HOUR in DIGEST_MAIL_TZ):
 * the first tick at or after the hour takes the day per (person, map)
 * (db/ideaGiverMails claimDay); a failed send gives it back, up to
 * DIGEST_MAX_ATTEMPTS, and what it would have told goes into the next one.
 */
import {
  finishedIdeasSince,
  ideaGiverHasNews,
  ideaGiverLine,
  ideaGiverSubject,
  isWaitingProposal,
  type IdeaGiverNews,
} from '@mindblown/core';
import * as mapDb from '../db/maps.js';
import * as versionDb from '../db/versions.js';
import * as routesDb from '../db/askRoutes.js';
import * as ideaDb from '../db/ideaGiverMails.js';
import * as digestMailsDb from '../db/digestMails.js';
import { emailConfigured, escapeHtml, sendEmail } from '../lib/email.js';
import { localDay, localHour } from '../lib/localDay.js';
import { asksForMe } from './askRouting.js';
import { deciderRefusal, listProposals } from './proposals.js';
import { DIGEST_MAX_ATTEMPTS, digestConfig, type DigestConfig } from './digestMail.js';

const FRONTEND_URL = (process.env.FRONTEND_URL ?? 'http://localhost:5180').replace(/\/+$/, '');

/** The button: My page on that map. */
export const myPageUrl = (mapId: string) => `${FRONTEND_URL}/?map=${mapId}&view=me`;
/** Where the person turns it off (their own Settings). */
export const ideaMailSettingsUrl = `${FRONTEND_URL}/?settings=daily-mail`;

/** Looked back over when there was no check yet. */
const FIRST_WINDOW_MS = 86_400_000;

/** What is new for `userId` on the map in (since, now]. */
export async function ideaGiverNews(mapId: string, userId: string, since: Date, now: Date): Promise<IdeaGiverNews | null> {
  const data = await mapDb.getMapIncludingTrash(mapId);
  if (!data) return null;
  const [versions, asks, routes, mayDecide] = await Promise.all([
    versionDb.listVersions(mapId),
    // Best effort: without the fleet's inbox the ideas still go.
    asksForMe(userId, mapId).catch(() => []),
    routesDb.listRoutes([mapId]),
    deciderRefusal(userId, mapId).then((r) => r === null),
  ]);
  const routedAt = new Map(routes.filter((r) => r.userId === userId).map((r) => [r.askId, Date.parse(r.routedAt)]));
  const mine = asks.filter((a) => a.forMe);
  const proposals = mayDecide ? (await listProposals(mapId, userId)).filter(isWaitingProposal) : [];
  const after = (t: number | undefined) => t !== undefined && t > since.getTime() && t <= now.getTime();
  return {
    waiting: mine.length + proposals.length,
    newWaiting: mine.filter((a) => after(routedAt.get(a.askId))).length + proposals.filter((p) => after(Date.parse(p.createdAt))).length,
    finished: finishedIdeasSince(data.nodes, userId, { statusWorkflow: data.map.statusWorkflow, versions }, since, now),
  };
}

export function ideaMailFooter(mapName: string): string {
  return `You get this as an idea-giver on ${mapName}, at most once a day and only when something changed. To stop it, open Settings → Daily mail: ${ideaMailSettingsUrl}`;
}

/** Three lines: what happened, the button to My page, the footer. */
export function buildIdeaGiverMail(mapId: string, mapName: string, news: IdeaGiverNews): { subject: string; html: string; text: string } {
  const subject = ideaGiverSubject(mapName, news);
  const line = ideaGiverLine(news);
  const url = myPageUrl(mapId);
  const footer = ideaMailFooter(mapName);
  const html = `<!DOCTYPE html>
<html>
<body style="margin:0;padding:32px 16px;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1e293b;">
  <div style="max-width:480px;margin:0 auto;background:#fff;border-radius:12px;padding:28px;box-shadow:0 2px 8px rgba(0,0,0,0.04);">
    <p style="margin:0 0 20px;font-size:15px;line-height:1.5;">${escapeHtml(line)}</p>
    <p style="margin:0;"><a href="${escapeHtml(url)}" style="display:inline-block;padding:10px 18px;border-radius:8px;background:#4f46e5;color:#fff;font-size:14px;font-weight:600;text-decoration:none;">Open My page</a></p>
    <p style="margin:24px 0 0;font-size:11px;color:#94a3b8;">${escapeHtml(footer)}</p>
  </div>
</body>
</html>`;
  const text = `${line}\n\nOpen My page: ${url}\n\n${footer}\n`;
  return { subject, html, text };
}

export interface IdeaGiverRunResult {
  /** (person, map) pairs whose day this tick took. */
  checked: number;
  sent: number;
  /** Taken, but nothing new: no mail. */
  empty: number;
  errors: string[];
}

/** One tick: today's short mail to every idea-giver with news, once per map and day. */
export async function runIdeaGiverMails(now: Date = new Date(), cfg: DigestConfig = digestConfig()): Promise<IdeaGiverRunResult> {
  const out: IdeaGiverRunResult = { checked: 0, sent: 0, empty: 0, errors: [] };
  if (!emailConfigured() || localHour(now, cfg.timeZone) < cfg.hour) return out;
  const day = localDay(now, cfg.timeZone);
  for (const g of await ideaDb.listIdeaGivers()) {
    try {
      const row = (await ideaDb.personRows(g.userId, [g.mapId])).get(g.mapId);
      if (row && (!row.enabled || row.lastSentOn === day)) continue;
      // Whoever switched the daily mail off gets none of these either.
      if (!(await digestMailsDb.getDigestMailEnabled(g.userId))) continue;
      const claim = await ideaDb.claimDay(g.userId, g.mapId, day);
      if (!claim) continue;
      out.checked++;
      const since = claim.checkedAt ?? new Date(now.getTime() - FIRST_WINDOW_MS);
      const news = await ideaGiverNews(g.mapId, g.userId, since, now);
      if (!news || !ideaGiverHasNews(news)) {
        out.empty++;
        await ideaDb.markChecked(g.userId, g.mapId, now);
        continue;
      }
      const res = await sendEmail({ to: g.email, ...buildIdeaGiverMail(g.mapId, g.mapName, news) });
      if (res.ok) {
        out.sent++;
        await ideaDb.markChecked(g.userId, g.mapId, now);
      } else {
        const { attempts, released } = await ideaDb.releaseDay(g.userId, g.mapId, day, row?.lastSentOn ?? null, DIGEST_MAX_ATTEMPTS);
        out.errors.push(
          `user ${g.userId} map ${g.mapId}: idea-giver mail failed (attempt ${attempts}/${DIGEST_MAX_ATTEMPTS}${released ? ', retry next tick' : ', giving up today'}): ${res.error ?? 'unknown error'}`,
        );
      }
    } catch (err) {
      out.errors.push(`user ${g.userId} map ${g.mapId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return out;
}

export interface IdeaMailPreview {
  /** The person switched it off (here, or the daily mail altogether). */
  optedOut: boolean;
  /** False = nothing new since the last check: nothing would be sent. */
  wouldSend: boolean;
  news: IdeaGiverNews;
  subject: string;
  text: string;
  html: string;
}

/** The mail `userId` would get on this map now. The caller checked they are its idea-giver. */
export async function previewIdeaGiverMail(mapId: string, userId: string, now: Date = new Date()): Promise<IdeaMailPreview | null> {
  const [data, rows] = await Promise.all([mapDb.getMap(mapId), ideaDb.personRows(userId, [mapId])]);
  if (!data) return null;
  const row = rows.get(mapId);
  const news = await ideaGiverNews(mapId, userId, row?.checkedAt ?? new Date(now.getTime() - FIRST_WINDOW_MS), now);
  if (!news) return null;
  const optedOut = row?.enabled === false || !(await digestMailsDb.getDigestMailEnabled(userId));
  return { optedOut, wouldSend: !optedOut && ideaGiverHasNews(news), news, ...buildIdeaGiverMail(mapId, data.map.name, news) };
}
