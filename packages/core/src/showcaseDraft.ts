/**
 * A showcase draft file: the markdown a map's fleet writes from the code
 * ("Draft a showcase", server services/showcaseDraft.ts), which MindBlown
 * imports as the map's draft showcase when the ticket's PR merges.
 *
 * ## The file format
 *
 * The file lives at `docs/showcase-draft.md` (SHOWCASE_DRAFT_PATH) on the
 * repo's default branch. danielhaas/navy-app PR #165 is the reference
 * (`__tests__/fixtures/navy-showcase-draft.md`); the parser takes it as it is.
 *
 *     # <Project>: a guided introduction          ← title (optional)
 *
 *     *Draft for <audience>. Written from …*        ← audience (optional)
 *
 *     ## 1. <Chapter title>                         ← a chapter: every `##` heading
 *                                                     except "Open questions";
 *                                                     a leading "1." is dropped
 *     Paragraphs of markdown. A ```mermaid block and
 *     live-block markers (`:::live status`, see LIVE_BLOCKS_GUIDE in
 *     showcase.ts) stay in the body as written.
 *
 *     **Example.** A real example from the code or tests.   ← the chapter's example
 *
 *     Where this lives: `path/a.ts`, `b.ts`; test `x.test.ts`; docs: `README.md` → "Section"
 *                                                   ← the chapter's sources
 *     ### Dive: <title>                             ← a suggested dive-in topic
 *     - a point                                       (`### Dive in: …` too);
 *     - another point                                 its body runs to the next
 *     Sources: `path/c.ts`, `d.ts`                    `###` / `##` heading;
 *     ### Dive: <title>                               a heading with nothing under it
 *                                                     is a topic suggested, not written:
 *                                                     a reader's "New" topic, built on
 *                                                     demand (Showcase 7/12)
 *
 *     ## Open questions
 *     1. **Short label.** The question …            ← one question per list item
 *
 * Sources: every back-ticked path of the line. A bare file name (`b.ts`)
 * sits in the directory of the path before it in the same `;` group
 * (`path/b.ts`); `→ "Section"` after a path is that path's section.
 * Back-ticked words that are not paths (`autofillLineup`) are skipped.
 *
 * Reading time: about 200 words a minute, at least one.
 */

import type { Ask } from './asks.js';
import type { ShowcaseSource } from './showcase.js';

/** Where the fleet writes the draft, on the repo's default branch. */
export const SHOWCASE_DRAFT_PATH = 'docs/showcase-draft.md';
/** The tag on the "Draft a showcase" ticket: its merge imports the file. */
export const SHOWCASE_DRAFT_TAG = 'showcase-draft';
/** The audience when the map gives none. */
export const SHOWCASE_DEFAULT_AUDIENCE = 'a new teammate or product manager';
/**
 * The first drafts' live-block marker. Superseded by `:::live <kind>`
 * (showcase.ts LIVE_BLOCKS_GUIDE, which the draft brief now quotes);
 * splitLiveMarkers still renders this older form.
 */
export const SHOWCASE_LIVE_MARKER = '<!-- live: <what> -->';
export const SHOWCASE_LIVE_BLOCKS = ['progress', 'health', 'schedule', 'open-work', 'versions'] as const;

export interface ParsedShowcaseDive {
  title: string;
  body: string;
  sources: ShowcaseSource[];
}

export interface ParsedShowcaseChapter {
  title: string;
  /** Markdown, without the example and the "Where this lives" line. */
  body: string;
  example: string | null;
  sources: ShowcaseSource[];
  readingMinutes: number;
  dives: ParsedShowcaseDive[];
  /** Dive headings without points: topics suggested for a reader to have built (Showcase 7/12). */
  diveTopics: string[];
}

export interface ParsedShowcaseDraft {
  title: string | null;
  audience: string | null;
  chapters: ParsedShowcaseChapter[];
  openQuestions: string[];
}

export class ShowcaseDraftParseError extends Error {}

const WORDS_PER_MINUTE = 200;
const PATH_LIKE = /\/|\.[A-Za-z0-9]{1,8}$/;

/** "3. Title" → "Title". */
function stripNumber(title: string): string {
  return title.replace(/^\s*\d+[.)]\s+/, '').trim();
}

