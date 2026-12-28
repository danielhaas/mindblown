/**
 * flag_blocker with a kind, and the hourly classification of blockers set
 * without one (core blockerKinds.ts). Every node write goes the hand-edit
 * way: nodeDb + change events + claim trail + broadcast + outbound sync.
 *
 *   question     blockedReason + blockerInfo {question, answerer, options}
 *                → a question row on the Questions card (derivedAsks)
 *   person-step  the needs-human fix: tag, "Next step (a person): …"
 *   session      the `session` tag (the fleet stays off), "Next step (a
 *                session): …", no blocker — a question on it stays
 *   external     blockedReason + blockerInfo {external, recheckAt}
 *                → a re-check row on the card once the date has come
 *   waits-on     a finish-to-start dependency, no blocker
 */
import {
  BLOCKED_TAG,
  buildTodoIds,
  isDispatchSkipTag,
  SESSION_HOLD_TAG,
  setSessionStep,
  workerSessionWork,
  answererName,
  blockerRefs,
  buildIsDonePredicate,
  classifyUnkinded,
  externalRecheckAt,
  externalRecheckDue,
  isForgeLink,
  isWorkerNote,
  parkedHolders,
  parseOptionNext,
  pureWaitRefs,
  stepLineText,
  unkindedDue,
  waitedOnNode,
  waitState,
  type BlockerInfo,
  type FlagBlockerKind,
  type MindMap,
  type Node as CoreNode,
  type SessionWork,
  type SiblingMap,
  type StatusDef,
  type StepFollowUp,
} from '@mindblown/core';
import * as nodeDb from '../db/nodes.js';
import * as mapDb from '../db/maps.js';
import { listProductMapIds } from '../db/products.js';
import { userAnswerer } from '../db/answerer.js';
import { recordClaimTransition, recordFieldChanges } from '../db/events.js';
import { broadcast } from '../ws.js';
import { syncNodeToGitHub } from '../routes/nodes.js';
import { applyLintFix } from '../lint/fix.js';

export class FlagBlockerError extends Error {
  constructor(
    public readonly code: 'NODE_NOT_FOUND' | 'BAD_INPUT' | 'NO_TARGET',
    message: string,
  ) {
    super(message);
    this.name = 'FlagBlockerError';
  }
}

export interface FlagBlockerInput {
  /** Omitted = an unkinded blocker (old clients): classified after an hour. */
  kind?: FlagBlockerKind;
  reason: string;
  /** question: who answers — default the map owner. */
  answerer?: string | null;
  /** question: the answers to offer. */
  options?: string[];
  /** question: what choosing an option does to the ticket, by option text — default back to the fleet. */
  optionNext?: Record<string, StepFollowUp>;
  /** person-step: when the step is done — its "Done means" line. */
  doneMeans?: string;
  /** external: days until it is asked again (default 7). */
  recheckDays?: number;
  /** waits-on: the ticket — a node id, or "#12" / "owner/repo#12" of its issue or PR. Default: the one the reason names. */
  waitsOn?: string | null;
}

export interface FlagBlockerOutcome {
  node: CoreNode;
  kind: FlagBlockerKind | null;
  changedFields: string[];
  /** waits-on: the ticket it now depends on. */
  dependsOn?: { id: string; text: string };
  /**
   * The node sits in a parked branch (#655): these parked nodes (itself
   * and/or ancestors, nearest first) hold its ask off the Questions card,
   * the DMs and Slack until they are un-parked (#701). Absent when not held.
   */
  heldByParked?: { id: string; text: string }[];
}

/** The map owner's answerer name (db/answerer) — the default answerer of a blocker question, lint and gate asks. */
export async function mapOwnerAnswerer(map: Pick<MindMap, 'createdBy'>): Promise<string> {
  return map.createdBy ? await userAnswerer(map.createdBy).catch(() => answererName(null)) : answererName(null);
}

async function fanOut(mapId: string, userId: string | null, before: CoreNode, updated: CoreNode, changedFields: string[]): Promise<void> {
  await recordFieldChanges(mapId, updated.id, userId, before, updated).catch(() => {});
  const becameBlocked = updated.blockedReason != null && before.blockedReason == null;
  await recordClaimTransition(mapId, updated.id, userId, before, updated, {
    reason: becameBlocked ? 'blocked' : 'release',
    note: becameBlocked ? updated.blockedReason : null,
  }).catch(() => {});
  broadcast(mapId, { type: 'node:updated', nodeId: updated.id, fields: changedFields, node: updated });
  syncNodeToGitHub(updated, changedFields).catch(() => {});
}

