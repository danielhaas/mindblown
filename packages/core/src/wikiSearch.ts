/**
 * The Wiki tab's search, and the matching rules of the map-wide one (files
 * and tickets are indexed as pages too: see `matchPath`). `indexWiki` does
 * the slow part once per set of page texts (Markdown to plain text, folding,
 * the word list); `searchWiki` runs on every keystroke and only compares
 * strings.
 *
 *   - The query is split into words, each matched on its own, ignoring case
 *     and accents. Text in "double quotes" is one exact phrase, and a page
 *     without it is not listed.
 *   - Order: the whole query in the title, all words in the title, in the
 *     headings, anywhere in the page; then pages where a word only matched
 *     with a typo; then pages with only some of the words. The last two are
 *     `close` hits.
 *   - A word of one or two characters matches only at the start of a word
 *     ("IP" is not in "description"), a number not in the middle of another
 *     number ("10.0.3" finds 10.0.3.12, not 110.0.3.1).
 */
import { markdownToPlain } from './markdownText.js';
import type { WikiPageLink } from './wiki.js';

export interface WikiSearchHit extends WikiPageLink {
  /** The stretch of text that matches best; null when only the title or path matched. */
  snippet: string | null;
  /** The matched words in `snippet`, as [start, end) offsets in order. */
  marks: Array<[number, number]>;
  /** Not every word is on the page as typed: some are missing, or matched with a typo. */
  close: boolean;
}

/** Text without case and accents, and the way back to the offsets of the original. */
interface Folded {
  text: string;
  /** Where folding changed the length (ß → ss): from `at` on, original offset = folded offset + `delta`. */
  shifts: Array<{ at: number; delta: number }>;
}

interface IndexedPage extends WikiPageLink {
  title: string;
  foldedTitle: string;
  /** The whole path, for words with a `/` or `.` ("docs/", "api.md"). */
  foldedPath: string;
  /** The file name without its extension, and the folder under docs/ — so "docs" and "md" don't match every page. */
  fileName: string;
  folder: string;
  headings: string;
  /** The page as the reader sees it, on one line. */
  text: string;
  body: Folded;
}

export interface WikiSearchIndex {
  pages: IndexedPage[];
  /** Every word without a digit → the pages (by position) that have it. For typos. */
  words: Map<string, Set<number>>;
}

