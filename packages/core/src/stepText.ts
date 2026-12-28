/**
 * The two lines of a person's to-do (Questions 11): "Your step", the
 * concrete action, and "Done means", when to press Done. A person writes
 * them at the top of the description:
 *
 *   **Next step (a person): <action>**
 *   **Done means: <when it is done>**
 *
 * What is missing — or a "Next step" line that only says where the work
 * stands — is drafted by the map's AI (server stepDrafts), stored apart and
 * shown marked. Saving an edit writes the lines; the draft no longer fits
 * the new description and is gone.
 */
import { prependDecision, pmText } from './asks.js';
import { proseMirrorToPlainText } from './richtext.js';

const NEXT_LABEL = 'Next step (a person)';
const SESSION_LABEL = 'Next step (a session)';
const DONE_LABEL = 'Done means';
/** What the row says when nobody, the AI included, can tell what is left. */
export const STEP_UNCLEAR = 'Unclear what is left — Discuss or open the ticket';
export const STEP_TEXT_MAX = 500;
export const DONE_MEANS_MAX = 300;

/** What a step row shows (Ask.step). */
export interface AskStep {
  /** The action; null = nobody could tell what is left (STEP_UNCLEAR). */
  yourStep: string | null;
  doneMeans: string | null;
  /** Which of the two lines are the AI's draft. */
  draft: { yourStep: boolean; doneMeans: boolean };
  /** What the ticket itself says, when that is not the step: its status line, or its first paragraph while the step is unclear. */
  about: string | null;
}

/** The AI's draft for one description (server step_drafts). */
export interface StepDraft {
  /** The AI read the "Next step" line and found a status, not an action. */
  statusOnly: boolean;
  step: string | null;
  doneMeans: string | null;
}

const plain = (description: unknown): string => (typeof description === 'string' ? description : description ? proseMirrorToPlainText(description) : '') ?? '';

// Up to the end of the line or its bold: "**Next step (a person): x**", "**Next step (a person):** x".
const VALUE = ':\\**\\s*([^\\n]+?)\\s*(?:\\*\\*|\\*?(?=\\n|$))';
const NEXT_RE = new RegExp(`Next step \\(a person\\)${VALUE}`);
const SESSION_RE = new RegExp(`Next step \\(a session\\)${VALUE}`);
const DONE_RE = new RegExp(`(?:^|\\n)[ \\t]*\\**${DONE_LABEL}${VALUE}`, 'i');

/** The step a needs-human node carries: "Next step (a person): …" at the top of its description. */
export function nextStepOf(description: unknown): string | null {
  return NEXT_RE.exec(plain(description))?.[1].trim() || null;
}

/** The work a ticket holds for a session (flag_blocker's kind `session`): "Next step (a session): …". */
export function sessionStepOf(description: unknown): string | null {
  return SESSION_RE.exec(plain(description))?.[1].trim() || null;
}

/** Its sibling, "Done means: …". One below an older "Next step" line belongs to that step, not to the current one. */
export function doneMeansOf(description: unknown): string | null {
  const text = plain(description);
  const first = text.indexOf(`${NEXT_LABEL}:`);
  const second = first < 0 ? -1 : text.indexOf(`${NEXT_LABEL}:`, first + 1);
  return DONE_RE.exec(second < 0 ? text : text.slice(0, second))?.[1].trim() || null;
}

