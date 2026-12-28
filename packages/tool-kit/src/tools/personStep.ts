/**
 * An agent that puts a ticket on a person's list says what to do: a hold tag
 * (core isPersonStepTag: needs-human, needs-<name> …) added to a leaf needs
 * "Next step (a person): …" and "Done means: …" in the description (core
 * stepText.ts). `nextStep` / `doneMeans` write those lines. Only the agent
 * tools ask for this: the web app and the server's own paths may tag without.
 */
import { z } from 'zod';
import { DONE_MEANS_MAX, doneMeansOf, isPersonStepTag, nextStepOf, setStepLines, STEP_TEXT_MAX, stepLineText } from '@mindblown/core';

const EXAMPLE = 'nextStep: "Open the app on your phone and answer a prompt", doneMeans: "The second start does not ask again"';

/** Said in the description of every tool that can add a hold tag. */
export const PERSON_STEP_RULE =
  'Adding a tag that holds a ticket for a person (needs-human, needs-<name>, kira-skip …) to a leaf puts it on that person\'s to-do list, so the ticket must say what to do and when it is done: pass `nextStep` and `doneMeans` (or have both lines in the description), else the call is refused.';

export const nextStepField = z
  .string()
  .max(STEP_TEXT_MAX)
  .optional()
  .describe('What the person has to do: one concrete action (e.g. "Open the app on your phone and answer a prompt"). Written as "Next step (a person): …" at the top of the description. Required with a needs-human / needs-<name> tag unless the description has it.');

export const doneMeansField = z
  .string()
  .max(DONE_MEANS_MAX)
  .optional()
  .describe('When that step is done, one short line (e.g. "The second start does not ask again"). Written as "Done means: …" below the next step. Required with a needs-human / needs-<name> tag unless the description has it.');

/** The ticket before the call, as far as the rule reads it. */
export interface StepTarget {
  tags?: string[] | null;
  childrenIds?: string[] | null;
  description?: unknown;
}

/** `text` as one of the two lines; undefined when not passed. Checked here too: bulk_update_nodes takes free-form fields. */
function line(name: string, raw: unknown, max: number): string | undefined {
  if (raw === undefined) return undefined;
  const text = typeof raw === 'string' ? stepLineText(raw) : '';
  if (!text) throw new Error(`${name} must be a non-empty text`);
  if (text.length > max) throw new Error(`${name} is over ${max} characters`);
  return text;
}

const tagList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((t): t is string => typeof t === 'string') : []);

/**
 * The fields to write: `nextStep` / `doneMeans` turned into lines of the
 * description. Throws when the call adds a hold tag to a leaf and a line is
 * missing afterwards. `target` is read only when the call needs it.
 */
export async function withPersonStep(fields: Record<string, unknown>, target: () => Promise<StepTarget>): Promise<Record<string, unknown>> {
  const { nextStep, doneMeans, ...out } = fields;
  const step = line('nextStep', nextStep, STEP_TEXT_MAX);
  const done = line('doneMeans', doneMeans, DONE_MEANS_MAX);
  const holds = [...tagList(out.tags), ...tagList(out.tagsAppend)].filter(isPersonStepTag);
  if (step === undefined && done === undefined && holds.length === 0) return out;

  const node = await target();
  const description = out.description !== undefined ? out.description : node.description;
  const after = step === undefined && done === undefined ? description : setStepLines(description, { step, doneMeans: done });
  if (after !== description) out.description = after;

  const had = new Set((node.tags ?? []).map((t) => t.toLowerCase()));
  const added = holds.find((t) => !had.has(t.toLowerCase()));
  if (added === undefined || (node.childrenIds?.length ?? 0) > 0) return out;
  const missing = [
    ...(nextStepOf(after) ? [] : ['nextStep (what the person has to do)']),
    ...(doneMeansOf(after) ? [] : ['doneMeans (when it is done)']),
  ];
  if (missing.length > 0) {
    throw new Error(`Refused, nothing written: the tag "${added}" puts this ticket on a person's to-do list, and it lacks ${missing.join(' and ')}. Pass ${missing.length > 1 ? 'both' : 'it'} in the same call, e.g. ${EXAMPLE}.`);
  }
  return out;
}
