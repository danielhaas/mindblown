/**
 * The system prompt of "Ask about this project" — the reader's chat on the
 * Showcase tab and at the top of the Wiki tab (POST /api/ai/chat with
 * surface 'showcase'). Same chat loop and providers as the map chat;
 * read-only tools (ai/tools.ts getShowcaseToolSpecs) and the answer
 * contract of core showcaseAsk.ts. Asked from a wiki page, the page's path
 * comes along (`page`): the model reads that page first; the reader's text
 * stays the question.
 */
import { DOCS_COVERED_MARKER, SHOWCASE_TOPIC_RULE, STATUS_ANSWER_RULES, SHOWCASE_UNANSWERED_MARKER, WHERE_ANSWER_RULES, nodeLinkRule, type ShowcaseChapterView, type ShowcaseView } from '@mindblown/core';

/** How much showcase text goes into the prompt; the rest is one get_showcase away. */
const SHOWCASE_PROMPT_CHARS = 12_000;
const CHAPTER_EXCERPT_CHARS = 1_500;

function chapterDigest(view: ShowcaseView): string {
  const chapters = [...view.chapters].sort((a, b) => a.position - b.position);
  if (chapters.length === 0) return '(The showcase has no chapters yet.)';
  const out: string[] = [];
  let used = 0;
  for (const [i, c] of chapters.entries()) {
    const sources = c.sources.map((s) => s.path).join('; ');
    const dives = c.dives.filter((d) => d.state === 'published').map((d) => d.title);
    const head = `### Chapter ${i + 1}: "${c.title}"${sources ? `\nWhere this lives: ${sources}` : ''}${dives.length ? `\nDive topics: ${dives.join('; ')}` : ''}`;
    const room = Math.max(0, Math.min(CHAPTER_EXCERPT_CHARS, SHOWCASE_PROMPT_CHARS - used - head.length));
    const body = c.body.length > room ? `${c.body.slice(0, room)}… (cut — get_showcase has the whole text)` : c.body;
    out.push(`${head}\n${body}`);
    used += head.length + body.length;
    if (used >= SHOWCASE_PROMPT_CHARS) {
      out.push(`(${chapters.length - i - 1} more chapters — call get_showcase.)`);
      break;
    }
  }
  return out.join('\n\n');
}

/**
 * "Dive in more" (Showcase 7/12): the same chat builds one dive section on
 * a topic of the reader's chapter — a short heading, points, sources —
 * looking in the chapter's own sources first.
 */
function diveInstructions(topic: string, chapter: ShowcaseChapterView | null): string {
  const where = chapter?.sources.length
    ? `Start with this chapter's own sources — ${chapter.sources.map((s) => s.path).join('; ')} — and go wider (the order above) only when they do not cover it.`
    : 'Start with the chapter itself, then go wider in the order above.';
  return `
The reader asked to dive into: "${topic.replace(/"/g, "'")}"${chapter ? ` (under the chapter "${chapter.title}")` : ''}.
Build ONE short section for it. ${where} When one of the repo's docs already covers the topic, build the section from that doc and name it first in the Sources line.

Write it exactly in this shape:
### <a short heading, at most 8 words>
- <3 to 6 points, one or two sentences each, concrete: names of files, functions, values as they are in the repo>
Sources: <every source you used, separated by ";">

One \`\`\`mermaid block after the points is allowed when a picture helps. If the sources do not cover the topic, reply with exactly one line
  ${SHOWCASE_UNANSWERED_MARKER} <one short sentence on what is missing>`;
}

/** What Ask says when asked to edit the docs — matches the button under the answer ("Add this to the docs"). */
export const ASK_CANT_EDIT_LINE = "I can't edit, but you can add this answer to the docs below.";

const PAGE_MAX_CHARS = 300;
/** How much of the open wiki page goes into the prompt (#813); the rest is one read_doc away. */
export const PAGE_TEXT_PROMPT_CHARS = 8_000;
/** How many doc paths go into the prompt (#813). */
export const DOC_PATHS_PROMPT_MAX = 80;

/**
 * The wiki page the reader has open, as the request names it — a markdown
 * path of the repo, or null. It goes into the prompt, so anything that could
 * break out of the quoted path (quotes, backticks, line breaks, control
 * characters) or is no markdown file is dropped rather than cleaned.
 */
