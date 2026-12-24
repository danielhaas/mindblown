/**
 * The product wiki in the whole app, routing included: from the product's
 * Wiki page to a page on its own map with the product's sidebar kept, a
 * second page on another map, and out of it again. This file plays the
 * server; the data is made up. `SHOTS=<dir>` also saves pictures.
 */
import { expect, test, type Page } from '@playwright/test';
import { makeNode, WORKFLOW } from '../src/__tests__/needsYouFixtures.js';

const OPS = { id: 'ops', name: 'Operations' };
const HOW = { id: 'how', name: 'How it works' };
const MAPS: Record<string, string> = { m1: 'Harbour office', m2: 'Boat yard' };
const PAGES = [
  { mapId: 'm1', path: 'docs/setup.md', title: 'Install', topicId: 'ops' },
  { mapId: 'm1', path: 'docs/long.md', title: 'What to do when the tide is lower than the timetable says', topicId: 'ops' },
  { mapId: 'm2', path: 'docs/setup.md', title: 'Install', topicId: 'ops' },
  { mapId: 'm2', path: 'docs/crane.md', title: 'The crane', topicId: 'how' },
  { mapId: 'm2', path: 'docs/paint.md', title: 'Paint', topicId: null },
];
const WIKI = {
  product: { id: 'p1', name: 'Marina', isOwner: true },
  sharedTopics: true,
  topics: [HOW, OPS],
  maps: Object.entries(MAPS).map(([id, name]) => ({ id, name, canEdit: true })),
  missing: [{ id: 'm3', name: 'Fuel dock', noRepo: false, reason: 'timeout' }],
  pages: PAGES,
  startHere: [{ id: 'b1', mapId: 'm2', path: 'docs/crane.md', headingId: null, label: 'Before you use the crane' }],
  mainPages: [{ id: 'g0', mapId: 'm1', path: 'docs/setup.md', main: { mapId: 'm2', path: 'docs/setup.md', title: 'Install' } }],
};
const overlapPage = (p: (typeof PAGES)[number]) => ({ ...p, mapName: MAPS[p.mapId], canEdit: true, readerHidden: null });
const OVERLAPS = {
  check: { status: 'done', finishedAt: '2026-12-01T10:00:00Z', error: null, leftOut: [{ id: 'm3', name: 'Fuel dock' }], localOnly: false, notAsked: 0 },
  canCheck: true,
  groups: [{ id: 'g1', pages: [overlapPage(PAGES[1]), overlapPage(PAGES[3])], about: 'Both say when the crane may be used at low tide.', problem: null, running: null }],
};
const DRAFT = {
  notes: [],
  changes: [
    { ...overlapPage(PAGES[3]), role: 'main', baseSha: 'a', before: '# The crane\n', after: '# The crane\n\nNot at low tide.\n' },
    { ...overlapPage(PAGES[1]), role: 'covered', baseSha: 'b', before: '# Low tide\n', after: '# Low tide\n\nThe crane rests.\n\n**Main page:** The crane\n' },
  ],
};
const pageUrl = (map: string, path: string) => `/?${new URLSearchParams({ product: 'p1', map, view: 'wiki', page: path })}`;
const ANSWER = {
  askId: 'a1',
  body: `The crane lifts up to ten tonnes ([docs/crane.md (Boat yard)](${pageUrl('m2', 'docs/crane.md')})). At low tide it rests.`,
  unanswered: null,
  sources: [
    { kind: 'page', mapId: 'm2', mapName: 'Boat yard', path: 'docs/crane.md', section: null, url: pageUrl('m2', 'docs/crane.md') },
    { kind: 'page', mapId: 'm1', mapName: 'Harbour office', path: 'docs/long.md', section: null, url: pageUrl('m1', 'docs/long.md') },
  ],
  coveredBy: null,
  stepLimit: false,
  notCovered: [{ id: 'm3', name: 'Fuel dock', reason: 'no-ai' }],
  docs: { state: 'skipped', note: 'x', mapId: null, options: [{ id: 'm1', name: 'Harbour office' }, { id: 'm2', name: 'Boat yard' }] },
};
const mapOf = (id: string) => ({
  id, workspaceId: 'w1', name: MAPS[id], description: null, rootNodeId: `${id}-root`, createdBy: 'u1', effortUnit: 'days', statusWorkflow: WORKFLOW, customFieldDefs: [], defaultLayout: 'tree',
  healthThreshold: 0.2, phases: [], baselines: [], wipLimit: null, fleetId: null, dispatchGate: [], aiPolicy: 'any', productId: 'p1', productName: 'Marina', setupCompletedAt: '2026-01-01T00:00:00Z',
});

