/**
 * Scope drafts (23.12.2026): the brief-draft job also says what a ticket
 * will touch.
 *
 * The pull holds a ready ticket whose scopes overlap with work in flight
 * (core dispatch `sameFilesHolds`), but almost no ticket had scopes, so the
 * check never bit. On the brief-draft tick (index.ts), this job takes the
 * tickets the hold looks at — grantable ready leaves, and leaves a worker is
 * building that have no PR files yet — that have no scopes, and asks the
 * map's AI which files or narrow areas of the repo each will change. Only
 * paths that exist in the repo's tree are kept. The answer goes into
 * `scopes`, marked `scopesSource: 'ai'`.
 *
 * A person's (or an agent's) scopes are never overwritten: only an empty
 * list is filled, re-read just before the write. The map's AI policy
 * applies (`none` = never), and so do its switches: `holdSameFiles` (no
 * hold, no need for scopes) and `aiBriefDrafts` (the job is off). A map
 * without a repo has no tree to name paths from: nothing is drafted.
 */
import { isNull } from 'drizzle-orm';
import {
  buildIsDonePredicate,
  dispatchQueueSnapshot,
  holdsCapSlot,
  inFlightFiles,
  isCommonFile,
  isNarrowArea,
  proseMirrorToPlainText,
  type MindMap,
  type Node as CoreNode,
} from '@mindblown/core';
import { globToRegExp } from '@mindblown/core';
import { db } from '../db/connection.js';
import { maps } from '../db/schema.js';
import * as mapDb from '../db/maps.js';
import * as nodeDb from '../db/nodes.js';
import { recordEvent } from '../db/events.js';
import { capabilitiesForMap, resolveProviderForMap } from '../ai/policy.js';
import { withProviderFallback } from '../ai/providers/fallback.js';
import { snapshot } from './repoDocs.js';
import { briefTextHash } from './briefDrafts.js';
import { broadcast } from '../ws.js';

/** Tickets scoped per tick, over all maps — the local backend has one slot, shared with the fleet. */
export const SCOPES_PER_TICK = 3;
/** At most this many scopes are kept per ticket. */
export const MAX_SCOPES = 8;
const MAX_ATTEMPTS = 3;
const RETRY_AFTER_MS = 30 * 60 * 1000;
const DRAFT_TIMEOUT_MS = 3 * 60 * 1000;
const DESC_MAX = 3000;
const DIRS_MAX = 400;
const FILES_MAX = 150;

export const SCOPE_DRAFT_SYSTEM_PROMPT = `You say which code a ticket in a software project will change, so two tickets on the same files are not built at the same time. You get the ticket's title and brief, where it sits in the plan, and the repository's directories and the files whose names match the ticket.

Name the files, or the narrowest directories, the ticket will most likely change — paths exactly as listed. Prefer files; use a directory only when the ticket clearly works across it. Do not name files nearly every change touches (database schema, migrations, index files, lock files, package.json). At most ${MAX_SCOPES}. If you cannot tell, return an empty list.

Return ONLY a JSON object, no markdown fences: {"scopes": ["path", ...]}.`;

export interface ScopeDraftContext {
  mapName: string;
  title: string;
  brief: string;
  path: string[];
  dirs: string[];
  files: string[];
}

export function scopeDraftUserPrompt(c: ScopeDraftContext): string {
  const brief = c.brief.length > DESC_MAX ? `${c.brief.slice(0, DESC_MAX - 1)}…` : c.brief;
  const lines = [`Project: ${c.mapName}`];
  if (c.path.length > 0) lines.push(`Filed under: ${c.path.join(' › ')}`);
  lines.push(`Ticket title: ${c.title}`);
  if (brief.trim()) lines.push('', 'Brief:', brief.trim());
  lines.push('', 'Directories:', ...c.dirs);
  if (c.files.length > 0) lines.push('', 'Files whose names match the ticket:', ...c.files);
  return lines.join('\n');
}

