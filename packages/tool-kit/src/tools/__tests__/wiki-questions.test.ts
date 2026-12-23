import { describe, expect, it, vi } from 'vitest';
import type { WikiQuestion } from '@mindblown/core';
import type { ToolBackend } from '../../backend.js';
import { answerWikiQuestionTool, listWikiQuestionsTool, sendWikiQuestionsTool, setWikiQuestionPersonTool } from '../wikiQuestions.js';

const q = (over: Partial<WikiQuestion> = {}): WikiQuestion => ({
  id: 'q1', mapId: 'm1', docPath: 'docs/office.md', section: 'To confirm', question: 'Who has the key?', state: 'asked',
  person: { userId: 'u1', name: 'Rita' }, askedAt: '2026-12-20T08:00:00Z', answeredAt: null, declines: [], answer: null, ...over,
});
const run = (tool: { handler: (b: ToolBackend, a: never) => Promise<unknown> }, backend: object, args: object) => tool.handler(backend as ToolBackend, args as never) as Promise<string>;

describe('wiki question tools', () => {
  it('lists the questions with who was asked, the answers and who could not answer', async () => {
    const listWikiQuestions = vi.fn().mockResolvedValue({
      on: true, sentAt: '2026-12-20T08:00:00Z', people: [],
      items: [
        q(),
        q({ id: 'q2', state: 'answered', answeredAt: '2026-12-21T08:00:00Z', answer: { text: 'The desk', by: 'Rita' } }),
        q({ id: 'q3', person: null, needsPerson: true, declines: [{ userId: 'u1', name: 'Rita', kind: 'ask_else', note: 'Ask Tom', at: '' }] }),
      ],
    });
    const out = await run(listWikiQuestionsTool, { listWikiQuestions }, { mapId: 'm1' });
    expect(out).toContain('docs/office.md, To confirm · asked: Rita, since 2026-12-20 [id: q1]');
    expect(out).toContain('Answer (Rita): The desk');
    expect(out).toContain('needs somebody who knows');
    expect(out).toContain('Rita says to ask somebody else: Ask Tom');
  });

  it('says when it is off, or nothing was sent yet', async () => {
    const list = (r: object) => run(listWikiQuestionsTool, { listWikiQuestions: async () => ({ on: true, sentAt: null, items: [], people: [], ...r }) }, { mapId: 'm1' });
    expect(await list({ on: false })).toContain('askWikiQuestions: true');
    expect(await list({ items: [q({ state: 'held', askedAt: null })] })).toMatch(/Nothing has been sent yet[\s\S]*would go to Rita/);
  });

  it('forMe: what the caller is asked', async () => {
    const listWikiQuestionsForMe = vi.fn().mockResolvedValue({ items: [{ id: 'q1', mapId: 'm1', docPath: 'docs/office.md', section: 'To confirm', question: 'Who has the key?', forMe: true, since: '2026-12-20T08:00:00Z' }] });
    expect(await run(listWikiQuestionsTool, { listWikiQuestionsForMe }, { mapId: 'm1', forMe: true })).toContain('asked of you since 2026-12-20 [id: q1]');
  });

  it('answers, chooses the person and sends', async () => {
    const answerWikiQuestion = vi.fn().mockResolvedValue({ state: 'answered' });
    expect(await run(answerWikiQuestionTool, { answerWikiQuestion }, { mapId: 'm1', questionId: 'q1', action: 'answered', text: 'Me' })).toContain('Answer saved');
    expect(answerWikiQuestion).toHaveBeenCalledWith('m1', 'q1', { action: 'answered', text: 'Me' });
    const setWikiQuestionPerson = vi.fn().mockResolvedValue({ question: q({ person: null }) });
    expect(await run(setWikiQuestionPersonTool, { setWikiQuestionPerson }, { mapId: 'm1', questionId: 'q1', anyone: true })).toContain('anyone who can edit the map');
    expect(setWikiQuestionPerson).toHaveBeenCalledWith('m1', 'q1', { anyone: true });
    await expect(run(setWikiQuestionPersonTool, {}, { mapId: 'm1', questionId: 'q1' })).rejects.toThrow('exactly one');
    expect(await run(sendWikiQuestionsTool, { sendWikiQuestions: async () => ({ sent: 3 }) }, { mapId: 'm1' })).toBe('Sent off: 3 questions.');
  });
});
