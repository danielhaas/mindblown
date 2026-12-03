/**
 * Spam proposals out of every node read below edit (abuse controls,
 * services/proposals). An editor's "spam" sets node_proposals.spam_at;
 * that — never a tag alone, a GitHub `spam` label mirrors into tags —
 * decides what is hidden. Editors see everything; everyone else, the
 * proposer included, gets the node reads without it. (The proposals list
 * itself shows the proposer a plain "declined": services/proposals asSeenBy.)
 *
 * Used by: GET /api/maps/:id, /nodes/:nodeId, /board-summary,
 * /export.md, /schedule, /api/ai/search, and the chat backend's
 * getMap / exportMarkdown. The MCP server reads through those routes.
 */
import { PROPOSAL_SPAM_TAG, PROPOSAL_TAG } from '@mindblown/core';
import * as permDb from '../db/permissions.js';
import * as proposalDb from '../db/proposals.js';

/**
 * Could this node be a spam proposal? Proposals carry the `proposal` tag
 * and spam ones `proposal-spam` too — only then is the table asked, so a
 * map without proposals costs no query.
 */
const mayBeSpam = (n: { tags?: string[] }) => !!n.tags && (n.tags.includes(PROPOSAL_TAG) || n.tags.includes(PROPOSAL_SPAM_TAG));

/** The spam proposal nodes of the map this viewer may not see — none for an editor. */
export async function hiddenSpamIds(mapId: string, viewerId: string | null | undefined): Promise<Set<string>> {
  const spam = await proposalDb.spamProposalIds(mapId);
  if (spam.size === 0) return spam;
  if (viewerId && permDb.hasPermission(await permDb.getPermission(mapId, viewerId), 'edit')) return new Set();
  return spam;
}

/** `nodes` without the spam proposals this viewer may not see. */
export async function withoutHiddenSpam<T extends { id: string; tags?: string[] }>(
  mapId: string,
  viewerId: string | null | undefined,
  nodes: T[],
): Promise<T[]> {
  if (!nodes.some(mayBeSpam)) return nodes;
  const hidden = await hiddenSpamIds(mapId, viewerId);
  return hidden.size === 0 ? nodes : nodes.filter((n) => !hidden.has(n.id));
}

/** May this viewer see this node? False only for a spam proposal below edit. */
export async function spamVisibleTo(mapId: string, viewerId: string | null | undefined, node: { id: string; tags?: string[] }): Promise<boolean> {
  return (await withoutHiddenSpam(mapId, viewerId, [node])).length === 1;
}

/** A map read (mapDb.getMap) as this viewer may see it. */
export async function visibleMapData<T extends { map: { id: string }; nodes: Array<{ id: string; tags?: string[] }> }>(
  data: T,
  viewerId: string | null | undefined,
): Promise<T> {
  const nodes = await withoutHiddenSpam(data.map.id, viewerId, data.nodes);
  return nodes === data.nodes ? data : { ...data, nodes };
}
