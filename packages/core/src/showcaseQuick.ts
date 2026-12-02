/**
 * The quick version of a showcase (Showcase 13): what a map without a
 * showcase gets the moment an admin opens the Showcase tab, so nobody waits
 * for the fleet's full draft (minutes with Claude, up to an hour locally).
 *
 * Written from what MindBlown already holds — the repo's README and docs
 * list, and the map's top two levels — never from the code:
 *
 *   - AI policy `none` (or the AI failed): assembleQuickShowcase below, no
 *     model. Chapter 1 "What it is" from the README's opening section (or
 *     the map's description); one chapter per top-level branch (the issue
 *     inbox, parked branches and the draft ticket left out) with its
 *     description and live markers; a last chapter listing the repo's docs.
 *   - `any` / `local`: ONE call to the map's AI with quickShowcasePrompt,
 *     answered in the showcase draft format (showcaseDraft.ts) — 3–5 short
 *     chapters with `:::live` markers.
 *
 * It is stored as the map's draft showcase with `quick: true`; the fleet's
 * draft (server services/showcaseDraft.ts) replaces it on import, as it
 * replaces any draft.
 */
import { LIVE_BLOCKS_GUIDE, type ShowcaseChapter, type ShowcaseSource } from './showcase.js';
import type { ParsedShowcaseChapter, ParsedShowcaseDraft } from './showcaseDraft.js';
import { SHOWCASE_DRAFT_PATH, SHOWCASE_DRAFT_TAG } from './showcaseDraft.js';
import type { Node } from './types.js';

/** What the owner reads above a quick version. */
export const SHOWCASE_QUICK_NOTE = 'Quick version — written from the README, docs and map, not from the code';

/** A top-level branch of the map, with its children's titles (the map's second level). */
export interface QuickShowcaseBranch {
  title: string;
  description: string | null;
  children: string[];
}

/** One doc of the repo: its title (first heading, else the file name) and first line of text. */
export interface QuickShowcaseDoc {
  path: string;
  title: string;
  firstLine: string | null;
  /** Where it opens on the forge; null = the path stays text. */
  url: string | null;
}

export interface QuickShowcaseInput {
  mapName: string;
  mapDescription: string | null;
  /** The README's text; null = no repo or no README. */
  readme: { path: string; text: string } | null;
  /** The repo's docs; null = no repo (or it could not be read) — map only. */
  docs: QuickShowcaseDoc[] | null;
  branches: QuickShowcaseBranch[];
}

const MAX_BRANCHES = 12;
const MAX_CHILDREN = 8;
const MAX_DOCS = 40;
const MAX_DESCRIPTION = 800;
const MAX_OPENING = 2000;
const WORDS_PER_MINUTE = 200;

/** Rich text (HTML, ProseMirror-ish markup) as plain paragraphs. */
export function quickPlainText(text: string | null | undefined): string {
  if (!text) return '';
  return text
    .replace(/<\/(p|div|li|h[1-6])>|<br\s*\/?>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const para = cut.lastIndexOf('\n\n');
  const sentence = cut.lastIndexOf('. ');
  const at = para > max / 2 ? para : sentence > max / 2 ? sentence + 1 : cut.lastIndexOf(' ');
  return `${cut.slice(0, at > 0 ? at : max).trim()} …`;
}

/**
 * The README's opening section: the text after its title up to the next
 * heading — badges, images and HTML-only lines left out. Null when there
 * is none.
 */
export function readmeOpening(markdown: string): string | null {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let fence = false;
  let started = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const heading = !fence && /^#{1,6}\s/.test(line);
    const setext = !fence && /^(=+|-+)\s*$/.test(line) && out.length > 0 && out[out.length - 1].trim() !== '';
    if (heading || setext) {
      if (setext) out.pop();
      if (out.some((l) => l.trim())) break;
      started = true;
      continue;
    }
    const t = line.trim();
    // Badges, images and bare HTML (logos, centred blocks) are not prose.
    if (!fence && (/^(\[?!\[[^\]]*\]\([^)]*\)\]?(\([^)]*\))?\s*)+$/.test(t) || /^<[^>]+>$/.test(t) || /^<\/?[a-z][^>]*>.*<\/[a-z]+>$/i.test(t))) continue;
    if (!started && !t) continue;
    started = true;
    out.push(line);
  }
  const text = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return text ? clip(text, MAX_OPENING) : null;
}