async function serve(page: Page) {
  await page.addInitScript(() => localStorage.setItem('mindblown_token', 'test'));
  await page.routeWebSocket(/\/ws/, () => {});
  await page.route(/^https?:\/\/[^/]+\/api\//, async (route) => {
    const url = new URL(route.request().url());
    const json = (data: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (url.pathname === '/api/auth/me') return json({ id: 'u1', name: 'Kim', email: 'kim@example.com' });
    if (url.pathname === '/api/maps') return json(Object.keys(MAPS).map((id) => ({ ...mapOf(id), computedProgress: 0, healthSignal: 'on_track', archivedAt: null, updatedAt: '2026-12-01T10:00:00Z' })));
    if (url.pathname === '/api/products/p1/wiki') return json(WIKI);
    if (url.pathname === '/api/products/p1/wiki/ask') {
      if (route.request().method() === 'GET') return json({ available: true, localOnly: false, notCovered: ANSWER.notCovered });
      return route.fulfill({ contentType: 'text/event-stream', body: `event: answer\ndata: ${JSON.stringify(ANSWER)}\n\nevent: done\ndata: {}\n\n` });
    }
    if (url.pathname === '/api/products/p1/wiki/overlaps') return json(OVERLAPS);
    if (url.pathname === '/api/products/p1/wiki/overlaps/g1/draft') return json(DRAFT);
    if (url.pathname === '/api/products/p1/wiki/search') {
      return json({ hits: [{ mapId: 'm2', mapName: MAPS.m2, path: 'docs/crane.md', title: 'The crane', snippet: 'lifts up to ten tonnes', marks: [], close: false }], more: false, missing: [] });
    }
    const [, id, rest] = /^\/api\/maps\/([^/]+)(.*)$/.exec(url.pathname) ?? [];
    if (id in MAPS) {
      if (rest === '') return json({ map: mapOf(id), nodes: [{ ...makeNode(`${id}-root`, { mapId: id, parentId: null, text: MAPS[id], approval: null }), computedEffort: 0, computedProgress: 0, healthSignal: 'on_track', actualEffort: null }] });
      if (rest === '/members') return json({ members: [{ userId: 'u1', name: 'Kim', email: 'kim@example.com', permission: 'edit' }] });
      if (rest === '/docs') {
        const docs = PAGES.filter((p) => p.mapId === id).map((p) => ({ path: p.path, sha: p.path, size: 20, ...(p.topicId ? { topicId: p.topicId } : {}) }));
        return json({ repo: { owner: 'example', name: id, branch: 'main', webUrl: 'https://example.com/r', fileWebUrlBase: 'https://example.com/r/' }, treeSha: 't', topics: [HOW, OPS], sharedTopics: { productId: 'p1', productName: 'Marina', canEdit: true }, docs, truncated: false });
      }
      if (rest === '/docs/file') {
        const path = url.searchParams.get('path')!;
        return json({ path, sha: path, size: 20, text: `# ${PAGES.find((p) => p.mapId === id && p.path === path)!.title} of ${MAPS[id]}`, utf8: true, webUrl: 'https://example.com/r/x' });
      }
    }
    return json({ error: { code: 'NOT_FOUND', message: 'not in this test' } }, 404);
  });
}

