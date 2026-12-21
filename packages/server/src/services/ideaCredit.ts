/**
 * My page 3/7 — credit existing ideas to the person they came from.
 *
 *   creditDenied     the gate: the map's owner/admins only (never an agent),
 *                    and the person credited must be a person on the map
 *   creditNode       rewrite one node's reporter + a "credited to X" entry
 *                    in the change history
 *   creditIdeas      the owner's confirmed list, in one go
 *   proposeIdeaCredits  the AI pass (ai/ideaCredit.ts) under the map's AI
 *                    policy: which nodes look like this person's ideas, a
 *                    one-line reason each. Writes nothing.
 *
 * `reportedBy` stays out of the generic node update (db updateNode) on
 * purpose: only this module writes it after creation.
 */
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Node as CoreNode, IdeaCreditProposal, IdeaCreditProposals, IdeaCreditResult, NodeReporter } from '@mindblown/core';
import { db } from '../db/connection.js';
import { comments, nodes, users } from '../db/schema.js';
import * as nodeDb from '../db/nodes.js';
import * as mapDb from '../db/maps.js';
import * as permDb from '../db/permissions.js';
import * as peopleDb from '../db/people.js';
import * as events from '../db/events.js';
import { isFleetUser } from '../db/fleets.js';
import { broadcast } from '../ws.js';
import { readAttachmentText } from '../lib/attachmentText.js';
import { resolveProviderForMap } from '../ai/policy.js';
import { withProviderFallback } from '../ai/providers/fallback.js';
import type { ChatProvider } from '../ai/providers/types.js';
import {
  CREDIT_PASS_DOC_EXCERPT_CHARS,
  CREDIT_PASS_MAX_DOC_EXCERPTS,
  CREDIT_PASS_MAX_NODES,
  creditPassSystemPrompt,
  creditPassUserPrompt,
  parseCreditPassReply,
  type CreditPassDoc,
  type CreditPassNode,
} from '../ai/ideaCredit.js';

export interface CreditDenied {
  status: 400 | 401 | 403;
  code: string;
  message: string;
}

/** Most nodes one confirm writes. */
export const CREDIT_MAX_NODES = 500;

/**
 * Why `callerId` may not credit nodes on this map to `target` — or null
 * when they may. Agents (fleet users) and anyone below admin are refused.
 */
export async function creditDenied(mapId: string, callerId: string | null | undefined, target: unknown): Promise<CreditDenied | null> {
  if (!callerId) return { status: 401, code: 'UNAUTHORIZED', message: 'Not authenticated' };
  if (await isFleetUser(callerId)) {
    return { status: 403, code: 'FORBIDDEN', message: 'An agent cannot change who an idea came from — the map owner does' };
  }
  if (!permDb.hasPermission(await permDb.getPermission(mapId, callerId), 'admin')) {
    return { status: 403, code: 'FORBIDDEN', message: "Only the map's owner or admins can change who an idea came from" };
  }
  if (typeof target !== 'string' || !target.trim()) {
    return { status: 400, code: 'VALIDATION_ERROR', message: 'reportedBy must be the user id of a person on the map' };
  }
  if (await isFleetUser(target)) {
    return { status: 400, code: 'FLEET_USER', message: 'A fleet is not a person — ideas are credited to people' };
  }
  if (!(await permDb.getPermission(mapId, target))) {
    return { status: 400, code: 'NOT_ON_MAP', message: 'That person has no access to this map — share the map with them first' };
  }
  return null;
}

async function userNames(ids: string[]): Promise<Map<string, { name: string; fleet: boolean }>> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return new Map();
  const rows = await db.select({ id: users.id, name: users.name, kind: users.kind }).from(users).where(inArray(users.id, unique));
  return new Map(rows.map((r) => [r.id, { name: r.name, fleet: r.kind === 'fleet' }]));
}

function reporterLabel(r: NodeReporter | null, names: Map<string, { name: string }>): string | null {
  if (!r) return null;
  if (r.kind === 'forge') return `${r.provider} @${r.login}`;
  return names.get(r.userId)?.name ?? 'someone';
}

/**
 * Credit one node to `target` (the caller passed creditDenied). Records
 * the change as `node.field_changed` / `reportedBy` with "credited to X".
 * Returns the node (unchanged when it already was theirs), or null when it
 * is not on the map.
 */
export async function creditNode(
  mapId: string,
  nodeId: string,
  target: string,
  callerId: string,
  opts: { broadcast?: boolean; targetName?: string } = {},
): Promise<CoreNode | null> {
  const before = await nodeDb.getNode(nodeId);
  if (!before || before.mapId !== mapId) return null;
  if (before.reportedBy?.kind === 'user' && before.reportedBy.userId === target) return before;
  const reporter: NodeReporter = { kind: 'user', userId: target };
  const updated = await nodeDb.setReportedBy(nodeId, reporter);
  if (!updated) return null;
  const name = opts.targetName ?? (await userNames([target])).get(target)?.name ?? 'someone';
  await events.recordEvent({
    mapId,
    nodeId,
    userId: callerId,
    eventType: 'node.field_changed',
    fieldName: 'reportedBy',
    oldValue: before.reportedBy,
    newValue: { ...reporter, name, note: `credited to ${name}` },
  });
  if (opts.broadcast !== false) broadcast(mapId, { type: 'node:updated', nodeId, fields: ['reportedBy'], node: updated });
  return updated;
}

