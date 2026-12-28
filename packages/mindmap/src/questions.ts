/**
 * What the one-at-a-time Questions page (QuestionDeck.tsx) and its header
 * count read: which open asks are questions, which of them are moot, which
 * the viewer may answer, and in what order they come.
 */
import { isNoQuestion, isNotYetAsk, isPersonStepAsk, isVersionOnly, mayAnswerRouted } from '@mindblown/core';
import type { Ask, AskRouteView, AskRow, PrWaiting, SessionTicket } from '@mindblown/core';
import * as api from './api.js';

/** One map, one fleet, or every fleet of the viewer. */
export type QuestionScope = { mapId: string } | { fleetId: string } | null;

/** `/?questions=<map>`, `/?questions&fleet=<id>`, `/?questions` — its own page, outside any map. */
export function questionsHref(scope: QuestionScope): string {
  if (!scope) return '/?questions';
  return 'mapId' in scope ? `/?questions=${encodeURIComponent(scope.mapId)}` : `/?questions&fleet=${encodeURIComponent(scope.fleetId)}`;
}

/** The scope the address names; undefined = not the Questions page. */
export function questionsPageScope(search: string): QuestionScope | undefined {
  const params = new URLSearchParams(search);
  const mapId = params.get('questions');
  if (mapId === null) return undefined;
  if (mapId) return { mapId };
  const fleetId = params.get('fleet');
  return fleetId ? { fleetId } : null;
}

/**
 * A question to decide — the one rule of this page, its header count and the
 * Questions card: no person's step (a to-do), no parked plan, no bare
 * NEEDS-VERSION. Blockers and missing briefs are questions.
 */
export function isQuestion(ask: Ask): boolean {
  return !isPersonStepAsk(ask) && !isNoQuestion(ask) && !isVersionOnly(ask);
}

/**
 * No longer worth asking: its PR or ticket is closed, or a check found it
 * moot. A verdict the question has moved past since does not count.
 */
export function isMoot(row: AskRow): boolean {
  return row.ask.moot || !!row.ask.stale || (row.check?.verdict === 'moot' && row.check.stale !== 'changed');
}

export interface QuestionRow extends AskRow {
  /** The fleet it was read through — a fleet-level ask is answered there. */
  fleetId: string | null;
  /** False: routed to the viewer on a map they only view — they may answer, not defer. */
  canDefer: boolean;
}

export interface Questions {
  /** To answer, grouped per map; within a map the order list_asks gives. */
  open: QuestionRow[];
  moot: QuestionRow[];
  /** The person's steps ("Your to-dos"), grouped per map — never counted as questions. */
  todos: QuestionRow[];
  /** Steps handed to someone else (Delegate 1/3) on maps the viewer edits: theirs until done or taken back. */
  waiting: QuestionRow[];
  /** The viewer's steps not due yet (Delegate 2/3): a predecessor is open — folded, never counted. */
  notYet: QuestionRow[];
  /** Tickets only a session can do (flag_blocker kind session): nobody's to-do — folded, never counted. */
  sessions: SessionTicket[];
  mapNames: Map<string, string>;
  /** Fleets that could not be read, when others could. */
  failed: number;
  /** Fleet PRs that wait on a person (Questions 10), oldest first — "To merge", above the questions. */
  prs: PrWaiting[];
  /** The PRs could not be read: nothing else is hidden for it. */
  prsFailed: boolean;
}

