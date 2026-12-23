/**
 * The map header in the real app at desktop widths, as each kind of member:
 * the Wiki tab is on screen and one click opens it, nothing lies on anything
 * else, the name is readable, and every tab of the lens is reachable by
 * mouse and by keyboard. By position and real clicks, not by presence in the
 * DOM. This file plays the server; the data is made up. `SHOTS=<dir>` also
 * saves pictures.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { makeNode, MAP_ID, WORKFLOW } from '../src/__tests__/needsYouFixtures.js';

type Permission = 'view' | 'edit' | 'admin';
interface Setup {
  permission: Permission;
  product?: boolean;
  role?: string;
  view?: string;
}

test.setTimeout(60_000);

const WIDTHS = [1280, 1440, 1920];
const CASES: Record<string, Setup> = {
  edit: { permission: 'edit' },
  admin: { permission: 'admin' },
  view: { permission: 'view' },
  product: { permission: 'edit', product: true },
  'admin-product': { permission: 'admin', product: true },
};
const EDITOR_TABS = ['My page', 'Overview', 'Today', 'Fleet', 'Mindmap', 'Kanban', 'Gantt', 'Releases', 'Requirements', 'How to verify', 'Files', 'Wiki', 'List', 'Calendar', 'Hill Chart', 'Workload'];

const VERSION = { id: 'v1', mapId: MAP_ID, name: 'Spring season with a long name', status: 'active', description: null, startDate: null, targetDate: null, position: 0 };

async function open(page: Page, { permission, product, role, view }: Setup, extraQuery = '') {
  const map = {
    id: MAP_ID, workspaceId: 'w1', name: 'Test harbour bookings', description: 'Books berths.', rootNodeId: 'root', createdBy: 'u9', effortUnit: 'days',
    statusWorkflow: WORKFLOW, customFieldDefs: [], defaultLayout: 'tree', healthThreshold: 0.2, phases: [], baselines: [], wipLimit: null, fleetId: null,
    dispatchGate: [], aiPolicy: 'any', setupCompletedAt: '2026-01-01T00:00:00Z', ...(product ? { productId: 'p1', productName: 'Harbour suite' } : {}),
  };
  const node = (id: string, extra: object) => ({ ...makeNode(id, extra), computedEffort: 0, computedProgress: 0, healthSignal: 'on_track', actualEffort: null });
  const known: Record<string, unknown> = {
    '/api/auth/me': { id: 'u1', name: 'Kim Example', email: 'kim@example.com' },
    '/api/maps': { maps: [map] },
    '/api/ai/config': { capabilities: { enabled: true, chat: true } },
    [`/api/maps/${MAP_ID}`]: {
      map,
      nodes: [node('root', { parentId: null, text: 'Harbour', approval: null, childrenIds: ['n1'] }), node('n1', { text: 'Crane', blockedReason: 'Waits for a part' })],
    },
    [`/api/maps/${MAP_ID}/members`]: { members: [{ userId: 'u1', name: 'Kim Example', email: 'kim@example.com', permission }] },
    '/api/versions': [VERSION],
    '/api/cycles': [],
  };
  await page.routeWebSocket(/\/ws/, () => {});
  await page.route(/^[^?]*:\d+\/api\//, (route) => {
    const { pathname } = new URL(route.request().url());
    const hit = pathname in known;
    return route.fulfill({ status: hit ? 200 : 404, contentType: 'application/json', body: JSON.stringify(hit ? known[pathname] : { error: { code: 'NOT_FOUND', message: 'not in this test' } }) });
  });
  await page.addInitScript((r) => {
    localStorage.setItem('mindblown_token', 't');
    localStorage.setItem('mb_mobile_override', '0');
    if (r) localStorage.setItem('mindblown.viewRole', r);
  }, role);
  await page.goto(`/?map=${MAP_ID}${view ? `&view=${view}` : ''}${extraQuery}`);
  // The first page load compiles the whole app on the dev server.
  await expect(page.getByTitle('Back to maps')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('button', { name: 'Ticket', exact: true })).toHaveCount(permission === 'view' ? 0 : 1);
  await page.waitForTimeout(200);
}

const shoot = (page: Page, name: string) =>
  process.env.SHOTS ? page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, clip: { x: 0, y: 0, width: page.viewportSize()!.width, height: 330 } }) : null;

const header = (page: Page) => page.getByTestId('map-header');
const bar = (page: Page) => header(page).getByLabel('Views', { exact: true });
const more = (page: Page) => page.getByTestId('view-more');

/** Everything in the header is inside it, on top where it is drawn, and clear of its neighbours. */
async function expectNoOverlap(page: Page) {
  const problems = await header(page).evaluate((el) => {
    const box = el.getBoundingClientRect();
    const shown = [...el.querySelectorAll<HTMLElement>('button, a, select, [title="Click to rename"]')].filter((e) => e.getBoundingClientRect().width > 0);
    const name = (e: HTMLElement) => e.title || e.textContent || e.tagName;
    const out: string[] = [];
    if (shown.length < 8) out.push(`only ${shown.length} controls`);
    const rects = shown.map((e) => e.getBoundingClientRect());
    shown.forEach((e, i) => {
      const r = rects[i];
      if (r.left < box.left || r.right > box.right || r.right > window.innerWidth) out.push(`${name(e)} is outside`);
      for (const x of [r.left + 3, (r.left + r.right) / 2, r.right - 3]) {
        const top = document.elementFromPoint(x, (r.top + r.bottom) / 2);
        if (!top || !(e.contains(top) || top.contains(e))) out.push(`${name(e)} is covered at ${Math.round(x)}`);
        else if (top !== e && top.contains(e)) out.push(`${name(e)} is cut at ${Math.round(x)}`);
      }
      for (let j = i + 1; j < shown.length; j++) {
        if (e.contains(shown[j]) || shown[j].contains(e)) continue;
        if (Math.min(r.right, rects[j].right) - Math.max(r.left, rects[j].left) > 0.5) out.push(`${name(e)} lies on ${name(shown[j])}`);
      }
    });
    return out;
  });
  expect(problems).toEqual([]);
}

