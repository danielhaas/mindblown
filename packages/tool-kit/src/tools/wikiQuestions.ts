/**
 * The open questions on wiki pages ("To confirm"): list them, answer one,
 * decide what the answer changes on the page, choose who is asked, send the
 * first collection off. Rules in server
 * services/wikiQuestions. Questions for people: never fleet asks.
 */
import { z } from 'zod';
import type { WikiAnswerChange, WikiQuestion, WikiQuestionForMe } from '@mindblown/core';
import { defineTool } from '../spec.js';

const day = (iso: string | null) => (iso ? iso.slice(0, 10) : '');
const indent = (s: string) => s.replace(/\n/g, '\n  ');

function stateOf(q: WikiQuestion): string {
  const who = q.person?.name ?? 'anyone who can edit the map';
  switch (q.state) {
    case 'held':
      return `not sent yet, would go to ${who}`;
    case 'waiting':
      return `waits: ${who} has enough questions for now`;
    case 'asked':
      return `asked: ${who}, since ${day(q.askedAt)}`;
    case 'answered':
      return `answered ${day(q.answeredAt)}`;
  }
}

function renderChange(c: WikiAnswerChange): string[] {
  const head = (s: string) => `  Change to the page: ${s}`;
  const why = c.reason ? ` ${c.reason}` : '';
  switch (c.state) {
    case 'drafting':
      return [head('the draft is being made.')];
    case 'saving':
      return [head('approved, being saved.')];
    case 'saved':
      return [head(c.reason ? `approved, not live yet: ${c.reason}.` : 'live.')];
    case 'dropped':
      return [head(`dropped. The page is as it was.${why}`)];
    case 'by_hand':
      return [head(`no draft.${why} An editor changes the page by hand (propose_doc_edit)${c.unclear ? ', or asks again (set_wiki_question_person)' : ''}.`)];
    case 'ready':
      return [
        head(`drafted, waits for an editor (decide_wiki_answer) [changeId: ${c.id}]`),
        ...c.lines.flatMap((l) => [...(l.before === null ? [] : [`    - ${l.before.replace(/\n/g, '\n      ')}`]), ...(l.after === null ? [] : [`    + ${l.after.replace(/\n/g, '\n      ')}`])]),
        ...(c.already ? [`    The page says it already: ${c.already}`] : []),
        ...(c.elsewhere?.length ? [`    The old value still stands in: ${c.elsewhere.join(', ')}`] : []),
      ];
  }
}

export function renderWikiQuestion(q: WikiQuestion): string {
  const lines = [`- ${indent(q.question)}`, `  ${q.docPath}, ${q.section} · ${stateOf(q)}${q.needsPerson ? ' · needs somebody who knows' : ''} [id: ${q.id}]`];
  if (q.answer) lines.push(`  Answer${q.answer.by ? ` (${q.answer.by})` : ''}: ${indent(q.answer.text)}`);
  if (q.change) lines.push(...renderChange(q.change));
  for (const e of q.earlier ?? []) lines.push(`  Earlier answer${e.by ? ` (${e.by})` : ''}, given to "${indent(e.question)}": ${indent(e.text)}`);
  for (const d of q.declines ?? []) lines.push(`  ${d.name} ${d.kind === 'dont_know' ? "doesn't know" : 'says to ask somebody else'}${d.note ? `: ${indent(d.note)}` : ''}`);
  return lines.join('\n');
}

const renderForMe = (q: WikiQuestionForMe) => `- ${indent(q.question)}\n  ${q.docPath}, ${q.section} · ${q.forMe ? 'asked of you' : 'open to anyone who can edit the map'} since ${day(q.since)} [id: ${q.id}]`;

const mapId = z.string().describe('The map ID');
const questionId = z.string().describe('The question id from list_wiki_questions');

export const listWikiQuestionsTool = defineTool({
  name: 'list_wiki_questions',
  description: [
    'The open questions on a map\'s wiki pages: the list items under "To confirm", "Open questions" or "Offene Fragen", who is asked and since when.',
    'With edit on the map also the answers, what each one changes on its page, and who could not answer. `forMe: true`: only those you are asked now ("Can you help?").',
    'Off by default; a map admin switches it on (update_map askWikiQuestions). Not the fleet\'s asks (list_asks). Read-only.',
  ].join('\n'),
  schema: { mapId, forMe: z.boolean().optional().describe('Only the questions you are asked now') },
  handler: async (backend, { mapId, forMe }) => {
    if (forMe) {
      const { items } = await backend.listWikiQuestionsForMe(mapId);
      return items.length === 0 ? 'No question on a wiki page waits for you.' : `${items.length} for you. Answer with answer_wiki_question:\n${items.map(renderForMe).join('\n')}`;
    }
    const list = await backend.listWikiQuestions(mapId);
    if (!list.on) return 'This map does not ask the open questions on its wiki pages. A map admin switches it on with update_map askWikiQuestions: true.';
    const head = list.sentAt ? [] : ['Nothing has been sent yet: a map admin looks at the first collection and sends it off (send_wiki_questions, or Send in the Wiki tab).'];
    if (list.items.length === 0) return [...head, 'No open question on the wiki pages you can see.'].join('\n');
    return [...head, `${list.items.length} question${list.items.length === 1 ? '' : 's'}:`, ...list.items.map(renderWikiQuestion)].join('\n');
  },
});