const FOLDED_LETTERS: Record<string, string> = { ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', ł: 'l', đ: 'd' };
const foldedChars = new Map<string, string>();

function foldChar(c: string): string {
  let f = foldedChars.get(c);
  if (f === undefined) {
    const lower = c.normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC').toLowerCase();
    f = FOLDED_LETTERS[lower] ?? lower;
    foldedChars.set(c, f);
  }
  return f;
}

function foldWithShifts(text: string): Folded {
  const shifts: Folded['shifts'] = [];
  let delta = 0;
  const folded = text.replace(/[\u0080-\uffff]/g, (c, at: number) => {
    const f = foldChar(c);
    if (f.length !== 1) {
      const end = at - delta + f.length;
      delta = at + 1 - end;
      shifts.push({ at: end, delta });
    }
    return f;
  });
  return { text: folded.toLowerCase(), shifts };
}

const fold = (text: string) => foldWithShifts(text.normalize('NFC')).text;

function originalOffset(body: Folded, at: number): number {
  let delta = 0;
  for (const s of body.shifts) {
    if (s.at > at) break;
    delta = s.delta;
  }
  return at + delta;
}

/** The text of the `#` headings outside code fences, one per line. */
function headingsOf(markdown: string): string {
  const out: string[] = [];
  let fence = false;
  for (const line of markdown.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    else if (!fence && /^ {0,3}#{1,6}\s/.test(line)) out.push(line);
  }
  return markdownToPlain(out.join('\n'));
}

const TYPO_MIN = 5;
const TYPO_TWO_MIN = 9;

/** The slow half of the search: once per set of pages, not per keystroke. */
export function indexWiki(
  pages: ReadonlyArray<
    WikiPageLink & {
      text: string | null;
      /** What to match as the path, when `path` is only an id (a file's name, or '' for none). Default: `path`. */
      matchPath?: string;
    }
  >,
): WikiSearchIndex {
  const words: WikiSearchIndex['words'] = new Map();
  const indexed = pages.map((p, i): IndexedPage => {
    // Searched and quoted as the reader sees the page: words, not `**` or backticks.
    const text = p.text ? markdownToPlain(p.text).normalize('NFC').replace(/\s+/g, ' ').trim() : '';
    const path = p.matchPath ?? p.path;
    const slash = path.lastIndexOf('/');
    const page: IndexedPage = {
      path: p.path,
      title: p.title,
      foldedTitle: fold(p.title),
      foldedPath: fold(path),
      fileName: fold(path.slice(slash + 1).replace(/\.[^.]+$/, '')),
      folder: fold(path.slice(0, slash + 1).replace(/^docs\//, '')),
      headings: p.text ? fold(headingsOf(p.text)) : '',
      text,
      body: foldWithShifts(text),
    };
    const all = `${page.foldedTitle} ${page.folder} ${page.fileName} ${page.body.text}`;
    for (const word of new Set(all.match(/[\p{L}\p{N}]+/gu))) {
      if (word.length < TYPO_MIN - 1 || /\p{N}/u.test(word)) continue;
      const on = words.get(word);
      if (on) on.add(i);
      else words.set(word, new Set([i]));
    }
    return page;
  });
  return { pages: indexed, words };
}

interface Term {
  text: string;
  quoted: boolean;
}

function parseQuery(query: string): Term[] {
  const terms = new Map<string, Term>();
  // A quote not closed yet (still typing) runs to the end.
  const parts = fold(query).replace(/[“”„«»]/g, '"').split('"');
  parts.forEach((part, i) => {
    const quoted = i % 2 === 1;
    const texts = quoted ? [part.replace(/\s+/g, ' ').trim()] : part.split(/\s+/).map((w) => w.replace(/^[([{,;:!?]+(?=.)|(?<=.)[)\]},;:!?]+$/g, ''));
    for (const text of texts) if (text && !terms.get(text)?.quoted) terms.set(text, { text, quoted });
  });
  return [...terms.values()];
}

const isDigit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9';
const isAlnum = (c: string | undefined) => isDigit(c) || (c !== undefined && c >= 'a' && c <= 'z');

/** Where `term` matches in the folded text from `from` on, or -1. */
function find(text: string, term: string, from = 0): number {
  for (let at = text.indexOf(term, from); at >= 0; at = text.indexOf(term, at + 1)) {
    const before = text[at - 1];
    if (isDigit(term[0]) && isDigit(before)) continue;
    if (term.length <= 2 && isAlnum(term[0]) && isAlnum(before)) continue;
    return at;
  }
  return -1;
}

const isWholeWord = (text: string, at: number, length: number) => !isAlnum(text[at - 1]) && !isAlnum(text[at + length]);

/** Edits between two words (insert, delete, replace, swap two neighbours), or `max + 1` when more than `max`. */
function edits(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let before: number[] = [];
  let last = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let least = i;
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1];
      let n = Math.min(last[j] + 1, row[j - 1] + 1, last[j - 1] + (same ? 0 : 1));
      if (!same && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) n = Math.min(n, before[j - 2] + 1);
      row.push(n);
      if (n < least) least = n;
    }
    if (least > max) return max + 1;
    before = last;
    last = row;
  }
  return Math.min(last[b.length], max + 1);
}

/** The words of the wiki the typed one may have meant, nearest first. */
function typoWords(index: WikiSearchIndex, term: Term): string[] {
  if (term.quoted || term.text.length < TYPO_MIN || !/^\p{L}+$/u.test(term.text)) return [];
  const max = term.text.length >= TYPO_TWO_MIN ? 2 : 1;
  const found: Array<{ word: string; n: number }> = [];
  for (const word of index.words.keys()) {
    const n = edits(term.text, word, max);
    if (n <= max) found.push({ word, n });
  }
  return found.sort((a, b) => a.n - b.n).map((f) => f.word);
}

/** How prominent a match is: 0 title or file name, 1 a heading, 2 the text or folder; null = not on the page. */
function levelOf(page: IndexedPage, term: string): number | null {
  if (find(page.foldedTitle, term) >= 0 || find(/[/.]/.test(term) ? page.foldedPath : page.fileName, term) >= 0) return 0;
  if (find(page.headings, term) >= 0) return 1;
  return find(page.body.text, term) >= 0 || find(page.folder, term) >= 0 ? 2 : null;
}

/** The term stands as a word of its own where it matched best. */
function wholeAtLevel(page: IndexedPage, term: string, level: number): boolean {
  const texts = level === 0 ? [page.foldedTitle, page.fileName] : [level === 1 ? page.headings : page.body.text];
  return texts.some((text) => {
    for (let at = find(text, term); at >= 0; at = find(text, term, at + 1)) if (isWholeWord(text, at, term.length)) return true;
    return false;
  });
}

const SNIPPET_BEFORE = 40;
const SNIPPET_AFTER = 60;
/** Places looked at per word when choosing the snippet. */
const MAX_PLACES = 300;

/** The stretch of text with the most of the matched words, the whole phrase first. */
function snippetOf(page: IndexedPage, needles: ReadonlyArray<{ text: string; weight: number }>, phrase: string): Pick<WikiSearchHit, 'snippet' | 'marks'> {
  const { body } = page;
  let start = find(body.text, phrase);
  let end = start + phrase.length;
  if (start < 0 || needles.length === 1) {
    const places: Array<{ at: number; end: number; needle: number; weight: number }> = [];
    needles.forEach((n, needle) => {
      let at = find(body.text, n.text);
      for (let i = 0; at >= 0 && i < MAX_PLACES; i++, at = find(body.text, n.text, at + 1)) {
        // A word of its own wins over the same letters inside another, never over one more word.
        places.push({ at, end: at + n.text.length, needle, weight: n.weight * (isWholeWord(body.text, at, n.text.length) ? 1.01 : 1) });
      }
    });
    if (places.length === 0) return { snippet: null, marks: [] };
    places.sort((a, b) => a.at - b.at);
    let best = 0;
    places.forEach((first, i) => {
      const seen = new Map<number, number>();
      let last = first.end;
      for (let j = i; j < places.length && places[j].end <= Math.max(first.end, first.at + SNIPPET_AFTER); j++) {
        const p = places[j];
        if ((seen.get(p.needle) ?? 0) >= p.weight) continue;
        seen.set(p.needle, p.weight);
        last = Math.max(last, p.end);
      }
      const score = [...seen.values()].reduce((sum, w) => sum + w, 0);
      if (score > best) {
        best = score;
        start = first.at;
        end = last;
      }
    });
  }

  // Cut between words when there is a gap near enough.
  let from = Math.max(0, start - SNIPPET_BEFORE);
  if (from > 0) {
    const gap = body.text.indexOf(' ', from - 1);
    if (gap >= 0 && gap < start) from = gap + 1;
  }
  let to = Math.min(body.text.length, Math.max(end, start + SNIPPET_AFTER));
  if (to < body.text.length) {
    const gap = body.text.lastIndexOf(' ', to);
    if (gap >= end) to = gap;
  }

  const marks: Array<[number, number]> = [];
  const ranges = needles
    .flatMap((n) => {
      const out: Array<[number, number]> = [];
      for (let at = find(body.text, n.text, from); at >= 0 && at + n.text.length <= to; at = find(body.text, n.text, at + n.text.length)) out.push([at, at + n.text.length]);
      return out;
    })
    .sort((a, b) => a[0] - b[0]);
  const lead = from > 0 ? '…' : '';
  const base = originalOffset(body, from) - lead.length;
  for (const [a, b] of ranges) {
    const mark: [number, number] = [originalOffset(body, a) - base, originalOffset(body, b) - base];
    const previous = marks[marks.length - 1];
    if (previous && mark[0] <= previous[1]) previous[1] = Math.max(previous[1], mark[1]);
    else marks.push(mark);
  }
  return {
    snippet: `${lead}${page.text.slice(originalOffset(body, from), originalOffset(body, to))}${to < body.text.length ? '…' : ''}`,
    marks,
  };
}

/** The pages that match the query, best first; the `close` ones always after the others. */
export function searchWiki(index: WikiSearchIndex, query: string, limit = 50): WikiSearchHit[] {
  const terms = parseQuery(query);
  if (terms.length === 0) return [];
  const phrase = terms.map((t) => t.text).join(' ');
  const typos = terms.map((t) => typoWords(index, t));

  /** Per page and term: the text that matched (a typo's is the word really there). */
  const found = index.pages.map((page, i) =>
    terms.map((term, t) => {
      const level = levelOf(page, term.text);
      if (level !== null) return { text: term.text, level, typo: false };
      const word = typos[t].find((w) => index.words.get(w)!.has(i));
      return word === undefined ? null : { text: word, level: levelOf(page, word) ?? 2, typo: true };
    }),
  );
  // A word few pages have says more than one that is everywhere ("the").
  const weights = terms.map((_, t) => Math.log(1 + index.pages.length / Math.max(1, found.filter((f) => f[t]).length)));

  const ranked = index.pages.flatMap((page, i) => {
    const matches = found[i].flatMap((m, t) => (m ? [{ ...m, weight: weights[t] * (m.typo ? 0.5 : 1) }] : []));
    if (matches.length === 0 || terms.some((term, t) => term.quoted && !found[i][t])) return [];
    const every = matches.length === terms.length;
    const typo = matches.some((m) => m.typo);
    const phraseInTitle = find(page.foldedTitle, phrase) >= 0 || find(page.fileName, phrase) >= 0;
    const key = [
      !every ? 2 : typo ? 1 : 0,
      // Partial: by what was found, before where.
      every ? 0 : -matches.reduce((sum, m) => sum + m.weight, 0),
      phraseInTitle ? -1 : Math.max(...matches.map((m) => m.level)),
      matches.filter((m) => m.typo).length,
      terms.length > 1 && every && !typo && find(page.body.text, phrase) >= 0 ? 0 : 1,
      -matches.filter((m) => wholeAtLevel(page, m.text, m.level)).length,
    ];
    return [{ page, matches, key }];
  });
  ranked.sort((a, b) => {
    const at = a.key.findIndex((k, n) => k !== b.key[n]);
    return at < 0 ? 0 : a.key[at] - b.key[at];
  });
  return ranked.slice(0, limit).map(({ page, matches, key }) => ({
    path: page.path,
    title: page.title,
    ...snippetOf(page, matches, phrase),
    close: key[0] > 0,
  }));
}
