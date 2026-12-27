/**
 * Questions one at a time in a browser: from the header count to the last
 * answer, at phone (390 px) and desktop width. This file plays the server.
 * SHOTS=<dir> also writes screenshots.
 */
import { expect, test, type Page } from '@playwright/test';
import type { AskRow } from '@mindblown/core';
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

async function serve(page: Page) {
  const answers: Array<{ path: string; body: unknown }> = [];
  let open = [...ASKS];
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
      return json({ ask: { ...row, status: 'answered', writes: [] }, plan: {}, ok: true, node: null });
    }
    if (path === `${M}/asks/step-s0/discuss`) {
      const events = [
        ['delta', { content: 'The bench test is merged; only the run with the watch is left.' }],
        ['proposal', { proposal: { action: 'answered', decision: 'Run it once with the watch', next: 'mine', why: 'It needs the device.' } }],
        ['done', {}],
      ];
      return route.fulfill({ contentType: 'text/event-stream', body: events.map(([type, data]) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`).join('') });
    }
    if (path === '/api/auth/me') return json({ id: 'u1', name: 'Kim', email: 'kim@example.com' });
    if (path === '/api/maps') return json([{ id: MAP_ID, name: 'Harbour', computedProgress: 0, healthSignal: 'on_track' }]);
    if (path === M)
      return json({
        map: { id: MAP_ID, workspaceId: 'w1', name: 'Harbour', description: '', rootNodeId: 'root', createdBy: 'u1', effortUnit: 'days', statusWorkflow: WORKFLOW, customFieldDefs: [], healthThreshold: 0.2, phases: [], baselines: [], dispatchGate: [], aiPolicy: 'any', setupCompletedAt: '2026-01-01T00:00:00Z' },
        nodes: [{ ...makeNode('root', { parentId: null, text: 'Harbour', approval: null }), computedEffort: 0, computedProgress: 0, healthSignal: 'on_track' }],
      });
    if (path === `${M}/access`) return json({ permission: 'edit', roleLabel: null, invitedByName: null, welcome: false });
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
      // Discuss sits beside Done and Later; its panel opens below them, as wide as the row.
      const todo = page.getByTestId('todo-row').first();
      const box = async (name: string) => (await todo.getByRole('button', { name, exact: true }).boundingBox())!;
      expect((await box('Discuss')).y).toBe((await box('Done')).y);
      expect((await box('Later')).y).toBe((await box('Done')).y);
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
  });
}