const tabNames = async (l: Locator) => (await l.allTextContents()).map((t) => t.trim());

/** In full on the screen, and nothing drawn over it. */
async function expectOnTop(l: Locator) {
  await expect(l).toBeInViewport({ ratio: 1 });
  const onTop = await l.evaluate((e) => {
    const r = e.getBoundingClientRect();
    return e.contains(document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2));
  });
  expect(onTop, `${await l.textContent()} is covered`).toBe(true);
}

/** The tabs of the lens: those on the bar, then those under "More". */
async function allTabs(page: Page) {
  const onBar = await tabNames(bar(page).getByRole('button'));
  if ((await more(page).count()) === 0) return { onBar, inMore: [] as string[] };
  await more(page).click();
  const inMore = await tabNames(page.getByRole('menuitem'));
  for (const item of await page.getByRole('menuitem').all()) await expectOnTop(item);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  return { onBar, inMore };
}

/** The open tab names itself on the bar, or on "More" for a view-only reader. */
async function expectActive(page: Page, tab: string) {
  const onBar = bar(page).locator('[aria-current="page"]');
  if ((await onBar.count()) > 0) {
    await expect(onBar).toHaveText(tab);
    await expect(onBar).toBeInViewport({ ratio: 1 });
  } else await expect(more(page)).toContainText(`More: ${tab}`);
}

const focused = (page: Page) => page.evaluate(() => document.activeElement?.textContent?.trim() ?? '');

/** Tab from the start of the header until `text` has the focus. */
async function tabTo(page: Page, text: string | RegExp) {
  await page.getByTitle('Back to maps').focus();
  for (let i = 0; i < 40; i++) {
    const now = await focused(page);
    if (typeof text === 'string' ? now === text : text.test(now)) return;
    await page.keyboard.press('Tab');
  }
  throw new Error(`Tab never reached ${text}`);
}

