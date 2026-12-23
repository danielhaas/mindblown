/**
 * The weekly "what changed" message (Onboarding 5/6) — one per map member,
 * on the map's weekday: what shipped, which wiki pages changed, what became
 * of their proposals and which new ones gather support, the asks waiting on
 * them, and the new decisions. Plain and short: an empty section is left
 * out, and a week with nothing in it sends nothing.
 *
 * Pure: the server (services/weeklyDigest.ts) reads the week, already
 * filtered to what this person may see, and hands it in here. Every link
 * goes into the wiki (`?view=wiki…`) — the member may be view-only.
 */

/** Days a weekly message looks back over. */
export const WEEKLY_WINDOW_DAYS = 7;
/** Lines per section before "…and N more". */
export const WEEKLY_SECTION_MAX = 8;
/** New proposals listed: the ones with the most +1s. */
export const WEEKLY_TOP_PROPOSALS = 3;
/** The map's weekday when it never chose one: Friday (0 = Sunday). */
export const WEEKLY_DEFAULT_WEEKDAY = 5;

export const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

export function isWeekday(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 6;
}

export type WeeklySectionKey = 'shipped' | 'wiki' | 'proposals' | 'waiting' | 'decisions';

export interface WeeklyLine {
  text: string;
  /** A second, quieter line: the reason, the area, who asked. */
  detail: string | null;
  /** Into the wiki. */
  url: string;
}

export interface WeeklySection {
  key: WeeklySectionKey;
  title: string;
  lines: WeeklyLine[];
  /** Lines past WEEKLY_SECTION_MAX, left out. */
  more: number;
}

export interface WeeklyDigest {
  mapId: string;
  mapName: string;
  /** The week it covers (ISO). */
  since: string;
  until: string;
  /** Only the sections with something in them, in the fixed order. */
  sections: WeeklySection[];
}

/** A node as "shipped" reads it. */
export interface WeeklyNode {
  id: string;
  parentId: string | null;
  text: string;
  completedAt: string | null;
}

export interface WeeklyDocChange {
  path: string;
  heading: string;
  created: boolean;
  source: 'ask' | 'fill' | 'wrong' | 'proposal' | 'edit';
  mergedAt: string | null;
  /** Taken back since: not a change any more. */
  reverted: boolean;
}

export interface WeeklyProposal {
  nodeId: string;
  title: string;
  stage: string;
  createdAt: string;
  supporters: number;
}

export interface WeeklyDecision {
  id: string;
  source: 'proposal' | 'ask' | 'revert';
  title: string;
  decision: string;
  reason: string | null;
  by: string | null;
  at: string;
  nodeId: string | null;
}

export interface WeeklyAsk {
  question: string;
  title: string | null;
  askedBy: string | null;
  urgent: boolean;
}

export interface WeeklyInput {
  mapId: string;
  mapName: string;
  now: Date;
  /** The map's nodes (any order). */
  nodes: WeeklyNode[];
  /** Merged doc changes the member may see. */
  docChanges: WeeklyDocChange[];
  /** The proposals on the map the member may see. */
  proposals: WeeklyProposal[];
  /** Node ids of the member's own proposals. */
  mine: Set<string>;
  /** The map's decisions the member may see. */
  decisions: WeeklyDecision[];
  /** Open asks routed to the member. */
  waiting: WeeklyAsk[];
  /** Links into the wiki. */
  urls: {
    wiki: string;
    page(path: string): string;
    proposal(nodeId: string): string;
    decisions: string;
  };
}

export function weekWindow(now: Date): { since: Date; until: Date } {
  return { since: new Date(now.getTime() - WEEKLY_WINDOW_DAYS * 86_400_000), until: now };
}

const inWindow = (iso: string | null | undefined, since: Date, until: Date): boolean => {
  if (!iso) return false;
  const t = Date.parse(iso);
  return Number.isFinite(t) && t >= since.getTime() && t <= until.getTime();
};

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * Done this week, topmost only: a finished area stands for its finished
 * children, the root is never "shipped". Each with the area it sits in
 * (the parent, unless that is the root). Newest first.
 */
export function shippedThisWeek(nodes: WeeklyNode[], since: Date, until: Date): Array<{ node: WeeklyNode; area: string | null }> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const done = new Set(nodes.filter((n) => n.parentId !== null && inWindow(n.completedAt, since, until)).map((n) => n.id));
  const out: Array<{ node: WeeklyNode; area: string | null }> = [];
  for (const id of done) {
    const n = byId.get(id)!;
    let covered = false;
    const seen = new Set<string>([id]);
    for (let p = n.parentId ? byId.get(n.parentId) : undefined; p && !seen.has(p.id); p = p.parentId ? byId.get(p.parentId) : undefined) {
      seen.add(p.id);
      if (done.has(p.id)) {
        covered = true;
        break;
      }
    }
    if (covered) continue;
    const parent = n.parentId ? byId.get(n.parentId) : undefined;
    out.push({ node: n, area: parent && parent.parentId !== null ? oneLine(parent.text) : null });
  }
  return out.sort((a, b) => Date.parse(b.node.completedAt!) - Date.parse(a.node.completedAt!));
}

/** Done work in plain words: a title with no ids, "#123" refs and brackets left as written. */
export function plainTitle(text: string): string {
  return oneLine(text) || 'Untitled';
}

const DOC_KIND: Record<WeeklyDocChange['source'], string> = {
  ask: 'written from a question',
  fill: 'filled from the code',
  wrong: 'a paragraph fixed',
  proposal: 'updated after a proposal shipped',
  edit: 'edited',
};

