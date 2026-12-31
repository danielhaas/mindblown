// @vitest-environment jsdom
/**
 * Saving in the Wiki tab: "Saved." and the new text at once; "Saved, not
 * live yet: <reason>" while the change waits, still there after a reload,
 * with its text to read; a waiting new page is listed as waiting and
 * neither search offers to create it again; the map's approval switch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup,fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const m = vi.hoisted(() => ({ listRepoDocs: vi.fn(), readRepoDoc: vi.fn(), proposeRepoDocEdit: vi.fn(), listWaitingDocChanges: vi.fn(), readWaitingDocText: vi.fn(), listWikiQuestions: vi.fn() }));
vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  ...m,
  getDocsFill: vi.fn(async () => ({ enabled: false, canFill: false, reason: null, message: null, openTicket: null, started: false, offer: false })),
  listDocDriftRuns: vi.fn(async () => ({ runs: [], running: false })),
  getShowcase: vi.fn(async () => ({ showcase: null, chapters: [] })),
  aiConfig: vi.fn(async () => ({ capabilities: { chat: false } })),
}));

import { CommandPalette } from '../CommandPalette.js';
import { wikiTitle } from '@mindblown/core';
import { DocsView } from '../DocsView.js';
import { ApiError } from '../api.js';
import { useMindmapStore } from '../store.js';

vi.setConfig({ testTimeout: 15000 });

const PR = { number: 7, url: 'https://f/o/r/pull/7' };
/** The stubbed server: the repo's files and what waits. */
let files: Record<string, string>;
let waiting: object[];
const updateMapSettings = vi.fn(async (_fields: object) => true);

/** The server merges a save, or keeps it waiting for `reason`. */
function serverSaves(reason: string | null) {
  m.proposeRepoDocEdit.mockImplementation(async (_m: string, input: { path: string; text: string; baseSha: string | null }) => {
    if (reason === null) files[input.path] = input.text;
    else waiting = [{ id: 'c1', path: input.path, source: 'edit', quote: null, pr: PR, edit: { title: 'Runbook', created: input.baseSha === null, reason, by: 'Ann' } }];
    return { path: input.path, branch: 'mindblown/docs-x', commitSha: 'c', pullRequest: PR, live: reason === null, ...(reason ? { reason } : {}) };
  });
}

beforeEach(() => {
  Element.prototype.scrollTo ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
  sessionStorage.clear();
  localStorage.clear();
  files = { 'README.md': '# Navy', 'docs/servers.md': '# Servers\n\nOld text.' };
  waiting = [];
  updateMapSettings.mockClear();
  m.listRepoDocs.mockImplementation(async () => ({
    repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'https://f/o/r', fileWebUrlBase: 'https://f/o/r/blob/main/' },
    treeSha: JSON.stringify(files),
    docs: Object.entries(files).map(([path, text]) => ({ path, sha: `sha-${text}`, size: 10, title: wikiTitle(path, text) })),
    truncated: false,
  }));
  m.readRepoDoc.mockImplementation(async (_m: string, path: string) => ({ path, sha: `sha-${files[path]}`, size: 10, text: files[path], utf8: true, webUrl: `https://f/${path}` }));
  m.listWaitingDocChanges.mockImplementation(async () => waiting);
  m.readWaitingDocText.mockReset().mockResolvedValue({ id: 'c1', path: 'docs/servers.md', text: '# Servers\n\nWaiting text.' });
  useMindmapStore.setState({
    currentMapId: 'm1',
    currentMap: { id: 'm1', name: 'Navy', rootNodeId: 'root', createdBy: 'someone-else', phases: [], statusWorkflow: [] } as never,
    user: { id: 'u1' } as never,
    members: [{ userId: 'u1', name: 'Ann', email: 'a@x', permission: 'edit' }],
    membersMapId: 'm1',
    membersError: null,
    loadMembers: vi.fn(async () => {}) as never,
    updateMapSettings: updateMapSettings as never,
    activeView: 'wiki',
    wikiPage: 'docs/servers.md',
    wikiTour: null,
    searchRequest: null,
    nodes: {},
  });
});
afterEach(cleanup);

