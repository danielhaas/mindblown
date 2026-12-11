/**
 * Parked triage nodes (#599, #842): an open issue the model skipped or
 * was unsure about sits as a node under the Inbox. Shared by ingest and
 * by the re-triage paths (reopen, reclassify), kept apart from
 * githubIngest so those routes' tests can mock ingest wholesale.
 */
import * as nodeDb from '../db/nodes.js';
import type { TriageDecision } from './triage.js';

/**
 * The label a parked node's issue gets. A parked skip is not skipped —
 * writing `triage:skipped` would tell the reporter otherwise — so it
 * labels like an uncertain call (clears both labels).
 */
export function parkedLabelDecision(decision: TriageDecision['decision']): TriageDecision['decision'] {
  return decision === 'skip' ? 'uncertain' : decision;
}

/**
 * Whether a re-triage (reopen, reclassify) that lands on a non-place
 * decision keeps the row's node (#842). An open issue is never left
 * node-less, so its live node stays linked — detaching it would list
 * the issue as "not in MindBlown" while its node sits on the map.
 * A closed issue, or a node that is gone, is detached as before
 * (mindblown#99 fix 4).
 */
export async function keepsLinkedNode(
  decision: TriageDecision['decision'],
  issueState: string,
  placedNodeId: string | null,
): Promise<boolean> {
  if (decision === 'place' || issueState !== 'open' || placedNodeId == null) return false;
  return (await nodeDb.getNode(placedNodeId)) != null;
}
