/**
 * Fill the docs (Showcase 16). The repo's docs are the wiki (Showcase 15);
 * instead of waiting for readers' questions, the fleet writes the reference
 * pages a newcomer looks for first, from the code, in the same pass that
 * writes the showcase draft.
 *
 *   1. Gap check (docsGapCheck): a fixed set of reference pages
 *      (DOCS_FILL_PAGES) against the repo's markdown. Each page is
 *      `covered` (a doc already does it — which one), `thin` (a doc is
 *      about it but misses the basics — a section goes into it) or
 *      `missing` (a new file under docs/).
 *   2. The fleet writes only the thin / missing ones (at most
 *      DOCS_FILL_MAX_PAGES), each with source file references, and never
 *      rewrites an existing doc: a thin one only gets a section added.
 *   3. MindBlown checks the PR like an Ask doc change (askDocs.ts): docs-only
 *      markdown, the fixed-rule scan, the second AI check per page — and
 *      merges it on its own, or it waits for a person with the reasons.
 *      addedSection / docsFillPrIssues are the rules for what the PR may
 *      change.
 *
 * Every rule here is pure; the service is server services/docsFill.ts.
 */
import { isDocsMarkdownPath } from './askDocs.js';
import type { Node } from './types.js';

/** Tag of the "Fill the docs" ticket. */
export const DOCS_FILL_TAG = 'docs-fill';
/** Pages one fill writes at most. */
export const DOCS_FILL_MAX_PAGES = 6;
/** The directory new pages go to (the only one the auto-merge accepts, askDocs isDocsMarkdownPath). */
export const DOCS_FILL_DIR = 'docs';

export type DocsPageKind = 'overview' | 'architecture' | 'api' | 'data-model' | 'setup' | 'glossary';
export type DocsGapStatus = 'covered' | 'thin' | 'missing';

export interface DocsPageSpec {
  kind: DocsPageKind;
  title: string;
  /** The file name stem of a new page (`api` → docs/api.md, or docs/API.md in an upper-case layout). */
  stem: string;
  /** What the page holds — the brief's line for it. */
  purpose: string;
}

/** The reference pages, in reading order. */
export const DOCS_FILL_PAGES: readonly DocsPageSpec[] = [
  { kind: 'overview', title: 'Overview', stem: 'overview', purpose: 'what it is, who it is for, what it does — in plain words' },
  { kind: 'architecture', title: 'Architecture', stem: 'architecture', purpose: 'the parts and what talks to what, external services included, with ONE mermaid diagram' },
  { kind: 'api', title: 'API', stem: 'api', purpose: 'the endpoints or the public interface: each route / exported function, what it takes and returns' },
  { kind: 'data-model', title: 'Data model', stem: 'data-model', purpose: 'the main entities, their fields and how they relate (tables, types, schemas)' },
  { kind: 'setup', title: 'Setup, run and test', stem: 'development', purpose: 'how to install, run it locally and run the tests — the commands as the repo has them' },
  { kind: 'glossary', title: 'Glossary', stem: 'glossary', purpose: 'the terms of the product and the code, one line each' },
];

export interface DocsGapEntry {
  kind: DocsPageKind;
  title: string;
  status: DocsGapStatus;
  /** covered / thin: the doc that is about it, and the section when only a section is. */
  doc: { path: string; heading: string | null } | null;
  /** thin: what it misses. */
  missing: string[];
  /** Where the fill writes: the new file (missing), the doc a section goes into (thin), the doc to link (covered). */
  target: string;
}

export interface DocsGap {
  pages: DocsGapEntry[];
  /** The thin and missing pages, at most DOCS_FILL_MAX_PAGES — what the fill writes. */
  toWrite: DocsGapEntry[];
}

/** GET /api/maps/:id/showcase/docs-fill — can this map fill its docs, and is it offered. */
export interface DocsFillReadiness {
  /** The map setting `docsFill`: the first showcase draft fills the docs too. */
  enabled: boolean;
  canFill: boolean;
  reason: 'no-repo' | 'no-fleet' | null;
  message: string | null;
  /** The fill ticket not done yet, if any. */
  openTicket: { id: string; text: string; status: string | null } | null;
  /** A fill ticket was ever created on this map. */
  started: boolean;
  /** Show "Fill the docs": it can, and no fill ever ran (offered once). */
  offer: boolean;
}

