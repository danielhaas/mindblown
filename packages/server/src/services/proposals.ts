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
 *
 * Abuse controls (on every path — UI, REST, MCP, chat — because they sit
 * here): a per-person, per-map rate limit on proposals, +1s and comments
 * for everyone below edit (429); a near-identical title from the same
 * person within 24 h is refused, other likely duplicates are flagged for
 * the deciders; junk is refused; no +1 on your own proposal (409); a
 * decided proposal takes no new +1, a merged or declined one no comment;
 * an editor can mark a proposal spam — declined without a reason, hidden
 * from everyone but editors — and decide several at once.
 */
import { eq, inArray } from 'drizzle-orm';
import {
  buildIsDonePredicate,
  DUPLICATE_WINDOW_MS,
  EPIC_HOLD_TAG,
  MAX_TICKET_MATCHES,
  PLAIN_MATCH_THRESHOLD,
  plainMatchReason,
  PROPOSAL_SPAM_TAG,
  isJunkRequest,
  isProposer,
  nearIdenticalTitles,
  proposalRateRefusal,
  UNCLEAR_REQUEST,
  validateDecideBatchInput,
  type DecideProposalsInput,
  type DecideProposalsResult,
  type ProposalRateKind,
  PROPOSAL_TAG,
  PROPOSALS_PARENT,
  proposalStage,
  proseMirrorToPlainText,
  rankTicketCandidates,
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
import { broadcast, broadcastPerViewer, connectedUserIds } from '../ws.js';

export interface ProposalError {
  status: 400 | 403 | 404 | 409 | 429;
  code: string;
  message: string;
}

const bad = (message: string): ProposalError => ({ status: 400, code: 'VALIDATION_ERROR', message });
const notFound = (nodeId: string): ProposalError => ({ status: 404, code: 'NOT_FOUND', message: `Proposal ${nodeId} not found on this map` });

/** May this user edit the map? Editors are not rate limited and see spam. */
async function canEditMap(mapId: string, userId: string | null): Promise<boolean> {
  if (!userId) return false;
  return permDb.hasPermission(await permDb.getPermission(mapId, userId), 'edit');
}

const RATE_COUNTS: Record<ProposalRateKind, (mapId: string, userId: string) => Promise<proposalDb.RecentCounts>> = {
  proposal: (m, u) => proposalDb.recentProposalCounts(m, u),
  support: (m, u) => proposalDb.recentSupportCounts(m, u),
  comment: (m, u) => proposalDb.recentCommentCounts(m, u),
};

/**
 * One proposal write at a time per person and map. The rate limit and the
 * duplicate check count rows in the DB and then write, a few round trips
 * apart — two parallel requests would both pass the check. The API runs as
 * one process, so an in-process promise chain per key is enough; the
 * counts themselves stay in the DB. A key's entry goes once it is idle.
 */
const personLocks = new Map<string, Promise<void>>();

async function onePerPerson<T>(mapId: string, userId: string, fn: () => Promise<T>): Promise<T> {
  const key = `${mapId}:${userId}`;
  const run =(personLocks.get(key) ?? Promise.resolve()).then(fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  personLocks.set(key, tail);
  try {
    return await run;
  } finally {
    if (personLocks.get(key) === tail) personLocks.delete(key);
  }
}

/** 429 when this person reached the map's limit for `kinds`; editors are never limited. */
async function rateRefusal(mapId: string, userId: string, kinds: ProposalRateKind[]): Promise<ProposalError | null> {
  if (kinds.length === 0 || (await canEditMap(mapId, userId))) return null;
  for (const kind of kinds) {
    const message = proposalRateRefusal(kind, await RATE_COUNTS[kind](mapId, userId));
    if (message) return { status: 429, code: 'RATE_LIMITED', message };
  }
  return null;
}

/** Score from which a new proposal is flagged "possible duplicate of X" (the plain search, title-weighted). */
const DUPLICATE_FLAG_SCORE = 0.75;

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
  const targetIds = [
    ...new Set(rows.flatMap((r) => [...(r.mergedInto ? [r.mergedInto] : []), ...(r.duplicateOf ? [r.duplicateOf] : [])])),
  ];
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
      spam: r.spamAt !== null,
      possibleDuplicateOf: r.duplicateOf && targets.has(r.duplicateOf) ? { nodeId: r.duplicateOf, title: targets.get(r.duplicateOf)!.text } : null,
      shipped: stage === 'done' ? shippedOf(r, target ?? node, r.shipDocChangeId ? (docChanges.get(r.shipDocChangeId) ?? null) : null) : null,
    });
  }
  return out;
}

