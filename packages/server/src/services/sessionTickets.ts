/**
 * "For a session (N)": the open tickets whose work only a session can do
 * (flag_blocker's kind `session`) — tagged `session` with the work on top
 * of the description. A ticket a session tagged for itself (core
 * SESSION_HOLD_TAG) has no such line and is not listed; one in a parked
 * branch is "later".
 */
import { askParkedIds, buildIsDonePredicate, isSessionHeld, SESSION_HOLD_TAG, sessionStepOf, type SessionTicket } from '@mindblown/core';
import * as mapDb from '../db/maps.js';
import * as nodeDb from '../db/nodes.js';

export async function sessionTickets(mapIds: string[]): Promise<SessionTicket[]> {
  const out: SessionTicket[] = [];
  for (const mapId of mapIds) {
    // Most maps have none: the whole map is read only when one is tagged.
    if ((await nodeDb.listTicketsByTag(mapId, SESSION_HOLD_TAG)).length === 0) continue;
    const data = await mapDb.getMap(mapId);
    if (!data || data.map.archivedAt) continue;
    const isDone = buildIsDonePredicate(data.map.statusWorkflow ?? []);
    const parked = askParkedIds(data.nodes);
    for (const n of data.nodes) {
      if (!isSessionHeld(n) || isDone(n.status) || parked.has(n.id)) continue;
      const step = sessionStepOf(n.description);
      if (step) out.push({ mapId, nodeId: n.id, title: n.text, step, claimedBy: n.claimedBySession ?? null });
    }
  }
  return out;
}
