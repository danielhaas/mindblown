/**
 * My page 2/7 — "Your ideas": every node credited to the viewer
 * (`reportedBy: {kind:'user', userId}`) and what became of it, in plain
 * words. Pure: the server hands in the map's nodes (trash included), its
 * status workflow and its versions.
 *
 *   dropped            — in the trash
 *   built              — done
 *   built differently  — done or in progress, with a person's outcome note
 *   in progress        — being built, or planned in the release being built now
 *   later              — parked, or outside the active version
 *
 * The outcome note shows only when a person wrote or approved it
 * (`ideaOutcomeNoteSource` null); an AI draft stays hidden until then.
 * On a dropped node the same note says why it was dropped.
 */
import type { Node, StatusDef, Version } from './types.js';
import { buildIsDonePredicate, buildInProgressIds } from './statusWorkflow.js';
import { isInParkedBranch } from './parked.js';
import { effectiveVersionId } from './versions.js';
import { proseMirrorToPlainText } from './richtext.js';

export type IdeaState = 'built' | 'built_differently' | 'in_progress' | 'later' | 'dropped';

export const IDEA_STATE_LABEL: Record<IdeaState, string> = {
  built: 'Built',
  built_differently: 'Built differently',
  in_progress: 'In progress',
  later: 'Later',
  dropped: 'Dropped',
};

export interface IdeaPr {
  number: number;
  url: string;
  state: 'open' | 'closed' | 'merged';
}

export interface MyIdeaRow {
  id: string;
  text: string;
  state: IdeaState;
  /** A person's outcome note (or, on a dropped idea, why); null otherwise. */
  note: string | null;
  /** The description as plain text; null when there is none. */
  description: string | null;
  verificationText: string | null;
  verificationUrl: string | null;
  prs: IdeaPr[];
  /** What the idea grew into — its child nodes, each with its own state. */
  children: { id: string; text: string; state: IdeaState }[];
  deletedAt: string | null;
  /** When the idea was written down — My page lists each state newest first. */
  createdAt: string | null;
}

type IdeaNode = Pick<
  Node,
  | 'id'
  | 'parentId'
  | 'childrenIds'
  | 'text'
  | 'description'
  | 'status'
  | 'percentComplete'
  | 'versionId'
  | 'reportedBy'
  | 'verificationText'
  | 'verificationUrl'
  | 'externalLinks'
  | 'deletedAt'
> &
  Partial<Pick<Node, 'parked' | 'linkedPr' | 'ideaOutcomeNote' | 'ideaOutcomeNoteSource' | 'createdAt'>>;

export interface MyIdeasContext {
  statusWorkflow: StatusDef[];
  versions: Pick<Version, 'id' | 'status'>[];
}

/** A person's outcome note, trimmed; null for none or an AI draft. */
export function personOutcomeNote(node: Pick<IdeaNode, 'ideaOutcomeNote' | 'ideaOutcomeNoteSource'>): string | null {
  if (node.ideaOutcomeNoteSource === 'ai') return null;
  const note = node.ideaOutcomeNote?.trim();
  return note ? note : null;
}

/** The PRs that carry a node's work: the live mirror, PR links, merged PRs. */
export function ideaPrs(node: Pick<IdeaNode, 'linkedPr' | 'externalLinks'>): IdeaPr[] {
  const out: IdeaPr[] = [];
  const seen = new Set<string>();
  const add = (pr: IdeaPr) => {
    if (seen.has(pr.url)) return;
    seen.add(pr.url);
    out.push(pr);
  };
  if (node.linkedPr) add({ number: node.linkedPr.number, url: node.linkedPr.url, state: node.linkedPr.state });
  for (const link of node.externalLinks ?? []) {
    if (link.isPullRequest) {
      const n = Number(/#(\d+)$/.exec(link.externalId)?.[1]);
      if (Number.isFinite(n)) add({ number: n, url: link.url, state: link.state === 'open' ? 'open' : 'merged' });
    } else if (link.mergedPrNumber != null && /\/issues\/\d+$/.test(link.url)) {
      add({ number: link.mergedPrNumber, url: link.url.replace(/\/issues\/\d+$/, `/pull/${link.mergedPrNumber}`), state: 'merged' });
    }
  }
  return out;
}

/**
 * How far the build of each idea got — from its leaves, as the states below
 * read it: 'done' (every leaf done), 'started' (a leaf started or done),
 * 'not_started'. Shared by `myIdeas` and the outcome drafts (4/7).
 */
function ideaClassifier(nodes: IdeaNode[], ctx: MyIdeasContext) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const isDone = buildIsDonePredicate(ctx.statusWorkflow);
  const inProgressIds = buildInProgressIds(ctx.statusWorkflow);
  const inProgressNames = new Set(
    ctx.statusWorkflow.filter((s) => s.category === 'in_progress').map((s) => s.name.toLowerCase()),
  );
  const activeVersionId = ctx.versions.find((v) => v.status === 'active')?.id ?? null;

  const kids = (n: IdeaNode): IdeaNode[] =>
    n.childrenIds
      .map((id) => byId.get(id))
      .filter((c): c is IdeaNode => !!c && (n.deletedAt != null || c.deletedAt == null));
  const leaves = (n: IdeaNode, seen = new Set<string>()): IdeaNode[] => {
    if (seen.has(n.id)) return [];
    seen.add(n.id);
    const cs = kids(n);
    return cs.length === 0 ? [n] : cs.flatMap((c) => leaves(c, seen));
  };
  const leafDone = (l: IdeaNode) => isDone(l.status) || l.percentComplete === 100;
  const leafStarted = (l: IdeaNode) =>
    (l.status != null && (inProgressIds.has(l.status) || inProgressNames.has(l.status.toLowerCase()))) ||
    (l.percentComplete ?? 0) > 0;

  const progressOf = (n: IdeaNode): 'done' | 'started' | 'not_started' => {
    const ls = leaves(n);
    if (ls.every(leafDone)) return 'done';
    if (ls.some((l) => leafStarted(l) || leafDone(l))) return 'started';
    return 'not_started';
  };

  const stateOf = (n: IdeaNode): IdeaState => {
    if (n.deletedAt != null) return 'dropped';
    const progress = progressOf(n);
    const note = personOutcomeNote(n);
    if (progress === 'done') return note ? 'built_differently' : 'built';
    if (progress === 'started') return note ? 'built_differently' : 'in_progress';
    if (isInParkedBranch(n, byId)) return 'later';
    if (activeVersionId && effectiveVersionId(n.id, byId) !== activeVersionId) return 'later';
    return 'in_progress';
  };
  return { byId, kids, progressOf, stateOf };
}

