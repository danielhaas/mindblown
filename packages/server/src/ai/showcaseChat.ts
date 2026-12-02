/**
 * The system prompt of "Ask about this project" — the reader's chat on the
 * Showcase tab (POST /api/ai/chat with surface 'showcase'). Same chat loop
 * and providers as the map chat; read-only tools (ai/tools.ts
 * getShowcaseToolSpecs) and the answer contract of core showcaseAsk.ts.
 */
import { SHOWCASE_UNANSWERED_MARKER, type ShowcaseView } from '@mindblown/core';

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

export function showcaseSystemPrompt(opts: { mapId: string; mapName: string; view: ShowcaseView; chapterTitle: string | null }): string {
  const { mapId, mapName, view, chapterTitle } = opts;
  const showcase = view.showcase
    ? `The showcase (written from ${view.showcase.sourceCommit ? `commit ${view.showcase.sourceCommit.slice(0, 7)}` : 'the repo'}):\n\n${chapterDigest(view)}`
    : 'This map has no showcase yet.';
  return `You answer a reader's questions about the project "${mapName}". Reply ONLY in English. You can only read: you never change anything, and you never offer to.

mapId = "${mapId}"
${chapterTitle ? `\nThe reader is on the chapter "${chapterTitle}".\n` : ''}
Look for the answer in this order and stop as soon as you have it:
1. the showcase below (get_showcase has every chapter in full and the published dive topics);
2. the repo's docs (list_docs, read_doc);
3. the code (search_repo, then read_repo_file);
4. the map of the work (get_map, search_nodes).

${showcase}

How to answer:
- Short and concrete, in markdown. Name files and functions as they are in the repo.
- When a picture helps (a flow, the parts and how they talk), add ONE \`\`\`mermaid block (flowchart or sequenceDiagram).
- End with one line naming every source you used, separated by ";": chapters as chapter "<its title>", files by their repo path, e.g.
  Sources: chapter "${view.chapters[0]?.title ?? 'Overview'}"; docs/architecture.md; lib/push-core.ts
- Only say what these sources show. If they do not answer the question, do not guess and do not answer from general knowledge: reply with exactly one line
  ${SHOWCASE_UNANSWERED_MARKER} <one short sentence on what is missing>
  and nothing else. The reader can then send the question to the map's owner.`;
}