/** The ticket `ref` names on this map: a node id, or the node linked to issue/PR "#12" / "owner/repo#12". */
function resolveTarget(ref: string, nodes: CoreNode[]): CoreNode | null {
  const r = ref.trim();
  const byId = nodes.find((n) => n.id === r);
  if (byId) return byId;
  for (const want of blockerRefs(r.includes('#') ? r : `#${r}`)) {
    const hit = nodes.find((n) =>
      (n.externalLinks ?? []).some((l) => {
        if (!isForgeLink(l)) return false;
        const m = /^(.+)#(\d+)$/.exec(l.externalId);
        return m != null && Number(m[2]) === want.number && (want.repo == null || m[1].toLowerCase() === want.repo);
      }),
    );
    if (hit) return hit;
  }
  return null;
}

/**
 * Depend on `target` (finish-to-start) instead of waiting in a blocker.
 * `clearBlocker`: the free text it replaces goes too.
 */
/**
 * The other live maps of the map's product that are bound to a repo
 * (Products 7/7): a blocker naming "<their repo>#N" waits on their node.
 * Empty when the map is in no product.
 */
export async function siblingMaps(map: Pick<MindMap, 'id' | 'productId'>): Promise<SiblingMap<CoreNode>[]> {
  if (!map.productId) return [];
  const out: SiblingMap<CoreNode>[] = [];
  for (const id of await listProductMapIds(map.productId)) {
    if (id === map.id) continue;
    const data = await mapDb.getMap(id);
    if (!data || data.map.archivedAt || !data.map.githubRepoOwner || !data.map.githubRepoName) continue;
    out.push({
      repo: `${data.map.githubRepoOwner}/${data.map.githubRepoName}`,
      nodes: data.nodes,
      isDone: buildIsDonePredicate(data.map.statusWorkflow ?? []),
    });
  }
  return out;
}

/**
 * The live maps of the same owner bound to a repo these pure waits name,
 * outside the product (`known` = the map itself and its siblings): no
 * dependency reaches them, but their tickets say when the wait is over.
 */
async function waitedOnMaps(map: Pick<MindMap, 'id' | 'createdBy'>, waits: CoreNode[], known: Set<string>): Promise<SiblingMap<CoreNode>[]> {
  const repos = new Set(waits.flatMap((n) => pureWaitRefs(n.blockedReason) ?? []).map((r) => r.repo).filter((r): r is string => r !== null && !known.has(r)));
  if (repos.size === 0 || !map.createdBy) return [];
  const out: SiblingMap<CoreNode>[] = [];
  for (const m of await mapDb.listMaps()) {
    const repo = `${m.githubRepoOwner}/${m.githubRepoName}`;
    if (m.id === map.id || m.archivedAt || m.createdBy !== map.createdBy || !repos.has(repo.toLowerCase())) continue;
    const data = await mapDb.getMap(m.id);
    if (data) out.push({ repo, nodes: data.nodes, isDone: buildIsDonePredicate(data.map.statusWorkflow ?? []) });
  }
  return out;
}

async function dependOn(
  mapId: string,
  before: CoreNode,
  target: CoreNode,
  userId: string | null,
  clearBlocker: boolean,
): Promise<FlagBlockerOutcome> {
  if (target.id === before.id) throw new FlagBlockerError('BAD_INPUT', 'A node cannot wait on itself');
  const input: nodeDb.UpdateNodeInput = {};
  const changedFields: string[] = [];
  if (!before.dependencies.some((d) => d.targetNodeId === target.id)) {
    input.dependencies = [...before.dependencies, { targetNodeId: target.id, type: 'FS', lag: 0 }];
    changedFields.push('dependencies');
  }
  if (clearBlocker && before.blockedReason) {
    input.blockedReason = null;
    changedFields.push('blockedReason');
  }
  let node = before;
  if (changedFields.length > 0) {
    const updated = await nodeDb.updateNode(before.id, input);
    if (!updated) throw new FlagBlockerError('NODE_NOT_FOUND', `Node ${before.id} vanished`);
    await fanOut(mapId, userId, before, updated, changedFields);
    node = updated;
  }
  return { node, kind: 'waits-on', changedFields, dependsOn: { id: target.id, text: target.text } };
}

/**
 * Work for a session: the `session` tag, the work on top of the description,
 * the blocker and the claim gone. `question`: the decision that was mixed
 * into the text — it takes the blocker's place and stays a person's. A
 * question already asked on the ticket stays too. `replacePerson`: the
 * ticket is no person's step any more (skip tags and step lines off).
 */
