/**
 * Questions one at a time in a browser: from the header count to the last
 * answer, at phone (390 px) and desktop width. This file plays the server.
 * SHOTS=<dir> also writes screenshots.
 */
import { expect, test, type Page } from '@playwright/test';
import type { AskRow, PrWaiting } from '@mindblown/core';
import { ASK, MAP_ID, WORKFLOW, makeNode } from '../src/__tests__/needsYouFixtures.js';

const M = `/api/maps/${MAP_ID}`;
const check = { verdict: 'recommend', recommendation: 'Recharts', reason: 'The cockpit already uses it, and visx would add 80 kB.', evidence: ['package.json: recharts 2.12', 'bundle report: +80 kB with visx'], checkedAt: new Date(Date.now() - 2.1 * 3_600_000).toISOString(), checkedBy: 'check pass', stale: null } as const;
const ask = (id: string, question: string, extra: Partial<AskRow> = {}): AskRow => ({ ...ASK, check, ...extra, ask: { ...ASK.ask, id, question } });
const ASKS = [
  ask('q1', 'Recharts or visx?'),
  ask('q2', `The export needs your call. ${'The old format drops the notes and the new one is not read by the importer yet. '.repeat(8)}`),
  ask('q3', 'Which colours?', { check: null }),
  ask('q4', 'Still needed?', { check: { ...check, verdict: 'moot', recommendation: null, reason: 'The chart page was dropped.' } }),
  ...['Garmin live test', 'Review the installer text'].map((t, i): AskRow => ({
    ...ASK,
    ask: { ...ASK.ask, id: `step-s${i}`, title: t, question: `Next step: ${t} on the bench. ${'Note what differs from the last run. '.repeat(i * 10)}`, options: ['Done', 'Fleet can do it'], hint: 'ops-task', unblocks: { ...ASK.ask.unblocks, node_id: `s${i}` } },
  })),
  { ...ASK, ask: { ...ASK.ask, id: 'blocker-b1', title: 'TPM test', question: 'Blocked: the test needs a TPM', options: ['Fleet can fix it', 'Unblocked', 'Done'], hint: 'ops-task' } },
];

const KIM = { id: 'u1', name: 'Kim', email: 'kim@example.com', permission: 'admin' };
const SAM = { id: 'u2', name: 'Sam Reader', email: 'sam@example.com', permission: 'view' };

/** A PR waiting to merge (Questions 10); `merge` answers its POST …/pr/merge, one reply per call. */
interface ServedPr {
  row: PrWaiting;
  headSha: string;
  merge: Array<{ status: number; body: unknown }>;
}

