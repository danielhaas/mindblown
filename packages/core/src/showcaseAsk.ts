/**
 * "Ask about this project" — the reader's chat on the Showcase tab.
 *
 * The answer contract the server's prompt asks for (routes/ai.ts, surface
 * 'showcase') and the panel reads back (mindmap ShowcaseAskPanel):
 *   - markdown, optionally one ```mermaid block;
 *   - a last line `Sources: chapter "<title>"; <repo path>; …`;
 *   - or, when the sources do not answer it, a single line
 *     `UNANSWERED: <why>` — the panel then offers to ask the map owner;
 *   - when a doc of the repo already covers it (Showcase 15), a line
 *     `Covered by the docs: <path> § <section>` — the panel links that
 *     doc instead of offering "Add this to the docs".
 *
 * A question the reader sends on to the owner becomes a ticket tagged
 * READER_QUESTION_TAG with a question blocker: the Questions card asks
 * the owner, and the answer is written on that ticket, which is then done.
 */

import type { ProductAskSource } from './productAsk.js';

/** The marker line of an answer the sources do not give. */
export const SHOWCASE_UNANSWERED_MARKER = 'UNANSWERED:';

/** The tag of a ticket that holds a reader's question to the map owner. */
export const READER_QUESTION_TAG = 'reader-question';

/** The parent those tickets hang under, made on first use below the map root. */
export const READER_QUESTIONS_PARENT = 'Reader questions';

/** The tools the reader's chat may use: read-only, every one. */
export const SHOWCASE_CHAT_TOOLS: readonly string[] = [
  'get_showcase',
  'list_docs',
  'read_doc',
  'read_repo_file',
  'search_repo',
  'get_map',
  'search_nodes',
  'semantic_search',
];

export type ShowcaseAnswerSource =
  | { kind: 'chapter'; chapterId: string; title: string }
  /** A status answer (#817): the map of the work — its tickets are linked in the answer itself. */
  | { kind: 'map' }
  | { kind: 'file'; path: string; section: string | null };

export interface ParsedShowcaseAnswer {
  /** The answer without its Sources line and marker. */
  body: string;
  /** Why the sources do not answer it; null = answered. */
  unanswered: string | null;
  sources: ShowcaseAnswerSource[];
  /** The doc that already covers the question (Showcase 15); null = no doc does. */
  coveredBy: { path: string; section: string | null } | null;
  /**
   * A follow-up's question restated on its own (#817: "explain more" → "How
   * does X work?") — the topic a doc change is written on. Null = the
   * reader's own question is the topic.
   */
  topic: string | null;
}

type ChapterRef = { id: string; title: string; position: number };

const SOURCES_LINE = /^[ \t>*_-]*Sources?[*_]*[ \t]*:[*_]*[ \t]*(.*)$/gim;
const UNANSWERED_LINE = /^[ \t*_]*UNANSWERED:[*_]*[ \t]*(.*)$/im;
// At a line's start only (bold allowed, no bullet): "- Topic: retries" in the body stays body text.
const TOPIC_LINE = /^[ \t*_]*Topic[*_]*[ \t]*:[*_]*[ \t]*(.*)$/im;
const COVERED_LINE = /^[ \t>*_-]*Covered by the docs[*_]*[ \t]*:[*_]*[ \t]*(.*)$/im;
const PATH_LIKE = /^[\w@.\-]+(\/[\w@.\-]+)*\.[\w-]+$|^[\w@.\-]+(\/[\w@.\-]+)+\/?$/;

function clean(item: string): string {
  return item
    .trim()
    .replace(/^[-*]\s+/, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_]/g, '')
    .replace(/[.。]$/, '')
    .trim();
}

function unquote(s: string): string {
  return s.trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim();
}

