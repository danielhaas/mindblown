/** Rows of step_drafts — the AI's draft of a step's "Your step" / "Done means" (services/stepDrafts.ts). */
import { inArray } from 'drizzle-orm';
import type { StepDraft } from '@mindblown/core';
import { db } from './connection.js';
import { stepDrafts } from './schema.js';

export interface StoredStepDraft extends StepDraft {
  nodeId: string;
  textHash: string;
  provider: string | null;
}

export async function listStepDrafts(nodeIds: string[]): Promise<StoredStepDraft[]> {
  if (nodeIds.length === 0) return [];
  const rows = await db.select().from(stepDrafts).where(inArray(stepDrafts.nodeId, nodeIds));
  return rows.map(({ createdAt: _at, ...r }) => r);
}

/** One row per node: a new draft replaces the old one. */
export async function saveStepDraft(row: StoredStepDraft): Promise<void> {
  const values = { ...row, createdAt: new Date() };
  const { nodeId: _id, ...set } = values;
  await db.insert(stepDrafts).values(values).onConflictDoUpdate({ target: stepDrafts.nodeId, set });
}
