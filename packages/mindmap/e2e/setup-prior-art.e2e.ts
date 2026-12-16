/**
 * Prior art 3/3 in a browser: a new project from the wizard starts a
 * prior-art search on the root, the repo step is usable at once, the
 * status line turns into "Found N …" when the socket says the run is done,
 * and "Draft the plan with AI" sends the report along. This file plays the
 * server (REST through page.route, the socket through routeWebSocket).
 */
import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { WORKFLOW } from '../src/__tests__/needsYouFixtures.js';

const MAP_ID = 'm-new';
const REPORT_URL = `/api/media/${'a'.repeat(40)}/prior-art.md`;
const REPORT = `# Prior art: bread orders

## Findings
- **Bakesy** — order pages for bakeries. [Bakesy](https://bakesy.example)
- **Crumb** — open-source bakery shop. [Crumb](https://crumb.example)

## Verdict
**Adapt existing** — fork Crumb and add pickup slots.

---

Researched 16.12.2026 by claude with 3 web searches.
`;

const MAP = {
  id: MAP_ID,
  workspaceId: 'w1',
  name: 'Bakery',
  description: 'Bread to order online.',
  rootNodeId: 'root',
  createdBy: 'u1',
  effortUnit: 'days',
  statusWorkflow: WORKFLOW,
  customFieldDefs: [],
  defaultLayout: 'tree',
  healthThreshold: 0.2,
  phases: [],
  baselines: [],
  wipLimit: null,
  fleetId: null,
  setupCompletedAt: null,
  computedProgress: 0,
  healthSignal: 'on_track',
};
const ROOT = {
  id: 'root', mapId: MAP_ID, parentId: null, childrenIds: [], text: 'Bakery', description: null, externalLinks: [], attachments: [],
  status: 'todo', tags: [], blockedReason: null, priority: null, effortEstimate: null, percentComplete: null, dueDate: null,
  startDate: null, assigneeIds: [], dependencies: [], scopes: [], revision: 1,
  computedEffort: 0, computedProgress: 0, healthSignal: 'on_track', actualEffort: null,
};
const RUN = { runId: 'r1', nodeId: 'root', mapId: MAP_ID, state: 'running', startedAt: new Date().toISOString() };

interface Server {
  calls: { method: string; path: string; body: unknown }[];
  socket: () => WebSocketRoute | null;
}

async function serve(page: Page, opts: { anthropic: boolean }): Promise<Server> {
  const calls: Server['calls'] = [];
  let started = false;
  let socket: WebSocketRoute | null = null;
  await page.routeWebSocket(/\/ws\//, (ws) => {
    socket = ws;
  });
  await page.route('**/api/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const body = req.postData() ? JSON.parse(req.postData()!) : null;
    calls.push({ method: req.method(), path, body });
    const json = (data: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (path === '/api/ai/config') {
      return json({
        enabled: true,
        capabilities: { enabled: true, chat: true, structured: true, embeddings: false, triage: false },
        available: { ollama: !opts.anthropic, anthropic: opts.anthropic },
        claudeOutage: null,
      });
    }
    if (path === '/api/maps' && req.method() === 'POST') return json({ map: MAP }, 201);
    if (path === '/api/maps') return json([]);
    if (path === `/api/maps/${MAP_ID}`) return json({ map: MAP, nodes: [ROOT] });
    if (path === `/api/maps/${MAP_ID}/nodes/root/prior-art`) {
      if (req.method() === 'POST') started = true;
      return json({ run: started ? RUN : null }, req.method() === 'POST' ? 202 : 200);
    }
    if (path === REPORT_URL) return route.fulfill({ status: 200, contentType: 'text/markdown', body: REPORT });
    if (path === '/api/ai/braindump/questions') return json({ questions: ['Pickup or delivery?'] });
    if (path === '/api/ai/braindump') return json({ tree: [{ text: 'Fork Crumb and add pickup slots', estimate: 3, children: [] }] });
    return json({ error: { code: 'NOT_FOUND', message: 'not in this test' } }, 404);
  });
  return { calls, socket: () => socket };
}

async function describeProject(page: Page) {
  await page.goto('/e2e/harness.html?shell=setup');
  await page.getByTestId('new-map-name').fill('Bakery');
  await page.getByTestId('setup-description').fill('Bread to order online.');
}

test.use({ viewport: { width: 1280, height: 900 } });

test('describe → search starts → repo step at once → "Found N" → the draft builds on the report', async ({ page }) => {
  const server = await serve(page, { anthropic: true });
  await describeProject(page);
  await expect(page.getByTestId('setup-prior-art')).toBeChecked();
  await page.getByTestId('new-map-create').click();

  // The repo step is usable while the search runs.
  await expect(page.getByTestId('setup-repo-skip')).toBeEnabled();
  await expect(page.getByTestId('setup-prior-art-status')).toHaveText('Searching for existing projects…');
  const start = server.calls.find((c) => c.method === 'POST' && c.path.endsWith('/prior-art'));
  expect(start?.body).toEqual({ hint: 'Bread to order online.' });

  await page.getByTestId('setup-repo-skip').click();
  await expect(page.getByTestId('setup-plan-summary')).toBeVisible();
  await expect(page.getByTestId('setup-prior-art-status')).toHaveText('Searching for existing projects…');

  // The server's broadcasts at the end of a run: the attachment, then the run.
  await expect.poll(() => server.socket()).not.toBeNull();
  const att = { id: 'att1', kind: 'file', url: REPORT_URL, title: 'Prior art — Bakery — 16.12.2026.md', mimeType: 'text/markdown' };
  server.socket()!.send(JSON.stringify({ type: 'node:updated', nodeId: 'root', fields: ['attachments'], node: { ...ROOT, attachments: [att] } }));
  server.socket()!.send(JSON.stringify({ type: 'prior-art:updated', nodeId: 'root', run: { ...RUN, state: 'done', attachmentId: 'att1' } }));
  await expect(page.getByTestId('setup-prior-art-status')).toContainText('Found 2 projects — verdict: Adapt existing (Crumb)');
  await expect(page.getByTestId('setup-prior-art-report')).toHaveAttribute('href', REPORT_URL);

  await page.getByTestId('setup-plan-draft').click();
  await expect(page.getByTestId('braindump-questions')).toContainText('Pickup or delivery?');
  await page.getByTestId('braindump-draft').click();
  await expect(page.getByRole('button', { name: 'Create 1 node' })).toBeVisible();
  expect(await page.locator('input, textarea').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value))).toContain('Fork Crumb and add pickup slots');
  const questions = server.calls.find((c) => c.path === '/api/ai/braindump/questions');
  const draft = server.calls.find((c) => c.path === '/api/ai/braindump');
  expect((questions?.body as { priorArt?: string }).priorArt).toBe(REPORT);
  expect((draft?.body as { priorArt?: string }).priorArt).toBe(REPORT);
});

test('Claude unavailable: no box, the reason, and the wizard works as before', async ({ page }) => {
  const server = await serve(page, { anthropic: false });
  await describeProject(page);
  await expect(page.getByTestId('setup-prior-art-unavailable')).toContainText('needs Claude');
  await expect(page.getByTestId('setup-prior-art')).toHaveCount(0);
  await page.getByTestId('new-map-create').click();
  await expect(page.getByTestId('setup-repo-skip')).toBeEnabled();
  await page.getByTestId('setup-repo-skip').click();
  await expect(page.getByTestId('setup-plan-summary')).toBeVisible();
  await expect(page.getByTestId('setup-prior-art-status')).toHaveCount(0);
  expect(server.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prior-art'))).toBe(false);
});
