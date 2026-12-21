/**
 * The wiki's People page (Onboarding 6/6): who is on the project, their
 * role, what they know about, and what they contributed. Generated on
 * every read from what the map already records — no AI:
 *
 *   role          — the invite's role label (Onboarding 1/6); the map's
 *                   creator is "Owner" unless a label says otherwise
 *   knows about   — free text each person sets for themselves on the map;
 *                   it also feeds "Who knows?" on an ask (Onboarding 3/6)
 *   contributed   — ideas credited to them (the nodes they are the
 *                   reporter of — My page's rule, core myIdeas —
 *                   proposals aside), proposals accepted / merged /
 *                   declined / shipped (Contributions), wiki
 *                   pages credited to them (a shipped proposal's docs
 *                   change), asks answered and decisions made (the
 *                   Decisions page's entries, matched to the person by
 *                   the name they carry)
 *
 * Fleet agents are listed apart, under "Agents", with what they built
 * recently. They are not people.
 *
 * Privacy: no email address ever leaves here; a person may hide their
 * contribution list (from everyone but themselves).
 */
import type { AttributionSignal } from './askRouting.js';
import type { DecisionEntry } from './decisions.js';
import { parseSession } from './claimTrail.js';
import type { Proposal } from './proposals.js';
import { ideaCreditedTo } from './myIdeas.js';
import type { Node } from './types.js';

export const MAX_KNOWS_ABOUT = 500;

/** What a person sets for themselves on a map. */
export interface PersonProfile {
  userId: string;
  /** Free text: "billing, the Stripe import, German law". Null = not set. */
  knowsAbout: string | null;
  /** Their contribution list is shown to them only. */
  hideContributions: boolean;
}

/** A person of the map as the page builds on it — never with an email. */
export interface PeopleMember {
  userId: string;
  name: string;
  /** users.answerer_name — the name asks are answered under ("Dan"). */
  answererName?: string | null;
  permission: 'view' | 'edit' | 'admin';
  /** The invite's role label (Onboarding 1/6). */
  roleLabel: string | null;
  /** Created the map. */
  owner: boolean;
  /** My page 1/7: the owner marked them as idea-giver — the map opens on My page for them. */
  ideaGiver?: boolean;
  /** My page 3/7: the map's external documents (attached files, imported specs) came from them. */
  externalDocsSource?: boolean;
}

/** One thing a person contributed, with where to open it. */
export interface ContributionLink {
  title: string;
  /** ISO 8601. */
  at: string;
  /** Opens the proposal in the wiki. */
  proposalId: string | null;
  /** Opens a wiki page. */
  docPath: string | null;
  /** Opens a ticket on the map. */
  nodeId: string | null;
  /** An outside link (the forge ticket, a PR). */
  url: string | null;
}

export interface Contributions {
  /** Live nodes on the map credited to them (reportedBy) — a proposal node counts as a proposal below instead. */
  ideasCredited: ContributionLink[];
  /** Their proposals accepted onto the plan (and in progress), not merged. */
  proposalsAccepted: ContributionLink[];
  /** Their proposals merged into another ticket or proposal (a duplicate), not shipped yet. */
  proposalsMerged: ContributionLink[];
  /** Their proposals declined. */
  proposalsDeclined: ContributionLink[];
  /** Their proposals that shipped. */
  proposalsShipped: ContributionLink[];
  /** Wiki pages changed after their proposal, crediting them. */
  wikiPages: ContributionLink[];
  /** Asks they answered («Decision (name, date): …»). */
  asksAnswered: ContributionLink[];
  /** Proposals they decided, doc changes they took back. */
  decisions: ContributionLink[];
}

export interface PersonEntry {
  userId: string;
  name: string;
  /** The role shown: the invite's label, "Owner" for the creator without one; null = none. */
  role: string | null;
  permission: PeopleMember['permission'];
  owner: boolean;
  /** My page 1/7: marked as the map's idea-giver (a landing default, not access). */
  ideaGiver: boolean;
  /** My page 3/7: the map's external documents came from them — ideas from those documents are theirs. */
  externalDocsSource: boolean;
  knowsAbout: string | null;
  /** They hid their contribution list. */
  hidden: boolean;
  /** Null when hidden from this viewer. */
  contributions: Contributions | null;
  /** The viewer themselves — they may edit "knows about" and the hide option. */
  you: boolean;
}

/** Something a fleet built: a ticket it finished. */
export interface AgentBuild {
  nodeId: string;
  title: string;
  /** When the fleet finished it (ISO 8601). */
  at: string;
  /** The ticket's pull request, when it has one. */
  pr: { label: string; url: string } | null;
}

