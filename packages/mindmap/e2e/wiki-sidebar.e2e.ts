/**
 * The Wiki sidebar in a browser: search and "New page" on top, then "Start
 * here" and the bookmarks, then the pages, then one closed "More" line that
 * stays on screen however long the page list is — on a phone too. This file
 * plays the server; the data is made up. `SHOTS=<dir>` also saves pictures.
 */
import { expect, test, type Page } from '@playwright/test';
import { makeNode, MAP_ID, WORKFLOW } from '../src/__tests__/needsYouFixtures.js';

type Permission = 'view' | 'edit' | 'admin';
const T = '2026-12-01T10:00:00Z';
const folder = (dir: string, titles: string[]) => Object.fromEntries(titles.map((t) => [`docs/${dir}/${t.toLowerCase().replace(/ /g, '-')}.md`, `# ${t}`]));
const PAGES: Record<string, string> = {
  'README.md': '# Harbour\n\nHarbour books berths for visiting boats.\n\n## What it does\n\nA skipper picks a berth, pays and gets a gate code.',
  'docs/architecture.md': '# Architecture\n\nThe parts.',
  'docs/api.md': '# API\n\nThe endpoints.',
  'docs/berth-prices.md': '# Berth prices',
  'docs/gate-codes.md': '# Gate codes',
  'docs/winter-storage.md': '# Winter storage',
  ...folder('operations', ['Backups', 'Deploys', 'Incidents', 'Monitoring', 'On call', 'Passwords', 'Restore', 'Servers']),
  ...folder('handbook', ['Cleaning', 'Crane', 'Events', 'Fuel dock', 'Guests', 'Harbour master', 'Insurance', 'Lost and found']),
  'CONTRIBUTING.md': '# Contributing',
  'packages/app/README.md': '# App',
};

const bookmark = (id: string, scope: 'team' | 'mine', docPath: string, label: string, position: number) => ({ id, mapId: MAP_ID, scope, docPath, headingId: null, label, position, createdBy: 'u1', createdAt: T });
const proposal = (nodeId: string, title: string, over: object = {}) => ({
  nodeId,
  mapId: MAP_ID,
  title,
  description: 'Made up.',
  kind: 'addition',
  anchor: null,
  proposer: { kind: 'user', userId: 'u3' },
  proposerName: 'Robin',
  stage: 'proposed',
  approval: { state: 'proposed', merge: 'pr-only', by: null, at: T },
  declineReason: null,
  mergedInto: null,
  supporters: [],
  commentCount: 0,
  createdAt: T,
  ...over,
});

const answers = (permission: Permission): Record<string, unknown> => ({
  '': {
    map: { id: MAP_ID, workspaceId: 'w1', name: 'Harbour', description: null, rootNodeId: 'root', createdBy: 'u9', effortUnit: 'days', statusWorkflow: WORKFLOW, customFieldDefs: [], defaultLayout: 'tree', healthThreshold: 0.2, phases: [], baselines: [], wipLimit: null, fleetId: null, dispatchGate: [], aiPolicy: 'any' },
    nodes: [{ ...makeNode('root', { parentId: null, text: 'Harbour', approval: null }), computedEffort: 0, computedProgress: 0, healthSignal: 'on_track', actualEffort: null }],
  },
  '/members': { members: [{ userId: 'u1', name: 'Kim', email: 'kim@example.com', permission }] },
  '/docs': {
    repo: { owner: 'example', name: 'harbour', branch: 'main', webUrl: 'https://example.com/r', fileWebUrlBase: 'https://example.com/r/blob/main/' },
    treeSha: 't',
    docs: Object.keys(PAGES).map((path) => ({ path, sha: `sha-${path}`, size: PAGES[path].length })),
    truncated: false,
  },
  '/wiki/bookmarks': {
    bookmarks: [bookmark('b1', 'team', 'README.md', 'What Harbour is', 1), bookmark('b2', 'team', 'docs/handbook/guests.md', 'Welcoming guests', 2), bookmark('b3', 'mine', 'docs/operations/on-call.md', 'On call', 1)],
  },
  '/asks/for-me': {
    items: [
      {
        askId: 'a1', mapId: MAP_ID, question: 'Do guests pay by card at the fuel dock?', title: 'Card payment at the fuel dock?', options: [], askedBy: 'Robin', forMe: true, whoKnows: null, urgent: false, since: T,
        context: { ticketUrl: null, ticketLabel: null, nodeId: null, nodeTitle: null, docPath: 'docs/handbook/fuel-dock.md', proposalId: null, proposalTitle: null },
      },
    ],
  },
  '/proposals': {
    items: [
      proposal('p1', 'Text the gate code'),
      proposal('p2', 'Show free berths on a map'),
      proposal('p3', 'Pay for winter storage online', { proposer: { kind: 'user', userId: 'u1' }, proposerName: 'Kim', stage: 'accepted', approval: { state: 'approved', merge: 'pr-only', by: 'Robin', at: T } }),
    ],
  },
  '/decisions': { items: [] },
  '/wiki-setup': { mapId: MAP_ID, mapName: 'Harbour', steps: [], ready: true, done: 0, wanted: 0, next: null, aiModel: null, weekly: { enabled: false, weekday: 1 }, gap: null, readers: null },
  '/showcase': {
    showcase: { id: 's1', mapId: MAP_ID, status: 'published', audiences: [{ id: 'newcomer', label: 'a new teammate', suggestedPath: [0] }], sourceCommit: null, openQuestions: [], quick: false, freshnessCheckedAt: null, freshnessMerge: null, publishedBy: null, publishedAt: T, createdAt: T, updatedAt: T },
    chapters: [{ id: 'c0', showcaseId: 's1', position: 0, title: 'A berth in five minutes', readingMinutes: 2, body: 'A skipper opens the app.', example: null, sources: [], status: 'published', sourceCommit: null, stale: null, diveTopics: [], createdAt: T, updatedAt: T, dives: [] }],
  },
  '/showcase/docs-fill': { enabled: false, canFill: true, reason: null, message: null, openTicket: null, started: false, offer: true },
});

