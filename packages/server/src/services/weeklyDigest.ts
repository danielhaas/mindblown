/**
 * The weekly "what changed" message (Onboarding 5/6; sections in core
 * weeklyDigest.ts). One message per map member — every access level — on
 * the map's weekday, from the daily mail's hour (DIGEST_MAIL_HOUR in
 * DIGEST_MAIL_TZ), in the person's channel: a Slack DM when their Slack is
 * linked (and the map not muted there), else mail. The owner switches it
 * off per map; each person opts out per map. A week with nothing in it
 * sends nothing. Fleet service users get none.
 *
 * A reader-facing variant of the owner's daily mail (services/digestMail.ts),
 * riding the same tick with the same rules: the first tick at or after the
 * hour on the weekday takes the day per (person, map)
 * (db/weeklyDigests claimWeek); a failed send gives it back, up to
 * DIGEST_MAX_ATTEMPTS.
 *
 * What a reader (below edit, Onboarding 2/6) may not see stays out: a wiki
 * page hidden from readers is not listed as changed, a proposal on such a
 * page is not listed, and the decisions are the ones the wiki's Decisions
 * page shows them. Every link goes into the wiki.
 */
import {
  buildWeeklyDigest,
  proposalUrl,
  slackEscape,
  slackSafeUrl,
  slackShorten,
  weekWindow,
  weeklySubject,
  weeklyText,
  WEEKDAY_NAMES,
  SLACK_TEXT_MAX,
  type DecisionEntry,
  type DocChange,
  type Proposal,
  type SlackMessage,
  type WeeklyDigest,
} from '@mindblown/core';
import * as mapDb from '../db/maps.js';
import * as docChangesDb from '../db/docChanges.js';
import * as routesDb from '../db/askRoutes.js';
import * as slackDb from '../db/slack.js';
import * as weeklyDb from '../db/weeklyDigests.js';
import * as digestMailsDb from '../db/digestMails.js';
import * as ideaDb from '../db/ideaGiverMails.js';
import { emailConfigured, escapeHtml, sendEmail } from '../lib/email.js';
import { postDm, slackConfigured } from '../lib/slack.js';
import { localDay, localHour } from '../lib/localDay.js';
import { collectDecisions, listDecisions } from './decisions.js';
import { listProposals } from './proposals.js';
import { asksForMe } from './askRouting.js';
import { isReader } from './readerVisibility.js';
import { hiddenReasons, readerGateForMap } from './repoDocs.js';
import { DIGEST_MAX_ATTEMPTS, digestConfig, type DigestConfig } from './digestMail.js';

const FRONTEND_URL = (process.env.FRONTEND_URL ?? 'http://localhost:5180').replace(/\/+$/, '');

export const weeklyWikiUrl = (mapId: string) => `${FRONTEND_URL}/?map=${mapId}&view=wiki`;
const pageUrl = (mapId: string, path: string) => `${weeklyWikiUrl(mapId)}&page=${encodeURIComponent(path)}`;
/** Where a person opts out (their own Settings, per map). */
export const weeklySettingsUrl = `${FRONTEND_URL}/?settings=daily-mail`;

/** What one map's week holds for everyone; read once per map and run. */
export interface MapWeek {
  mapId: string;
  mapName: string;
  nodes: Array<{ id: string; parentId: string | null; text: string; completedAt: string | null }>;
  docChanges: DocChange[];
  proposals: Proposal[];
  decisions: DecisionEntry[];
}

export async function readMapWeek(mapId: string, now: Date): Promise<MapWeek | null> {
  const data = await mapDb.getMap(mapId);
  if (!data) return null;
  const { since } = weekWindow(now);
  const [docChanges, proposals, decisions] = await Promise.all([
    docChangesDb.mergedSince([mapId], since),
    listProposals(mapId),
    collectDecisions(mapId),
  ]);
  return {
    mapId,
    mapName: data.map.name,
    nodes: data.nodes.map((n) => ({ id: n.id, parentId: n.parentId, text: n.text, completedAt: n.completedAt })),
    docChanges,
    proposals,
    decisions,
  };
}