/**
 * What this viewer may see of a spam proposal: an editor all of it, the
 * proposer a plain "declined" (no spam mark), everyone else nothing.
 */
function asSeenBy<T extends Proposal>(p: T, viewerId: string | null, editor: boolean): T | null {
  if (editor || !p.spam) return p;
  return isProposer(p, viewerId) ? { ...p, spam: false } : null;
}

/**
 * Every live proposal on the map, oldest first, as `viewerId` may see it.
 * No viewer (the digest, the wiki's Decisions and People pages): spam is left out.
 */
export async function listProposals(mapId: string, viewerId: string | null = null): Promise<Proposal[]> {
  const [all, editor] = await Promise.all([assembleProposals(mapId, await proposalDb.listProposals(mapId)), canEditMap(mapId, viewerId)]);
  return all.flatMap((p) => {
    const seen = asSeenBy(p, viewerId, editor);
    return seen ? [seen] : [];
  });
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
 * not the root or the Proposals container. The duplicate check's matches
 * (the plain search "Suggest a change" ranks with) come first, each with
 * its reason; the rest follow in map order.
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
    out.push({ nodeId: n.id, title: n.text, isProposal, status: n.status ?? null, match: null });
  }
  const self = data.nodes.find((n) => n.id === nodeId);
  const text = self ? `${self.text}\n${proseMirrorToPlainText(self.description)}` : '';
  const described = new Map(data.nodes.map((n) => [n.id, proseMirrorToPlainText(n.description)]));
  const ranked = rankTicketCandidates(
    text,
    out.map((t) => ({ nodeId: t.nodeId, title: t.title, description: described.get(t.nodeId) ?? '', isProposal: t.isProposal, status: t.status, supporters: 0 })),
  )
    .filter((r) => r.score >= PLAIN_MATCH_THRESHOLD)
    .slice(0, MAX_TICKET_MATCHES);
  const matches = new Map(ranked.map((r) => [r.candidate.nodeId, plainMatchReason(r.words)]));
  const first = ranked.map((r) => out.find((t) => t.nodeId === r.candidate.nodeId)!).map((t) => ({ ...t, match: matches.get(t.nodeId)! }));
  return [...first, ...out.filter((t) => !matches.has(t.nodeId))];
}

async function proposalOnMap(mapId: string, nodeId: string): Promise<proposalDb.ProposalRow | ProposalError> {
  const row = await proposalDb.getProposal(nodeId);
  return row && row.mapId === mapId ? row : notFound(nodeId);
}