const shot = async (page: Page, name: string) => {
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/product-wiki-${name}.png` });
};

test('from the product to a page of each map and out again', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await serve(page);
  await page.goto('/?product=p1&tab=wiki');
  await expect(page.getByRole('main').getByRole('heading', { name: 'Marina' })).toBeVisible();
  await expect(page.getByText('The pages of Fuel dock are missing')).toBeVisible();
  const sidebar = page.getByRole('navigation', { name: 'Product wiki pages' });
  // The map's name is never cut off by a long title.
  const long = sidebar.getByRole('link', { name: /What to do when/ });
  const [label, line] = [await long.getByText('Harbour office').boundingBox(), await long.boundingBox()];
  expect(label!.x + label!.width).toBeLessThanOrEqual(line!.x + line!.width);
  await shot(page, 'start');

  // One search box: the large one, and the search key leads to it.
  const box = page.getByRole('searchbox');
  await expect(box).toHaveCount(1);
  await page.keyboard.press('Control+k');
  await expect(box).toBeFocused();
  await page.keyboard.type('tonnes');
  await expect(page.getByRole('main').getByRole('region', { name: 'Search results' }).getByRole('link', { name: /The crane/ })).toBeInViewport({ ratio: 1 });
  await shot(page, 'start-search');
  await box.fill('');

  await sidebar.getByRole('link', { name: 'Install Boat yard' }).click();
  await expect(page.getByRole('heading', { name: 'Install of Boat yard' })).toBeVisible();
  await expect(sidebar.getByRole('link')).toHaveCount(PAGES.length + WIKI.mainPages.length);
  await shot(page, 'page');

  await page.getByRole('searchbox', { name: 'Search the product wiki' }).fill('tonnes');
  await expect(sidebar.getByText('lifts up to ten tonnes')).toBeVisible();
  await shot(page, 'search');
  await page.getByRole('searchbox', { name: 'Search the product wiki' }).fill('');

  await sidebar.getByRole('link', { name: 'Install Harbour office' }).click();
  await expect(page.getByRole('heading', { name: 'Install of Harbour office' })).toBeVisible();

  await page.getByRole('button', { name: 'New page' }).click();
  await shot(page, 'new-page');
  await page.getByRole('combobox', { name: /^Map/ }).selectOption({ label: 'Boat yard' });
  await page.getByRole('textbox', { name: 'Title of the new page' }).fill('Ropes');
  await page.keyboard.press('Enter');
  await expect(page.locator('.mb-docs-textarea')).toHaveValue('# Ropes\n\n');
  await expect(page).toHaveURL(/map=m2/);

  page.on('dialog', (d) => void d.accept());
  await page.getByRole('button', { name: 'Maps', exact: true }).click();
  await expect(page).not.toHaveURL(/product=/);
  await expect(page.getByRole('navigation', { name: 'Product wiki pages' })).toHaveCount(0);
});

test('one question over all maps: the answer links a page on each of them', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await serve(page);
  await page.goto('/?product=p1&tab=wiki');
  const box = page.getByRole('region', { name: 'Ask about this product' });
  await box.getByRole('textbox', { name: 'Your question' }).fill('How much does the crane lift?');
  await page.keyboard.press('Enter');
  await expect(box.getByRole('link', { name: 'docs/crane.md (Boat yard)' })).toHaveCount(2);
  await expect(box.getByRole('note').first()).toContainText('Some of the product is not covered. No AI may read: Fuel dock.');
  await shot(page, 'ask');
  await box.getByRole('link', { name: 'docs/long.md (Harbour office)' }).click();
  await expect(page.getByRole('heading', { name: /of Harbour office/ })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Product wiki pages' })).toBeVisible();
});

test('two pages on one subject: pick the main page and read both texts; a covered page names its main page', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await serve(page);
  await page.goto('/?product=p1&tab=wiki');
  const section = page.getByRole('region', { name: 'Pages on the same subject' });
  await section.scrollIntoViewIfNeeded();
  await shot(page, 'overlaps');
  await section.getByRole('radio', { name: 'The crane (Boat yard) is the main page' }).check();
  await section.getByRole('button', { name: 'Merge into the main page' }).click();
  await expect(section.getByRole('textbox')).toHaveCount(2);
  await section.scrollIntoViewIfNeeded();
  await shot(page, 'overlap-review');

  const sidebar = page.getByRole('navigation', { name: 'Product wiki pages' });
  await sidebar.getByRole('link', { name: 'Main page: Install' }).click();
  await expect(page.getByRole('heading', { name: 'Install of Boat yard' })).toBeVisible();
});