/** `who.me` is the signed-in person; a spec may switch it between page loads. */
async function serve(page: Page, asks: AskRow[] = ASKS, who = { me: KIM }, prs: ServedPr[] = []) {
  const answers: Array<{ path: string; body: unknown }> = [];
  let open = [...asks];
  await page.addInitScript(() => localStorage.setItem('mindblown_token', 'x'));
  await page.routeWebSocket(/\/ws\//, () => {});
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const json = (data: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    const hit = path.match(new RegExp(`^${M}/asks/([\\w-]+)/answer$`));
    if (hit) {
      const row = open.find((r) => r.ask.id === hit[1])!;
      open = open.filter((r) => r !== row);
      const body = route.request().postDataJSON();
      answers.push({ path, body });
      // A review's correction (Delegate 3/3): the step stays open and waits for the new ticket.
      if (/^Correction: /.test(body.decision ?? '')) open = [...open, { ...row, ask: { ...row.ask, waitingFor: [{ nodeId: 'fix', title: body.decision, mapId: null, correction: true }] } }];
      return json({ ask: { ...row, status: 'answered', writes: [] }, plan: {}, ok: true, node: null });
    }
    const stepped = path.match(new RegExp(`^${M}/asks/([\\w-]+)/step$`));
    if (stepped) {
      const body = route.request().postDataJSON() as { step: string; doneMeans: string };
      const step = { yourStep: body.step, doneMeans: body.doneMeans, draft: { yourStep: false, doneMeans: false }, about: null };
      open = open.map((r) => (r.ask.id === stepped[1] ? { ...r, ask: { ...r.ask, step } } : r));
      return json({ step });
    }
    const routed = path.match(new RegExp(`^${M}/asks/([\\w-]+)/route$`));
    if (routed) {
      const to = route.request().method() === 'PUT' ? [KIM, SAM].find((p) => p.id === route.request().postDataJSON().userId)! : null;
      const view = to && { userId: to.id, userName: to.name, anyone: false, whoKnows: null, urgent: false, routedBy: who.me.id, routedAt: new Date().toISOString(), source: 'member' as const, notifiedAt: null };
      open = open.map((r) => (r.ask.id === routed[1] ? { ...r, route: view } : r));
      return json(view ? { route: view } : { removed: true });
    }
    if (path === `${M}/members`) return json({ members: [KIM, SAM].map((p) => ({ userId: p.id, name: p.name, permission: p.permission })) });
    if (path === `${M}/asks/step-s0/discuss`) {
      const events = [
        ['delta', { content: 'The bench test is merged; only the run with the watch is left.' }],
        ['proposal', { proposal: { action: 'answered', decision: 'Run it once with the watch', next: 'mine', why: 'It needs the device.' } }],
        ['done', {}],
      ];
      return route.fulfill({ contentType: 'text/event-stream', body: events.map(([type, data]) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`).join('') });
    }
    if (path === `${M}/prs/waiting`) return json({ items: prs.map((p) => p.row), now: ASK.pushedAt });
    const prHit = path.match(new RegExp(`^${M}/nodes/([\\w-]+)/(pr|pr/merge|pr/discuss|merge-review)$`));
    const pr = prHit && prs.find((p) => p.row.nodeId === prHit[1]);
    if (pr && prHit[2] === 'pr') return json({ ...pr.row, headSha: pr.headSha, title: pr.row.title, risk: null, approval: null, hold: null, checks: [], files: [] });
    if (pr && prHit[2] === 'merge-review') return json({ ...pr.row.risk, summary: 'Adds one column; old rows read as empty.' });
    if (pr && prHit[2] === 'pr/merge') {
      const body = route.request().postDataJSON();
      answers.push({ path, body });
      const reply = pr.merge.shift()!;
      if ((reply.body as { merged?: boolean }).merged) prs.splice(prs.indexOf(pr), 1);
      return json(reply.body, reply.status);
    }
    if (pr && prHit[2] === 'pr/discuss') {
      const events = [
        ['delta', { content: 'It adds a nullable column; nothing reads it yet.' }],
        ['proposal', { proposal: { decision: 'Merge', why: 'CI is green and the change is additive.' } }],
        ['done', {}],
      ];
      return route.fulfill({ contentType: 'text/event-stream', body: events.map(([type, data]) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`).join('') });
    }
    if (path === '/api/auth/me') return json({ id: who.me.id, name: who.me.name, email: who.me.email });
    if (path === '/api/maps') return json([{ id: MAP_ID, name: 'Harbour', computedProgress: 0, healthSignal: 'on_track' }]);
    if (path === M)
      return json({
        map: { id: MAP_ID, workspaceId: 'w1', name: 'Harbour', description: '', rootNodeId: 'root', createdBy: 'u1', effortUnit: 'days', statusWorkflow: WORKFLOW, customFieldDefs: [], healthThreshold: 0.2, phases: [], baselines: [], dispatchGate: [], aiPolicy: 'any', setupCompletedAt: '2026-01-01T00:00:00Z' },
        nodes: [{ ...makeNode('root', { parentId: null, text: 'Harbour', approval: null }), computedEffort: 0, computedProgress: 0, healthSignal: 'on_track' }],
      });
    if (path === `${M}/access`) return json({ permission: who.me.permission, roleLabel: null, invitedByName: null, welcome: false });
    if (path === `${M}/asks`) return json({ items: open, counts: {}, pushedAt: ASK.pushedAt, meta: null, now: ASK.pushedAt });
    if (path === '/api/approvals') return json({ items: [{ mapId: MAP_ID, canApprove: true }] });
    if (path === '/api/cycles' || path === '/api/versions') return json([]);
    return json({ error: { code: 'NOT_FOUND', message: 'not in this test' } }, 404);
  });
  return answers;
}