/** A fleet working on the map — listed apart from the people. */
export interface AgentEntry {
  fleetId: string;
  name: string;
  /** The worker hosts seen in its recent claims ("claudia", "njoerd"). */
  hosts: string[];
  /** Newest first, at most AGENT_BUILDS_SHOWN, from the last AGENT_RECENT_DAYS days. */
  built: AgentBuild[];
  /** All it finished in that window (built may be cut). */
  builtCount: number;
}

export const AGENT_RECENT_DAYS = 30;
export const AGENT_BUILDS_SHOWN = 10;

/** GET /api/maps/:id/people */
export interface PeoplePage {
  people: PersonEntry[];
  agents: AgentEntry[];
}

/**
 * My page 3/7 — "Credit ideas": one node the AI pass thinks came from a
 * person, with a one-line reason ("from the attached spec, section 3").
 * The owner ticks/unticks and confirms; nothing is written by the pass.
 */
export interface IdeaCreditProposal {
  nodeId: string;
  text: string;
  reason: string;
  /** Who the node is credited to now ("Dan", "GitHub @rita"); null = nobody. */
  currentReporter: string | null;
}

/** POST /api/maps/:id/people/:userId/credit-ideas/propose */
export interface IdeaCreditProposals {
  userId: string;
  name: string;
  proposals: IdeaCreditProposal[];
  /** Nodes the pass looked at. */
  scanned: number;
  /** The map had more nodes than one pass reads; the rest were not looked at. */
  truncated: boolean;
}

/** POST /api/maps/:id/people/:userId/credit-ideas — the confirmed ones. */
export interface IdeaCreditResult {
  userId: string;
  name: string;
  /** Node ids now credited to them (already theirs included). */
  credited: string[];
  /** Node ids not on the map (or deleted) — nothing written for them. */
  notFound: string[];
}

/** PUT /api/maps/:id/people/me */
export interface PersonProfileInput {
  knowsAbout?: string | null;
  hideContributions?: boolean;
}

export function validateProfileInput(input: unknown): string | null {
  if (!input || typeof input !== 'object') return 'Body must be an object';
  const b = input as Record<string, unknown>;
  if (b.knowsAbout === undefined && b.hideContributions === undefined) return 'Pass knowsAbout and/or hideContributions';
  if (b.knowsAbout !== undefined && b.knowsAbout !== null && typeof b.knowsAbout !== 'string') return 'knowsAbout must be a string or null';
  if (typeof b.knowsAbout === 'string' && b.knowsAbout.trim().length > MAX_KNOWS_ABOUT) return `knowsAbout is at most ${MAX_KNOWS_ABOUT} characters`;
  if (b.hideContributions !== undefined && typeof b.hideContributions !== 'boolean') return 'hideContributions must be a boolean';
  return null;
}

/** Trimmed; empty = null. */
export function normalizeKnowsAbout(text: string | null | undefined): string | null {
  const t = (text ?? '').replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, MAX_KNOWS_ABOUT) : null;
}

// ── Who a decision's name means ──────────────────────────────────

/**
 * The member a decision's `by` (a name, as written in «Decision (Dan, …)»
 * or stamped from the user) means: full name, answerer name, or a first
 * name only one member carries. Case-insensitive. Null = nobody / several.
 */
export function memberByName<T extends Pick<PeopleMember, 'userId' | 'name' | 'answererName'>>(by: string | null | undefined, members: readonly T[]): T | null {
  const q = (by ?? '').trim().toLowerCase();
  if (!q) return null;
  const full = members.filter((m) => m.name.trim().toLowerCase() === q);
  if (full.length === 1) return full[0];
  const answerer = members.filter((m) => (m.answererName ?? '').trim().toLowerCase() === q);
  if (answerer.length === 1) return answerer[0];
  const first = members.filter((m) => m.name.trim().split(/\s+/)[0]?.toLowerCase() === q);
  return first.length === 1 ? first[0] : null;
}

// ── Contributions ────────────────────────────────────────────────

const newest = (a: ContributionLink, b: ContributionLink) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0);

function proposalLink(p: Pick<Proposal, 'nodeId' | 'title' | 'createdAt'>): ContributionLink {
  return { title: p.title, at: p.createdAt, proposalId: p.nodeId, docPath: null, nodeId: null, url: null };
}

function decisionLink(e: DecisionEntry): ContributionLink {
  return {
    title: e.title,
    at: e.at,
    proposalId: e.source === 'proposal' ? e.nodeId : null,
    docPath: e.docPath,
    nodeId: e.source === 'ask' ? e.nodeId : null,
    url: e.ticket?.url ?? e.link?.url ?? null,
  };
}

/**
 * Everyone's contributions on the map, by user id: their proposals (the
 * proposer is the node's reporter) accepted, merged, declined and shipped
 * — each counted once, where it stands — the wiki pages
 * their shipped proposals changed, and the decisions — answered asks
 * apart from the rest — whose `by` names them. Ahead of all that, the
 * ideas credited to them: the live nodes of `credited` whose reporter
 * they are (My page's rule, `ideaCreditedTo`), each opening its node. A
 * proposal node (live or not, in `proposalNodeIds`) is left out there:
 * it counts as a proposal.
 */
