/**
 * Every blocker reaches a person or resolves itself (19.11.2026).
 *
 * Free-text blockers ("Waiting on Dan: merge PR #62 …") held tickets out of
 * the queue but never reached the Questions card: plan_lint's
 * blocker-without-question found them, nothing acted on it. A blocker now
 * has a kind (flag_blocker):
 *
 *   question     a decision someone has to make → a question row on the
 *                Questions card (answerer default the map owner)
 *   person-step  something a person has to do → needs-human, the text the
 *                "Next step (a person)" on Your steps (no blocker)
 *   session      work an agent can do, but only one with access the fleet
 *                lacks (ssh to a host, a signed-in browser, a local device)
 *                → the `session` tag, the text the "Next step (a session)";
 *                no blocker, no to-do for a person (28.12.2026)
 *   external     a party outside (vendor, client) → kept as a blocker with
 *                a re-check date; on that date the owner is asked again
 *   waits-on     another ticket → a dependency, no blocker (clears itself)
 *
 * A blocker set without a kind (old clients, update_node blockedReason) is
 * classified after UNKINDED_GRACE_MINUTES: a dependency when its text names
 * an open ticket/PR of the same map or of a map of the same product (its
 * repo named: "owner/name#N", "name#N", "name PR #N"); else a session's
 * work when the text says so (sessionWork — a decision mixed in stays a
 * question); else a question to the map owner when
 * the text reads as one (a "?", a choice); else a person-step (#853 — a
 * status note "Still needs AWS: 1. bucket 2. restore test" became an empty
 * "Question for you" with nothing asked in it).
 * A text that says only "Waits for owner/name#N to merge", the ticket on
 * another map of the same owner outside the product (no dependency can
 * reach it), is an external wait that ends by itself: the blocker goes
 * once that ticket is done (waitState).
 * Fleet workers' own notes ("Fleet worker <host>: …") keep their path —
 * the blocker row on Your steps and the worker's own asks. The one
 * exception: "needs a decision: …" on a ticket it let go of, when what it
 * asks for is a session's work (workerSessionWork).
 *
 * The question and re-check rows are derived on read like the other
 * MindBlown rows (humanSteps.ts): the node's blockerInfo is the truth, and
 * answering writes the node.
 */
import type { Ask } from './asks.js';
import { WORKER_WAIT_NOTE } from './dispatch.js';
import { isActionStep } from './stepText.js';
import { isForgeLink, type BlockerInfo, type ExternalLink } from './types.js';

/** How long an unkinded blocker waits before it is classified — its author can still pick a kind. */
export const UNKINDED_GRACE_MINUTES = 60;

/** Default wait before an external blocker is asked about again. */
export const EXTERNAL_RECHECK_DAYS = 7;

export const QUESTION_ASK_PREFIX = 'question-';
export const EXTERNAL_ASK_PREFIX = 'external-';
export const EXTERNAL_ASK_OPTIONS = ['Still waiting', 'Unblocked'] as const;

export function questionAskId(nodeId: string): string {
  return QUESTION_ASK_PREFIX + nodeId;
}

/** The node a blocker question row is about, or null for any other ask id. */
export function questionAskNodeId(askId: string): string | null {
  return askId.startsWith(QUESTION_ASK_PREFIX) && askId.length > QUESTION_ASK_PREFIX.length ? askId.slice(QUESTION_ASK_PREFIX.length) : null;
}

export function externalAskId(nodeId: string): string {
  return EXTERNAL_ASK_PREFIX + nodeId;
}

/** The node an external re-check row is about, or null for any other ask id. */
export function externalAskNodeId(askId: string): string | null {
  return askId.startsWith(EXTERNAL_ASK_PREFIX) && askId.length > EXTERNAL_ASK_PREFIX.length ? askId.slice(EXTERNAL_ASK_PREFIX.length) : null;
}

/** The re-check date of an external wait flagged at `now`: `days` later (default EXTERNAL_RECHECK_DAYS). */
export function externalRecheckAt(now: Date, days: number = EXTERNAL_RECHECK_DAYS): string {
  return new Date(now.getTime() + Math.max(0, days) * 86_400_000).toISOString();
}