/** Paragraphs and fenced blocks of a markdown text, in order; a fence is one block. */
function blocks(lines: string[]): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  let fence: string | null = null;
  const flush = () => {
    const text = cur.join('\n').trim();
    if (text) out.push(text);
    cur = [];
  };
  for (const line of lines) {
    if (fence) {
      cur.push(line);
      if (line.trim().startsWith(fence)) {
        fence = null;
        flush();
      }
      continue;
    }
    const open = /^\s*(```+|~~~+)/.exec(line);
    if (open) {
      flush();
      fence = open[1];
      cur.push(line);
      continue;
    }
    if (!line.trim()) flush();
    else cur.push(line);
  }
  flush();
  return out;
}

/** The sources a "Where this lives:" or "Sources:" line names (see the format above). */
export function parseShowcaseSources(line: string): ShowcaseSource[] {
  const text = line.replace(/^\s*(where this lives|sources?)\s*:\s*/i, '');
  const out: ShowcaseSource[] = [];
  const seen = new Set<string>();
  for (const group of text.split(';')) {
    let dir = '';
    const re = /`([^`]+)`(\s*→\s*"([^"]+)")?/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(group))) {
      let path = m[1].trim();
      if (!PATH_LIKE.test(path) || /\s/.test(path)) continue;
      if (!path.includes('/') && dir) path = dir + path;
      const slash = path.lastIndexOf('/');
      if (path.includes('/')) dir = path.endsWith('/') ? path : path.slice(0, slash + 1);
      if (seen.has(path)) continue;
      seen.add(path);
      out.push(m[3] ? { path, section: m[3] } : { path });
    }
  }
  return out;
}

function readingMinutes(...texts: Array<string | null>): number {
  const words = texts.join(' ').split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / WORDS_PER_MINUTE));
}

function parseDive(title: string, lines: string[]): ParsedShowcaseDive {
  const kept: string[] = [];
  let sources: ShowcaseSource[] = [];
  for (const line of lines) {
    if (/^\s*sources?\s*:/i.test(line)) sources = sources.concat(parseShowcaseSources(line));
    else kept.push(line);
  }
  return { title, body: kept.join('\n').trim(), sources };
}

function parseChapter(title: string, lines: string[]): ParsedShowcaseChapter {
  const own: string[] = [];
  const dives: ParsedShowcaseDive[] = [];
  let dive: { title: string; lines: string[] } | null = null;
  let fence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const h3 = fence ? null : /^###\s+(.+?)\s*#*\s*$/.exec(line);
    if (h3) {
      if (dive) dives.push(parseDive(dive.title, dive.lines));
      const d = /^dive(?:\s+in(?:to)?)?\s*[:—–-]\s*(.+)$/i.exec(stripNumber(h3[1]));
      if (d) {
        dive = { title: d[1].trim(), lines: [] };
        continue;
      }
      dive = null;
    }
    if (dive) dive.lines.push(line);
    else own.push(line);
  }
  if (dive) dives.push(parseDive(dive.title, dive.lines));
  const written = dives.filter((d) => d.body.trim().length > 0);
  const diveTopics = dives.filter((d) => d.body.trim().length === 0).map((d) => d.title);

  const body: string[] = [];
  const examples: string[] = [];
  let sources: ShowcaseSource[] = [];
  for (const block of blocks(own)) {
    const example = /^\*\*Example\.?\*\*\s*\.?\s*/i.exec(block);
    if (example) examples.push(block.slice(example[0].length).trim());
    else if (/^where this lives\s*:/i.test(block)) sources = sources.concat(parseShowcaseSources(block.replace(/\s*\n\s*/g, ' ')));
    else body.push(block);
  }
  const example = examples.length > 0 ? examples.join('\n\n') : null;
  const text = body.join('\n\n');
  return { title, body: text, example, sources, readingMinutes: readingMinutes(text, example), dives: written, diveTopics };
}

/** The questions of the "Open questions" section: one per list item (or per paragraph when it has no list). */
function parseQuestions(lines: string[]): string[] {
  const items: string[] = [];
  let cur: string[] | null = null;
  let sawList = false;
  for (const line of lines) {
    const item = /^\s*(?:\d+[.)]|[-*+])\s+(.*)$/.exec(line);
    if (item && !/^\s{4,}/.test(line)) {
      if (cur) items.push(cur.join(' '));
      cur = [item[1].trim()];
      sawList = true;
    } else if (cur && line.trim()) {
      cur.push(line.trim());
    } else if (cur && !line.trim()) {
      items.push(cur.join(' '));
      cur = null;
    }
  }
  if (cur) items.push(cur.join(' '));
  const questions = sawList ? items : blocks(lines).map((b) => b.replace(/\s*\n\s*/g, ' '));
  return questions.map((q) => q.trim()).filter((q) => q.length > 0);
}

