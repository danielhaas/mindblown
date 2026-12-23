/**
 * Line breaks in the wiki editor. Markdown joins single newlines, so four
 * short lines typed under each other would read as one paragraph. On save,
 * a newline the person typed gets a Markdown hard break (two trailing
 * spaces), so the page shows it here and on the forge. A newline that was
 * already there keeps what it had: repo docs are often wrapped by hand, and
 * a wrapped paragraph must not break in the middle of a sentence.
 *
 * The editor itself shows the text without these marks (`hideLineBreaks`);
 * `withLineBreaks` puts them back and adds the new ones.
 *
 * Only paragraph text (also in a quote) is touched. Code, tables, lists,
 * headings, front matter and HTML are saved exactly as typed.
 */
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

const MARK = '  ';
/** A line that breaks as it is: two spaces, or a `\\` that is not itself escaped. */
const OWN_BREAK = /(?<!\t *) {2}$|(?<!\\)(?:\\\\)*\\$/;

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  position?: { start: { line: number }; end: { line: number } };
}

const parser = unified().use(remarkParse).use(remarkGfm);

/** `---` at the very top, then a key: front matter, which the parser would read as a rule and text. */
const FRONT_MATTER = /^(---|\+\+\+)[ \t]*\n(?=[ \t]*(?:#|["']?[\w-][^\n:=]*[:=]))[\s\S]*?\n(?:\1|\.\.\.)[ \t]*(?=\n|$)/;

/** 0-based lines whose newline is inside paragraph text — where a hard break can stand. */
function paragraphNewlines(text: string): Set<number> {
  const found = new Set<number>();
  // Blanked, not cut: the line numbers stay.
  const body = text.replace(FRONT_MATTER, (m) => m.replace(/[^\n]/g, ''));
  const lines = body.split('\n');

  const paragraph = (p: MdNode) => {
    if (!p.position) return;
    const own = new Set<number>();
    for (let l = p.position.start.line; l < p.position.end.line; l++) own.add(l - 1);
    const drop = (from: number, to: number) => {
      for (let l = from; l < to; l++) own.delete(l - 1);
    };
    const html: { node: MdNode; line: number }[] = [];
    const inline = (node: MdNode) => {
      for (const child of node.children ?? []) {
        // GFM's bare e-mail links are made without a position; they never span lines.
        if (!child.position) continue;
        const { start, end } = child.position;
        if (child.type === 'html') html.push({ node: child, line: start.line });
        if (child.type === 'inlineCode' || child.type === 'html' || child.type === 'image' || child.type === 'imageReference') {
          drop(start.line, end.line);
        } else if (child.type === 'link' || child.type === 'linkReference') {
          // The link's words may break, its target may not.
          drop(child.children?.at(-1)?.position?.end.line ?? start.line, end.line);
        }
        inline(child);
      }
    };
    inline(p);
    // Between an inline tag and its closing tag. A lone `<name>` closes nothing and holds nothing.
    html.forEach(({ node, line }, i) => {
      const tag = /^<([a-z][\w-]*)/i.exec(node.value ?? '')?.[1].toLowerCase();
      const close = tag && html.slice(i + 1).find((h) => h.node.value?.toLowerCase().startsWith(`</${tag}`));
      if (close) drop(line, close.line);
    });
    for (const l of own) {
      // `<br>` breaks already; GitHub wants an alert's `[!NOTE]` alone on its line.
      if (!/<br\s*\/?>\s*$/i.test(lines[l]) && !/^[\s>]*\[!\w+\]\s*$/.test(lines[l])) found.add(l);
    }
  };
  const blocks = (node: MdNode) => {
    for (const child of node.children ?? []) {
      if (child.type === 'paragraph') paragraph(child);
      else if (child.type === 'blockquote') blocks(child);
    }
  };
  blocks(parser.parse(body) as MdNode);
  return found;
}

/** The text as the editor shows it: without the trailing spaces that make a hard break. A `\` break stays visible. */
export function hideLineBreaks(source: string): string {
  // Most pages have none; skip the parse.
  if (!/ {2}\n/.test(source)) return source;
  const inText = paragraphNewlines(source);
  return source
    .split('\n')
    // Not after a `\`: without the spaces that would become a break of its own.
    .map((line, i) => (inText.has(i) && /[^\\\s] {2,}$/.test(line) ? line.replace(/ +$/, '') : line))
    .join('\n');
}

/** Above this many comparisons a changed stretch is not compared any further; its lines count as new. */
const MAX_CELLS = 4_000_000;

/** Longest common subsequence, as index pairs. */
function common(a: string[], b: string[]): [number, number][] {
  const pairs: [number, number][] = [];
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) pairs.push([head, head++]);
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const n = a.length - head - tail;
  const m = b.length - head - tail;
  if (n && m && n * m <= MAX_CELLS) {
    const w = m + 1;
    const len = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        len[i * w + j] = a[head + i] === b[head + j] ? len[(i + 1) * w + j + 1] + 1 : Math.max(len[(i + 1) * w + j], len[i * w + j + 1]);
      }
    }
    for (let i = 0, j = 0; i < n && j < m; ) {
      if (a[head + i] === b[head + j]) pairs.push([head + i++, head + j++]);
      else if (len[(i + 1) * w + j] >= len[i * w + j + 1]) i++;
      else j++;
    }
  }
  for (let t = tail; t > 0; t--) pairs.push([a.length - t, b.length - t]);
  return pairs;
}