/**
 * A person's name on the Questions card: their own answerer name if they set
 * one (users.answerer_name — "Dan" for Daniel Haas, the name the fleet's
 * collector files his asks under), else the first name ("Dan Haas" → "Dan").
 * Every ask source that names a user goes through here, so one person is one
 * group on the card.
 */
export function answererName(userName: string | null | undefined, own?: string | null): string {
  return own?.trim() || (userName ?? '').trim().split(/\s+/)[0] || 'Dan';
}

/** A user's answerer name: as set (null = none) and the name in effect. */
export interface AnswererSetting {
  answererName: string | null;
  effective: string;
}

/** The longest answerer name a user may set. */
export const ANSWERER_NAME_MAX = 40;

/** null = valid; else why. Empty/null clears it (back to the first name). */
export function validateAnswererName(name: unknown): string | null {
  if (name === null || name === undefined) return null;
  if (typeof name !== 'string') return 'answererName must be a string or null';
  const t = name.trim();
  if (t.length > ANSWERER_NAME_MAX) return `answererName must be at most ${ANSWERER_NAME_MAX} characters`;
  if (/\s/.test(t)) return 'answererName is one word, e.g. "Dan"';
  return null;
}

/** A fleet worker's own note on its ticket — it keeps its current path (Your steps, the worker's asks). */
export function isWorkerNote(reason: string | null | undefined): boolean {
  return WORKER_WAIT_NOTE.test((reason ?? '').trim());
}

type BlockerNode = {
  id: string;
  text: string;
  blockedReason?: string | null;
  blockedAt?: string | null;
  blockerInfo?: BlockerInfo | null;
  priority?: string | null;
  externalLinks?: ExternalLink[];
  percentComplete?: number | null;
  claimedBySession?: string | null;
  updatedAt?: string;
};

/** A blocker nobody gave a kind: free text, not a fleet worker's note. */
export function isUnkindedBlocker(n: Pick<BlockerNode, 'blockedReason' | 'blockerInfo'>): boolean {
  const reason = (n.blockedReason ?? '').trim();
  return reason !== '' && !n.blockerInfo && !isWorkerNote(reason);
}

/**
 * An unkinded blocker older than the grace — the hourly classification
 * takes it. A blocker from before blockedAt existed has no clock: only
 * the one-time run takes it (`legacy`), after its dry run was read.
 */
export function unkindedDue(n: BlockerNode, now: Date, opts: { legacy?: boolean } = {}): boolean {
  if (!isUnkindedBlocker(n) && !workerSessionWork(n)) return false;
  const since = Date.parse(n.blockedAt ?? '');
  if (Number.isNaN(since)) return opts.legacy === true;
  return now.getTime() - since >= UNKINDED_GRACE_MINUTES * 60_000;
}

/**
 * A reference a blocker names: "owner/repo#12", "owner/repo PR #12",
 * "repo#12", "repo PR #12", "PR #12", "#12". `name` is a bare repo name
 * ("repo#12") — it points at a sibling map of the product only when that
 * map's repo has the name; else it reads as "#12".
 */
export interface BlockerRef {
  repo: string | null;
  name?: string;
  number: number;
}

export function blockerRefs(text: string): BlockerRef[] {
  const out: BlockerRef[] = [];
  const kw = '(?:PR|pull request|issue|ticket)';
  const re = new RegExp(`(?<![\\w./-])(?:([\\w.-]+\\/[\\w.-]+)(?:\\s+${kw})?\\s*|([\\w.-]+)(?:\\s+${kw}\\s*)?)?#(\\d+)\\b`, 'gi');
  for (const m of (text ?? '').matchAll(re)) {
    const ref: BlockerRef = { repo: m[1]?.toLowerCase() ?? null, number: Number(m[3]) };
    if (m[2]) ref.name = m[2].toLowerCase();
    if (!out.some((r) => r.repo === ref.repo && r.name === ref.name && r.number === ref.number)) out.push(ref);
  }
  return out;
}

function linksTo(n: { externalLinks?: ExternalLink[] }, ref: { repo: string | null; number: number }): boolean {
  return (n.externalLinks ?? []).some((l) => {
    if (!isForgeLink(l)) return false;
    const m = /^(.+)#(\d+)$/.exec(l.externalId);
    return m != null && Number(m[2]) === ref.number && (ref.repo == null || m[1].toLowerCase() === ref.repo);
  });
}