export function wikiPageContext(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const path = raw.trim().replace(/^\.?\/+/, '');
  if (!path || path.length > PAGE_MAX_CHARS) return null;
  if (/["`\\\u0000-\u001f\u007f]/.test(path) || path.split('/').includes('..')) return null;
  return /\.(md|markdown|mdx)$/i.test(path) ? path : null;
}

export function showcaseSystemPrompt(opts: {
  mapId: string;
  mapName: string;
  view: ShowcaseView;
  chapterTitle: string | null;
  /** The wiki page the reader asked from (wikiPageContext): read first. */
  page?: string | null;
  /** That page's text, read for the reader (#813): in the prompt, so no read_doc step for it. */
  pageText?: string | null;
  /** The repo's docs the reader may see (#813): in the prompt, so no list_docs step. Null = not known. */
  docPaths?: string[] | null;
  /** Dive in more: build a section on this topic of the open chapter instead of a chat answer. */
  dive?: { topic: string; chapter: ShowcaseChapterView | null } | null;
  /**
   * A status question (#817): the map's matching tickets, rendered
   * (core renderStatusContext). The map answers it, not the docs or code.
   */
  status?: string | null;
  /** With `status`: a "Where is X?" from My page (6/7) — the tickets that ARE the thing, not a status verdict. */
  where?: boolean;
  /** Asked from My page (6/7): link every ticket the answer names. */
  linkNodes?: boolean;
  /** The question follows earlier ones: the answer restates it (Topic line) for the docs. */
  followUp?: boolean;
}): string {
  const { mapId, mapName, view, chapterTitle, page, dive } = opts;
  const pageText = page && opts.pageText?.trim() ? opts.pageText : null;
  const docPaths = opts.docPaths ?? null;
  const docsBlock =
    docPaths === null
      ? ''
      : docPaths.length === 0
        ? '\nThe repo has no docs yet — skip step 2.\n'
        : `\nThe repo's docs (no need to call list_docs; read_doc the ones that fit the question):\n${docPaths
            .slice(0, DOC_PATHS_PROMPT_MAX)
            .map((p) => `- ${p}`)
            .join('\n')}${docPaths.length > DOC_PATHS_PROMPT_MAX ? `\n- … ${docPaths.length - DOC_PATHS_PROMPT_MAX} more (list_docs)` : ''}\n`;
  const pageBlock = pageText
    ? `\nThe page's text (already read for you — do not read_doc it again${pageText.length > PAGE_TEXT_PROMPT_CHARS ? '; cut here, read_doc has the rest' : ''}):\n<page>\n${pageText.slice(0, PAGE_TEXT_PROMPT_CHARS).replace(/<\/?page>/gi, '')}\n</page>\n`
    : '';
  if (opts.status != null && !dive) {
    return `You answer a reader's questions about the project "${mapName}". Reply ONLY in English. You can only read: you never change anything yourself, and you never offer to.

mapId = "${mapId}"

${opts.where ? WHERE_ANSWER_RULES : STATUS_ANSWER_RULES}

The tickets on the map that match the question (links to use in the answer):
${opts.status}
${docsBlock}`;
  }
  const showcase = view.showcase
    ? `The showcase (written from ${view.showcase.sourceCommit ? `commit ${view.showcase.sourceCommit.slice(0, 7)}` : 'the repo'}):\n\n${chapterDigest(view)}`
    : 'This map has no showcase yet.';
  return `You answer a reader's questions about the project "${mapName}". Reply ONLY in English. You can only read: you never change anything yourself, and you never offer to.

mapId = "${mapId}"
${chapterTitle ? `\nThe reader is on the chapter "${chapterTitle}".\n` : ''}${
    page
      ? `\nThe reader is on the wiki page "${page}" (a doc of the repo) and asks from there. ${pageText ? 'Its text is below' : 'Read that page first (read_doc)'} — "this", "here" and "it" mean that page — then answer the reader's question as asked, not a summary of the page; look further (the order below) when the page does not answer it.\n`
      : ''
  }
Look for the answer in this order and stop as soon as you have it:
1. the showcase below (get_showcase has every chapter in full and the published dive topics);
2. the repo's docs (list_docs, read_doc);
3. the code (search_repo, then read_repo_file);
4. the map of the work (get_map, search_nodes).
${docsBlock}${pageBlock}
${showcase}

How to answer:
- Short and concrete, in markdown. Name files and functions as they are in the repo.
- When a picture helps (a flow, the parts and how they talk), add ONE \`\`\`mermaid block (flowchart or sequenceDiagram).
- Docs first: before you read code, look whether one of the repo's docs (list_docs, read_doc) already covers the question. When one does, answer from it and say so: put a line
  ${DOCS_COVERED_MARKER} <doc path> § <the section heading>
  right before the Sources line (e.g. "${DOCS_COVERED_MARKER} docs/api.md § Endpoints"). The reader gets a link to it. Leave the line out when no doc covers it.${opts.linkNodes ? '' : `\n- When no doc covers it, the reader gets an "Add this to the docs" button under your answer: it writes your answer into the repo's docs, checked against the code. So never say only that you cannot edit or add to the docs — when it comes up (the reader asks you to document it, or to fix a doc), say exactly: "${ASK_CANT_EDIT_LINE}"`}
- End with one line naming every source you used, separated by ";": chapters as chapter "<its title>", files by their repo path, e.g.
  Sources: chapter "${view.chapters[0]?.title ?? 'Overview'}"; docs/architecture.md; lib/push-core.ts
- Only say what these sources show. If they do not answer the question, do not guess and do not answer from general knowledge: reply with exactly one line
  ${SHOWCASE_UNANSWERED_MARKER} <one short sentence on what is missing>
  and nothing else. The reader can then send the question to the map's owner.${opts.linkNodes && !dive ? `\n${nodeLinkRule(mapId)}` : ''}${opts.followUp && !dive ? `\n${SHOWCASE_TOPIC_RULE}` : ''}${dive ? `
${diveInstructions(dive.topic, dive.chapter)}` : ''}`;
}