/** POST /api/maps/:id/showcase/docs-fill — the ticket (null when every page is covered) and the gap list. */
export interface DocsFillStart {
  node: Node | null;
  created: boolean;
  gap: DocsGap;
  message: string;
}

/** One markdown doc of the repo, as read. */
export interface RepoDocInput {
  path: string;
  text: string;
}

const MD = /\.(md|markdown)$/i;
/** Docs that are not reference docs: instructions to agents, legal, history, the showcase draft. */
const NOT_REFERENCE = /(^|\/)(claude|agents|qwen|gemini|copilot-instructions|changelog|changes|history|license|licence|code_of_conduct|security|pull_request_template|issue_template)[^/]*\.(md|markdown)$/i;
const SKIP_DIRS = /(^|\/)(node_modules|vendor|\.github|\.gitea|\.forgejo|\.claude|dist|build)\//i;

/** Is this a doc the gap check reads? */
export function isReferenceDocCandidate(path: string): boolean {
  return MD.test(path) && !NOT_REFERENCE.test(path) && !SKIP_DIRS.test(path) && path !== 'docs/showcase-draft.md';
}

interface KindRule {
  path: RegExp;
  heading: RegExp;
  /** The basics a doc on it has; each failing test is one `missing` entry. */
  basics: Array<{ what: string; test: (text: string) => boolean }>;
}

