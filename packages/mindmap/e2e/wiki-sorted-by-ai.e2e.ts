/**
 * The "sorted by AI" mark in a browser, on a desktop and a phone: in the
 * sidebar and beside the page's topic, gone once the topic is confirmed.
 * This file plays the server; the data is made up. `SHOTS=<dir>` also saves
 * pictures.
 */
import { expect, test, type Page } from '@playwright/test';
import { makeNode, MAP_ID, WORKFLOW } from '../src/__tests__/needsYouFixtures.js';

const TEXT: Record<string, string> = {
  'README.md': '# Harbour',
  'docs/berth-prices.md': '# Berth prices\n\nA berth costs 30 a night, up to 12 metres.',
  'docs/gate-codes.md': '# Gate codes\n\nThe code changes every Monday.',
  'docs/winter-storage.md': '# Winter storage\n\nBoats come out in October.',
};

async function open(page: Page) {
  const docs: Array<{ path: string; topicId?: string; topicByAi?: true }> = [
    { path: 'README.md' },
    { path: 'docs/berth-prices.md', topicId: 't1' },
    { path: 'docs/gate-codes.md', topicId: 't2' },
    { path: 'docs/winter-storage.md', topicId: 't1', topicByAi: true },
  ];
  await page.routeWebSocket(/\/ws\//, () => {});
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const json = (data: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    const rest = url.pathname.replace(`/api/maps/${MAP_ID}`, '');
    if (rest === '/docs/file') {
      const path = url.searchParams.get('path')!;
      return json({ path, sha: `sha-${path}`, size: 20, text: TEXT[path], utf8: true, webUrl: `https://example.com/r/blob/main/${path}` });
    }
    if (rest === '/wiki/page-topic') {
      const { path, topicId } = route.request().postDataJSON();
      docs.splice(docs.findIndex((d) => d.path === path), 1, { path, topicId });
      return json({ path, topic: null });
    }
    const known: Record<string, unknown> = {
      '': {
        map: { id: MAP_ID, workspaceId: 'w1', name: 'Harbour', description: null, rootNodeId: 'root', createdBy: 'u9', effortUnit: 'days', statusWorkflow: WORKFLOW, customFieldDefs: [], defaultLayout: 'tree', healthThreshold: 0.2, phases: [], baselines: [], wipLimit: null, fleetId: null, dispatchGate: [], aiPolicy: 'any' },
        nodes: [{ ...makeNode('root', { parentId: null, text: 'Harbour', approval: null }), computedEffort: 0, computedProgress: 0, healthSignal: 'on_track', actualEffort: null }],
      },
      '/members': { members: [{ userId: 'u1', name: 'Kim', email: 'kim@example.com', permission: 'edit' }] },
      '/docs': {
        repo: { owner: 'example', name: 'harbour', branch: 'main', webUrl: 'https://example.com/r', fileWebUrlBase: 'https://example.com/r/blob/main/' },
        treeSha: 't',
        topics: [
          { id: 't1', name: 'For guests' },
          { id: 't2', name: 'Operations' },
        ],
        docs: docs.map((d) => ({ ...d, sha: `sha-${d.path}`, size: 20 })),
        truncated: false,
      },
      '/docs/waiting-changes': { items: [] },
      '/wiki/bookmarks': { bookmarks: [] },
      '/proposals': { items: [] },
      '/decisions': { items: [] },
      '/showcase': { showcase: null, chapters: [] },
    };
    return rest in known ? json(known[rest]) : json({ error: { code: 'NOT_FOUND', message: 'not in this test' } }, 404);
  });
  await page.goto('/e2e/harness.html?shell=wiki');
}

for (const [device, viewport] of [
  ['desktop', { width: 1280, height: 800 }],
  ['phone', { width: 390, height: 800 }],
] as const) {
  test(`marked until confirmed, ${device}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await open(page);
    const pages = page.getByRole('navigation', { name: 'Wiki pages' });
    const main = page.getByRole('main');
    await expect(pages.getByRole('img', { name: 'sorted by AI' })).toHaveCount(1);
    await pages.getByRole('button', { name: /^Winter storage/ }).click();
    const confirm = main.getByRole('button', { name: 'Confirm the topic' });
    await expect(main.getByText('sorted by AI')).toBeInViewport({ ratio: 1 });
    await expect(confirm).toBeInViewport({ ratio: 1 });
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/wiki-sorted-by-ai-${device}.png` });
    await confirm.click();
    await expect(main.getByText('sorted by AI')).toHaveCount(0);
    await expect(pages.getByRole('img', { name: 'sorted by AI' })).toHaveCount(0);
    await expect(main.getByLabel('Topic')).toHaveValue('t1');
  });
}
