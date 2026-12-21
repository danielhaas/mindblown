/**
 * My page 6/7 — one box (mindmap MyPage.tsx, server services/myPageIdea.ts
 * and the reader's chat with origin 'my-page', routes/ai.ts).
 *
 * The person types one thing. It is either
 *   - an idea: filed through the ticket intake below the root, parked —
 *     later, outside every version — and reported by the viewer (an
 *     idea-giver, or anyone with edit; at most IDEA_DAILY_LIMIT a day);
 *   - a question: the wiki Ask (surface 'showcase'), drawing on the docs
 *     and the map; a "Where is X?" gets the map's matching tickets up front
 *     and answers with links to them.
 *
 * The box guesses which of the two it is (guessOneBoxKind) and shows the
 * guess as a toggle the person can flip before sending.
 */

export type OneBoxKind = 'idea' | 'question';

/** The tag on every idea from My page. */
export const IDEA_TAG = 'idea';
/** The longest idea the box takes. */
export const IDEA_MAX_CHARS = 4_000;
const IDEA_TITLE_CHARS = 100;
/** The most ideas one person adds on one map in a day (the last 24 hours). */
export const IDEA_DAILY_LIMIT = 20;

/** What My page says once an idea is in. */
export const IDEA_ADDED_TEXT = 'Added to later, credited to you. It comes up when the owner reviews the later list.';

const QUESTION_START =
  /^\s*(who|what|whats|what's|where|wheres|where's|when|why|how|which|is|are|was|were|do|does|did|can|could|will|would|should|has|have|wer|wo|wann|warum|wie|welche[rsnm]?|ist|sind|gibt|kann|hat)\b/i;

/**
 * The box's guess: a question when it ends with "?" or starts like one
 * ("Where is…", "How do…", "Wo ist…"), else an idea. A guess only — the
 * toggle beside the box shows it and the person flips it.
 */
export function guessOneBoxKind(text: string): OneBoxKind {
  const t = text.trim();
  if (!t) return 'idea';
  if (/\?\s*$/.test(t)) return 'question';
  // One line that starts like a question; a longer text that happens to start with "How" stays an idea.
  if (!t.includes('\n') && QUESTION_START.test(t)) return 'question';
  return 'idea';
}

/**
 * "Where is the export?", "Where do I find the settings?", "Wo ist der
 * Export?": the person looks for a thing — the map's tickets answer where
 * it is (routes/ai.ts gives them to the model up front, with links).
 */
export function isWhereQuestion(question: string): boolean {
  return /^\s*(where('s|s)?|wo)\b/i.test(question.trim());
}

/** An idea's title: its first line, cut at a word near IDEA_TITLE_CHARS. */
export function ideaTitle(text: string): string {
  const first = text.trim().split('\n')[0].replace(/\s+/g, ' ').trim();
  if (first.length <= IDEA_TITLE_CHARS) return first;
  const cut = first.slice(0, IDEA_TITLE_CHARS - 1);
  const space = cut.lastIndexOf(' ');
  return `${space > IDEA_TITLE_CHARS / 2 ? cut.slice(0, space) : cut}…`;
}

/** The typical time of an Ask: the median of the samples (ms), or null without one. */
export function typicalAskMs(durations: number[]): number | null {
  const d = durations.filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  if (d.length === 0) return null;
  const mid = Math.floor(d.length / 2);
  return d.length % 2 ? d[mid] : Math.round((d[mid - 1] + d[mid]) / 2);
}

/** "this takes about N s" — whole seconds, at least 1; a minute and more as minutes. */
export function aboutDurationText(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 90) return `about ${s} s`;
  return `about ${Math.round(s / 60)} min`;
}

/**
 * How a "Where is X?" is answered from the map (the prompt's rules; the
 * matched tickets follow it, as markdown links). No Topic line: nothing
 * from My page goes into the wiki.
 */
export const WHERE_ANSWER_RULES = `The reader is LOOKING FOR something on the project ("Where is the export?"). The map of the work says where it is: the tickets on the map that match the question are listed below, with where they sit in the map and their status. Answer from them:
- Start with the ticket (or the two or three tickets) that ARE the thing, each as the markdown link given below, with where it sits ("under Views › Export") and its status. Leave out tickets that are about something else.
- When the list below does not fit the question, call search_nodes (or semantic_search) with other words once or twice; when still nothing fits, reply with the single UNANSWERED: line.
- Then what it is, from the wiki (the repo's docs, listed below): when one of them is about it, read_doc it and add one or two sentences on what it does and how to reach it, then the line
  Covered by the docs: <doc path> § <the section heading>
  When no doc is about it, write nothing about what it does — never guess.
- End with the Sources line: Sources: the map (and the doc you read, e.g. "Sources: the map; docs/export.md").`;

/** For any other question from My page: the tickets it names are linked, so the reader can open them. */
export function nodeLinkRule(mapId: string): string {
  return `- When you name a ticket of the map, write it as a markdown link to it: [its title](/?map=${mapId}&node=<its id>) — the ids are in get_map and search_nodes.`;
}
