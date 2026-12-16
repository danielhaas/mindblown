/**
 * Questions before a plan is drafted (setup wizard → "Draft the plan with
 * AI"). The model reads the project description and asks the few things
 * whose answers would change the plan most; the answers are appended to the
 * prose the brain dump drafts from. No questions when the description
 * already covers what matters.
 */

export const MAX_PLAN_QUESTIONS = 3;

export const PLAN_QUESTIONS_SYSTEM_PROMPT = `You help plan a new project. A plan (a tree of work areas and tasks) will be drafted from the description you are given. Before that, ask the person the questions whose answers would change the plan the most.

Good topics, in order of value:
- who uses it and for what
- what must be in the first usable version, and what is explicitly out
- hard constraints: deadline, platform, integrations, existing systems

Rules:
- At most ${MAX_PLAN_QUESTIONS} questions; fewer is fine
- Skip anything the description already answers. If it answers everything that matters, return no questions
- One short sentence each, plain words, no jargon, no numbering
- Write in English
- Return ONLY a JSON object: {"questions": ["...", "..."]} — no preamble, no markdown fences`;

export function planQuestionsUserPrompt(input: { projectName: string; prose: string; existingAreas: string[]; priorArt?: string | null }): string {
  let prompt = `Project: ${input.projectName}\n\nDescription:\n${input.prose.trim()}`;
  if (input.existingAreas.length > 0) prompt += `\n\nAreas already in the plan: ${input.existingAreas.join(', ')}`;
  if (input.priorArt) {
    prompt += `\n\n${priorArtSection(input.priorArt)}\n\nThe plan will build on this report's verdict. Don't ask what it already settles; do ask what it leaves open (e.g. which of the projects it names to start from).`;
  }
  return prompt;
}

/**
 * Prior art (epic "Prior art", 3/3): the setup wizard passes the root's
 * prior-art report (markdown) with the draft, so the plan builds on what
 * already exists instead of rebuilding it.
 */
export const MAX_PRIOR_ART_CHARS = 20_000;

/** The report as the routes take it: a non-blank string, capped; anything else is no report. */
export function capPriorArt(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  return value.trim().slice(0, MAX_PRIOR_ART_CHARS);
}

export function priorArtSection(report: string): string {
  return `Prior-art report (existing projects that already do some of this, with a verdict):\n<<<\n${report}\n>>>`;
}

/** The brain-dump rule when a prior-art report comes with the prose. */
export const PRIOR_ART_PLAN_RULE = `- A prior-art report comes with the brain dump. Plan around its verdict:
  - "Use existing" — tasks to adopt, configure and integrate the named project or library; no tasks that rebuild what it already does
  - "Adapt existing" — tasks to fork (or extend) the named project and adapt it; no tasks that rebuild what it already does
  - "Build" — plan the work from scratch; the findings may still inform the tasks
  Name the project in the task text where it matters ("Fork X and …"). Plan only the work that is still left.`;

/** The model's reply as up to three clean questions; anything malformed is dropped. */
export function sanitizePlanQuestions(value: unknown): string[] {
  const list = (value as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const q of list) {
    if (typeof q !== 'string') continue;
    const text = q.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, '').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (text && !out.includes(text)) out.push(text);
    if (out.length === MAX_PLAN_QUESTIONS) break;
  }
  return out;
}

/** The prose the plan is drafted from: the description plus the answered questions. */
export function proseWithAnswers(prose: string, answers: Array<{ question: string; answer: string }>): string {
  const answered = answers.filter((a) => a.answer.trim());
  if (answered.length === 0) return prose.trim();
  return `${prose.trim()}\n\nAnswers to planning questions:\n${answered.map((a) => `- ${a.question} ${a.answer.trim()}`).join('\n')}`;
}