const sidebar = () => screen.getByRole('navigation', { name: 'Wiki pages' });
async function editServers(text: string) {
  await screen.findByText('Old text.');
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  fireEvent.change(screen.getByRole('textbox', { name: /docs\/servers\.md/ }), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
}
async function createRunbook() {
  await screen.findByText('Old text.');
  fireEvent.click(screen.getAllByRole('button', { name: 'New page' })[0]);
  fireEvent.change(screen.getByLabelText('Title of the new page'), { target: { value: 'Runbook' } });
  fireEvent.submit(screen.getByLabelText('Title of the new page').closest('form')!);
  fireEvent.change(screen.getByRole('textbox', { name: /docs\/runbook\.md/ }), { target: { value: '# Runbook\n\nCall Kim.' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save page' }));
}
const searchWiki = (text: string) => fireEvent.change(screen.getByLabelText('Search the wiki'), { target: { value: text } });

describe('live at once', () => {
  it('an edit: the new text and "Saved.", without a word about pull requests or branches', async () => {
    serverSaves(null);
    render(<DocsView />);
    await editServers('# Servers\n\nNew text.');
    const saved = await screen.findByText('Saved. Everyone who can read this page sees it now.');
    await screen.findByText('New text.');
    const banner = saved.closest('[role=status]') as HTMLElement;
    expect(banner.textContent).not.toMatch(/pull request|branch|mindblown\//i);
    expect(within(banner).getByRole('link', { name: /View change/ }).getAttribute('href')).toBe(PR.url);
    expect(screen.queryByTestId('wiki-not-live')).toBeNull();
  });

  it('a new page: opened, and in the sidebar', async () => {
    serverSaves(null);
    render(<DocsView />);
    await createRunbook();
    await screen.findByText('Call Kim.');
    expect(screen.getByText('Saved. Everyone who can read this page sees it now.')).toBeTruthy();
    expect(within(sidebar()).getByRole('button', { name: 'Runbook' })).toBeTruthy();
  });
});

describe('a saved edit is no unsaved draft', () => {
  /** Saves, with the reload of the lists after it held back; the editor stays open until they answer. */
  async function saveWithSlowLists() {
    serverSaves('waits for approval');
    render(<DocsView />);
    await screen.findByText('Old text.');
    let answer = () => {};
    m.listWaitingDocChanges.mockImplementationOnce(() => new Promise((done) => (answer = () => done(waiting))));
    await editServers('# Servers\n\nWaiting text.');
    await waitFor(() => expect(waiting).toHaveLength(1));
    return () => answer();
  }
  async function expectNothingRestored() {
    cleanup();
    render(<DocsView />);
    await screen.findByText('Old text.');
    expect(screen.queryByText(/Restored your unsaved edit/)).toBeNull();
    expect(screen.queryByRole('textbox', { name: /docs\/servers\.md/ })).toBeNull();
  }

  it('when the lists take longer than the draft timer', async () => {
    const answer = await saveWithSlowLists();
    await act(() => new Promise((r) => setTimeout(r, 500)));
    await act(async () => answer());
    await screen.findByTestId('wiki-not-live');
    await expectNothingRestored();
  });

  it('when the tab is left before the lists answer', async () => {
    await saveWithSlowLists();
    await act(async () => {});
    await expectNothingRestored();
  });
});

describe('not live yet', () => {
  it('an edit: the page says why, after a reload too, and the waiting text can be read', async () => {
    serverSaves('waits for approval');
    render(<DocsView />);
    await editServers('# Servers\n\nWaiting text.');
    expect((await screen.findByTestId('wiki-not-live')).textContent).toContain('Saved, not live yet: waits for approval.');
    cleanup();
    render(<DocsView />);
    const note = await screen.findByTestId('wiki-not-live');
    expect(note.textContent).toContain('Written by Ann');
    expect(await screen.findByText('Old text.')).toBeTruthy();
    expect(within(note).getByRole('link', { name: /View change/ }).getAttribute('href')).toBe(PR.url);
    fireEvent.click(within(note).getByRole('button', { name: 'Read the waiting text' }));
    expect(within(await screen.findByRole('article', { name: 'Waiting text' })).getByText('Waiting text.')).toBeTruthy();
    expect(m.readWaitingDocText).toHaveBeenCalledWith('m1', 'c1');
    fireEvent.click(screen.getByRole('button', { name: /Back to the page/ }));
    expect(await screen.findByText('Old text.')).toBeTruthy();
  });

  it('once it is merged the page says so no longer', async () => {
    serverSaves('checks are running');
    render(<DocsView />);
    await editServers('# Servers\n\nWaiting text.');
    await screen.findByTestId('wiki-not-live');
    waiting = [];
    window.dispatchEvent(new CustomEvent('ws:docs', { detail: { mapId: 'm1' } }));
    await waitFor(() => expect(screen.queryByTestId('wiki-not-live')).toBeNull());
  });

  it('a new page: listed as waiting, and neither search offers to create it again', async () => {
    serverSaves('waits for approval');
    const first = render(<DocsView />);
    await createRunbook();
    await screen.findByRole('article', { name: 'Waiting text' });
    first.unmount();
    render(<DocsView />);
    const group = await within(await screen.findByRole('navigation', { name: 'Wiki pages' })).findByRole('group', { name: 'Not live yet' });
    expect(within(group).getByRole('button', { name: /Runbook/ })).toBeTruthy();
    searchWiki('runbook');
    expect(await within(sidebar()).findByRole('button', { name: /Runbook.*not live yet/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Create/ })).toBeNull();
    // One that is nowhere is still offered.
    searchWiki('zeppelin');
    expect(await screen.findByRole('button', { name: /Create/ })).toBeTruthy();
    cleanup();

    render(<CommandPalette open onClose={() => {}} onFitToScreen={() => {}} onZoomIn={() => {}} onZoomOut={() => {}} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Search this map' }), { target: { value: 'runbook' } });
    const hit = await screen.findByRole('option', { name: /Runbook.*waits for approval/ });
    expect(screen.queryByRole('option', { name: /Create a page/ })).toBeNull();
    fireEvent.click(hit);
    expect(useMindmapStore.getState().searchRequest).toMatchObject({ view: 'wiki', action: 'waiting-page', id: 'c1' });
  });
});

it('a page changed meanwhile: nothing is saved and the typed text stays', async () => {
  m.proposeRepoDocEdit.mockRejectedValue(new ApiError(409, 'The page has changed', 'CONFLICT'));
  render(<DocsView />);
  await editServers('# Servers\n\nMine.');
  await screen.findByRole('alert');
  expect((screen.getByRole('textbox', { name: /docs\/servers\.md/ }) as HTMLTextAreaElement).value).toBe('# Servers\n\nMine.');
  expect(screen.queryByText(/^Saved/)).toBeNull();
});

it('"Wiki edits need approval first": map admins switch it, editors do not see it', async () => {
  const box = () => screen.queryByRole('checkbox', { name: /Wiki edits need approval first/, hidden: true });
  const first = render(<DocsView />);
  await screen.findByText('Old text.');
  expect(box()).toBeNull();
  first.unmount();
  useMindmapStore.setState({ members: [{ userId: 'u1', name: 'Ann', email: 'a@x', permission: 'admin' }] });
  render(<DocsView />);
  await screen.findByText('Old text.');
  expect((box() as HTMLInputElement).checked).toBe(false);
  fireEvent.click(box()!);
  expect(updateMapSettings).toHaveBeenCalledWith({ wikiEditsNeedApproval: true });
});

it('"Sort new pages with AI": on by default, map admins switch it, off and locked on a map without AI', async () => {
  const box = () => screen.queryByRole('checkbox', { name: /Sort new pages with AI/, hidden: true }) as HTMLInputElement | null;
  const first = render(<DocsView />);
  await screen.findByText('Old text.');
  expect(box()).toBeNull();
  first.unmount();
  useMindmapStore.setState({ members: [{ userId: 'u1', name: 'Ann', email: 'a@x', permission: 'admin' }] });
  render(<DocsView />);
  await screen.findByText('Old text.');
  expect([box()!.checked, box()!.disabled]).toEqual([true, false]);
  fireEvent.click(box()!);
  expect(updateMapSettings).toHaveBeenCalledWith({ aiSortWikiPages: false });
  act(() => useMindmapStore.setState((s) => ({ currentMap: { ...s.currentMap!, aiPolicy: 'none' } })));
  expect([box()!.checked, box()!.disabled]).toEqual([false, true]);
});

it('"Ask people the open questions on pages": off by default; on, the page shows who was asked and an editor opens the list', async () => {
  const item = { id: 'q1', mapId: 'm1', docPath: 'docs/servers.md', section: 'To confirm', question: 'Who pays?', state: 'asked', person: { userId: 'u2', name: 'Rita' }, askedAt: '2026-12-20T08:00:00Z', answeredAt: null, declines: [], answer: null };
  m.listWikiQuestions.mockReset().mockResolvedValue({ on: true, sentAt: '2026-12-20T08:00:00Z', items: [item], people: [] });
  files['docs/servers.md'] = '# Servers\n\nOld text.\n\n## To confirm\n\n- Who pays?\n- Not collected yet?';
  useMindmapStore.setState({ members: [{ userId: 'u1', name: 'Ann', email: 'a@x', permission: 'admin' }] });
  render(<DocsView />);
  await screen.findByText('Old text.');
  const box = screen.getByRole('checkbox', { name: /Ask people the open questions on pages/, hidden: true }) as HTMLInputElement;
  expect(box.checked).toBe(false);
  fireEvent.click(box);
  expect(updateMapSettings).toHaveBeenCalledWith({ askWikiQuestions: true });
  expect(m.listWikiQuestions).not.toHaveBeenCalled();
  expect(screen.queryByTestId('wiki-question-note')).toBeNull();

  act(() => useMindmapStore.setState((s) => ({ currentMap: { ...s.currentMap!, askWikiQuestions: true } })));
  const note = await screen.findByTestId('wiki-question-note');
  expect(note.textContent).toContain('Asked Rita, since');
  fireEvent.click(within(note).getByRole('button', { name: 'Change person' }));
  expect(await screen.findByRole('heading', { name: 'Questions on pages' })).toBeTruthy();
  expect(screen.getByTestId('wiki-question-row').textContent).toContain('Who pays?');
});

it('an answer without a draft: "Edit page" opens the editor, from the question and from the list', async () => {
  const change = { id: 'c1', state: 'by_hand', lines: [], reason: 'This map uses no AI, so an editor puts the answer in.', unclear: false };
  const item = { id: 'q1', mapId: 'm1', docPath: 'docs/servers.md', section: 'To confirm', question: 'Who pays?', state: 'answered', person: null, askedAt: null, answeredAt: '2026-12-21T08:00:00Z', declines: [], earlier: [], answer: { text: 'Rita', by: 'Rita' }, change };
  m.listWikiQuestions.mockReset().mockResolvedValue({ on: true, sentAt: '2026-12-20T08:00:00Z', items: [item], people: [] });
  files['docs/servers.md'] = '# Servers\n\nOld text.\n\n## To confirm\n\n- Who pays?';
  files['docs/other.md'] = '# Other\n\nHello.';
  useMindmapStore.setState((s) => ({ currentMap: { ...s.currentMap!, askWikiQuestions: true } }));
  render(<DocsView />);
  const note = await screen.findByTestId('wiki-question-note');
  fireEvent.click(within(note).getByRole('button', { name: 'Edit page' }));
  const value = () => (screen.getAllByRole('textbox').find((b) => b.tagName === 'TEXTAREA') as HTMLTextAreaElement | undefined)?.value;
  await waitFor(() => expect(value()).toContain('- Who pays?'));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

  fireEvent.click(screen.getByRole('button', { name: 'Other' }));
  await screen.findByText('Hello.');
  fireEvent.click(await screen.findByRole('button', { name: /Questions on pages/, hidden: true }));
  fireEvent.click(within(await screen.findByTestId('wiki-question-row')).getByRole('button', { name: 'Edit page' }));
  await waitFor(() => expect(value()).toContain('- Who pays?'));
});