/** The week of `week` as `userId` may see it. */
export async function weeklyForMember(week: MapWeek, userId: string, now: Date): Promise<WeeklyDigest> {
  const { mapId } = week;
  const reader = await isReader(mapId, userId);
  // Pages hidden from readers: the same gate the wiki uses.
  const hidden = new Set<string>();
  if (reader) {
    const paths = [...new Set([...week.docChanges.map((c) => c.path), ...week.proposals.flatMap((p) => (p.anchor ? [p.anchor.docPath] : []))])];
    if (paths.length > 0) {
      const gate = await readerGateForMap(mapId, userId);
      (await hiddenReasons(gate, paths)).forEach((why, i) => why && hidden.add(paths[i]));
    }
  }
  const [decisions, asks] = await Promise.all([
    listDecisions(mapId, userId, week.decisions),
    // Best effort: without the fleet's inbox the rest of the week still goes.
    asksForMe(userId, mapId).catch(() => []),
  ]);
  const proposals = week.proposals.filter((p) => !(p.anchor && hidden.has(p.anchor.docPath)));
  return buildWeeklyDigest({
    mapId,
    mapName: week.mapName,
    now,
    nodes: week.nodes,
    docChanges: week.docChanges
      .filter((c) => !hidden.has(c.path))
      .map((c) => ({ path: c.path, heading: c.heading, created: c.created, source: c.source, mergedAt: c.mergedAt, reverted: c.revertPr !== null })),
    proposals: proposals.map((p) => ({ nodeId: p.nodeId, title: p.title, stage: p.stage, createdAt: p.createdAt, supporters: p.supporters.length })),
    mine: new Set(proposals.filter((p) => p.proposer?.kind === 'user' && p.proposer.userId === userId).map((p) => p.nodeId)),
    decisions: decisions.map((d) => ({
      id: d.id,
      source: d.source,
      title: d.title,
      decision: d.decision,
      reason: d.reason,
      by: d.by,
      at: d.at,
      nodeId: d.nodeId,
    })),
    waiting: asks.filter((a) => a.forMe).map((a) => ({ question: a.question, title: a.title, askedBy: a.askedBy, urgent: a.urgent })),
    urls: {
      wiki: weeklyWikiUrl(mapId),
      page: (path) => pageUrl(mapId, path),
      proposal: (nodeId) => proposalUrl(FRONTEND_URL, mapId, nodeId),
      decisions: weeklyWikiUrl(mapId),
    },
  });
}

export function weeklyFooter(mapName: string, weekday: number): string {
  return `You get this every ${WEEKDAY_NAMES[weekday] ?? 'week'} as a member of ${mapName}, when something changed. To stop it for this map, open Settings → Daily mail: ${weeklySettingsUrl}`;
}

export function buildWeeklyMail(d: WeeklyDigest, weekday: number): { subject: string; html: string; text: string } {
  const subject = weeklySubject(d);
  const footer = weeklyFooter(d.mapName, weekday);
  const sections = d.sections
    .map(
      (s) =>
        `<h2 style="margin:24px 0 10px;font-size:15px;font-weight:700;">${escapeHtml(s.title)}</h2>` +
        `<ul style="margin:0;padding-left:18px;">` +
        s.lines
          .map(
            (l) =>
              `<li style="margin:0 0 10px;font-size:14px;line-height:1.5;">` +
              `<a href="${escapeHtml(l.url)}" style="color:#1e293b;text-decoration:none;">${escapeHtml(l.text)}</a>` +
              (l.detail ? `<div style="font-size:12px;color:#64748b;margin-top:2px;">${escapeHtml(l.detail)}</div>` : '') +
              `</li>`,
          )
          .join('') +
        (s.more > 0 ? `<li style="font-size:12px;color:#64748b;">…and ${s.more} more — <a href="${escapeHtml(weeklyWikiUrl(d.mapId))}" style="color:#4f46e5;">open the wiki</a></li>` : '') +
        `</ul>`,
    )
    .join('\n    ');
  const html = `<!DOCTYPE html>
<html>
<body style="margin:0;padding:32px 16px;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1e293b;">
  <div style="max-width:560px;margin:0 auto;background:#fff;border-radius:12px;padding:32px 28px;box-shadow:0 2px 8px rgba(0,0,0,0.04);">
    <h1 style="margin:0 0 8px;font-size:20px;font-weight:700;">${escapeHtml(subject)}</h1>
    ${sections}
    <p style="margin:28px 0 0;"><a href="${escapeHtml(weeklyWikiUrl(d.mapId))}" style="font-size:13px;color:#4f46e5;">Open the ${escapeHtml(d.mapName)} wiki</a></p>
    <p style="margin:16px 0 0;font-size:11px;color:#94a3b8;">${escapeHtml(footer)}</p>
  </div>
</body>
</html>`;
  return { subject, html, text: weeklyText(d, footer) };
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const slackLink = (url: string, text: string) => {
  const safe = slackSafeUrl(url);
  return safe ? `<${safe}|${text}>` : text;
};

/** The week as one Slack DM: a header, one section per part, the footer. */
export function buildWeeklySlack(d: WeeklyDigest, weekday: number): SlackMessage {
  const head = slackShorten(weeklySubject(d), 150);
  const blocks: unknown[] = [{ type: 'header', text: { type: 'plain_text', text: head } }];
  for (const s of d.sections) {
    const lines = s.lines.map((l) => {
      const text = slackLink(l.url, slackEscape(slackShorten(oneLine(l.text), 300)));
      return `• ${text}${l.detail ? `\n      _${slackEscape(slackShorten(oneLine(l.detail), 300))}_` : ''}`;
    });
    if (s.more > 0) lines.push(`…and ${s.more} more — ${slackLink(weeklyWikiUrl(d.mapId), 'open the wiki')}`);
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: slackShorten(`*${slackEscape(s.title)}*\n${lines.join('\n')}`, SLACK_TEXT_MAX) } });
  }
  blocks.push({
    type: 'context',
    elements: [
      {
        type: 'mrkdwn',
        text: `Every ${WEEKDAY_NAMES[weekday] ?? 'week'} for ${slackEscape(d.mapName)}. To stop it for this map: ${slackLink(weeklySettingsUrl, 'Settings → Daily mail')}`,
      },
    ],
  });
  return { text: head, blocks };
}

