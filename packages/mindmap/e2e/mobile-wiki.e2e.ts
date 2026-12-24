/**
 * The Wiki tab on a phone (390 px) in a browser: the start page and a page
 * with a wide table can be read without the screen scrolling sideways, the
 * link opens at its section, and Back and reload keep the place. This file
 * plays the server; the data is made up. `SHOTS=<dir>` also saves pictures.
 */
import { expect, test, type Page } from '@playwright/test';
import { makeNode, MAP_ID, WORKFLOW } from '../src/__tests__/needsYouFixtures.js';

const M = `/api/maps/${MAP_ID}`;
const wide = (cell: (i: number) => string) => `| ${Array.from({ length: 12 }, (_, i) => cell(i)).join(' | ')} |`;
const TEXT: Record<string, string> = {
  'docs/berths.md': '# Berths\n\nWhere boats lie.',
  'docs/operations/prices-for-visiting-boats-and-winter-storage.md': [
    '# Prices',
    `See https://example.com/${'a-very-long-address-'.repeat(8)} and \`${'harbour_price_setting_'.repeat(5)}\`.`,
    wide((i) => `Column ${i}`),
    wide(() => '---'),
    wide((i) => `value-${i}`),
    ...Array.from({ length: 12 }, (_, i) => `Paragraph ${i}. ${'Boats pay by length. '.repeat(8)}`),
    '## Winter',
    'Half price from November.',
    ...Array.from({ length: 12 }, (_, i) => `More ${i}. ${'Boats pay by length. '.repeat(8)}`),
  ]
    .join('\n\n')
    .replace(/\|\n\n\|/g, '|\n|'),
};
const PRICES = Object.keys(TEXT)[1];
const known: Record<string, unknown> = {
  '/api/auth/me': { id: 'u1', name: 'Kim', email: 'kim@example.com' },
  '/api/maps': [{ id: MAP_ID, name: 'Harbour', computedProgress: 0, healthSignal: 'on_track' }],
  [M]: {
    map: { id: MAP_ID, workspaceId: 'w1', name: 'Harbour', description: 'Harbour books berths for visiting boats.', rootNodeId: 'root', createdBy: 'u9', effortUnit: 'days', statusWorkflow: WORKFLOW, customFieldDefs: [], healthThreshold: 0.2, phases: [], baselines: [], dispatchGate: [], aiPolicy: 'any' },
    nodes: [{ ...makeNode('root', { parentId: null, text: 'Harbour', approval: null }), computedEffort: 0, computedProgress: 0, healthSignal: 'on_track' }],
  },
  [`${M}/members`]: { members: [{ userId: 'u1', name: 'Kim', permission: 'view' }] },
  [`${M}/access`]: { permission: 'view', roleLabel: null, invitedByName: null, welcome: false },
  [`${M}/docs`]: {
    repo: { owner: 'example', name: 'harbour', branch: 'main', webUrl: 'https://example.com/r', fileWebUrlBase: 'https://example.com/r/blob/main/' },
    treeSha: 't',
    topics: [],
    docs: Object.keys(TEXT).map((path) => ({ path, sha: `sha-${path}`, size: 20, title: /^# (.*)/.exec(TEXT[path])![1] })),
    truncated: false,
  },
  [`${M}/wiki/bookmarks`]: { bookmarks: [] },
  [`${M}/showcase`]: { showcase: null, chapters: [] },
  [`${M}/proposals`]: { items: [] },
  [`${M}/decisions`]: { items: [] },
  '/api/versions': [],
  '/api/approvals': { items: [] },
  '/api/doc-prs': { items: [] },
  '/api/proposals': { items: [] },
};

async function open(page: Page, link: string) {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.addInitScript(() => localStorage.setItem('mindblown_token', 'x'));
  await page.routeWebSocket(/\/ws\//, () => {});
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const json = (data: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (url.pathname === `${M}/docs/file`) {
      const path = url.searchParams.get('path')!;
      return json({ path, sha: `sha-${path}`, size: 20, text: TEXT[path], utf8: true, webUrl: `https://example.com/r/blob/main/${path}` });
    }
    return url.pathname in known ? json(known[url.pathname]) : json({ error: { code: 'NOT_FOUND', message: 'not in this test' } }, 404);
  });
  await page.goto(`/e2e/harness.html?shell=phone-app&map=${MAP_ID}${link}`);
}

/** What can be scrolled sideways, on the page itself or in a part of it (the tab bar and tables may). */
const sideways = (page: Page) =>
  page.evaluate(() =>
    [document.documentElement, ...document.querySelectorAll('body, body *')]
      .filter((e) => e.scrollWidth > e.clientWidth + 1 && (e === document.documentElement || /auto|scroll/.test(getComputedStyle(e).overflowX)))
      .map((e) => `${e.tagName.toLowerCase()}.${e.className}`)
      .filter((e) => e !== 'div.mb-view-tabs'),
  );
const params = (page: Page) => Object.fromEntries([...new URL(page.url()).searchParams].filter(([k]) => k !== 'shell' && k !== 'map'));
const shot = async (page: Page, name: string) => {
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
};

test('a view-only person lands on the start page, which fits the screen', async ({ page }) => {
  await open(page, '');
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { name: 'Harbour', exact: true })).toBeInViewport({ ratio: 1 });
  await expect(main.getByRole('button', { name: /Search pages/ })).toBeInViewport({ ratio: 1 });
  // In sight, not under the search button that sticks to the end of the strip.
  const wikiTab = (await page.getByRole('tab', { name: 'Wiki' }).boundingBox())!;
  const search = (await page.getByRole('button', { name: 'Search this map' }).boundingBox())!;
  expect(wikiTab.x + wikiTab.width).toBeLessThanOrEqual(search.x);
  expect(params(page)).toEqual({ view: 'wiki' });
  expect(await sideways(page)).toEqual([]);
  await shot(page, 'start');
});

test('a wide table scrolls by itself; Back and reload keep the place', async ({ page }) => {
  await open(page, '&view=wiki');
  const main = page.getByRole('main');
  await main.getByRole('button', { name: 'Prices' }).click();
  await expect(main.getByRole('heading', { name: /^Prices/ })).toBeInViewport();
  await expect(main.getByRole('table')).toBeVisible();
  expect(await sideways(page)).toEqual(['table.']);
  await shot(page, 'page');
  await page.reload();
  await expect(main.getByRole('heading', { name: /^Prices/ })).toBeVisible();
  expect(params(page)).toEqual({ view: 'wiki', page: PRICES });
  await page.goBack();
  await expect(main.getByRole('button', { name: /Search pages/ })).toBeVisible();
  expect(params(page)).toEqual({ view: 'wiki' });
});

test('a link to a section opens the page there', async ({ page }) => {
  await open(page, `&view=wiki&page=${PRICES}&at=winter`);
  await expect(page.getByRole('main').getByRole('heading', { name: /^Winter/ })).toBeInViewport();
  expect(params(page)).toEqual({ view: 'wiki', page: PRICES, at: 'winter' });
  await shot(page, 'section');
});
