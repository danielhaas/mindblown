// @vitest-environment jsdom
/**
 * The Showcase tab: in every lens after Today; the empty states for admins
 * and readers; a draft with Publish; the rail (audience, suggested path,
 * reading time, ✓ read); the chapter (body, example, "Where this lives"
 * links, Back / Next); and the pure rules behind it (showcase.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Showcase, ShowcaseChapterView, ShowcaseView as ShowcaseData } from '@mindblown/core';

const { getShowcase, setShowcaseStatus, listRepoDocs } = vi.hoisted(() => ({
  getShowcase: vi.fn(),
  setShowcaseStatus: vi.fn(),
  listRepoDocs: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  getShowcase,
  setShowcaseStatus,
  listRepoDocs,
}));
vi.mock('../mermaid.js', () => ({ renderMermaid: vi.fn(async () => '<svg data-testid="diagram"></svg>') }));

import { ShowcaseView } from '../ShowcaseView.js';
import { ViewSwitcher } from '../ViewSwitcher.js';
import { ROLE_ORDER, reconcileView } from '../roles.js';
import { useMindmapStore } from '../store.js';
import { clearQueuedDoc, queuedDoc } from '../docs.js';
import {
  aboutLines,
  isSuggested,
  markChapterRead,
  pickAudience,
  readChapterIds,
  readerChapters,
  sourceLabel,
  sourceTarget,
} from '../showcase.js';

const showcase = (over: Partial<Showcase> = {}): Showcase => ({
  id: 's1',
  mapId: 'm1',
  status: 'published',
  audiences: [
    { id: 'dev', label: 'Developer', suggestedPath: [1] },
    { id: 'pm', label: 'Product manager', suggestedPath: [0, 2] },
  ],
  sourceCommit: 'abcdef1234567890',
  openQuestions: [],
  publishedBy: 'u9',
  publishedAt: '2026-11-30T10:00:00Z',
  createdAt: '2026-11-29T10:00:00Z',
  updatedAt: '2026-11-30T10:00:00Z',
  ...over,
});

const chapter = (position: number, over: Partial<ShowcaseChapterView> = {}): ShowcaseChapterView => ({
  id: `c${position}`,
  showcaseId: 's1',
  position,
  title: `Chapter ${position}`,
  readingMinutes: 3,
  body: `Body of chapter ${position}.`,
  example: null,
  sources: [],
  status: 'published',
  createdAt: '2026-11-29T10:00:00Z',
  updatedAt: '2026-11-29T10:00:00Z',
  dives: [],
  ...over,
});

const REPO = {
  repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'https://forge/o/r', fileWebUrlBase: 'https://forge/o/r/blob/main/' },
  treeSha: 't',
  docs: [{ path: 'docs/sync.md', sha: 'a', size: 1 }],
  truncated: false,
};

function setMap({ admin }: { admin: boolean }) {
  useMindmapStore.setState({
    currentMapId: 'm1',
    currentMap: { id: 'm1', name: 'Shop', createdBy: 'owner', archivedAt: null } as never,
    user: { id: 'u1', name: 'Ann' } as never,
    members: [
      { userId: 'u1', name: 'Ann', email: 'a@x', permission: admin ? 'admin' : 'view' },
      { userId: 'u9', name: 'Dana', email: 'd@x', permission: 'admin' },
    ],
    membersMapId: 'm1',
    membersError: null,
    loadMembers: vi.fn(async () => {}) as never,
    activeView: 'showcase',
  });
}

beforeEach(() => {
  localStorage.clear();
  clearQueuedDoc();
  getShowcase.mockReset();
  setShowcaseStatus.mockReset();
  listRepoDocs.mockReset().mockResolvedValue(REPO);
});
afterEach(() => cleanup());

describe('Showcase tab', () => {
  it('is in every role lens, right after Today, and a role change keeps it', () => {
    for (const role of ROLE_ORDER) {
      const r = render(<ViewSwitcher active="mindmap" role={role} isMapAdmin={false} onChange={() => {}} />);
      expect(r.queryByRole('button', { name: 'Showcase' }), role).toBeTruthy();
      r.unmount();
    }
    const { getAllByRole } = render(<ViewSwitcher active="mindmap" role="all" isMapAdmin={false} onChange={() => {}} />);
    const labels = getAllByRole('button').map((b) => b.textContent);
    expect(labels.indexOf('Showcase')).toBe(labels.indexOf('Today') + 1);
    expect(reconcileView('stakeholder', 'showcase')).toBe('showcase');
  });

  it('no showcase: an admin sees a disabled "Draft a showcase", a reader "No showcase yet"', async () => {
    getShowcase.mockResolvedValue({ showcase: null, chapters: [] });
    setMap({ admin: true });
    const admin = render(<ShowcaseView />);
    const draft = await admin.findByRole('button', { name: 'Draft a showcase' });
    expect((draft as HTMLButtonElement).disabled).toBe(true);
    admin.unmount();

    setMap({ admin: false });
    render(<ShowcaseView />);
    await screen.findByText('No showcase yet');
    expect(screen.queryByRole('button', { name: 'Draft a showcase' })).toBeNull();
  });

  it('a draft shows admins a Publish button that publishes and reloads', async () => {
    getShowcase.mockResolvedValue({ showcase: showcase({ status: 'draft', publishedAt: null, publishedBy: null }), chapters: [chapter(0)] });
    setShowcaseStatus.mockResolvedValue({ showcase: showcase() });
    setMap({ admin: true });
    render(<ShowcaseView />);
    await screen.findByText(/only the map's admins see it/);
    getShowcase.mockResolvedValue({ showcase: showcase(), chapters: [chapter(0)] });
    fireEvent.click(screen.getByRole('button', { name: 'Publish' }));
    await waitFor(() => expect(screen.queryByText(/only the map's admins see it/)).toBeNull());
    expect(setShowcaseStatus).toHaveBeenCalledWith('m1', 'published');
  });

  it('rail: audience switch marks its suggested chapters, reading time, ✓ after Next; About names commit and publisher', async () => {
    const data: ShowcaseData = { showcase: showcase(), chapters: [chapter(2), chapter(0), chapter(1, { readingMinutes: 7 })] };
    getShowcase.mockResolvedValue(data);
    setMap({ admin: false });
    render(<ShowcaseView />);
    const rail = within(await screen.findByRole('complementary', { name: 'Showcase chapters' }));
    const items = () => rail.getAllByRole('button');
    // Reading order, reading time.
    expect(items().map((b) => b.textContent)).toEqual(['1. Chapter 03 min', '●2. Chapter 17 min', '3. Chapter 23 min']);
    // The first audience (Developer) opens on its suggested chapter.
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Chapter 1');

    fireEvent.change(rail.getByRole('combobox'), { target: { value: 'pm' } });
    expect(items().map((b) => b.textContent?.startsWith('●'))).toEqual([true, false, true]);
    expect(localStorage.getItem('mindblown.showcase.audience:m1')).toBe('pm');

    fireEvent.click(items()[0]);
    fireEvent.click(screen.getByRole('button', { name: /Next: Chapter 1/ }));
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Chapter 1');
    expect(items()[0].textContent).toContain('✓');
    expect(readChapterIds('m1').has('c0')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '← Back' }));
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Chapter 0');

    expect(rail.getByText(/Written from commit abcdef1/)).toBeTruthy();
    expect(rail.getByText(/Published by Dana/)).toBeTruthy();
  });

  it('chapter: body with a Mermaid diagram, the example box, and "Where this lives" links', async () => {
    getShowcase.mockResolvedValue({
      showcase: showcase({ audiences: [] }),
      chapters: [
        chapter(0, {
          body: 'Intro.\n\n```mermaid\ngraph TD\n  A --> B\n```',
          example: '```ts\nsync()\n```',
          sources: [{ path: 'docs/sync.md', section: 'How it works' }, { path: 'src/sync.ts', test: 'syncs' }],
        }),
      ],
    });
    setMap({ admin: false });
    render(<ShowcaseView />);
    await screen.findByText('Intro.');
    await screen.findByTestId('diagram');
    const example = screen.getByRole('region', { name: 'Example from the code' });
    expect(example.textContent).toContain('sync()');

    const file = await screen.findByRole('link', { name: 'src/sync.ts (test: syncs)' });
    expect(file.getAttribute('href')).toBe('https://forge/o/r/blob/main/src/sync.ts');
    fireEvent.click(screen.getByRole('link', { name: 'docs/sync.md § How it works' }));
    expect(queuedDoc('m1')).toEqual({ path: 'docs/sync.md', hash: 'how-it-works' });
    expect(useMindmapStore.getState().activeView).toBe('docs');
  });

  it('without a readable repo the sources are plain text', async () => {
    listRepoDocs.mockRejectedValue(new Error('NO_REPO'));
    getShowcase.mockResolvedValue({ showcase: showcase(), chapters: [chapter(0, { sources: [{ path: 'src/a.ts' }] })] });
    setMap({ admin: false });
    render(<ShowcaseView />);
    await screen.findByText('src/a.ts');
    expect(screen.queryByRole('link', { name: 'src/a.ts' })).toBeNull();
  });
});

describe('showcase rules', () => {
  it('readers get published chapters in reading order; admins the drafts too', () => {
    const cs = [chapter(1), chapter(0, { status: 'draft' }), chapter(2)];
    expect(readerChapters(cs, false).map((c) => c.id)).toEqual(['c1', 'c2']);
    expect(readerChapters(cs, true).map((c) => c.id)).toEqual(['c0', 'c1', 'c2']);
  });

  it('the stored audience while offered, else the first, else none; suggested = on its path', () => {
    const auds = showcase().audiences;
    expect(pickAudience(auds, 'pm')?.id).toBe('pm');
    expect(pickAudience(auds, 'gone')?.id).toBe('dev');
    expect(pickAudience([], 'pm')).toBeNull();
    expect(isSuggested(auds[1], { position: 2 })).toBe(true);
    expect(isSuggested(auds[1], { position: 1 })).toBe(false);
    expect(isSuggested(null, { position: 0 })).toBe(false);
  });

  it('a source: a doc → Docs tab (section as anchor), another file → forge, no repo → text', () => {
    const repo = { docPaths: new Set(['docs/a.md']), fileWebUrlBase: 'https://f/o/r/src/branch/main/' };
    expect(sourceTarget({ path: './docs/a.md', section: 'Set up' }, repo)).toEqual({ kind: 'doc', path: 'docs/a.md', hash: 'set-up' });
    expect(sourceTarget({ path: 'src/a b.ts' }, repo)).toEqual({ kind: 'forge', url: 'https://f/o/r/src/branch/main/src/a%20b.ts' });
    expect(sourceTarget({ path: 'docs/a.md' }, null)).toEqual({ kind: 'text' });
    expect(sourceLabel({ path: 'x.ts', test: 't' })).toBe('x.ts (test: t)');
  });

  it('About: the commit, and who published — or that it is a draft', () => {
    const names = (id: string) => (id === 'u9' ? 'Dana' : null);
    const [written, published] = aboutLines(showcase(), names);
    expect(written).toMatch(/^Written from commit abcdef1, /);
    expect(published).toMatch(/^Published by Dana on /);
    expect(aboutLines(showcase({ sourceCommit: null, status: 'draft', publishedAt: null }), names)[1]).toBe('Draft: not published yet.');
  });

  it('read marks are per map and survive bad storage', () => {
    markChapterRead('m1', 'c1');
    expect([...readChapterIds('m1')]).toEqual(['c1']);
    expect(readChapterIds('m2').size).toBe(0);
    localStorage.setItem('mindblown.showcase.read:m3', '{not json');
    expect(readChapterIds('m3').size).toBe(0);
  });
});
