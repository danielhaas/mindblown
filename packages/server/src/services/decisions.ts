/**
 * The wiki's Decisions page (Onboarding 4/6; rules in core decisions.ts).
 * Collected on every read from where the decisions already live — nothing
 * is stored for it:
 *
 *   proposals   — decided ones (accepted / merged / declined with the reason)
 *   node lines  — «Decision (name, date): …» at the top of a node, written
 *                 by answerAsk and the lint fixes (older «Entscheid (…)» too)
 *   asks        — answered asks still kept (14 days), folded into their
 *                 node's line; one without a node line is an entry of its own
 *   doc changes — reverted ones, with the reason given on revert
 *
 * A reader (below edit, Onboarding 2/6) gets nothing about a page hidden
 * from readers, and no answered ask that isn't on a ticket of the map.
 */
import { inArray } from 'drizzle-orm';
import {
  isDerivedAsk,
  matchingDecisions,
  mergeAskDecisions,
  nodeDecisionEntries,
  proposalDecisionEntry,
  proseMirrorToPlainText,
  revertDecisionEntry,
  sortDecisions,
  ticketRef,
  visibleDecisions,
  type AnsweredAsk,
  type DecisionEntry,
} from '@mindblown/core';
import { db } from '../db/connection.js';
import { users } from '../db/schema.js';
import * as asksDb from '../db/asks.js';
import * as docChangesDb from '../db/docChanges.js';
import * as fleetDb from '../db/fleets.js';
import * as mapDb from '../db/maps.js';
import { listProposals } from './proposals.js';
import { isReader } from './readerVisibility.js';
import { hiddenReasons, readerGateForMap } from './repoDocs.js';

/** A description worth parsing: it names a decision somewhere. */
const HAS_LINE = /(?:Decision|Entscheid)\s*\(/i;

async function names(ids: Array<string | null | undefined>): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((x): x is string => !!x))];
  if (unique.length === 0) return new Map();
  const rows = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, unique));
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** Every decision on the map, unfiltered, newest first. */
export async function collectDecisions(mapId: string): Promise<DecisionEntry[]> {
  const fleetId = await fleetDb.getMapFleetId(mapId).catch(() => null);
  const [proposals, data, answered, changes] = await Promise.all([
    listProposals(mapId),
    mapDb.getMap(mapId),
    fleetId ? asksDb.listAsks({ fleetId, mapId }, { status: 'answered' }) : Promise.resolve([]),
    docChangesDb.listDocChanges(mapId, { statuses: ['merged'], limit: 500 }),
  ]);
  const reverted = changes.filter((c) => c.revertPr);
  const who = await names([...proposals.map((p) => p.approval?.by), ...reverted.map((c) => c.revertedBy)]);

  const fromProposals = proposals.flatMap((p) => {
    const e = proposalDecisionEntry(p, p.approval?.by ? (who.get(p.approval.by) ?? null) : null);
    return e ? [e] : [];
  });

  const proposalIds = new Set(proposals.map((p) => p.nodeId));
  const nodes = data?.nodes ?? [];
  const live = new Set(nodes.map((n) => n.id));
  const fromNodes = nodes.flatMap((n) => {
    if (proposalIds.has(n.id)) return [];
    const text = proseMirrorToPlainText(n.description);
    if (!HAS_LINE.test(text)) return [];
    return nodeDecisionEntries({ id: n.id, title: n.text, text, updatedAt: n.updatedAt, ticket: ticketRef(n.externalLinks) });
  });

  const asks: AnsweredAsk[] = answered.flatMap((r) => {
    const decision = (r.answer?.decision ?? '').trim();
    if (r.answer?.action !== 'answered' || !decision) return [];
    const a = r.ask;
    const nodeId = a.unblocks?.node_id && live.has(a.unblocks.node_id) ? a.unblocks.node_id : null;
    return [
      {
        askId: a.id,
        title: (a.title ?? '').trim() || a.unblocks?.node_title || a.question,
        decision,
        by: r.answeredBy,
        at: r.answeredAt ?? r.pushedAt,
        nodeId,
        ticket: a.ticket != null && a.url && !isDerivedAsk(a) ? { ref: `#${a.ticket}`, url: a.url } : null,
        docPath: a.doc_path ?? null,
      },
    ];
  });

  const fromReverts = reverted.map((c) =>
    revertDecisionEntry({
      id: c.id,
      path: c.path,
      heading: c.heading,
      fixedParagraph: c.replaced !== null,
      created: c.created,
      reason: c.revertReason ?? null,
      by: c.revertedBy ? (who.get(c.revertedBy) ?? null) : null,
      at: c.revertedAt ?? c.mergedAt ?? c.createdAt,
      revertPr: c.revertPr!,
    }),
  );

  return sortDecisions([...fromProposals, ...mergeAskDecisions(fromNodes, asks), ...fromReverts]);
}

/**
 * The decisions `viewer` may see (null = not signed in: a reader). For a
 * reader, a page counts as hidden by the same gate the wiki uses — path
 * rules, and the scan of its text when the repo can be read. `collected`:
 * collectDecisions(mapId) read once for several viewers (the weekly message).
 */
export async function listDecisions(mapId: string, viewer: string | null, collected?: DecisionEntry[]): Promise<DecisionEntry[]> {
  const all = collected ?? (await collectDecisions(mapId));
  const reader = viewer ? await isReader(mapId, viewer) : true;
  if (!reader) return all;
  const paths = [...new Set(all.flatMap((e) => (e.docPath ? [e.docPath] : [])))];
  const hidden = new Set<string>();
  if (paths.length > 0) {
    const gate = await readerGateForMap(mapId, viewer);
    (await hiddenReasons(gate, paths)).forEach((why, i) => why && hidden.add(paths[i]));
  }
  return visibleDecisions(all, true, hidden);
}

/** The earlier decisions a new suggestion runs into ("what already exists"), as this viewer may see them. */
export async function decisionsForSuggestion(
  mapId: string,
  viewer: string,
  text: string,
  anchor: { docPath: string; quote: string } | null,
): Promise<DecisionEntry[]> {
  return matchingDecisions(await listDecisions(mapId, viewer), text, anchor);
}