function section(key: WeeklySectionKey, title: string, lines: WeeklyLine[]): WeeklySection | null {
  if (lines.length === 0) return null;
  return { key, title, lines: lines.slice(0, WEEKLY_SECTION_MAX), more: Math.max(0, lines.length - WEEKLY_SECTION_MAX) };
}

const supportLabel = (n: number) => (n === 0 ? 'no +1 yet' : `${n} × +1`);

/** The week's message for one member; no sections = send nothing. */
export function buildWeeklyDigest(input: WeeklyInput): WeeklyDigest {
  const { since, until } = weekWindow(input.now);
  const u = input.urls;

  const shipped = shippedThisWeek(input.nodes, since, until).map(({ node, area }) => ({
    text: plainTitle(node.text),
    detail: area ? `in ${area}` : null,
    url: u.wiki,
  }));

  // One line per page, newest change first; what kind of change, in words.
  const pages = new Map<string, WeeklyDocChange[]>();
  for (const c of input.docChanges) {
    if (c.reverted || !inWindow(c.mergedAt, since, until)) continue;
    pages.set(c.path, [...(pages.get(c.path) ?? []), c]);
  }
  const wiki = [...pages.entries()]
    .map(([path, cs]) => {
      cs.sort((a, b) => Date.parse(b.mergedAt!) - Date.parse(a.mergedAt!));
      const kinds = [...new Set(cs.map((c) => (c.created ? 'new page' : DOC_KIND[c.source])))];
      const headings = [...new Set(cs.filter((c) => !c.created && c.heading).map((c) => `"${oneLine(c.heading)}"`))];
      return {
        at: Date.parse(cs[0].mergedAt!),
        line: { text: path, detail: [kinds.join(', '), headings.length ? headings.join(', ') : null].filter(Boolean).join(' · '), url: u.page(path) },
      };
    })
    .sort((a, b) => b.at - a.at)
    .map((x) => x.line);

  // Your proposals: decided this week (with the reason), then the week's new ones with the most +1s.
  const decidedMine = input.decisions.filter((d) => d.source === 'proposal' && d.nodeId && input.mine.has(d.nodeId) && inWindow(d.at, since, until));
  const yours: WeeklyLine[] = decidedMine.map((d) => ({
    text: `Your proposal “${oneLine(d.title)}”: ${d.decision}`,
    detail: d.reason ? `Reason: ${oneLine(d.reason)}` : d.by ? `by ${d.by}` : null,
    url: u.proposal(d.nodeId!),
  }));
  const fresh = input.proposals
    .filter((p) => p.stage === 'proposed' && inWindow(p.createdAt, since, until))
    .sort((a, b) => b.supporters - a.supporters || Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .slice(0, WEEKLY_TOP_PROPOSALS)
    .map((p) => ({
      text: `New proposal: “${oneLine(p.title)}”${input.mine.has(p.nodeId) ? ' (yours)' : ''}`,
      detail: supportLabel(p.supporters),
      url: u.proposal(p.nodeId),
    }));

  const waiting = [...input.waiting]
    .sort((a, b) => Number(b.urgent) - Number(a.urgent))
    .map((a) => ({
      text: `${a.urgent ? 'Urgent: ' : ''}${oneLine(a.question)}`,
      detail: [a.title ? oneLine(a.title) : null, a.askedBy ? `asked by ${a.askedBy}` : null].filter(Boolean).join(' · ') || null,
      url: u.wiki,
    }));

  const shown = new Set(decidedMine.map((d) => d.id));
  const decisions = input.decisions
    .filter((d) => !shown.has(d.id) && inWindow(d.at, since, until))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .map((d) => ({
      text: `${oneLine(d.title)}: ${oneLine(d.decision)}`,
      detail: [d.reason ? `Reason: ${oneLine(d.reason)}` : null, d.by ? `by ${d.by}` : null].filter(Boolean).join(' · ') || null,
      url: d.source === 'proposal' && d.nodeId ? u.proposal(d.nodeId) : u.decisions,
    }));

  const sections = [
    section('shipped', 'Shipped this week', shipped),
    section('wiki', 'Wiki pages that changed', wiki),
    section('proposals', 'Your proposals', [...yours, ...fresh]),
    section('waiting', 'Waiting on you', waiting),
    section('decisions', 'New decisions', decisions),
  ].filter((s): s is WeeklySection => s !== null);

  return { mapId: input.mapId, mapName: input.mapName, since: since.toISOString(), until: until.toISOString(), sections };
}

/** The subject line: "Navy this week: 3 shipped, 2 wiki pages changed". */
export function weeklySubject(d: WeeklyDigest): string {
  const count = (k: WeeklySectionKey) => {
    const s = d.sections.find((x) => x.key === k);
    return s ? s.lines.length + s.more : 0;
  };
  const parts = [
    count('shipped') ? `${count('shipped')} shipped` : null,
    count('wiki') ? `${count('wiki')} wiki ${count('wiki') === 1 ? 'page' : 'pages'} changed` : null,
    count('waiting') ? `${count('waiting')} waiting on you` : null,
  ].filter(Boolean);
  return `${d.mapName} this week${parts.length ? `: ${parts.join(', ')}` : ''}`;
}

/** The message as plain text (mail text part, the preview). */
export function weeklyText(d: WeeklyDigest, footer: string): string {
  const out: string[] = [weeklySubject(d), ''];
  for (const s of d.sections) {
    out.push(`## ${s.title}`);
    for (const l of s.lines) out.push(`- ${l.text}`, ...(l.detail ? [`  ${l.detail}`] : []), `  ${l.url}`);
    if (s.more > 0) out.push(`- …and ${s.more} more`);
    out.push('');
  }
  out.push('--', footer);
  return out.join('\n');
}
