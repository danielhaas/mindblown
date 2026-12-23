/**
 * Saving a wiki page in a browser, on a desktop and a phone: live at once,
 * and saved but waiting (also after a reload). This file plays the server;
 * the data is made up. `SHOTS=<dir>` also saves pictures.
 */
import { expect, test, type Page } from '@playwright/test';
import { makeNode, MAP_ID, WORKFLOW } from '../src/__tests__/needsYouFixtures.js';

const REASON = 'waits for approval';
const pr = (number: number) => ({ number, url: `https://example.com/r/pulls/${number}` });

async function open(page: Page, needsApproval: boolean) {
  const files: Record<string, string> = {
    'README.md': '# Harbour',
    'docs/berth-prices.md': '# Berth prices\n\nA berth costs 30 a night, up to 12 metres.',
    'docs/winter-storage.md': '# Winter storage\n\nBoats come out in October.',
  };
  const waiting: Array<{ id: string; path: string; text: string; created: boolean }> = [];
  await page.routeWebSocket(/\/ws\//, () => {});
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const json = (data: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    const rest = url.pathname.replace(`/api/maps/${MAP_ID}`, '');
    if (rest === '/docs/file') {
      const path = url.searchParams.get('path')!;
      return json({ path, sha: `sha-${files[path]}`, size: 20, text: files[path], utf8: true, webUrl: `https://example.com/r/blob/main/${path}` });
    }
    if (rest === '/docs/propose') {
      const { path, text, baseSha } = route.request().postDataJSON();
      if (needsApproval) waiting.push({ id: `c${waiting.length}`, path, text, created: baseSha === null });
      else files[path] = text;
      return json({ path, branch: 'b', commitSha: 'c', pullRequest: pr(waiting.length), live: !needsApproval, ...(needsApproval ? { reason: REASON } : {}) }, 201);
    }
    if (rest === '/docs/waiting-changes') {
      return json({
        items: waiting.map((w, i) => ({ id: w.id, path: w.path, source: 'edit', quote: null, pr: pr(i + 1), edit: { title: w.text.split('\n')[0].slice(2), created: w.created, reason: REASON, by: 'Kim' } })),
      });
    }
    const one = waiting.find((w) => rest === `/docs/waiting-changes/${w.id}`);
    if (one) return json({ id: one.id, path: one.path, text: one.text });
    const known: Record<string, unknown> = {
      '': {
        map: { id: MAP_ID, workspaceId: 'w1', name: 'Harbour', description: 'Harbour books berths for visiting boats.', rootNodeId: 'root', createdBy: 'u9', effortUnit: 'days', statusWorkflow: WORKFLOW, customFieldDefs: [], defaultLayout: 'tree', healthThreshold: 0.2, phases: [], baselines: [], wipLimit: null, fleetId: null, dispatchGate: [], aiPolicy: 'any', wikiEditsNeedApproval: needsApproval },
        nodes: [{ ...makeNode('root', { parentId: null, text: 'Harbour', approval: null }), computedEffort: 0, computedProgress: 0, healthSignal: 'on_track', actualEffort: null }],
      },
      '/members': { members: [{ userId: 'u1', name: 'Kim', email: 'kim@example.com', permission: 'edit' }] },
      '/docs': {
        repo: { owner: 'example', name: 'harbour', branch: 'main', webUrl: 'https://example.com/r', fileWebUrlBase: 'https://example.com/r/blob/main/' },
        treeSha: JSON.stringify(files),
        topics: [],
        docs: Object.entries(files).map(([path, text]) => ({ path, sha: `sha-${text}`, size: 20 })),
        truncated: false,
      },
      '/wiki/bookmarks': { bookmarks: [] },
      '/proposals': { items: [] },
      '/decisions': { items: [] },
      '/showcase': { showcase: null, chapters: [] },
    };
    return rest in known ? json(known[rest]) : json({ error: { code: 'NOT_FOUND', message: 'not in this test' } }, 404);
  });
  await page.goto('/e2e/harness.html?shell=wiki');
}

const inSidebar = (page: Page, name: string | RegExp) => page.getByRole('navigation', { name: 'Wiki pages' }).getByRole('button', { name });
const shot = async (page: Page, name: string) => {
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/wiki-save-${name}.png` });
};
const fits = async (page: Page) =>
  expect(await page.evaluate(() => [...document.querySelectorAll('main, main *')].filter((e) => e.getBoundingClientRect().right > window.innerWidth + 1).length)).toBe(0);

for (const [device, viewport] of [
  ['desktop', { width: 1280, height: 800 }],
  ['phone', { width: 390, height: 800 }],
] as const) {
  for (const needsApproval of [false, true]) {
    test(`edit and new page, ${device}, ${needsApproval ? 'approval first' : 'live at once'}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await open(page, needsApproval);
      const main = page.getByRole('main');
      const said = needsApproval ? main.getByTestId('wiki-not-live') : main.getByText('Saved. Everyone who can read this page sees it now.');
      const state = needsApproval ? 'waiting' : 'live';

      await inSidebar(page, 'Berth prices').click();
      await main.getByRole('button', { name: 'Edit', exact: true }).click();
      await main.getByRole('textbox', { name: /berth-prices/ }).fill('# Berth prices\n\nA berth costs 35 a night, up to 12 metres.');
      await main.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(said).toBeInViewport({ ratio: 1 });
      await expect(main.getByText(needsApproval ? /costs 30/ : /costs 35/)).toBeVisible();
      if (needsApproval) {
        await expect(said).toContainText(`Saved, not live yet: ${REASON}`);
        await page.reload();
        await inSidebar(page, 'Berth prices').click();
        await expect(said).toBeInViewport({ ratio: 1 });
      }
      await fits(page);
      await shot(page, `${state}-${device}`);

      await page.getByRole('button', { name: 'Home' }).click();
      await main.getByRole('button', { name: 'New page' }).click();
      await page.getByLabel('Title of the new page').fill('Storm plan');
      await page.keyboard.press('Enter');
      await main.getByRole('textbox', { name: /storm-plan/ }).fill('# Storm plan\n\nDouble every line.');
      await main.getByRole('button', { name: 'Save page' }).click();
      await expect(said).toBeInViewport({ ratio: 1 });
      await expect(main.getByText('Double every line.')).toBeVisible();
      await expect(inSidebar(page, /Storm plan/)).toHaveText(needsApproval ? /not live yet/ : /^Storm plan$/);
      await fits(page);
      await shot(page, `${state}-new-page-${device}`);
    });
  }
}
