/**
 * The Wiki tab (epic 99c56387): the repo's `docs/` folder read as a wiki.
 * Pure rules only — which page is home, how the sidebar is ordered and
 * grouped. Search is wikiSearch.ts, the view mindmap DocsView.tsx.
 *
 *   - Home: the page the docs fill treats as the overview (docsGapCheck),
 *     else docs/README.md, docs/index.md, the repo README.md — never none
 *     while the repo has any markdown.
 *   - Sidebar: first the reference pages in the docs fill's order
 *     (DOCS_FILL_PAGES), only those that exist; then every other page
 *     under docs/, grouped by subfolder and titled by its first `#`
 *     heading; then the markdown outside docs/ ("Other files").
 *   - A map with topics (wikiTopics.ts): the same pages, reference pages
 *     included, under their topic in the map's order, then the ones without
 *     a topic. Root-level markdown with a topic is a page too.
 *   - docs/showcase-draft.md is the showcase import format, not a page.
 */
import { DOCS_FILL_DIR, DOCS_FILL_PAGES, docsGapCheck, isDocsPagePath, type DocsPageKind } from './docsFill.js';
import { SHOWCASE_DRAFT_PATH } from './showcaseDraft.js';
import type { WikiTopic } from './wikiTopics.js';

export interface WikiDocInput {
  path: string;
  /** The text, when it was read; null = not read (a file outside the wiki, or one too large). */
  text: string | null;
  topicId?: string | null;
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

export interface WikiTopicGroup {
  /** null = the pages without a topic ("Not sorted yet"), always last. */
  topic: WikiTopic | null;
  pages: WikiPageLink[];
}

export interface WikiStructure {
  /** The page the tab opens on; null only when the repo has no markdown at all. */
  home: string | null;
  /** The pages by topic, empty topics left out. Empty on a map without topics; with topics `reference` and `groups` are empty instead. */
  topics: WikiTopicGroup[];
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

/** Why no new page can be created at this path (repo-relative, `.md` / `.markdown`), or null when it can. */
export function newDocPathProblem(path: string): string | null {
  if (!MD.test(path)) return 'A page is a Markdown file: the path must end in .md';
  if (path.startsWith('/')) return "Give the path relative to the repository, without a leading '/'";
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f]/.test(path)) return 'The path contains a character that is not allowed';
  const segments = path.split('/');
  if (segments.some((seg) => /^\.*$/.test(seg))) return "The path must not contain empty, '.' or '..' parts";
  if (segments.some((seg) => seg !== seg.trim()) || /(^|\/)\s*\.(md|markdown)$/i.test(path)) return 'The path needs a file name, and no part may start or end with a space';
  return null;
}

const pathKey = (path: string) => path.normalize('NFC').toLowerCase();

/** The path among `paths` that is this one, whatever its case: `Docs/API.md` and `docs/api.md` are one file on a Mac or Windows. */
export function findDocPath(paths: Iterable<string>, path: string): string | null {
  const key = pathKey(path);
  for (const p of paths) if (pathKey(p) === key) return p;
  return null;
}

/** `Server-Übersicht` → `docs/server-uebersicht.md`, before any check for an existing page. */
export function docPathForTitle(title: string): string {
  const slug = title
    .normalize('NFC')
    .toLowerCase()
    .replace(/[äæ]/g, 'ae')
    .replace(/[öø]/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 60)
    .replace(/^-+|-+$/g, '');
  return `${PREFIX}${slug || 'page'}.md`;
}

/** The free path for a new page with this title: numbered (`-2`, `-3`…) while a page is already there. */
export function suggestDocPath(title: string, paths: Iterable<string>): string {
  // The showcase draft's path is never a wiki page (isWikiPagePath): a page there would not show.
  const taken = new Set([...paths, SHOWCASE_DRAFT_PATH].map(pathKey));
  const first = docPathForTitle(title);
  let path = first;
  for (let n = 2; taken.has(pathKey(path)); n++) path = first.replace(MD, `-${n}.md`);
  return path;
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

/** Every page the sidebar lists above "Other files", in its order. */
export function wikiSidebarPages(wiki: WikiStructure): WikiPageLink[] {
  return [...wiki.topics.flatMap((t) => t.pages), ...wiki.reference, ...wiki.groups.flatMap((g) => g.pages)];
}

/** `topics`: the map's topic list, in order. A `topicId` that is not in it counts as none. */
export function buildWiki(docs: readonly WikiDocInput[], topics: readonly WikiTopic[] = []): WikiStructure {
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

  const missing = gap.pages.filter((p) => p.status === 'missing').map((p) => p.kind);
  const otherThan = (shown: (path: string) => boolean): WikiPageLink[] =>
    paths
      .filter((p) => !isWikiPagePath(p) && !shown(p) && p.toLowerCase() !== SHOWCASE_DRAFT_PATH)
      .sort((a, b) => depth(a) - depth(b) || a.localeCompare(b))
      .map((path) => ({ path, title: path }));

  if (topics.length > 0) {
    const groups = new Map<string | null, WikiTopicGroup>([...topics, null].map((topic) => [topic?.id ?? null, { topic, pages: [] }]));
    const referenceTitles = new Map(reference.map((r) => [r.path, r.title]));
    const shown = new Set<string>();
    for (const d of docs) {
      const topicId = d.topicId != null && groups.has(d.topicId) ? d.topicId : null;
      if (!isWikiPagePath(d.path) && d.path !== overview && !(topicId && wikiReadsText(d.path))) continue;
      shown.add(d.path);
      groups.get(topicId)!.pages.push({ path: d.path, title: referenceTitles.get(d.path) ?? titles.get(d.path)! });
    }
    for (const g of groups.values()) g.pages.sort(byTitle);
    return { home, topics: [...groups.values()].filter((g) => g.pages.length > 0), reference: [], groups: [], other: otherThan((p) => shown.has(p)), missing };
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

  return { home, topics: [], reference, groups, other: otherThan((p) => used.has(p)), missing };
}
