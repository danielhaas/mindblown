/**
 * Transactional email over SMTP via nodemailer. Never throws — errors are
 * logged and returned as `{ ok: false }` — so share flows are never blocked
 * by the mail server, and callers that care can see a failure. When SMTP_HOST is unset
 * (dev), logs what would have been sent and skips the connection.
 */

import { eq } from 'drizzle-orm';
import nodemailer, { type Transporter } from 'nodemailer';
import { db } from '../db/connection.js';
import { users, maps, showcases } from '../db/schema.js';

const SMTP_HOST = process.env.SMTP_HOST;
const SMTP_PORT = Number(process.env.SMTP_PORT ?? 587);
const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASS = process.env.SMTP_PASS;
// `secure: true` is implicit TLS (port 465). Everything else (587, 25) uses
// STARTTLS, which nodemailer negotiates automatically. Override with
// SMTP_SECURE=true/false if your server is unusual.
const SMTP_SECURE = process.env.SMTP_SECURE
  ? process.env.SMTP_SECURE === 'true'
  : SMTP_PORT === 465;

const MAIL_FROM = process.env.MAIL_FROM ?? 'MindBlown <noreply@project.li>';
const FRONTEND_URL = process.env.FRONTEND_URL ?? 'http://localhost:5180';

let transporter: Transporter | null = null;
if (SMTP_HOST) {
  transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_SECURE,
    auth: SMTP_USER && SMTP_PASS ? { user: SMTP_USER, pass: SMTP_PASS } : undefined,
  });
  console.log(`[email] SMTP transport ready (${SMTP_HOST}:${SMTP_PORT}, secure=${SMTP_SECURE})`);
}

// ── Low-level sender ──────────────────────────────────────────────

/** False without SMTP_HOST: sendEmail only logs. */
export function emailConfigured(): boolean {
  return transporter !== null;
}

export interface EmailInput {
  to: string;
  subject: string;
  html: string;
  text?: string;
}

export type SendEmailResult = { ok: true } | { ok: false; error: string };

/**
 * Never throws: a failed send is logged and comes back as `{ ok: false }`,
 * so fire-and-forget callers can ignore the result and callers that care
 * (the daily mail, #602) can react. Dev mode (no SMTP_HOST) counts as ok.
 */