/** A doc's title (its first `#` heading, else the file name) and first line of prose. */
export function quickDocSummary(path: string, text: string): { title: string; firstLine: string | null } {
  let title: string | null = null;
  let firstLine: string | null = null;
  let fence = false;
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) {
      fence = !fence;
      continue;
    }
    if (fence || !line) continue;
    const h = /^#{1,6}\s+(.+?)\s*#*$/.exec(line);
    if (h) {
      if (!title) title = h[1].trim();
      continue;
    }
    if (/^(---|===|\||<|!\[|\[!\[)/.test(line)) continue;
    firstLine = clip(line.replace(/^[-*+>]\s+/, ''), 200);
    break;
  }
  const file = path.split('/').pop()!.replace(/\.(md|markdown)$/i, '');
  return { title: title ?? file, firstLine };
}

/** The README the quick version reads: the shallowest README.md, the root one first. */
export function pickReadme(paths: string[]): string | null {
  const readmes = paths.filter((p) => /(^|\/)readme\.(md|markdown)$/i.test(p));
  readmes.sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  return readmes[0] ?? null;
}

type BranchNode = Pick<Node, 'id' | 'parentId' | 'text' | 'description' | 'tags' | 'deletedAt'> & {
  parked?: boolean;
  childrenIds?: string[];
};

/**
 * The map's top-level branches, in the root's order: children of the root
 * that hold children of their own. The issue inbox, parked branches,
 * deleted nodes and the "Draft a showcase" ticket are left out.
 */
export function quickShowcaseBranches(nodes: BranchNode[], rootNodeId: string | null, inboxNodeId: string | null): QuickShowcaseBranch[] {
  if (!rootNodeId) return [];
  const live = nodes.filter((n) => !n.deletedAt);
  const childrenOf = (id: string) => live.filter((n) => n.parentId === id);
  const root = live.find((n) => n.id === rootNodeId);
  const order = root?.childrenIds ?? [];
  const rank = (id: string) => {
    const i = order.indexOf(id);
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  };
  return childrenOf(rootNodeId)
    .filter((n) => n.id !== inboxNodeId && n.parked !== true && !n.tags.includes(SHOWCASE_DRAFT_TAG))
    .filter((n) => childrenOf(n.id).length > 0)
    .sort((a, b) => rank(a.id) - rank(b.id))
    .slice(0, MAX_BRANCHES)
    .map((n) => {
      const kids = childrenOf(n.id).filter((c) => c.parked !== true);
      kids.sort((a, b) => {
        const o = n.childrenIds ?? [];
        return (o.indexOf(a.id) >>> 0) - (o.indexOf(b.id) >>> 0);
      });
      return { title: n.text.trim() || 'Untitled', description: quickPlainText(n.description) || null, children: kids.map((c) => c.text.trim()).filter(Boolean) };
    });
}

function minutes(text: string): number {
  return Math.max(1, Math.round(text.split(/\s+/).filter(Boolean).length / WORDS_PER_MINUTE));
}

function chapter(title: string, body: string, sources: ShowcaseSource[] = []): ParsedShowcaseChapter {
  return { title, body, example: null, sources, readingMinutes: minutes(body), dives: [], diveTopics: [] };
}

/** Markdown link text without brackets that would break it. */
const linkText = (s: string) => s.replace(/[[\]]/g, '');

/** The quick version without a model (AI policy `none`, or the AI failed). Always at least one chapter. */
export function assembleQuickShowcase(input: QuickShowcaseInput): ParsedShowcaseDraft {
  const chapters: ParsedShowcaseChapter[] = [];

  const opening = input.readme ? readmeOpening(input.readme.text) : null;
  const description = quickPlainText(input.mapDescription);
  const intro = opening ?? (description ? clip(description, MAX_OPENING) : null);
  const what = [
    intro ?? `${input.mapName} has no README opening or map description yet — this chapter fills in once it has one.`,
    input.branches.length > 0 ? `The work is organised in ${input.branches.length} areas: ${input.branches.map((b) => b.title).join(', ')}. A chapter on each follows.` : null,
    ':::live status',
  ]
    .filter((p): p is string => !!p)
    .join('\n\n');
  chapters.push(chapter('What it is', what, opening && input.readme ? [{ path: input.readme.path }] : []));

  for (const b of input.branches) {
    const children = b.children.slice(0, MAX_CHILDREN);
    const more = b.children.length - children.length;
    const body = [
      b.description ? clip(b.description, MAX_DESCRIPTION) : `No description on the map for ${b.title} yet.`,
      children.length > 0 ? `What it holds: ${children.join(', ')}${more > 0 ? ` and ${more} more` : ''}.` : null,
      ':::live status',
      ':::live open-by-area',
    ]
      .filter((p): p is string => !!p)
      .join('\n\n');
    chapters.push(chapter(b.title, body));
  }

  const docs = (input.docs ?? []).filter((d) => d.path !== SHOWCASE_DRAFT_PATH);
  if (docs.length > 0) {
    const listed = docs.slice(0, MAX_DOCS);
    const lines = listed.map((d) => {
      const name = d.url ? `[${linkText(d.title)}](${d.url})` : `**${d.title}**`;
      return `- ${name} — \`${d.path}\`${d.firstLine ? `: ${d.firstLine}` : ''}`;
    });
    const more = docs.length - listed.length;
    const body = [
      `The repository's documentation, for a reader who wants more than this overview:`,
      lines.join('\n'),
      more > 0 ? `… and ${more} more in the Wiki tab.` : null,
    ]
      .filter((p): p is string => !!p)
      .join('\n\n');
    chapters.push(chapter('Read more', body, listed.map((d) => ({ path: d.path }))));
  }

  return { title: `${input.mapName}: a quick introduction`, audience: null, chapters, openQuestions: [] };
}

// ── With the map's AI ─────────────────────────────────────────

/** How long the AI's answer may be. */
export const QUICK_SHOWCASE_MAX_TOKENS = 2500;

export const QUICK_SHOWCASE_SYSTEM_PROMPT = `You write the quick first version of a project's showcase: a short guided introduction a newcomer reads in a few minutes. You only have the README, the list of docs and the project's map (its work areas) — no code. Write only what they say; never invent features, numbers or plans.

Answer with markdown only, in exactly this shape:

# <Project>: a quick introduction

## 1. <Chapter title>
A few short paragraphs in plain words.

## 2. <Chapter title>
…

3 to 5 chapters: what it is and who it is for first, then the main areas of the work, then where to read more (name docs by their path in back-ticks). Each chapter reads in about a minute — keep it short.

The docs are the project's wiki; the showcase is a tour through it. Where a doc already explains a chapter's topic, link it instead of repeating it: say in a sentence or two what the reader finds there, and end the chapter with a line naming the docs it links, like
Where this lives: docs: \`docs/architecture.md\`
— the reader gets "Read more in the wiki" links to them. Name only docs from the list.

${LIVE_BLOCKS_GUIDE}`;

/** The user turn of the one AI call: README, docs (titles and first lines), the map's top two levels. */
export function quickShowcasePrompt(input: QuickShowcaseInput): string {
  const parts: string[] = [`Project: ${input.mapName}`];
  const description = quickPlainText(input.mapDescription);
  if (description) parts.push(`Map description:\n${clip(description, MAX_OPENING)}`);
  if (input.readme) parts.push(`README (${input.readme.path}):\n${clip(input.readme.text.trim(), 6000)}`);
  const docs = (input.docs ?? []).filter((d) => d.path !== SHOWCASE_DRAFT_PATH).slice(0, MAX_DOCS);
  if (docs.length > 0) parts.push(`Docs:\n${docs.map((d) => `- \`${d.path}\` — ${d.title}${d.firstLine ? `: ${d.firstLine}` : ''}`).join('\n')}`);
  if (input.branches.length > 0) {
    parts.push(
      `The map's work areas (top two levels):\n${input.branches
        .map((b) => `- ${b.title}${b.description ? ` — ${clip(b.description, 300).replace(/\s*\n+\s*/g, ' ')}` : ''}${b.children.length > 0 ? `\n  ${b.children.slice(0, MAX_CHILDREN).join('; ')}` : ''}`)
        .join('\n')}`,
    );
  }
  parts.push('Write the quick introduction now.');
  return parts.join('\n\n');
}

/** The AI's answer as markdown: a wrapping ```markdown fence taken off. */
export function quickShowcaseAnswer(text: string): string {
  const t = text.trim();
  const m = /^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/.exec(t);
  return m ? m[1] : t;
}

// ── For the owner ─────────────────────────────────────────────

/** The chapters the owner changed since they were written (a chapter edit moves its updatedAt). */
export function showcaseEditedChapters(chapters: Array<Pick<ShowcaseChapter, 'createdAt' | 'updatedAt'>>): number {
  return chapters.filter((c) => Date.parse(c.updatedAt) - Date.parse(c.createdAt) > 1000).length;
}

/** What the fleet's import will replace, for the owner of a quick version — null when it is not quick. */
export function quickShowcaseReplaceNote(
  showcase: { quick: boolean; status: 'draft' | 'published' },
  chapters: Array<Pick<ShowcaseChapter, 'createdAt' | 'updatedAt'>>,
): string | null {
  if (!showcase.quick) return null;
  if (showcase.status === 'published') {
    return 'It is published: the fleet’s full draft never replaces a published showcase — set it back to draft to let the import replace it.';
  }
  const edited = showcaseEditedChapters(chapters);
  if (edited === 0) return 'The fleet’s full draft replaces it when it is imported.';
  return `The fleet’s full draft replaces it when it is imported — all ${chapters.length} chapters, your edits to ${edited === 1 ? '1 chapter' : `${edited} chapters`} included.`;
}