type RefNode = { id: string; status: string | null; externalLinks?: ExternalLink[]; completedAt?: string | null };

/**
 * Another map of the same product (Products 7/7): the repo bound to it
 * (`owner/name`), its nodes and its own done predicate. A blocker naming
 * that repo waits on the map's node for the issue / PR.
 */
export interface SiblingMap<N extends RefNode = RefNode> {
  repo: string;
  nodes: Iterable<N>;
  isDone: (status: string | null) => boolean;
}

/**
 * The open node the blocker's text names through its issue or PR link —
 * the ticket it waits on: in the same map, or in a sibling map of the
 * product whose repo the reference names ("owner/name#N", "name#N",
 * "name PR #N"). Null when it names none, or only finished ones (a wait
 * on finished work is a question: why still?).
 */
export function waitedOnNode<N extends RefNode>(
  node: { id: string; blockedReason?: string | null },
  nodes: Iterable<N>,
  isDone: (status: string | null) => boolean,
  siblings: SiblingMap<N>[] = [],
): N | null {
  const refs = blockerRefs(node.blockedReason ?? '');
  if (refs.length === 0) return null;
  const all = [...nodes];
  const open = (list: Iterable<N>, done: (s: string | null) => boolean, ref: { repo: string | null; number: number }) =>
    [...list].find((n) => n.id !== node.id && !done(n.status) && linksTo(n, ref)) ?? null;
  for (const ref of refs) {
    const sibling = siblings.find((s) => {
      const repo = s.repo.toLowerCase();
      return ref.repo != null ? repo === ref.repo : ref.name != null && repo.split('/').pop() === ref.name;
    });
    if (sibling) {
      const hit = open(sibling.nodes, sibling.isDone, { repo: sibling.repo.toLowerCase(), number: ref.number });
      if (hit) return hit;
      // A sibling's own repo names no node of this map either: no fallback to "#N" here.
      if (ref.repo == null) continue;
    }
    const hit = open(all, isDone, ref);
    if (hit) return hit;
  }
  return null;
}

const WAIT_REF = '(?:(?:the|ticket|issue|PR|pull request)\\s+)*(?:[\\w.-]+(?:\\/[\\w.-]+)?(?:\\s+(?:PR|pull request|issue|ticket))?\\s*)?#\\d+(?:\\s*\\([^()]*\\))?';
const PURE_WAIT = new RegExp(
  `^(?:still\\s+)?(?:waits?|waiting|blocked)\\s+(?:for|on|by)\\s+${WAIT_REF}(?:(?:\\s*,\\s*(?:and\\s+)?|\\s+and\\s+)${WAIT_REF})*` +
    '(?:\\s+(?:to\\s+(?:be\\s+)?(?:merged?|land(?:ed)?|closed?|done|finish(?:ed)?)|(?:is|are)\\s+(?:merged|closed|done|finished)))?' +
    '(?:\\s*[;,.]\\s*(?:claude|the fleet|the session|i|we)\\s+(?:then\\s+)?clears?\\s+(?:this|it)(?:\\s+then)?)?\\s*\\.?$',
  'i',
);

/**
 * The tickets a blocker waits on when its text says nothing else ("Waits
 * for owner/name#865 (…) to merge; Claude clears this then"). Null for any
 * other text: "to be deployed" or "…, then pick a vendor" is not over when
 * the ticket is done.
 */
export function pureWaitRefs(text: string | null | undefined): BlockerRef[] | null {
  const t = (text ?? '').trim();
  if (!PURE_WAIT.test(t)) return null;
  // What stands in brackets describes the ticket; a number there is not another wait.
  return blockerRefs(t.replace(/\([^()]*\)/g, ' '));
}

/**
 * Whether a pure wait is over: every ticket it names was finished after the
 * blocker was set. 'open' = at least one is not done. Null = cannot tell:
 * another text, a ticket on none of these maps, or one that was done
 * already when the blocker was written (then it waits for something else).
 * `maps`: the node's own map first — a bare "#N" is read there only.
 */