for (const s of [
  { name: 'phone', shell: 'phone-app', use: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } },
  { name: 'desktop', shell: 'app', use: { viewport: { width: 1280, height: 900 } } },
]) {
  test.describe(s.name, () => {
    test.use(s.use);
    test('badge, then every question to the end', async ({ page }) => {
      const answers = await serve(page);
      const shot = async (name: string) => {
        if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${s.name}-${name}.png` });
      };
      await page.goto(`/e2e/harness.html?shell=${s.shell}&map=${MAP_ID}&view=kanban`);
      const badge = page.getByTestId('questions-badge');
      await expect(badge).toHaveText('4 questions');
      await expect(badge).toBeInViewport();
      await shot('badge');
      const href = (await badge.getAttribute('href'))!;
      expect(href).toBe(`/?questions=${MAP_ID}`);
      // The app is at / — here it is behind the harness page.
      await page.goto(`/e2e/harness.html?shell=${s.shell}&${href.slice(2)}`);

      const card = page.getByTestId('question-card');
      await expect(card).toContainText('Recharts or visx?');
      await expect(card).toContainText('checked 2 h ago');
      await expect(page.getByTestId('question-progress')).toHaveText('1 of 4');
      await expect(page.getByTestId('question-summary')).toHaveText('4 questions · 2 to-dos below');
      await expect(card.getByText('package.json: recharts 2.12')).toBeHidden();
      await card.getByText('Evidence (2)').click();
      await expect(card.getByText('package.json: recharts 2.12')).toBeVisible();
      await expect(page.getByTestId('question-yes')).toBeInViewport();
      const overflow = () => page.evaluate(() => document.scrollingElement!.scrollWidth - document.scrollingElement!.clientWidth);
      expect(await overflow()).toBe(0);
      await shot('question');
      await page.getByTestId('question-yes').click();

      // A long question does not push the answer off the screen.
      await expect(page.getByTestId('question-progress')).toHaveText('2 of 4');
      await expect(page.getByTestId('question-yes')).toBeInViewport();
      await card.getByRole('button', { name: 'Other…' }).click();
      await card.getByRole('button', { name: 'visx' }).click();
      await shot('other');
      await card.getByTestId('question-send').click();

      await expect(card).toContainText('No recommendation yet');
      expect(await overflow()).toBe(0);
      await shot('no-recommendation');
      await card.getByRole('button', { name: 'Later' }).click();

      await expect(card).toContainText('Blocked: the test needs a TPM');
      await shot('blocker');
      await card.getByRole('button', { name: 'Unblocked' }).click();
      await card.getByTestId('question-send').click();
      await expect(page.getByTestId('questions-done')).toContainText('2 to-dos still waiting');
      expect(await overflow()).toBe(0);
      await page.getByRole('button', { name: '2 to-dos below' }).click();
      await expect(page.getByTestId('todo-row')).toHaveCount(2);
      await shot('todos');
      // Hand to… and Discuss sit beside Done and Later; its panel opens below them, as wide as the row.
      const todo = page.getByTestId('todo-row').first();
      const box = async (name: string) => (await todo.getByRole('button', { name, exact: true }).boundingBox())!;
      // Read in one go: the page is still scrolling to the list.
      const tops = await todo.getByRole('button').evaluateAll((bs) => bs.map((b) => `${b.textContent} ${b.getBoundingClientRect().y - bs[0].getBoundingClientRect().y}`));
      expect(tops).toEqual(['Done 0', 'Later 0', 'Discuss 0', 'Hand to… 0']);
      await todo.getByRole('button', { name: 'Discuss' }).click();
      const panel = todo.getByTestId('question-discuss');
      await expect(panel).toContainText('only the run with the watch is left');
      const [p, r] = [(await panel.boundingBox())!, (await todo.boundingBox())!];
      expect(p.y).toBeGreaterThanOrEqual((await box('Done')).y + (await box('Done')).height);
      expect(p.width).toBeGreaterThan(r.width - 40);
      expect(await overflow()).toBe(0);
      await shot('todo-discuss');
      await panel.getByRole('button', { name: 'Confirm' }).click();
      await expect(page.getByTestId('todo-row')).toHaveCount(1);
      await expect(page.getByTestId('todo-last')).toContainText('Run it once with the watch');
      await page.getByTestId('todo-row').first().getByRole('button', { name: 'Done' }).click();
      await expect(page.getByTestId('todo-row')).toHaveCount(0);
      await page.getByText('1 not asked: moot').click();
      await expect(page.getByText('The chart page was dropped.')).toBeVisible();
      await shot('done');
      expect(answers.map((a) => a.body)).toEqual([
        { action: 'answered', decision: 'Recharts', by: 'Kim' },
        { action: 'answered', decision: 'visx', by: 'Kim' },
        { action: 'later', by: 'Kim' },
        { action: 'answered', decision: 'Unblocked', by: 'Kim' },
        { action: 'answered', decision: 'Run it once with the watch', by: 'Kim', next: 'mine' },
        { action: 'answered', decision: 'Done', by: 'Kim' },
      ]);
    });

    test('hand one step, then a group of two; the member does one; take one back', async ({ page }) => {
      const steps = ['Bench test', 'Sign the form', 'Order parts'].map((t, i): AskRow => ({ ...ASKS[4], ask: { ...ASKS[4].ask, id: `step-h${i}`, title: t, question: `Next step: ${t}`, unblocks: { ...ASK.ask.unblocks, node_id: `h${i}` } } }));
      const who = { me: KIM };
      const answers = await serve(page, steps, who);
      const deck = `/e2e/harness.html?shell=${s.shell}&questions=${MAP_ID}`;
      const rows = page.getByTestId('todo-row');
      const waiting = page.getByTestId('todos-waiting');
      const overflow = () => page.evaluate(() => document.scrollingElement!.scrollWidth - document.scrollingElement!.clientWidth);
      const shot = async (name: string) => {
        if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${s.name}-${name}.png`, fullPage: true });
      };
      await page.goto(deck);
      await expect(rows).toHaveCount(3);
      await rows.first().getByRole('button', { name: 'Hand to…' }).click();
      await page.getByLabel('Hand to').selectOption('u2');
      expect(await overflow()).toBe(0);
      await shot('hand-one');
      await page.getByRole('button', { name: 'Hand it to Sam Reader' }).click();
      await expect(rows).toHaveCount(2);
      await expect(page.getByTestId('question-summary')).toHaveText('2 to-dos below');
      await page.getByRole('button', { name: 'Hand all 2 to…' }).click();
      await page.getByLabel('Hand to').selectOption('u2');
      await shot('hand-group');
      await page.getByRole('button', { name: 'Hand all 2 to Sam Reader' }).click();
      await expect(rows).toHaveCount(0);
      await expect(waiting.locator('summary')).toHaveText('Waiting on others (3)');
      await expect(page.getByTestId('waiting-row').first()).toBeHidden();

      // Sam, view access: all three on the deck and on My page; Done works.
      who.me = SAM;
      await page.goto(`/e2e/harness.html?shell=app&map=${MAP_ID}&view=me`);
      await page.getByRole('button', { name: 'Answer', exact: true }).click();
      await expect(page.getByTestId('waiting-ask')).toHaveCount(3);
      await page.goto(deck);
      await expect(rows).toHaveCount(3);
      await expect(waiting).toHaveCount(0);
      await expect(rows.first().getByRole('button', { name: 'Hand to…' })).toHaveCount(0);
      await rows.first().getByRole('button', { name: 'Done' }).click();
      await expect(rows).toHaveCount(2);
      expect(answers.map((a) => a.path)).toEqual([`${M}/asks/step-h0/answer`]);

      who.me = KIM;
      await page.goto(deck);
      await waiting.locator('summary').click();
      await expect(page.getByTestId('waiting-person')).toContainText('Sam Reader (2)');
      expect(await overflow()).toBe(0);
      await shot('waiting');
      await page.getByTestId('waiting-row').first().getByRole('button', { name: 'Take back' }).click();
      await expect(rows).toHaveCount(1);
      await expect(rows).toContainText('Sign the form');
      await expect(waiting.locator('summary')).toHaveText('Waiting on others (1)');
    });

    test('a review: the reviewer reads the three blocks on My page, corrects, and confirms once the correction is done (Delegate 3/3)', async ({ page }) => {
      const review: AskRow = {
        ...ASKS[4],
        route: { userId: SAM.id, userName: SAM.name, anyone: false, whoKnows: null, urgent: false, routedBy: KIM.id, routedAt: ASK.pushedAt, source: 'member', notifiedAt: null },
        ask: {
          ...ASKS[4].ask,
          id: 'step-r',
          title: 'Check the lamp',
          question: 'Compare it',
          options: ['Confirm', 'Correction'],
          unblocks: { ...ASK.ask.unblocks, node_id: 'r' },
          review: { idea: 'A lamp that dims in the evening.', built: `A dimmer. ${'It fades over ten minutes and remembers the last level. '.repeat(8)}`, tested: 'Three evenings on the bench.', source: 'text', text: null },
        },
      };
      const answers = await serve(page, [review], { me: SAM });
      const overflow = () => page.evaluate(() => document.scrollingElement!.scrollWidth - document.scrollingElement!.clientWidth);
      const shot = async (name: string) => {
        if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${s.name}-${name}.png`, fullPage: true });
      };
      await page.goto(`/e2e/harness.html?shell=app&map=${MAP_ID}&view=me`);
      await page.getByRole('button', { name: 'Answer', exact: true }).click();
      const card = page.getByTestId('waiting-ask');
      for (const [block, text] of [['idea', 'A lamp that dims'], ['built', 'A dimmer.'], ['tested', 'Three evenings']]) await expect(card.getByTestId(`review-${block}`)).toContainText(text);
      await shot('review-my-page');
      await card.getByRole('button', { name: 'Read all' }).click();
      await card.getByRole('button', { name: 'Correct…' }).click();
      await card.getByLabel('What is wrong').fill('It should fade over thirty minutes.');
      const [box, field] = [(await card.boundingBox())!, (await card.getByLabel('What is wrong').boundingBox())!];
      expect(field.x + field.width).toBeLessThanOrEqual(box.x + box.width);
      await shot('review-correct');
      await card.getByRole('button', { name: 'Send correction' }).click();
      await expect(card).toHaveCount(0);
      const fold = page.getByTestId('waiting-not-yet');
      await fold.locator('summary').click();
      await expect(fold).toContainText('correction in progress: Correction: It should fade over thirty minutes.');
      await shot('review-in-progress');

      // The correction is done: asked again, here on the deck.
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      const later = await serve(page, [review], { me: SAM });
      await page.goto(`/e2e/harness.html?shell=${s.shell}&questions=${MAP_ID}`);
      const row = page.getByTestId('todo-row');
      await expect(row.getByTestId('review-tested')).toContainText('Three evenings');
      expect(await overflow()).toBe(0);
      await shot('review-deck');
      await row.getByRole('button', { name: 'Confirm' }).click();
      await expect(row).toHaveCount(0);
      expect([...answers, ...later].map((a) => (a.body as { decision: string }).decision)).toEqual(['Correction: It should fade over thirty minutes.', 'Confirm']);
    });

    test('a to-do says Your step and Done means; the AI draft is corrected in place, on the deck and My page (Questions 11)', async ({ page }) => {
      const row = (id: string, title: string, step: AskRow['ask']['step']): AskRow => ({ ...ASKS[4], ask: { ...ASKS[4].ask, id: `step-${id}`, title, step, answerer: 'Kim', unblocks: { ...ASK.ask.unblocks, node_id: id } } });
      const none = { yourStep: false, doneMeans: false };
      await serve(page, [
        row('a', 'Permission live test', { yourStep: "Open the desktop app, trigger a permission prompt, answer 'always', restart, check it is remembered.", doneMeans: 'The second start does not ask again.', draft: { yourStep: true, doneMeans: true }, about: null }),
        row('b', 'Stage check', { yourStep: null, doneMeans: null, draft: none, about: 'Stage 1a, built as described.' }),
      ]);
      const overflow = () => page.evaluate(() => document.scrollingElement!.scrollWidth - document.scrollingElement!.clientWidth);
      const shot = async (name: string) => {
        if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${s.name}-${name}.png`, fullPage: true });
      };
      await page.goto(`/e2e/harness.html?shell=${s.shell}&questions=${MAP_ID}`);
      const [first, second] = [page.getByTestId('todo-row').nth(0), page.getByTestId('todo-row').nth(1)];
      await expect(first.getByTestId('your-step')).toContainText('Open the desktop app');
      await expect(first.getByTestId('done-means')).toContainText('does not ask again');
      await expect(first.getByTestId('step-draft')).toHaveText('drafted by AI');
      await expect(second.getByTestId('your-step')).toContainText('Unclear what is left');
      expect(await overflow()).toBe(0);
      await shot('step-lines');
      await first.getByRole('button', { name: 'Edit your step' }).click();
      await first.getByLabel('Your step').fill('Restart the app twice.');
      const [box, field] = [(await first.boundingBox())!, (await first.getByLabel('Your step').boundingBox())!];
      expect(field.x + field.width).toBeLessThanOrEqual(box.x + box.width);
      await shot('step-edit');
      await first.getByRole('button', { name: 'Save' }).click();
      await expect(first.getByTestId('your-step')).toContainText('Restart the app twice.');
      await expect(first.getByTestId('step-draft')).toHaveCount(0);

      await page.goto(`/e2e/harness.html?shell=app&map=${MAP_ID}&view=me`);
      await page.getByRole('button', { name: 'Answer', exact: true }).click();
      await expect(page.getByTestId('waiting-ask').first().getByTestId('your-step')).toContainText('Restart the app twice.');
      await expect(page.getByTestId('waiting-ask').first().getByTestId('done-means')).toBeVisible();
      await shot('step-my-page');
    });

    test('a step waiting for an open ticket is "Not yet", outside the counts; back in the list once that ticket is done (Delegate 2/3)', async ({ page }) => {
      const step = (id: string, title: string, waitingFor?: AskRow['ask']['waitingFor']): AskRow => ({
        ...ASKS[4],
        ask: { ...ASKS[4].ask, id: `step-${id}`, title, question: `Next step: ${title}`, unblocks: { ...ASK.ask.unblocks, node_id: id }, ...(waitingFor ? { waitingFor } : {}) },
      });
      const lab = [{ nodeId: 'lab-a', title: `Lab check of stage A ${'with the long sensor run '.repeat(3)}`, mapId: null }];
      await serve(page, [step('a', 'Order parts'), step('b', 'Confirm stage B', lab)]);
      const deck = `/e2e/harness.html?shell=${s.shell}&questions=${MAP_ID}`;
      const overflow = () => page.evaluate(() => document.scrollingElement!.scrollWidth - document.scrollingElement!.clientWidth);
      await page.goto(deck);
      await expect(page.getByTestId('todo-row')).toHaveCount(1);
      await expect(page.getByTestId('question-summary')).toHaveText('1 to-do below');
      const fold = page.getByTestId('todos-not-yet');
      await expect(fold.locator('summary')).toHaveText('Not yet (1)');
      await expect(page.getByTestId('not-yet-row')).toBeHidden();
      await fold.locator('summary').click();
      const row = page.getByTestId('not-yet-row');
      await expect(row.getByTestId('waiting-for')).toContainText('waiting for: Lab check of stage A');
      await expect(row.getByRole('link', { name: /Lab check of stage A/ })).toHaveAttribute('href', `/?map=${MAP_ID}&node=lab-a`);
      expect(await overflow()).toBe(0);
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${s.name}-not-yet.png`, fullPage: true });

      // Lab check A is done: the server lists B without waitingFor — a to-do again.
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      await serve(page, [step('a', 'Order parts'), step('b', 'Confirm stage B')]);
      await page.goto(deck);
      await expect(page.getByTestId('todo-row')).toHaveCount(2);
      await expect(page.getByTestId('question-summary')).toHaveText('2 to-dos below');
      await expect(page.getByTestId('todos-not-yet')).toHaveCount(0);
    });

    test('PRs to merge on top: a refusal stays on the row, Merge merges, while CI runs it merges when green; Discuss proposes Merge (Questions 10)', async ({ page }) => {
      const since = new Date(Date.now() - 5 * 3_600_000).toISOString();
      const row = (nodeId: string, number: number, title: string, ci: PrWaiting['ci']): PrWaiting => ({
        mapId: MAP_ID, mapName: 'Harbour', nodeId, ticket: title, repo: 'o/r', number, url: `https://github.com/o/r/pull/${number}`, title, ci,
        waits: 'Needs a human merge', risk: { tier: 'high', reasons: ['touches the database schema', 'changes the migration runner'], headSha: 'abc1234def' }, approval: null, hold: null, since, canMerge: true,
      });
      const refused = { merged: false, code: 'HEAD_MOVED', message: "PR #21's head is now 9999999999, not abc1234def — someone pushed since you read it." };
      const prs: ServedPr[] = [
        { row: row('pr-a', 21, `Export the harbour schedule as CSV ${'with every berth, every tide window and the pilot roster '.repeat(2)}`, 'success'), headSha: 'abc1234def', merge: [{ status: 409, body: { ...refused, error: { code: 'HEAD_MOVED', message: refused.message } } }, { status: 200, body: { merged: true, repo: 'o/r', number: 21 } }] },
        { row: row('pr-b', 22, 'Pilot roster sync', 'pending'), headSha: 'bbb2222eee', merge: [{ status: 200, body: { merged: false, approved: true, repo: 'o/r', number: 22, headSha: 'bbb2222eee', approvedAt: since, expiresAt: since } }] },
      ];
      const answers = await serve(page, [ASKS[0]], { me: KIM }, prs);
      const overflow = () => page.evaluate(() => document.scrollingElement!.scrollWidth - document.scrollingElement!.clientWidth);
      const shot = async (name: string) => {
        if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${s.name}-${name}.png`, fullPage: true });
      };
      await page.goto(`/e2e/harness.html?shell=${s.shell}&questions=${MAP_ID}`);
      const section = page.getByTestId('prs-to-merge');
      const rows = page.getByTestId('pr-row');
      await expect(section.locator('h2')).toHaveText('To merge (2)');
      await expect(page.getByTestId('question-summary')).toHaveText('2 PRs to merge · 1 question');
      const [top, deck] = [(await section.boundingBox())!, (await page.getByTestId('question-card').boundingBox())!];
      expect(top.y).toBeLessThan(deck.y);
      const a = rows.first();
      await expect(a).toContainText('Adds one column; old rows read as empty.');
      for (const t of ['Harbour · #21', 'waiting 5 h', 'Needs a human merge', 'CI green', 'Risk: high', 'Why high (2)']) await expect(a).toContainText(t);
      expect(await overflow()).toBe(0);
      for (const name of ['Merge', 'Open PR', 'Discuss']) expect((await a.getByRole(name === 'Open PR' ? 'link' : 'button', { name, exact: true }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await shot('prs');

      await a.getByRole('button', { name: 'Merge', exact: true }).click();
      await expect(a.getByTestId('pr-refusal')).toHaveText(`Not merged: ${refused.message}`);
      await expect(rows).toHaveCount(2);
      expect(await overflow()).toBe(0);
      await shot('pr-refused');

      const b = rows.nth(1);
      await b.getByRole('button', { name: 'Merge when green' }).click();
      await expect(b.getByTestId('pr-approval')).toHaveText('Merges when CI is green');

      await a.getByRole('button', { name: 'Discuss' }).click();
      const panel = a.getByTestId('question-discuss');
      await expect(panel).toContainText('nothing reads it yet');
      expect(await overflow()).toBe(0);
      await shot('pr-discuss');
      await panel.getByRole('button', { name: 'Confirm' }).click();
      await expect(rows).toHaveCount(1);
      await expect(page.getByTestId('pr-last')).toContainText('#21');
      expect(answers.map((x) => [x.path, x.body])).toEqual([
        [`${M}/nodes/pr-a/pr/merge`, { expectedHeadSha: 'abc1234def' }],
        [`${M}/nodes/pr-b/pr/merge`, { expectedHeadSha: 'bbb2222eee', whenCiPasses: true }],
        [`${M}/nodes/pr-a/pr/merge`, { expectedHeadSha: 'abc1234def' }],
      ]);
    });
  });
}
