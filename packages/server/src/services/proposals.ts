/**
 * Proposals (Contributions 1/5; core proposals.ts): a reader's change or
 * addition, filed as a node in the approval gate's `proposed` state with
 * the reader as reporter — whoever they are, a trusted person too: a
 * proposal is a question to the deciders, never work for the fleet. It
 * shows on the Approvals page and sends the approval notifications like
 * any proposed ticket (#492), filed under "Proposals" below the root.
 *
 * Who may do what:
 *   view — propose, comment, +1, read every proposal on the map;
 *   edit — decide: accept (the node is approved, the fleet can take it),
 *          merge into another ticket on the map (rejected, pointing at
 *          it; the target keeps the supporters, a proposal target the
 *          comments too — carryOver), decline with a
 *          reason (rejected). A fleet key never decides.
 *
 * The decider's inbox (Contributions 4/5): the Approvals page lists the
 * waiting proposals of every map the reader can view (listOpenProposals),
 * an accepted one moves into the map's inbox — the node ticket ingest
 * files new issues under — and none of them pings anyone: the deciders
 * get one line per map in the daily mail (services/digestMail).
 */
import { eq, inArray } from 'drizzle-orm';
import {
  buildIsDonePredicate,
  EPIC_HOLD_TAG,
  PROPOSAL_TAG,
  PROPOSALS_PARENT,
  proposalStage,
  proseMirrorToPlainText,
  resolveStatusDef,
  ticketRef,
  userReporter,
  validateDecideInput,
  validateProposalComment,
  validateProposeInput,
  validateProposalPlusOne,
  type DecideProposalInput,
  type Node as CoreNode,
  type NodeApproval,
  type NodeComment,
  type DocChange,
  type OpenProposal,
  type Proposal,
  type ProposalChangeLink,
  type ProposalShipped,
  type ProposalMergeTarget,
  type ProposalDetail,
  type ProposalTicket,
  type ProposeInput,
  type ProposalPlusOneInput,
  type ProposalPlusOneResult,
  type StatusDef,
  type TicketCandidate,
} from '@mindblown/core';
import { db } from '../db/connection.js';
import { maps, users } from '../db/schema.js';
import * as commentDb from '../db/comments.js';
import * as docChangesDb from '../db/docChanges.js';
import * as mapDb from '../db/maps.js';
import * as nodeDb from '../db/nodes.js';
import * as permDb from '../db/permissions.js';
import * as peopleDb from '../db/people.js';
import * as proposalDb from '../db/proposals.js';
import * as versionDb from '../db/versions.js';
import * as cycleDb from '../db/cycles.js';
import { recordEvent } from '../db/events.js';
import { approvalForNewNode } from './trustPolicy.js';
import { mapsInScope, writeStamp } from './approvals.js';
import { toNodeComment } from './comments.js';
import { broadcast } from '../ws.js';

export interface ProposalError {
  status: 400 | 403 | 404 | 409;
  code: string;
  message: string;
}

const bad = (message: string): ProposalError => ({ status: 400, code: 'VALIDATION_ERROR', message });
const notFound = (nodeId: string): ProposalError => ({ status: 404, code: 'NOT_FOUND', message: `Proposal ${nodeId} not found on this map` });

async function names(ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, unique));
  return new Map(rows.map((r) => [r.id, r.name]));
}

/**
 * What changed once a proposal shipped (Contributions 5/5): the pull
 * requests of the node that did it (a merged one: the target), and the
 * wiki change that credits the proposer.
 */
function shippedOf(row: proposalDb.ProposalRow, done: CoreNode, docChange: DocChange | null): ProposalShipped {
  const changes: ProposalChangeLink[] = done.externalLinks
    .filter((l) => l.isPullRequest)
    .map((l) => ({ label: `Pull request ${/#(\d+)$/.exec(l.externalId)?.[0] ?? l.externalId}`, url: l.url }));
  const credited = !!docChange?.pr && docChange.status !== 'refused';
  if (credited) changes.push({ label: `Wiki: ${docChange!.path}`, url: docChange!.pr!.url });
  return { at: row.shippedAt ? row.shippedAt.toISOString() : null, changes, wikiPath: credited ? docChange!.path : null };
}

