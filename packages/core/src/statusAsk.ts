/**
 * Status questions in the reader's chat ("Ask about this project", #817).
 *
 * "Can you tell me the status of the login rework" is a question about
 * the WORK, not about how the product works: the map answers it (tickets,
 * their status, progress, when they last moved), not the tour, the docs
 * or the code. Such a question once went through the tour → docs → code
 * order on a slow local model and used up all 12 steps before it reached
 * the map.
 *
 * So the server recognises a status question (isStatusQuestion), matches
 * the map's tickets to it up front (matchStatusNodes: the question's words
 * in the ticket text, plus the semantic matches when embeddings are on),
 * and puts them in the prompt (renderStatusContext) with the answer shape
 * of STATUS_ANSWER_RULES — a one-line verdict, the tickets as links with
 * status and date, what the name was taken to mean. An answer from the
 * map is never written into the docs: status goes stale within days.
 */

/** Words that make a question about where the work stands. English, plus German input. */
const STATUS_PATTERNS: RegExp[] = [
  // The status OF the work — not "how is the status of a node derived" (a product question).
  /^(?!\s*(how|why)\b).*\b(status|progress) (of|on)\b/i,
  /\b(what('s| is)|any|give me (an?|the)) (the )?(status|progress|update|news)\b/i,
  /\bwhere (do|are) (we|things) stand\b/i,
  /\bwhere are we (with|on)\b/i,
  /\bhow far (along )?(is|are)\b/i,
  // "is X done (yet)" — done/finished/shipped, not "implemented/working" (how-it-works questions).
  /^\s*(is|are|was|were|has|have)\b[^?]{0,80}\b(done|finished|ready|complete|completed|shipped|merged|released)\b/i,
  /\bwhen will\b[^?]{0,80}\b(be )?(done|finished|ready|shipped|released|land|ship)\b/i,
  /\bwhat('s| is) (still )?(left|open|missing) (on|for|in)\b/i,
  /\bstand (der|beim|bei)\b/i,
  /\bwie weit (ist|sind)\b/i,
  /^\s*(ist|sind)\b[^?]{0,80}\b(fertig|erledigt)\b/i,
];

export function isStatusQuestion(question: string): boolean {
  const q = question.trim();
  if (!q) return false;
  return STATUS_PATTERNS.some((p) => p.test(q));
}

/** Words that say nothing about WHICH work is meant. */
const STOP = new Set(
  (
    'a an the of to in on for at by with from and or but is are was were be been being do does did can could would should will shall may might must ' +
    'you your we our us i me my it its this that these those there here what whats which who whom whose when where why how ' +
    'tell show give please status progress update updates news state stand standing far along done finished ready complete completed ' +
    'implemented shipped merged released working work open left missing blocked blocking stuck eta deadline timeline any about current currently ' +
    'now yet still already so far thing things part feature ticket tickets task tasks item items ' +
    'der die das den dem des ein eine einen und oder ist sind wird wann wie weit stand fertig erledigt bitte mir uns zum zur von mit'
  ).split(' '),
);

/** The words of the question that name the work: lower case, stop words out, a light stem. */
export function statusQueryTerms(question: string): string[] {
  const words = question
    .toLowerCase()
    .replace(/[^\p{L}\p{N}#\- ]+/gu, ' ')
    .split(/\s+/)
    .map((w) => w.replace(/^-+|-+$/g, ''))
    .filter((w) => w.length >= 2 && !STOP.has(w));
  return [...new Set(words)].slice(0, MAX_TERMS);
}

/** A long question names its work in its first words; more terms only cost regex runs over the map. */
const MAX_TERMS = 12;

/** A light stem so "detection" meets "detect", "exports" meets "export", "routers" meets "routing". */
function stem(w: string): string {
  return w
    .replace(/(?<=\p{L}{3})(ions?|ings?|ed|s)$/u, '');
}

export interface StatusNode {
  id: string;
  parentId: string | null;
  text: string;
  status: string | null;
  /** Rolled up (computeTree) for a parent, the leaf's own otherwise. */
  progress: number | null;
  updatedAt: string;
}

export interface StatusMatch {
  node: StatusNode;
  /** Titles from the root's child down to the parent. */
  path: string[];
  score: number;
}

const MAX_MATCHES = 20;
const SEMANTIC_MIN = 0.6;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The tickets the question is about: each question word found at a word
 * start in the ticket's text (or, at half weight, its parent's — "the
 * exports" under "CSV exports") scores by how rare it is on the map, so
 * the word that names the work ("router") outweighs the ones every other
 * ticket has ("probe", "detect"); a semantic match adds to it. The root is
 * never a match.
 */
export function matchStatusNodes(question: string, nodes: StatusNode[], semantic: Array<{ nodeId: string; score: number }> = [], limit = MAX_MATCHES): StatusMatch[] {
  const terms = statusQueryTerms(question);
  const patterns = terms.map((t) => new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(stem(t))}`, 'iu'));
  const total = nodes.length || 1;
  const weights = patterns.map((p) => {
    const df = nodes.filter((n) => p.test(n.text)).length;
    return Math.log((total + 1) / (df + 1));
  });
  const weightSum = weights.reduce((a, b) => a + b, 0) || 1;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const sem = new Map(semantic.map((s) => [s.nodeId, s.score]));
  const pathOf = (n: StatusNode): string[] => {
    const out: string[] = [];
    let p = n.parentId ? byId.get(n.parentId) : undefined;
    while (p && p.parentId) {
      out.unshift(p.text);
      p = p.parentId ? byId.get(p.parentId) : undefined;
    }
    return out;
  };
  const out: StatusMatch[] = [];
  for (const n of nodes) {
    if (!n.parentId) continue;
    const parent = n.parentId ? byId.get(n.parentId)?.text ?? '' : '';
    let score = 0;
    patterns.forEach((p, i) => {
      if (p.test(n.text)) score += weights[i];
      else if (p.test(parent)) score += weights[i] / 2;
    });
    score /= weightSum;
    // Semantic search always returns its nearest 10, related or not: a close one adds a little
    // (≤ 0.5 at cosine 1), a loose one nothing — it never outranks the words that name the work.
    const semScore = sem.get(n.id);
    if (semScore !== undefined && semScore >= SEMANTIC_MIN) score += (semScore - SEMANTIC_MIN) / (1 - SEMANTIC_MIN) / 2;
    if (score <= 0) continue;
    out.push({ node: n, path: pathOf(n), score });
  }
  out.sort((a, b) => b.score - a.score || b.node.updatedAt.localeCompare(a.node.updatedAt));
  // A word found in only one of several terms is weak: keep the clear matches when there are some.
  const best = out[0]?.score ?? 0;
  return out.filter((m) => m.score >= best * 0.3).slice(0, limit);
}

/** The status a reader reads: the node's own, else from its progress. */
export function statusLabel(n: Pick<StatusNode, 'status' | 'progress'>): string {
  if (n.status && n.status.trim()) return n.status.trim().replace(/_/g, ' ');
  if (n.progress === 100) return 'done';
  if (n.progress && n.progress > 0) return 'in progress';
  return 'not started';
}

/** The matched tickets for the prompt: one line each, with the link the answer uses. */
export function renderStatusContext(mapId: string, matches: StatusMatch[]): string {
  if (matches.length === 0) return 'No ticket on the map matches the words of the question.';
  return matches
    .map((m) => {
      const n = m.node;
      const pct = n.progress !== null && n.progress !== undefined ? `, ${Math.round(n.progress)}%` : '';
      const where = m.path.length ? ` (under ${m.path.slice(-2).join(' › ')})` : '';
      return `- [${n.text.replace(/[[\]]/g, '')}](/?map=${mapId}&node=${n.id})${where} — ${statusLabel(n)}${pct}, last changed ${n.updatedAt.slice(0, 10)}`;
    })
    .join('\n');
}

/** The answer shape for a status question; the Sources line names the map. */
export const STATUS_ANSWER_RULES = `This is a question about WHERE THE WORK STANDS. The map of the work answers it — not the showcase, the docs or the code. The tickets on the map that match the question are listed below, with their status and when they last changed. Answer from them:
- Start with ONE line that gives the verdict in bold: done / partly done (what is open) / in progress / not started / not on the map.
- Then list the tickets that matter, each as the markdown link given below, with its status and date — open ones first, then the most relevant done ones; at most 8. Leave out tickets that are about something else.
- Say in one short line what you took the reader's name for the work to mean (e.g. "I took 'login rework' to mean these tickets.").
- When the list below does not fit the question, call search_nodes (or semantic_search) with other words once or twice; when still nothing fits, reply with the single UNANSWERED: line.
- The status comes from the map only — never from the code or the docs, and never guess dates.
- Then what the work IS, from the wiki (the repo's docs, listed below): when one of them is about it, read_doc it and add one or two sentences on what it does, then the line
  Covered by the docs: <doc path> § <the section heading>
  When no doc is about it, write nothing about what it does.
- End with the Sources line: Sources: the map (and the doc you read, e.g. "Sources: the map; docs/probes.md").
- When no doc is about it, add after the Sources line one line naming the lasting knowledge the wiki lacks:
  Topic: What is <the work, in the reader's words> and how does it work?
  (The wiki then gets a page on it, written from the code — the status never goes into the wiki: it is read live from the map.)`;

/** The Sources item a map answer names. */
export const MAP_SOURCE_ITEM = 'the map';
