/**
 * "Propose a structure" in a browser, on a desktop and a phone: from the
 * setup card to the review, one topic renamed, approved, and all of it still
 * there after a reload. This file plays the server; the data is made up.
 * `SHOTS=<dir>` also saves pictures.
 */
import { expect, test, type Page } from '@playwright/test';
import { wikiSetupSteps } from '@mindblown/core';
import { makeNode, MAP_ID, WORKFLOW } from '../src/__tests__/needsYouFixtures.js';

const TEXT: Record<string, string> = {
  'README.md': '# Harbour',
  'docs/berth-prices.md': '# Berth prices\n\nA berth costs 30 a night, up to 12 metres.',
  'docs/booking.md': '# Booking a berth\n\nBook online or call the office.',
  'docs/gate-codes.md': '# Gate codes\n\nThe code changes every Monday.',
  'docs/winter-storage.md': '# Winter storage\n\nBoats come out in October.',
};
const PROPOSAL = {
  id: 's1',
  topics: ['For guests', 'Running the harbour'],
  pages: [
    { path: 'README.md', topic: 'For guests' },
    { path: 'docs/berth-prices.md', topic: 'For guests' },
    { path: 'docs/booking.md', topic: 'For guests' },
    { path: 'docs/gate-codes.md', topic: 'Running the harbour' },
    { path: 'docs/winter-storage.md', topic: null },
  ],
  startHere: [
    { path: 'docs/booking.md', reason: 'You know how a guest gets a berth.' },
    { path: 'docs/berth-prices.md', reason: 'You know what a night costs and which boats fit.' },
    { path: 'docs/gate-codes.md', reason: 'You know how to get in after hours.', readerHidden: 'it matches docs/gate-*' },
  ],
  createdAt: '2026-12-01T10:00:00Z',
};

async function open(page: Page) {
  let suggestion: typeof PROPOSAL | null = null;
  let topics: Array<{ id: string; name: string }> = [];
  let topicOf: Record<string, string | undefined> = {};
  let bookmarks: object[] = [];
  await page.routeWebSocket(/\/ws\//, () => {});
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const post = route.request().method() === 'POST';
    const json = (data: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    const rest = url.pathname.replace(`/api/maps/${MAP_ID}`, '');
    if (rest === '/api/ai/config') return json({ capabilities: { chat: false, structured: true, embeddings: false } });
    if (rest === '/docs/file') {
      const path = url.searchParams.get('path')!;
      return json({ path, sha: `sha-${path}`, size: 20, text: TEXT[path], utf8: true, webUrl: `https://example.com/r/blob/main/${path}` });
    }
    if (rest === '/wiki/topic-suggestion') {
      if (post) suggestion = PROPOSAL;
      return json({ suggestion });
    }
    if (rest === '/wiki/topic-suggestion/s1/approve') {
      const body = route.request().postDataJSON() as { topics: string[]; pages: Array<{ path: string; topic: string | null }>; startHere: string[] };
      topics = body.topics.map((name) => ({ id: name, name }));
      topicOf = Object.fromEntries(body.pages.map((p) => [p.path, p.topic ?? undefined]));
      bookmarks = body.startHere.map((docPath, i) => ({ id: `b${i}`, mapId: MAP_ID, scope: 'team', docPath, headingId: null, label: TEXT[docPath].split('\n')[0].slice(2), position: i + 1, createdBy: 'u1', createdAt: PROPOSAL.createdAt }));
      suggestion = null;
      return json({ topics });
    }
    const weekly = { enabled: true, weekday: 5 };
    const known: Record<string, unknown> = {
      '': {
        map: { id: MAP_ID, workspaceId: 'w1', name: 'Harbour', description: 'Harbour books berths for visiting boats.', rootNodeId: 'root', createdBy: 'u1', effortUnit: 'days', statusWorkflow: WORKFLOW, customFieldDefs: [], defaultLayout: 'tree', healthThreshold: 0.2, phases: [], baselines: [], wipLimit: null, fleetId: null, dispatchGate: [], aiPolicy: 'any' },
        nodes: [{ ...makeNode('root', { parentId: null, text: 'Harbour', approval: null }), computedEffort: 0, computedProgress: 0, healthSignal: 'on_track', actualEffort: null }],
      },
      '/members': { members: [{ userId: 'u1', name: 'Kim', email: 'kim@example.com', permission: 'admin' }] },
      '/docs': {
        repo: { owner: 'example', name: 'harbour', branch: 'main', webUrl: 'https://example.com/r', fileWebUrlBase: 'https://example.com/r/blob/main/' },
        treeSha: 't',
        topics,
        docs: Object.keys(TEXT).map((path) => ({ path, sha: `sha-${path}`, size: 20, topicId: topicOf[path] })),
        truncated: false,
      },
      '/wiki-setup': {
        mapId: MAP_ID,
        mapName: 'Harbour',
        ...wikiSetupSteps({
          repo: { owner: 'example', name: 'harbour', forgeKind: 'github', problem: null },
          fleet: { name: 'f' },
          aiPolicy: 'any',
          aiModel: 'claude',
          gap: { pages: [], toWrite: [] },
          gapError: null,
          docsFillTicket: null,
          structure: { topics: topics.length, startHere: bookmarks.length, pages: 5, waits: suggestion !== null },
          tour: { status: 'published' },
          tourTicket: null,
          tourTicketDone: null,
          docDriftSweep: true,
          weekly,
          readers: { hiddenFiles: 0, byReason: [], scanned: { docs: 5, chapters: 0, dives: 0 }, skippedDocs: 0, hits: [] },
          readersError: null,
          readerFixTicket: null,
          dismissed: [],
        }),
        aiModel: 'claude',
        weekly,
        gap: null,
        readers: null,
      },
      '/docs/waiting-changes': { items: [] },
      '/wiki/bookmarks': { bookmarks },
      '/proposals': { items: [] },
      '/decisions': { items: [] },
      '/showcase': { showcase: null, chapters: [] },
    };
    return rest in known ? json(known[rest]) : json({ error: { code: 'NOT_FOUND', message: 'not in this test' } }, 404);
  });
  await page.goto('/e2e/harness.html?shell=wiki');
}

