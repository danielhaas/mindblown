/**
 * The Wiki's start page in a browser, with and without topics, on a desktop
 * and a phone: the Ask box, the search and the first pages are on the first screen, and
 * nothing is wider than the screen. This file plays the server; the data is
 * made up. `SHOTS=<dir>` also saves pictures.
 */
import { expect, test, type Page } from '@playwright/test';
import { makeNode, MAP_ID, WORKFLOW } from '../src/__tests__/needsYouFixtures.js';

const T = '2026-12-01T10:00:00Z';
const TOPICS = ['Overview', 'Operations', 'Handbook'].map((name) => ({ id: name.toLowerCase(), name }));
/** Path → title and topic. */
const PAGES: Record<string, [string, string?]> = {
  'README.md': ['Harbour', 'overview'],
  'docs/architecture.md': ['Architecture', 'overview'],
  'docs/berth-prices.md': ['Berth prices'],
  'docs/winter-storage.md': ['Winter storage'],
  ...Object.fromEntries(['Backups', 'Deploys', 'Incidents', 'Monitoring', 'On call'].map((t) => [`docs/operations/${t.toLowerCase().replace(' ', '-')}.md`, [t, 'operations']])),
  ...Object.fromEntries(['Crane', 'Fuel dock', 'Guests', 'Insurance'].map((t) => [`docs/handbook/${t.toLowerCase().replace(' ', '-')}.md`, [t, 'handbook']])),
};
const bookmark = (id: string, docPath: string, label: string, position: number) => ({ id, mapId: MAP_ID, scope: 'team', docPath, headingId: null, label, position, createdBy: 'u1', createdAt: T });

async function open(page: Page, topics: boolean) {
  const known: Record<string, unknown> = {
    '': {
      map: { id: MAP_ID, workspaceId: 'w1', name: 'Harbour', description: 'Harbour books berths for visiting boats. It also bills them.', rootNodeId: 'root', createdBy: 'u9', effortUnit: 'days', statusWorkflow: WORKFLOW, customFieldDefs: [], defaultLayout: 'tree', healthThreshold: 0.2, phases: [], baselines: [], wipLimit: null, fleetId: null, dispatchGate: [], aiPolicy: 'any' },
      nodes: [{ ...makeNode('root', { parentId: null, text: 'Harbour', approval: null }), computedEffort: 0, computedProgress: 0, healthSignal: 'on_track', actualEffort: null }],
    },
    '/members': { members: [{ userId: 'u1', name: 'Kim', email: 'kim@example.com', permission: 'edit' }] },
    '/docs': {
      repo: { owner: 'example', name: 'harbour', branch: 'main', webUrl: 'https://example.com/r', fileWebUrlBase: 'https://example.com/r/blob/main/' },
      treeSha: 't',
      topics: topics ? TOPICS : [],
      docs: Object.entries(PAGES).map(([path, [title, topicId]]) => ({ path, sha: `sha-${path}`, size: 20, title, ...(topics && topicId ? { topicId } : {}) })),
      truncated: false,
    },
    '/wiki/bookmarks': { bookmarks: [bookmark('b1', 'README.md', 'What Harbour is', 1), bookmark('b2', 'docs/handbook/guests.md', 'Welcoming guests', 2)] },
    '/proposals': { items: [] },
    '/decisions': { items: [] },
    '/showcase': { showcase: null, chapters: [] },
  };
  await page.routeWebSocket(/\/ws\//, () => {});
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const json = (data: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (url.pathname === '/api/ai/config') return json({ capabilities: { chat: true } });
    const rest = url.pathname.replace(`/api/maps/${MAP_ID}`, '');
    if (rest === '/docs/file') {
      const path = url.searchParams.get('path')!;
      return json({ path, sha: `sha-${path}`, size: 20, text: `# ${PAGES[path][0]}`, utf8: true, webUrl: `https://example.com/r/blob/main/${path}` });
    }
    return rest in known ? json(known[rest]) : json({ error: { code: 'NOT_FOUND', message: 'not in this test' } }, 404);
  });
  await page.goto('/e2e/harness.html?shell=wiki');
}

for (const [device, viewport] of [
  ['desktop', { width: 1280, height: 800 }],
  ['phone', { width: 390, height: 800 }],
] as const) {
  for (const topics of [true, false]) {
    test(`start page, ${device}, ${topics ? 'with' : 'without'} topics`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await open(page, topics);
      const main = page.getByRole('main');
      await expect(main.getByRole('heading', { name: 'Harbour', exact: true })).toBeInViewport({ ratio: 1 });
      await expect(main.getByText('Harbour books berths for visiting boats.', { exact: true })).toBeVisible();
      await expect(main.getByRole('button', { name: /Search pages/ })).toBeInViewport({ ratio: 1 });
      await expect(main.getByRole('textbox', { name: 'Your question' })).toBeInViewport({ ratio: 1 });
      const first = topics ? main.getByRole('button', { name: /^Overview 2 pages/ }) : main.getByRole('button', { name: 'Overview' });
      await expect(first).toBeInViewport({ ratio: 1 });
      await expect(main.getByText('Welcoming guests')).toBeAttached();
      expect(await page.evaluate(() => [...document.querySelectorAll('main, main *')].filter((e) => e.getBoundingClientRect().right > window.innerWidth + 1).length)).toBe(0);
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${device}-${topics ? 'topics' : 'plain'}.png` });

      // The sidebar is all there: on the phone below the start page.
      const inSidebar = page.getByRole('navigation', { name: 'Wiki pages' }).getByRole('button', { name: 'Monitoring' });
      await inSidebar.scrollIntoViewIfNeeded();
      await expect(inSidebar).toBeInViewport({ ratio: 1 });

      // "New page" opens its form where it can be seen, on the phone too.
      await main.getByRole('button', { name: 'New page' }).click();
      await expect(page.getByLabel('Title of the new page')).toBeInViewport({ ratio: 1 });
      await page.getByRole('button', { name: 'Cancel' }).click();

      // One search box. The sidebar's comes with the page, and nothing below it moves.
      const sideBox = page.getByRole('searchbox', { name: 'Search the wiki' });
      await expect(sideBox).toHaveCount(0);
      const pagesTop = async () => (await page.getByRole('navigation', { name: 'Start here', exact: true }).boundingBox())!.y;
      const before = await pagesTop();

      if (topics) {
        await main.getByRole('button', { name: /^Operations/ }).click();
        await main.getByRole('button', { name: 'Monitoring' }).click();
      } else await main.getByRole('button', { name: 'Monitoring' }).click();
      await expect(main.getByRole('heading', { name: /^Monitoring/ })).toBeInViewport();
      await expect(sideBox).toBeVisible();
      if (device === 'desktop') expect(await pagesTop()).toBe(before);
      await page.getByRole('button', { name: 'Home' }).click();
      await expect(main.getByRole('button', { name: /Search pages/ })).toBeInViewport({ ratio: 1 });
    });
  }
}
