/**
 * "Correct…" on a review step (Delegate 3/3, core review.ts): the reviewer's
 * text becomes a ticket under the step, tagged `correction`. They are its
 * reporter, which is also who the idea is credited to (`reportedBy`), so it
 * shows under "Your ideas". The map's trust policy stamps the approval, as
 * on any new ticket (nodeDb.createNode). The step stays open and waits for it.
 */
import { correctionTicket, REVIEW_CORRECTION_TAG, userReporter, type AskWrite } from '@mindblown/core';
import { scheduleEmbedNode } from '../ai/embeddings.js';
import { recordEvent } from '../db/events.js';
import * as nodeDb from '../db/nodes.js';
import { broadcast } from '../ws.js';

/** Files the ticket. Never throws: a failure is on the write, as for every answer. */
export async function fileCorrection(mapId: string, stepId: string, text: string, who: { userId: string | null; by: string }): Promise<AskWrite> {
  const w: AskWrite = { kind: 'mb-put', target: stepId.slice(0, 8), detail: 'correction ticket', done: false };
  try {
    const step = await nodeDb.getNode(stepId);
    if (!step || step.mapId !== mapId) throw new Error('node not found on this map');
    const node = await nodeDb.createNode({
      mapId,
      parentId: stepId,
      ...correctionTicket(step, text, who.by),
      tags: [REVIEW_CORRECTION_TAG],
      priority: step.priority ?? undefined,
      createdBy: who.userId ?? step.createdBy,
      reportedBy: userReporter(who.userId),
    });
    w.done = true;
    w.target = node.id.slice(0, 8);
    w.detail = `ticket "${node.text}"${node.approval?.state === 'proposed' ? ' — waits for approval' : ''}`;
    broadcast(mapId, { type: 'node:created', node });
    scheduleEmbedNode(node.id);
    await recordEvent({
      mapId,
      nodeId: node.id,
      userId: who.userId,
      eventType: 'node.created',
      newValue: { parentId: node.parentId, text: node.text, effortEstimate: null, priority: node.priority ?? null, versionId: node.versionId ?? null },
    }).catch(() => {});
  } catch (err) {
    w.error = err instanceof Error ? err.message : String(err);
  }
  return w;
}
