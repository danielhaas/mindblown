// @vitest-environment jsdom
/**
 * Opening the app on a wiki link, the whole App against a server played at
 * `fetch`: which calls go out, how often, and which wait for the first page.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';

vi.mock('../ws.js', () => ({ connectWs: () => ({ close: () => {}, isConnected: () => true, send: () => {} }) }));

import { resetAiCapabilities } from '../aiCapabilities.js';
import * as api from '../api.js';
import { App } from '../App.js';
import { useMindmapStore } from '../store.js';
import { WIKI_WAIT_MS, wikiOpens, wikiShown } from '../wikiStart.js';
import { makeNode, WORKFLOW } from './needsYouFixtures.js';

const store = () => useMindmapStore.getState();
const T = '2026-12-01T10:00:00Z';
const DOCS = {
  repo: { owner: 'example', name: 'harbour', branch: 'main', webUrl: 'https://example.com/r', fileWebUrlBase: 'https://example.com/r/blob/main/' },
  treeSha: 't',
  topics: [],
  docs: [{ path: 'docs/berths.md', sha: 's1', size: 20, title: 'Berths' }],
  truncated: false,
};
const proposal = { canDecide: true, status: 'open' };
/** What the server answers, by path (a query is ignored); everything else is a 404. */
const ANSWERS: Record<string, unknown> = {
  '/api/auth/me': { id: 'u1', name: 'Kim', email: 'kim@example.com' },
  '/api/maps': [{ id: 'm1', name: 'Harbour', computedProgress: 0, healthSignal: 'on_track' }],
  '/api/maps/m1': {
    map: { id: 'm1', workspaceId: 'w1', name: 'Harbour', description: '', rootNodeId: 'root', createdBy: 'u9', effortUnit: 'days', statusWorkflow: WORKFLOW, customFieldDefs: [], healthThreshold: 0.2, phases: [], baselines: [], setupCompletedAt: T, aiPolicy: 'any', dispatchGate: [] },
    nodes: [{ ...makeNode('root', { parentId: null, text: 'Harbour' }) }],
  },
  '/api/maps/m1/members': { members: [{ userId: 'u1', name: 'Kim', permission: 'admin' }] },
  '/api/maps/m1/access': { permission: 'admin', roleLabel: null, invitedByName: 'Ada', welcome: true },
  '/api/maps/m1/docs/file': { path: 'docs/berths.md', sha: 's1', size: 20, text: '# Berths\n\nTwelve of them.', utf8: true, webUrl: 'https://example.com/r/blob/main/docs/berths.md' },
  '/api/maps/m1/wiki/bookmarks': { bookmarks: [] },
  '/api/maps/m1/showcase': { showcase: null, chapters: [] },
  '/api/maps/m1/showcase/suggestions': { suggestions: [] },
  '/api/ai/config': { capabilities: { enabled: false, chat: false, structured: false, embeddings: false, triage: false } },
  '/api/cycles': [],
  '/api/versions': [],
  '/api/maps/m1/asks/for-me': { items: [] },
  '/api/maps/m1/stalled': { stalled: [] },
  '/api/maps/m1/decisions': { items: [] },
  '/api/maps/m1/proposals': { items: [] },
  '/api/maps/m1/triage-decisions': { decisions: [], total: 7 },
  '/api/maps/m1/doc-drift/runs': { runs: [], running: false },
  '/api/maps/m1/docs/waiting-changes': { items: [] },
  '/api/maps/m1/docs/change-requests': { changeRequests: [] },
  '/api/proposals': { items: [proposal, proposal].map((p, i) => ({ ...p, nodeId: `p${i}` })) },
  '/api/approvals': { items: [] },
  '/api/doc-prs': { items: [] },
};
/** What may wait for the page. */
const LATER = [
  '/api/maps', '/api/maps/m1', '/api/cycles', '/api/versions', '/api/approvals', '/api/proposals', '/api/doc-prs',
  ...['stalled','decisions', 'proposals', 'triage-decisions', 'doc-drift/runs', 'docs/waiting-changes', 'docs/change-requests'].map((p) => `/api/maps/m1/${p}`),
];

let sent: string[];
let docs: { ok: () => void; fail: () => void };
const paths = () => sent.map((u) => u.split('?')[0]);
const answer = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  sent = [];
  resetAiCapabilities();
  api.setToken('x');
  Element.prototype.scrollTo = () => {};
  const list = new Promise<Response>((resolve) => {
    docs = { ok: () => resolve(answer(DOCS)), fail: () => resolve(answer({ error: { code: 'FORGE', message: 'forge is down' } }, 502)) };
  });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if ((init?.method ?? 'GET') !== 'GET') return answer({});
    sent.push(url);
    const path = url.split('?')[0];
    if (path === '/api/maps/m1/docs') return list;
    return path in ANSWERS ? answer(ANSWERS[path]) : answer({ error: { code: 'NOT_FOUND', message: 'not in this test' } }, 404);
  }));
});
afterEach(() => {
  cleanup();
  act(() => store().closeMap());
  wikiShown();
  useMindmapStore.setState({ user: null, maps: [], members: [], membersMapId: null, mapAccess: null, activeView: 'mindmap', wikiPage: null, wikiTour: null, error: null });
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
});

/** The app on the link, up to the page list being asked for and everything that starts with it. */
const open = async (search = '?map=m1&view=wiki') => {
  window.history.replaceState({}, '', `/${search}`);
  render(<App />);
  await waitFor(() => expect(paths()).toContain('/api/maps/m1/docs'));
  await act(async () => void (await new Promise((r) => setTimeout(r, 50))));
};
const allSent = () => waitFor(() => expect(paths()).toEqual(expect.arrayContaining(LATER)));