/** A credited node the outcome-draft job (My page 4/7) may write a draft for. */
export interface OutcomeDraftCandidate {
  nodeId: string;
  /** The idea-giver it is credited to. */
  userId: string;
  progress: 'done' | 'started';
}

/**
 * My page 4/7 — the nodes credited to one of `userIds` that are done or
 * being built (from their leaves), not in the trash, and carry no outcome
 * note yet (neither a person's nor an AI draft: the job never overwrites).
 */
export function outcomeDraftCandidates(nodes: IdeaNode[], userIds: ReadonlySet<string>, ctx: MyIdeasContext): OutcomeDraftCandidate[] {
  const { progressOf } = ideaClassifier(nodes, ctx);
  const out: OutcomeDraftCandidate[] = [];
  for (const n of nodes) {
    if (n.deletedAt != null || n.reportedBy?.kind !== 'user' || !userIds.has(n.reportedBy.userId)) continue;
    if (n.ideaOutcomeNote?.trim()) continue;
    const progress = progressOf(n);
    if (progress === 'not_started') continue;
    out.push({ nodeId: n.id, userId: n.reportedBy.userId, progress });
  }
  return out;
}

/** The user a node is credited to (`reportedBy: {kind:'user'}`); null = nobody on the map (a forge login, unknown). */
export function ideaCreditedTo(node: Pick<Node, 'reportedBy'>): string | null {
  return node.reportedBy?.kind === 'user' ? node.reportedBy.userId : null;
}

/** Every node credited to `userId` on the map, with what became of it. */
export function myIdeas(nodes: IdeaNode[], userId: string, ctx: MyIdeasContext): MyIdeaRow[] {
  const { kids, stateOf } = ideaClassifier(nodes, ctx);

  return nodes
    .filter((n) => ideaCreditedTo(n) === userId)
    .map((n) => {
      const description = proseMirrorToPlainText(n.description).trim();
      return {
        id: n.id,
        text: n.text,
        state: stateOf(n),
        note: personOutcomeNote(n),
        description: description || null,
        verificationText: n.verificationText?.trim() || null,
        verificationUrl: n.verificationUrl?.trim() || null,
        prs: ideaPrs(n),
        children: kids(n).map((c) => ({ id: c.id, text: c.text, state: stateOf(c) })),
        deletedAt: n.deletedAt,
        createdAt: n.createdAt ?? null,
      };
    });
}

/**
 * My page 4/7 — one AI-drafted outcome note waiting for the owner
 * (GET /api/maps/:id/outcome-drafts). The idea-giver does not see it until
 * the owner approves it (source null) or writes their own.
 */
export interface OutcomeDraft {
  nodeId: string;
  text: string;
  note: string;
  /** Who the idea is credited to. */
  userId: string;
  name: string;
}

/** POST /api/maps/:id/outcome-drafts/run — what one pass did. */
export interface OutcomeDraftRun {
  /** Drafts written this run (each hidden until approved). */
  drafted: OutcomeDraft[];
  /** Nodes the model compared and found built as asked — nothing written. */
  sameAsAsked: number;
  /** Nodes it could not check (a model error, an answer not as asked). */
  failed: number;
  /** Candidates left for a next run (one run reads at most a few). */
  remaining: number;
}