for (const [device, viewport] of [
  ['desktop', { width: 1280, height: 900 }],
  ['phone', { width: 390, height: 800 }],
] as const) {
  test(`proposed, reviewed and approved once, ${device}`, async ({ page }) => {
    const shot = async (name: string, fullPage = false) => {
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/wiki-structure-${name}-${device}.png`, fullPage });
    };
    await page.setViewportSize(viewport);
    await open(page);
    const main = page.getByRole('main');
    const pages = page.getByRole('navigation', { name: 'Wiki pages' });
    const propose = main.getByRole('button', { name: 'Propose a structure' });
    await propose.scrollIntoViewIfNeeded();
    await shot('step');
    await propose.click();

    const review = main.getByRole('region', { name: 'Proposed structure' });
    await expect(review.getByRole('heading', { name: 'Proposed structure to review' })).toBeInViewport({ ratio: 1 });
    await expect(review.getByText(/only view the map don't see this page/)).toBeVisible();
    await expect(pages.getByRole('group', { name: 'For guests' })).toHaveCount(0);
    expect(await page.evaluate(() => [...document.querySelectorAll('main, main *')].filter((e) => e.getBoundingClientRect().right > window.innerWidth + 1).length)).toBe(0);
    await shot('review');

    await review.getByLabel('New topic Running the harbour').fill('For the crew');
    await review.getByLabel('Topic of Winter storage').selectOption({ label: 'For the crew' });
    await review.getByRole('checkbox', { name: /Gate codes/ }).uncheck();
    await review.getByRole('button', { name: 'Approve' }).scrollIntoViewIfNeeded();
    await shot('changed');
    await review.getByRole('button', { name: 'Approve' }).click();
    await expect(review).toHaveCount(0);

    for (const reload of [false, true]) {
      if (reload) await page.reload();
      await expect(pages.getByRole('group', { name: 'For the crew' }).getByRole('button')).toHaveText(['Gate codes', 'Winter storage']);
      await expect(pages.getByRole('group', { name: 'For guests' })).toHaveCount(1);
      await expect(page.getByRole('navigation', { name: 'Start here' })).toContainText('Berth prices');
      await expect(page.getByRole('navigation', { name: 'Start here' })).not.toContainText('Gate codes');
    }
    await shot('after');
  });
}
