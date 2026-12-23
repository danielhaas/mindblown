// @vitest-environment jsdom
/**
 * Ask lives in the wiki (Wiki 2/5, epic 99c56387), the model stubbed at the
 * chat stream: the Showcase tab's Ask panel at the top of every wiki page;
 * the open page goes along as context (the reader's text stays the
 * question); sources that are wiki pages link into the wiki and open there,
 * code files link to the forge; an "Add this to the docs" that merges shows
 * its page in the sidebar without a reload; the admins reach "Docs written
 * from questions"; aiPolicy none → no Ask box.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ChatSSEEvent } from '../api.js';

const m = vi.hoisted(() => ({
  listRepoDocs: vi.fn(),
  readRepoDoc: vi.fn(),
  getDocsFill: vi.fn(),
  aiConfig: vi.fn(),
  aiChat: vi.fn(),
  addAnswerToDocs: vi.fn(),
  listDocChanges: vi.fn(),
  listDocDriftRuns: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...m }));
vi.mock('../mermaid.js', () => ({ renderMermaid: vi.fn(async () => '<svg data-testid="diagram"></svg>') }));

import { resetAiCapabilities } from '../aiCapabilities.js';
import { DocsView } from '../DocsView.js';
import { useMindmapStore } from '../store.js';

const TEXT: Record<string, string> = {
  'README.md': '# Navy\n\nThe overview.',
  'docs/architecture.md': '# Architecture\n\nThe parts.',
  'docs/api.md': '# API\n\n## Sessions\n\nThe session endpoints.',
  'docs/auth.md': '# Auth\n\n## Login\n\nHow a login works.',
};

function setRepo(paths: string[]) {
  m.listRepoDocs.mockResolvedValue({
    repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'https://f/o/r', fileWebUrlBase: 'https://f/o/r/blob/main/' },
    treeSha: `t-${paths.length}`,
    docs: [...paths].sort().map((path) => ({ path, sha: `sha-${path}`, size: 10 })),
    truncated: false,
  });
}

function setMember(permission: 'view' | 'admin') {
  useMindmapStore.setState({
    currentMapId: 'm1',
    currentMap: { id: 'm1', createdBy: permission === 'admin' ? 'u1' : 'owner' } as never,
    user: { id: 'u1' } as never,
    members: [{ userId: 'u1', name: 'Ann', email: 'a@x', permission }] as never,
    membersMapId: 'm1',
    membersError: null,
    loadMembers: vi.fn(async () => {}) as never,
    // Opened on docs/architecture.md (?view=wiki&page=docs/architecture.md).
    wikiPage: 'docs/architecture.md',
  });
}

function streamOf(events: ChatSSEEvent[]) {
  return async function* () {
    for (const e of events) yield e;
  };
}

const merged = {
  id: 'dc1',
  mapId: 'm1',
  askedBy: 'u1',
  askedByName: 'Ann',
  topic: 'how does auth work?',
  path: 'docs/auth.md',
  heading: 'Login',
  anchor: 'login',
  created: true,
  section: '# Auth',
  sources: ['src/auth.ts'],
  status: 'merged',
  check: { verdict: 'pass', reasons: [] },
  reasons: [],
  pr: { number: 7, url: 'https://f/o/r/pull/7' },
  branch: 'b',
  mergeCommit: 'abc',
  revertPr: null,
  source: 'ask',
  createdAt: '2026-12-02T10:00:00Z',
  mergedAt: '2026-12-02T10:01:00Z',
};

/** Ids of the sections the page scrolled to. */
const scrolled: string[] = [];

beforeEach(() => {
  Element.prototype.scrollTo ??= () => {};
  scrolled.length = 0;
  // jsdom has no CSS.escape; the ids here need none.
  globalThis.CSS ??= { escape: (s: string) => s } as never;
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this.id);
  };
  for (const fn of Object.values(m)) fn.mockReset();
  setRepo(['README.md', 'docs/architecture.md', 'docs/api.md']);
  m.readRepoDoc.mockImplementation(async (_m: string, path: string) => ({ path, sha: `sha-${path}`, size: 10, text: TEXT[path], utf8: true, webUrl: `https://f/o/r/blob/main/${path}` }));
  m.getDocsFill.mockResolvedValue({ enabled: false, canFill: false, reason: null, message: null, openTicket: null, started: false, offer: false });
  m.aiConfig.mockResolvedValue({ capabilities: { chat: true } });
  m.listDocChanges.mockResolvedValue([merged]);
  m.listDocDriftRuns.mockResolvedValue({ runs: [], running: false });
  setMember('view');
});
afterEach(() => {
  cleanup();
  resetAiCapabilities();
});

