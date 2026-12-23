// @vitest-environment jsdom
/**
 * "New page" in the Wiki tab: editors only; a title is all it asks; the
 * editor opens on it and the proposal carries `baseSha: null`; a search
 * that finds nothing and an empty wiki offer it too; a page already there
 * is offered to open.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const { listRepoDocs, readRepoDoc, proposeRepoDocEdit } = vi.hoisted(() => ({ listRepoDocs: vi.fn(), readRepoDoc: vi.fn(), proposeRepoDocEdit: vi.fn() }));
vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  listRepoDocs,
  readRepoDoc,
  proposeRepoDocEdit,
  getDocsFill: vi.fn(async () => ({ enabled: false, canFill: false, reason: null, message: null, openTicket: null, started: false, offer: false })),
  listDocDriftRuns: vi.fn(async () => ({ runs: [], running: false })),
  getShowcase: vi.fn(async () => ({ showcase: null, chapters: [] })),
  aiConfig: vi.fn(async () => ({ capabilities: { chat: false } })),
}));

import { DocsView } from '../DocsView.js';
import { ApiError } from '../api.js';
import { useMindmapStore } from '../store.js';

function setRepo(paths: string[], treeSha = paths.join()) {
  listRepoDocs.mockResolvedValue({
    repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'https://f/o/r', fileWebUrlBase: 'https://f/o/r/blob/main/' },
    treeSha,
    docs: paths.map((path) => ({ path, sha: `sha-${path}`, size: 10 })),
    truncated: false,
  });
}

function signInAs(permission: 'view' | 'edit') {
  useMindmapStore.setState({
    currentMapId: 'm1',
    currentMap: { id: 'm1', createdBy: 'someone-else' } as never,
    user: { id: 'u1' } as never,
    members: [{ userId: 'u1', name: 'Ann', email: 'a@x', permission }],
    membersMapId: 'm1',
    membersError: null,
    loadMembers: vi.fn(async () => {}) as never,
    wikiPage: 'README.md',
    wikiTour: null,
    nodes: {},
  });
}

beforeEach(() => {
  Element.prototype.scrollTo ??= () => {};
  sessionStorage.clear();
  setRepo(['README.md', 'docs/servers.md']);
  readRepoDoc.mockReset().mockImplementation(async (_m: string, path: string) => ({
    path,
    sha: `sha-${path}`,
    size: 10,
    text: path === 'README.md' ? '# Navy' : '# Servers',
    utf8: true,
    webUrl: `https://f/o/r/blob/main/${path}`,
  }));
  proposeRepoDocEdit.mockReset().mockImplementation(async (_m: string, input: { path: string }) => ({
    path: input.path,
    branch: 'b',
    commitSha: 'c',
    pullRequest: { number: 7, url: 'https://f/o/r/pull/7' },
  }));
  signInAs('edit');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const newPageButton = () => screen.queryByRole('button', { name: 'New page' });
const typeTitle = (title: string) => fireEvent.change(screen.getByLabelText('Title of the new page'), { target: { value: title } });
const savedAs = () => (screen.getByLabelText('Saved as') as HTMLInputElement).value;
const editorBox = (path: string) => screen.getByLabelText(`Edit ${path}`) as HTMLTextAreaElement;
const search = (q: string) => fireEvent.change(screen.getByLabelText('Search the wiki'), { target: { value: q } });

describe('Wiki tab — New page', () => {
  it('viewers get no button, no offer on an empty search, none on an empty wiki', async () => {
    signInAs('view');
    render(<DocsView />);
    await screen.findByRole('heading', { name: /Navy/ });
    expect(newPageButton()).toBeNull();
    search('backup plan');
    expect(screen.getByText('Nothing matches.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Create a page/ })).toBeNull();
    cleanup();
    setRepo([]);
    render(<DocsView />);
    await screen.findByText(/This wiki has no pages yet/);
    expect(newPageButton()).toBeNull();
  });

  it('title → path, umlauts spelled out; the editor opens on the title and the PR creates the page', async () => {
    render(<DocsView />);
    await screen.findByRole('heading', { name: /Navy/ });
    fireEvent.click(newPageButton()!);
    typeTitle('Server-Übersicht');
    expect(savedAs()).toBe('docs/server-uebersicht.md');
    fireEvent.click(screen.getByRole('button', { name: 'Start writing' }));

    const box = editorBox('docs/server-uebersicht.md');
    expect(box.value).toBe('# Server-Übersicht\n\n');
    const send = screen.getByRole('button', { name: 'Propose page' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.change(box, { target: { value: '# Server-Übersicht\n\nweb-1\n' } });
    fireEvent.click(send);
    const note = await screen.findByText(/appears in the wiki once the change is merged/);
    expect(proposeRepoDocEdit).toHaveBeenCalledWith('m1', { path: 'docs/server-uebersicht.md', text: '# Server-Übersicht\n\nweb-1\n', baseSha: null, message: undefined });
    expect(within(note.parentElement!).getByRole('link').getAttribute('href')).toBe('https://f/o/r/pull/7');
    // Back on the page read before.
    expect(screen.getByRole('heading', { name: /Navy/ })).toBeTruthy();
  });

  it('a duplicate name is numbered and the existing page offered; a taken path under Advanced cannot be used', async () => {
    render(<DocsView />);
    await screen.findByRole('heading', { name: /Navy/ });
    fireEvent.click(newPageButton()!);
    typeTitle('Servers');
    expect(savedAs()).toBe('docs/servers-2.md');
    expect(screen.getByText(/A page with this name already exists/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Saved as'), { target: { value: 'docs/SERVERS.md' } });
    expect((screen.getByRole('button', { name: 'Start writing' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Open the existing page' }));
    await screen.findByRole('heading', { name: /Servers/ });
    expect(screen.queryByLabelText('Title of the new page')).toBeNull();
  });

  it('a search that finds nothing offers the page by that name', async () => {
    render(<DocsView />);
    await screen.findByRole('heading', { name: /Navy/ });
    search('Backup plan');
    fireEvent.click(await screen.findByRole('button', { name: "Create a page called 'Backup plan'" }));
    expect(editorBox('docs/backup-plan.md').value).toBe('# Backup plan\n\n');
  });

  it('an empty wiki offers it in the page too', async () => {
    setRepo([]);
    render(<DocsView />);
    await screen.findByText(/This wiki has no pages yet/);
    fireEvent.click(within(screen.getByRole('main')).getByRole('button', { name: 'New page' }));
    typeTitle('First');
    fireEvent.click(screen.getByRole('button', { name: 'Start writing' }));
    expect(editorBox('docs/first.md')).toBeTruthy();
  });

  it('the page was added meanwhile: 409 keeps the text, offers the existing page, and another path goes through', async () => {
    render(<DocsView />);
    await screen.findByRole('heading', { name: /Navy/ });
    fireEvent.click(newPageButton()!);
    typeTitle('Runbook');
    fireEvent.click(screen.getByRole('button', { name: 'Start writing' }));
    fireEvent.change(editorBox('docs/runbook.md'), { target: { value: '# Runbook\n\nmine' } });
    proposeRepoDocEdit.mockRejectedValueOnce(new ApiError(409, "A page already exists at 'docs/Runbook.md' on main", 'EXISTS'));
    setRepo(['README.md', 'docs/Runbook.md', 'docs/servers.md']);
    fireEvent.click(screen.getByRole('button', { name: 'Propose page' }));
    await screen.findByText(/There is already a page at docs\/Runbook\.md/);
    expect(screen.getByRole('button', { name: 'Open the existing page' })).toBeTruthy();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(editorBox('docs/runbook.md').value).toBe('# Runbook\n\nmine');
    fireEvent.change(screen.getByLabelText('Saved as'), { target: { value: 'docs/runbook-ops.md' } });
    fireEvent.click(screen.getByRole('button', { name: 'Propose page' }));
    await screen.findByText(/appears in the wiki once the change is merged/);
    expect(proposeRepoDocEdit).toHaveBeenLastCalledWith('m1', expect.objectContaining({ path: 'docs/runbook-ops.md', baseSha: null, text: '# Runbook\n\nmine' }));
  });

  it('an unsent page survives leaving the tab, and is not called deleted', async () => {
    const first = render(<DocsView />);
    await screen.findByRole('heading', { name: /Navy/ });
    fireEvent.click(newPageButton()!);
    typeTitle('Runbook');
    fireEvent.click(screen.getByRole('button', { name: 'Start writing' }));
    fireEvent.change(editorBox('docs/runbook.md'), { target: { value: '# Runbook\n\nhalf' } });
    first.unmount();
    render(<DocsView />);
    await waitFor(() => expect(editorBox('docs/runbook.md').value).toBe('# Runbook\n\nhalf'));
    expect(screen.getByText('Restored the new page you had not sent yet.')).toBeTruthy();
    expect(screen.queryByText(/no longer exists/)).toBeNull();
    // Another page in the sidebar asks first, then opens.
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    // Its title comes with the pages' texts, read after the list.
    fireEvent.click(await within(screen.getByRole('navigation', { name: 'Wiki pages' })).findByRole('button', { name: 'Servers' }));
    expect(confirm).toHaveBeenCalled();
    await screen.findByRole('heading', { name: /Servers/ });
  });
});
