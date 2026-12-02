/**
 * "This is wrong" (Showcase 8/12): under every chapter paragraph and dive
 * a reader says how it should be. The map's AI checks the text against its
 * sources and says which case it is:
 *
 *   product — the text matches the code: what the reader wants is a change
 *             to the product → a normal ticket on the map, reported by the
 *             reader (their trust decides whether it waits for approval);
 *             the paragraph shows "Change requested · #N" until it is done,
 *             then it is flagged for a rewrite (Showcase 10/12);
 *   text    — the text misdescribes the code → a text-fix suggestion with
 *             the AI's wording, for the owner to decide (Showcase 9/12).
 *
 * The reader confirms or switches. With aiPolicy none there is no check:
 * the reader picks.
 */
import type { ExternalLink } from './types.js';
import type { ShowcaseSuggestion } from './showcase.js';

export type ShowcaseWrongCase = 'product' | 'text';
export const SHOWCASE_WRONG_CASES: readonly ShowcaseWrongCase[] = ['product', 'text'];

/** Tag on the tickets "This is wrong" files, and on their parent. */
export const SHOWCASE_CHANGE_TAG = 'showcase-change';
/** The node under the root the change tickets are filed under (made on first use). */
export const SHOWCASE_CHANGES_PARENT = 'Change requests from the showcase';

/** What is wrong: a chapter paragraph (null = the whole chapter), or a dive. */
export interface ShowcaseWrongTarget {
  chapterId?: string | null;
  paragraph?: number | null;
  diveId?: string | null;
}

/** POST …/showcase/wrong/check */
export interface ShowcaseWrongCheckInput extends ShowcaseWrongTarget {
  /** "How should it be?" — the reader's words. */
  wanted: string;
}

/** The check's answer. */
export interface ShowcaseWrongCheck {
  /** The AI's call; null = not checked (No AI on the map, or the model failed): the reader picks. */
  verdict: ShowcaseWrongCase | null;
  /** Why this case — or why there was no check. */
  reason: string;
  /** A ticket title for the product case, editable. */
  title: string;
  /** The new wording for the text case (the paragraph, or the dive's whole body); null when the AI gave none. */
  proposedText: string | null;
  /** The repo files the text was checked against. */
  files: string[];
}

/** POST …/showcase/wrong — the reader's confirmed case. */
export interface ShowcaseWrongInput extends ShowcaseWrongCheckInput {
  case: ShowcaseWrongCase;
  /** product: the ticket title (default drafted from `wanted`). */
  title?: string;
  /** text: the new wording (required). */
  proposedText?: string;
  /** The files the check read, quoted in the ticket. */
  files?: string[];
  /** The check's reason, quoted in the ticket. */
  reason?: string;
}

/** A ticket "This is wrong" filed against a paragraph or a dive. */
export interface ShowcaseChangeRequest {
  id: string;
  showcaseId: string;
  chapterId: string;
  /** null = the whole chapter, or a dive. */
  paragraph: number | null;
  diveId: string | null;
  nodeId: string;
  requestedBy: string | null;
  createdAt: string;
  /** When the ticket was seen done and the section flagged for a rewrite; null = still open. */
  doneAt: string | null;
  /** The ticket as every reader sees it on the badge. */
  ticket: { text: string; ref: string | null; url: string | null };
}

export type ShowcaseWrongOutcome =
  | {
      case: 'product';
      node: { id: string; text: string };
      request: ShowcaseChangeRequest;
      /** The reader is not trusted on the map: the ticket waits for an approver. */
      waitsForApproval: boolean;
    }
  | { case: 'text'; suggestion: ShowcaseSuggestion };