/** The proposal, unless it is spam this user may not see (not an editor, not the proposer): then 404. */
async function visibleProposal(mapId: string, nodeId: string, userId: string | null): Promise<proposalDb.ProposalRow | ProposalError> {
  const row = await proposalOnMap(mapId, nodeId);
  if ('code' in row || row.spamAt === null || (await canEditMap(mapId, userId))) return row;
  const node = await nodeDb.getNode(nodeId);
  return node && node.reportedBy?.kind === 'user' && node.reportedBy.userId === userId ? row : notFound(nodeId);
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

/** One proposal with its discussion, the ticket it became, and (waiting) who decides — as `viewerId` may see it (spam: editors and the proposer only). */
export async function getProposal(mapId: string, nodeId: string, viewerId: string | null = null): Promise<ProposalDetail | ProposalError> {
  const row = await proposalOnMap(mapId, nodeId);
  if ('code' in row) return row;
  const assembled = await one(mapId, row);
  const p = assembled ? asSeenBy(assembled, viewerId, await canEditMap(mapId, viewerId)) : null;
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

/**
 * The server's duplicate check for a new proposal: a near-identical title
 * from the same person within 24 h is refused (409); otherwise the best
 * plain-search match among the open tickets and proposals, if close enough,
 * is the "possible duplicate of X" flag for the deciders.
 */
async function duplicateCheck(mapId: string, userId: string, input: ProposeInput): Promise<{ flag: string | null } | ProposalError> {
  const title = input.title.trim();
  const mine = await proposalDb.recentProposalTitles(mapId, userId, new Date(Date.now() - DUPLICATE_WINDOW_MS));
  const same = mine.find((m) => nearIdenticalTitles(m.title, title));
  if (same) {
    return {
      status: 409,
      code: 'DUPLICATE_PROPOSAL',
      message: `You proposed “${same.title}” less than 24 hours ago — this one is nearly the same. +1 or comment on it instead of filing it again.`,
    };
  }
  const [best] = rankTicketCandidates(`${title}\n${input.description ?? ''}`, await openTicketCandidates(mapId));
  return { flag: best && best.score >= DUPLICATE_FLAG_SCORE ? best.candidate.nodeId : null };
}

/** File a proposal: a proposed node reported by the user, with its kind and anchor. */
export async function propose(mapId: string, userId: string, input: ProposeInput): Promise<Proposal | ProposalError> {
  const err = validateProposeInput(input);
  if (err) return bad(err);
  // Checks and the insert as one step per person: parallel requests cannot all pass the limit or the duplicate check.
  return onePerPerson(mapId, userId, () => fileProposal(mapId, userId, input));
}

async function fileProposal(mapId: string, userId: string, input: ProposeInput): Promise<Proposal | ProposalError> {
  const limited = await rateRefusal(mapId, userId, ['proposal']);
  if (limited) return limited;
  if (isJunkRequest(`${input.title}\n${input.description ?? ''}`)) return { status: 400, code: 'UNCLEAR_REQUEST', message: UNCLEAR_REQUEST };
  const dup = await duplicateCheck(mapId, userId, input);
  if ('code' in dup) return dup;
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
  const row = await proposalDb.insertProposal({ nodeId: node.id, mapId, kind: input.kind, anchor, duplicateOf: dup.flag });
  await announceCreated(mapId, userId, node);
  broadcast(mapId, { type: 'proposals:updated', nodeId: node.id });
  return one(mapId, row);
}

/** A comment on the proposal: plain text, links as written. Not on a merged or declined one. */
export async function commentOnProposal(mapId: string, nodeId: string, userId: string, text: unknown): Promise<NodeComment | ProposalError> {
  const err = validateProposalComment(text);
  if (err) return bad(err);
  return onePerPerson(mapId, userId, () => postComment(mapId, nodeId, userId, text as string));
}

/** commentOnProposal inside the person's lock (plusOne holds it already). */
async function postComment(mapId: string, nodeId: string, userId: string, text: string): Promise<NodeComment | ProposalError> {
  const row = await visibleProposal(mapId, nodeId, userId);
  if ('code' in row) return row;
  const node = await nodeDb.getNode(nodeId);
  if (!node) return notFound(nodeId);
  if (node.approval?.state === 'rejected') {
    return { status: 409, code: 'DECIDED', message: 'This proposal was decided (merged or declined) — it takes no new comments.' };
  }
  const limited = await rateRefusal(mapId, userId, ['comment']);
  if (limited) return limited;
  const created = await commentDb.createComment({ nodeId, userId, text: text.trim() });
  const [me] = await db.select({ name: users.name }).from(users).where(eq(users.id, userId));
  const comment = toNodeComment({ ...created, userName: me?.name ?? null });
  broadcast(mapId, { type: 'comment:created', nodeId, comment });
  broadcast(mapId, { type: 'proposals:updated', nodeId });
  return comment;
}

const SELF_SUPPORT: ProposalError = {
  status: 409,
  code: 'SELF_SUPPORT',
  message: 'You proposed this — your own +1 does not count. Ask others to back it.',
};
const DECIDED_SUPPORT: ProposalError = {
  status: 409,
  code: 'DECIDED',
  message: 'This proposal was decided already — it takes no new +1s.',
};

/** Why this user may not +1 this proposal node now; null = fine. A repeat +1 is fine (it changes nothing). */
async function supportRefusal(mapId: string, node: CoreNode, userId: string): Promise<ProposalError | null> {
  if (node.reportedBy?.kind === 'user' && node.reportedBy.userId === userId) return SELF_SUPPORT;
  if (node.approval?.state !== 'proposed') return DECIDED_SUPPORT;
  const already = (await proposalDb.listSupporters([node.id])).some((s) => s.userId === userId);
  return already ? null : rateRefusal(mapId, userId, ['support']);
}

/**
 * +1 (or take it back). One per user; a repeat changes nothing. Not on
 * your own proposal, not on a decided one; taking a +1 back always works.
 */
export async function supportProposal(mapId: string, nodeId: string, userId: string, support: boolean): Promise<Proposal | ProposalError> {
  return onePerPerson(mapId, userId, () => setSupport(mapId, nodeId, userId, support));
}

async function setSupport(mapId: string, nodeId: string, userId: string, support: boolean): Promise<Proposal | ProposalError> {
  const row = await visibleProposal(mapId, nodeId, userId);
  if ('code' in row) return row;
  if (support) {
    const node = await nodeDb.getNode(nodeId);
    if (!node) return notFound(nodeId);
    const refused = await supportRefusal(mapId, node, userId);
    if (refused) return refused;
    await proposalDb.addSupporters(nodeId, [userId]);
  } else await proposalDb.removeSupporter(nodeId, userId);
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
  // Copies keep their original time: a merge is the decider's act, not a new +1 or comment
  // the person made — stamped "now" it would count against their rate limit.
  const at = new Map<string, Date>();
  for (const s of await proposalDb.listSupporters([from.id])) at.set(s.userId, s.createdAt);
  if (from.reportedBy?.kind === 'user' && !at.has(from.reportedBy.userId)) at.set(from.reportedBy.userId, new Date(from.createdAt));
  const targetProposer = target.reportedBy?.kind === 'user' ? target.reportedBy.userId : null;
  await proposalDb.addSupporters(target.id, [...at.keys()].filter((u) => u !== targetProposer), at);
  if (!(await proposalDb.getProposal(target.id))) return;
  for (const c of await commentDb.listComments(from.id, { kind: 'comment' })) {
    const created = await commentDb.createComment({ nodeId: target.id, userId: c.userId, text: `(on “${from.text}”, merged here) ${c.text}`, at: c.createdAt });
    broadcast(mapId, { type: 'comment:created', nodeId: target.id, comment: toNodeComment({ ...created, userName: c.userName ?? null }) });
  }
  broadcast(mapId, { type: 'proposals:updated', nodeId: target.id });
}

/**
 * Spam leaves the map for everyone below edit (services/proposalSpam): an
 * open editor gets the updated node, every other open client — the
 * proposer too — a removal (node:deleted, what the map client drops a node
 * on). Nobody below edit is sent the node itself.
 */
async function announceSpam(mapId: string, nodeId: string, updated: unknown): Promise<void> {
  const editors = new Set<string>();
  for (const u of connectedUserIds(mapId)) if (await canEditMap(mapId, u)) editors.add(u);
  const removed = { type: 'node:deleted', nodeId, deletedIds: [nodeId] };
  broadcastPerViewer(mapId, updated, (u) => (u && editors.has(u) ? updated : removed));
}

export interface DecideOutcome {
  proposal: Proposal;
  /** The proposal node with its new stamp — for the node:updated fan-out. */
  node: CoreNode;
}

/**
 * Accept, merge into a ticket on the map, decline with a reason, or mark
 * spam (declined without a reason, hidden from everyone but editors).
 * Only while proposed.
 */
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
  // Spam carries no note: nothing public says why.
  const note = input.decision === 'merge' ? `merged into ${target!.id}` : (reason ?? undefined);
  const stamped = await writeStamp(userId, node, stamp, note);
  if ('code' in stamped) return stamped;
  // Accepted: normal work — filed where ticket intake files it, so it no longer sits among the waiting proposals.
  // Spam: tagged `proposal-spam` as a marker for editors; spam_at (below) is what hides it below edit (services/proposalSpam).
  const saved =
    input.decision === 'accept'
      ? ((await fileInInbox(mapId, userId, stamped)) ?? stamped)
      : input.decision === 'spam'
        ? ((await nodeDb.updateNode(nodeId, { tagsAppend: [PROPOSAL_SPAM_TAG] })) ?? stamped)
        : stamped;
  const mergeNote = input.decision === 'merge' ? input.note?.trim() || null : null;
  await proposalDb.setDecision(nodeId, { declineReason: reason, mergedInto: target?.id ?? null, mergeNote, spamAt: input.decision === 'spam' ? new Date() : null });

  if (target) await carryOver(mapId, node, target);
  // The fan-out of an approval decision (routes/approvals announceApproval): open clients, the Approvals list, Slack channels.
  const updated = { type: 'node:updated', nodeId, fields: input.decision === 'spam' ? ['approval', 'tags'] : ['approval'], node: saved };
  if (input.decision === 'spam') await announceSpam(mapId, nodeId, updated);
  else broadcast(mapId, updated);
  broadcast(mapId, { type: 'asks:updated', kind: 'approval', nodeId });
  // Spam is not announced in the Slack channel — it is hidden from everyone but editors.
  if (input.decision !== 'spam') void import('./slackChannel.js').then((m) => m.slackChannelDecided(saved)).catch(() => {});
  // The proposer hears once (Contributions 5/5): accepted, merged into #N, or declined with the reason.
  void import('./proposalLoop.js')
    .then((m) => m.notifyDecision(mapId, nodeId))
    .catch((e) => console.warn(`[proposals] telling the proposer of ${nodeId} about the decision failed:`, e instanceof Error ? e.message : e));
  broadcast(mapId, { type: 'proposals:updated', nodeId });
  return { proposal: await one(mapId, (await proposalDb.getProposal(nodeId)) ?? row), node: saved };
}

/**
 * Several proposals of one map at once (the Approvals page's batch, "Merge
 * all similar"): merge into one target, decline with one reason, or mark
 * spam — never accept. Each is decided on its own; what fails is listed.
 */
export async function decideProposals(mapId: string, userId: string, input: DecideProposalsInput): Promise<DecideProposalsResult | ProposalError> {
  const err = validateDecideBatchInput(input);
  if (err) return bad(err);
  const refused = await deciderRefusal(userId, mapId);
  if (refused) return refused;
  const out: DecideProposalsResult = { decided: [], failed: [] };
  for (const nodeId of [...new Set(input.nodeIds)]) {
    const r = await decideProposal(mapId, nodeId, userId, { decision: input.decision, reason: input.reason, mergedInto: input.mergedInto });
    if ('code' in r) out.failed.push({ nodeId, code: r.code, message: r.message });
    else out.decided.push(r.proposal);
  }
  return out;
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
    decided: proposals.has(n.id) && n.approval?.state !== 'proposed',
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
  return onePerPerson(mapId, userId, () => backExisting(mapId, userId, input.nodeId, comment));
}

/** plusOne inside the person's lock: the checks and the writes of one "+1 instead". */
async function backExisting(mapId: string, userId: string, nodeId: string, comment: string): Promise<ProposalPlusOneResult | ProposalError> {
  const input = { nodeId };
  const candidate = (await openTicketCandidates(mapId)).find((c) => c.nodeId === input.nodeId);
  if (!candidate) return { status: 404, code: 'NOT_FOUND', message: `No open ticket or proposal ${input.nodeId} on this map` };
  // A proposal: not your own, not a decided one — refused before anything is written.
  const already = (await proposalDb.listSupporters([candidate.nodeId])).some((s) => s.userId === userId);
  if (candidate.isProposal) {
    const node = await nodeDb.getNode(candidate.nodeId);
    if (!node) return notFound(candidate.nodeId);
    const refused = await supportRefusal(mapId, node, userId);
    if (refused) return refused;
  } else if (!already) {
    const limited = await rateRefusal(mapId, userId, ['support']);
    if (limited) return limited;
  }
  // "+1 with comment" sent again: the same words from the same person are not posted twice.
  const repeat = !!comment && (await proposalDb.hasSameComment(candidate.nodeId, userId, comment));
  if (comment && !repeat) {
    const limited = await rateRefusal(mapId, userId, ['comment']);
    if (limited) return limited;
  }
  if (comment && !candidate.isProposal && !permDb.hasPermission(await permDb.getPermission(mapId, userId), 'edit')) {
    return {
      status: 403,
      code: 'COMMENT_NEEDS_EDIT',
      message: 'A ticket of the plan takes a +1 only — comments go on proposals. Nothing was recorded; send the +1 without the comment.',
    };
  }
  await proposalDb.addSupporters(candidate.nodeId, [userId]);
  let commented = false;
  if (comment && !repeat) {
    if (candidate.isProposal) {
      const posted = await postComment(mapId, candidate.nodeId, userId, comment);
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
