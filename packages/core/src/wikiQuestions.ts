/**
 * Open questions on wiki pages: the list items under a heading "To
 * confirm", "Open questions" or "Offene Fragen". They are put to the person
 * who knows, a few at a time (server services/wikiQuestions.ts).
 *
 * Questions for people, not for the fleet: they are no asks (asks.ts), so
 * they never block a ticket or count as one.
 */
import { markdownToPlain } from './markdownText.js';
import type { WikiAnswerChange } from './wikiAnswers.js';

/** At most this many wiki questions wait for one person at a time. */
export const WIKI_QUESTIONS_PER_PERSON = 3;
export const WIKI_QUESTION_MAX = 2_000;
export const WIKI_ANSWER_MAX = 4_000;

/** A question as it stands on a page. */
export interface FoundWikiQuestion {
  /** The heading it is under, as written ("To confirm"). */
  section: string;
  /** Plain text; the points under the item follow as "- …" lines. */
  question: string;
}

export type WikiQuestionDeclineKind = 'dont_know' | 'ask_else';

/** Somebody who was asked and could not answer; they are not asked again. */
export interface WikiQuestionDecline {
  userId: string;
  name: string;
  kind: WikiQuestionDeclineKind;
  /** Whom to ask instead, or anything else they wrote. */
  note: string | null;
  at: string;
}

/**
 *   held     — collected, not sent off yet (map admins only)
 *   waiting  — the person has enough questions; asked when one is answered
 *   asked    — in their "Can you help?"
 *   answered
 */
export type WikiQuestionState = 'held' | 'waiting' | 'asked' | 'answered';

export interface WikiQuestion {
  id: string;
  mapId: string;
  docPath: string;
  section: string;
  question: string;
  state: WikiQuestionState;
  /** Who is asked; null = anyone who can edit the map. */
  person: { userId: string; name: string } | null;
  /** Asked since; null while held or waiting. */
  askedAt: string | null;
  answeredAt: string | null;
  /** Editors only from here on; left out for people who can view the map. */
  why?: string | null;
  declines?: WikiQuestionDecline[];
  /** Somebody asked could not answer, and nobody has chosen the next person yet. */
  needsPerson?: boolean;
  /** View-only people can't be asked: they don't see the page. */
  hiddenFromReaders?: boolean;
  answer?: { text: string; by: string | null } | null;
  /** Answers given while the question read differently: they do not answer it as it reads now. */
  earlier?: EarlierWikiAnswer[];
  /**
   * What the answer does to the page (wikiAnswers.ts); null = nothing was
   * drafted. Also for the person who answered: the lines, without what only
   * an editor needs to decide.
   */
  change?: WikiAnswerChange | null;
}

export interface EarlierWikiAnswer {
  /** The wording it was given to. */
  question: string;
  text: string;
  by: string | null;
  at: string;
}

/** GET /api/maps/:id/wiki/questions */
export interface WikiQuestionList {
  /** The map's switch. */
  on: boolean;
  /** When a map admin sent the first collection off; null = not yet. */
  sentAt: string | null;
  items: WikiQuestion[];
  /** Whom an editor can choose from; empty for others. */
  people: Array<{ userId: string; name: string; permission: 'view' | 'edit' | 'admin' }>;
}

/** One wiki question in "Can you help?". */
export interface WikiQuestionForMe {
  id: string;
  mapId: string;
  docPath: string;
  section: string;
  question: string;
  /** Asked of this person (true) or open to anyone who can edit the map. */
  forMe: boolean;
  since: string;
}

export interface WikiQuestionAnswerInput {
  action: 'answered' | WikiQuestionDeclineKind;
  /** The answer (required for `answered`), or whom to ask instead. */
  text?: string;
  /** The wording the person read. Refused when the question reads differently by now. */
  question?: string;
}

const SECTION = /^(?:\d+(?:\.\d+)*[.)]?\s+)?(?:to confirm|open questions|offene fragen)\s*:?$/i;
/** An item that says there is no question. */
const NOTHING = /^(?:none|nothing|no open questions|keine|nichts|n\/a|tbd|[-–—])[.!]?$/i;

