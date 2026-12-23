/**
 * Opening the app on a wiki link, with a server that is slow when it is
 * asked for much at once: every answer takes LATENCY_MS plus WORK_MS of
 * work, and the calls it has at one time share its one processor. This file
 * plays the server; the data is made up. It prints how many calls went out
 * before the pages showed, and when they did.
 */
import { expect, test } from '@playwright/test';
import { makeNode, MAP_ID, WORKFLOW } from '../src/__tests__/needsYouFixtures.js';

const LATENCY_MS = 100;
const WORK_MS = 50;

interface Noted {
  sent: Array<{ url: string; before: boolean; at: number }>;
  shownAt: number;
}

const M = `/api/maps/${MAP_ID}`;
const docs = ['Berths', 'Cranes', 'Winter storage'].map((title) => ({ path: `docs/${title.toLowerCase().replace(' ', '-')}.md`, sha: title, size: 20, title }));
const KNOWN: Record<string, unknown> = {
  '/api/auth/me': { id: 'u1', name: 'Kim', email: 'kim@example.com' },
  '/api/maps': [{ id: MAP_ID, name: 'Harbour', computedProgress: 0, healthSignal: 'on_track' }],
  [M]: {
    map: { id: MAP_ID, workspaceId: 'w1', name: 'Harbour', description: '', rootNodeId: 'root', createdBy: 'u9', effortUnit: 'days', statusWorkflow: WORKFLOW, customFieldDefs: [], healthThreshold: 0.2, phases: [], baselines: [], setupCompletedAt: '2026-01-01T00:00:00Z', dispatchGate: [], aiPolicy: 'any' },
    nodes: [makeNode('root', { parentId: null, text: 'Harbour', approval: null })],
  },
  [`${M}/members`]: { members: [{ userId: 'u1', name: 'Kim', permission: 'admin' }] },
  [`${M}/access`]: { permission: 'admin', roleLabel: null, invitedByName: null, welcome: false },
  [`${M}/docs`]: { repo: { owner: 'example', name: 'harbour', branch: 'main', webUrl: 'https://example.com/r', fileWebUrlBase: 'https://example.com/r/blob/main/' }, treeSha: 't', topics: [], docs, truncated: false },
  [`${M}/wiki/bookmarks`]: { bookmarks: [] },
  [`${M}/showcase`]: { showcase: null, chapters: [] },
  [`${M}/showcase/suggestions`]: { suggestions: [] },
  [`${M}/asks/for-me`]: { items: [] },
  [`${M}/stalled`]: { stalled: [] },
  [`${M}/decisions`]: { items: [] },
  [`${M}/proposals`]: { items: [] },
  [`${M}/triage-decisions`]: { decisions: [], total: 0 },
  [`${M}/doc-drift/runs`]: { runs: [], running: false },
  [`${M}/docs/waiting-changes`]: { items: [] },
  [`${M}/docs/change-requests`]: { changeRequests: [] },
  '/api/ai/config': { capabilities: { enabled: false, chat: false, structured: false, embeddings: false, triage: false } },
  '/api/cycles': [],
  '/api/versions': [],
  '/api/proposals': { items: [{ nodeId: 'p1', canDecide: true, status: 'open' }] },
  '/api/approvals': { items: [] },
  '/api/doc-prs': { items: [] },
};

test('the pages show first, the rest follows', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addInitScript(() => {
    localStorage.setItem('mindblown_token', 'x');
    // Noted in the page itself: was the page list on screen when the call was made?
    const w = window as unknown as Noted;
    const listShows = () => document.querySelector('nav[aria-label="Wiki pages"] button') !== null;
    w.sent = [];
    const send = window.fetch;
    window.fetch = (input, init) => {
      if (String(input).startsWith('/api/') && (init?.method ?? 'GET') === 'GET') w.sent.push({ url: String(input), before: !listShows(), at: performance.now() });
      return send(input, init);
    };
    new MutationObserver((_, o) => {
      if (!listShows()) return;
      w.shownAt = performance.now();
      o.disconnect();
    }).observe(document, { childList: true, subtree: true });
  });
  await page.routeWebSocket(/\/ws\//, () => {});
  const working = new Set<{ left: number; done: () => void }>();
  let last = Date.now();
  const processor = setInterval(() => {
    const now = Date.now();
    const share = (now - last) / Math.max(1, working.size);
    last = now;
    for (const call of [...working]) {
      call.left -= share;
      if (call.left > 0) continue;
      working.delete(call);
      call.done();
    }
  }, 5);
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    await new Promise((r) => setTimeout(r, LATENCY_MS));
    await new Promise<void>((done) => working.add({ left: WORK_MS, done }));
    const known = url.pathname in KNOWN;
    await route.fulfill({ status: known ? 200 : 404, contentType: 'application/json', body: JSON.stringify(known ? KNOWN[url.pathname] : { error: { code: 'NOT_FOUND', message: 'not in this test' } }) });
  });

  await page.goto(`/e2e/harness.html?shell=app&map=${MAP_ID}&view=wiki`);
  await page.getByRole('navigation', { name: 'Wiki pages' }).getByRole('button', { name: 'Berths' }).waitFor();
  await expect(page.getByTestId('approvals-badge')).toHaveText('1 to approve');
  await page.waitForTimeout(1500);
  const { sent, shownAt } = await page.evaluate(() => {
    const { sent, shownAt } = window as unknown as Noted;
    return { sent, shownAt };
  });
  const before = sent.filter((s) => s.before).map((s) => s.url);
  const twice = sent.map((s) => s.url).filter((u, i, all) => all.indexOf(u) !== i);
  console.log(JSON.stringify({ callsBeforePages: before.length, pagesAfterMs: Math.round(shownAt - sent.find((s) => s.url === '/api/auth/me')!.at), calls: sent.length, twice }));
  expect(twice).toEqual([]);
  expect(before).not.toContain(M);
  expect(before).not.toContain('/api/approvals');

  await page.getByRole('button', { name: 'Kanban' }).first().click();
  await expect(page.getByRole('navigation', { name: 'Wiki pages' })).toBeHidden();
  await expect(page).toHaveURL(/view=kanban/);
  clearInterval(processor);
});
