/**
 * What the one-at-a-time Questions page (QuestionDeck.tsx) and its header
 * count read: which open asks are questions, which of them are moot, which
 * the viewer may answer, and in what order they come.
 */
import { isNoQuestion, isPersonStepAsk, isVersionOnly, mayAnswerRouted } from '@mindblown/core';
import type { Ask, AskRow } from '@mindblown/core';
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
  mapNames: Map<string, string>;
  /** Fleets that could not be read, when others could. */
  failed: number;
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

/** The open questions of a scope that the viewer may answer. */
export async function loadQuestions(scope: QuestionScope, userId: string): Promise<Questions> {
  const mapNames = new Map<string, string>();
  const rows: Array<{ row: AskRow; fleetId: string | null }> = [];
  let failed = 0;
  if (scope && 'mapId' in scope) {
    const r = await api.fetchAsks(scope);
    // A row that doesn't name its map is this map's.
    rows.push(...r.items.map((row) => ({ row: { ...row, mapId: scope.mapId }, fleetId: null })));
  } else {
    const fleetIds = scope ? [scope.fleetId] : (await api.listFleets()).map((f) => f.id);
    const reads = await Promise.allSettled(fleetIds.map((fleetId) => api.fetchAsks({ fleetId })));
    const refused = reads.filter((r) => r.status === 'rejected');
    if (refused.length > 0 && refused.length === reads.length) throw refused[0].reason;
    failed = refused.length;
    reads.forEach((r, i) => {
      if (r.status === 'rejected') return;
      for (const m of r.value.maps ?? []) mapNames.set(m.id, m.name);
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
  return {
    open: questions.filter((r) => !isMoot(r)),
    moot: questions.filter(isMoot),
    todos: mine.filter((r) => isPersonStepAsk(r.ask)),
    mapNames,
    failed,
  };
}