export function buildContributions(
  members: readonly Pick<PeopleMember, 'userId' | 'name' | 'answererName'>[],
  proposals: readonly Pick<Proposal, 'nodeId' | 'title' | 'createdAt' | 'stage' | 'proposer' | 'shipped' | 'mergedInto'>[],
  decisions: readonly DecisionEntry[],
  credited: readonly Pick<Node, 'id' | 'text' | 'reportedBy' | 'deletedAt' | 'createdAt'>[] = [],
  proposalNodeIds: ReadonlySet<string> = new Set(),
): Map<string, Contributions> {
  const out = new Map<string, Contributions>();
  for (const m of members) {
    out.set(m.userId, { ideasCredited: [], proposalsAccepted: [], proposalsMerged: [], proposalsDeclined: [], proposalsShipped: [], wikiPages: [], asksAnswered: [], decisions: [] });
  }

  const isProposal = new Set([...proposalNodeIds, ...proposals.map((p) => p.nodeId)]);
  for (const n of credited) {
    const userId = ideaCreditedTo(n);
    if (!userId || n.deletedAt != null || isProposal.has(n.id)) continue;
    out.get(userId)?.ideasCredited.push({ title: n.text, at: n.createdAt, proposalId: null, docPath: null, nodeId: n.id, url: null });
  }

  for (const p of proposals) {
    const c = p.proposer?.kind === 'user' ? out.get(p.proposer.userId) : undefined;
    if (!c) continue;
    if (p.stage === 'done') {
      c.proposalsShipped.push(proposalLink(p));
      const path = p.shipped?.wikiPath;
      if (path && !c.wikiPages.some((w) => w.docPath === path)) {
        c.wikiPages.push({ title: path, at: p.shipped?.at ?? p.createdAt, proposalId: null, docPath: path, nodeId: null, url: null });
      }
    } else if (p.stage === 'declined') {
      c.proposalsDeclined.push(proposalLink(p));
    } else if (p.mergedInto || p.stage === 'merged') {
      c.proposalsMerged.push(proposalLink(p));
    } else if (p.stage === 'accepted' || p.stage === 'in_progress') {
      c.proposalsAccepted.push(proposalLink(p));
    }
  }

  for (const e of decisions) {
    const m = memberByName(e.by, members);
    const c = m ? out.get(m.userId) : undefined;
    if (!c) continue;
    (e.source === 'ask' ? c.asksAnswered : c.decisions).push(decisionLink(e));
  }

  for (const c of out.values()) for (const list of Object.values(c) as ContributionLink[][]) list.sort(newest);
  return out;
}

/** The counts line: "3 ideas credited · 2 proposals accepted · 1 proposal merged · 1 proposal shipped · 1 wiki page credited · 3 asks answered · 2 decisions". Empty = nothing yet. */
export function contributionSummary(c: Contributions): string {
  const part = (n: number, one: string, many: string) => (n === 0 ? null : `${n} ${n === 1 ? one : many}`);
  return [
    part(c.ideasCredited.length, 'idea credited', 'ideas credited'),
    part(c.proposalsAccepted.length, 'proposal accepted', 'proposals accepted'),
    part(c.proposalsMerged.length, 'proposal merged', 'proposals merged'),
    part(c.proposalsDeclined.length, 'proposal declined', 'proposals declined'),
    part(c.proposalsShipped.length, 'proposal shipped', 'proposals shipped'),
    part(c.wikiPages.length, 'wiki page credited', 'wiki pages credited'),
    part(c.asksAnswered.length, 'ask answered', 'asks answered'),
    part(c.decisions.length, 'decision', 'decisions'),
  ]
    .filter(Boolean)
    .join(' · ');
}

// ── The page ─────────────────────────────────────────────────────

const LEVEL: Record<PeopleMember['permission'], number> = { admin: 0, edit: 1, view: 2 };

/**
 * The People list as `viewerId` sees it: owner first, then by access and
 * name. A person who hid their contributions shows them to themselves only.
 */
export function peopleEntries(
  members: readonly PeopleMember[],
  profiles: readonly PersonProfile[],
  contributions: ReadonlyMap<string, Contributions>,
  viewerId: string | null,
): PersonEntry[] {
  const byUser = new Map(profiles.map((p) => [p.userId, p]));
  return [...members]
    .sort((a, b) => Number(b.owner) - Number(a.owner) || LEVEL[a.permission] - LEVEL[b.permission] || a.name.localeCompare(b.name))
    .map((m) => {
      const prof = byUser.get(m.userId);
      const hidden = prof?.hideContributions === true;
      const you = viewerId !== null && viewerId === m.userId;
      return {
        userId: m.userId,
        name: m.name,
        role: m.roleLabel?.trim() || (m.owner ? 'Owner' : null),
        permission: m.permission,
        owner: m.owner,
        ideaGiver: m.ideaGiver === true,
        externalDocsSource: m.externalDocsSource === true,
        knowsAbout: prof?.knowsAbout ?? null,
        hidden,
        contributions: hidden && !you ? null : (contributions.get(m.userId) ?? null),
        you,
      };
    });
}

