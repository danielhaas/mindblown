// @vitest-environment jsdom
/** Open questions on wiki pages: the note at the question, the editors' pane, and the answer in "Can you help?". */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { WikiQuestion, WikiQuestionList } from '@mindblown/core';

const m = vi.hoisted(() => ({ fetchAsksForMe: vi.fn(), listWikiQuestionsForMe: vi.fn(), answerWikiQuestion: vi.fn(), sendWikiQuestions: vi.fn(), setWikiQuestionPerson: vi.fn() }));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...m }));

import { CanYouHelp } from '../CanYouHelp.js';
import { Markdown } from '../Markdown.js';
import { QuestionNote, questionOfItem, WikiQuestionsPane } from '../WikiQuestions.js';

const q = (over: Partial<WikiQuestion> = {}): WikiQuestion => ({
  id: 'q1', mapId: 'm1', docPath: 'docs/office.md', section: 'To confirm', question: 'Who has the key?', state: 'asked',
  person: { userId: 'u1', name: 'Rita' }, askedAt: '2026-12-20T08:00:00Z', answeredAt: null, why: null, declines: [], needsPerson: false, hiddenFromReaders: false, answer: null, ...over,
});

beforeEach(() => {
  m.fetchAsksForMe.mockResolvedValue({ items: [] });
  m.listWikiQuestionsForMe.mockResolvedValue({ items: [{ id: 'q1', mapId: 'm1', docPath: 'docs/office.md', section: 'To confirm', question: 'Who has the key?', forMe: true, since: '2026-12-20T08:00:00Z' }] });
  m.answerWikiQuestion.mockResolvedValue({ state: 'answered' });
  m.sendWikiQuestions.mockResolvedValue({ sent: 1 });
  m.setWikiQuestionPerson.mockResolvedValue({ question: q() });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('the note on the page', () => {
  const show = (questions: WikiQuestion[], text: string) =>
    render(
      <Markdown
        components={{
          li: ({ node, children }) => {
            const hit = questionOfItem(questions, 'docs/office.md', node);
            return <li>{children}{hit && <QuestionNote question={hit} />}</li>;
          },
        }}
      >
        {text}
      </Markdown>,
    );

  it('stands at its question only, through markup and points under it', () => {
    show([q({ question: 'Who has the key?\n- front door' }), q({ id: 'q2', question: 'Another page?', docPath: 'docs/b.md' })], '## To confirm\n\n- Who has **the** [key](k.md)?\n  - front door\n- Another page?\n');
    const note = screen.getByTestId('wiki-question-note');
    expect(note.textContent).toMatch(/^Asked Rita, since .*2026/);
    expect(note.closest('li')!.textContent).toContain('Who has the key?');
  });

  it('shows editors the answer, or who does not know', () => {
    show([q({ state: 'answered', answeredAt: '2026-12-21T08:00:00Z', answer: { text: 'The desk', by: 'Rita' } })], '- Who has the key?');
    expect(screen.getByTestId('wiki-question-note').textContent).toMatch(/Answered by Rita, .*: The desk/);
    cleanup();
    show([q({ person: null, needsPerson: true, declines: [{ userId: 'u1', name: 'Rita', kind: 'dont_know', note: null, at: '' }] })], '- Who has the key?');
    expect(screen.getByTestId('wiki-question-note').textContent).toContain("Rita doesn't know.");
  });
});

describe('"Can you help?"', () => {
  it('lists the question with page and section, and takes the answer', async () => {
    const onOpenDoc = vi.fn();
    render(<CanYouHelp mapId="m1" onOpenDoc={onOpenDoc} />);
    expect(await screen.findByText('Can you help? (1)')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Who has the key/ }));
    expect(screen.getByText(/section “To confirm”/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Page docs/office.md' }));
    expect(onOpenDoc).toHaveBeenCalledWith('docs/office.md');
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: ' The desk ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Answer' }));
    expect(await screen.findByText(/Thanks, answered/)).toBeTruthy();
    expect(m.answerWikiQuestion).toHaveBeenCalledWith('m1', 'q1', { action: 'answered', text: 'The desk' });
  });

  it("takes \"I don't know\" without a text", async () => {
    render(<CanYouHelp mapId="m1" onOpenDoc={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /Who has the key/ }));
    fireEvent.click(screen.getByRole('button', { name: 'I don’t know' }));
    expect(await screen.findByText(/will ask somebody else/)).toBeTruthy();
    expect(m.answerWikiQuestion).toHaveBeenCalledWith('m1', 'q1', { action: 'dont_know', text: undefined });
  });
});

describe('"Questions on pages"', () => {
  const list = (over: Partial<WikiQuestionList> = {}): WikiQuestionList => ({
    on: true,
    sentAt: null,
    items: [q({ state: 'held', askedAt: null, hiddenFromReaders: true, declines: [{ userId: 'u3', name: 'Tom', kind: 'dont_know', note: null, at: '' }] })],
    people: [{ userId: 'u1', name: 'Rita', permission: 'edit' }, { userId: 'u2', name: 'Vera', permission: 'view' }, { userId: 'u3', name: 'Tom', permission: 'edit' }, { userId: 'u4', name: 'Ann', permission: 'edit' }],
    ...over,
  });
  const show = (l: WikiQuestionList, isAdmin = true, onChanged = vi.fn().mockResolvedValue(undefined)) => {
    render(<WikiQuestionsPane mapId="m1" list={l} isAdmin={isAdmin} pageTitle={() => 'Office'} onOpenDoc={() => {}} onChanged={onChanged} onBack={() => {}} />);
    return onChanged;
  };

  it('an admin sends the first ones off with one click', async () => {
    const onChanged = show(list());
    expect(screen.getByText('Nobody has been asked yet.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Send 1 question' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(m.sendWikiQuestions).toHaveBeenCalledWith('m1');
  });

  it('offers only people who can open the page and have not said no', async () => {
    const onChanged = show(list());
    const select = within(screen.getByTestId('wiki-question-row')).getByRole('combobox');
    expect([...select.querySelectorAll('option')].map((o) => o.textContent)).toEqual(['Anyone who can edit this map', 'Rita', 'Ann']);
    fireEvent.change(select, { target: { value: 'u4' } });
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(m.setWikiQuestionPerson).toHaveBeenCalledWith('m1', 'q1', { to: 'u4' });
  });

  it('after that there is nothing to send', () => {
    show(list({ sentAt: '2026-12-20T08:00:00Z', items: [q()] }), true);
    expect(screen.queryByRole('button', { name: /^Send/ })).toBeNull();
  });
});