/** Parse a showcase draft file (format above). Throws ShowcaseDraftParseError when it has no chapter. */
export function parseShowcaseDraft(markdown: string): ParsedShowcaseDraft {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const sections: Array<{ title: string; lines: string[] }> = [];
  const preamble: string[] = [];
  let title: string | null = null;
  let fence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const h1 = fence ? null : /^#\s+(.+?)\s*#*\s*$/.exec(line);
    const h2 = fence ? null : /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (h1 && sections.length === 0 && title === null) {
      title = h1[1].trim();
      continue;
    }
    if (h2) {
      sections.push({ title: stripNumber(h2[1]), lines: [] });
      continue;
    }
    if (sections.length === 0) preamble.push(line);
    else sections[sections.length - 1].lines.push(line);
  }

  const lead = blocks(preamble).join(' ').replace(/^[*_]+|[*_]+$/g, '');
  const audience = /\bdraft for\s+(.+?)\.(\s|$)/i.exec(lead)?.[1].trim() ?? null;

  const chapters: ParsedShowcaseChapter[] = [];
  let openQuestions: string[] = [];
  for (const s of sections) {
    if (/^open questions?$/i.test(s.title)) openQuestions = openQuestions.concat(parseQuestions(s.lines));
    else if (s.title) chapters.push(parseChapter(s.title, s.lines));
  }
  if (chapters.length === 0) throw new ShowcaseDraftParseError('The draft has no chapter — each chapter is a "## " heading');
  return { title, audience, chapters, openQuestions };
}

// ── Open questions → the Questions card ────────────────────────

/**
 * One open question of a draft, to the map's owner (server
 * services/derivedAsks.ts). The id carries a fingerprint of the question,
 * so an answered one stays answered and a new draft's questions are new rows.
 */
export const SHOWCASE_QUESTION_ASK_PREFIX = 'showcase-q-';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** FNV-1a, 8 hex digits. */
function fingerprint(text: string): string {
  let h = 0x811c9dc5;
  for (const ch of text) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function showcaseQuestionAskId(mapId: string, question: string): string {
  return `${SHOWCASE_QUESTION_ASK_PREFIX}${mapId}-${fingerprint(question.trim())}`;
}

/** The map a showcase question row is about, or null for any other ask id. */
export function showcaseQuestionAskMapId(askId: string): string | null {
  if (!askId.startsWith(SHOWCASE_QUESTION_ASK_PREFIX)) return null;
  const rest = askId.slice(SHOWCASE_QUESTION_ASK_PREFIX.length);
  const mapId = rest.slice(0, 36);
  return UUID.test(mapId) && /^-[0-9a-f]{8}$/.test(rest.slice(36)) ? mapId : null;
}

/** "Showcase draft: <label>" — the question as the draft asks it, to the map owner. */
export function buildShowcaseQuestionAsk(
  map: { id: string; name: string },
  question: string,
  answerer: string,
  ctx: { sourceCommit: string | null },
): Ask {
  const label = /^\*\*(.+?)\*\*/.exec(question)?.[1]?.replace(/[.:]\s*$/, '').trim();
  const firstSentence = question.replace(/\*\*/g, '').split(/(?<=[.?!])\s/)[0];
  return {
    id: showcaseQuestionAskId(map.id, question),
    map_id: map.id,
    ticket: null,
    requirement: null,
    title: `Showcase draft: ${(label || firstSentence).slice(0, 120)}`,
    url: null,
    sources: ['mindblown-showcase'],
    question:
      `${question}\n\n(An open question of ${map.name}'s showcase draft` +
      `${ctx.sourceCommit ? `, written from ${ctx.sourceCommit.slice(0, 7)}` : ''}. Your answer is kept with the draft.)`,
    question_author: 'MindBlown',
    options: [],
    answerer,
    hint: 'decision',
    priority: null,
    milestone: null,
    needs_version: false,
    idle_hours: null,
    unblocks: { node_id: null, node_title: null, node_status: null, claimed_by: null, worker: null, pr: null, pr_state: null },
    moot: false,
  };
}

// ── "Draft a showcase" ─────────────────────────────────────────

/**
 * Whether this map can draft a showcase (GET /api/maps/:id/showcase/draft):
 * the fleet writes it in the map's repo checkout, so a map needs both. A
 * published showcase is never replaced by a draft. An open draft ticket is
 * the one already under way.
 */
export interface ShowcaseDraftReadiness {
  canDraft: boolean;
  reason: 'no-repo' | 'no-fleet' | 'published' | null;
  /** Why it cannot draft, for the button; null when it can. */
  message: string | null;
  /** The audience the prompt starts with. */
  defaultAudience: string;
  /** The draft ticket not done yet, if any. */
  openTicket: { id: string; text: string; status: string | null } | null;
}
