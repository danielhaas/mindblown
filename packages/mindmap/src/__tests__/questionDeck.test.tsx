// @vitest-environment jsdom
/**
 * Questions one at a time (`/?questions`) and its header count. The API
 * module is mocked; the components are the real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { AskCheck, AskRow } from '@mindblown/core';

vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  fetchAsks: vi.fn(),
  fetchMaps: vi.fn(),
  fetchMyMapAccess: vi.fn(),
  listFleets: vi.fn(),
  answerAsk: vi.fn(),
  answerFleetAsk: vi.fn(),
  discussAsk: vi.fn(),
  fetchMapMembers: vi.fn(),
  routeAsk: vi.fn(),
  unrouteAsk: vi.fn(),
}));

import * as api from '../api.js';
import { QuestionsBadge, QuestionsPage } from '../QuestionDeck.js';
import { isQuestion, questionsHref, questionsPageScope } from '../questions.js';
import { useMindmapStore } from '../store.js';
import { withoutGaps } from '../AskDiscuss.js';
import { ASK, MAP_ID } from './needsYouFixtures.js';

const m = vi.mocked(api);

const CHECK: AskCheck = {
  verdict: 'recommend',
  recommendation: 'CSV',
  reason: 'The importer only reads CSV.',
  evidence: ['importer.ts: CSV only'],
  checkedAt: new Date(Date.now() - 2 * 3_600_000 - 1000).toISOString(),
  checkedBy: 'check pass',
  stale: null,
};
const ask = (id: string, extra: Partial<AskRow> = {}, askExtra: Partial<AskRow['ask']> = {}): AskRow => ({
  ...ASK,
  check: CHECK,
  ...extra,
  ask: { ...ASK.ask, id, title: `Ticket ${id}`, question: `What about ${id}?`, options: ['CSV', 'JSON'], ...askExtra },
});
const inbox = (items: AskRow[], maps?: { id: string; name: string }[]) => ({ items, counts: {} as never, pushedAt: ASK.pushedAt, meta: null, now: ASK.pushedAt, maps });
const access = (permission: 'view' | 'edit') => ({ permission, roleLabel: null, invitedByName: null, welcome: false });
const answered = (row: AskRow, ok = true, error?: string) => ({ ask: { ...row, status: 'answered' as const, writes: error ? [{ kind: 'gh-comment' as const, target: '#7', detail: '', done: false, error }] : [] }, plan: {} as never, ok, node: null });

const card = () => screen.findByTestId('question-card');
/** The button, once the card takes taps. */
async function ready(name: string): Promise<HTMLElement> {
  const b = await screen.findByRole('button', { name });
  await waitFor(() => expect((b as HTMLButtonElement).disabled).toBe(false));
  return b;
}

beforeEach(() => {
  vi.clearAllMocks();
  useMindmapStore.setState({ user: { id: 'u1', name: 'Rita Muster', email: 'r@x' } as never });
  m.fetchMaps.mockResolvedValue([{ id: MAP_ID, name: 'Bike shop' }] as never);
  m.fetchMyMapAccess.mockResolvedValue(access('edit'));
  m.answerAsk.mockResolvedValue(answered(ask('a')));
  m.answerFleetAsk.mockResolvedValue(answered(ask('a')));
});
afterEach(cleanup);

describe('the address', () => {
  it('names a map, a fleet or everything', () => {
    for (const scope of [{ mapId: 'm 1' }, { fleetId: 'f1' }, null]) expect(questionsPageScope(questionsHref(scope).slice(1))).toEqual(scope);
    expect(questionsPageScope('?map=x&view=fleet')).toBeUndefined();
    expect(questionsPageScope('?fleet=x')).toBeUndefined();
  });
});