const words = (t: string) => (t.replace(/```[\s\S]*?```/g, ' ').match(/[\p{L}\p{N}]+/gu) ?? []).length;
const codeBlock = (t: string) => /```[\s\S]*?```|(^|\n) {4}\S/.test(t);
const countMatches = (t: string, re: RegExp) => (t.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`)) ?? []).length;

const RULES: Record<DocsPageKind, KindRule> = {
  overview: {
    path: /(^|\/)(readme|overview|introduction|intro|about|index)\.(md|markdown)$/i,
    heading: /^(overview|introduction|about|what is\b|what it is\b)/i,
    basics: [{ what: 'a description in a few sentences', test: (t) => words(t) >= 50 }],
  },
  architecture: {
    path: /(^|\/|[-_])(architecture|design|system[-_]?design|structure)[^/]*\.(md|markdown)$/i,
    heading: /\b(architecture|how it is built|how it's built|system design|components|structure)\b/i,
    basics: [
      { what: 'a diagram (mermaid)', test: (t) => /```mermaid|!\[[^\]]*\]\([^)]+\)/i.test(t) },
      { what: 'the parts described', test: (t) => words(t) >= 80 },
    ],
  },
  api: {
    path: /(^|\/|[-_])(api|apis|endpoints|routes|rest|reference|interface)[^/]*\.(md|markdown)$/i,
    heading: /\b(api|apis|endpoints?|routes|public interface|rest interface)\b/i,
    basics: [
      {
        what: 'the endpoints or functions listed',
        test: (t) => countMatches(t, /\b(GET|POST|PUT|PATCH|DELETE)\s+`?\//) + countMatches(t, /`[A-Za-z_$][\w$.]*\([^`]*\)`/) >= 3,
      },
    ],
  },
  'data-model': {
    path: /(^|\/|[-_])(data[-_]?model|schema|models|database|entities|domain[-_]?model)[^/]*\.(md|markdown)$/i,
    heading: /\b(data model|schema|entities|database|domain model|models)\b/i,
    basics: [
      {
        what: 'the entities and their fields',
        test: (t) => /\|\s*:?-{3,}/.test(t) || codeBlock(t) || countMatches(t, /`[A-Za-z_][\w.]*`/) >= 5,
      },
    ],
  },
  setup: {
    path: /(^|\/|[-_])(setup|install|installation|getting[-_]?started|development|developing|contributing|running|quick[-_]?start|local[-_]?dev)[^/]*\.(md|markdown)$/i,
    heading: /\b(setup|set up|install|installation|getting started|development|run(ning)? (it )?locally|quick ?start|build(ing)?|testing|tests)\b/i,
    basics: [
      { what: 'the commands to run it', test: (t) => codeBlock(t) || /`(npm|pnpm|yarn|make|go|cargo|pip|python|docker|bun|deno|mvn|gradle|dotnet)\b[^`]*`/.test(t) },
      { what: 'how to run the tests', test: (t) => /\btests?\b/i.test(t) },
    ],
  },
  glossary: {
    path: /(^|\/|[-_])(glossary|terms|terminology|vocabulary|concepts)[^/]*\.(md|markdown)$/i,
    heading: /\b(glossary|terminology|terms|vocabulary|definitions|key concepts)\b/i,
    basics: [
      {
        what: 'at least three terms defined',
        test: (t) => countMatches(t, /^\s*(?:[-*]\s+)?\*\*[^*\n]+\*\*\s*(?:[—:–-]|\s\(|$)/m) + countMatches(t, /^\|[^|\n]+\|[^|\n]+\|/m) + countMatches(t, /^:\s+\S/m) >= 3,
      },
    ],
  },
};

/** Does the file name say the doc is this reference page as a whole (docs/api.md)? A README only ever is the overview. */
export function isDocsPagePath(kind: DocsPageKind, path: string): boolean {
  return RULES[kind].path.test(path) && (kind === 'overview' || !/(^|\/)readme\.(md|markdown)$/i.test(path));
}

const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;

/** Docs about tests, fixtures or examples, not the project: never the overview or the setup page. */
const TEST_DIRS = /(^|\/)(tests?|e2e|__tests__|fixtures?|specs?|cypress|playwright|examples?|samples?|mocks?)\//i;
/** A README in a folder under docs/ is about that folder (a tour, a section), not the project. */
const NESTED_DOCS_README = /^docs\/.+\/readme\.(md|markdown)$/i;
/** Where the project overview is: the root README / index, or a page directly under docs/. */
const OVERVIEW_PLACE = /^(docs\/)?[^/]+$/i;
/** Headings about tests and setup only — such a README is not the overview. */
const TEST_SETUP_HEADING = /\b(tests?|testing|e2e|end[- ]to[- ]end|specs?|fixtures?|setup|set up|install(ation|ing)?|getting started|requirements|prerequisites|running|run(ning)? (it|the|locally)|build(ing)?|environment|debug(ging)?|ci|troubleshooting)\b/i;

/** Is this doc about the project as a whole, for the overview or the setup page? */
function aboutTheProject(kind: DocsPageKind, doc: RepoDocInput): boolean {
  if (kind !== 'overview' && kind !== 'setup') return true;
  if (TEST_DIRS.test(doc.path) || NESTED_DOCS_README.test(doc.path)) return false;
  if (kind === 'setup') return true;
  if (!OVERVIEW_PLACE.test(doc.path)) return false;
  // A README / index about tests or setup only is not the overview: its title says so, or every
  // heading below the title does and the text before them says little about the project.
  const heads = headings(doc.text);
  if (heads.length === 0) return true;
  const titled = heads[0].level === 1;
  if (titled && TEST_SETUP_HEADING.test(heads[0].text)) return false;
  const rest = titled ? heads.slice(1) : heads;
  if (rest.length === 0 || !rest.every((h) => TEST_SETUP_HEADING.test(h.text))) return true;
  const intro = doc.text.split('\n').slice(titled ? heads[0].index + 1 : 0, rest[0].index).join('\n');
  return words(intro) >= 50;
}

function headings(text: string): Array<{ index: number; level: number; text: string }> {
  const heads: Array<{ index: number; level: number; text: string }> = [];
  let fence = false;
  text.split('\n').forEach((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) return;
    const m = HEADING.exec(line);
    if (m) heads.push({ index, level: m[1].length, text: m[2].trim() });
  });
  return heads;
}

/** The doc's sections: each heading with its text up to the next heading of the same or a higher level. */
function sections(text: string): Array<{ heading: string; text: string }> {
  const lines = text.split('\n');
  const heads = headings(text);
  return heads.map((h, i) => {
    const next = heads.slice(i + 1).find((n) => n.level <= h.level);
    return { heading: h.text, text: lines.slice(h.index, next ? next.index : lines.length).join('\n') };
  });
}

/**
 * The file name a new page gets, following the docs/ layout: UPPER_CASE
 * names when most docs there are (docs/ARCHITECTURE.md), snake_case when
 * underscores are the custom, else kebab-case.
 */
export function docsPagePath(stem: string, existingPaths: readonly string[]): string {
  const names = existingPaths
    .filter((p) => isDocsMarkdownPath(p) && p.split('/').length === 2)
    .map((p) => p.slice(DOCS_FILL_DIR.length + 1).replace(MD, ''))
    .filter((n) => !/^readme$/i.test(n) && /[a-z]/i.test(n));
  const upper = names.filter((n) => n === n.toUpperCase()).length;
  const snake = names.filter((n) => n.includes('_')).length;
  const kebab = names.filter((n) => n.includes('-')).length;
  let name = stem;
  if (names.length > 0 && upper * 2 > names.length) name = stem.replace(/-/g, '_').toUpperCase();
  else if (snake > kebab) name = stem.replace(/-/g, '_');
  let path = `${DOCS_FILL_DIR}/${name}.md`;
  // A file there already (one the check did not count as this page): a fresh name.
  for (let i = 2; existingPaths.includes(path); i++) path = `${DOCS_FILL_DIR}/${name}-${i}.md`;
  return path;
}

interface Candidate {
  path: string;
  heading: string | null;
  missing: string[];
  byPath: boolean;
}

/**
 * The gap check: each reference page covered, thin or missing against the
 * repo's markdown. A doc whose path names the page (docs/api.md) is about
 * it as a whole; elsewhere a section whose heading names it is. Covered
 * when one has every basic; thin when one is there but misses some — the
 * section goes into it when it is under docs/, else (README.md…) a new page
 * under docs/ is written and the doc left alone; missing otherwise.
 */
export function docsGapCheck(docs: readonly RepoDocInput[], taken: readonly string[] = []): DocsGap {
  const readable = docs.filter((d) => isReferenceDocCandidate(d.path));
  // `taken`: paths that exist but count for nothing (hidden from readers) — never a target.
  const allPaths = [...docs.map((d) => d.path), ...taken];
  const planned: string[] = [...allPaths];
  const pages: DocsGapEntry[] = DOCS_FILL_PAGES.map((spec) => {
    const rule = RULES[spec.kind];
    const candidates: Candidate[] = [];
    for (const doc of readable) {
      if (!aboutTheProject(spec.kind, doc)) continue;
      const missingIn = (text: string) => rule.basics.filter((b) => !b.test(text)).map((b) => b.what);
      // README.md is the overview as a whole; for the other pages only its sections count.
      if (isDocsPagePath(spec.kind, doc.path)) {
        candidates.push({ path: doc.path, heading: null, missing: missingIn(doc.text), byPath: true });
        continue;
      }
      for (const s of sections(doc.text)) {
        if (rule.heading.test(s.heading)) candidates.push({ path: doc.path, heading: s.heading, missing: missingIn(s.text), byPath: false });
      }
    }
    const full = candidates.find((c) => c.missing.length === 0);
    if (full) return { kind: spec.kind, title: spec.title, status: 'covered', doc: { path: full.path, heading: full.heading }, missing: [], target: full.path };
    const best = [...candidates].sort((a, b) => a.missing.length - b.missing.length || Number(b.byPath) - Number(a.byPath) || Number(isDocsMarkdownPath(b.path)) - Number(isDocsMarkdownPath(a.path)))[0];
    if (best) {
      let target = best.path;
      if (!isDocsMarkdownPath(best.path)) {
        target = docsPagePath(spec.stem, planned);
        planned.push(target);
      }
      return { kind: spec.kind, title: spec.title, status: 'thin', doc: { path: best.path, heading: best.heading }, missing: best.missing, target };
    }
    const target = docsPagePath(spec.stem, planned);
    planned.push(target);
    return { kind: spec.kind, title: spec.title, status: 'missing', doc: null, missing: [], target };
  });
  return { pages, toWrite: pages.filter((p) => p.status !== 'covered').slice(0, DOCS_FILL_MAX_PAGES) };
}

/** One line per page — the brief's gap list and the tool's answer. */
export function docsGapLine(p: DocsGapEntry): string {
  const where = p.doc ? `\`${p.doc.path}\`${p.doc.heading ? ` → "${p.doc.heading}"` : ''}` : null;
  if (p.status === 'covered') return `- **${p.title}**: covered by ${where}`;
  if (p.status === 'thin') {
    const into = p.target === p.doc?.path ? `add a section to \`${p.target}\`` : `write \`${p.target}\` (${where} is outside docs/ and is left as it is)`;
    return `- **${p.title}**: thin — ${where} misses ${p.missing.join(', ')}; ${into}`;
  }
  return `- **${p.title}**: missing — write \`${p.target}\``;
}

const lines = (s: string) => s.replace(/\r\n/g, '\n').replace(/\s+$/, '').split('\n');

/**
 * What a PR added to a doc, when that is all it did: the whole file for a
 * new one (`base` null); for an existing doc, the one block of lines added
 * with every existing line kept, in order. Null when it changed or removed
 * existing text — a fill never rewrites a doc.
 */
export function addedSection(base: string | null, head: string): string | null {
  if (base === null) return head.trim() ? head.replace(/\s+$/, '') : null;
  const b = lines(base);
  const h = lines(head);
  let pre = 0;
  while (pre < b.length && pre < h.length && b[pre] === h[pre]) pre++;
  let suf = 0;
  while (suf < b.length - pre && suf < h.length - pre && b[b.length - 1 - suf] === h[h.length - 1 - suf]) suf++;
  if (pre + suf < b.length) return null; // an existing line changed or went
  const added = h.slice(pre, h.length - suf).join('\n').trim();
  return added || null;
}

/** The repo files a page cites: back-ticked or linked paths the repo has. */
export function citedFiles(text: string, repoFiles: ReadonlySet<string>): string[] {
  const out = new Set<string>();
  const add = (raw: string) => {
    const p = raw.trim().replace(/^(\.\.\/)+|^\.?\//, '').replace(/[#?].*$/, '').replace(/:\d+([-–]\d+)?$/, '');
    if (repoFiles.has(p)) out.add(p);
  };
  for (const m of text.matchAll(/`([^`\s]+)`/g)) add(m[1]);
  for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) add(m[1]);
  return [...out];
}

/** The page's first heading (the section's title), else the file name. */
export function sectionHeading(section: string, path: string): string {
  for (const l of section.split('\n')) {
    const m = HEADING.exec(l);
    if (m) return m[2].trim().slice(0, 120);
  }
  return path.split('/').pop()!.replace(MD, '');
}

/** Which reference page a written file is, from the gap's targets (null: not one the gap asked for). */
export function pageForPath(gap: Pick<DocsGap, 'toWrite'> | null, path: string): DocsGapEntry | null {
  return gap?.toWrite.find((p) => p.target === path) ?? null;
}

export interface DocsFillPrFile {
  path: string;
  previousPath?: string;
  /** The text the PR added (addedSection); null = it rewrote existing text, or the file is gone. */
  section: string | null;
  /** The file was deleted by the PR. */
  removed?: boolean;
}

/** What may keep a fill PR from merging before any check runs: what it changes. */
export function docsFillPrIssues(files: readonly DocsFillPrFile[]): string[] {
  const reasons: string[] = [];
  if (files.length === 0) reasons.push('the PR changes no file');
  if (files.length > DOCS_FILL_MAX_PAGES) reasons.push(`it writes ${files.length} pages — a fill writes at most ${DOCS_FILL_MAX_PAGES}`);
  for (const f of files) {
    if (f.removed) reasons.push(`it deletes ${f.path}`);
    else if (f.previousPath) reasons.push(`it renames ${f.previousPath} to ${f.path}`);
    else if (isDocsMarkdownPath(f.path) && f.section === null) reasons.push(`it rewrites existing text in ${f.path} — a fill only adds pages or sections`);
  }
  return reasons;
}