/** The proposals as the reader sees them: node, data, stage, supporters. */
export async function assembleProposals(mapId: string, rows: proposalDb.ProposalRow[]): Promise<Proposal[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.nodeId);
  const targetIds = rows.flatMap((r) => (r.mergedInto ? [r.mergedInto] : []));
  const docChangeIds = rows.flatMap((r) => (r.shipDocChangeId ? [r.shipDocChangeId] : []));
  const [nodeList, targetList, targetProposals, supporters, counts, workflow, docChangeList] = await Promise.all([
    Promise.all(ids.map((id) => nodeDb.getNode(id))),
    Promise.all(targetIds.map((id) => nodeDb.getNode(id))),
    proposalDb.proposalNodeIds(targetIds),
    proposalDb.listSupporters(ids),
    proposalDb.commentCounts(ids),
    mapDb.getStatusWorkflow(mapId).then((w): StatusDef[] => w ?? []),
    Promise.all(docChangeIds.map((id) => docChangesDb.getDocChange(mapId, id))),
  ]);
  const docChanges = new Map(docChangeList.filter((c): c is DocChange => c !== null).map((c) => [c.id, c]));
  const byId = new Map(nodeList.filter((n): n is CoreNode => n !== null).map((n) => [n.id, n]));
  const targets = new Map(targetList.filter((n): n is CoreNode => n !== null).map((n) => [n.id, n]));
  const proposerNames = await names([...byId.values()].flatMap((n) => (n.reportedBy?.kind === 'user' ? [n.reportedBy.userId] : [])));
  const out: Proposal[] = [];
  for (const r of rows) {
    const node = byId.get(r.nodeId);
    if (!node) continue;
    const target = r.mergedInto ? (targets.get(r.mergedInto) ?? null) : null;
    const stage = proposalStage(node, r.mergedInto, target, workflow);
    out.push({
      nodeId: node.id,
      mapId: node.mapId,
      title: node.text,
      description: proseMirrorToPlainText(node.description),
      kind: r.kind,
      anchor: r.anchor,
      proposer: node.reportedBy,
      proposerName: node.reportedBy?.kind === 'user' ? (proposerNames.get(node.reportedBy.userId) ?? null) : null,
      stage,
      approval: node.approval,
      declineReason: r.declineReason,
      mergedInto: r.mergedInto
        ? { nodeId: r.mergedInto, title: target?.text ?? '', ref: target ? (ticketRef(target.externalLinks)?.ref ?? null) : null, isProposal: targetProposals.has(r.mergedInto) }
        : null,
      mergeNote: r.mergedInto ? r.mergeNote : null,
      supporters: supporters
        .filter((s) => s.nodeId === r.nodeId)
        .map((s) => ({ userId: s.userId, userName: s.userName, at: s.createdAt.toISOString() })),
      commentCount: counts.get(r.nodeId) ?? 0,
      createdAt: node.createdAt,
      shipped: stage === 'done' ? shippedOf(r, target ?? node, r.shipDocChangeId ? (docChanges.get(r.shipDocChangeId) ?? null) : null) : null,
    });
  }
  return out;
}

/** Every live proposal on the map, oldest first. */
export async function listProposals(mapId: string): Promise<Proposal[]> {
  return assembleProposals(mapId, await proposalDb.listProposals(mapId));
}

/**
 * The proposals waiting for a decision on every live map the reader can
 * view (the Approvals page, the header count, the daily mail), oldest
 * first — each saying whether the reader may decide.
 */
