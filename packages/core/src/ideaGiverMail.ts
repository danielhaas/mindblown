/**
 * My page 7/7 — the short mail to an idea-giver: at most one a day per map,
 * when a decision newly waits for them or one of their ideas was finished
 * (built, built differently) or dropped since the last check. Three lines:
 * what happened, one button to My page, the footer. Nothing new = no mail.
 *
 * Pure: the server (services/ideaGiverMail.ts) hands in the map's nodes
 * (trash included) and the counts of what waits for the person.
 */
import { myIdeas, type IdeaState, type MyIdeasContext } from './myIdeas.js';
import type { Node } from './types.js';

export interface FinishedIdea {
  id: string;
  text: string;
  state: Extract<IdeaState, 'built' | 'built_differently' | 'dropped'>;
}

export interface IdeaGiverNews {
  /** Decisions waiting for the person now (asks routed to them, proposals they decide). */
  waiting: number;
  /** Of those, the ones that came since the last check. */
  newWaiting: number;
  /** Their ideas finished or dropped since the last check. */
  finished: FinishedIdea[];
}

type NewsNode = Parameters<typeof myIdeas>[0][number] & Pick<Node, 'completedAt'>;

const inWindow = (iso: string | null | undefined, since: Date, until: Date): boolean => {
  if (!iso) return false;
  const t = Date.parse(iso);
  return Number.isFinite(t) && t > since.getTime() && t <= until.getTime();
};

/**
 * The person's ideas that reached an end state in (since, until]: dropped
 * (went to the trash then), or built / built differently with every leaf
 * done and the last of them completed then.
 */
export function finishedIdeasSince(nodes: NewsNode[], userId: string, ctx: MyIdeasContext, since: Date, until: Date): FinishedIdea[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const liveLeaves = (n: NewsNode, seen = new Set<string>()): NewsNode[] => {
    if (seen.has(n.id)) return [];
    seen.add(n.id);
    const kids = n.childrenIds.map((id) => byId.get(id)).filter((c): c is NewsNode => !!c && c.deletedAt == null);
    return kids.length === 0 ? [n] : kids.flatMap((c) => liveLeaves(c, seen));
  };
  const out: FinishedIdea[] = [];
  for (const row of myIdeas(nodes, userId, ctx)) {
    const n = byId.get(row.id)!;
    if (row.state === 'dropped') {
      if (inWindow(n.deletedAt, since, until)) out.push({ id: n.id, text: n.text, state: 'dropped' });
      continue;
    }
    if (row.state !== 'built' && row.state !== 'built_differently') continue;
    const leaves = liveLeaves(n);
    if (leaves.some((l) => !l.completedAt)) continue;
    const last = leaves.map((l) => l.completedAt!).sort().at(-1);
    if (inWindow(last, since, until)) out.push({ id: n.id, text: n.text, state: row.state });
  }
  return out;
}

/** Something to tell: a decision newly waiting, or an idea finished or dropped. */
export function ideaGiverHasNews(news: IdeaGiverNews): boolean {
  return news.newWaiting > 0 || news.finished.length > 0;
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const titles = (ideas: FinishedIdea[]) => ideas.map((i) => oneLine(i.text)).join(', ');

/** "2 decisions waiting · 1 idea finished: CSV export" — the mail's one line. */
export function ideaGiverLine(news: IdeaGiverNews): string {
  const parts: string[] = [];
  if (news.waiting > 0) parts.push(`${plural(news.waiting, 'decision', 'decisions')} waiting`);
  const done = news.finished.filter((i) => i.state !== 'dropped');
  const dropped = news.finished.filter((i) => i.state === 'dropped');
  if (done.length > 0) parts.push(`${plural(done.length, 'idea', 'ideas')} finished: ${titles(done)}`);
  if (dropped.length > 0) parts.push(`${plural(dropped.length, 'idea', 'ideas')} dropped: ${titles(dropped)}`);
  return parts.join(' · ');
}

export function ideaGiverSubject(mapName: string, news: IdeaGiverNews): string {
  const parts: string[] = [];
  if (news.waiting > 0) parts.push(`${plural(news.waiting, 'decision', 'decisions')} waiting`);
  if (news.finished.length > 0) parts.push(`${plural(news.finished.length, 'idea', 'ideas')} ${news.finished.every((i) => i.state === 'dropped') ? 'dropped' : 'finished'}`);
  return `${mapName}: ${parts.join(', ')}`;
}