export function waitState<N extends RefNode>(
  node: { id: string; blockedReason?: string | null; blockedAt?: string | null },
  maps: [own: Omit<SiblingMap<N>, 'repo'> & { repo: string | null }, ...others: SiblingMap<N>[]],
): 'open' | 'over' | null {
  const refs = pureWaitRefs(node.blockedReason);
  const since = Date.parse(node.blockedAt ?? '');
  if (!refs?.length || Number.isNaN(since)) return null;
  let open = false;
  for (const ref of refs) {
    const named = ref.repo != null || ref.name != null;
    const hits = maps.flatMap((m, i) => {
      const repo = m.repo?.toLowerCase() ?? null;
      if (!named ? i > 0 : ref.repo != null ? i > 0 && repo !== ref.repo : repo?.split('/').pop() !== ref.name) return [];
      return [...m.nodes].filter((n) => n.id !== node.id && linksTo(n, { repo: ref.repo ?? (named ? repo : null), number: ref.number })).map((n) => ({ n, done: m.isDone(n.status) }));
    });
    if (hits.length === 0) return null;
    if (hits.some((h) => !h.done)) open = true;
    else if (!hits.some((h) => Date.parse(h.n.completedAt ?? '') >= since)) return null;
  }
  return open ? 'open' : 'over';
}

/**
 * Does a blocker's text read as a question — a "?", a decision to make
 * ("decide", "choose", "whether", "either"), or a short "A or B"? Anything
 * else (a status note, a to-do list) is something a person has to do.
 */
export function readsAsQuestion(text: string | null | undefined): boolean {
  const t = (text ?? '').trim();
  if (t.includes('?')) return true;
  // Not "decision": a recorded one ("Decision (Dan, 12 Dec): …") is a note, not an ask.
  if (/\b(decide|choose|choice|whether|either)\b/i.test(t)) return true;
  // "Stripe or Adyen" — a short line offering two things, not a long sentence that happens to hold an "or".
  return t.split('\n').some((line) => /^\s*(\S+\s+){1,3}or\s+\S+(\s+\S+){0,3}\s*$/i.test(line));
}

/** Work only a session can do, and the decision that was mixed into its text, if any. */
export interface SessionWork {
  work: string;
  question: string | null;
}

/** Longer than this is no note about missing access: a person reads it. Also bounds the matching, which runs in the API process. */
const SESSION_TEXT_MAX = 2000;