export async function listOpenProposals(userId: string): Promise<OpenProposal[]> {
  const inScope = await mapsInScope(userId, {});
  if ('status' in inScope || inScope.length === 0) return [];
  const proposed = await nodeDb.listProposedNodes(inScope.map((m) => m.id));
  const ids = await proposalDb.proposalNodeIds(proposed.map((n) => n.id));
  const withProposals = new Set(proposed.filter((n) => ids.has(n.id)).map((n) => n.mapId));
  const out: OpenProposal[] = [];
  for (const m of inScope) {
    if (!withProposals.has(m.id)) continue;
    const open = (await listProposals(m.id)).filter((p) => p.stage === 'proposed');
    if (open.length === 0) continue;
    const canDecide = (await deciderRefusal(userId, m.id)) === null;
    out.push(...open.map((p) => ({ ...p, mapName: m.name, canDecide })));
  }
  return out.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

/**
 * What "Merge into…" offers for this proposal: the map's open tickets and
 * the other waiting proposals — not done, not declined or merged away,
 * not the root or the Proposals container.
 */
export async function mergeTargets(mapId: string, nodeId: string): Promise<ProposalMergeTarget[] | ProposalError> {
  const row = await proposalOnMap(mapId, nodeId);
  if ('code' in row) return row;
  const data = await mapDb.getMap(mapId);
  if (!data) return { status: 404, code: 'MAP_NOT_FOUND', message: `Map ${mapId} not found` };
  const isDone = buildIsDonePredicate((await mapDb.getStatusWorkflow(mapId)) ?? []);
  const proposals = await proposalDb.proposalNodeIds(data.nodes.map((n) => n.id));
  const out: ProposalMergeTarget[] = [];
  for (const n of data.nodes) {
    if (n.id === nodeId || n.parentId === null || n.approval?.state === 'rejected') continue;
    if (n.status === 'done' || n.status === 'cancelled' || isDone(n.status)) continue;
    const isProposal = proposals.has(n.id);
    if (!isProposal && n.text === PROPOSALS_PARENT && n.tags.includes(PROPOSAL_TAG)) continue;
    out.push({ nodeId: n.id, title: n.text, isProposal, status: n.status ?? null });
  }
  return out;
}

async function proposalOnMap(mapId: string, nodeId: string): Promise<proposalDb.ProposalRow | ProposalError> {
  const row = await proposalDb.getProposal(nodeId);
  return row && row.mapId === mapId ? row : notFound(nodeId);
}

async function one(mapId: string, row: proposalDb.ProposalRow): Promise<Proposal> {
  const [p] = await assembleProposals(mapId, [row]);
  return p;
}

/**
 * The ticket a decided proposal became on the plan — the proposal node
 * itself once accepted, the target once merged into a ticket (not into
 * another proposal): where it sits, status, version, sprint, assignees.
 */
async function planTicket(mapId: string, p: Proposal): Promise<ProposalTicket | null> {
  const ticketId = p.mergedInto ? (p.mergedInto.isProposal ? null : p.mergedInto.nodeId) : p.stage === 'proposed' || p.stage === 'declined' ? null : p.nodeId;
  if (!ticketId) return null;
  const data = await mapDb.getMap(mapId);
  const byId = new Map((data?.nodes ?? []).map((n) => [n.id, n]));
  const node = byId.get(ticketId);
  if (!node) return null;
  const path: string[] = [];
  const seen = new Set<string>([node.id]);
  for (let up = node.parentId ? byId.get(node.parentId) : undefined; up && up.parentId !== null && !seen.has(up.id); up = up.parentId ? byId.get(up.parentId) : undefined) {
    seen.add(up.id);
    path.unshift(up.text);
  }
  const [workflow, version, sprint, assignees] = await Promise.all([
    mapDb.getStatusWorkflow(mapId).then((w): StatusDef[] => w ?? []),
    node.versionId ? versionDb.getVersion(node.versionId) : null,
    node.cycleId ? cycleDb.getCycle(node.cycleId) : null,
    names(node.assigneeIds ?? []),
  ]);
  return {
    nodeId: node.id,
    title: node.text,
    path,
    status: node.status ? (resolveStatusDef(workflow, node.status)?.name ?? node.status) : null,
    version: version?.name ?? null,
    sprint: sprint?.name ?? null,
    assignees: (node.assigneeIds ?? []).flatMap((id) => (assignees.has(id) ? [assignees.get(id)!] : [])),
  };
}

/** Who decides a waiting proposal: the map's owner and everyone with edit, by name (never a fleet). */
async function deciderNames(mapId: string): Promise<string[]> {
  return (await peopleDb.listPeople(mapId)).filter((m) => m.owner || m.permission !== 'view').map((m) => m.name);
}

/** One proposal with its discussion, the ticket it became, and (waiting) who decides. */
export async function getProposal(mapId: string, nodeId: string): Promise<ProposalDetail | ProposalError> {
  const row = await proposalOnMap(mapId, nodeId);
  if ('code' in row) return row;
  const p = await one(mapId, row);
  if (!p) return notFound(nodeId);
  const [comments, ticket, deciders] = await Promise.all([
    commentDb.listComments(nodeId, { kind: 'comment' }).then((cs) => cs.map(toNodeComment)),
    planTicket(mapId, p),
    p.stage === 'proposed' ? deciderNames(mapId) : undefined,
  ]);
  return { ...p, comments, ticket, ...(deciders ? { deciders } : {}) };
}

async function announceCreated(mapId: string, userId: string, node: CoreNode): Promise<void> {
  // node:created carries the proposed stamp — the approval notifications (webhooks, Slack) hang off it.
  broadcast(mapId, { type: 'node:created', node });
  await recordEvent({
    mapId,
    nodeId: node.id,
    userId,
    eventType: 'node.created',
    newValue: { parentId: node.parentId, text: node.text, effortEstimate: null, priority: null, versionId: node.versionId ?? null },
  }).catch(() => {});
}

/** The node proposals are filed under: below the root, approved so it never holds them back once accepted. */
async function proposalsParent(mapId: string, userId: string): Promise<CoreNode | ProposalError> {
  const data = await mapDb.getMap(mapId);
  if (!data) return { status: 404, code: 'MAP_NOT_FOUND', message: `Map ${mapId} not found` };
  const root = data.nodes.find((n) => n.parentId === null);
  if (!root) return { status: 409, code: 'NO_ROOT', message: 'The map has no root node to file the proposal under' };
  const existing = data.nodes.find((n) => n.parentId === root.id && n.text === PROPOSALS_PARENT && n.tags.includes(PROPOSAL_TAG));
  if (existing) return existing;
  const parent = await nodeDb.createNode(
    {
      mapId,
      parentId: root.id,
      text: PROPOSALS_PARENT,
      description: 'Changes and additions readers of the map proposed. Each one waits for a decision: accept, merge into a ticket, or decline with a reason.',
      // `epic`: a container, never work — accepted proposals move out (fileInInbox), and the
      // empty container must not turn into a briefed leaf the fleet picks up. It holds only as a leaf.
      tags: [PROPOSAL_TAG, EPIC_HOLD_TAG],
      createdBy: userId,
    },
    undefined,
    { approval: { state: 'approved', merge: 'pr-only', by: null, at: new Date().toISOString() } },
  );
  await announceCreated(mapId, userId, parent);
  return parent;
}

function body(input: ProposeInput): string {
  const text = input.description?.trim() ?? '';
  if (input.kind !== 'change' || !input.anchor) return text;
  const quote = input.anchor.quote.trim().split('\n').map((l) => `> ${l}`).join('\n');
  return [text, `About this paragraph of ${input.anchor.docPath.trim()}:`, quote].filter(Boolean).join('\n\n');
}

/** File a proposal: a proposed node reported by the user, with its kind and anchor. */
export async function propose(mapId: string, userId: string, input: ProposeInput): Promise<Proposal | ProposalError> {
  const err = validateProposeInput(input);
  if (err) return bad(err);
  const parent = await proposalsParent(mapId, userId);
  if ('code' in parent) return parent;
  const reportedBy = userReporter(userId);
  const now = new Date();
  // Proposed whoever files it; the merge mode is the one the policy would give this reporter.
  const policy = await approvalForNewNode(mapId, reportedBy, now);
  const approval: NodeApproval = { state: 'proposed', merge: policy?.merge ?? 'pr-only', by: null, at: now.toISOString() };
  const anchor = input.kind === 'change' && input.anchor ? { docPath: input.anchor.docPath.trim(), quote: input.anchor.quote } : null;
  const node = await nodeDb.createNode(
    {
      mapId,
      parentId: parent.id,
      text: input.title.trim(),
      description: body(input) || null,
      tags: [PROPOSAL_TAG],
      createdBy: userId,
      reportedBy,
    },
    undefined,
    { approval },
  );
  const row = await proposalDb.insertProposal({ nodeId: node.id, mapId, kind: input.kind, anchor });
  await announceCreated(mapId, userId, node);
  broadcast(mapId, { type: 'proposals:updated', nodeId: node.id });
  return one(mapId, row);
}

/** A comment on the proposal: plain text, links as written. */
export async function commentOnProposal(mapId: string, nodeId: string, userId: string, text: unknown): Promise<NodeComment | ProposalError> {
  const err = validateProposalComment(text);
  if (err) return bad(err);
  const row = await proposalOnMap(mapId, nodeId);
  if ('code' in row) return row;
  const created = await commentDb.createComment({ nodeId, userId, text: (text as string).trim() });
  const [me] = await db.select({ name: users.name }).from(users).where(eq(users.id, userId));
  const comment = toNodeComment({ ...created, userName: me?.name ?? null });
  broadcast(mapId, { type: 'comment:created', nodeId, comment });
  broadcast(mapId, { type: 'proposals:updated', nodeId });
  return comment;
}

/** +1 (or take it back). One per user; a repeat changes nothing. */
export async function supportProposal(mapId: string, nodeId: string, userId: string, support: boolean): Promise<Proposal | ProposalError> {
  const row = await proposalOnMap(mapId, nodeId);
  if ('code' in row) return row;
  if (support) await proposalDb.addSupporters(nodeId, [userId]);
  else await proposalDb.removeSupporter(nodeId, userId);
  broadcast(mapId, { type: 'proposals:updated', nodeId });
  return one(mapId, row);
}

/** May this user decide on the map's proposals? A person with edit — never a fleet key. */
export async function deciderRefusal(userId: string, mapId: string): Promise<ProposalError | null> {
  const [user] = await db.select({ kind: users.kind }).from(users).where(eq(users.id, userId));
  if (user?.kind !== 'person') return { status: 403, code: 'NOT_A_PERSON', message: 'A fleet key cannot decide on proposals' };
  if (!permDb.hasPermission(await permDb.getPermission(mapId, userId), 'edit')) {
    return { status: 403, code: 'FORBIDDEN', message: 'Edit access to the map required to decide' };
  }
  return null;
}

/**
 * Move an accepted proposal into the map's inbox — the node issue ingest
 * files new tickets under (sync/githubIngest ensureInboxNode), made for
 * the map's owner on first use like there. Best effort: the decision
 * stands if the move fails. Returns the moved node, or null.
 */
async function fileInInbox(mapId: string, userId: string, node: CoreNode): Promise<CoreNode | null> {
  try {
    const [map] = await db.select({ owner: maps.createdBy, inboxId: maps.githubInboxNodeId }).from(maps).where(eq(maps.id, mapId));
    if (!map) return null;
    const { ensureInboxNode } = await import('../sync/githubIngest.js');
    const inboxId = await ensureInboxNode(mapId, map.owner);
    if (inboxId !== map.inboxId) {
      const inbox = await nodeDb.getNode(inboxId);
      if (inbox) broadcast(mapId, { type: 'node:created', node: inbox });
    }
    if (node.parentId === inboxId) return null;
    const moved = await nodeDb.moveNode(node.id, inboxId);
    if (!moved) return null;
    broadcast(mapId, { type: 'node:moved', nodeId: node.id, newParentId: inboxId });
    await recordEvent({ mapId, nodeId: node.id, userId, eventType: 'node.moved', oldValue: { parentId: node.parentId }, newValue: { parentId: inboxId } }).catch(() => {});
    // A container made before Contributions 4/5 lacks the `epic` hold: once emptied it would read as a ready leaf.
    const old = node.parentId ? await nodeDb.getNode(node.parentId) : null;
    if (old && old.text === PROPOSALS_PARENT && old.tags.includes(PROPOSAL_TAG) && !old.tags.includes(EPIC_HOLD_TAG)) {
      const tagged = await nodeDb.updateNode(old.id, { tagsAppend: [EPIC_HOLD_TAG] });
      if (tagged) broadcast(mapId, { type: 'node:updated', nodeId: old.id, fields: ['tags'], node: tagged });
    }
    return moved;
  } catch (err) {
    console.warn(`[proposals] ${node.id} accepted, but could not be moved into the inbox:`, err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Duplicates keep their supporters (Contributions 3/5): the target — a
 * proposal or a ticket — gets the merged one's +1s and its proposer, once
 * each (never its own proposer). A proposal target also gets the
 * discussion: each comment copied, under its author, saying where it came
 * from — the merged one keeps its own thread and stays readable. A ticket
 * of the plan takes no copied comments: a reader's words never land on a
 * ticket the fleet may be working on (agents read its comments).
 */
async function carryOver(mapId: string, from: CoreNode, target: CoreNode): Promise<void> {
  const carried = (await proposalDb.listSupporters([from.id])).map((s) => s.userId);
  if (from.reportedBy?.kind === 'user') carried.push(from.reportedBy.userId);
  const targetProposer = target.reportedBy?.kind === 'user' ? target.reportedBy.userId : null;
  await proposalDb.addSupporters(target.id, [...new Set(carried)].filter((u) => u !== targetProposer));
  if (!(await proposalDb.getProposal(target.id))) return;
  for (const c of await commentDb.listComments(from.id, { kind: 'comment' })) {
    const created = await commentDb.createComment({ nodeId: target.id, userId: c.userId, text: `(on “${from.text}”, merged here) ${c.text}` });
    broadcast(mapId, { type: 'comment:created', nodeId: target.id, comment: toNodeComment({ ...created, userName: c.userName ?? null }) });
  }
  broadcast(mapId, { type: 'proposals:updated', nodeId: target.id });
}

export interface DecideOutcome {
  proposal: Proposal;
  /** The proposal node with its new stamp — for the node:updated fan-out. */
  node: CoreNode;
}

/** Accept, merge into a ticket on the map, or decline with a reason. Only while proposed. */
export async function decideProposal(mapId: string, nodeId: string, userId: string, input: DecideProposalInput): Promise<DecideOutcome | ProposalError> {
  const err = validateDecideInput(input);
  if (err) return bad(err);
  const refused = await deciderRefusal(userId, mapId);
  if (refused) return refused;
  const row = await proposalOnMap(mapId, nodeId);
  if ('code' in row) return row;
  const node = await nodeDb.getNode(nodeId);
  if (!node) return notFound(nodeId);
  if (node.approval?.state !== 'proposed') {
    return { status: 409, code: 'ALREADY_DECIDED', message: `This proposal was already decided (${node.approval?.state ?? 'unstamped'})` };
  }

  let target: CoreNode | null = null;
  if (input.decision === 'merge') {
    target = await nodeDb.getNode(input.mergedInto!);
    if (!target || target.mapId !== mapId) return { status: 404, code: 'TARGET_NOT_FOUND', message: `Ticket ${input.mergedInto} not found on this map` };
    if (target.id === nodeId) return bad('A proposal cannot be merged into itself');
    if (target.approval?.state === 'rejected') return bad('The target was declined or merged itself — merge into a live ticket');
  }

  const reason = input.decision === 'decline' ? input.reason!.trim() : null;
  const stamp: NodeApproval = {
    state: input.decision === 'accept' ? 'approved' : 'rejected',
    merge: node.approval.merge,
    by: userId,
    at: new Date().toISOString(),
  };
  const note = input.decision === 'merge' ? `merged into ${target!.id}` : (reason ?? undefined);
  const stamped = await writeStamp(userId, node, stamp, note);
  if ('code' in stamped) return stamped;
  // Accepted: normal work — filed where ticket intake files it, so it no longer sits among the waiting proposals.
  const saved = input.decision === 'accept' ? ((await fileInInbox(mapId, userId, stamped)) ?? stamped) : stamped;
  const mergeNote = input.decision === 'merge' ? input.note?.trim() || null : null;
  await proposalDb.setDecision(nodeId, { declineReason: reason, mergedInto: target?.id ?? null, mergeNote });

  if (target) await carryOver(mapId, node, target);
  // The fan-out of an approval decision (routes/approvals announceApproval): open clients, the Approvals list, Slack channels.
  broadcast(mapId, { type: 'node:updated', nodeId, fields: ['approval'], node: saved });
  broadcast(mapId, { type: 'asks:updated', kind: 'approval', nodeId });
  void import('./slackChannel.js').then((m) => m.slackChannelDecided(saved)).catch(() => {});
  // The proposer hears once (Contributions 5/5): accepted, merged into #N, or declined with the reason.
  void import('./proposalLoop.js')
    .then((m) => m.notifyDecision(mapId, nodeId))
    .catch((e) => console.warn(`[proposals] telling the proposer of ${nodeId} about the decision failed:`, e instanceof Error ? e.message : e));
  broadcast(mapId, { type: 'proposals:updated', nodeId });
  return { proposal: await one(mapId, (await proposalDb.getProposal(nodeId)) ?? row), node: saved };
}

/**
 * The open tickets and waiting proposals a reader's new proposal may
 * duplicate (Contributions 2/5): leaves that are not done, not declined or
 * merged away, plus every waiting proposal — with their +1 counts.
 */
export async function openTicketCandidates(mapId: string): Promise<TicketCandidate[]> {
  const data = await mapDb.getMap(mapId);
  if (!data) return [];
  const isDone = buildIsDonePredicate((await mapDb.getStatusWorkflow(mapId)) ?? []);
  const proposals = await proposalDb.proposalNodeIds(data.nodes.map((n) => n.id));
  const parents = new Set(data.nodes.flatMap((n) => (n.parentId ? [n.parentId] : [])));
  const open = data.nodes.filter((n) => {
    if (n.parentId === null || n.approval?.state === 'rejected') return false;
    if (n.status === 'done' || n.status === 'cancelled' || isDone(n.status)) return false;
    return proposals.has(n.id) || !parents.has(n.id);
  });
  const counts = new Map<string, number>();
  for (const s of await proposalDb.listSupporters(open.map((n) => n.id))) counts.set(s.nodeId, (counts.get(s.nodeId) ?? 0) + 1);
  return open.map((n) => ({
    nodeId: n.id,
    title: n.text,
    description: proseMirrorToPlainText(n.description),
    isProposal: proposals.has(n.id),
    status: n.status ?? null,
    supporters: counts.get(n.id) ?? 0,
  }));
}

/**
 * "+1 instead" (Contributions 2/5): the reader backs an existing open
 * ticket or waiting proposal rather than filing a near-duplicate. View is
 * enough. The optional comment goes on a proposal as its plain comment; on
 * a ticket of the plan only from someone with edit — a reader's words never
 * land on a ticket the fleet may be working on (agents read its comments).
 */
export async function plusOne(mapId: string, userId: string, input: ProposalPlusOneInput): Promise<ProposalPlusOneResult | ProposalError> {
  const err = validateProposalPlusOne(input);
  if (err) return bad(err);
  const comment = input.comment?.trim() ?? '';
  if (comment) {
    const commentErr = validateProposalComment(comment);
    if (commentErr) return bad(commentErr);
  }
  const candidate = (await openTicketCandidates(mapId)).find((c) => c.nodeId === input.nodeId);
  if (!candidate) return { status: 404, code: 'NOT_FOUND', message: `No open ticket or proposal ${input.nodeId} on this map` };
  if (comment && !candidate.isProposal && !permDb.hasPermission(await permDb.getPermission(mapId, userId), 'edit')) {
    return {
      status: 403,
      code: 'COMMENT_NEEDS_EDIT',
      message: 'A ticket of the plan takes a +1 only — comments go on proposals. Nothing was recorded; send the +1 without the comment.',
    };
  }
  await proposalDb.addSupporters(candidate.nodeId, [userId]);
  let commented = false;
  if (comment) {
    if (candidate.isProposal) {
      const posted = await commentOnProposal(mapId, candidate.nodeId, userId, comment);
      if ('code' in posted) return posted;
    } else {
      const created = await commentDb.createComment({ nodeId: candidate.nodeId, userId, text: comment });
      const [me] = await db.select({ name: users.name }).from(users).where(eq(users.id, userId));
      broadcast(mapId, { type: 'comment:created', nodeId: candidate.nodeId, comment: toNodeComment({ ...created, userName: me?.name ?? null }) });
    }
    commented = true;
  }
  broadcast(mapId, { type: 'proposals:updated', nodeId: candidate.nodeId });
  const supporters = (await proposalDb.listSupporters([candidate.nodeId])).length;
  return { nodeId: candidate.nodeId, title: candidate.title, isProposal: candidate.isProposal, supporters, commented };
}
