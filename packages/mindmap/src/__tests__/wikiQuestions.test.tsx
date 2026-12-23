// @vitest-environment jsdom
/** Open questions on wiki pages: the note at the question, the editors' pane, and the answer in "Can you help?". */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { WikiAnswerChange, WikiQuestion, WikiQuestionList } from '@mindblown/core';

const m = vi.hoisted(() => ({ fetchAsksForMe: vi.fn(), listWikiQuestionsForMe: vi.fn(), answerWikiQuestion: vi.fn(), decideWikiAnswer: vi.fn(), sendWikiQuestions: vi.fn(), setWikiQuestionPerson: vi.fn() }));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...m }));

import { CanYouHelp } from '../CanYouHelp.js';
import { Markdown } from '../Markdown.js';
import { AnswerChange } from '../WikiAnswerChange.js';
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

describe('what an answer changes on the page', () => {
  const PAGE = '# Office\n\nMain St 5  \n8000 Zurich\n';
  const ready = (over: Partial<WikiAnswerChange> = {}): WikiAnswerChange => ({ id: 'c1', state: 'ready', lines: [{ before: '| Key | ? |', after: '| Key | The desk |' }, { before: '- Who has the key?', after: null }], reason: null, text: PAGE, already: null, elsewhere: [], pr: null, ...over });
  const answered = (change: WikiAnswerChange | null, over: Partial<WikiQuestion> = {}) => q({ state: 'answered', answeredAt: '2026-12-21T08:00:00Z', answer: { text: 'The desk\nfloor 2', by: 'Rita' }, change, ...over });
  const on = { mapId: 'm1', noAi: false, pageTitle: (p: string) => `Title of ${p}`, onOpenDoc: vi.fn(), onEditPage: vi.fn(), onChanged: vi.fn().mockResolvedValue(undefined) };
  const button = (name: string) => screen.getByRole('button', { name });

  it('shows the before and after, and approves or drops the draft that was read', async () => {
    m.decideWikiAnswer.mockResolvedValue({ state: 'live', reason: null, pr: null });
    render(<AnswerChange question={answered(ready({ elsewhere: ['docs/b.md'] }))} {...on} />);
    const card = screen.getByTestId('wiki-answer-change');
    expect(card.querySelector('del')!.textContent).toBe('− | Key | ? |');
    expect(card.querySelector('ins')!.textContent).toBe('+ | Key | The desk |');
    fireEvent.click(button('Title of docs/b.md'));
    expect(on.onOpenDoc).toHaveBeenCalledWith('docs/b.md');
    fireEvent.click(button('Approve'));
    await waitFor(() => expect(on.onChanged).toHaveBeenCalledTimes(1));
    expect(m.decideWikiAnswer).toHaveBeenLastCalledWith('m1', 'q1', { action: 'approve', changeId: 'c1' });
    fireEvent.click(button('Drop'));
    await waitFor(() => expect(m.decideWikiAnswer).toHaveBeenLastCalledWith('m1', 'q1', { action: 'drop', changeId: 'c1' }));
  });

  it('edited: lines typed under each other keep their breaks, the page its line endings', async () => {
    m.decideWikiAnswer.mockResolvedValue({ state: 'live', reason: null, pr: null });
    render(<AnswerChange question={answered(ready({ text: PAGE.replace(/\n/g, '\r\n') }))} {...on} />);
    fireEvent.click(button('Edit'));
    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(box.value).toBe('# Office\n\nMain St 5\n8000 Zurich\n');
    fireEvent.change(box, { target: { value: '# Office\n\nMain St 5\n8000 Zurich\nSwitzerland\n' } });
    fireEvent.click(button('Approve'));
    await waitFor(() => expect(m.decideWikiAnswer).toHaveBeenCalledWith('m1', 'q1', { action: 'approve', changeId: 'c1', text: '# Office\r\n\r\nMain St 5  \r\n8000 Zurich  \r\nSwitzerland\r\n' }));
  });

  it('a draft made again while the editor writes: their text stays, and is not saved over it', async () => {
    const { rerender } = render(<AnswerChange question={answered(ready())} {...on} />);
    fireEvent.click(button('Edit'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'My text' } });
    rerender(<AnswerChange question={answered(ready({ id: 'c2' }))} {...on} />);
    expect(screen.getByRole('alert').textContent).toContain('The page changed while you were writing');
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('My text');
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    fireEvent.click(button('Close my text'));
    expect(button('Approve')).toBeTruthy();
  });

  it('says why nothing was saved', async () => {
    m.decideWikiAnswer.mockRejectedValue(new Error('The page changed in the meantime.'));
    render(<AnswerChange question={answered(ready())} {...on} />);
    fireEvent.click(button('Approve'));
    expect((await screen.findByRole('alert')).textContent).toBe('The page changed in the meantime.');
  });

  it('no draft: question and answer side by side, and "Edit page"', () => {
    render(<AnswerChange question={answered(ready({ state: 'by_hand', lines: [], reason: 'This map uses no AI.' }))} {...on} noAi />);
    expect(screen.getByText('Who has the key?')).toBeTruthy();
    expect(screen.getByText(/The desk\s+floor 2/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Draft again' })).toBeNull();
    fireEvent.click(button('Edit page'));
    expect(on.onEditPage).toHaveBeenCalledWith('docs/office.md');
  });

  it('who answered with view rights only sees it, without buttons', () => {
    render(<AnswerChange question={q({ state: 'answered', answer: undefined, change: ready({ text: undefined }) })} {...on} />);
    expect(screen.getByTestId('wiki-answer-change').textContent).toContain('once an editor approves it');
    expect(screen.queryAllByRole('button')).toEqual([]);
  });

  it('an earlier answer stands with the wording it was given to', () => {
    render(<QuestionNote question={q({ question: 'The south office?', earlier: [{ question: 'The north office?', text: 'Yes', by: 'Rita', at: '2026-12-21T08:00:00Z' }] })} />);
    expect(screen.getByTestId('wiki-question-note').textContent).toMatch(/Earlier answer by Rita, .*, to “The north office\?”: Yes/);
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
    expect(m.answerWikiQuestion).toHaveBeenCalledWith('m1', 'q1', { action: 'answered', text: 'The desk', question: 'Who has the key?' });
    fireEvent.click(screen.getByRole('button', { name: 'See the change on the page' }));
    expect(onOpenDoc).toHaveBeenLastCalledWith('docs/office.md');
  });

  it("takes \"I don't know\" without a text", async () => {
    render(<CanYouHelp mapId="m1" onOpenDoc={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /Who has the key/ }));
    fireEvent.click(screen.getByRole('button', { name: 'I don’t know' }));
    expect(await screen.findByText(/will ask somebody else/)).toBeTruthy();
    expect(m.answerWikiQuestion).toHaveBeenCalledWith('m1', 'q1', { action: 'dont_know', text: undefined, question: 'Who has the key?' });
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
    render(<WikiQuestionsPane mapId="m1" list={l} isAdmin={isAdmin} pageTitle={() => 'Office'} onOpenDoc={() => {}} onEditPage={() => {}} onChanged={onChanged} onBack={() => {}} />);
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

  it('an unclear answer: an editor asks again', async () => {
    const onChanged = show(list({ sentAt: '2026-12-20T08:00:00Z', items: [q({ state: 'answered', answer: { text: 'Perhaps', by: 'Rita' }, change: { id: 'c1', state: 'by_hand', lines: [], reason: 'The answer does not settle the question.', unclear: true } })] }));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'u1' } });
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(m.setWikiQuestionPerson).toHaveBeenCalledWith('m1', 'q1', { to: 'u1' });
  });

  it('after that there is nothing to send', () => {
    show(list({ sentAt: '2026-12-20T08:00:00Z', items: [q()] }), true);
    expect(screen.queryByRole('button', { name: /^Send/ })).toBeNull();
  });
});
