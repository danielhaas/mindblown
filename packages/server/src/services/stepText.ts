/**
 * Correct a to-do in place (Questions 11): the person's "Your step" and "Done
 * means" become the node's "Next step (a person): …" / "Done means: …" lines.
 * The description is a new one then, so the AI's draft no longer applies.
 */
import { buildAskStep, DONE_MEANS_MAX, dispatchSkipTag, nextStepOf, setStepLines, STEP_TEXT_MAX, stepAskNodeId, stepLineText, type AskStep } from '@mindblown/core';
import * as nodeDb from '../db/nodes.js';
import { recordFieldChanges } from '../db/events.js';
import { broadcast } from '../ws.js';
import { syncNodeToGitHub } from '../routes/nodes.js';
import { AskNotFoundError, AskValidationError } from './asks.js';
import { currentStepDrafts } from './stepDrafts.js';

/** An omitted line stays as it is; an empty `doneMeans` takes the person's line off. */
export interface StepTextInput {
  step?: unknown;
  doneMeans?: unknown;
}

function lineOf(raw: unknown, name: string, max: number): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') throw new AskValidationError(`${name} must be text`);
  const text = stepLineText(raw);
  if (text.length > max) throw new AskValidationError(`${name} is over ${max} characters`);
  return text;
}

/** The caller checked that this person may answer the ask. */
export async function saveStepText(mapId: string, askId: string, input: StepTextInput, userId: string | null): Promise<AskStep> {
  const step = lineOf(input.step, 'step', STEP_TEXT_MAX);
  const doneMeans = lineOf(input.doneMeans, 'doneMeans', DONE_MEANS_MAX);
  if (step === undefined && doneMeans === undefined) throw new AskValidationError('Pass step, doneMeans or both');
  if (step === '') throw new AskValidationError('Your step is empty: say what is to be done');
  const nodeId = stepAskNodeId(askId);
  const before = nodeId ? await nodeDb.getNode(nodeId) : null;
  if (!before || before.mapId !== mapId || before.deletedAt || dispatchSkipTag(before) === null) throw new AskNotFoundError(askId);
  // The person saw the AI's step in place of a status line: what that says stays on the ticket.
  const draft = (await currentStepDrafts([before])).get(before.id);
  const keep = step && draft?.statusOnly ? nextStepOf(before.description) : null;
  const description = setStepLines(before.description, { step, doneMeans, keep }) as nodeDb.UpdateNodeInput['description'];
  const updated = await nodeDb.updateNode(before.id, { description });
  if (!updated) throw new AskNotFoundError(askId);
  await recordFieldChanges(mapId, before.id, userId, before, updated).catch(() => {});
  broadcast(mapId, { type: 'node:updated', nodeId: before.id, fields: ['description'], node: updated });
  broadcast(mapId, { type: 'asks:updated', kind: 'step-text', askId });
  syncNodeToGitHub(updated, ['description']).catch(() => {});
  return buildAskStep(updated.description, (await currentStepDrafts([updated])).get(updated.id));
}