for (const width of WIDTHS) {
  for (const [who, setup] of Object.entries(CASES)) {
    test(`${width} px, ${who}: Wiki in one click, no overlap, every tab by mouse and keyboard`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await open(page, setup);
      await expectNoOverlap(page);
      await shoot(page, `${who}-${width}`);

      const name = await page.getByText('Test harbour bookings', { exact: true }).boundingBox();
      expect(name!.width).toBeGreaterThanOrEqual(120);
      await expect(page.getByTestId('map-header-product')).toHaveCount(setup.product ? 1 : 0);

      const { onBar, inMore } = await allTabs(page);
      const expected = setup.permission === 'admin' ? [...EDITOR_TABS, 'Setup'] : EDITOR_TABS;
      expect([...onBar, ...inMore].sort()).toEqual([...expected].sort());
      // Both keep the order of the tabs.
      for (const part of [onBar, inMore]) expect(part).toEqual(expected.filter((t) => part.includes(t)));

      const wiki = bar(page).getByRole('button', { name: 'Wiki' });
      await expect(wiki).toBeInViewport({ ratio: 1 });
      await wiki.click();
      await expectActive(page, 'Wiki');
      await expect(page).toHaveURL(/view=wiki/);
      await expectNoOverlap(page);

      for (const how of ['mouse', 'keyboard'] as const) {
        for (const tab of expected) {
          const target = bar(page).getByRole('button', { name: tab, exact: true });
          const isOnBar = (await target.count()) > 0;
          if (how === 'mouse') {
            if (!isOnBar) await more(page).click();
            await (isOnBar ? target : page.getByRole('menuitem', { name: tab, exact: true })).click();
          } else {
            await tabTo(page, isOnBar ? tab : /^More.*▾$/);
            await page.keyboard.press('Enter');
            if (!isOnBar) {
              for (let i = 0; i < 20 && (await focused(page)) !== tab; i++) await page.keyboard.press('ArrowDown');
              await page.keyboard.press('Enter');
            }
          }
          await expectActive(page, tab);
          await expect(bar(page).getByRole('button', { name: 'Wiki' })).toBeInViewport({ ratio: 1 });
        }
        await expectNoOverlap(page);
      }
    });
  }
}

for (const role of ['stakeholder', 'pm', 'developer', 'ideaGiver']) {
  test(`1280 px, ${role} lens: Wiki on the bar, no overlap`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await open(page, { permission: 'admin', product: true, role });
    await expectNoOverlap(page);
    await bar(page).getByRole('button', { name: 'Wiki' }).click();
    await expectActive(page, 'Wiki');
  });
}

test('1280 px: an active filter stays in sight; the folded buttons work from "More tools"', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page, { permission: 'admin', product: true }, '&v=v1');
  await expect(page.getByTitle('Clear version filter')).toBeInViewport({ ratio: 1 });
  await expectNoOverlap(page);

  // One blocked ticket: the closed menu says something waits in it.
  const tools = page.getByTestId('header-more-tools');
  await expect(tools).toHaveAccessibleName(/something needs a look/);
  await tools.click();
  const group = page.getByRole('group', { name: 'More tools' });
  for (const b of await group.getByRole('button').all()) await expectOnTop(b);
  await shoot(page, 'more-tools-1280');
  await group.getByRole('button', { name: /% done/ }).click();
  await expect(page.getByText('Realtime', { exact: true })).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  await expect(group).toHaveCount(0);
  await tools.click();
  await group.getByRole('button', { name: /Blocked/ }).click();
  await expect(group).toHaveCount(0);
  await expect(page.getByText('Waits for a part')).toBeVisible();
  await tools.click();
  await group.getByText('Help', { exact: true }).click();
  await expect(group).toHaveCount(0);
  await expect(page.getByText(/User Guide/).first()).toBeVisible();
});

test('the header refits when the window changes', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 800 });
  await open(page, { permission: 'edit' });
  const wide = await tabNames(bar(page).getByRole('button'));
  for (const width of [1440, 1280, 1024, 800]) {
    await page.setViewportSize({ width, height: 800 });
    await page.waitForTimeout(100);
    await expectNoOverlap(page);
    await expect(bar(page).getByRole('button', { name: 'Wiki' })).toBeInViewport({ ratio: 1 });
  }
  await page.setViewportSize({ width: 1920, height: 800 });
  await expect.poll(() => tabNames(bar(page).getByRole('button'))).toEqual(wide);
});

test('with a ticket selected on the mindmap, Tab and Enter in the header still work the header', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await open(page, { permission: 'edit' }, '&node=n1');
  const writes: string[] = [];
  page.on('request', (r) => r.method() === 'POST' && /\/nodes/.test(r.url()) && writes.push(r.url()));
  await tabTo(page, 'Wiki');
  await page.keyboard.press('Enter');
  await expectActive(page, 'Wiki');
  expect(writes).toEqual([]);
});
