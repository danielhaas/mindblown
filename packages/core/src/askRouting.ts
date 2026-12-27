/**
 * Routing an ask to the team member who knows (Onboarding 3/6).
 *
 * An ask is Dan's (the map owner's) until someone routes it: to one map
 * member — any member, view access included — or open to anyone on the
 * map ("who knows …"). The asker names the person (the collector item's
 * `ask_to`, or route_ask); when nobody is named, MindBlown suggests members
 * from attribution — who reported the related nodes, who proposed or
 * commented there — and the asker or the owner confirms. Never auto-assigned.
 *
 * Who may answer a routed ask: the person it is routed to, anyone on the
 * map when it is open to anyone, and — as before — editors of the map.
 */
import type { AskCheck } from './askCheck.js';
import type { Ask } from './asks.js';
import type { AskReview } from './review.js';
import type { AskStep } from './stepText.js';

/** How a routed ask shows on the card and in the wiki. */
export interface AskRouteView {
  /** The member it is routed to; null = open to anyone on the map. */
  userId: string | null;
  userName: string | null;
  /** Open to anyone on the map (with `whoKnows` as the hint). */
  anyone: boolean;
  whoKnows: string | null;
  urgent: boolean;
  /** Who confirmed the route: a user id, or null when the asker's own item named the person. */
  routedBy: string | null;
  routedAt: string;
  /** 'asker' = the ask itself named the person / hint; 'member' = someone routed it by hand. */
  source: 'asker' | 'member';
  /** When the routed person got their one message about it; null = not yet. */
  notifiedAt: string | null;
}

/** May this user answer the ask on the strength of its route alone (no edit access)? */
export function mayAnswerRouted(route: Pick<AskRouteView, 'userId' | 'anyone'> | null | undefined, userId: string): boolean {
  if (!route) return false;
  return route.anyone || route.userId === userId;
}

/** Priority P0/P1 = urgent: the routed person hears now, not in the next batch. */
export function isUrgentAsk(ask: Pick<Ask, 'priority'>): boolean {
  return ask.priority === 'P0' || ask.priority === 'P1';
}

/** A member of a map as routing sees them. */
export interface RoutingMember {
  userId: string;
  name: string;
  email: string;
  /** users.answerer_name — "Dan" for Daniel Haas. */
  answererName?: string | null;
  permission: 'view' | 'edit' | 'admin';
}

/**
 * The member an asker's `ask_to` names: their email, user id, full name,
 * answerer name, or a first name only one member carries. Case-insensitive.
 * Null when nobody (or several people) match — the owner routes it then.
 */
export function matchMember(askTo: string, members: RoutingMember[]): RoutingMember | null {
  const q = askTo.trim().toLowerCase();
  if (!q) return null;
  const exact = members.find(
    (m) => m.userId.toLowerCase() === q || m.email.toLowerCase() === q || m.name.trim().toLowerCase() === q,
  );
  if (exact) return exact;
  const byAnswerer = members.filter((m) => (m.answererName ?? '').trim().toLowerCase() === q);
  if (byAnswerer.length === 1) return byAnswerer[0];
  const byFirst = members.filter((m) => m.name.trim().split(/\s+/)[0]?.toLowerCase() === q);
  return byFirst.length === 1 ? byFirst[0] : null;
}

/** One attribution trace: this user touched the ask's area this way. */
export interface AttributionSignal {
  userId: string;
  /** `knows`: their "knows about" on the People page matches the ask (Onboarding 6/6). */
  kind: 'reporter' | 'proposer' | 'commenter' | 'supporter' | 'knows';
}

export interface AnswererSuggestion {
  userId: string;
  name: string;
  permission: RoutingMember['permission'];
  /** Why, readable: "reported 2 related tickets, commented once". */
  why: string;
  score: number;
}

const WEIGHT: Record<AttributionSignal['kind'], number> = { reporter: 3, proposer: 3, knows: 2, commenter: 2, supporter: 1 };

const PHRASE: Record<AttributionSignal['kind'], [string, string]> = {
  reporter: ['reported a related ticket', 'reported {n} related tickets'],
  proposer: ['proposed a change here', 'proposed {n} changes here'],
  commenter: ['commented here', 'commented {n} times here'],
  supporter: ['supported a proposal here', 'supported {n} proposals here'],
  knows: ['says they know about this', 'says they know about this'],
};

/**
 * Rank the members who left traces on the ask's area. Only members of the
 * map count (a forge reporter who is not one can't answer in MindBlown);
 * `exclude` drops people (the asker). At most `limit`, best first.
 */
export function suggestAnswerers(
  signals: AttributionSignal[],
  members: RoutingMember[],
  opts: { exclude?: string[]; limit?: number } = {},
): AnswererSuggestion[] {
  const byId = new Map(members.map((m) => [m.userId, m]));
  const skip = new Set(opts.exclude ?? []);
  const tally = new Map<string, Map<AttributionSignal['kind'], number>>();
  for (const s of signals) {
    if (!byId.has(s.userId) || skip.has(s.userId)) continue;
    const t = tally.get(s.userId) ?? new Map();
    t.set(s.kind, (t.get(s.kind) ?? 0) + 1);
    tally.set(s.userId, t);
  }
  const out: AnswererSuggestion[] = [];
  for (const [userId, kinds] of tally) {
    const m = byId.get(userId)!;
    let score = 0;
    const parts: string[] = [];
    for (const kind of ['reporter', 'proposer', 'knows', 'commenter', 'supporter'] as const) {
      const n = kinds.get(kind) ?? 0;
      if (n === 0) continue;
      score += WEIGHT[kind] * n;
      parts.push(n === 1 ? PHRASE[kind][0] : PHRASE[kind][1].replace('{n}', String(n)));
    }
    out.push({ userId, name: m.name, permission: m.permission, why: parts.join(', '), score });
  }
  out.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return out.slice(0, opts.limit ?? 3);
}

/** One "Can you help?" entry in the wiki. */
export interface AskHelpItem {
  askId: string;
  mapId: string;
  question: string;
  title: string | null;
  options: string[];
  /** Who asked: the question's author, or the fleet. */
  askedBy: string | null;
  /** Routed to this user (true) or open to anyone on the map (false). */
  forMe: boolean;
  whoKnows: string | null;
  urgent: boolean;
  since: string;
  /** What a check of the ask found: a recommendation, or that it is moot (askCheck.ts). */
  check?: AskCheck | null;
  /** A step that reviews what was built (review.ts). */
  review?: AskReview;
  /** A person's step: its two lines (stepText.ts). */
  step?: AskStep;
  context: {
    /** The ticket on the forge, when it has one. */
    ticketUrl: string | null;
    ticketLabel: string | null;
    /** The node on the map. */
    nodeId: string | null;
    nodeTitle: string | null;
    /** The wiki page it is about. */
    docPath: string | null;
    /** The proposal it is about. */
    proposalId: string | null;
    proposalTitle: string | null;
  };
}

/** Who might know an ask, and everyone it can be routed to. */
export interface AskSuggestResult {
  suggestions: AnswererSuggestion[];
  members: Array<Pick<RoutingMember, 'userId' | 'name' | 'permission'>>;
}
