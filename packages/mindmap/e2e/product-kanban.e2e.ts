/**
 * Products 4/7 in a browser: the Kanban's "Whole product" toggle puts the
 * cards of every map of the product the reader can view on one board,
 * columns by status category, each card with its map's chip; the chip row
 * narrows to one map; a drop writes the card's own map's status; a click
 * opens the card in its own map. This file plays the server.
 */
import { expect, test, type Page } from '@playwright/test';
import type { StatusDef } from '@mindblown/core';
import { makeNode, MAP_ID, WORKFLOW } from '../src/__tests__/needsYouFixtures.js';

const PRODUCT_ID = 'prod-1';
const API_WORKFLOW: StatusDef[] = [
  { id: 'open', name: 'Open', category: 'todo', color: '#64748b', position: 0 },
  { id: 'working', name: 'Working', category: 'in_progress', color: '#2563eb', position: 1 },
  { id: 'review', name: 'In review', category: 'in_progress', color: '#7c3aed', position: 2 },
  { id: 'closed', name: 'Closed', category: 'done', color: '#16a34a', position: 3 },
];

const mapOf = (id: string, name: string, statusWorkflow: StatusDef[]) => ({
  id,
  workspaceId: 'w1',
  name,
  description: null,
  rootNodeId: `${id}-root`,
  effortUnit: 'days',
  statusWorkflow,
  customFieldDefs: [],
  defaultLayout: 'tree',
  healthThreshold: 0.2,
  phases: [],
  baselines: [],
  wipLimit: null,
  fleetId: null,
  dispatchGate: [],
  productId: PRODUCT_ID,
  productName: 'Shop',
});
const withComputed = <T extends object>(n: T) => ({ ...n, computedEffort: 0, computedProgress: 0, healthSignal: 'on_track', actualEffort: null });

const WEB = mapOf(MAP_ID, 'Web shop', WORKFLOW);
const API = mapOf('map-2', 'Payments API', API_WORKFLOW);
const WEB_NODES = [
  makeNode(`${MAP_ID}-root`, { parentId: null, text: 'Web shop', approval: null, childrenIds: ['w-cart', 'w-search'] }),
  makeNode('w-cart', { parentId: `${MAP_ID}-root`, text: 'Cart page', status: 'doing' }),
  makeNode('w-search', { parentId: `${MAP_ID}-root`, text: 'Search box', status: 'todo' }),
];
const API_NODES = [
  makeNode('map-2-root', { mapId: 'map-2', parentId: null, text: 'Payments API', approval: null, childrenIds: ['a-refund', 'a-review', 'a-webhook'] }),
  makeNode('a-refund', { mapId: 'map-2', parentId: 'map-2-root', text: 'Refund endpoint', status: 'Open' }),
  makeNode('a-review', { mapId: 'map-2', parentId: 'map-2-root', text: 'Card tokens', status: 'In review', blockedReason: 'Needs the PSP sandbox key' }),
  makeNode('a-webhook', { mapId: 'map-2', parentId: 'map-2-root', text: 'Webhook retries', status: 'Closed' }),
];

interface Call {
  method: string;
  path: string;
  body: unknown;
}