/** The owner's confirmed proposals, in one go. */
export async function creditIdeas(mapId: string, callerId: string | null | undefined, target: unknown, nodeIds: unknown): Promise<IdeaCreditResult | CreditDenied> {
  const denied = await creditDenied(mapId, callerId, target);
  if (denied) return denied;
  if (!Array.isArray(nodeIds) || nodeIds.length === 0 || nodeIds.length > CREDIT_MAX_NODES || !nodeIds.every((id) => typeof id === 'string' && id)) {
    return { status: 400, code: 'VALIDATION_ERROR', message: `nodeIds must be 1–${CREDIT_MAX_NODES} node ids` };
  }
  const userId = target as string;
  const name = (await userNames([userId])).get(userId)?.name ?? 'someone';
  const credited: string[] = [];
  const notFound: string[] = [];
  for (const id of [...new Set(nodeIds as string[])]) {
    const n = await creditNode(mapId, id, userId, callerId!, { targetName: name });
    (n ? credited : notFound).push(id);
  }
  return { userId, name, credited, notFound };
}

/** Attachments added by an agent are its own output (a report, a screenshot), not an outside document. */
function externalAttachments(n: CoreNode, fleetIds: ReadonlySet<string>) {
  return (n.attachments ?? []).filter((a) => !(a.addedBy && fleetIds.has(a.addedBy)));
}

function plainDescription(d: unknown): string {
  if (typeof d === 'string') return d;
  if (d == null) return '';
  // Rich text (tiptap JSON): the text leaves, in order.
  const out: string[] = [];
  const walk = (x: unknown) => {
    if (!x || typeof x !== 'object') return;
    const o = x as { text?: unknown; content?: unknown };
    if (typeof o.text === 'string') out.push(o.text);
    if (Array.isArray(o.content)) o.content.forEach(walk);
  };
  walk(d);
  return out.join(' ');
}

export interface ProposeDeps {
  resolveProvider?: (mapId: string) => Promise<ChatProvider>;
  readText?: typeof readAttachmentText;
}

/**
 * The AI pass: which nodes look like `target`'s ideas. Same gate as a
 * write (it is the owner's tool), the map's AI policy decides the model
 * (AiPolicyError when it forbids one). Nodes already credited to them are
 * left out. When they are the external-docs source, a node that carries
 * an outside document is always proposed, the document named.
 */
