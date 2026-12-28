/**
 * Pure helpers for the ticket-intake card (#387): the editable state the
 * card holds, its defaults from a server draft, and the accept payload
 * built from it. Kept out of the component so the rules are testable
 * without React:
 *   - a low-confidence estimate is a suggestion, not a write (Dan's call);
 *   - dependencies default to kept, the user unticks;
 *   - answers go back as one numbered message so the model sees
 *     question and answer side by side.
 */

import { isPersonStepTag, setStepLines, stepLineText } from '@mindblown/core';
import type { IntakeDraft, IntakeAcceptDraft, IntakeQuestion } from './api.js';

export interface DraftEdits {
  title: string;
  description: string;
  priority: 'P0' | 'P1' | 'P2' | 'P3' | null;
  versionId: string | null;
  phaseId: string | null;
  tags: string[];
  /** With a hold tag (needs-human, needs-<name>): the person's two lines. Both may stay empty. */
  step: string;
  doneMeans: string;
  /** Write the server's estimate on accept. Default: medium/high only. */
  keepEstimate: boolean;
  /** Dependency node ids the user kept. */
  keptDependencies: string[];
}

export function editsFromDraft(d: IntakeDraft): DraftEdits {
  return {
    title: d.title,
    description: d.description,
    priority: d.priority,
    versionId: d.versionId,
    phaseId: d.phaseId,
    tags: [...d.tags],
    step: '',
    doneMeans: '',
    keepEstimate: d.estimate != null && d.estimate.confidence !== 'low',
    keptDependencies: d.dependencies.map((x) => x.nodeId),
  };
}

/** Whether these tags put the ticket on a person's to-do list — then the card asks for the step. */
export function asksForStep(tags: string[]): boolean {
  return tags.some(isPersonStepTag);
}

function withStep(e: DraftEdits): string {
  const step = stepLineText(e.step);
  const doneMeans = stepLineText(e.doneMeans);
  const description = e.description.trim();
  if (!asksForStep(e.tags) || (!step && !doneMeans)) return description;
  return setStepLines(description, { ...(step ? { step } : {}), ...(doneMeans ? { doneMeans } : {}) }) as string;
}

export function toAcceptPayload(d: IntakeDraft, e: DraftEdits): IntakeAcceptDraft {
  const payload: IntakeAcceptDraft = {
    title: e.title.trim(),
    description: withStep(e),
    parentId: d.parentId,
    priority: e.priority,
    versionId: e.versionId,
    phaseId: e.phaseId,
    tags: e.tags.map((t) => t.trim()).filter((t) => t.length > 0),
    dependencies: e.keptDependencies.map((nodeId) => ({ nodeId })),
  };
  if (e.keepEstimate && d.estimate != null) payload.effortEstimate = d.estimate.estimate;
  return payload;
}

/** Numbered "question → answer" lines; unanswered questions are skipped. */
export function answersToMessage(
  questions: IntakeQuestion[],
  answers: Record<string, string>,
): string {
  const lines: string[] = [];
  questions.forEach((q, i) => {
    const a = (answers[q.id] ?? '').trim();
    if (a) lines.push(`${i + 1}. ${q.question}\n   → ${a}`);
  });
  return lines.join('\n');
}

/** One line the card puts above the existing tickets. */
export function verdictHeadline(verdict: IntakeDraft['verdict']): string {
  switch (verdict) {
    case 'covered':
      return 'Already covered by an existing ticket';
    case 'regression':
      return 'This was done before and is back';
    case 'extends':
      return 'This extends an existing ticket';
    default:
      return '';
  }
}

/** Human line for one existing ticket's state. */
export function existingStateLine(x: IntakeDraft['existing'][number]): string {
  const bits: string[] = [];
  if (x.status) bits.push(x.status);
  if (x.closedAt) bits.push(`done ${x.closedAt.slice(0, 10)}`);
  if (x.fixedByPr) bits.push('fixed by a merged PR');
  if (x.issueNumber != null) bits.push(`#${x.issueNumber}${x.nodeId ? '' : ' (not in this map)'}`);
  return bits.join(' · ');
}

/** Comma-separated tag input → list, trimmed, deduped, empties dropped. */
export function parseTags(raw: string): string[] {
  const out: string[] = [];
  for (const t of raw.split(',')) {
    const v = t.trim();
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}
