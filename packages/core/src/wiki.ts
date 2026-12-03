/**
 * The Wiki tab (epic 99c56387): the repo's `docs/` folder read as a wiki.
 * Pure rules only — which page is home, how the sidebar is ordered and
 * grouped, what search finds. The view is mindmap DocsView.tsx.
 *
 *   - Home: the page the docs fill treats as the overview (docsGapCheck),
 *     else docs/README.md, docs/index.md, the repo README.md — never none
 *     while the repo has any markdown.
 *   - Sidebar: first the reference pages in the docs fill's order
 *     (DOCS_FILL_PAGES), only those that exist; then every other page
 *     under docs/, grouped by subfolder and titled by its first `#`
 *     heading; then the markdown outside docs/ ("Other files").
 *   - docs/showcase-draft.md is the showcase import format, not a page.
 */
import { DOCS_FILL_DIR, DOCS_FILL_PAGES, docsGapCheck, isDocsPagePath, type DocsPageKind } from './docsFill.js';
import { SHOWCASE_DRAFT_PATH } from './showcaseDraft.js';
import { markdownToPlain } from './markdownText.js';

export interface WikiDocInput {
  path: string;
  /** The text, when it was read; null = not read (a file outside the wiki, or one too large). */
  text: string | null;
}

export interface WikiPageLink {
  path: string;
  title: string;
}

export interface WikiReferencePage extends WikiPageLink {
  kind: DocsPageKind;
}

export interface WikiGroup {
  /** The subfolder under docs/ ('' = docs/ itself). */
  dir: string;
  pages: WikiPageLink[];
}

export interface WikiStructure {
  /** The page the tab opens on; null only when the repo has no markdown at all. */
  home: string | null;
  reference: WikiReferencePage[];
  groups: WikiGroup[];
  /** Markdown outside docs/, by path — collapsed in the sidebar. */
  other: WikiPageLink[];
  /** Reference pages the gap check finds missing — "Fill the docs" is offered for them. */
  missing: DocsPageKind[];
}

const MD = /\.(md|markdown)$/i;
const README = /(^|\/)(readme|index)\.(md|markdown)$/i;
const PREFIX = `${DOCS_FILL_DIR}/`;

/** Under docs/ and a page of the wiki (the showcase draft is not). */
export function isWikiPagePath(path: string): boolean {
  return path.startsWith(PREFIX) && MD.test(path) && path.toLowerCase() !== SHOWCASE_DRAFT_PATH;
}

/** Which texts the wiki reads: its pages, and the root-level markdown the overview may be. */
export function wikiReadsText(path: string): boolean {
  return isWikiPagePath(path) || (!path.includes('/') && MD.test(path));
}

/** The page's first `#` heading outside code fences, else its file name without the extension. */
export function wikiTitle(path: string, text: string | null): string {
  if (text) {
    let fence = false;
    for (const line of text.split('\n')) {
      if (/^\s*(```|~~~)/.test(line)) fence = !fence;
      if (fence) continue;
      const m = /^#\s+(.+?)\s*#*\s*$/.exec(line);
      if (m) return m[1].replace(/\s+/g, ' ').slice(0, 120);
    }
  }
  return path.slice(path.lastIndexOf('/') + 1).replace(MD, '');
}

const dirOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const depth = (path: string) => path.split('/').length;
const byTitle = (a: WikiPageLink, b: WikiPageLink) =>
  Number(README.test(b.path)) - Number(README.test(a.path)) || a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }) || a.path.localeCompare(b.path);

export function buildWiki(docs: readonly WikiDocInput[]): WikiStructure {
  const paths = docs.map((d) => d.path);
  const has = new Set(paths);
  const lower = new Map(paths.map((p) => [p.toLowerCase(), p]));
  const titles = new Map(docs.map((d) => [d.path, wikiTitle(d.path, d.text)]));
  const gap = docsGapCheck(docs.map((d) => ({ path: d.path, text: d.text ?? '' })));
  const wikiPages = paths.filter(isWikiPagePath).sort((a, b) => depth(a) - depth(b) || a.localeCompare(b));

  const gapOverview = gap.pages.find((p) => p.kind === 'overview');
  const overview =
    (gapOverview && gapOverview.status !== 'missing' && gapOverview.doc && has.has(gapOverview.doc.path) ? gapOverview.doc.path : null) ??
    ['docs/readme.md', 'docs/index.md', 'readme.md'].map((p) => lower.get(p)).find((p) => p !== undefined) ??
    null;
  // No overview: still open on a page, never on an empty screen — it just isn't called the Overview.
  const home = overview ?? wikiPages[0] ?? [...paths].sort((a, b) => depth(a) - depth(b) || a.localeCompare(b))[0] ?? null;

  const used = new Set<string>();
  const reference: WikiReferencePage[] = [];
  for (const spec of DOCS_FILL_PAGES) {
    let path: string | null = null;
    if (spec.kind === 'overview') {
      path = overview;
    } else {
      // The docs fill's own pick when it is a whole page of the wiki, else a wiki page its file name names.
      const g = gap.pages.find((p) => p.kind === spec.kind);
      if (g?.doc && g.status !== 'missing' && g.doc.heading === null && isWikiPagePath(g.doc.path) && !used.has(g.doc.path)) path = g.doc.path;
      path ??= wikiPages.find((p) => !used.has(p) && isDocsPagePath(spec.kind, p)) ?? null;
    }
    if (!path) continue;
    used.add(path);
    reference.push({ kind: spec.kind, path, title: spec.title });
  }

  const byDir = new Map<string, WikiPageLink[]>();
  for (const path of wikiPages) {
    if (used.has(path)) continue;
    const dir = dirOf(path).slice(PREFIX.length);
    const list = byDir.get(dir) ?? [];
    list.push({ path, title: titles.get(path)! });
    byDir.set(dir, list);
  }
  const groups = [...byDir.entries()]
    .sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)))
    .map(([dir, pages]) => ({ dir, pages: pages.sort(byTitle) }));

  const other = paths
    .filter((p) => !isWikiPagePath(p) && !used.has(p) && p.toLowerCase() !== SHOWCASE_DRAFT_PATH)
    .sort((a, b) => depth(a) - depth(b) || a.localeCompare(b))
    .map((path) => ({ path, title: path }));

  return { home, reference, groups, other, missing: gap.pages.filter((p) => p.status === 'missing').map((p) => p.kind) };
}

export interface WikiSearchHit extends WikiPageLink {
  /** A stretch of text around the first match; null when only the title or path matched. */
  snippet: string | null;
}

/** Case-insensitive search over the titles and text of the pages (and the paths of the unread ones). Title hits first. */
export function searchWiki(pages: ReadonlyArray<WikiPageLink & { text: string | null }>, query: string, limit = 50): WikiSearchHit[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const titled: WikiSearchHit[] = [];
  const inText: WikiSearchHit[] = [];
  for (const p of pages) {
    const inTitle = p.title.toLowerCase().includes(q) || p.path.toLowerCase().includes(q);
    // Searched and quoted as the reader sees the page: words, not `**` or backticks.
    const text = p.text ? markdownToPlain(p.text) : null;
    const at = text ? text.toLowerCase().indexOf(q) : -1;
    if (!inTitle && at < 0) continue;
    let snippet: string | null = null;
    if (at >= 0 && text) {
      const start = Math.max(0, at - 40);
      const end = Math.min(text.length, at + q.length + 60);
      snippet = `${start > 0 ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${end < text.length ? '…' : ''}`;
    }
    (inTitle ? titled : inText).push({ path: p.path, title: p.title, snippet });
  }
  return [...titled, ...inText].slice(0, limit);
}