async function open(page: Page, permission: Permission) {
  const known = answers(permission);
  await page.routeWebSocket(/\/ws\//, () => {});
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const json = (data: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    const rest = url.pathname.replace(`/api/maps/${MAP_ID}`, '');
    if (rest === '/docs/file') {
      const path = url.searchParams.get('path')!;
      return json({ path, sha: `sha-${path}`, size: PAGES[path].length, text: PAGES[path], utf8: true, webUrl: `https://example.com/r/blob/main/${path}` });
    }
    return rest in known ? json(known[rest]) : json({ error: { code: 'NOT_FOUND', message: 'not in this test' } }, 404);
  });
  await page.goto('/e2e/harness.html?shell=wiki&page=README.md');
  await expect(page.getByRole('main').getByRole('heading', { name: /^Harbour/ })).toBeVisible();
  await expect(pages(page).getByRole('button', { name: 'Berth prices' })).toBeAttached();
  await expect(page.getByText('Can you help? (1)')).toBeAttached();
}

const pages = (page: Page) => page.getByRole('navigation', { name: 'Wiki pages' });

async function shot(page: Page, name: string) {
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
}

for (const [device, viewport] of [
  ['desktop', { width: 1280, height: 800 }],
  ['phone', { width: 390, height: 800 }],
] as const) {
  test.describe(device, () => {
    test.use({ viewport });

    for (const permission of ['view', 'admin'] as const) {
      test(`first screen, ${permission}`, async ({ page }) => {
        await open(page, permission);
        await shot(page, `${device}-${permission}`);
        const more = page.getByTestId('wiki-more');
        const line = more.locator('summary').first();
        await expect(line).toBeInViewport({ ratio: 1 });
        await expect(line).toContainText('More');
        await expect(more.getByLabel('3 waiting')).toBeVisible();
        await expect(more.getByRole('button', { name: 'Decisions' })).toBeHidden();
        // The pages are on the first screen, between the search and "More".
        const first = pages(page).getByRole('button', { name: 'Overview' });
        await expect(first).toBeInViewport({ ratio: 1 });
        const y = async (l: typeof line) => (await l.boundingBox())!.y;
        expect(await y(page.getByLabel('Search the wiki'))).toBeLessThan(await y(first));
        expect(await y(first)).toBeLessThan(await y(line));

        await line.click();
        await expect(more.getByRole('navigation', { name: 'Tours' })).toBeInViewport({ ratio: 1 });
        await expect(line).toBeInViewport({ ratio: 1 });
        await shot(page, `${device}-${permission}-more`);
        const last = more.getByText('Other files in the repo (2)');
        await last.scrollIntoViewIfNeeded();
        await expect(last).toBeInViewport({ ratio: 1 });
      });
    }
  });
}