export async function sendEmail(input: EmailInput): Promise<SendEmailResult> {
  if (!transporter) {
    console.log(
      `[email] (dev mode, no SMTP_HOST) would send to ${input.to}: ${input.subject}`,
    );
    return { ok: true };
  }
  try {
    const info = await transporter.sendMail({
      from: MAIL_FROM,
      to: input.to,
      subject: input.subject,
      html: input.html,
      text: input.text,
    });
    console.log(`[email] sent to ${input.to} (messageId=${info.messageId})`);
    return { ok: true };
  } catch (err) {
    console.warn('[email] Send failed:', err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ── Share-invitation email ────────────────────────────────────────

export interface MapInvitationInput {
  mapId: string;
  inviterId: string;
  recipientEmail: string;
  isNewUser: boolean;
  /** Onboarding 1/6: the role named to the invitee ("Contributor") — display only. */
  roleLabel?: string | null;
  /** Onboarding 1/6: the inviter's optional personal line. */
  note?: string | null;
}

/**
 * `?tour=` value for "the map's tour, no audience named" — the wiki's
 * TOUR_DEFAULT (packages/mindmap urlState.ts, Wiki 3/5).
 */
export const TOUR_PARAM_DEFAULT = 'showcase';

/**
 * Where the invite's one button lands (Onboarding 1/6): the map's wiki
 * with its tour open when the map has a published tour, otherwise the
 * wiki home. A new user gets the sign-up form first, prefilled; the map
 * params ride along so they land there once registered.
 */
export function invitationUrl(base: string, input: { mapId: string; hasTour: boolean; isNewUser: boolean; recipientEmail: string }): string {
  const params = new URLSearchParams({ map: input.mapId, view: 'wiki' });
  if (input.hasTour) params.set('tour', TOUR_PARAM_DEFAULT);
  if (input.isNewUser) {
    params.set('email', input.recipientEmail);
    params.set('mode', 'register');
  }
  return `${base}/?${params.toString()}`;
}

export interface InvitationMailContent {
  inviterName: string;
  mapName: string;
  roleLabel: string | null;
  note: string | null;
  url: string;
  isNewUser: boolean;
}

/**
 * The invite (Onboarding 1/6): who invited them, to what, as what, the
 * inviter's own line, and ONE button — "Start the tour".
 */
export function buildMapInvitationEmail(c: InvitationMailContent): { subject: string; html: string; text: string } {
  const role = c.roleLabel?.trim() || null;
  const note = c.note?.trim() || null;
  const subject = role
    ? `${c.inviterName} invited you to "${c.mapName}" as ${role}`
    : `${c.inviterName} invited you to "${c.mapName}"`;
  const actionWord = 'Start the tour';
  const asWhat = role ? ` as <strong>${escapeHtml(role)}</strong>` : '';
  const signUp = c.isNewUser ? ' Create your MindBlown account with this address, and the tour opens.' : '';
  const blurbHtml = `${escapeHtml(c.inviterName)} invited you to <strong>${escapeHtml(c.mapName)}</strong>${asWhat}, a project in MindBlown.${signUp}`;
  const noteHtml = note
    ? `<p style="margin:0 0 24px;font-size:14px;line-height:1.6;border-left:3px solid #c7d2fe;padding-left:12px;color:#334155;white-space:pre-line;">${escapeHtml(note)}<br><span style="color:#94a3b8;font-size:12px;">— ${escapeHtml(c.inviterName)}</span></p>`
    : '';
  const html = `<!DOCTYPE html>
<html>
<body style="margin:0;padding:32px 16px;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1e293b;">
  <div style="max-width:480px;margin:0 auto;background:#fff;border-radius:12px;padding:32px 28px;box-shadow:0 2px 8px rgba(0,0,0,0.04);">
    <h1 style="margin:0 0 16px;font-size:20px;font-weight:700;">MindBlown</h1>
    <p style="margin:0 0 24px;font-size:14px;line-height:1.6;">${blurbHtml}</p>
    ${noteHtml}
    <p style="margin:0 0 20px;">
      <a href="${escapeHtml(c.url)}" style="display:inline-block;background:#4f46e5;color:#fff;text-decoration:none;font-weight:600;font-size:14px;padding:10px 20px;border-radius:8px;">${actionWord}</a>
    </p>
    <p style="margin:0;font-size:11px;color:#94a3b8;word-break:break-all;">
      Or open this link: ${escapeHtml(c.url)}
    </p>
  </div>
</body>
</html>`;
  const blurbText = `${c.inviterName} invited you to "${c.mapName}"${role ? ` as ${role}` : ''}, a project in MindBlown.${signUp}`;
  const noteText = note ? `\n\n"${note}" — ${c.inviterName}` : '';
  const text = `${blurbText}${noteText}\n\n${actionWord}: ${c.url}`;
  return { subject, html, text };
}

/**
 * Fetch the inviter's name, the map's name and whether it has a published
 * tour, then send the invitation. Safe to call without awaiting — errors
 * are logged, not thrown.
 */
export async function sendMapInvitationEmail(input: MapInvitationInput): Promise<void> {
  const { mapId, inviterId, recipientEmail, isNewUser } = input;

  const [inviter] = await db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, inviterId))
    .limit(1);
  const [mapRow] = await db
    .select({ name: maps.name })
    .from(maps)
    .where(eq(maps.id, mapId))
    .limit(1);

  if (!inviter || !mapRow) return;

  const [tour] = await db
    .select({ status: showcases.status })
    .from(showcases)
    .where(eq(showcases.mapId, mapId))
    .limit(1);
  const url = invitationUrl(FRONTEND_URL, { mapId, hasTour: tour?.status === 'published', isNewUser, recipientEmail });
  const mail = buildMapInvitationEmail({
    inviterName: inviter.name,
    mapName: mapRow.name,
    roleLabel: input.roleLabel ?? null,
    note: input.note ?? null,
    url,
    isNewUser,
  });
  await sendEmail({ to: recipientEmail, ...mail });
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      case "'": return '&#39;';
      default: return c;
    }
  });
}
