/**
 * Review steps (Delegate 3/3): a person's step that checks whether what was
 * built matches their idea. It shows "Your idea / What we built / How it was
 * tested" and takes two answers of its own:
 *
 *   Confirm             closes the step, «Confirmed (name, date)» on the node
 *   Correction: <text>  files the text as a ticket under the step, credited to
 *                       the reviewer. The step stays open and waits for that
 *                       ticket (humanSteps stepWaitingFor), then asks again.
 */
import { splitOptionAnswer } from './asks.js';
import { proseMirrorToPlainText } from './richtext.js';
import type { Node } from './types.js';

/** Tags that make a person's step a review. Add one here and every surface follows. */
export const REVIEW_TAGS: readonly string[] = ['review', 'parts-plan'];

/** On the ticket a reviewer's "Correct…" files under the step. */
export const REVIEW_CORRECTION_TAG = 'correction';

export const REVIEW_ASK_OPTIONS = ['Confirm', 'Correction'] as const;

const hasTag = (node: Partial<Pick<Node, 'tags'>>, tags: readonly string[]) => (node.tags ?? []).some((t) => tags.includes(t.toLowerCase()));

export function isReviewStep(node: Partial<Pick<Node, 'tags'>>): boolean {
  return hasTag(node, REVIEW_TAGS);
}

export function isReviewCorrection(node: Partial<Pick<Node, 'tags'>>): boolean {
  return hasTag(node, [REVIEW_CORRECTION_TAG]);
}

export interface ReviewSections {
  idea: string | null;
  built: string | null;
  tested: string | null;
}

/** What a review step shows (Ask.review). */
export interface AskReview extends ReviewSections {
  /** `text`: the description's own sections. `ai`: a draft, marked as one. null: none — show `text`. */
  source: 'text' | 'ai' | null;
  /** The description as written, when it has no sections of its own; null when it has, or is empty. */
  text: string | null;
}

type SectionKey = keyof ReviewSections;
export const REVIEW_SECTIONS: ReadonlyArray<{ key: SectionKey; label: string }> = [
  { key: 'idea', label: 'Your idea' },
  { key: 'built', label: 'What we built' },
  { key: 'tested', label: 'How it was tested' },
];

const LABELS: Record<SectionKey, string> = {
  idea: 'your idea|the idea|idea',
  built: 'what we built|what was built',
  tested: 'how it was tested|how we tested it',
};
const HEADS = (Object.keys(LABELS) as SectionKey[]).map((key) => ({
  key,
  // "## Label", "**Label:** text", "Label: text" or the label alone on its line.
  re: new RegExp(`^\\s*(#{1,6}\\s+)?(?:[-*]\\s+)?(\\*\\*)?\\s*(?:${LABELS[key]})\\s*(:)?\\s*(\\*\\*)?\\s*(:|[—–-]\\s)?\\s*(.*)$`, 'i'),
}));
/** Longest text one block (or the raw description) carries. */
const BLOCK_MAX = 6000;
const PLAIN_LEVEL = 7;

const cut = (s: string) => (s.length > BLOCK_MAX ? `${s.slice(0, BLOCK_MAX - 1).trimEnd()}…` : s);

/** A section head: its key, heading level, whether it is bold, and the text after it. */
function headOf(line: string): { key: SectionKey; level: number; bold: boolean; rest: string } | null {
  for (const { key, re } of HEADS) {
    const m = re.exec(line);
    if (!m) continue;
    const [, hashes, open, innerColon, close, sep, rest] = m;
    const bold = !!open && !!close;
    // "The idea was to …" is a sentence, not a head.
    if (rest && !innerColon && !sep && !bold) continue;
    return { key, level: hashes ? hashes.trim().length : PLAIN_LEVEL, bold, rest };
  }
  return null;
}

/** The three sections of a review's description; null when it has none of them. */
export function parseReviewSections(description: unknown): ReviewSections | null {
  const found: Partial<Record<SectionKey, string[]>> = {};
  let current: { key: SectionKey; level: number; bold: boolean } | null = null;
  for (const line of proseMirrorToPlainText(description).split('\n')) {
    const head = headOf(line);
    if (head) {
      current = head;
      (found[head.key] ??= []).push(head.rest);
      continue;
    }
    if (!current) continue;
    const other = /^\s*(#{1,6})\s/.exec(line);
    // Another heading ends the section; a deeper one belongs to it.
    if ((other && other[1].length <= current.level) || (current.bold && /^\s*\*\*[^*]+\*\*\s*:?\s*$/.test(line))) current = null;
    else found[current.key]!.push(line);
  }
  const text = (key: SectionKey) => cut((found[key] ?? []).join('\n').trim()) || null;
  const out = { idea: text('idea'), built: text('built'), tested: text('tested') };
  return out.idea || out.built || out.tested ? out : null;
}

/** What the card shows: the description's sections, else the AI's draft of them, else the description as it is. */
export function buildAskReview(description: unknown, draft?: ReviewSections | null): AskReview {
  const own = parseReviewSections(description);
  if (own) return { ...own, source: 'text', text: null };
  const text = cut(proseMirrorToPlainText(description).trim()) || null;
  if (draft && (draft.idea || draft.built || draft.tested)) return { idea: draft.idea, built: draft.built, tested: draft.tested, source: 'ai', text };
  return { idea: null, built: null, tested: null, source: null, text };
}

export type ReviewAnswer = { kind: 'confirm'; note: string } | { kind: 'correction'; text: string };

const CONFIRM_WORDS = ['confirm', 'confirmed', 'done', 'mark done', 'mark-done'];
const CORRECTION_WORDS = ['correction', 'correct…', 'correct...'];

/** An answer to a review step; null when it is neither Confirm (or Done) nor a correction. */
export function reviewAnswer(decision: string): ReviewAnswer | null {
  const hit = splitOptionAnswer(decision, [...CONFIRM_WORDS, ...CORRECTION_WORDS]);
  if (!hit) return null;
  return CONFIRM_WORDS.includes(hit.option) ? { kind: 'confirm', note: hit.rest } : { kind: 'correction', text: hit.rest };
}

/** The answer text "Correct…" sends. */
export function correctionDecision(text: string): string {
  return `${REVIEW_ASK_OPTIONS[1]}: ${text.trim()}`;
}

/** `Confirmed (Kim, 2026-12-27)` — what Confirm writes on the node. */
export function confirmedLine(by: string, date: string, note = ''): string {
  return `Confirmed (${by}, ${date})${note ? `: ${note}` : ''}`;
}

const TITLE_MAX = 80;

/** The ticket a correction becomes: its first line as the title, the whole text and what was reviewed as the brief. */
export function correctionTicket(node: Pick<Node, 'text' | 'description'>, text: string, by: string): { text: string; description: string } {
  const first = text.trim().split('\n')[0].trim();
  const title = first.length > TITLE_MAX ? `${first.slice(0, TITLE_MAX - 1).trimEnd()}…` : first;
  const s = parseReviewSections(node.description);
  return {
    text: `Correction: ${title}`,
    description: [
      text.trim(),
      `${by} asked for this when reviewing "${node.text}".`,
      s?.idea && `## The idea\n${s.idea}`,
      s?.built && `## What was built\n${s.built}`,
    ]
      .filter(Boolean)
      .join('\n\n'),
  };
}