function chapterOf(text: string, chapters: ChapterRef[], prefixed: boolean): ChapterRef | null {
  const sorted = [...chapters].sort((a, b) => a.position - b.position);
  let rest = text;
  if (prefixed) {
    rest = rest.replace(/^chapter\b\s*/i, '');
    const num = /^(\d+)\s*[.:)\-–—]?\s*/.exec(rest);
    if (num) {
      const after = unquote(rest.slice(num[0].length));
      if (!after) return sorted[Number(num[1]) - 1] ?? null;
      rest = after;
    }
  }
  const t = unquote(rest).toLowerCase();
  if (!t) return null;
  return sorted.find((c) => c.title.trim().toLowerCase() === t) ?? (prefixed ? sorted.find((c) => c.title.toLowerCase().includes(t) || t.includes(c.title.toLowerCase())) ?? null : null);
}

function fileOf(text: string): { path: string; section: string | null } | null {
  let t = unquote(text);
  let section: string | null = null;
  const sec = /\s*(?:§|#)\s*(.+)$/.exec(t);
  if (sec) {
    section = sec[1].trim() || null;
    t = t.slice(0, sec.index);
  }
  // Line refs ("foo.ts:12-30", "foo.ts (lines 3–9)") point into the file; the file is the source.
  t = t.replace(/\s*\(.*\)\s*$/, '').replace(/:\d+([-–]\d+)?$/, '').replace(/^\.?\/+/, '').trim();
  return PATH_LIKE.test(t) ? { path: t, section } : null;
}

/**
 * Read an answer back: its body, whether it is the "cannot answer" marker,
 * and its sources — the ones its Sources line names (chapters matched to
 * the showcase's, repo paths), then the files the tools read for it
 * (`readPaths`) that the line left out.
 */
export function parseShowcaseAnswer(text: string, chapters: ChapterRef[], readPaths: string[] = []): ParsedShowcaseAnswer {
  let body = text;
  const topicMatch = TOPIC_LINE.exec(body);
  const topic = topicMatch ? topicMatch[1].replace(/[*_`]/g, '').trim().slice(0, 300) || null : null;
  if (topicMatch) body = body.replace(TOPIC_LINE, '');
  const unansweredMatch = UNANSWERED_LINE.exec(body);
  const unanswered = unansweredMatch ? unansweredMatch[1].trim() || 'The showcase, docs and code do not say.' : null;
  if (unansweredMatch) body = body.replace(UNANSWERED_LINE, '');
  const coveredMatch = COVERED_LINE.exec(body);
  let coveredBy: ParsedShowcaseAnswer['coveredBy'] = null;
  if (coveredMatch) {
    body = body.replace(COVERED_LINE, '');
    const f = fileOf(clean(coveredMatch[1]));
    if (f && /\.(md|markdown)$/i.test(f.path)) coveredBy = f;
  }

  const items: string[] = [];
  const lines = [...body.matchAll(SOURCES_LINE)];
  if (lines.length > 0) {
    const last = lines[lines.length - 1];
    let list = last[1];
    // A list under a bare "Sources:" line: the bullet lines that follow it.
    if (!list.trim()) {
      const after = body.slice((last.index ?? 0) + last[0].length).split('\n');
      const bullets: string[] = [];
      for (const l of after) {
        if (/^\s*[-*]\s+/.test(l)) bullets.push(l);
        else if (l.trim() && bullets.length > 0) break;
      }
      list = bullets.join(';');
      body = body.slice(0, last.index) + after.filter((l) => !bullets.includes(l)).join('\n');
    } else {
      body = body.slice(0, last.index) + body.slice((last.index ?? 0) + last[0].length);
    }
    const parts = list.split(/[;\n]/);
    items.push(...(parts.length === 1 && !/chapter/i.test(list) ? list.split(',') : parts));
  }

  const sources: ShowcaseAnswerSource[] = [];
  const seen = new Set<string>();
  const add = (s: ShowcaseAnswerSource) => {
    const key = s.kind === 'chapter' ? `c:${s.chapterId}` : s.kind === 'map' ? 'm' : `f:${s.path}`;
    if (seen.has(key)) return;
    seen.add(key);
    sources.push(s);
  };
  for (const raw of items) {
    const item = clean(raw);
    if (!item) continue;
    if (/^(the )?(project )?map( of the work)?$/i.test(item)) {
      add({ kind: 'map' });
      continue;
    }
    const prefixed = /^chapter\b/i.test(item);
    const ch = chapterOf(item, chapters, prefixed);
    if (ch) {
      add({ kind: 'chapter', chapterId: ch.id, title: ch.title });
      continue;
    }
    if (prefixed) continue;
    const f = fileOf(item);
    if (f) add({ kind: 'file', ...f });
  }
  if (!unanswered) {
    for (const p of readPaths) {
      const f = fileOf(p);
      if (f) add({ kind: 'file', path: f.path, section: null });
    }
  }
  if (coveredBy && !unanswered && !seen.has(`f:${coveredBy.path}`)) sources.unshift({ kind: 'file', ...coveredBy });
  return { body: body.replace(/\n{3,}/g, '\n\n').trim(), unanswered, sources, coveredBy: unanswered ? null : coveredBy, topic };
}

/** The line the panel shows while a tool runs: what the AI is reading right now. */
export function showcaseToolLabel(name: string, args: Record<string, unknown> = {}): string {
  const s = (k: string) => (typeof args[k] === 'string' ? (args[k] as string).trim() : '');
  switch (name) {
    case 'read_repo_file':
    case 'read_doc':
      return s('path') ? `Reading ${s('path')}…` : 'Reading a file…';
    case 'search_repo':
      return s('query') ? `Searching the code for "${s('query')}"…` : 'Searching the code…';
    case 'search_wiki':
      return s('query') ? `Searching the wiki for "${s('query')}"…` : 'Searching the wiki…';
    case 'list_docs':
      return 'Looking through the docs…';
    case 'get_showcase':
      return 'Reading the showcase…';
    case 'get_map':
    case 'search_nodes':
    case 'semantic_search':
      return 'Looking through the map…';
    default:
      return `Running ${name}…`;
  }
}

/** The repo files an answer's tool calls read (read_doc, read_repo_file), in order. */
export function showcaseReadPaths(toolCalls: Array<{ name: string; args?: Record<string, unknown> }>): string[] {
  const out: string[] = [];
  for (const tc of toolCalls) {
    if (tc.name !== 'read_doc' && tc.name !== 'read_repo_file') continue;
    const p = tc.args?.path;
    if (typeof p === 'string' && p.trim() && !out.includes(p.trim())) out.push(p.trim());
  }
  return out;
}

/**
 * The answer shown from a streamed reply: the text split at each tool call
 * (one segment per turn). Text the model writes before a tool call is its
 * progress ("I'll check the docs first…"), not the answer, so the answer is
 * the text after the last tool call. When that is empty (still running, or
 * the step limit hit) the segments are shown joined by a blank line, so a
 * sentence never runs into the next heading.
 */
export function showcaseAnswerText(segments: readonly string[]): string {
  const last = segments.length > 0 ? segments[segments.length - 1] : '';
  if (last.trim()) return last.trim();
  return segments.map((s) => s.trim()).filter(Boolean).join('\n\n');
}

/**
 * The reader's chat has a step budget (the chat's MAX_STEPS). Its last
 * step runs with tools switched off and this line added to the prompt, so
 * a reader always gets an answer or the UNANSWERED line — never a run that
 * stops after a tool call with only the model's progress notes to show.
 */
/** For a follow-up: the line that restates it as a standalone question (#817) — what a doc change is written on. */
export const SHOWCASE_TOPIC_RULE = `- This question follows earlier ones ("explain more", "and how does that work?"): after the Sources line, add one line
  Topic: <the reader's question as ONE standalone question that names what it is about, e.g. "How does the retry queue work?">`;

export const SHOWCASE_LAST_STEP_RULE = `You have used all your lookups: no more tools. Answer the reader's question NOW from what you have read so far, in the shape asked above (with its Sources line). If what you read does not answer it, reply with the single ${SHOWCASE_UNANSWERED_MARKER} line.`;

/**
 * A tool call a model wrote as text (Qwen's `<tool_call>` tags, which vLLM
 * leaves unparsed under tool_choice none): never an answer.
 */
export function isToolCallText(text: string): boolean {
  return /<\/?tool_call>|<function=/i.test(text);
}

// ── Reader Asks, kept (#811) ─────────────────────────────────────────

/** How a reader's Ask ended. */
/** A reader's thumbs on an answer (#819). */
export type ReaderAskRating = 'up' | 'down';

/** The parent and tag of the tickets a thumbs down files (#819) in the operator's map. */
export const ASK_RATING_PARENT = 'Wiki answers rated down';
export const ASK_RATING_TAG = 'wiki-ask-rating';
/** The longest note a reader sends with a thumbs down. */
export const ASK_RATING_NOTE_MAX = 2000;

export type ReaderAskOutcome = 'answered' | 'covered' | 'unanswered' | 'step_limit' | 'error' | 'stopped';

/**
 * What happened about the docs after the answer (#814): an answer the docs
 * do not cover is added to the wiki on its own.
 *   adding   — the doc change is being written and checked
 *   added    — a doc change exists (docChangeId; its own status says merged / waiting / refused)
 *   skipped  — not added; `docsNote` says why
 *   failed   — the writer or the forge failed; `docsNote` says how
 */
export type ReaderAskDocs = 'adding' | 'added' | 'skipped' | 'failed';

export interface ReaderAsk {
  id: string;
  /** Null: asked in the wiki of a product (`product`). */
  mapId: string | null;
  /** Only on an Ask in a product's wiki. */
  product?: {
    id: string;
    /** Every map the answer used: whoever is not the asker needs all of them. A deleted map stays in. */
    mapIds: string[];
    /** Where the answer came from. */
    sources: ProductAskSource[];
    /** The map its answer was added to. */
    docsMapId: string | null;
  };
  userId: string | null;
  userName: string | null;
  question: string;
  /** The final answer as the model wrote it (with its Sources / marker lines). */
  answer: string;
  outcome: ReaderAskOutcome;
  /** The tools it called, in order — names and arguments only, never results. */
  toolCalls: Array<{ name: string; args: Record<string, unknown> }>;
  steps: number;
  error: string | null;
  provider: string | null;
  model: string | null;
  page: string | null;
  chapterId: string | null;
  durationMs: number;
  docs: ReaderAskDocs | null;
  docsNote: string | null;
  docChangeId: string | null;
  /** The asker's thumbs on the answer (#819); null = not rated. */
  rating: ReaderAskRating | null;
  /** What was wrong, in the asker's words (thumbs down; optional). Private like the Ask. */
  ratingNote: string | null;
  /** The ticket a thumbs down filed in the operator's map (#819), when one was filed. */
  ratingNodeId: string | null;
  createdAt: string;
}

/** How an Ask ended, from its final text (and whether it ran out of steps or failed). */
export function readerAskOutcome(answer: string, opts: { stepLimit?: boolean; error?: string | null; stopped?: boolean } = {}): ReaderAskOutcome {
  if (opts.error) return 'error';
  if (opts.stopped && !answer.trim()) return 'stopped';
  if (opts.stepLimit && !answer.trim()) return 'step_limit';
  const parsed = parseShowcaseAnswer(answer, []);
  if (parsed.unanswered) return 'unanswered';
  if (!parsed.body) return opts.stepLimit ? 'step_limit' : 'stopped';
  return parsed.coveredBy ? 'covered' : 'answered';
}

/**
 * Whether an answer goes into the wiki on its own (#814): a real answer
 * (not UNANSWERED, not cut off) that names at least one source and that no
 * doc already covers. A dive is a showcase section, not a question.
 */
export function shouldAddAnswerToDocs(answer: string, outcome: ReaderAskOutcome, readPaths: string[] = [], opts: { statusQuestion?: boolean } = {}): boolean {
  if (outcome !== 'answered') return false;
  const parsed = parseShowcaseAnswer(answer, [], readPaths);
  // A status answer (#817): where the work stands goes stale within days and never goes into the docs —
  // but what the work IS does, when no doc covers it: written on the answer's Topic line, from the code.
  if (opts.statusQuestion || parsed.sources.some((s) => s.kind === 'map')) return !!parsed.body && !parsed.coveredBy && !!parsed.topic;
  return !!parsed.body && !parsed.coveredBy && parsed.sources.length > 0;
}