// ── "Knows about" for ask routing (Onboarding 3/6) ───────────────

const KNOWS_STOP = new Set('the and for with from into about this that all any how what who why not are was can its our you your'.split(' '));

/** Distinct words of a text, lower-case, 3+ letters, a plural 's' dropped. */
export function knowsWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (raw.length < 3 || KNOWS_STOP.has(raw)) continue;
    out.add(raw.length > 4 && raw.endsWith('s') ? raw.slice(0, -1) : raw);
  }
  return out;
}

/**
 * The people whose "knows about" shares a word with the ask (its question,
 * title, ticket, wiki page): one `knows` signal each — a plain text match.
 */
export function knowsAboutSignals(askText: string, profiles: readonly Pick<PersonProfile, 'userId' | 'knowsAbout'>[]): AttributionSignal[] {
  const words = knowsWords(askText);
  if (words.size === 0) return [];
  const out: AttributionSignal[] = [];
  for (const p of profiles) {
    if (!p.knowsAbout) continue;
    for (const w of knowsWords(p.knowsAbout)) {
      if (words.has(w)) {
        out.push({ userId: p.userId, kind: 'knows' });
        break;
      }
    }
  }
  return out;
}

// ── Agents ───────────────────────────────────────────────────────

/**
 * The host of a fleet worker's claim session — Leidang's
 * `host:worker-N:profile` or a worker's `host:slot:fleet-worker` — or
 * null when the session is not a fleet worker's (a person's own agent).
 */
export function fleetSessionHost(session: string): string | null {
  const parsed = parseSession(session).host;
  if (parsed) return parsed;
  const m = /^([^:]+):(?:[^:]+:)?fleet-worker$/.exec(session);
  return m ? m[1] : null;
}

/** A ticket a claim session finished (a `node.released` event with reason done). */
export interface FinishedClaim {
  nodeId: string;
  session: string;
  /** The map's fleet when it finished; null on old rows. */
  fleetId: string | null;
  at: string;
}

/**
 * The fleets of the map with what they finished in the window, newest
 * first. Only fleet worker sessions count. A finish without a fleet id
 * goes to the map's fleet; the map's fleet is listed even with nothing
 * built yet. A ticket finished twice shows once (the latest). `tickets`
 * holds the live tickets (a deleted one is left out).
 */
export function agentEntries(
  finished: readonly FinishedClaim[],
  tickets: ReadonlyMap<string, { title: string; pr: AgentBuild['pr'] }>,
  fleets: readonly { id: string; name: string }[],
  mapFleetId: string | null,
  now: Date = new Date(),
  opts: { days?: number; shown?: number } = {},
): AgentEntry[] {
  const since = now.getTime() - (opts.days ?? AGENT_RECENT_DAYS) * 86_400_000;
  const names = new Map(fleets.map((f) => [f.id, f.name]));
  const byFleet = new Map<string, { hosts: Set<string>; built: Map<string, AgentBuild> }>();
  const slot = (id: string) => {
    let s = byFleet.get(id);
    if (!s) byFleet.set(id, (s = { hosts: new Set(), built: new Map() }));
    return s;
  };
  if (mapFleetId && names.has(mapFleetId)) slot(mapFleetId);
  for (const f of finished) {
    const host = fleetSessionHost(f.session);
    const fleetId = f.fleetId ?? mapFleetId;
    const t = tickets.get(f.nodeId);
    if (!host || !fleetId || !names.has(fleetId) || !t || !(Date.parse(f.at) >= since)) continue;
    const s = slot(fleetId);
    s.hosts.add(host);
    const prev = s.built.get(f.nodeId);
    if (!prev || Date.parse(prev.at) < Date.parse(f.at)) s.built.set(f.nodeId, { nodeId: f.nodeId, title: t.title, at: f.at, pr: t.pr });
  }
  return [...byFleet.entries()]
    .map(([fleetId, s]) => {
      const built = [...s.built.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
      return { fleetId, name: names.get(fleetId)!, hosts: [...s.hosts].sort(), built: built.slice(0, opts.shown ?? AGENT_BUILDS_SHOWN), builtCount: built.length };
    })
    .sort((a, b) => Number(b.fleetId === mapFleetId) - Number(a.fleetId === mapFleetId) || a.name.localeCompare(b.name));
}