async function toSession(
  mapId: string,
  before: CoreNode,
  work: string,
  opts: { question?: { reason: string; info: BlockerInfo } | null; replacePerson: boolean },
  workflow: StatusDef[],
  userId: string | null,
): Promise<{ node: CoreNode; changedFields: string[] }> {
  const input: nodeDb.UpdateNodeInput = {
    tagsAppend: [SESSION_HOLD_TAG],
    claimedBySession: null,
    description: setSessionStep(before.description, work, { replacePerson: opts.replacePerson }) as nodeDb.UpdateNodeInput['description'],
  };
  const changedFields = ['tags', 'claimedBySession', 'description'];
  const off = opts.replacePerson ? before.tags.filter(isDispatchSkipTag) : [];
  if (opts.question) {
    input.blockedReason = opts.question.reason;
    input.blockerInfo = opts.question.info;
    changedFields.push('blockedReason', 'blockerInfo');
  } else if (before.blockerInfo?.kind !== 'question') {
    if (before.blockedReason) {
      input.blockedReason = null;
      changedFields.push('blockedReason');
    }
    off.push(BLOCKED_TAG);
    if ((before.status ?? '').toLowerCase() === BLOCKED_TAG) {
      input.status = [...buildTodoIds(workflow)][0] ?? 'todo';
      changedFields.push('status');
    }
  }
  if (off.length) input.tagsRemove = off;
  const updated = await nodeDb.updateNode(before.id, input);
  if (!updated) throw new FlagBlockerError('NODE_NOT_FOUND', `Node ${before.id} vanished`);
  await fanOut(mapId, userId, before, updated, changedFields);
  return { node: updated, changedFields };
}

export async function flagBlocker(mapId: string, nodeId: string, input: FlagBlockerInput, userId: string | null, now: Date = new Date()): Promise<FlagBlockerOutcome> {
  const data = await mapDb.getMap(mapId);
  const before = data?.nodes.find((n) => n.id === nodeId);
  if (!data || !before) throw new FlagBlockerError('NODE_NOT_FOUND', `Node ${nodeId} not found`);
  const reason = (input.reason ?? '').trim();
  const kind = input.kind ?? null;

  if (kind === 'waits-on') {
    const isDone = buildIsDonePredicate(data.map.statusWorkflow ?? []);
    const target = input.waitsOn?.trim()
      ? resolveTarget(input.waitsOn, data.nodes.filter((n) => n.id !== nodeId))
      : waitedOnNode({ id: nodeId, blockedReason: reason }, data.nodes, isDone, blockerRefs(reason).length ? await siblingMaps(data.map) : []);
    if (!target) {
      throw new FlagBlockerError(
        'NO_TARGET',
        input.waitsOn?.trim()
          ? `No node on this map is "${input.waitsOn}" (a node id, or the #number of its linked issue / PR)`
          : 'waits-on needs the ticket it waits on: pass waitsOn (a node id or "#12"), or name its issue / PR in the reason',
      );
    }
    // Only free text (or nothing) gives way to the dependency; a question or an external wait stays.
    return dependOn(mapId, before, target, userId, !before.blockerInfo && !isWorkerNote(before.blockedReason));
  }

  if (!reason) throw new FlagBlockerError('BAD_INPUT', 'reason must not be empty');

  if (kind === 'session') {
    const out = await toSession(mapId, before, reason, { replacePerson: true }, data.map.statusWorkflow ?? [], userId);
    return { ...out, kind };
  }

  // A parked branch is "later": derived asks skip it — say so, or the person waits for an ask that never comes (#701).
  const holders = parkedHolders(before, new Map(data.nodes.map((n) => [n.id, n])));
  const held = holders.length ? { heldByParked: holders.map((n) => ({ id: n.id, text: n.text })) } : {};

  if (kind === 'person-step') {
    // The step is the new text; an earlier blocker text would be put on top as a second step.
    const out = await applyLintFix(mapId, nodeId, 'needs-human', userId, { note: reason, doneMeans: stepLineText(input.doneMeans ?? '') });
    return { node: out.node, kind, changedFields: out.changedFields, ...held };
  }

  let blockerInfo: BlockerInfo | null = null;
  if (kind === 'question') {
    const options = (input.options ?? []).map((o) => o.trim()).filter(Boolean);
    const byOption = Object.fromEntries(Object.entries(input.optionNext ?? {}).map(([o, next]) => [o.trim(), next]));
    // A follow-up for a text nobody can choose is a typo that would requeue the ticket: say so.
    const stray = Object.keys(byOption).filter((o) => !options.includes(o));
    if (stray.length) throw new FlagBlockerError('BAD_INPUT', `optionNext names no offered option: ${stray.map((o) => `"${o}"`).join(', ')}`);
    const optionNext = parseOptionNext(byOption, options);
    blockerInfo = {
      kind: 'question',
      answerer: input.answerer?.trim() || (await mapOwnerAnswerer(data.map)),
      ...(options.length ? { options } : {}),
      ...(optionNext ? { optionNext } : {}),
    };
  } else if (kind === 'external') {
    const days = input.recheckDays;
    if (days !== undefined && (!Number.isFinite(days) || days < 0)) throw new FlagBlockerError('BAD_INPUT', 'recheckDays must be a number ≥ 0');
    blockerInfo = { kind: 'external', recheckAt: externalRecheckAt(now, days) };
  } else if (kind !== null) {
    throw new FlagBlockerError('BAD_INPUT', `Unknown kind "${String(kind)}" — question, person-step, session, external or waits-on`);
  }

  const patch: nodeDb.UpdateNodeInput = { blockedReason: reason, ...(kind ? { blockerInfo } : {}) };
  const updated = await nodeDb.updateNode(nodeId, patch);
  if (!updated) throw new FlagBlockerError('NODE_NOT_FOUND', `Node ${nodeId} vanished`);
  const changedFields = ['blockedReason', ...(kind ? ['blockerInfo'] : [])];
  await fanOut(mapId, userId, before, updated, changedFields);
  return { node: updated, kind, changedFields, ...held };
}