async function serve(page: Page): Promise<Call[]> {
  const calls: Call[] = [];
  await page.routeWebSocket(/\/ws\//, () => {});
  await page.route('**/api/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const body = req.postData() ? JSON.parse(req.postData()!) : null;
    calls.push({ method: req.method(), path, body });
    const json = (data: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (path === `/api/maps/${MAP_ID}`) return json({ map: WEB, nodes: WEB_NODES.map(withComputed) });
    if (path === '/api/maps/map-2') return json({ map: API, nodes: API_NODES.map(withComputed) });
    // Listed, but the reader may not view it (e.g. access revoked since): adds nothing.
    if (path === '/api/maps/map-3') return json({ error: { code: 'FORBIDDEN', message: 'No access' } }, 403);
    if (path === `/api/products/${PRODUCT_ID}`) {
      const entry = (id: string, name: string) => ({ id, name, computedProgress: 0, healthSignal: 'on_track', archivedAt: null });
      return json({ id: PRODUCT_ID, name: 'Shop', ownerId: 'u1', maps: [entry(MAP_ID, 'Web shop'), entry('map-2', 'Payments API'), entry('map-3', 'Secret')], isOwner: true });
    }
    const one = path.match(/^\/api\/maps\/map-2\/nodes\/([^/]+)$/);
    if (one && req.method() === 'PUT') {
      const n = API_NODES.find((x) => x.id === one[1])!;
      return json({ ...n, ...body });
    }
    return json({ error: { code: 'NOT_FOUND', message: 'not in this test' } }, 404);
  });
  return calls;
}

const card = (page: Page, text: string) => page.locator('div[draggable="true"]', { hasText: text });

test.describe('desktop', () => {
  test.use({ viewport: { width: 1400, height: 800 } });

  test('whole product: both maps on one board with chips; the chip row narrows to one map', async ({ page }, info) => {
    const calls = await serve(page);
    await page.goto('/e2e/harness.html?shell=desktop');
    await expect(card(page, 'Cart page')).toBeVisible();
    await expect(card(page, 'Refund endpoint')).toHaveCount(0);
    await expect(page.getByTestId('kanban-map-filter')).toHaveCount(0);

    await page.getByTestId('kanban-scope-product').click();
    await expect(card(page, 'Refund endpoint')).toBeVisible();
    await expect(card(page, 'Refund endpoint').getByTestId('kanban-card-map')).toHaveText('Payments API');
    await expect(card(page, 'Cart page').getByTestId('kanban-card-map')).toHaveText('Web shop');
    // Columns by category: "In review" (map 2) and "Doing" (map 1) meet in In progress.
    const inProgress = page.locator('div', { has: page.getByText('In progress', { exact: true }) }).filter({ has: card(page, 'Cart page') }).last();
    await expect(inProgress).toContainText('Card tokens');
    // Everything a card shows today stays: the blocker reason.
    await expect(card(page, 'Card tokens').getByTestId('kanban-card-blocked')).toBeVisible();
    // The map the reader can't view: no chip, no cards.
    await expect(page.getByTestId('kanban-map-filter-map-3')).toHaveCount(0);
    expect(calls.some((c) => c.path === '/api/maps/map-3')).toBe(true);
    await page.screenshot({ path: info.outputPath('product-kanban.png') });

    await page.getByTestId('kanban-map-filter-map-2').click();
    await expect(card(page, 'Refund endpoint')).toBeVisible();
    await expect(card(page, 'Cart page')).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('product-kanban-filtered.png') });
    await page.getByTestId('kanban-map-filter-all').click();
    await expect(card(page, 'Cart page')).toBeVisible();
  });

  test("a drop writes the category's first status of the card's own map", async ({ page }) => {
    const calls = await serve(page);
    await page.goto('/e2e/harness.html?shell=desktop');
    await page.getByTestId('kanban-scope-product').click();
    await expect(card(page, 'Refund endpoint')).toBeVisible();
    await card(page, 'Refund endpoint').dragTo(card(page, 'Cart page'));
    await expect.poll(() => calls.find((c) => c.method === 'PUT' && c.path === '/api/maps/map-2/nodes/a-refund')?.body).toEqual({ status: 'Working' });
  });

  test('a card of another map opens in its own map', async ({ page }) => {
    await serve(page);
    await page.goto('/e2e/harness.html?shell=desktop');
    await page.getByTestId('kanban-scope-product').click();
    await card(page, 'Refund endpoint').click();
    await expect(page.getByPlaceholder('Node title')).toHaveValue('Refund endpoint');
    expect(await page.evaluate(() => (window as unknown as { __store: { getState(): { currentMapId: string } } }).__store.getState().currentMapId)).toBe('map-2');
  });
});