const wordsOf = (line: string) => line.split(/\s+/).filter(Boolean);
const size = (words: string[]) => words.reduce((n, w) => n + w.length, 0);

/** For each draft line the original lines it comes from (first and last), or null for a new line. */
function origins(orig: string[], draft: string[]): ({ first: number; last: number } | null)[] {
  const from: ({ first: number; last: number } | null)[] = new Array(draft.length).fill(null);
  const same = common(orig, draft);
  for (const [i, j] of same) from[j] = { first: i, last: i };

  // Between the unchanged lines: an edited line still has most of its words.
  let i0 = 0;
  let j0 = 0;
  for (const [i1, j1] of [...same, [orig.length, draft.length]]) {
    if (i1 > i0 && j1 > j0) {
      const flat = (lines: string[], start: number, end: number) =>
        lines.slice(start, end).flatMap((line, k) => wordsOf(line).map((word) => ({ word, line: start + k })));
      const a = flat(orig, i0, i1);
      const b = flat(draft, j0, j1);
      const shared = new Map<number, Map<number, number>>();
      for (const [x, y] of common(a.map((w) => w.word), b.map((w) => w.word))) {
        const row = shared.get(b[y].line) ?? new Map<number, number>();
        row.set(a[x].line, (row.get(a[x].line) ?? 0) + a[x].word.length);
        shared.set(b[y].line, row);
      }
      for (const [j, row] of shared) {
        const own = size(wordsOf(draft[j]));
        const kept = [...row].filter(([i, n]) => n * 2 >= Math.min(own, size(wordsOf(orig[i])))).map(([i]) => i);
        if (kept.length) from[j] = { first: Math.min(...kept), last: Math.max(...kept) };
      }
    }
    i0 = i1 + 1;
    j0 = j1 + 1;
  }

  // One line rewritten in place (a paragraph's last line is often one word).
  for (let j = 0; j < draft.length; j++) {
    if (from[j] || !draft[j].trim()) continue;
    const before = j === 0 ? -1 : from[j - 1]?.last;
    const after = j === draft.length - 1 ? orig.length : from[j + 1]?.first;
    if (before === undefined || after !== before + 2 || !orig[before + 1].trim()) continue;
    from[j] = { first: before + 1, last: before + 1 };
  }
  return from;
}

/**
 * The text to save. `source` is the text the edit started from, with its
 * hard breaks (LF endings); `draft` what the editor holds now, begun as
 * `hideLineBreaks(source)`.
 */
export function withLineBreaks(source: string, draft: string): string {
  const shown = hideLineBreaks(source);
  if (draft === shown) return source;
  const breakable = paragraphNewlines(draft);
  if (breakable.size === 0) return draft;

  const orig = shown.split('\n');
  const marks = source.split('\n').map((line, i) => line.slice(orig[i].length));
  const lines = draft.split('\n');
  const from = origins(orig, lines);
  // Two lines moved together (cut and paste) keep what was between them.
  const pairs = new Map<string, string>();
  for (let i = 0; i + 1 < orig.length; i++) pairs.set(`${orig[i]}\n${orig[i + 1]}`, marks[i]);

  const markAfter = (j: number): string => {
    const a = from[j]?.last;
    const b = from[j + 1]?.first;
    // Both lines were there, one under the other — or with a line between them that is gone now.
    if (a !== undefined && b !== undefined && b > a && orig.slice(a, b).every((l) => l.trim())) {
      return marks.slice(a, b).find(Boolean) ?? '';
    }
    return pairs.get(`${lines[j]}\n${lines[j + 1]}`) ?? MARK;
  };

  return lines
    .map((line, j) => {
      // A break the person wrote themselves stays as it is.
      if (!breakable.has(j) || OWN_BREAK.test(line)) return line;
      const mark = markAfter(j);
      // A tab before the two spaces would undo the break.
      return mark ? line.replace(/[ \t]+$/, '') + mark : line;
    })
    .join('\n');
}
