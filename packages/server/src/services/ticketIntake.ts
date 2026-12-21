/**
 * Ticket intake — the create step (#387; POST /api/ai/intake/accept, the
 * TicketIntakeModal, and My page's "I have an idea", services/myPageIdea).
 *
 * One path for a ticket someone files in words: the wrong-map check (a
 * draft naming another map's repo is still created, held from the fleet),
 * the reporter (the approval stamp follows from it and the map's trust
 * policy, db/nodes createNode), the broadcast, the embedding and the
 * change-history row.
 */
import { userReporter, type Node as CoreNode, type MisfiledRepo } from '@mindblown/core';
import * as nodeDb from '../db/nodes.js';
import * as events from '../db/events.js';
import { broadcast } from '../ws.js';
import { scheduleEmbedNode } from '../ai/embeddings.js';
import { detectMisfiled, withMisfiledHold } from './misfiled.js';

export interface IntakeNodeInput {
  mapId: string;
  parentId: string;
  title: string;
  description?: string;
  /** The person filing it: creator and reporter. */
  userId: string;
  priority?: 'P0' | 'P1' | 'P2' | 'P3';
  /** undefined = the map's default (the active version in the gate); null = no version. */
  versionId?: string | null;
  phaseId?: string;
  tags?: string[];
  effortEstimate?: number;
  /** Later: parked, never pulled by the fleet until the owner picks it up. */
  parked?: boolean;
  /** Written into the change-history row ("ticket_intake", "my_page_idea"). */
  source?: string;
}

export interface IntakeNodeResult {
  node: CoreNode;
  misfiled: MisfiledRepo | null;
  versionDefault: ReturnType<typeof nodeDb.versionDefaultOf>;
}

export async function createIntakeNode(input: IntakeNodeInput): Promise<IntakeNodeResult> {
  const misfiled = await detectMisfiled({ text: input.title, description: input.description ?? '' }, input.mapId, input.userId).catch(() => null);
  const node = await nodeDb.createNode({
    mapId: input.mapId,
    parentId: input.parentId,
    text: input.title.trim(),
    createdBy: input.userId,
    // The user who accepted the intake draft (#490).
    reportedBy: userReporter(input.userId),
    description: input.description || undefined,
    priority: input.priority,
    versionId: input.versionId,
    phaseId: input.phaseId,
    tags: misfiled ? withMisfiledHold(input.tags) : input.tags,
    effortEstimate: input.effortEstimate,
    ...(input.parked ? { parked: true } : {}),
  });
  // The gate default ("added to V1"), read before the caller replaces node.
  const versionDefault = nodeDb.versionDefaultOf(node);
  broadcast(input.mapId, { type: 'node:created', node });
  scheduleEmbedNode(node.id);
  // Same change-history row the REST create writes (the lint sync pack
  // flags nodes without one).
  events
    .recordEvent({
      mapId: input.mapId,
      nodeId: node.id,
      userId: input.userId,
      eventType: 'node.created',
      newValue: {
        parentId: node.parentId,
        text: node.text,
        effortEstimate: node.effortEstimate ?? null,
        priority: node.priority ?? null,
        ...(input.parked ? { parked: true, versionId: node.versionId ?? null } : {}),
        source: input.source ?? 'ticket_intake',
      },
    })
    .catch(() => {});
  return { node, misfiled, versionDefault };
}
