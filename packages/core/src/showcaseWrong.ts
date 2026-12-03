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
 *
 * Wiki 4/5: the same on every paragraph of a wiki page (the repo's docs,
 * Wiki tab). The target is `{ docPath, quote }` — the paragraph as it
 * stands in the file. The text case there is a docs change through the
 * Showcase 15 path (askDocs.ts: same guards, merged on its own or a PR);
 * the product case the same ticket, badged on that paragraph until done.
 * With aiPolicy none a wiki report is a ticket straight away.
 */
import type { ExternalLink } from './types.js';
import type { ShowcaseSuggestion } from './showcase.js';
import type { DocChange } from './askDocs.js';

export type ShowcaseWrongCase = 'product' | 'text';
export const SHOWCASE_WRONG_CASES: readonly ShowcaseWrongCase[] = ['product', 'text'];

/** Tag on the tickets "This is wrong" files, and on their parent. */
export const SHOWCASE_CHANGE_TAG = 'showcase-change';
/** The node under the root the change tickets are filed under (made on first use). */
export const SHOWCASE_CHANGES_PARENT = 'Change requests from the showcase';

/** What is wrong: a chapter paragraph (null = the whole chapter), a dive, or a paragraph of a wiki page. */
export interface ShowcaseWrongTarget {
  chapterId?: string | null;
  paragraph?: number | null;
  diveId?: string | null;
  /** A wiki page (a markdown file of the repo, e.g. docs/glossary.md) — with `quote`. */
  docPath?: string | null;
  /** The paragraph of `docPath` as it stands in the file, verbatim. */
  quote?: string | null;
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
  /**
   * A wiki page: the check found the complaint is about ANOTHER block of the
   * page (e.g. the table above the paragraph the link sat under) — that
   * block, verbatim as it stands in the file. The report goes there, as a
   * text fix. Absent / null: the text reported is the one meant.
   */
  quote?: string | null;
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
  /** The check's reason, quoted in the ticket (and, for a wiki text fix, in the PR body). */
  reason?: string;
  /**
   * The check's verdict the reader saw. A wiki text fix against a "product"
   * verdict is the reader overriding the check: the PR body says so and it
   * never merges on its own.
   */
  checkVerdict?: ShowcaseWrongCase | null;
}