export async function proposeIdeaCredits(
  mapId: string,
  callerId: string | null | undefined,
  target: unknown,
  deps: ProposeDeps = {},
): Promise<IdeaCreditProposals | CreditDenied> {
  const denied = await creditDenied(mapId, callerId, target);
  if (denied) return denied;
  const userId = target as string;
  const detail = await mapDb.getMap(mapId);
  if (!detail) return { status: 400, code: 'MAP_NOT_FOUND', message: 'Map not found' };

  const [members, profiles] = await Promise.all([peopleDb.listPeople(mapId), peopleDb.listProfiles(mapId)]);
  const member = members.find((m) => m.userId === userId);
  const profile = profiles.find((p) => p.userId === userId);
  const externalDocsSource = (await permDb.getExternalDocsSource(mapId)) === userId;

  const live = detail.nodes.filter((n) => !n.deletedAt);
  const scanned = live.slice(0, CREDIT_PASS_MAX_NODES);
  const ids = scanned.map((n) => n.id);

  // Comments and change history for the scanned nodes.
  const commentRows = ids.length
    ? await db
        .select({ nodeId: comments.nodeId, userId: comments.userId, text: comments.text })
        .from(comments)
        .innerJoin(nodes, eq(nodes.id, comments.nodeId))
        .where(and(eq(nodes.mapId, mapId), eq(comments.kind, 'comment')))
        .orderBy(asc(comments.createdAt))
    : [];
  const history = await events.listEvents({ mapId, eventType: 'node.field_changed', limit: 2000 });

  const reporterIds = scanned.flatMap((n) => (n.reportedBy?.kind === 'user' ? [n.reportedBy.userId] : []));
  const attachmentBy = scanned.flatMap((n) => (n.attachments ?? []).map((a) => a.addedBy ?? ''));
  const names = await userNames([
    userId,
    ...scanned.map((n) => n.createdBy),
    ...reporterIds,
    ...commentRows.map((c) => c.userId),
    ...history.map((e) => e.userId ?? ''),
    ...attachmentBy,
  ]);
  const fleetIds = new Set([...names].filter(([, v]) => v.fleet).map(([k]) => k));
  const nameOf = (id: string | null | undefined) => {
    if (!id) return null;
    const u = names.get(id);
    return u ? (u.fleet ? `agent ${u.name}` : u.name) : null;
  };
  const personName = names.get(userId)?.name ?? member?.name ?? 'this person';

  // Refs: short ids the model answers with.
  const refOf = new Map(scanned.map((n, i) => [n.id, `n${i + 1}`]));
  const byId = new Map(live.map((n) => [n.id, n]));

  const docs: CreditPassDoc[] = [];
  const docsOn = new Map<string, Array<{ ref: string; title: string }>>();
  const read = deps.readText ?? readAttachmentText;
  for (const n of scanned) {
    for (const a of externalAttachments(n, fleetIds)) {
      const ref = `D${docs.length + 1}`;
      let excerpt: string | null = null;
      if (a.kind === 'file' && docs.filter((d) => d.excerpt).length < CREDIT_PASS_MAX_DOC_EXCERPTS) {
        try {
          const t = await read(a, { limit: CREDIT_PASS_DOC_EXCERPT_CHARS });
          if (t.readable) excerpt = t.text;
        } catch {
          // An unreadable file is listed by title only.
        }
      }
      docs.push({ ref, title: a.title, kind: a.kind, onNodeRef: refOf.get(n.id)!, excerpt });
      docsOn.set(n.id, [...(docsOn.get(n.id) ?? []), { ref, title: a.title }]);
    }
  }

  const commentsByNode = new Map<string, Array<{ by: string; text: string }>>();
  for (const c of commentRows) {
    if (!refOf.has(c.nodeId)) continue;
    commentsByNode.set(c.nodeId, [...(commentsByNode.get(c.nodeId) ?? []), { by: nameOf(c.userId) ?? 'someone', text: c.text }]);
  }
  const editorsByNode = new Map<string, Set<string>>();
  for (const e of history) {
    const who = nameOf(e.userId);
    if (!e.nodeId || !who) continue;
    editorsByNode.set(e.nodeId, (editorsByNode.get(e.nodeId) ?? new Set()).add(who));
  }

  const passNodes: CreditPassNode[] = scanned.map((n) => {
    const underDocRefs: string[] = [];
    for (let p = n.parentId ? byId.get(n.parentId) : undefined, guard = 0; p && guard < 50; p = p.parentId ? byId.get(p.parentId) : undefined, guard++) {
      for (const d of docsOn.get(p.id) ?? []) underDocRefs.push(d.ref);
    }
    return {
      ref: refOf.get(n.id)!,
      parentRef: n.parentId ? (refOf.get(n.parentId) ?? null) : null,
      text: n.text,
      description: plainDescription(n.description),
      createdBy: nameOf(n.createdBy),
      reporter: reporterLabel(n.reportedBy, names),
      editedBy: [...(editorsByNode.get(n.id) ?? [])],
      comments: commentsByNode.get(n.id) ?? [],
      docRefs: (docsOn.get(n.id) ?? []).map((d) => d.ref),
      underDocRefs,
    };
  });

  const person = {
    name: personName,
    role: member?.roleLabel ?? null,
    knowsAbout: profile?.knowsAbout ?? null,
    ideaGiver: member?.ideaGiver === true,
    externalDocsSource,
  };
  const resolve = deps.resolveProvider ?? resolveProviderForMap;
  const raw = await withProviderFallback(
    () => resolve(mapId),
    (provider) =>
      provider.complete({
        systemPrompt: creditPassSystemPrompt(person),
        parts: [{ text: creditPassUserPrompt({ mapName: detail.map.name, person, nodes: passNodes, docs }) }],
        format: 'json',
        temperature: 0.1,
        maxTokens: 4096,
      }),
  );
  const idOfRef = new Map([...refOf].map(([id, ref]) => [ref, id]));
  const picked = parseCreditPassReply(raw, new Set(idOfRef.keys()));

  const alreadyTheirs = (n: CoreNode) => n.reportedBy?.kind === 'user' && n.reportedBy.userId === userId;
  const proposals: IdeaCreditProposal[] = [];
  const proposed = new Set<string>();
  const add = (n: CoreNode, reason: string) => {
    if (proposed.has(n.id) || alreadyTheirs(n)) return;
    proposed.add(n.id);
    proposals.push({ nodeId: n.id, text: n.text, reason, currentReporter: reporterLabel(n.reportedBy, names) });
  };
  for (const p of picked) add(byId.get(idOfRef.get(p.ref)!)!, p.reason);
  // The external-docs source: a node carrying an outside document came from them, whatever the model said.
  if (externalDocsSource) {
    for (const n of scanned) {
      const d = docsOn.get(n.id);
      if (d?.length) add(n, `from the attached document "${d[0].title}"`);
    }
  }
  return { userId, name: personName, proposals, scanned: scanned.length, truncated: live.length > scanned.length };
}
