// @vitest-environment jsdom
/**
 * The Wiki tab (epic 99c56387), opened on the overview (the start page is
 * wikiStart.test.tsx): lists the reference
 * pages first, then the other docs/ pages by folder, then the markdown
 * outside docs/ collapsed; search runs over the pages' text; `?page=`
 * opens a page; links between pages stay inside; no repo is one line.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const { listRepoDocs, readRepoDoc, getDocsFill, listDocDriftRuns } = vi.hoisted(() => ({ listRepoDocs: vi.fn(), readRepoDoc: vi.fn(), getDocsFill: vi.fn(), listDocDriftRuns: vi.fn() }));
vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  listRepoDocs,
  readRepoDoc,
  getDocsFill,
  listDocDriftRuns,
  // Tours (Wiki 3/5) are tested in wikiTours.test.tsx: no showcase here.
  getShowcase: vi.fn(async () => ({ showcase: null, chapters: [] })),
  // The Ask box (Wiki 2/5, tested in wikiAsk.test.tsx) is off here: no test reaches the real network.
  aiConfig: vi.fn(async () => ({ capabilities: { chat: false } })),
}));
vi.mock('../mermaid.js', () => ({ renderMermaid: vi.fn(async () => '<svg data-testid="diagram"></svg>') }));

import { wikiTitle } from '@mindblown/core';
import { DocsView } from '../DocsView.js';
import { ApiError } from '../api.js';
import { useMindmapStore } from '../store.js';

const words = Array.from({ length: 60 }, (_, i) => `w${i}`).join(' ');
const TEXT: Record<string, string> = {
  'README.md': `# Navy\n\n${words}\n\nSee [the API](docs/api.md).`,
  'NEXT_STEPS.md': '# Next',
  'docs/architecture.md': '# Architecture\n\n```mermaid\ngraph TD\n  A --> B\n```',
  'docs/api.md': '# API\n\nThe ingest endpoint. Back to [architecture](architecture.md).',
  'docs/multi-team-isolation.md': '# Multi-team isolation',
  'docs/showcase-draft.md': '# Draft',
  'docs/feature-tour/README.md': '# Feature tour',
};

function setRepo(paths: string[]) {
  listRepoDocs.mockResolvedValue({
    repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'https://f/o/r', fileWebUrlBase: 'https://f/o/r/blob/main/' },
    treeSha: 't',
    docs: [...paths].sort().map((path) => ({ path, sha: `sha-${path}`, size: 10, title: wikiTitle(path, TEXT[path] ?? null) })),
    truncated: false,
  });
}

beforeEach(() => {
  Element.prototype.scrollTo ??= () => {};
  setRepo(Object.keys(TEXT));
  readRepoDoc.mockReset().mockImplementation(async (_m: string, path: string) => ({ path, sha: `sha-${path}`, size: 10, text: TEXT[path], utf8: true, webUrl: `https://f/o/r/blob/main/${path}` }));
  listDocDriftRuns.mockReset().mockResolvedValue({ runs: [], running: false });
  getDocsFill.mockReset().mockResolvedValue({ enabled: false, canFill: true, reason: null, message: null, openTicket: null, started: false, offer: true });
  useMindmapStore.setState({
    currentMapId: 'm1',
    currentMap: { id: 'm1', createdBy: 'u1' } as never,
    user: { id: 'u1' } as never,
    members: [{ userId: 'u1', name: 'Ann', email: 'a@x', permission: 'admin' }],
    membersMapId: 'm1',
    membersError: null,
    loadMembers: vi.fn(async () => {}) as never,
    wikiPage: 'README.md',
    nodes: {},
  });
});
afterEach(() => cleanup());

const nav = () => screen.getByRole('navigation', { name: 'Wiki pages' });

describe('Wiki tab', () => {
  it('reference pages first, then the other docs/ pages by folder, then the rest collapsed', async () => {
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'Navy' });
    const items = within(nav())
      .getAllByRole('button')
      .map((b) => b.textContent);
    expect(items).toEqual(['Overview', 'Architecture', 'API', 'Multi-team isolation', 'Feature tour']);
    const other = screen.getByText('Other files in the repo (1)').closest('details')!;
    expect(other.open).toBe(false);
    expect(other.textContent).toContain('NEXT_STEPS.md');
    expect(screen.getByTestId('wiki-more').contains(other)).toBe(true);
    expect(nav().textContent).not.toContain('Draft');
  });

  it('draws the architecture diagram, and keeps links between pages inside the wiki', async () => {
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'Navy' });
    fireEvent.click(screen.getByRole('link', { name: 'the API' }));
    await screen.findByRole('heading', { name: 'API' });
    expect(useMindmapStore.getState().wikiPage).toBe('docs/api.md');
    expect(screen.getByRole('link', { name: 'Open in repo ↗' }).getAttribute('href')).toBe('https://f/o/r/blob/main/docs/api.md');
    fireEvent.click(screen.getByRole('link', { name: 'architecture' }));
    await screen.findByTestId('diagram');
  });

  it('opens the page a deep link names, and follows Back to another page', async () => {
    useMindmapStore.setState({ wikiPage: 'docs/api.md' });
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'API' });
    useMindmapStore.setState({ wikiPage: 'README.md' });
    await screen.findByRole('heading', { name: 'Navy' });
  });

  it('Back to the start page before the page texts are in still lands on the start page', async () => {
    let releaseReadme!: () => void;
    const readmeHeld = new Promise<void>((r) => (releaseReadme = r));
    const read = readRepoDoc.getMockImplementation()!;
    readRepoDoc.mockImplementation(async (m: string, path: string) => {
      if (path === 'README.md') await readmeHeld;
      return read(m, path);
    });
    useMindmapStore.setState({ wikiPage: 'docs/api.md' });
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'API' });
    useMindmapStore.setState({ wikiPage: null });
    releaseReadme();
    await screen.findByRole('region', { name: 'Pages' });
    expect(screen.queryByRole('heading', { name: 'API' })).toBeNull();
    expect(useMindmapStore.getState().wikiPage).toBeNull();
  });

  it('searches the titles and text of the pages', async () => {
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'Navy' });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search the wiki' }), { target: { value: 'ingest' } });
    await waitFor(() => expect(within(nav()).getAllByRole('button')).toHaveLength(1));
    const hits = within(nav()).getAllByRole('button');
    expect(hits[0].textContent).toContain('API');
    expect(hits[0].textContent).toContain('ingest endpoint');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search the wiki' }), { target: { value: 'zzz' } });
    expect(within(nav()).getByText('Nothing matches.')).toBeTruthy();
  });

  it('highlights the words found, and lists pages with only some of them under "Close matches"', async () => {
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'Navy' });
    const box = screen.getByRole('searchbox', { name: 'Search the wiki' });
    fireEvent.change(box, { target: { value: 'architecture ingest' } });
    // The texts come in after the list.
    await waitFor(() => expect(within(nav()).getAllByRole('button')[0].textContent).toContain('API'));
    const close = within(nav()).getByRole('group', { name: 'Close matches' });
    const [first, ...rest] = within(nav()).getAllByRole('button');
    expect(first.textContent).toContain('API');
    expect(close.contains(first)).toBe(false);
    expect([...first.querySelectorAll('mark')].map((m) => m.textContent)).toEqual(['ingest', 'architecture']);
    expect(rest.map((b) => b.title)).toEqual(['docs/architecture.md']);
    expect(close.contains(rest[0])).toBe(true);

    // Only close ones: they are no answer yet, so the new page stays on offer.
    fireEvent.change(box, { target: { value: 'ingest runbook' } });
    expect(within(nav()).getByRole('group', { name: 'Close matches' }).textContent).toContain('API');
    expect(within(nav()).queryByText('Nothing matches.')).toBeNull();
    expect(within(nav()).getByRole('button', { name: "Create a page called 'ingest runbook'" })).toBeTruthy();
  });

  it('offers "Fill the docs" when reference pages are missing, not when all are there', async () => {
    render(<DocsView />);
    expect(await screen.findByRole('button', { name: 'Fill the docs' })).toBeTruthy();
    cleanup();
    getDocsFill.mockClear();

    const full: Record<string, string> = {
      'docs/overview.md': `# Overview\n\n${words}`,
      'docs/architecture.md': `# Architecture\n\n\`\`\`mermaid\ngraph TD\n  A-->B\n\`\`\`\n\n${words} ${words}`,
      'docs/api.md': '# API\n\n- `GET /a`\n- `GET /b`\n- `GET /c`',
      'docs/data-model.md': '# Data model\n\n| a | b |\n|---|---|\n| 1 | 2 |',
      'docs/development.md': '# Development\n\n```\npnpm test\n```\n\nRun the tests.',
      'docs/glossary.md': '# Glossary\n\n- **A** — a\n- **B** — b\n- **C** — c',
    };
    setRepo(Object.keys(full));
    useMindmapStore.setState({ wikiPage: 'docs/overview.md' });
    readRepoDoc.mockImplementation(async (_m: string, path: string) => ({ path, sha: `sha-${path}`, size: 10, text: full[path], utf8: true, webUrl: `https://f/o/r/blob/main/${path}` }));
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'Overview' });
    expect(within(nav()).getAllByRole('button').map((b) => b.textContent)).toEqual(['Overview', 'Architecture', 'API', 'Data model', 'Setup, run and test', 'Glossary']);
    await waitFor(() => expect(getDocsFill).not.toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Fill the docs' })).toBeNull();
  });

  it('a map with no repo says to connect one', async () => {
    listRepoDocs.mockRejectedValue(new ApiError(404, 'This map has no repository connected', 'NO_REPO'));
    render(<DocsView />);
    expect(await screen.findByText('No repository connected')).toBeTruthy();
    expect(screen.getByText(/Connect a GitHub or Gitea repo/)).toBeTruthy();
  });
});

describe('Wiki freshness (doc-drift sweep)', () => {
  const run = (docs: unknown[]) => ({ id: 'r1', mapId: 'm1', ranAt: '2026-11-20T10:00:00.000Z', trigger: 'schedule', provider: 'claude', docsTotal: 3, docs, showcase: [], tokensUsed: 0, error: null });

  it('a flagged page shows the banner with the reason and its ticket, and a dot in the sidebar; a clean page the "Checked" footer', async () => {
    listDocDriftRuns.mockResolvedValue({
      running: false,
      runs: [
        run([
          { path: 'README.md', sha: 'sha-README.md', outcome: 'stale', contradictions: [{ claim: 'Clerk', actual: 'Keycloak', evidence: [] }], nodeId: 'n1', note: null },
          { path: 'docs/api.md', sha: 'sha-docs/api.md', outcome: 'clean', contradictions: [], nodeId: null, note: null, commit: '0123456789abcdef' },
        ]),
      ],
    });
    const selectNode = vi.fn();
    useMindmapStore.setState({ nodes: { n1: { id: 'n1', text: 'Docs: README.md describes Clerk; the code uses Keycloak' } } as never, selectNode });
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'Navy' });
    const banner = await screen.findByRole('status', { name: 'May be out of date' });
    expect(banner.textContent).toContain('May be out of date: describes Clerk; the code uses Keycloak');
    expect(banner.textContent).toContain('Checked against the code');
    fireEvent.click(within(banner).getByRole('button', { name: 'Open the ticket' }));
    expect(selectNode).toHaveBeenCalledWith('n1');
    const flagged = within(nav()).getAllByRole('img', { name: 'May be out of date' });
    expect(flagged).toHaveLength(1);
    expect(flagged[0].closest('button')!.textContent).toBe('Overview');

    fireEvent.click(within(nav()).getByRole('button', { name: /^API/ }));
    await screen.findByRole('heading', { name: 'API' });
    expect(screen.queryByRole('status', { name: 'May be out of date' })).toBeNull();
    // The commit the sweep read, beside the date.
    expect(screen.getByText(/^Checked against the code .* at 0123456$/)).toBeTruthy();

    // A page no run checked says so.
    fireEvent.click(within(nav()).getByRole('button', { name: /^Architecture/ }));
    await screen.findByRole('heading', { name: 'Architecture' });
    expect(screen.getByText('Never checked against the code')).toBeTruthy();
  });

  it('a page edited after the finding is not flagged', async () => {
    listDocDriftRuns.mockResolvedValue({
      running: false,
      runs: [run([{ path: 'README.md', sha: 'sha-older', outcome: 'stale', contradictions: [{ claim: 'Clerk', actual: 'Keycloak', evidence: [] }], nodeId: 'n1', note: null }])],
    });
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'Navy' });
    expect(await screen.findByText(/^Edited since the doc-drift check/)).toBeTruthy();
    expect(screen.queryByRole('status', { name: 'May be out of date' })).toBeNull();
    expect(within(nav()).queryByRole('img', { name: 'May be out of date' })).toBeNull();
  });
});

describe('Wiki tab — what readers see (Team onboarding 2/6)', () => {
  it("an editor sees which pages readers don't, and why", async () => {
    setRepo(Object.keys(TEXT));
    const list = await listRepoDocs.getMockImplementation()!();
    listRepoDocs.mockResolvedValue({
      ...list,
      docs: list.docs.map((d: { path: string }) => (d.path === 'docs/api.md' ? { ...d, readerHidden: 'the text names a private IP address (10.0.0.4)' } : d)),
    });
    useMindmapStore.setState({ wikiPage: 'docs/api.md' });
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'API' });
    expect(within(nav()).getAllByRole('img', { name: "Readers don't see this" })).toHaveLength(1);
    expect(screen.getByRole('note', { name: "Readers don't see this" }).textContent).toContain('private IP address');
    useMindmapStore.setState({ wikiPage: 'README.md' });
    // A loaded CI runner took over the default 1 s here (PR #805); the page does come.
    await screen.findByRole('heading', { name: 'Navy' }, { timeout: 5000 });
    expect(screen.queryByRole('note', { name: "Readers don't see this" })).toBeNull();
    // The wait above is as long as vitest's default 5 s test budget, so the test
    // itself must allow more or a slow runner times it out mid-wait (PR #876).
  }, 15000);
});