export const answerWikiQuestionTool = defineTool({
  name: 'answer_wiki_question',
  description: [
    'Record a person\'s answer to a question on a wiki page, under your name. NEVER call this without the explicit answer of that person: the tool records answers, it does not make them.',
    '`dont_know` and `ask_else` (with the name in `text`) hand the question back to the map\'s editors; you are not asked it again.',
    'View on the map is enough for a question asked of you; an editor may answer any. The page does not change yet: the map\'s AI drafts the change, and an editor approves it (decide_wiki_answer). A fleet key can\'t answer.',
  ].join('\n'),
  schema: {
    mapId,
    questionId,
    action: z.enum(['answered', 'dont_know', 'ask_else']).describe('answered needs `text`'),
    text: z.string().max(4000).optional().describe('The answer, or whom to ask instead. Line breaks are kept'),
    question: z.string().optional().describe('The question as the person read it. Refused when it reads differently by now'),
  },
  handler: async (backend, { mapId, questionId, action, text, question }) => {
    const { state } = await backend.answerWikiQuestion(mapId, questionId, { action, ...(text !== undefined ? { text } : {}), ...(question !== undefined ? { question } : {}) });
    return state === 'answered' ? 'Answer saved. The change to the page is drafted now; an editor of the map approves it (list_wiki_questions shows it).' : 'Handed back to the editors of the map. You are not asked this again.';
  },
});

export const decideWikiAnswerTool = defineTool({
  name: 'decide_wiki_answer',
  description: [
    'Decide what an answer changes on its wiki page. list_wiki_questions shows the draft (before/after) and its changeId.',
    '`approve` saves it like propose_doc_edit: a pull request with who answered, when, and the answer. Approved by an agent it waits until a person merges it. `drop` keeps the answer and leaves the page. `redraft` drafts it again.',
    'NEVER approve or drop without the explicit decision of a person who read the change. When the page changed since the draft, nothing is saved and it is drafted again. Needs edit on the map.',
  ].join('\n'),
  schema: {
    mapId,
    questionId,
    action: z.enum(['approve', 'drop', 'redraft']),
    changeId: z.string().optional().describe('The draft the person read (from list_wiki_questions); required for approve and drop'),
    text: z.string().optional().describe('approve only: the WHOLE new page text, when the person changed the draft'),
  },
  handler: async (backend, { mapId, questionId, action, changeId, text }) => {
    if (action !== 'redraft' && !changeId) throw new Error('Pass the changeId of the draft that was read');
    const r = await backend.decideWikiAnswer(mapId, questionId, { action, ...(changeId ? { changeId } : {}), ...(text !== undefined ? { text } : {}) });
    switch (r.state) {
      case 'live':
        return 'Saved: it is live now.';
      case 'waiting':
        return `Saved, not live yet${r.reason ? `: ${r.reason}` : ''}.${r.pr ? ` PR #${r.pr.number}: ${r.pr.url}` : ''}`;
      case 'dropped':
        return 'Dropped. The answer is kept, the page is as it was.';
      case 'drafting':
        return 'The change is being drafted. Read it with list_wiki_questions in a moment.';
    }
  },
});

export const setWikiQuestionPersonTool = defineTool({
  name: 'set_wiki_question_person',
  description:
    'Choose who is asked a question on a wiki page: `to` = a member of the map (user id, email or name), or `anyone: true` for everyone who can edit the map. Refused for somebody who can\'t open the page, or who already said they don\'t know, and for an answered question, unless its answer was unclear: then it is asked again. At most 3 of these questions wait for one person at a time; more take their turn. Needs edit on the map.',
  schema: {
    mapId,
    questionId,
    to: z.string().trim().min(1).max(320).optional().describe('The member: user id, email or name'),
    anyone: z.boolean().optional().describe('Anyone who can edit the map'),
  },
  handler: async (backend, { mapId, questionId, to, anyone }) => {
    if (!to === !anyone) throw new Error('Pass exactly one of `to` or `anyone: true`');
    return renderWikiQuestion((await backend.setWikiQuestionPerson(mapId, questionId, to ? { to } : { anyone: true })).question);
  },
});

export const sendWikiQuestionsTool = defineTool({
  name: 'send_wiki_questions',
  description:
    'Send off the first collection of questions from a map\'s wiki pages. People get them in "Can you help?" and their digest, at most 3 at a time; later questions go out by themselves. Look at them first with list_wiki_questions. Only on a map admin\'s explicit request; needs admin on the map.',
  schema: { mapId },
  handler: async (backend, { mapId }) => {
    const { sent } = await backend.sendWikiQuestions(mapId);
    return sent === 0 ? 'They were sent off before.' : `Sent off: ${sent} question${sent === 1 ? '' : 's'}.`;
  },
});

export const wikiQuestionTools = [listWikiQuestionsTool, answerWikiQuestionTool, decideWikiAnswerTool, setWikiQuestionPersonTool, sendWikiQuestionsTool];
