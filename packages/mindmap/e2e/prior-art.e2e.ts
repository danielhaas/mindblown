/**
 * Prior art 2/3 in a browser: "Research prior art" in the detail panel
 * starts a run, shows it running (also after the panel is reopened), and
 * links the report when the socket says it landed — no reload, no polling.
 * A refusal explains itself and starts nothing. This file plays the
 * server: REST through page.route, the socket through routeWebSocket.
 */
import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { makeNode, MAP_ID, WORKFLOW } from '../src/__tests__/needsYouFixtures.js';

const withComputed = <T extends object>(n: T) => ({ ...n, computedEffort: 0, computedProgress: 0, healthSignal: 'on_track', actualEffort: null });
const ROOT = withComputed(makeNode('root', { parentId: null, text: 'Project', childrenIds: ['leaf'] }));
const LEAF = withComputed(makeNode('leaf', { text: 'Sync engine' }));
const MAP = {
  id: MAP_ID, workspaceId: 'w1', name: 'Project', description: null, rootNodeId: 'root',
  effortUnit: 'days', statusWorkflow: WORKFLOW, customFieldDefs: [], defaultLayout: 'tree',
  healthThreshold: 0.2, phases: [], baselines: [], wipLimit: null, fleetId: null,
  computedProgress: 0, healthSignal: 'on_track',
};
const REPORT = {
  id: 'att-1', kind: 'file', url: '/api/media/0123456789abcdef0123456789abcdef01234567/report.md',
  title: 'Prior art — Sync engine — 16.12.2026.md', mimeType: 'text/markdown', sizeBytes: 2048,
  addedBy: 'u1', addedAt: '2026-12-16T09:10:00Z',
};

interface Server {
  posts: unknown[];
  socket: () => WebSocketRoute | null;
}

async function serve(page: Page, opts: { refuse?: { status: number; code: string; message: string } } = {}): Promise<Server> {
  let run: Record<string, unknown> | null = null;
  const posts: unknown[] = [];
  let socket: WebSocketRoute | null = null;
  await page.routeWebSocket(/\/ws\//, (ws) => {
    socket = ws;
  });
  await page.route('**/api/**', (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const json = (data: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (path === `/api/maps/${MAP_ID}`) return json({ map: MAP, nodes: [ROOT, LEAF] });
    if (path === `/api/maps/${MAP_ID}/nodes/leaf/prior-art`) {
      if (req.method() === 'GET') return json({ run });
      posts.push(req.postData() ? JSON.parse(req.postData()!) : null);
      if (opts.refuse) return json({ error: { code: opts.refuse.code, message: opts.refuse.message } }, opts.refuse.status);
      run = { runId: 'r1', nodeId: 'leaf', mapId: MAP_ID, state: 'running', startedAt: new Date().toISOString() };
      return json({ run }, 202);
    }
    return json({ error: { code: 'NOT_FOUND', message: 'not in this test' } }, 404);
  });
  return { posts, socket: () => socket };
}

const select = (page: Page, id: string | null) =>
  page.evaluate((nid) => (window as never as { __store: { getState(): { selectNode(id: string | null): void } } }).__store.getState().selectNode(nid), id);

test('click → running → report link without reload', async ({ page }) => {
  const server = await serve(page);
  await page.goto('/e2e/harness.html?shell=desktop');
  await expect(page.getByText('Sync engine').first()).toBeVisible();
  await select(page, 'leaf');

  await page.getByTestId('prior-art-hint').fill('focus on self-hosted tools');
  await page.getByTestId('prior-art-start').click();
  await expect(page.getByTestId('prior-art-running')).toHaveText(/^Searching the web… \(started \d\d:\d\d\)$/);
  expect(server.posts).toEqual([{ hint: 'focus on self-hosted tools' }]);

  // Close and reopen the panel: still running, read from GET.
  await select(page, null);
  await expect(page.getByTestId('prior-art')).toHaveCount(0);
  await select(page, 'leaf');
  await expect(page.getByTestId('prior-art-running')).toBeVisible();

  // The server's broadcasts, in its order: the node with the attachment, then the run.
  const done = { runId: 'r1', nodeId: 'leaf', mapId: MAP_ID, state: 'done', startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), attachmentId: REPORT.id };
  server.socket()!.send(JSON.stringify({ type: 'node:updated', nodeId: 'leaf', fields: ['attachments'], node: { ...LEAF, attachments: [REPORT] } }));
  server.socket()!.send(JSON.stringify({ type: 'prior-art:updated', nodeId: 'leaf', run: done }));

  const link = page.getByTestId('prior-art-report');
  await expect(link).toHaveText(/Prior art report/);
  await expect(link).toHaveAttribute('href', REPORT.url);
  await expect(page.getByTestId('prior-art-running')).toHaveCount(0);
  // The same file sits in the node's attachments (what the Files tab lists).
  await expect(page.getByRole('link', { name: REPORT.title })).toBeVisible();
  await page.screenshot({ path: 'test-results/prior-art-done.png' });
});

test('with Claude unavailable the button explains why and starts nothing', async ({ page }) => {
  const message = 'Prior-art search needs Claude, which is unavailable right now (no Anthropic API key is configured on this server)';
  const server = await serve(page, { refuse: { status: 503, code: 'AI_UNAVAILABLE', message } });
  await page.goto('/e2e/harness.html?shell=desktop');
  await expect(page.getByText('Sync engine').first()).toBeVisible();
  await select(page, 'leaf');
  await page.getByTestId('prior-art-start').click();
  await expect(page.getByTestId('prior-art-refused')).toHaveText(message);
  const btn = page.getByTestId('prior-art-start');
  await expect(btn).toBeDisabled();
  await expect(btn).toHaveAttribute('title', message);
  await expect(page.getByTestId('prior-art-running')).toHaveCount(0);
  expect(server.posts).toHaveLength(1);
  await page.screenshot({ path: 'test-results/prior-art-refused.png' });
});

test('the action is on a parent node too', async ({ page }) => {
  await serve(page);
  await page.goto('/e2e/harness.html?shell=desktop');
  await expect(page.getByText('Sync engine').first()).toBeVisible();
  await select(page, 'root');
  await expect(page.getByTestId('prior-art-start')).toHaveText('Research prior art');
});