/** The model's reply as a list of strings; null when it is not one. */
export function parseScopeReply(raw: string): string[] | null {
  const cleaned = raw.replace(/```(?:json)?\s*/g, '').replace(/```\s*/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const v = JSON.parse(cleaned.slice(start, end + 1)) as { scopes?: unknown };
    if (!Array.isArray(v.scopes)) return null;
    return v.scopes.filter((x): x is string => typeof x === 'string').map((x) => x.trim().replace(/^\.?\/+/, '')).filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * The scopes worth keeping: paths that are in the repo — a file, a directory
 * that holds files, or a glob that matches one — not a common file, an area
 * only when narrow (core fileScopes). Deduplicated, at most MAX_SCOPES.
 */
export function keepScopes(scopes: string[], files: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of scopes) {
    const s = raw.replace(/\/+$/, '');
    if (out.includes(s)) continue;
    const ok = s.includes('*')
      ? files.some((f) => globToRegExp(s).test(f)) && isNarrowArea(s.slice(0, s.search(/[*?]/)))
      : files.includes(s)
        ? !isCommonFile(s)
        : isNarrowArea(s) && files.some((f) => f.startsWith(`${s}/`));
    if (ok) out.push(s);
    if (out.length >= MAX_SCOPES) break;
  }
  return out;
}

/**
 * The tickets the job scopes, oldest change first: those the same-files
 * hold reads and that have no scopes yet — grantable ready leaves (core
 * dispatchQueueSnapshot.inGateIds) and leaves a worker is building with no
 * PR files (holdsCapSlot, not done). Nothing on a map with the hold off or
 * on hold (cap 0). Pure.
 */
export function scopeDraftCandidates(
  nodes: CoreNode[],
  map: Pick<MindMap, 'statusWorkflow' | 'maxActiveClaims' | 'dispatchGate' | 'holdSameFiles'>,
): CoreNode[] {
  const cap = map.maxActiveClaims ?? 0;
  if (cap <= 0 || map.holdSameFiles === false) return [];
  const live = nodes.filter((n) => !n.deletedAt);
  const workflow = map.statusWorkflow ?? [];
  const ready = new Set(dispatchQueueSnapshot(live, { workflow, cap, gate: map.dispatchGate ?? [] }).inGateIds);
  const isDone = buildIsDonePredicate(workflow);
  const hasChild = new Set(live.map((n) => n.parentId).filter((p): p is string => p !== null));
  const building = (n: CoreNode) => n.parentId !== null && !hasChild.has(n.id) && !isDone(n.status) && holdsCapSlot(n) && inFlightFiles(n).length === 0;
  return live
    .filter((n) => (n.scopes ?? []).length === 0 && (ready.has(n.id) || building(n)))
    .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
}

/** In memory: node id → attempts on its current title and brief. A restart tries again. */
const attempts = new Map<string, { hash: string; count: number; at: number; done: boolean }>();
export function __resetScopeDraftAttempts(): void {
  attempts.clear();
}

function due(nodeId: string, hash: string, now: number): boolean {
  const a = attempts.get(nodeId);
  if (!a || a.hash !== hash) return true;
  if (a.done || a.count >= MAX_ATTEMPTS) return false;
  return now - a.at >= RETRY_AFTER_MS;
}

const plain = (d: unknown) => proseMirrorToPlainText(d as CoreNode['description']).trim();
const attemptHash = (n: CoreNode) => briefTextHash(`${n.text}\n${plain(n.description)}`);

/** Is scope drafting on for this map: both switches, and an AI the policy allows that answers now. */
export async function scopeDraftingOn(map: Pick<MindMap, 'id' | 'aiBriefDrafts' | 'holdSameFiles'>): Promise<boolean> {
  if (map.holdSameFiles === false || map.aiBriefDrafts === false) return false;
  return (await capabilitiesForMap(map.id)).structured;
}

const WORD = /[a-z0-9]{4,}/g;
const STOP = new Set(['with', 'that', 'this', 'from', 'when', 'what', 'into', 'than', 'they', 'them', 'have', 'does', 'done', 'were', 'will', 'should', 'ticket', 'page', 'pages']);

/** What the model sees of the repo: its directories (up to DIRS_MAX) and the files whose names share a word with the ticket. */
export function repoOutline(files: readonly string[], ticketText: string): { dirs: string[]; files: string[] } {
  const dirs = new Set<string>();
  for (const f of files) {
    const parts = f.split('/');
    for (let i = 1; i < parts.length && i <= 6; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  const words = new Set((ticketText.toLowerCase().match(WORD) ?? []).filter((w) => !STOP.has(w)));
  const matching = files.filter((f) => {
    const base = (f.split('/').pop() ?? '').toLowerCase();
    return [...words].some((w) => base.includes(w));
  });
  return { dirs: [...dirs].sort().slice(0, DIRS_MAX), files: matching.slice(0, FILES_MAX) };
}

/** Ask the map's model for one ticket's scopes. Throws when there is no usable answer. */
export async function draftScopes(mapId: string, context: ScopeDraftContext): Promise<string[]> {
  const userPrompt = scopeDraftUserPrompt(context);
  const raw = await withProviderFallback(
    () => resolveProviderForMap(mapId),
    (p) =>
      p.complete({
        systemPrompt: SCOPE_DRAFT_SYSTEM_PROMPT,
        parts: [{ text: userPrompt }],
        format: 'json',
        temperature: 0,
        maxTokens: 1000,
        signal: AbortSignal.timeout(DRAFT_TIMEOUT_MS),
      }),
  );
  const scopes = parseScopeReply(raw);
  if (scopes === null) throw new Error('model returned no scope list');
  return scopes;
}

export interface ScopeDraftsResult {
  scoped: number;
  errors: string[];
}

/** One tick: scope up to SCOPES_PER_TICK tickets across the active maps. */
export async function runScopeDrafts(now: Date = new Date()): Promise<ScopeDraftsResult> {
  const result: ScopeDraftsResult = { scoped: 0, errors: [] };
  const active = await db.select({ id: maps.id }).from(maps).where(isNull(maps.archivedAt));
  let budget = SCOPES_PER_TICK;
  for (const { id: mapId } of active) {
    if (budget <= 0) break;
    const detail = await mapDb.getMap(mapId);
    if (!detail) continue;
    const { map, nodes } = detail;
    if (!map.githubRepoOwner || !map.githubRepoName) continue;
    const todo = scopeDraftCandidates(nodes, map).filter((n) => due(n.id, attemptHash(n), now.getTime()));
    if (todo.length === 0) continue;
    if (!(await scopeDraftingOn(map))) continue;
    let files: string[];
    try {
      files = [...(await snapshot(mapId)).files.keys()];
    } catch (err) {
      result.errors.push(`map ${mapId}: repo tree not read: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    const byId = new Map(nodes.map((n) => [n.id, n]));
    for (const node of todo.slice(0, budget)) {
      budget--;
      const hash = attemptHash(node);
      const prev = attempts.get(node.id);
      const count = prev?.hash === hash ? prev.count + 1 : 1;
      try {
        const path: string[] = [];
        for (let p = node.parentId ? byId.get(node.parentId) : undefined, i = 0; p && p.parentId && i < 8; p = p.parentId ? byId.get(p.parentId) : undefined, i++) path.unshift(p.text);
        const brief = plain(node.description);
        const outline = repoOutline(files, `${node.text} ${brief}`);
        const scopes = keepScopes(await draftScopes(mapId, { mapName: map.name, title: node.text, brief, path, ...outline }), files);
        attempts.set(node.id, { hash, count, at: now.getTime(), done: true });
        if (scopes.length === 0) continue;
        // A person (or an agent) may have set scopes while the model thought — theirs win.
        const fresh = await nodeDb.getNode(node.id);
        if (!fresh || fresh.deletedAt || (fresh.scopes ?? []).length > 0) continue;
        const updated = await nodeDb.updateNode(node.id, { scopes, scopesSource: 'ai' });
        if (!updated) continue;
        await recordEvent({ mapId, nodeId: node.id, userId: null, eventType: 'node.field_changed', fieldName: 'scopes', oldValue: null, newValue: scopes.join(', ') }).catch(() => {});
        broadcast(mapId, { type: 'node:updated', nodeId: node.id, fields: ['scopes', 'scopesSource'], node: updated });
        result.scoped++;
      } catch (err) {
        attempts.set(node.id, { hash, count, at: now.getTime(), done: false });
        result.errors.push(`node ${node.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return result;
}