const nav = () => screen.getByRole('navigation', { name: 'Wiki pages' });

async function askFromArchitecture(answer: string) {
  m.aiChat.mockImplementation(streamOf([{ type: 'delta', content: answer }, { type: 'done' }]));
  render(<DocsView />);
  await screen.findByRole('heading', { name: 'Architecture' });
  const panel = within(await screen.findByRole('complementary', { name: 'Ask about this project' }));
  fireEvent.change(panel.getByRole('textbox', { name: 'Your question' }), { target: { value: 'how does auth work?' } });
  fireEvent.click(panel.getByRole('button', { name: 'Ask' }));
  return panel;
}

describe('Ask in the wiki', () => {
  it('the open page goes along as context; the reader\'s text stays the question', async () => {
    await askFromArchitecture('Through sessions.\n\nSources: docs/api.md');
    expect(m.aiChat).toHaveBeenCalledWith(
      'm1',
      [{ role: 'user', content: 'how does auth work?' }],
      expect.objectContaining({ surface: 'showcase', page: 'docs/architecture.md', chapterId: null }),
    );
  });

  it('a wiki page source links into the wiki and opens there; a code file links to the forge', async () => {
    const panel = await askFromArchitecture('Through sessions.\n\nSources: docs/api.md § Sessions; src/auth.ts');
    const page = await panel.findByRole('link', { name: 'docs/api.md § Sessions' });
    expect(page.getAttribute('href')).toBe('?map=m1&view=wiki&page=docs%2Fapi.md');
    expect(panel.getByRole('link', { name: 'src/auth.ts' }).getAttribute('href')).toBe('https://f/o/r/blob/main/src/auth.ts');
    fireEvent.click(page);
    await screen.findByRole('heading', { name: 'API' });
    await waitFor(() => expect(useMindmapStore.getState().wikiPage).toBe('docs/api.md'));
    await waitFor(() => expect(scrolled).toContain('sessions'));
    // The conversation stays: the panel is not remounted by the page change.
    expect(screen.getByText('Through sessions.')).toBeTruthy();
  });

  it('"Add this to the docs" that merges: the new page shows in the sidebar without a reload, and its link opens it', async () => {
    m.addAnswerToDocs.mockResolvedValue(merged);
    const panel = await askFromArchitecture('A login sets a session cookie.\n\nSources: src/auth.ts');
    fireEvent.click(await panel.findByRole('button', { name: 'Add this to the docs' }));
    expect(m.addAnswerToDocs).toHaveBeenCalledWith('m1', 'how does auth work?');
    // The merge put docs/auth.md on the branch.
    setRepo(['README.md', 'docs/architecture.md', 'docs/api.md', 'docs/auth.md']);
    await panel.findByText(/checked against the code and merged/);
    await within(nav()).findByRole('button', { name: 'Auth' });
    const link = panel.getByRole('link', { name: 'docs/auth.md' });
    expect(link.getAttribute('href')).toBe('?map=m1&view=wiki&page=docs%2Fauth.md');
    fireEvent.click(link);
    await screen.findByRole('heading', { name: 'Auth' });
  });

  it('a docs:updated push (a merge that finished later) re-lists the sidebar', async () => {
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'Architecture' });
    setRepo(['README.md', 'docs/architecture.md', 'docs/api.md', 'docs/auth.md']);
    window.dispatchEvent(new CustomEvent('ws:docs', { detail: { type: 'docs:updated' } }));
    await within(nav()).findByRole('button', { name: 'Auth' });
  });

  it('aiPolicy none: no Ask box', async () => {
    m.aiConfig.mockResolvedValue({ capabilities: { chat: false } });
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'Architecture' });
    await waitFor(() => expect(m.aiConfig).toHaveBeenCalledWith('m1'));
    expect(screen.queryByRole('complementary', { name: 'Ask about this project' })).toBeNull();
  });

  it('"Docs written from questions" is reachable from the wiki for the map\'s admins, not for readers', async () => {
    const { unmount } = render(<DocsView />);
    await screen.findByRole('heading', { name: 'Architecture' });
    expect(screen.queryByRole('button', { name: 'Docs written from questions' })).toBeNull();
    unmount();

    setMember('admin');
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'Architecture' });
    fireEvent.click(await screen.findByRole('button', { name: 'Docs written from questions' }));
    const region = within(await screen.findByRole('region', { name: 'Docs written from questions' }));
    await region.findByText('docs/auth.md (new)');
    expect(region.getByRole('button', { name: 'Revert docs/auth.md' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '← Back to the page' }));
    await screen.findByRole('heading', { name: 'Architecture' });
  });
});
