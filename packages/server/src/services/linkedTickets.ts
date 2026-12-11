/**
 * The map's other tickets a ticket refers to as `#N` (#844) — context for
 * the AI reads that judge a ticket or a question about it: the approval
 * read (approvalReview.ts) and the "still relevant?" check of an open
 * question (askObsoleteCheck.ts). A point another ticket answers is not
 * an open question.
 *
 * `#N` resolves in the ticket's own repo (its forge link) to a node of
 * the same map linked to that issue. The text is the reporter's like any
 * ticket text: callers fence it as data.
 */
import { createHash } from 'node:crypto';
import { isForgeLink, proseMirrorToPlainText } from '@mindblown/core';
import type { Node as CoreNode } from '@mindblown/core';
import * as nodeDb from '../db/nodes.js';

export interface LinkedTicket {
  /** As the text names it: `#1222`. */
  ref: string;
  title: string;
  /** Plain text, cut at LINKED_TEXT_CAP. */
  description: string;
}

/** Other tickets one read takes in. */
export const MAX_LINKED_TICKETS = 3;
/** Characters of each linked ticket's description a read gets. */
export const LINKED_TEXT_CAP = 2000;
/** `#N` mentions looked up at all — a pasted changelog must not cost a query per number. */
export const MAX_REFS_LOOKED_UP = 10;

/** `#N` mentions in text, first-seen order, no repeats. Not `owner/repo#N`, `&#N;`, `abc#N` or `##N`. */
export function ticketRefs(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/(?<![\w/&#])#(\d{1,7})\b/g)) {
    const n = Number(m[1]);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * The tickets `node`'s title and description mention, plus those in
 * `extraText` (a person's note), in that order — up to MAX_LINKED_TICKETS.
 * None when the node has no forge issue (no repo to resolve `#N` in).
 */
export async function linkedTickets(node: CoreNode, extraText = ''): Promise<LinkedTicket[]> {
  const own = (node.externalLinks ?? []).find((l) => isForgeLink(l) && !l.isPullRequest)?.externalId;
  if (!own || !own.includes('#')) return [];
  const repo = own.slice(0, own.lastIndexOf('#'));
  const text = `${node.text}\n${proseMirrorToPlainText(node.description) ?? ''}\n${extraText}`;
  const refs = ticketRefs(text)
    .map((n) => ({ n, externalId: `${repo}#${n}` }))
    .filter((r) => r.externalId !== own)
    .slice(0, MAX_REFS_LOOKED_UP);
  if (refs.length === 0) return [];
  const hits = await nodeDb.findMapNodesLinkingIssues(node.mapId, refs.map((r) => r.externalId), node.id);
  const out: LinkedTicket[] = [];
  for (const r of refs) {
    const other = hits.get(r.externalId);
    if (!other) continue;
    out.push({ ref: `#${r.n}`, title: other.text, description: (proseMirrorToPlainText(other.description as CoreNode['description']) ?? '').slice(0, LINKED_TEXT_CAP) });
    if (out.length === MAX_LINKED_TICKETS) break;
  }
  return out;
}

/** A hash of what the linked tickets say; null when there are none (so a check made before #844 still matches). */
export function linkedTicketsHash(linked: LinkedTicket[]): string | null {
  if (linked.length === 0) return null;
  return createHash('sha256').update(JSON.stringify(linked)).digest('hex').slice(0, 32);
}

/** The blocks a prompt shows them in. `fence` neutralises tags in the (untrusted) text. */
export function linkedTicketBlocks(linked: LinkedTicket[], fence: (s: string) => string): string[] {
  const lines: string[] = [];
  for (const l of linked) {
    lines.push('', `<linked-ticket ref="${l.ref}">`, `Title: ${fence(l.title)}`, '', fence(l.description.trim() || '(no description)'), '</linked-ticket>');
  }
  return lines;
}