/** "The fleet can't reach the iMac": all four in one sentence. Tested one by one — a single pattern over them backtracks for seconds on a long text. */
const FLEET_LACKS = [
  /\bfleet\b/i,
  /\b(?:can['’]?t|cannot|can not|no|not|lacks?)\b/i,
  /\b(?:reach|access|connect|log ?in)/i,
  /\b(?:imac|mac(?:book| mini| studio)?|hosts?|servers?|machines?|simulators?|devices?|network|vpn)\b/i,
];

/** The access the fleet lacks and a session has. */
const SESSION_ACCESS = [
  /\bssh\b/i,
  /\b(?:in|from|with|on) (?:your|a|the) (?:own )?(?:shell|terminal)\b/i,
  /\b(?:signed|logged)[- ]in browser\b/i,
  /\b(?:on|via|needs?|requires?) (?:the |an? )?(?:imac|mac(?:book| mini| studio)?)\b/i,
  /\b(?:ios|iphone|ipad|xcode|android)\b[^.\n]*\bsimulators?\b|\bxcodebuild\b|\bxcrun\b/i,
];
/** What stays a person's whatever else the text says: accounts, money, secrets, store consoles, a real phone, hands on hardware, an approval. */
const PERSON_ONLY = [
  /\baccounts?\b|\bsign(?:ing)? (?:up|off)\b|\bsign in to\b|\bapprov(?:e|al)\b/i,
  /\bpass(?:word|phrase|code)s?\b|\b(?:2fa|mfa|captcha)\b|\b(?:one-time|verification) codes?\b|\b(?:api|secret|access|license|recovery|signing)[- ]keys?\b|\bcredentials?\b|\btokens?\b|\bsecrets?\b/i,
  /\bpay(?:ing|ments?)?\b|\bbilling\b|\binvoices?\b|\bbuy\b|\bpurchase\b|\bsubscri(?:be|ption)\b|\bcredit card\b/i,
  /\bapp ?store ?connect\b|\b(?:play|store|developer) console\b|\bgoogle play\b|\bplay\.google\b|\bdeveloper\.apple\b|\bapple developer\b/i,
  /\b(?:real|physical|actual)\b[^.\n]{0,20}\b(?:i?phones?|ipads?|androids?|handsets?|tablets?|devices?)\b/i,
  /\b(?:on|with) (?:your|an?|the|my) (?:\w+ )?(?:i?phone|ipad|android|handset|tablet)\b(?![^.\n]{0,20}\bsimulator)/i,
  // Somebody has to agree, or is waited for: nobody would be asked if a session took it.
  /\bconfirm(?:s|ation)?\b|\bpermission\b|\bgo-ahead\b|\bsign-?off\b|\b(?:wait(?:s|ing)?|blocked) (?:for|on)\b/i,
  /\bplug\b|\bunplug\b|\bpower (?:on|off|cycle)\b|\b(?:turn|switch) (?:it |the \w+ )?(?:on|off)\b/i,
];

/** Live systems and data that would be gone: a person says yes first. Read in the work only — "Should the old ones be deleted?" next to it is the question. */
const NEEDS_YES = /\bprod(?:uction)?\b|\blive (?:server|site|system|database|db|data)\b|\b(?:drop|delete|wipe|erase|truncate|purge|overwrite|destroy)\b|\brm -/i;

/** Sentences, lines and numbered items ("1. … 2. …"), each on its own. */
function segments(text: string): string[] {
  return text
    .split(/\n+|(?<=[^\d\s][.!?])\s+|\s+(?=\d+\.\s)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** "Can you run it on the iMac?" asks for work, not for a decision. */
const REQUEST = /^(?:\d+\.\s*)?(?:please\s+)?(?:can|could|would|will) you\b/i;

function isDecision(segment: string): boolean {
  return readsAsQuestion(REQUEST.test(segment) ? segment.replace(/\?/g, '') : segment);
}

/**
 * Whether a blocker's text is work for a session: an agent can do it, given
 * access the fleet lacks. Null when it is not, or when any of it is
 * something only a person can do — in doubt the person keeps it. A decision
 * in the text comes back as `question`, apart from the work; a text whose
 * work is not said apart from the decision is only a question (null).
 */
export function sessionWork(text: string | null | undefined): SessionWork | null {
  const t = (text ?? '').trim();
  if (t.length > SESSION_TEXT_MAX) return null;
  // "No ssh key for the iMac" is the missing access, not a secret to hand over.
  const said = t.replace(/\bssh (?:keys?|credentials?|logins?|access)\b/gi, 'ssh');
  if (PERSON_ONLY.some((re) => re.test(said))) return null;
  const all = segments(t);
  const decisions = all.filter(isDecision);
  const options = all.filter((s) => /^options:/i.test(s) && !decisions.includes(s));
  const work = all.filter((s) => !decisions.includes(s) && !options.includes(s)).join(' ');
  const lacksAccess = SESSION_ACCESS.some((re) => re.test(work)) || segments(work).some((s) => FLEET_LACKS.every((re) => re.test(s)));
  if (!lacksAccess || NEEDS_YES.test(work)) return null;
  if (decisions.length === 0) return options.length === 0 ? { work, question: null } : null;
  return isActionStep(work) ? { work, question: [...decisions, ...options].join('\n') } : null;
}

/**
 * The session's work in a fleet worker's own note ("Fleet worker <host>:
 * needs a decision: the fleet can't reach the iMac … run it in your own
 * shell"), once the worker let go of the ticket. Null for every other note:
 * a held claim, red CI, a conflict, a real question.
 */
export function workerSessionWork(n: Pick<BlockerNode, 'blockedReason' | 'blockerInfo' | 'claimedBySession'>): SessionWork | null {
  if (n.blockerInfo || n.claimedBySession || !isWorkerNote(n.blockedReason)) return null;
  const said = /^needs a decision:?\s*([\s\S]+)$/i.exec((n.blockedReason ?? '').trim().replace(WORKER_WAIT_NOTE, ''));
  return said && sessionWork(said[1]);
}

/** What the classification makes of an unkinded blocker. */
export type UnkindedPlan = ({ kind: 'session' } & SessionWork) | { kind: 'waits-on'; targetNodeId: string } | { kind: 'question' } | { kind: 'person-step' };

export function classifyUnkinded<N extends RefNode>(
  node: { id: string; blockedReason?: string | null },
  nodes: Iterable<N>,
  isDone: (status: string | null) => boolean,
  siblings: SiblingMap<N>[] = [],
): UnkindedPlan {
  const target = waitedOnNode(node, nodes, isDone, siblings);
  if (target) return { kind: 'waits-on', targetNodeId: target.id };
  const session = sessionWork(node.blockedReason);
  if (session) return { kind: 'session', ...session };
  return readsAsQuestion(node.blockedReason) ? { kind: 'question' } : { kind: 'person-step' };
}

function baseAsk(node: BlockerNode, mapId: string): Ask {
  const links = node.externalLinks ?? [];
  const issue = links.find((l) => isForgeLink(l) && !l.isPullRequest);
  const pr = links.find((l) => isForgeLink(l) && l.isPullRequest);
  return {
    id: '',
    map_id: mapId,
    ticket: null,
    requirement: null,
    title: node.text,
    url: issue?.url ?? pr?.url ?? null,
    sources: [],
    question: '',
    question_author: 'MindBlown',
    options: [],
    answerer: 'Dan',
    hint: 'decision',
    priority: node.priority ?? null,
    milestone: null,
    needs_version: false,
    idle_hours: null,
    unblocks: {
      node_id: node.id,
      node_title: node.text,
      node_status: `blocked${node.percentComplete ? ` · ${node.percentComplete} %` : ''}`,
      claimed_by: node.claimedBySession ?? null,
      worker: null,
      pr: pr?.url ?? null,
      pr_state: pr?.state ?? null,
    },
    moot: false,
  };
}

/** The question row of a node whose blocker is a question (blockerInfo.kind 'question'). */
export function buildQuestionAsk(node: BlockerNode, mapId: string, defaultAnswerer: string): Ask {
  const info = node.blockerInfo;
  return {
    ...baseAsk(node, mapId),
    id: questionAskId(node.id),
    sources: ['mindblown-question'],
    question: (node.blockedReason ?? '').trim() || '(no question given)',
    options: [...(info?.options ?? [])],
    ...(info?.optionNext ? { option_next: info.optionNext } : {}),
    answerer: info?.answerer?.trim() || defaultAnswerer,
  };
}

/** Is an external wait due for its re-check? */
export function externalRecheckDue(info: BlockerInfo | null | undefined, now: Date): boolean {
  if (info?.kind !== 'external') return false;
  const t = Date.parse(info.recheckAt ?? '');
  return Number.isNaN(t) || t <= now.getTime();
}

/** The re-check row of an external wait whose date has come. */
export function buildExternalAsk(node: BlockerNode, mapId: string, defaultAnswerer: string): Ask {
  const reason = (node.blockedReason ?? '').trim();
  return {
    ...baseAsk(node, mapId),
    id: externalAskId(node.id),
    sources: ['mindblown-external'],
    hint: 'waiting-external',
    question: `Still waiting? ${reason || '(no reason given)'}`,
    options: [...EXTERNAL_ASK_OPTIONS],
    answerer: node.blockerInfo?.answerer?.trim() || defaultAnswerer,
    unblocks: { ...baseAsk(node, mapId).unblocks, node_status: 'waiting on a party outside' },
  };
}

/** What an answer to a re-check row does: wait another round, lift the blocker, or record a decision and lift it. */
export type ExternalAnswer = 'still-waiting' | 'clear-blocker' | 'decision';

export function externalAnswerAction(decision: string): ExternalAnswer {
  const d = decision.trim().toLowerCase();
  if (d === 'still waiting' || d === 'still-waiting' || d === 'waiting') return 'still-waiting';
  if (d === 'unblocked' || d === 'unblock' || d === 'clear-blocker') return 'clear-blocker';
  return 'decision';
}