export type WeeklyChannel = 'slack' | 'mail';

/** The person's channel for this map: Slack when linked and not muted there, else mail; null = neither is set up. */
export async function weeklyChannel(userId: string, mapId: string, email: string | null): Promise<{ channel: WeeklyChannel; slackUserId?: string } | null> {
  if (slackConfigured()) {
    const link = await slackDb.getLink(userId);
    if (link?.verifiedAt) {
      // Muted in Slack = no weekly message for this map at all, not a switch to mail.
      if ((link.mutedMapIds ?? []).includes(mapId)) return null;
      return { channel: 'slack', slackUserId: link.slackUserId };
    }
  }
  if (emailConfigured() && email) return { channel: 'mail' };
  return null;
}

/** The weekday of a local day ("2026-12-04" → 5). */
export function weekdayOf(day: string): number {
  return new Date(`${day}T12:00:00Z`).getUTCDay();
}

export interface WeeklyRunResult {
  /** (person, map) pairs whose week this tick took. */
  checked: number;
  sent: number;
  slackSent: number;
  /** Taken, but the week held nothing for them: no message. */
  empty: number;
  errors: string[];
}

/** One tick: this week's message to every member of every map whose weekday is today. */
export async function runWeeklyDigests(now: Date = new Date(), cfg: DigestConfig = digestConfig()): Promise<WeeklyRunResult> {
  const out: WeeklyRunResult = { checked: 0, sent: 0, slackSent: 0, empty: 0, errors: [] };
  if ((!emailConfigured() && !slackConfigured()) || localHour(now, cfg.timeZone) < cfg.hour) return out;
  const day = localDay(now, cfg.timeZone);
  for (const map of await weeklyDb.mapsDueOn(weekdayOf(day))) {
    try {
      await runMap(map.id, day, now, out);
    } catch (err) {
      out.errors.push(`map ${map.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return out;
}

async function runMap(mapId: string, day: string, now: Date, out: WeeklyRunResult): Promise<void> {
  const rows = await weeklyDb.mapRows(mapId);
  const due = (await routesDb.listMapMembers(mapId)).filter((m) => {
    const r = rows.get(m.userId);
    return !r || (r.enabled && r.lastSentOn !== day);
  });
  if (due.length === 0) return;
  const settings = await weeklyDb.getMapWeekly(mapId);
  const week = await readMapWeek(mapId, now);
  if (!settings || !week) return;
  for (const m of due) {
    try {
      // Whoever switched the daily mail off gets no weekly one either.
      if (!(await digestMailsDb.getDigestMailEnabled(m.userId))) continue;
      const digest = await weeklyForMember(week, m.userId, now);
      if (!(await weeklyDb.claimWeek(m.userId, mapId, day))) continue;
      out.checked++;
      if (digest.sections.length === 0) {
        out.empty++;
        continue;
      }
      const ch = await weeklyChannel(m.userId, mapId, m.email);
      if (!ch) continue;
      let res: { ok: boolean; error?: string };
      if (ch.channel === 'slack') {
        res = await postDm(ch.slackUserId!, buildWeeklySlack(digest, settings.weekday));
        if (res.ok) out.slackSent++;
      } else {
        res = await sendEmail({ to: m.email, ...buildWeeklyMail(digest, settings.weekday) });
        if (res.ok) out.sent++;
      }
      if (!res.ok) {
        const previous = rows.get(m.userId)?.lastSentOn ?? null;
        const { attempts, released } = await weeklyDb.releaseWeek(m.userId, mapId, day, previous, DIGEST_MAX_ATTEMPTS);
        out.errors.push(
          `user ${m.userId} map ${mapId}: weekly ${ch.channel} failed (attempt ${attempts}/${DIGEST_MAX_ATTEMPTS}${released ? ', retry next tick' : ', giving up this week'}): ${res.error ?? 'unknown error'}`,
        );
      }
    } catch (err) {
      out.errors.push(`user ${m.userId} map ${mapId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export interface WeeklyPreview {
  userId: string;
  mapEnabled: boolean;
  weekday: number;
  /** The person opted out of this map's message. */
  optedOut: boolean;
  /** Where it would go now; null = no channel set up. */
  channel: WeeklyChannel | null;
  /** False = an empty week: nothing would be sent. */
  wouldSend: boolean;
  digest: WeeklyDigest;
  subject: string;
  text: string;
  html: string;
}

/** The message `userId` would get for the past week on this map, built now. The caller checked access. */
export async function previewWeekly(mapId: string, userId: string, now: Date = new Date()): Promise<WeeklyPreview | null> {
  const [settings, week, brief, rows] = await Promise.all([
    weeklyDb.getMapWeekly(mapId),
    readMapWeek(mapId, now),
    routesDb.getUserBrief(userId),
    weeklyDb.personRows(userId, [mapId]),
  ]);
  if (!settings || !week || !brief) return null;
  const digest = await weeklyForMember(week, userId, now);
  const mail = buildWeeklyMail(digest, settings.weekday);
  const ch = await weeklyChannel(userId, mapId, brief.email);
  const optedOut = rows.get(mapId)?.enabled === false || !(await digestMailsDb.getDigestMailEnabled(userId));
  return {
    userId,
    mapEnabled: settings.enabled,
    weekday: settings.weekday,
    optedOut,
    channel: ch?.channel ?? null,
    wouldSend: settings.enabled && !optedOut && brief.kind === 'person' && digest.sections.length > 0,
    digest,
    ...mail,
  };
}

/** One map in the person's own settings. */
export interface MyWeeklyMap {
  mapId: string;
  mapName: string;
  /** The owner's switch for the map. */
  mapEnabled: boolean;
  weekday: number;
  /** The person's own switch for this map. */
  enabled: boolean;
  /** Where it would go now (Slack DM or mail); null = neither is set up, or Slack is muted for this map. */
  channel: WeeklyChannel | null;
  /** My page 7/7: the person is this map's idea-giver — they get the short mail too. */
  ideaGiver: boolean;
  /** Their switch for that short mail (only meaningful for an idea-giver). */
  ideaMail: boolean;
}

/** The weekly message on each live map the person is on, with their switch. */
export async function myWeekly(userId: string): Promise<MyWeeklyMap[]> {
  const live = (await mapDb.listMapsForUser(userId)).filter((m) => !m.archivedAt);
  const ids = live.map((m) => m.id);
  const [rows, brief, ideaGiverOn, ideaRows] = await Promise.all([
    weeklyDb.personRows(userId, ids),
    routesDb.getUserBrief(userId),
    ideaDb.ideaGiverMapIds(userId, ids),
    ideaDb.personRows(userId, ids),
  ]);
  const out: MyWeeklyMap[] = [];
  for (const m of live) {
    const s = await weeklyDb.getMapWeekly(m.id);
    if (!s) continue;
    const ch = await weeklyChannel(userId, m.id, brief?.email ?? null);
    out.push({
      mapId: m.id,
      mapName: m.name,
      mapEnabled: s.enabled,
      weekday: s.weekday,
      enabled: rows.get(m.id)?.enabled ?? true,
      channel: ch?.channel ?? null,
      ideaGiver: ideaGiverOn.has(m.id),
      ideaMail: ideaRows.get(m.id)?.enabled ?? true,
    });
  }
  return out.sort((a, b) => a.mapName.localeCompare(b.mapName));
}

export interface WeeklyMember {
  userId: string;
  name: string;
  permission: 'view' | 'edit' | 'admin';
  optedOut: boolean;
}

/** The map's members with their opt-out — for the admin's preview picker. */
export async function weeklyMembers(mapId: string): Promise<WeeklyMember[]> {
  const [members, rows] = await Promise.all([routesDb.listMapMembers(mapId), weeklyDb.mapRows(mapId)]);
  return members
    .map((m) => ({ userId: m.userId, name: m.name, permission: m.permission, optedOut: rows.get(m.userId)?.enabled === false }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Is this user one of the map's members (owner or a grant, not a fleet user)? */
export async function isWeeklyMember(mapId: string, userId: string): Promise<boolean> {
  return (await routesDb.listMapMembers(mapId)).some((m) => m.userId === userId);
}
