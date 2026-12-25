/**
 * What a check of an open ask found (Questions 3): a recommendation — one of
 * the ask's options, or free text — or the verdict that the ask is moot, with
 * the reason in plain words, the evidence looked at, and when and by whom.
 *
 * Two writers: the fleet's check pass (MCP recommend_ask, PUT …/asks/:askId/check)
 * and MindBlown's own daily AI check (askObsolete.ts), whose "Probably
 * obsolete" verdict is a moot check without evidence. A suggestion only: it
 * never answers or closes the ask.
 */
import type { Ask } from './asks.js';
import type { AskObsoleteHint } from './askObsolete.js';

/** A check older than this is shown as stale. */
export const ASK_CHECK_STALE_HOURS = 24;

export const ASK_CHECK_TEXT_MAX = 500;
export const ASK_CHECK_REASON_MAX = 600;
export const ASK_CHECK_EVIDENCE_MAX = 10;
export const ASK_CHECK_EVIDENCE_LINE_MAX = 300;
export const ASK_CHECK_BY_MAX = 100;

export type AskCheckVerdict = 'recommend' | 'moot';

/** Why a check is stale: the ask (its wording, options or ticket) changed since, or it is older than ASK_CHECK_STALE_HOURS. */
export type AskCheckStale = 'changed' | 'old';

export interface AskCheck {
  verdict: AskCheckVerdict;
  /** An option of the ask, spelled as the option, or free text; null when moot. */
  recommendation: string | null;
  /** 1–3 sentences in plain words — for `moot`, why the ask no longer applies. */
  reason: string;
  /** What was checked and what it showed, one line each. */
  evidence: string[];
  checkedAt: string;
  checkedBy: string;
  /** Null = current. */
  stale: AskCheckStale | null;
}

/** What a writer sends: `recommendation` or `moot: true`, with the reason. */
export interface AskCheckInput {
  recommendation?: string;
  moot?: boolean;
  reason: string;
  evidence?: string[];
  /** When the evidence was looked at (ISO 8601); default now. */
  checkedAt?: string;
  checkedBy?: string;
}

/** A checked input: what is stored. */
export type AskCheckValues = Omit<AskCheck, 'stale' | 'checkedBy'> & { checkedBy: string | null };

const oneLine = (v: string) => v.replace(/\s+/g, ' ').trim();

/** Validate a writer's input against the ask's options. A string is the reason it is refused. */
export function parseAskCheckInput(raw: unknown, options: readonly string[], now: Date = new Date()): AskCheckValues | string {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (o.moot !== undefined && o.moot !== null && typeof o.moot !== 'boolean') return 'moot must be a boolean';
  if (o.recommendation !== undefined && o.recommendation !== null && typeof o.recommendation !== 'string') return 'recommendation must be a string';
  const text = typeof o.recommendation === 'string' ? oneLine(o.recommendation) : '';
  const moot = o.moot === true;
  if (moot === !!text) return 'Pass either recommendation (an option of the ask, or free text) or moot: true';
  if (text.length > ASK_CHECK_TEXT_MAX) return `recommendation is over ${ASK_CHECK_TEXT_MAX} characters`;
  const reason = typeof o.reason === 'string' ? oneLine(o.reason) : '';
  if (!reason) return 'reason is required: 1–3 sentences in plain words';
  if (reason.length > ASK_CHECK_REASON_MAX) return `reason is over ${ASK_CHECK_REASON_MAX} characters — 1–3 sentences`;
  const list = o.evidence ?? [];
  if (!Array.isArray(list) || list.some((e) => typeof e !== 'string')) return 'evidence must be a list of strings';
  const evidence = (list as string[]).map(oneLine).filter(Boolean);
  if (evidence.length > ASK_CHECK_EVIDENCE_MAX) return `evidence has over ${ASK_CHECK_EVIDENCE_MAX} lines`;
  if (evidence.some((e) => e.length > ASK_CHECK_EVIDENCE_LINE_MAX)) return `an evidence line is over ${ASK_CHECK_EVIDENCE_LINE_MAX} characters`;
  let at = now.getTime();
  if (o.checkedAt !== undefined && o.checkedAt !== null) {
    const t = typeof o.checkedAt === 'string' ? Date.parse(o.checkedAt) : NaN;
    if (Number.isNaN(t)) return 'checkedAt must be an ISO 8601 time';
    // A writer's clock ahead of ours must not keep the check fresh for longer.
    at = Math.min(t, at);
  }
  if (o.checkedBy !== undefined && o.checkedBy !== null && typeof o.checkedBy !== 'string') return 'checkedBy must be a string';
  const by = typeof o.checkedBy === 'string' ? oneLine(o.checkedBy).slice(0, ASK_CHECK_BY_MAX) : '';
  return {
    verdict: moot ? 'moot' : 'recommend',
    recommendation: moot ? null : (options.find((x) => oneLine(x).toLowerCase() === text.toLowerCase()) ?? text),
    reason,
    evidence,
    checkedAt: new Date(at).toISOString(),
    checkedBy: by || null,
  };
}