describe('QuestionsPage', () => {
  it('shows recommendation, reason, evidence and age; Yes takes it and the next question comes', async () => {
    m.fetchAsks.mockResolvedValue(inbox([ask('a'), ask('b')]));
    render(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    const text = (await card()).textContent!;
    for (const t of ['What about a?', 'CSV', CHECK.reason, 'importer.ts: CSV only', 'checked 2 h ago']) expect(text).toContain(t);
    expect(screen.getByTestId('question-progress').textContent).toBe('1 of 2');
    // A tap that comes with the card's arrival does nothing (double tap on the one before).
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    expect(m.answerAsk).not.toHaveBeenCalled();
    fireEvent.click(await ready('Yes'));
    await waitFor(() => expect(screen.getByTestId('question-card').textContent).toContain('What about b?'));
    expect(m.answerAsk).toHaveBeenCalledWith(MAP_ID, 'a', { action: 'answered', decision: 'CSV', by: 'Rita' });
    expect(screen.getByTestId('question-progress').textContent).toBe('2 of 2');
    fireEvent.click(await ready('Later'));
    await screen.findByTestId('questions-done');
    expect(m.answerAsk).toHaveBeenLastCalledWith(MAP_ID, 'b', { action: 'later', by: 'Rita' });
  });

  it('Other…: another option, or free text', async () => {
    m.fetchAsks.mockResolvedValue(inbox([ask('a', {}, { option_next: { JSON: 'done' } })]));
    render(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    fireEvent.click(await ready('Other…'));
    fireEvent.click(screen.getByRole('button', { name: 'JSON' }));
    expect(screen.getByTestId('question-other').textContent).toContain('closes the ticket');
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'JSON — but zipped' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));
    await screen.findByTestId('questions-done');
    expect(m.answerAsk).toHaveBeenCalledWith(MAP_ID, 'a', { action: 'answered', decision: 'JSON — but zipped', by: 'Rita' });
  });

  it('no recommendation: no Yes, the options are there at once', async () => {
    m.fetchAsks.mockResolvedValue(inbox([ask('a', { check: null })]));
    render(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    await card();
    expect(screen.queryByTestId('question-yes')).toBeNull();
    expect(screen.getByRole('button', { name: 'CSV' })).toBeTruthy();
  });

  it('moot ones are listed, not asked — unless the question changed since; no steps or parked plans', async () => {
    const moot: AskCheck = { ...CHECK, verdict: 'moot', recommendation: null, reason: 'Export was dropped.' };
    m.fetchAsks.mockResolvedValue(
      inbox([ask('gone', { check: moot }), ask('back', { check: { ...moot, stale: 'changed' } }), ask('closed', {}, { stale: true }), ask('plan', {}, { hint: 'parked-plan' })]),
    );
    render(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    expect((await card()).textContent).toContain('What about back?');
    expect(screen.getByTestId('question-progress').textContent).toBe('1 of 1');
    const line = screen.getByTestId('questions-moot').textContent!;
    expect(line).toContain('2 not asked: moot');
    expect(line).toContain('Export was dropped.');
  });

  it('says when a recommendation is out of date', async () => {
    m.fetchAsks.mockResolvedValue(inbox([ask('a', { check: { ...CHECK, stale: 'changed' } })]));
    render(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    expect((await card()).textContent).toContain('out of date: the question or its ticket changed since');
  });

  it('an answer that fails stays on the question; one that could not write everything says so', async () => {
    m.fetchAsks.mockResolvedValue(inbox([ask('a')]));
    m.answerAsk.mockRejectedValueOnce(new Error('offline'));
    render(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    fireEvent.click(await ready('Yes'));
    expect((await screen.findByRole('alert')).textContent).toContain('Not recorded: offline');
    m.answerAsk.mockResolvedValueOnce(answered(ask('a'), false, 'no access to the issue'));
    fireEvent.click(await ready('Yes'));
    await screen.findByTestId('questions-done');
    expect(screen.getByRole('alert').textContent).toContain('recorded, but: #7: no access to the issue');
  });

  it('a question settled meanwhile says so, not that the answer was recorded', async () => {
    m.fetchAsks.mockResolvedValue(inbox([ask('a'), ask('b')]));
    m.answerAsk.mockResolvedValueOnce({ alreadyResolved: 'the blocker was cleared', ok: true, ask: null, plan: null, node: null });
    render(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    fireEvent.click(await ready('Yes'));
    await screen.findByText(/already resolved: the blocker was cleared\. Nothing was written\./);
    expect(screen.getByTestId('question-card').textContent).toContain('What about b?');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('every fleet: grouped per map; a fleet-level question is answered through its fleet', async () => {
    m.listFleets.mockResolvedValue([{ id: 'f1' }] as never);
    m.fetchAsks.mockResolvedValue(inbox([ask('f', { mapId: null }), ask('a', { mapId: 'ma' }), ask('b', { mapId: 'mb' }), ask('a2', { mapId: 'ma' })], [{ id: 'ma', name: 'Alpha' }, { id: 'mb', name: 'Beta' }]));
    render(<QuestionsPage scope={null} />);
    expect((await screen.findByTestId('question-maps')).textContent).toBe('Fleet 1Alpha 2Beta 1');
    fireEvent.click(await ready('Yes'));
    await waitFor(() => expect(screen.getByTestId('question-card').textContent).toContain('What about a?'));
    expect(m.answerFleetAsk).toHaveBeenCalledWith('f1', 'f', expect.objectContaining({ decision: 'CSV' }), null);
    fireEvent.click(await ready('Yes'));
    await waitFor(() => expect(screen.getByTestId('question-card').textContent).toContain('What about a2?'));
    expect(screen.getByTestId('question-progress').textContent).toBe('2 of 2');
  });

  it('view access: only what is routed to the reader, and no Later', async () => {
    m.fetchMyMapAccess.mockResolvedValue(access('view'));
    const route = { userId: 'u1', userName: null, anyone: false, whoKnows: null, urgent: false, routedBy: null, routedAt: ASK.pushedAt, source: 'member' as const, notifiedAt: null };
    m.fetchAsks.mockResolvedValue(inbox([ask('theirs'), ask('mine', { route })]));
    render(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    expect((await card()).textContent).toContain('What about mine?');
    expect(screen.getByTestId('question-progress').textContent).toBe('1 of 1');
    expect(screen.queryByRole('button', { name: 'Later' })).toBeNull();
  });
});

const step = (id: string, extra: Partial<AskRow> = {}) =>
  ask(`step-${id}`, { check: null, ...extra }, { title: `Step ${id}`, question: `Next step: test ${id} live`, hint: 'ops-task', options: ['Done', 'Fleet can do it'], unblocks: { ...ASK.ask.unblocks, node_id: id } });
const blocker = (id: string, extra: Partial<AskRow> = {}) =>
  ask(`blocker-${id}`, { check: null, ...extra }, { question: `Blocked: ${id} waits`, hint: 'ops-task', options: ['Fleet can fix it', 'Unblocked', 'Done'] });
const brief = (id: string, extra: Partial<AskRow> = {}) =>
  ask(`brief-${id}`, { check: null, ...extra }, { question: 'The AI could not write the brief and asks: Which inbox? — your answer becomes the description.', hint: 'ops-task', options: ['Done'] });

describe('questions and to-dos (Questions 8)', () => {
  it('a decision, a blocker and a missing brief are questions; a step, a parked plan and a bare NEEDS-VERSION are not', () => {
    for (const r of [ask('a'), blocker('b'), brief('c')]) expect(isQuestion(r.ask)).toBe(true);
    for (const r of [step('d'), ask('p', {}, { hint: 'parked-plan' }), ask('v', {}, { sources: ['github:needs-version'] })]) expect(isQuestion(r.ask)).toBe(false);
  });

  it('4 questions and 35 to-dos: the counter counts questions, the page names the to-dos, grouped per map', async () => {
    m.listFleets.mockResolvedValue([{ id: 'f1' }] as never);
    const steps = Array.from({ length: 35 }, (_, i) => step(`s${i}`, { mapId: i % 2 ? 'mb' : 'ma' }));
    m.fetchAsks.mockResolvedValue(inbox([...steps, ask('installer', { mapId: 'ma' }), blocker('tpm', { mapId: 'ma' }), blocker('mkernel', { mapId: 'ma' }), brief('gitea', { mapId: 'ma' })], [{ id: 'ma', name: 'Alpha' }, { id: 'mb', name: 'Beta' }]));
    render(<><QuestionsBadge scope={null} /><QuestionsPage scope={null} /></>);
    await card();
    expect(screen.getByTestId('questions-badge').textContent).toBe('4 questions');
    expect(screen.getByTestId('question-progress').textContent).toBe('1 of 4');
    expect(screen.getByTestId('question-summary').textContent).toBe('4 questions · 35 to-dos below');
    expect(screen.getByTestId('todos').textContent).toContain('Your to-dos (35)');
    expect(screen.getAllByTestId('todo-map').map((e) => e.textContent)).toEqual(['Alpha (18)', 'Beta (17)']);
    const row = screen.getAllByTestId('todo-row')[0];
    expect(row.textContent).toContain('test s0 live');
    expect(row.querySelector('a')!.getAttribute('href')).toBe('/?map=ma&node=s0');
    expect([...row.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Done', 'Later', 'Discuss', 'Hand to…']);
  });

  it('a blocker and a brief are answered from the deck', async () => {
    m.fetchAsks.mockResolvedValue(inbox([blocker('tpm'), brief('gitea')]));
    render(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    expect((await card()).textContent).toContain('Blocked: tpm waits');
    fireEvent.click(screen.getByRole('button', { name: 'Unblocked' }));
    fireEvent.click(await ready('Send answer'));
    await waitFor(() => expect(screen.getByTestId('question-card').textContent).toContain('Which inbox?'));
    expect(m.answerAsk).toHaveBeenLastCalledWith(MAP_ID, 'blocker-tpm', { action: 'answered', decision: 'Unblocked', by: 'Rita' });
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'The issues inbox' } });
    fireEvent.click(await ready('Send answer'));
    await screen.findByTestId('questions-done');
    expect(m.answerAsk).toHaveBeenLastCalledWith(MAP_ID, 'brief-gitea', { action: 'answered', decision: 'The issues inbox', by: 'Rita' });
  });

  it('only to-dos: no question, but never an empty page; Done and Later answer the step', async () => {
    m.fetchAsks.mockResolvedValue(inbox([step('a'), step('b')]));
    render(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    expect((await screen.findByTestId('questions-done')).textContent).toContain('2 to-dos still waiting for you below');
    expect(screen.getByTestId('question-summary').textContent).toBe('0 questions · 2 to-dos below');
    const button = (i: number, name: string) => [...screen.getAllByTestId('todo-row')[i].querySelectorAll('button')].find((b) => b.textContent === name)!;
    m.answerAsk.mockRejectedValueOnce(new Error('offline'));
    await waitFor(() => expect(button(0, 'Done').disabled).toBe(false));
    fireEvent.click(button(0, 'Done'));
    await screen.findByText('Not recorded: offline');
    fireEvent.click(button(0, 'Done'));
    await waitFor(() => expect(screen.getAllByTestId('todo-row')).toHaveLength(1));
    expect(m.answerAsk).toHaveBeenLastCalledWith(MAP_ID, 'step-a', { action: 'answered', decision: 'Done', by: 'Rita' });
    // The next row moved under the finger: a double tap must not close it too.
    expect(button(0, 'Done').disabled).toBe(true);
    await waitFor(() => expect(button(0, 'Later').disabled).toBe(false));
    fireEvent.click(button(0, 'Later'));
    await waitFor(() => expect(screen.queryAllByTestId('todo-row')).toHaveLength(0));
    expect(m.answerAsk).toHaveBeenLastCalledWith(MAP_ID, 'step-b', { action: 'later', by: 'Rita' });
    expect(screen.getByTestId('questions-done').textContent).not.toContain('waiting');
  });
});

describe('Not yet (Delegate 2/3)', () => {
  const waiting = (id: string, waitingFor: NonNullable<AskRow['ask']['waitingFor']>) => {
    const r = step(id);
    return { ...r, ask: { ...r.ask, waitingFor } };
  };

  it('a step whose predecessor is open folds into "Not yet (N)", outside the counts, "waiting for" a link to that ticket', async () => {
    m.fetchAsks.mockResolvedValue(inbox([ask('q'), step('a'), waiting('b', [{ nodeId: 'lab-a', title: 'Lab check stage A', mapId: null }]), waiting('c', [{ nodeId: 'x', title: null, mapId: null }])]));
    render(<><QuestionsBadge scope={{ mapId: MAP_ID }} /><QuestionsPage scope={{ mapId: MAP_ID }} /></>);
    await card();
    // The page asked for the not-yet rows; they count nowhere.
    expect(m.fetchAsks).toHaveBeenCalledWith({ mapId: MAP_ID }, { notYet: true });
    expect(screen.getByTestId('question-summary').textContent).toBe('1 question · 1 to-do below');
    expect(screen.getByTestId('questions-badge').textContent).toBe('1 question');
    expect(screen.getAllByTestId('todo-row')).toHaveLength(1);
    const fold = screen.getByTestId('todos-not-yet') as HTMLDetailsElement;
    expect(fold.open).toBe(false);
    expect(fold.querySelector('summary')!.textContent).toBe('Not yet (2)');
    const [b, c] = screen.getAllByTestId('not-yet-row');
    expect(b.querySelector('a')!.getAttribute('href')).toBe(`/?map=${MAP_ID}&node=b`);
    expect(within(b).getByTestId('waiting-for').textContent).toBe('waiting for: Lab check stage A');
    expect(within(b).getByText('Lab check stage A').getAttribute('href')).toBe(`/?map=${MAP_ID}&node=lab-a`);
    // Another map's ticket the reader cannot view: named so, no link.
    expect(within(c).getByTestId('waiting-for').textContent).toBe('waiting for: a ticket in another map');
    expect(within(c).getByTestId('waiting-for').querySelector('a')).toBeNull();
  });

  it('only not-yet steps: no to-do line, no "still waiting" — the fold alone', async () => {
    m.fetchAsks.mockResolvedValue(inbox([waiting('b', [{ nodeId: 'lab-a', title: 'Lab check', mapId: null }])]));
    render(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    expect((await screen.findByTestId('questions-done')).textContent).toBe('No open question 🎉');
    expect(screen.queryByTestId('question-summary')).toBeNull();
    expect(screen.queryByTestId('todos')).toBeNull();
    expect(screen.getByTestId('todos-not-yet').textContent).toContain('Not yet (1)');
  });

  it('a not-yet step handed to someone else is under "Waiting on others", not "Not yet"', async () => {
    const route = { userId: 'v1', userName: 'Vera Viewer', anyone: false, whoKnows: null, urgent: false, routedBy: 'u1', routedAt: ASK.pushedAt, source: 'member' as const, notifiedAt: null };
    m.fetchAsks.mockResolvedValue(inbox([{ ...waiting('b', [{ nodeId: 'lab-a', title: 'Lab check', mapId: null }]), route }]));
    render(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    expect((await screen.findByTestId('todos-waiting')).textContent).toContain('Waiting on others (1)');
    expect(screen.queryByTestId('todos-not-yet')).toBeNull();
  });
});

describe('a review step (Delegate 3/3)', () => {
  const review = (over: Partial<NonNullable<AskRow['ask']['review']>> = {}, askOver: Partial<AskRow['ask']> = {}) => {
    const r = step('r');
    return { ...r, ask: { ...r.ask, options: ['Confirm', 'Correction'], review: { idea: 'A lamp that dims.', built: `A dimmer. ${'It has three steps. '.repeat(20)}`, tested: 'On the bench.', source: 'text' as const, text: null, ...over }, ...askOver } };
  };
  const row = () => screen.findByTestId('todo-row');

  it('shows the three blocks, a long one folded; Confirm closes it', async () => {
    m.fetchAsks.mockResolvedValue(inbox([review()]));
    render(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    const r = await row();
    expect(within(r).getByTestId('review-idea').textContent).toBe('Your ideaA lamp that dims.');
    expect(within(r).getByTestId('review-tested').textContent).toBe('How it was testedOn the bench.');
    expect(within(r).queryByTestId('review-draft')).toBeNull();
    fireEvent.click(within(within(r).getByTestId('review-built')).getByRole('button', { name: 'Read all' }));
    expect(within(r).queryByRole('button', { name: 'Read all' })).toBeNull();
    expect([...r.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Confirm', 'Correct…', 'Later', 'Discuss', 'Hand to…']);
    fireEvent.click(await ready('Confirm'));
    await waitFor(() => expect(screen.queryByTestId('todo-row')).toBeNull());
    expect(m.answerAsk).toHaveBeenCalledWith(MAP_ID, 'step-r', { action: 'answered', decision: 'Confirm', by: 'Rita' });
  });

  it('Correct… sends the text; the step moves to "Not yet" as correction in progress, and comes back after it', async () => {
    m.fetchAsks.mockResolvedValue(inbox([review()]));
    const { rerender } = render(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    fireEvent.click(await ready('Correct…'));
    expect((screen.getByRole('button', { name: 'Send correction' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('What is wrong'), { target: { value: 'It must be red.' } });
    m.answerAsk.mockResolvedValueOnce(answered(review(), false, 'no access'));
    fireEvent.click(screen.getByRole('button', { name: 'Send correction' }));
    await screen.findByText('Not recorded: #7: no access');
    expect((screen.getByLabelText('What is wrong') as HTMLTextAreaElement).value).toBe('It must be red.');

    m.fetchAsks.mockResolvedValue(inbox([review({}, { waitingFor: [{ nodeId: 'c1', title: 'Correction: It must be red.', mapId: null, correction: true }] })]));
    fireEvent.click(screen.getByRole('button', { name: 'Send correction' }));
    await waitFor(() => expect(screen.getByTestId('todos-not-yet').textContent).toContain('correction in progress: Correction: It must be red.'));
    expect(m.answerAsk).toHaveBeenLastCalledWith(MAP_ID, 'step-r', { action: 'answered', decision: 'Correction: It must be red.', by: 'Rita' });
    expect(screen.queryByTestId('todo-row')).toBeNull();

    m.fetchAsks.mockResolvedValue(inbox([review()]));
    useMindmapStore.setState((s) => ({ asksRev: s.asksRev + 1 }));
    rerender(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    expect(await row()).toBeTruthy();
    expect(screen.queryByTestId('todos-not-yet')).toBeNull();
  });

  it('an AI draft says so and keeps the description a tap away; with nothing drafted the description shows', async () => {
    m.fetchAsks.mockResolvedValue(inbox([review({ idea: null, built: 'The lamp dims.', tested: null, source: 'ai', text: 'We made it dim.' })]));
    render(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    expect(within(await row()).getByTestId('review-draft').textContent).toContain('Draft by AI');
    expect(screen.getByText('The description as written')).toBeTruthy();
    expect(screen.queryByTestId('review-idea')).toBeNull();
    cleanup();
    m.fetchAsks.mockResolvedValue(inbox([review({ idea: null, built: null, tested: null, source: null, text: 'See the folder.' })]));
    render(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    expect(within(await row()).getByTestId('review-blocks').textContent).toBe('See the folder.');
  });
});

describe('Hand to… (Delegate 1/3)', () => {
  const routeTo = (userId: string, userName: string) => ({ userId, userName, anyone: false, whoKnows: null, urgent: false, routedBy: 'u1', routedAt: ASK.pushedAt, source: 'member' as const, notifiedAt: null });
  const VERA = routeTo('v1', 'Vera Viewer');
  beforeEach(() => {
    m.fetchMapMembers.mockResolvedValue({
      members: [
        { userId: 'u1', name: 'Rita Muster', permission: 'admin' },
        { userId: 'v1', name: 'Vera Viewer', permission: 'view' },
        { userId: 'bot', name: 'Fleet', permission: 'edit', kind: 'fleet' },
      ],
    });
    m.routeAsk.mockResolvedValue(VERA);
    m.unrouteAsk.mockResolvedValue({ removed: true });
  });
  const rows = () => screen.queryAllByTestId('todo-row').map((r) => r.querySelector('a')!.textContent);
  const pickVera = async () => {
    const select = (await screen.findByLabelText('Hand to')) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(['Pick a person…', 'Vera Viewer (view access)']);
    fireEvent.change(select, { target: { value: 'v1' } });
  };

  it('one row, then the rest of the map; they move to "Waiting on others"; Take back returns one', async () => {
    m.fetchAsks.mockResolvedValue(inbox([step('a'), step('b'), step('c')]));
    render(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    await screen.findAllByTestId('todo-row');
    await waitFor(() => expect((screen.getAllByRole('button', { name: 'Hand to…' })[0] as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getAllByRole('button', { name: 'Hand to…' })[0]);
    await pickVera();
    expect(m.routeAsk).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Hand it to Vera Viewer' }));
    await waitFor(() => expect(rows()).toEqual(['Step b', 'Step c']));
    expect(m.routeAsk.mock.calls).toEqual([[MAP_ID, 'step-a', { userId: 'v1' }]]);
    expect(screen.getByTestId('question-summary').textContent).toBe('0 questions · 2 to-dos below');
    expect(screen.getByTestId('todos-waiting').textContent).toContain('Waiting on others (1)');
    expect((screen.getByTestId('todos-waiting') as HTMLDetailsElement).open).toBe(false);

    fireEvent.click(await ready('Hand all 2 to…'));
    await pickVera();
    fireEvent.click(screen.getByRole('button', { name: 'Hand all 2 to Vera Viewer' }));
    await waitFor(() => expect(rows()).toEqual([]));
    expect(m.routeAsk.mock.calls.slice(1).map((c) => c[1])).toEqual(['step-b', 'step-c']);
    expect(screen.getByTestId('handed-last').textContent).toContain('2 to-dos → Vera Viewer');
    expect(screen.getByTestId('waiting-person').textContent).toContain('Vera Viewer (3)');
    expect(m.answerAsk).not.toHaveBeenCalled();

    fireEvent.click(within(screen.getAllByTestId('waiting-row')[1]).getByText('Take back'));
    await waitFor(() => expect(rows()).toEqual(['Step c']));
    expect(m.unrouteAsk).toHaveBeenCalledWith(MAP_ID, 'step-c');
    expect(screen.getAllByTestId('waiting-row')).toHaveLength(2);
  });

  it('a row of a group that fails stays, with why; the others go', async () => {
    m.fetchAsks.mockResolvedValue(inbox([step('a'), step('b')]));
    m.routeAsk.mockResolvedValueOnce(VERA).mockRejectedValueOnce(new Error('offline'));
    render(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    fireEvent.click(await ready('Hand all 2 to…'));
    await pickVera();
    fireEvent.click(screen.getByRole('button', { name: 'Hand all 2 to Vera Viewer' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Not handed over — Step b: offline');
    expect(rows()).toEqual(['Step b']);
    expect(screen.getByTestId('handed-last').textContent).toContain('1 to-do → Vera Viewer');
  });

  it('grouped per person; a step routed to me is my to-do, one routed to someone else is not', async () => {
    m.fetchAsks.mockResolvedValue(inbox([step('mine', { route: routeTo('u1', 'Rita Muster') }), step('v', { route: VERA }), step('o', { route: routeTo('o1', 'Otto Other') }), step('v2', { route: VERA })]));
    render(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    await screen.findByTestId('todos-waiting');
    expect(rows()).toEqual(['Step mine']);
    expect(screen.getAllByTestId('waiting-person').map((p) => p.querySelector('h3')!.textContent)).toEqual(['Vera Viewer (2)', 'Otto Other (1)']);
  });

  it('view access: Done and Discuss on what was handed to me, no handing on, nothing of others', async () => {
    m.fetchMyMapAccess.mockResolvedValue(access('view'));
    m.fetchAsks.mockResolvedValue(inbox([step('mine', { route: routeTo('u1', 'Rita Muster') }), step('mine2', { route: routeTo('u1', 'Rita Muster') }), step('v', { route: VERA })]));
    render(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    const [row] = await screen.findAllByTestId('todo-row');
    expect(rows()).toEqual(['Step mine', 'Step mine2']);
    expect([...row.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Done', 'Discuss']);
    expect(screen.queryByText(/Hand all/)).toBeNull();
    expect(screen.queryByTestId('todos-waiting')).toBeNull();
  });
});

describe('Discuss (Questions 6)', () => {
  async function* events(list: api.DiscussEvent[]) {
    for (const e of list) yield e;
  }

  it('talks it through under the card; only Confirm records the proposed answer, in the viewer\'s name', async () => {
    m.fetchAsks.mockResolvedValue(inbox([ask('a'), ask('b')]));
    m.discussAsk
      .mockImplementationOnce(() => events([{ type: 'delta', content: 'The check says CSV: the importer only reads CSV.' }, { type: 'done' }]))
      .mockImplementationOnce(() =>
        events([
          { type: 'tool_call', id: 't1', name: 'search_repo', args: { query: 'xlsx' } },
          { type: 'tool_result', id: 't1', name: 'search_repo', result: 'no match' },
          { type: 'delta', content: 'No XLSX reader in the repo — CSV it is.' },
          { type: 'proposal', proposal: { action: 'answered', decision: 'CSV — XLSX later', next: null, why: 'Only CSV is read today.' } },
          { type: 'done' },
        ]),
      );
    render(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    fireEvent.click(await ready('Discuss'));
    const panel = await screen.findByTestId('question-discuss');
    await waitFor(() => expect(panel.textContent).toContain('the importer only reads CSV'));
    expect(m.discussAsk).toHaveBeenCalledWith(MAP_ID, 'a', [], expect.anything());

    fireEvent.change(screen.getByLabelText('Your message'), { target: { value: 'Are you sure? We want XLSX too' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    const proposal = await screen.findByTestId('discuss-proposal');
    expect(proposal.textContent).toContain('CSV — XLSX later');
    expect(proposal.textContent).toContain('Only CSV is read today.');
    expect(panel.textContent).toContain('Looked at the repo “xlsx”');
    // The second turn carries the whole conversation, opening and tool results included.
    const sent = m.discussAsk.mock.calls[1][2];
    expect(sent.map((t) => t.role)).toEqual(['user', 'assistant', 'user']);
    expect(sent[2].content).toBe('Are you sure? We want XLSX too');
    expect(m.answerAsk).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(m.answerAsk).toHaveBeenCalledWith(MAP_ID, 'a', { action: 'answered', decision: 'CSV — XLSX later', by: 'Rita' }));
    await waitFor(() => expect(screen.getByTestId('question-card').textContent).toContain('What about b?'));
    expect(screen.getByTestId('question-last').textContent).toContain('CSV — XLSX later');
  });

  it('Not yet keeps talking; a re-check request is said; an error shows', async () => {
    m.fetchAsks.mockResolvedValue(inbox([ask('a')]));
    m.discussAsk.mockImplementationOnce(() =>
      events([
        { type: 'recheck', recheck: { question: 'Is OAuth live on support1?', requestedBy: 'Rita', requestedAt: ASK.pushedAt } },
        { type: 'proposal', proposal: { action: 'later', decision: null, next: null, why: 'Wait for the check.' } },
        { type: 'error', message: 'Claude is out' },
      ]),
    );
    render(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    fireEvent.click(await ready('Discuss'));
    expect((await screen.findByTestId('discuss-recheck')).textContent).toContain('Is OAuth live on support1?');
    expect((await screen.findByRole('alert')).textContent).toContain('Claude is out');
    fireEvent.click(screen.getByRole('button', { name: 'Not yet' }));
    expect(screen.queryByTestId('discuss-proposal')).toBeNull();
    expect(m.answerAsk).not.toHaveBeenCalled();
  });

  it('opens under a to-do row; Confirm records the new next step and the row goes', async () => {
    m.fetchAsks.mockResolvedValue(inbox([step('a'), step('b')]));
    m.discussAsk.mockImplementationOnce(() =>
      events([
        { type: 'delta', content: 'Only the sign-off is left.' },
        { type: 'proposal', proposal: { action: 'answered', decision: 'Sign off section 4', next: 'mine', why: 'The rest is merged.' } },
        { type: 'done' },
      ]),
    );
    render(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    const row = (await screen.findAllByTestId('todo-row'))[1];
    const button = (name: string) => within(row).getByRole('button', { name }) as HTMLButtonElement;
    await waitFor(() => expect(button('Discuss').disabled).toBe(false));
    fireEvent.click(button('Discuss'));
    const panel = await within(row).findByTestId('question-discuss');
    await waitFor(() => expect(panel.textContent).toContain('Only the sign-off is left.'));
    expect(m.discussAsk).toHaveBeenCalledWith(MAP_ID, 'step-b', [], expect.anything());
    expect(screen.getAllByTestId('question-discuss')).toHaveLength(1);
    expect(m.answerAsk).not.toHaveBeenCalled();
    fireEvent.click(button('Confirm'));
    await waitFor(() => expect(screen.getAllByTestId('todo-row')).toHaveLength(1));
    expect(m.answerAsk).toHaveBeenCalledWith(MAP_ID, 'step-b', { action: 'answered', decision: 'Sign off section 4', by: 'Rita', next: 'mine' });
    expect(screen.getByTestId('todo-last').textContent).toContain('Sign off section 4');
  });

  it('a re-check asked earlier shows on the card', async () => {
    m.fetchAsks.mockResolvedValue(inbox([ask('a', { recheck: { question: 'Is OAuth live?', requestedBy: 'Dan', requestedAt: ASK.pushedAt } })]));
    render(<QuestionsPage scope={{ mapId: MAP_ID }} />);
    expect((await screen.findByTestId('question-recheck')).textContent).toContain('Is OAuth live?');
  });

  it('a failed turn leaves no gap: the person\'s messages are joined', () => {
    expect(
      withoutGaps([
        { role: 'user', content: 'a' },
        { role: 'assistant', content: '', toolCalls: [] },
        { role: 'user', content: 'b' },
      ]),
    ).toEqual([{ role: 'user', content: 'a\n\nb' }]);
  });
});

describe('QuestionsBadge', () => {
  it('counts the open questions and links to the page; nothing at none', async () => {
    m.fetchAsks.mockResolvedValue(inbox([ask('a'), ask('b')]));
    render(<QuestionsBadge scope={{ mapId: MAP_ID }} />);
    const badge = await screen.findByTestId('questions-badge');
    expect(badge.textContent).toBe('2 questions');
    expect(badge.getAttribute('href')).toBe(`/?questions=${MAP_ID}`);
    cleanup();
    m.fetchAsks.mockClear();
    m.fetchAsks.mockResolvedValue(inbox([]));
    render(<QuestionsBadge scope={{ mapId: MAP_ID }} />);
    await waitFor(() => expect(m.fetchAsks).toHaveBeenCalled());
    expect(screen.queryByTestId('questions-badge')).toBeNull();
  });
});