const MAX_WANTED = 4_000;
const MAX_TITLE = 200;
const MAX_TEXT = 100_000;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Why this check (or, with `confirmed`, this report) is not acceptable, or null. */
export function validateShowcaseWrongInput(input: unknown, confirmed: boolean): string | null {
  if (!isObject(input)) return 'the report is an object';
  const { chapterId, paragraph, diveId, wanted } = input;
  const hasDive = typeof diveId === 'string' && diveId.length > 0;
  const hasChapter = typeof chapterId === 'string' && chapterId.length > 0;
  if (hasDive === hasChapter) return 'name either a chapter (chapterId, paragraph) or a dive (diveId)';
  if (hasDive && paragraph != null) return 'a dive is reported as a whole: no paragraph';
  if (paragraph != null && (!Number.isInteger(paragraph) || (paragraph as number) < 0)) return 'paragraph is a whole number from 0';
  if (typeof wanted !== 'string' || !wanted.trim()) return 'say how it should be (wanted)';
  if (wanted.length > MAX_WANTED) return `wanted is at most ${MAX_WANTED} characters`;
  if (!confirmed) return null;
  if (!SHOWCASE_WRONG_CASES.includes(input.case as ShowcaseWrongCase)) return `case is one of ${SHOWCASE_WRONG_CASES.join(', ')}`;
  if (input.title !== undefined && (typeof input.title !== 'string' || input.title.length > MAX_TITLE)) return `title is text of at most ${MAX_TITLE} characters`;
  if (input.case === 'text') {
    if (typeof input.proposedText !== 'string' || !input.proposedText.trim()) return 'a text fix needs the new wording (proposedText)';
    if (input.proposedText.length > MAX_TEXT) return `proposedText is at most ${MAX_TEXT} characters`;
  }
  if (input.reason !== undefined && (typeof input.reason !== 'string' || input.reason.length > MAX_WANTED)) return `reason is text of at most ${MAX_WANTED} characters`;
  if (input.files !== undefined && (!Array.isArray(input.files) || !input.files.every((f) => typeof f === 'string'))) return 'files is a list of repo paths';
  return null;
}

/** A ticket title from the reader's words, when the AI drafted none. */
export function showcaseWrongTitle(wanted: string): string {
  const one = wanted.replace(/\s+/g, ' ').trim();
  const max = 90;
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** The model's answer to the check, or null when it is not the JSON asked for. */
export function parseShowcaseWrongReply(raw: string): Omit<ShowcaseWrongCheck, 'files'> & { files: string[] } | null {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!isObject(v) || (v.verdict !== 'product' && v.verdict !== 'text')) return null;
  const str = (x: unknown) => (typeof x === 'string' ? x.trim() : '');
  return {
    verdict: v.verdict,
    reason: str(v.reason),
    title: str(v.title).slice(0, MAX_TITLE),
    proposedText: str(v.proposedText) || null,
    files: Array.isArray(v.files) ? v.files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0).map((f) => f.trim()) : [],
  };
}

/** The ticket's description: the text quoted, the reader's words, the AI's reason, the files checked, the showcase link. */
export function showcaseChangeTicketBody(p: {
  where: string;
  quote: string;
  wanted: string;
  reason: string | null;
  files: string[];
  link: string;
}): string {
  const quote = (s: string) => `> ${s.trim().replace(/\n/g, '\n> ')}`;
  return [
    `A reader of the showcase says this is not how it should be — a change to the product, not to the text.`,
    '',
    `**What the showcase says** (${p.where}):`,
    '',
    quote(p.quote),
    '',
    `**How it should be:**`,
    '',
    quote(p.wanted),
    ...(p.reason ? ['', `**The check against the code:** ${p.reason}`] : []),
    '',
    `**Files checked:** ${p.files.length > 0 ? p.files.map((f) => `\`${f}\``).join(', ') : 'none'}`,
    '',
    `Showcase: ${p.link}`,
  ].join('\n');
}

/** "#42" from a ticket's forge issue link, else null. */
export function ticketRef(links: Pick<ExternalLink, 'externalId' | 'url' | 'isPullRequest'>[]): { ref: string; url: string } | null {
  for (const l of links) {
    if (l.isPullRequest) continue;
    const m = /#(\d+)$/.exec(l.externalId);
    if (m) return { ref: `#${m[1]}`, url: l.url };
  }
  return null;
}

/** The badge on a paragraph with an open change request. */
export function changeRequestBadge(r: Pick<ShowcaseChangeRequest, 'ticket'>): string {
  return `Change requested · ${r.ticket.ref ?? `“${showcaseWrongTitle(r.ticket.text)}”`}`;
}