/**
 * What a check read of the ask itself: wording and options. The waiting time
 * the collector and the stalled check print into the question ("[idle 30h]",
 * "for 3 days") moves on its own and is no change.
 */
export function askCheckFingerprint(ask: Pick<Ask, 'question' | 'options'>): string {
  const question = oneLine(ask.question.replace(/\[idle [^\]]*\]/gi, '').replace(/\b\d+\s?(?:h|hours?|d|days?)\b/gi, '#'));
  return JSON.stringify([question, ask.options ?? []]);
}

/** Older than ASK_CHECK_STALE_HOURS, or than the ask's last change. */
export function askCheckStale(checkedAt: string, changed: boolean, now: Date): AskCheckStale | null {
  if (changed) return 'changed';
  return now.getTime() - Date.parse(checkedAt) > ASK_CHECK_STALE_HOURS * 3_600_000 ? 'old' : null;
}

/** The daily AI check's "Probably obsolete" as a moot check. It is only passed while its ticket is unchanged. */
export function mootFromHint(hint: AskObsoleteHint, now: Date): AskCheck {
  return {
    verdict: 'moot',
    recommendation: null,
    reason: hint.reason,
    evidence: [],
    checkedAt: hint.checkedAt,
    checkedBy: `AI check (${hint.provider === 'anthropic' ? 'Claude' : hint.provider})`,
    stale: askCheckStale(hint.checkedAt, false, now),
  };
}

/** The one check an ask shows: the newer of the two, but never one the ask has moved past while the other still holds. */
export function currentAskCheck(written: AskCheck | null, daily: AskCheck | null): AskCheck | null {
  if (!written || !daily) return written ?? daily;
  if (written.stale === 'changed') return daily;
  return Date.parse(daily.checkedAt) > Date.parse(written.checkedAt) ? daily : written;
}

/** "Probably obsolete: <reason>" — a moot verdict on every surface, next to the Obsolete button. */
export function mootText(check: Pick<AskCheck, 'reason'>): string {
  const reason = check.reason.trim();
  return reason ? `Probably obsolete: ${reason}` : 'Probably obsolete';
}

export function askCheckStaleText(stale: AskCheckStale): string {
  return stale === 'changed' ? 'the question or its ticket changed since' : `older than ${ASK_CHECK_STALE_HOURS} h`;
}

/** `2026-12-25 14:03 UTC` */
export function askCheckTime(checkedAt: string): string {
  return `${checkedAt.slice(0, 16).replace('T', ' ')} UTC`;
}

/** A check as the text lines list_asks and list_my_asks print. */
export function askCheckLines(c: AskCheck): string[] {
  const head = c.verdict === 'moot' ? `⚠ ${mootText(c)} (AI suggestion)` : `Recommendation (AI suggestion): ${c.recommendation} — ${c.reason}`;
  const lines = [head];
  if (c.evidence.length > 0) lines.push(`Evidence: ${c.evidence.join(' · ')}`);
  lines.push(`Checked ${askCheckTime(c.checkedAt)} by ${c.checkedBy}${c.stale ? ` · STALE: ${askCheckStaleText(c.stale)}` : ''}`);
  return lines;
}