interface Item {
  from: number;
  /** The last line that belongs to it so far. */
  to: number;
  /** Where its text starts; a line at least that far in belongs to it. */
  content: number;
  /** The same for the last point under it: four further in is a code block. */
  last: number;
  done: boolean;
  parts: Array<{ nested: boolean; text: string }>;
}

const plain = (s: string) => markdownToPlain(s).replace(/\s+/g, ' ').trim();

/** Where things stand on a page. Lines count from 0, `to` is the last line. */
export interface WikiQuestionLayout {
  questions: Array<FoundWikiQuestion & { from: number; to: number }>;
  /** `asks`: a "To confirm" heading. */
  headings: Array<{ from: number; to: number; level: number; asks: boolean }>;
  /** Lines of fenced code. */
  code: Set<number>;
}

/** The questions of a page, in order. Done items (`- [x]`), code blocks and comments are left out. */
export function parseWikiQuestions(text: string): FoundWikiQuestion[] {
  return locateWikiQuestions(text).questions.map(({ section, question }) => ({ section, question }));
}

/** The same, with the lines they are on. */
export function locateWikiQuestions(text: string): WikiQuestionLayout {
  const lines = text
    .replace(/\r\n?/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, ''))
    .split('\n');
  const layout: WikiQuestionLayout = { questions: [], headings: [], code: new Set() };
  let section: { name: string; level: number } | null = null;
  let item: Item | null = null;
  /** Inside a done point under an item: its indent. */
  let skipNested: number | null = null;
  let fence: string | null = null;
  let blank = false;
  /** The paragraph line above, which a `---` under it makes a heading. */
  let above: string | null = null;

  const flush = () => {
    if (item && section && !item.done) {
      const [own, ...points] = item.parts.map((p) => ({ ...p, text: plain(p.text) }));
      if (own && own.text && !NOTHING.test(own.text)) {
        const question = [own.text, ...points.filter((p) => p.text).map((p) => `- ${p.text}`)].join('\n').slice(0, WIKI_QUESTION_MAX);
        layout.questions.push({ section: section.name, question, from: item.from, to: item.to });
      }
    }
    item = null;
    skipNested = null;
  };
  const heading = (level: number, raw: string, from: number, to: number) => {
    flush();
    const name = plain(raw);
    layout.headings.push({ from, to, level, asks: SECTION.test(name) });
    if (SECTION.test(name)) section = { name: name.replace(/\s*:$/, ''), level };
    else if (section && level <= section.level) section = null;
  };

  const read = (raw: string, at: number): void => {
    const line = raw.replace(/\t/g, '    ');
    if (fence) {
      layout.code.add(at);
      const close = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
      return;
    }
    if (!line.trim()) {
      blank = true;
      above = null;
      return;
    }
    const wasBlank = blank;
    const aboveLine: string | null = above;
    blank = false;
    above = null;
    const indent = line.length - line.trimStart().length;
    const open = item as Item | null;

    const opens = /^\s*(`{3,}|~{3,})/.exec(line);
    if (opens) {
      if (open && indent < open.content) flush();
      fence = opens[1];
      layout.code.add(at);
      return;
    }
    const atx = /^ {0,3}(#{1,6})(?:\s+(.*?))?(?:\s+#+)?\s*$/.exec(line);
    if (atx) {
      heading(atx[1].length, atx[2] ?? '', at, at);
      return;
    }
    const underline = /^ {0,3}(=+|-+)\s*$/.exec(line);
    if (underline && aboveLine !== null) {
      heading(underline[1][0] === '=' ? 1 : 2, aboveLine, at - 1, at);
      return;
    }
    if (/^ {0,3}([-*_])(?: *\1){2,} *$/.test(line)) {
      flush();
      return;
    }

    const marker = /^( *)([-*+]|\d{1,9}[.)])(?: +(.*))?$/.exec(line);
    if (marker) {
      const box = /^\[([ xX])\](?:\s+|$)/.exec(marker[3] ?? '');
      const body = (marker[3] ?? '').slice(box ? box[0].length : 0);
      const done = !!box && box[1] !== ' ';
      const content = indent + marker[2].length + 1;
      if (open && indent >= open.content) {
        if (wasBlank && indent >= open.last + 4) return;
        if (skipNested !== null && indent > skipNested) return;
        skipNested = done ? indent : null;
        open.last = content;
        if (!done) open.parts.push({ nested: true, text: body });
        return;
      }
      // Four spaces in and no list above: a code block.
      if (!open && indent >= 4) return;
      flush();
      if (section) item = { from: at, to: at, content, last: content, done, parts: [{ nested: false, text: body }] };
      return;
    }

    if (!open) {
      if (indent < 4) above = line.trim();
      return;
    }
    if (wasBlank && indent < open.content) {
      flush();
      above = line.trim();
      return;
    }
    if ((wasBlank && indent >= open.last + 4) || (skipNested !== null && indent > skipNested)) return;
    open.parts[open.parts.length - 1].text += ` ${line.trim()}`;
  };
  lines.forEach((raw, at) => {
    read(raw, at);
    const open = item as Item | null;
    if (open && raw.trim()) open.to = at;
  });
  flush();
  return layout;
}

/**
 * The question still reads as it did when it was answered: nothing but case,
 * punctuation and spacing differs. What stands between two digits, and a
 * minus before one, is part of the number ("1.5", "-5").
 */
export function sameWikiQuestion(a: string, b: string): boolean {
  const words = (s: string) =>
    s
      .normalize('NFKC')
      .toLowerCase()
      .replace(/(?<=\p{N})[\p{P}\s]+(?=\p{N})/gu, '\u0001')
      .replace(/(?<=^|\s)[-−](?=\p{N})/gu, '\u0002')
      .replace(/[\p{P}\s]+/gu, '');
  return words(a) === words(b);
}

/** What makes two texts the same question: their letters and digits. */
export function wikiQuestionKey(question: string): string {
  return question
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function pairsOf(key: string): Map<string, number> {
  const out = new Map<string, number>();
  for (let i = 0; i < key.length - 1; i++) out.set(key.slice(i, i + 2), (out.get(key.slice(i, i + 2)) ?? 0) + 1);
  return out;
}

const SAME_FROM = 0.75;

/** How alike two questions are, 0–1 (shared letter pairs). Other numbers = another question. */
function likeness(a: string, b: string): number {
  const digits = (s: string) => (s.match(/\p{N}+/gu) ?? []).join(' ');
  if (digits(a) !== digits(b)) return 0;
  const [x, y] = [pairsOf(a), pairsOf(b)];
  let shared = 0;
  for (const [pair, n] of x) shared += Math.min(n, y.get(pair) ?? 0);
  const total = Math.max(0, a.length - 1) + Math.max(0, b.length - 1);
  return total === 0 ? 0 : (2 * shared) / total;
}

/**
 * Which known question each found one is, or null for a new one. On its own
 * page a question is known by its words, also slightly changed and wherever
 * it moved; on another page only by the same words, and only while it was
 * still open to view until now (its text moved to that page). Each known
 * question is used once, the closest pair first.
 */
export function matchWikiQuestions<K extends { docPath: string; question: string; closed: boolean }>(
  known: readonly K[],
  found: ReadonlyArray<{ docPath: string; question: string }>,
): Array<K | null> {
  const knownKeys = known.map((k) => wikiQuestionKey(k.question));
  const pairs: Array<{ k: number; f: number; score: number }> = [];
  found.forEach((q, f) => {
    const key = wikiQuestionKey(q.question);
    known.forEach((old, k) => {
      const exact = knownKeys[k] === key;
      let score = 0;
      if (old.docPath === q.docPath) {
        const alike = exact ? 3 : likeness(knownKeys[k], key);
        score = alike >= SAME_FROM ? alike : 0;
      } else if (exact && !old.closed) score = 2;
      // Of two alike, the one that is still on a page.
      if (score > 0) pairs.push({ k, f, score: score - (old.closed ? 0.001 : 0) });
    });
  });
  pairs.sort((a, b) => b.score - a.score || a.f - b.f || a.k - b.k);
  const out: Array<K | null> = found.map(() => null);
  const used = new Set<number>();
  for (const { k, f } of pairs) {
    if (out[f] || used.has(k)) continue;
    out[f] = known[k];
    used.add(k);
  }
  return out;
}