const ACTION_VERBS = new Set(
  (
    'accept activate add agree allow answer apply approve arrange ask attach book boot bring build buy call cancel change charge check choose click close collect compare complete configure confirm ' +
    'connect contact copy create decide delete deliver deploy describe disable disconnect discuss download draft drive edit email enable enter export fetch file fill find finish fix flash follow ' +
    'forward generate get give go grant hand hold import inform insert inspect install invite join judge launch let listen load log look mail make measure merge message move name note open order pair ' +
    'pay phone photograph pick plan plug post prepare press print provide publish pull push put raise read reboot record register reject release remove rename renew repeat replace reply report request ' +
    'reset restart restore retry review revoke rotate run save scan schedule see select sell send set share ship show sign start stop submit switch take talk tap tell test transfer trigger try turn ' +
    'type unlock unplug update upgrade upload use verify visit wait walk watch write'
  ).split(' '),
);
/** "test passed", "build is green": the noun, not the verb. */
const STATUS_NEXT = /^(?:is|was|are|were|has|had|passed|passes|done|pending|failed|fails|finished|completed|ok|works|worked)$/;
const CLAUSE = /[.;:!?\n·→|,()]|\s[—–-]\s|\b(?:then|and|or|please|must|should|now|first|just|also|you|not|never|don't)\s/i;

/** Whether a clause of the line opens with an action verb. False = not sure: the AI judges it, and until then the line stands. */
export function isActionStep(text: string): boolean {
  return text.split(CLAUSE).some((clause) => {
    const [verb, next] = (clause ?? '').toLowerCase().match(/[a-z][a-z'-]*/g) ?? [];
    return !!verb && /^[^a-z]*$/i.test(clause.slice(0, clause.toLowerCase().indexOf(verb))) && ACTION_VERBS.has(verb) && !STATUS_NEXT.test(next ?? '');
  });
}

/** Whether the AI has something to draft or to judge on this description. */
export function needsStepDraft(description: unknown): boolean {
  const own = nextStepOf(description);
  return !own || !isActionStep(own) || !doneMeansOf(description);
}

const SUMMARY_MAX = 1000;

/** The description's first paragraph — headings and the "Done means" line skipped: what the ticket says while its step is unclear. */
export function stepSummaryOf(description: unknown): string | null {
  for (const para of plain(description).split(/\n\s*\n/)) {
    const body = para
      .split('\n')
      .filter((l) => !/^\s*#/.test(l) && !/^\s*\**Done means:/i.test(l))
      .join(' ')
      .replace(/\*\*/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (body) return body.length > SUMMARY_MAX ? `${body.slice(0, SUMMARY_MAX - 1).trimEnd()}…` : body;
  }
  return null;
}

/** The row's two lines: the person's own, else the AI's draft. */
export function buildAskStep(description: unknown, draft?: StepDraft | null): AskStep {
  const own = nextStepOf(description);
  const status = !!own && !!draft?.statusOnly && !isActionStep(own);
  const mine = status ? null : own;
  const yourStep = mine ?? draft?.step ?? null;
  const ownDone = doneMeansOf(description);
  const doneMeans = ownDone ?? (yourStep ? (draft?.doneMeans ?? null) : null);
  return {
    yourStep,
    doneMeans,
    draft: { yourStep: !mine && !!yourStep, doneMeans: !ownDone && !!doneMeans },
    about: status ? own : yourStep ? null : stepSummaryOf(description),
  };
}

/** One line of text for either label: no line breaks, no bold, not the label typed again. */
export function stepLineText(raw: string): string {
  return raw
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:next step(?: \(a (?:person|session)\))?|your step|done means):\s*/i, '');
}

export const nextStepLine = (text: string) => `${NEXT_LABEL}: ${text}`;
export const doneMeansLine = (text: string) => `${DONE_LABEL}: ${text}`;

type Kind = 'next' | 'done';
const LEADING = /^(?:\*\*)?(Next step \(a person\)|Done means):[^\n]*(?:\n[ \t]*)*/;
const kindOf = (label: string): Kind => (label === DONE_LABEL ? 'done' : 'next');

/** The step lines at the top of a description, and what is below them. */
function splitLeading(description: unknown): { lines: Array<{ kind: Kind; text: string }>; body: unknown } {
  const lines: Array<{ kind: Kind; text: string }> = [];
  const add = (label: string, raw: string) => lines.push({ kind: kindOf(label), text: stepLineText(raw) });
  const doc = description as { type?: string; content?: unknown[] } | null;
  if (doc && typeof doc === 'object' && doc.type === 'doc' && Array.isArray(doc.content)) {
    let i = 0;
    for (; i < doc.content.length; i++) {
      const text = pmText(doc.content[i]).trim();
      const m = LEADING.exec(text);
      if (!m) break;
      add(m[1], text);
    }
    return { lines, body: { ...doc, content: doc.content.slice(i) } };
  }
  let rest = typeof description === 'string' ? description : '';
  for (let m = LEADING.exec(rest); m; m = LEADING.exec(rest)) {
    add(m[1], m[0]);
    rest = rest.slice(m[0].length);
  }
  return { lines, body: rest };
}

/**
 * Write the person's two lines at the top of a description (plain text or
 * rich text), in place of the current ones; an omitted line stays, an empty
 * `doneMeans` goes. Older "Next step" lines below stay. `keep`: text the new
 * step replaces that says something else (a status) — it stays as a paragraph.
 */
export function setStepLines(description: unknown, input: { step?: string; doneMeans?: string; keep?: string | null }): unknown {
  const { lines, body } = splitLeading(description);
  const next = lines.findIndex((l) => l.kind === 'next');
  const older = lines.findIndex((l, i) => l.kind === 'next' && i > next);
  const done = lines.findIndex((l, i) => l.kind === 'done' && (older < 0 || i < older));
  const step = input.step ?? lines[next]?.text;
  const doneMeans = input.doneMeans ?? lines[done]?.text;
  const rest = lines.filter((_, i) => i !== next && i !== done);
  // From the bottom up: each call puts its line on top.
  let out = body;
  if (input.keep) out = prependDecision(out, input.keep, false);
  for (const l of rest.reverse()) out = prependDecision(out, l.kind === 'next' ? nextStepLine(l.text) : doneMeansLine(l.text));
  if (doneMeans) out = prependDecision(out, doneMeansLine(doneMeans));
  if (step) out = prependDecision(out, nextStepLine(step));
  return out;
}

const SESSION_LINE = /^\s*(?:\*\*)?Next step \(a session\):[^\n]*(?:\n[ \t]*)*/;
const ANY_STEP_LINE = /^\s*(?:\*\*)?(?:Next step \(a (?:person|session)\)|Done means):[^\n]*(?:\n[ \t]*)*/;

/**
 * Put a session's work at the top of a description, in place of the
 * session line there. `replacePerson`: the person's step lines there go
 * too — the work is a session's now.
 */
export function setSessionStep(description: unknown, step: string, opts: { replacePerson: boolean }): unknown {
  const drop = opts.replacePerson ? ANY_STEP_LINE : SESSION_LINE;
  const line = `${SESSION_LABEL}: ${stepLineText(step)}`;
  const doc = description as { type?: string; content?: unknown[] } | null;
  if (doc && typeof doc === 'object' && doc.type === 'doc' && Array.isArray(doc.content)) {
    let i = 0;
    while (i < doc.content.length && drop.test(pmText(doc.content[i]))) i++;
    return prependDecision({ ...doc, content: doc.content.slice(i) }, line);
  }
  if (typeof description !== 'string') return prependDecision(description, line);
  let rest = description;
  while (drop.test(rest)) rest = rest.replace(drop, '');
  return prependDecision(rest, line);
}