/** Rows of one map together, maps in the order their first question comes. */
export function groupRows<T extends { mapId?: string | null }>(rows: T[]): T[] {
  const groups = new Map<string, T[]>();
  for (const r of rows) {
    const key = r.mapId ?? '';
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return [...groups.values()].flat();
}

/** A step routed to another person is not the viewer's to-do; one open to anyone still is. */
export function isWithOthers(row: AskRow, userId: string): boolean {
  return !!row.route?.userId && row.route.userId !== userId;
}

const stepKey = (r: AskRow) => `${r.mapId ?? ''}|${r.ask.id}`;

/**
 * The person's steps into their lists: handed to someone else → waiting
 * (whether due or not — it is theirs now); the viewer's own with an open
 * predecessor → notYet; the rest → todos.
 */
function splitSteps(steps: QuestionRow[], userId: string): Pick<Questions, 'todos' | 'waiting' | 'notYet'> {
  const mine = steps.filter((r) => !isWithOthers(r, userId));
  return {
    todos: groupRows(mine.filter((r) => !isNotYetAsk(r.ask))),
    waiting: groupRows(steps.filter((r) => isWithOthers(r, userId))),
    notYet: groupRows(mine.filter((r) => isNotYetAsk(r.ask))),
  };
}

/** The page after a hand-off or a take back, without a new read (`routes` by AsksView rowKey): each row moves to the list its route says. */
export function withRoutes(q: Questions, routes: ReadonlyMap<string, AskRouteView | null>, userId: string): Questions {
  const steps = [...q.todos, ...q.waiting, ...q.notYet].map((r) => (routes.has(stepKey(r)) ? { ...r, route: routes.get(stepKey(r)) } : r));
  return { ...q, ...splitSteps(steps, userId) };
}

/** The open questions of a scope that the viewer may answer, and the PRs waiting on a person there. */
export async function loadQuestions(scope: QuestionScope, userId: string, opts: { prs?: boolean } = {}): Promise<Questions> {
  // Read alongside the questions; a failure only says so. The header count needs none.
  const prs = (opts.prs === false ? Promise.resolve({ items: [] as PrWaiting[] }) : api.fetchPrsWaiting(scope)).then(
    (r) => ({ prs: r.items, prsFailed: false }),
    () => ({ prs: [] as PrWaiting[], prsFailed: true }),
  );
  const mapNames = new Map<string, string>();
  const rows: Array<{ row: AskRow; fleetId: string | null }> = [];
  let failed = 0;
  const sessions: SessionTicket[] = [];
  if (scope && 'mapId' in scope) {
    const r = await api.fetchAsks(scope, { notYet: true });
    sessions.push(...(r.sessions ?? []));
    // A row that doesn't name its map is this map's.
    rows.push(...r.items.map((row) => ({ row: { ...row, mapId: scope.mapId }, fleetId: null })));
  } else {
    const fleetIds = scope ? [scope.fleetId] : (await api.listFleets()).map((f) => f.id);
    const reads = await Promise.allSettled(fleetIds.map((fleetId) => api.fetchAsks({ fleetId }, { notYet: true })));
    const refused = reads.filter((r) => r.status === 'rejected');
    if (refused.length > 0 && refused.length === reads.length) throw refused[0].reason;
    failed = refused.length;
    reads.forEach((r, i) => {
      if (r.status === 'rejected') return;
      for (const m of r.value.maps ?? []) mapNames.set(m.id, m.name);
      sessions.push(...(r.value.sessions ?? []));
      rows.push(...r.value.items.map((row) => ({ row, fleetId: fleetIds[i] })));
    });
  }
  const shown = rows.filter(({ row }) => row.status === 'open' && (isQuestion(row.ask) || isPersonStepAsk(row.ask)));
  const mapIds = [...new Set(shown.map(({ row }) => row.mapId).filter((id): id is string => !!id))];
  const access = new Map(
    // An access read that fails hides nothing: the server decides on the answer.
    await Promise.all(mapIds.map(async (id) => [id, await api.fetchMyMapAccess(id).then((a) => a.permission === 'edit' || a.permission === 'admin', () => true)] as const)),
  );
  const mine = groupRows(
    shown.flatMap(({ row, fleetId }): QuestionRow[] => {
      const canDefer = !row.mapId || access.get(row.mapId) !== false;
      return canDefer || mayAnswerRouted(row.route, userId) ? [{ ...row, fleetId, canDefer }] : [];
    }),
  );
  const questions = mine.filter((r) => isQuestion(r.ask));
  const steps = mine.filter((r) => isPersonStepAsk(r.ask));
  return {
    open: questions.filter((r) => !isMoot(r)),
    moot: questions.filter(isMoot),
    ...splitSteps(steps, userId),
    sessions: groupRows(sessions),
    mapNames,
    failed,
    ...(await prs),
  };
}