/** A ticket "This is wrong" filed against a paragraph, a dive, or a paragraph of a wiki page. */
export interface ShowcaseChangeRequest {
  id: string;
  /** null for a wiki page. */
  showcaseId: string | null;
  /** null for a wiki page. */
  chapterId: string | null;
  /** null = the whole chapter, a dive, or a wiki page. */
  paragraph: number | null;
  diveId: string | null;
  /** The wiki page; null for a chapter or a dive. */
  docPath: string | null;
  /** The wiki paragraph as it stood when filed — the badge sits on the paragraph that still reads so. */
  quote: string | null;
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
  | { case: 'text'; suggestion: ShowcaseSuggestion }
  /** A wiki page: the fix is a docs change (merged on its own, or a PR waiting, or refused). */
  | { case: 'text'; docChange: DocChange };

const MAX_WANTED = 4_000;
const MAX_TITLE = 200;
const MAX_TEXT = 100_000;
const MAX_QUOTE = 20_000;
const MAX_DOC_PATH = 500;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Why this check (or, with `confirmed`, this report) is not acceptable, or null. */
export function validateShowcaseWrongInput(input: unknown, confirmed: boolean): string | null {
  if (!isObject(input)) return 'the report is an object';
  const { chapterId, paragraph, diveId, docPath, quote, wanted } = input;
  const hasDive = typeof diveId === 'string' && diveId.length > 0;
  const hasChapter = typeof chapterId === 'string' && chapterId.length > 0;
  const hasDoc = docPath != null && docPath !== '';
  if ([hasDive, hasChapter, hasDoc].filter(Boolean).length !== 1) {
    return 'name either a chapter (chapterId, paragraph), a dive (diveId) or a wiki page (docPath, quote)';
  }
  if (hasDive && paragraph != null) return 'a dive is reported as a whole: no paragraph';
  if (hasDoc) {
    if (typeof docPath !== 'string' || docPath.length > MAX_DOC_PATH) return 'docPath is a repo path';
    if (paragraph != null) return 'a wiki paragraph is named by its text (quote), not a number';
    if (typeof quote !== 'string' || !quote.trim()) return 'a wiki page needs the paragraph that is wrong (quote)';
    if (quote.length > MAX_QUOTE) return `quote is at most ${MAX_QUOTE} characters`;
  } else if (quote != null) {
    return 'quote goes with a wiki page (docPath)';
  }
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
  if (input.checkVerdict != null && !SHOWCASE_WRONG_CASES.includes(input.checkVerdict as ShowcaseWrongCase)) return `checkVerdict is one of ${SHOWCASE_WRONG_CASES.join(', ')} or null`;
  return null;
}

/** A ticket title from the reader's words, when the AI drafted none. */
export function showcaseWrongTitle(wanted: string): string {
  const one = wanted.replace(/\s+/g, ' ').trim();
  const max = 90;
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** The model's answer to the check, or null when it is not the JSON asked for. */
export function parseShowcaseWrongReply(raw: string): (Omit<ShowcaseWrongCheck, 'files' | 'quote'> & { files: string[]; anchor: string | null }) | null {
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
  const reason = str(v.reason);
  // The headline comes from the verdict, the explanation from the reason: a
  // reply whose own "does the text match the code" says the opposite of its
  // verdict contradicts itself — no verdict, the reader picks.
  const matches = typeof v.textMatchesCode === 'boolean' ? v.textMatchesCode : null;
  const contradicts = matches !== null && (matches ? v.verdict === 'text' : v.verdict === 'product');
  return {
    verdict: contradicts ? null : v.verdict,
    reason: contradicts ? `The check contradicted itself, so there is no suggestion — pick the case yourself.${reason ? ` What it said: ${reason}` : ''}` : reason,
    title: str(v.title).slice(0, MAX_TITLE),
    proposedText: str(v.proposedText) || null,
    files: Array.isArray(v.files) ? v.files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0).map((f) => f.trim()) : [],
    anchor: str(v.anchor) || null,
  };
}

const FENCE = /^\s{0,3}(```|~~~)/;

/**
 * The block of a markdown page around `offset`, verbatim, as the Wiki tab
 * cuts it for "This is wrong": a fenced code block whole, a heading line on
 * its own, else the run of non-blank lines (a paragraph, a table).
 */
export function docBlockAt(text: string, offset: number): string | null {
  if (offset < 0 || offset >= text.length) return null;
  const lines = text.split('\n');
  type Block = { from: number; to: number };
  const blocks: Block[] = [];
  let pos = 0;
  let cur: Block | null = null;
  let fence: string | null = null;
  const close = () => {
    if (cur) blocks.push(cur);
    cur = null;
  };
  for (const line of lines) {
    const from = pos;
    const to = pos + line.length;
    pos = to + 1;
    const f = FENCE.exec(line);
    if (fence) {
      cur!.to = to;
      if (f && f[1] === fence) {
        fence = null;
        close();
      }
      continue;
    }
    if (f) {
      close();
      fence = f[1];
      cur = { from, to };
      continue;
    }
    if (!line.trim()) {
      close();
      continue;
    }
    if (/^\s{0,3}#{1,6}\s/.test(line)) {
      close();
      blocks.push({ from, to });
      continue;
    }
    if (cur) cur.to = to;
    else cur = { from, to };
  }
  close();
  const hit = blocks.find((b) => offset >= b.from && offset <= b.to);
  return hit ? text.slice(hit.from, hit.to) : null;
}

/**
 * Where a wiki report belongs. The check may say the complaint is about
 * another block of the page than the one the link sat under (`anchor`, a
 * piece of that block as the page has it): the report moves to that whole
 * block, and it is a text fix — the reader's complaint names text the page
 * has, just not where they clicked. Null: it stays where it was filed (no
 * anchor, the same block, or text the page does not hold).
 */
export function reanchorWrongReport(pageText: string, quote: string, anchor: string | null): string | null {
  const a = anchor?.trim();
  if (!a) return null;
  const at = pageText.indexOf(a);
  if (at < 0) return null;
  const block = docBlockAt(pageText, at);
  if (!block || block.trim() === quote.trim() || block.includes(quote.trim())) return null;
  return block;
}

/** The ticket's description: the text quoted, the reader's words, the AI's reason, the files checked, the showcase (or wiki) link. */
export function showcaseChangeTicketBody(p: {
  where: string;
  quote: string;
  wanted: string;
  reason: string | null;
  files: string[];
  link: string;
  /** Where the text was read; default the showcase. */
  from?: 'showcase' | 'wiki';
}): string {
  const quote = (s: string) => `> ${s.trim().replace(/\n/g, '\n> ')}`;
  const wiki = p.from === 'wiki';
  return [
    `A reader of the ${wiki ? 'wiki' : 'showcase'} says this is not how it should be — a change to the product, not to the text.`,
    '',
    `**What the ${wiki ? 'wiki' : 'showcase'} says** (${p.where}):`,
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
    `${wiki ? 'Wiki' : 'Showcase'}: ${p.link}`,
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