/** A wait on a ticket elsewhere, held as an external wait: its next re-check date, a week on. */
async function setExternal(mapId: string, node: CoreNode, now: Date): Promise<void> {
  const updated = await nodeDb.updateNode(node.id, { blockerInfo: { ...(node.blockerInfo ?? { auto: true }), kind: 'external', recheckAt: externalRecheckAt(now) } });
  if (updated) broadcast(mapId, { type: 'node:updated', nodeId: node.id, fields: ['blockerInfo'], node: updated });
}

/** One unkinded blocker and what the classification makes of it. */
export interface BlockerTriageItem {
  nodeId: string;
  text: string;
  reason: string;
  /** wait-over: every ticket a pure wait names is done, the blocker goes; waits-elsewhere: one is open on a map no dependency reaches; waits-on: the open ticket the text names; question: an ask to `answerer`; session: work the fleet has no access for, and the decision mixed into it; person-step: the text the next step (needs-human). */
  plan: { kind: 'waits-on'; targetNodeId: string; targetText: string } | { kind: 'question'; answerer: string } | ({ kind: 'session' } & SessionWork) | { kind: 'person-step' } | { kind: 'waits-elsewhere' } | { kind: 'wait-over' };
  error?: string;
}

export interface BlockerTriageMap {
  mapId: string;
  mapName: string;
  items: BlockerTriageItem[];
}

/**
 * Classify the unkinded blockers of these maps (default: every live map)
 * that have sat UNKINDED_GRACE_MINUTES: a dependency when the text names
 * an open ticket/PR of the same map or of a map of the same product
 * (Products 7/7); else a session's work when only the access is missing
 * (core sessionWork); else a question to the map owner when
 * the text reads as one; else a person-step (needs-human, the text the next
 * step — #853). A text that only waits for a ticket on another map of the
 * owner becomes an external wait, and its blocker goes on the run after
 * that ticket is done — a person is not asked. Fleet workers' notes are left alone, unless they ask for a session's work. `dryRun` lists without writing —
 * the one-time run over today's blockers goes through it first.
 */