describe('opening the wiki', () => {
  it('sends the first page\'s calls, the rest once the page shows, and each one once', async () => {
    await open();
    expect(paths().filter((p) => LATER.includes(p))).toEqual([]);
    expect(paths()).toEqual(expect.arrayContaining(['/api/maps/m1/members', '/api/maps/m1/access', '/api/maps/m1/wiki/bookmarks']));

    await act(async () => docs.ok());
    await screen.findByTestId('wiki-start');
    await allSent();
    await waitFor(() => expect(store().currentMap?.name).toBe('Harbour'));
    // What the late calls bring: header badges, and the admin's own.
    expect((await screen.findByTestId('approvals-badge')).textContent).toBe('2 to approve');
    await waitFor(() => expect(sent).toContain('/api/maps/m1/wiki-setup'));
    await act(async () => void (await new Promise((r) => setTimeout(r, 400))));
    expect(sent.filter((u, i) => sent.indexOf(u) !== i)).toEqual([]);
  });

  it('a linked page is read before the rest starts', async () => {
    await open('?map=m1&view=wiki&page=docs/berths.md');
    await act(async () => docs.ok());
    await screen.findByText('Twelve of them.');
    await allSent();
    const page = paths().indexOf('/api/maps/m1/docs/file');
    for (const p of LATER) expect(paths().indexOf(p), p).toBeGreaterThan(page);
  });

  it('the reader\'s rights are there with the page, before the map is in', async () => {
    let mapIn!: () => void;
    const fetched = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (url === '/api/maps/m1') await new Promise<void>((r) => (mapIn = r));
      return fetched(url, init);
    });
    await open();
    await act(async () => docs.ok());
    await screen.findByTestId('wiki-start');
    expect(store().currentMap).toBeNull();
    expect((await screen.findAllByRole('button', { name: /New page/ })).length).toBeGreaterThan(0);
    await act(async () => mapIn());
  });

  it('the rest also starts when the page list fails', async () => {
    await open();
    await act(async () => docs.fail());
    await allSent();
    expect((await screen.findByTestId('approvals-badge')).textContent).toBe('2 to approve');
  });

  it('… and when it takes too long', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    await open();
    expect(paths().filter((p) => LATER.includes(p))).toEqual([]);
    await act(async () => void (await vi.advanceTimersByTimeAsync(WIKI_WAIT_MS)));
    await allSent();
  });

  it.each(['kanban', 'mindmap'] as const)('… and when the reader goes to %s meanwhile, which then shows', async (view) => {
    await open();
    act(() => store().setActiveView(view));
    await allSent();
    await waitFor(() => expect(store()).toMatchObject({ currentMap: { name: 'Harbour' }, activeView: view }));
  });

  it('… and when they go back to the maps', async () => {
    await open();
    act(() => store().closeMap());
    await waitFor(() => expect(store().maps).toHaveLength(1));
    expect(store().currentMapId).toBeNull();
  });

  it('another view waits for nothing', async () => {
    window.history.replaceState({}, '', '/?map=m1&view=list');
    render(<App />);
    await waitFor(() => expect(store().currentMap?.name).toBe('Harbour'));
    expect(paths()).not.toContain('/api/maps/m1/docs');
  });

  it('a filter list that could not be read is asked for again', async () => {
    useMindmapStore.setState({ currentMapId: 'm1' });
    vi.mocked(fetch).mockImplementationOnce(async () => answer({}, 500));
    await store().loadScopeLists();
    await store().loadScopeLists();
    await store().loadScopeLists();
    expect(sent).toEqual(['/api/versions?mapId=m1', '/api/cycles?mapId=m1', '/api/versions?mapId=m1']);
  });
});

describe('the same read asked for twice', () => {
  const members = '/api/maps/m1/members';

  it('is sent once while it is on its way, and again afterwards', async () => {
    await Promise.all([api.fetchMapMembers('m1'), api.fetchMapMembers('m1'), api.fetchMapMembers('m2').catch(() => {})]);
    expect(sent).toEqual([members, '/api/maps/m2/members']);
    await api.fetchMapMembers('m1');
    expect(sent.filter((u) => u === members)).toHaveLength(2);
  });

  it('a failed one is not remembered', async () => {
    vi.mocked(fetch).mockImplementationOnce(async () => answer({}, 500));
    const both = await Promise.allSettled([api.fetchMapMembers('m1'), api.fetchMapMembers('m1')]);
    expect(both.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect((await api.fetchMapMembers('m1')).members).toHaveLength(1);
  });

  it('after a write it is read again, also while an older read is on its way', async () => {
    let old!: (r: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise((r) => (old = r)));
    const before = api.fetchMapMembers('m1');
    await api.markWelcomeSeen('m1');
    expect((await api.fetchMapMembers('m1')).members[0].permission).toBe('admin');
    old(answer({ members: [] }));
    expect((await before).members).toEqual([]);
  });
});

it('a tour and the product wiki are not held: they need the map at once', async () => {
  wikiOpens('m1', 'default');
  await api.fetchStalled('m1');
  window.history.replaceState({}, '', '/?map=m1&view=wiki&product=p1');
  wikiOpens('m1', null);
  await api.fetchMaps();
  expect(paths()).toEqual(['/api/maps/m1/stalled', '/api/maps']);
});