export async function classifyUnkindedBlockers(
  /** legacy: also blockers from before blockedAt existed — the one-time run (scripts/classify-blockers.ts). */
  opts: { mapIds?: string[]; dryRun?: boolean; legacy?: boolean; now?: Date; userId?: string | null } = {},
): Promise<BlockerTriageMap[]> {
  const now = opts.now ?? new Date();
  const mapIds = opts.mapIds ?? (await mapDb.listMaps()).filter((m) => !m.archivedAt).map((m) => m.id);
  const out: BlockerTriageMap[] = [];
  for (const mapId of mapIds) {
    const data = await mapDb.getMap(mapId);
    if (!data || data.map.archivedAt) continue;
    const isDone = buildIsDonePredicate(data.map.statusWorkflow ?? []);
    const due = data.nodes.filter((n) => !isDone(n.status) && unkindedDue(n, now, { legacy: opts.legacy }));
    // External waits that name their ticket: over once it is done.
    const waiting = data.nodes.filter((n) => !isDone(n.status) && n.blockerInfo?.kind === 'external' && pureWaitRefs(n.blockedReason));
    if (due.length === 0 && waiting.length === 0) continue;
    const answerer = await mapOwnerAnswerer(data.map);
    const byId = new Map(data.nodes.map((n) => [n.id, n]));
    const siblings = [...due, ...waiting].some((n) => blockerRefs(n.blockedReason ?? '').length > 0) ? await siblingMaps(data.map) : [];
    for (const s of siblings) for (const n of s.nodes) byId.set(n.id, n);
    const ownRepo = data.map.githubRepoOwner && data.map.githubRepoName ? `${data.map.githubRepoOwner}/${data.map.githubRepoName}` : null;
    const known = new Set([ownRepo, ...siblings.map((s) => s.repo)].flatMap((r) => (r ? [r.toLowerCase()] : [])));
    const elsewhere = await waitedOnMaps(data.map, [...due, ...waiting], known);
    const stateOf = (n: CoreNode) => waitState(n, [{ repo: ownRepo, nodes: data.nodes, isDone }, ...siblings, ...elsewhere]);
    const items: BlockerTriageItem[] = [];
    for (const node of waiting) {
      const state = stateOf(node);
      // Still open: nobody needs to be asked "still waiting?" — the next date.
      const askDue = state === 'open' && externalRecheckDue(node.blockerInfo, now);
      if (state !== 'over' && !askDue) continue;
      if (state === 'over') items.push({ nodeId: node.id, text: node.text, reason: node.blockedReason!.trim(), plan: { kind: 'wait-over' } });
      if (opts.dryRun) continue;
      try {
        if (state === 'over') await applyLintFix(mapId, node.id, 'clear-blocker', opts.userId ?? null);
        else await setExternal(mapId, node, now);
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        if (state === 'over') items[items.length - 1].error = error;
        else console.warn(`[blocker-triage] ${node.id.slice(0, 8)}: ${error}`);
      }
    }
    for (const node of due) {
      const ofWorker = workerSessionWork(node);
      const byText = ofWorker ? { kind: 'session' as const, ...ofWorker } : classifyUnkinded(node, data.nodes, isDone, siblings);
      const state = byText.kind === 'person-step' ? stateOf(node) : null;
      const plan = state === 'over' ? { kind: 'wait-over' as const } : state === 'open' ? { kind: 'waits-elsewhere' as const } : byText;
      const item: BlockerTriageItem = {
        nodeId: node.id,
        text: node.text,
        reason: node.blockedReason!.trim(),
        plan:
          plan.kind === 'waits-on'
            ? { kind: 'waits-on', targetNodeId: plan.targetNodeId, targetText: byId.get(plan.targetNodeId)?.text ?? '' }
            : plan.kind === 'question'
              ? { kind: 'question', answerer }
              : plan,
      };
      items.push(item);
      if (opts.dryRun) continue;
      try {
        if (plan.kind === 'waits-on') {
          await dependOn(mapId, node, byId.get(plan.targetNodeId)!, opts.userId ?? null, true);
        } else if (plan.kind === 'wait-over') {
          await applyLintFix(mapId, node.id, 'clear-blocker', opts.userId ?? null);
        } else if (plan.kind === 'waits-elsewhere') {
          await setExternal(mapId, node, now);
        } else if (plan.kind === 'session') {
          const question = plan.question ? { reason: plan.question, info: { kind: 'question' as const, answerer, auto: true } } : null;
          await toSession(mapId, node, plan.work, { question, replacePerson: false }, data.map.statusWorkflow ?? [], opts.userId ?? null);
        } else if (plan.kind === 'person-step') {
          // The blocker text becomes "Next step (a person)", the blocker goes — as flag_blocker person-step.
          await applyLintFix(mapId, node.id, 'needs-human', opts.userId ?? null);
        } else {
          // The same text keeps its clock; only the kind is written.
          const updated = await nodeDb.updateNode(node.id, { blockerInfo: { kind: 'question', answerer, auto: true } });
          if (updated) broadcast(mapId, { type: 'node:updated', nodeId: node.id, fields: ['blockerInfo'], node: updated });
        }
      } catch (err) {
        item.error = err instanceof Error ? err.message : String(err);
      }
    }
    out.push({ mapId, mapName: data.map.name, items });
  }
  return out;
}

/** The timer's run: every live map, for real. */
export async function runBlockerTriage(now: Date = new Date()): Promise<{ maps: number; classified: number; errors: string[] }> {
  const maps = await classifyUnkindedBlockers({ now });
  const items = maps.flatMap((m) => m.items);
  return {
    maps: maps.length,
    classified: items.filter((i) => !i.error).length,
    errors: items.filter((i) => i.error).map((i) => `${i.nodeId.slice(0, 8)}: ${i.error}`),
  };
}
