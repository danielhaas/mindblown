// @vitest-environment jsdom
/**
 * Wiki topics in the Wiki tab (stub data): the sidebar by topic, "Edit
 * topics", a page's topic on the page, "Suggest topics" with its review,
 * the topic of a new page and in both searches; nothing to change for a
 * viewer, and a map without topics as it was.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const m = vi.hoisted(() => ({
  listRepoDocs: vi.fn(),
  listWikiBookmarks: vi.fn(),
  aiConfig: vi.fn(),
  proposeRepoDocEdit: vi.fn(),
  addWikiTopics: vi.fn(),
  updateWikiTopic: vi.fn(),
  deleteWikiTopic: vi.fn(),
  setWikiPageTopic: vi.fn(),
  setWikiFirstPages: vi.fn(),
  suggestWikiTopics: vi.fn(),
  getWikiTopicSuggestion: vi.fn(),
  approveWikiTopicSuggestion: vi.fn(),
  dropWikiTopicSuggestion: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  ...m,
  readRepoDoc: vi.fn(async (_m: string, path: string) => ({ path, sha: `sha-${path}`, size: 10, text: TEXT[path], utf8: true, webUrl: `https://f/${path}` })),
  getDocsFill: vi.fn(async () => ({ enabled: false, canFill: false, reason: null, message: null, openTicket: null, started: false, offer: false })),
  listDocDriftRuns: vi.fn(async () => ({ runs: [], running: false })),
  getShowcase: vi.fn(async () => ({ showcase: null, chapters: [] })),
}));

import { wikiTitle } from '@mindblown/core';
import { CommandPalette } from '../CommandPalette.js';
import { resetAiCapabilities } from '../aiCapabilities.js';
import { DocsView } from '../DocsView.js';
import { useMindmapStore } from '../store.js';

vi.setConfig({ testTimeout: 15000 });

const TEXT: Record<string, string> = {
  'README.md': '# Navy',
  'docs/servers.md': '# Servers\n\nA gutter.',
  'docs/checks.md': '# Checks',
  'docs/ops/loose.md': '# Loose',
};
const OPS = { id: 't-ops', name: 'Infrastructure' };
const TESTS = { id: 't-tests', name: 'Testing' };

/** What the stubbed server holds; the writes below change it. */
let topics: Array<{ id: string; name: string }>;
let pages: Record<string, string>;
let first: string[];

function signInAs(permission: 'view' | 'edit') {
  useMindmapStore.setState({
    currentMapId: 'm1',
    currentMap: { id: 'm1', name: 'Navy', rootNodeId: 'root', createdBy: 'someone-else', phases: [], statusWorkflow: [] } as never,
    user: { id: 'u1' } as never,
    members: [{ userId: 'u1', name: 'Ann', email: 'a@x', permission }],
    membersMapId: 'm1',
    membersError: null,
    loadMembers: vi.fn(async () => {}) as never,
    activeView: 'wiki',
    wikiPage: 'README.md',
    wikiTour: null,
    nodes: {},
  });
}

beforeEach(() => {
  Element.prototype.scrollTo ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
  localStorage.clear();
  sessionStorage.clear();
  for (const f of Object.values(m)) f.mockReset();
  topics = [TESTS, OPS];
  first = [];
  pages = { 'docs/servers.md': 't-ops', 'docs/checks.md': 't-tests' };
  m.listRepoDocs.mockImplementation(async () => ({
    repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'https://f/o/r', fileWebUrlBase: 'https://f/o/r/blob/main/' },
    treeSha: 'same',
    docs: Object.keys(TEXT).map((path) => ({ path, sha: `sha-${path}`, size: 10, title: wikiTitle(path, TEXT[path]), ...(pages[path] ? { topicId: pages[path] } : {}), ...(first.includes(path) ? { topicFirst: first.indexOf(path) + 1 } : {}) })),
    topics: [...topics],
    truncated: false,
  }));
  m.aiConfig.mockResolvedValue({ capabilities: { chat: false, structured: true, embeddings: false } });
  m.getWikiTopicSuggestion.mockResolvedValue(null);
  m.listWikiBookmarks.mockResolvedValue([]);
  m.setWikiPageTopic.mockImplementation(async (_m: string, path: string, id: string | null) => {
    if (id) pages[path] = id;
    else delete pages[path];
  });
  signInAs('edit');
});
afterEach(() => {
  cleanup();
  resetAiCapabilities();
  vi.restoreAllMocks();
});

const sidebar = () => screen.getByRole('navigation', { name: 'Wiki pages' });
/** [topic, its pages] as the sidebar shows them. */
const groups = () =>
  within(sidebar())
    .queryAllByRole('group')
    .map((g) => [g.getAttribute('aria-label'), within(g).getAllByRole('button').map((b) => b.textContent)]);
async function open() {
  render(<DocsView />);
  await screen.findByRole('heading', { name: /Navy/ }, { timeout: 5000 });
  await within(sidebar()).findByRole('button', { name: 'Loose' });
}
const pane = () => screen.findByRole('region', { name: 'Edit topics' });
async function openPane() {
  await open();
  fireEvent.click(screen.getByRole('button', { name: 'Edit topics', hidden: true }));
  return within(await pane());
}
const valueOf = (el: HTMLElement) => (el as HTMLSelectElement).value;

describe('sidebar', () => {
  it('pages under their topic in the map order, the rest under "Not sorted yet" at the end; the overview before them', async () => {
    await open();
    expect(groups()).toEqual([
      ['Testing', ['Checks']],
      ['Infrastructure', ['Servers']],
      ['Not sorted yet', ['Loose']],
    ]);
    expect(within(sidebar()).getAllByRole('button')[0].textContent).toBe('Overview');
  });

  it('a map without topics: folders as before, no topic on a page, but the way to add some', async () => {
    topics = [];
    pages = {};
    await open();
    expect(groups().map(([name]) => name)).toEqual(['docs', 'ops']);
    expect(screen.queryByLabelText('Topic')).toBeNull();
    expect(screen.getByRole('button', { name: 'Edit topics', hidden: true })).toBeTruthy();
  });

  it('a viewer sees the topics and nothing to change them with', async () => {
    signInAs('view');
    await open();
    expect(groups().map(([name]) => name)).toEqual(['Testing', 'Infrastructure', 'Not sorted yet']);
    expect(screen.queryByLabelText('Topic')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit topics', hidden: true })).toBeNull();
    expect(m.getWikiTopicSuggestion).not.toHaveBeenCalled();
  });
});

describe('a page’s topic', () => {
  it('is changed on the page and moves it in the sidebar', async () => {
    await open();
    fireEvent.click(within(sidebar()).getByRole('button', { name: 'Servers' }));
    await screen.findByRole('heading', { name: /Servers/ });
    expect(valueOf(screen.getByLabelText('Topic'))).toBe('t-ops');
    fireEvent.change(screen.getByLabelText('Topic'), { target: { value: 't-tests' } });
    await waitFor(() => expect(groups()[0]).toEqual(['Testing', ['Checks', 'Servers']]));
    expect(m.setWikiPageTopic).toHaveBeenCalledWith('m1', 'docs/servers.md', 't-tests');
    fireEvent.change(screen.getByLabelText('Topic'), { target: { value: '' } });
    await waitFor(() => expect(m.setWikiPageTopic).toHaveBeenLastCalledWith('m1', 'docs/servers.md', null));
  });

  it('says "sorted by AI" until the topic is confirmed or changed', async () => {
    const stored = m.listRepoDocs.getMockImplementation()!;
    const byAi = new Set(['docs/servers.md', 'docs/checks.md']);
    m.listRepoDocs.mockImplementation(async () => {
      const list = await stored();
      return { ...list, topicSuggestionWaits: true, docs: list.docs.map((d: { path: string }) => (byAi.has(d.path) ? { ...d, topicByAi: true } : d)) };
    });
    m.setWikiPageTopic.mockImplementation(async (_m: string, path: string, id: string) => {
      byAi.delete(path);
      pages[path] = id;
    });
    await open();
    expect(within(sidebar()).getAllByRole('img', { name: 'sorted by AI' })).toHaveLength(2);
    expect(screen.getByRole('button', { name: /Edit topics.*suggestion to review/, hidden: true })).toBeTruthy();
    expect(screen.queryByText(/^sorted by AI/)).toBeNull();

    fireEvent.click(within(sidebar()).getByRole('button', { name: /^Servers/ }));
    await screen.findByRole('heading', { name: /Servers/ });
    expect(screen.getByText(/^sorted by AI/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm the topic' }));
    await waitFor(() => expect(screen.queryByText(/^sorted by AI/)).toBeNull());
    expect(m.setWikiPageTopic).toHaveBeenLastCalledWith('m1', 'docs/servers.md', 't-ops');

    fireEvent.click(within(sidebar()).getByRole('button', { name: /^Checks/ }));
    await screen.findByRole('heading', { name: /Checks/ });
    expect(screen.getByText(/^sorted by AI/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Topic'), { target: { value: 't-ops' } });
    await waitFor(() => expect(screen.queryByText(/^sorted by AI/)).toBeNull());
    expect(within(sidebar()).queryByRole('img', { name: 'sorted by AI' })).toBeNull();
  });

  it('goes back when the server refuses', async () => {
    await open();
    m.setWikiPageTopic.mockRejectedValue(new Error('This map has no topic'));
    fireEvent.change(screen.getByLabelText('Topic'), { target: { value: 't-ops' } });
    expect(valueOf(screen.getByLabelText('Topic'))).toBe('t-ops');
    await waitFor(() => expect(valueOf(screen.getByLabelText('Topic'))).toBe(''));
  });
});

describe('Edit topics', () => {
  it('add, rename, move, delete', async () => {
    m.addWikiTopics.mockImplementation(async (_m: string, names: string[]) => void topics.push(...names.map((name) => ({ id: `new-${name}`, name }))));
    m.deleteWikiTopic.mockImplementation(async (_m: string, id: string) => {
      topics = topics.filter((t) => t.id !== id);
      for (const p of Object.keys(pages)) if (pages[p] === id) delete pages[p];
    });
    m.updateWikiTopic.mockResolvedValue([]);
    const p = await openPane();
    fireEvent.change(p.getByLabelText('Name of the new topic'), { target: { value: ' Decisions ' } });
    fireEvent.click(p.getByRole('button', { name: 'Add topic' }));
    await p.findByLabelText('Name of Decisions');
    expect(m.addWikiTopics).toHaveBeenCalledWith('m1', ['Decisions']);

    const enabled = (name: string) => waitFor(() => expect((p.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(false));
    await enabled('Move Infrastructure up');
    fireEvent.click(p.getByRole('button', { name: 'Move Infrastructure up' }));
    expect(m.updateWikiTopic).toHaveBeenLastCalledWith('m1', 't-ops', { position: 1 });
    await enabled('Move Testing down');
    fireEvent.click(p.getByRole('button', { name: 'Move Testing down' }));
    expect(m.updateWikiTopic).toHaveBeenLastCalledWith('m1', 't-tests', { position: 2 });
    await enabled('Move Testing down');
    fireEvent.change(p.getByLabelText('Name of Testing'), { target: { value: 'Quality' } });
    fireEvent.blur(p.getByLabelText('Name of Testing'));
    expect(m.updateWikiTopic).toHaveBeenLastCalledWith('m1', 't-tests', { name: 'Quality' });

    await enabled('Delete Infrastructure');
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
    fireEvent.click(p.getByRole('button', { name: 'Delete Infrastructure' }));
    expect(m.deleteWikiTopic).not.toHaveBeenCalled();
    fireEvent.click(p.getByRole('button', { name: 'Delete Infrastructure' }));
    expect(confirm.mock.calls[0][0]).toContain('Its pages stay');
    // The page is still there, unsorted.
    await waitFor(() => expect(groups().at(-1)).toEqual(['Not sorted yet', ['Loose', 'Servers']]));
  });

  it('shows why a change was refused', async () => {
    m.addWikiTopics.mockRejectedValue(new Error('There is already a topic "Testing"'));
    const p = await openPane();
    fireEvent.change(p.getByLabelText('Name of the new topic'), { target: { value: 'testing' } });
    fireEvent.click(p.getByRole('button', { name: 'Add topic' }));
    expect((await p.findByRole('alert')).textContent).toContain('already a topic');
  });

  it('with AI off there is no suggestion, and an empty list still starts with one click', async () => {
    m.aiConfig.mockResolvedValue({ capabilities: { chat: false, structured: false, embeddings: false } });
    topics = [];
    pages = {};
    const p = await openPane();
    expect(p.queryByRole('button', { name: 'Suggest topics' })).toBeNull();
    fireEvent.click(p.getByRole('button', { name: /^Start with Overview/ }));
    expect(m.addWikiTopics).toHaveBeenCalledWith('m1', ['Overview', 'How it works', 'Infrastructure', 'Testing', 'Decisions']);
  });
});

describe('Suggest topics', () => {
  const SUGGESTION = {
    id: 's1',
    topics: ['Testing', 'Infrastructure', 'Basics', 'Extra'],
    pages: [
      { path: 'README.md', topic: 'Basics' },
      { path: 'docs/ops/loose.md', topic: 'Extra' },
    ],
    startHere: [],
    createdAt: '2026-12-01T10:00:00Z',
  };

  it('shows everything at once, changes nothing by itself, and approves what the person made of it', async () => {
    m.suggestWikiTopics.mockResolvedValue(SUGGESTION);
    m.approveWikiTopicSuggestion.mockResolvedValue([]);
    const p = await openPane();
    const before = groups();
    fireEvent.click(await p.findByRole('button', { name: 'Suggest topics' }));
    const review = within(await p.findByRole('region', { name: 'Suggested topics' }));
    expect(valueOf(review.getByLabelText('Topic of Navy'))).toBe('Basics');
    expect(valueOf(review.getByLabelText('Topic of Loose'))).toBe('Extra');
    expect(groups()).toEqual(before);

    const approve = review.getByRole('button', { name: 'Approve' }) as HTMLButtonElement;
    await waitFor(() => expect(approve.disabled).toBe(false));
    // Two topics of one name can't be approved.
    fireEvent.change(review.getByLabelText('New topic Basics'), { target: { value: 'testing' } });
    expect(approve.disabled).toBe(true);
    fireEvent.change(review.getByLabelText('New topic Basics'), { target: { value: 'Start' } });
    // Left out: its page is unsorted, then sorted by hand.
    fireEvent.click(review.getByRole('button', { name: 'Leave out Extra' }));
    expect(valueOf(review.getByLabelText('Topic of Loose'))).toBe('');
    fireEvent.change(review.getByLabelText('Topic of Loose'), { target: { value: 'Infrastructure' } });
    fireEvent.click(approve);
    await waitFor(() => expect(p.queryByRole('region', { name: 'Suggested topics' })).toBeNull());
    expect(m.approveWikiTopicSuggestion).toHaveBeenCalledWith('m1', 's1', {
      topics: ['Testing', 'Infrastructure', 'Start'],
      pages: [
        { path: 'README.md', topic: 'Start' },
        { path: 'docs/ops/loose.md', topic: 'Infrastructure' },
      ],
      startHere: [],
    });
  });

  it('a proposed structure: "Start here" pages with their reason, one hidden from readers marked; unticked ones are not pinned', async () => {
    m.getWikiTopicSuggestion.mockResolvedValue({
      ...SUGGESTION,
      startHere: [
        { path: 'README.md', reason: 'What Navy is.' },
        { path: 'docs/servers.md', reason: 'Where it runs.', readerHidden: 'it names a server' },
      ],
    });
    m.approveWikiTopicSuggestion.mockResolvedValue([]);
    const p = await openPane();
    const review = within(await p.findByRole('region', { name: 'Proposed structure' }));
    expect(review.getByText('What Navy is.')).toBeTruthy();
    expect(review.getByText(/only view the map don't see this page: it names a server/)).toBeTruthy();
    expect(m.listWikiBookmarks).toHaveBeenCalledTimes(1);
    fireEvent.click(review.getByRole('checkbox', { name: /Servers/ }));
    fireEvent.click(review.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(m.approveWikiTopicSuggestion).toHaveBeenCalledWith('m1', 's1', expect.objectContaining({ startHere: ['README.md'] })));
    // The sidebar reads the pins again.
    await waitFor(() => expect(m.listWikiBookmarks).toHaveBeenCalledTimes(2));
  });

  it('only "Start here" proposed: no topics to review, and nothing to approve with nothing ticked', async () => {
    m.getWikiTopicSuggestion.mockResolvedValue({ ...SUGGESTION, topics: [], pages: [], startHere: [{ path: 'README.md', reason: 'What Navy is.' }] });
    const p = await openPane();
    const review = within(await p.findByRole('region', { name: 'Proposed structure' }));
    expect(review.queryByRole('heading', { name: 'Topics' })).toBeNull();
    fireEvent.click(review.getByRole('checkbox', { name: /Navy/ }));
    expect((review.getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('a split: seen without opening "Edit topics", with why, before and after; a page can stay where it is', async () => {
    const stored = m.listRepoDocs.getMockImplementation()!;
    m.listRepoDocs.mockImplementation(async () => {
      const list = await stored();
      return { ...list, topicSuggestionWaits: true, docs: list.docs.map((d: { path: string }) => (d.path === 'docs/servers.md' ? { ...d, topicByAi: true, topicWeakFit: true } : d)) };
    });
    pages = { 'docs/servers.md': 't-ops', 'docs/checks.md': 't-ops', 'docs/ops/loose.md': 't-ops' };
    const from = { topicId: 't-ops', name: 'Infrastructure' };
    m.getWikiTopicSuggestion.mockResolvedValue({
      ...SUGGESTION,
      topics: ['Testing', 'Infrastructure', 'Manuals'],
      pages: [
        { path: 'docs/servers.md', topic: 'Manuals', from },
        { path: 'docs/checks.md', topic: 'Manuals', from: { ...from, byPerson: true } },
      ],
      reason: 'Manuals have other readers.',
    });
    m.approveWikiTopicSuggestion.mockResolvedValue([]);
    await open();
    expect(within(sidebar()).getByRole('img', { name: 'sorted by AI, only half fits' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Topic suggestion waits: review it' }));
    const review = within(await within(await pane()).findByRole('region', { name: 'Suggested topics' }));
    expect(review.getByText('Why: Manuals have other readers.')).toBeTruthy();
    const changes = () => within(review.getByRole('list', { name: 'Topics before and after' })).getAllByRole('listitem').map((li) => li.textContent);
    expect(changes()).toEqual(['Infrastructure: 3 pages now, 1 after', 'Manuals (new): 2 pages']);
    const rows = within(review.getByRole('list', { name: 'Suggested topic per page' })).getAllByRole('listitem').map((li) => li.textContent);
    expect(rows[0]).toMatch(/^ServersNow in Infrastructure→/);
    expect(rows[1]).toMatch(/^ChecksNow in Infrastructure · put there by a person→/);

    const checks = review.getByLabelText('Topic of Checks') as HTMLSelectElement;
    expect([...checks.options].map((o) => o.textContent)).toEqual(['Stays in Infrastructure', 'Testing', 'Manuals']);
    fireEvent.change(checks, { target: { value: '' } });
    expect(changes()).toEqual(['Infrastructure: 3 pages now, 2 after', 'Manuals (new): 1 page']);
    fireEvent.click(review.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(m.approveWikiTopicSuggestion).toHaveBeenCalled());
    expect(m.approveWikiTopicSuggestion.mock.calls[0][2]).toEqual({
      topics: ['Testing', 'Infrastructure', 'Manuals'],
      pages: [{ path: 'docs/servers.md', topic: 'Manuals' }, { path: 'docs/checks.md', topic: null }],
      startHere: [],
    });
  });

  it('one that waits is there on opening, and can be dropped', async () => {
    m.getWikiTopicSuggestion.mockResolvedValue(SUGGESTION);
    m.dropWikiTopicSuggestion.mockResolvedValue(undefined);
    const p = await openPane();
    fireEvent.click(await p.findByRole('button', { name: 'Drop the suggestion' }));
    await waitFor(() => expect(p.queryByRole('region', { name: 'Suggested topics' })).toBeNull());
    expect(m.dropWikiTopicSuggestion).toHaveBeenCalledWith('m1', 's1');
    expect(m.approveWikiTopicSuggestion).not.toHaveBeenCalled();
  });
});

describe('New page and search', () => {
  it('a new page starts with the topic being viewed and is proposed with it', async () => {
    m.proposeRepoDocEdit.mockResolvedValue({ path: 'docs/mail.md', branch: 'b', commitSha: 'c', pullRequest: { number: 7, url: 'https://f/7' } });
    await open();
    fireEvent.click(within(sidebar()).getByRole('button', { name: 'Servers' }));
    await screen.findByRole('heading', { name: /Servers/ });
    fireEvent.click(screen.getByRole('button', { name: 'New page' }));
    const form = within(screen.getByRole('form', { name: 'New page' }));
    expect(valueOf(form.getByLabelText('Topic'))).toBe('t-ops');
    fireEvent.change(form.getByLabelText('Title of the new page'), { target: { value: 'Mail' } });
    fireEvent.click(form.getByRole('button', { name: 'Start writing' }));
    expect(valueOf(screen.getByLabelText('Topic'))).toBe('t-ops');
    fireEvent.change(screen.getByLabelText('Edit docs/mail.md'), { target: { value: '# Mail\n\nx' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save page' }));
    await screen.findByText(/Saved, not live yet/);
    expect(m.proposeRepoDocEdit).toHaveBeenCalledWith('m1', expect.objectContaining({ path: 'docs/mail.md', baseSha: null, topicId: 't-ops' }));
  });

  it('both searches show the topic next to the title', async () => {
    await open();
    fireEvent.change(screen.getByLabelText('Search the wiki'), { target: { value: 'gutter' } });
    const hit = await screen.findByRole('button', { name: /^Servers/ });
    expect(within(hit).getByText('Infrastructure')).toBeTruthy();
    cleanup();
    render(<CommandPalette open onClose={() => {}} onFitToScreen={() => {}} onZoomIn={() => {}} onZoomOut={() => {}} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Search this map' }), { target: { value: 'gutter' } });
    expect((await screen.findByRole('option', { name: /Servers/ })).textContent).toContain('Servers Infrastructure');
  });
});

describe('the first pages of a topic', () => {
  beforeEach(() => {
    pages = { 'docs/servers.md': 't-ops', 'docs/checks.md': 't-ops', 'docs/ops/loose.md': 't-ops' };
    m.setWikiFirstPages.mockImplementation(async (_m: string, _t: string, paths: string[]) => void (first = paths));
  });

  it('are picked, ordered and taken away in "Edit topics", and lead the topic in the sidebar', async () => {
    const p = await openPane();
    const settled = (...titles: string[]) => waitFor(() => expect(groups()).toEqual([['Infrastructure', titles]]));
    await settled('Checks', 'Loose', 'Servers');
    const add = () => p.findByRole('combobox', { name: 'Add a first page to Infrastructure', hidden: true });
    fireEvent.change(await add(), { target: { value: 'docs/servers.md' } });
    await settled('Servers', 'Checks', 'Loose');
    await waitFor(async () => expect(((await add()) as HTMLSelectElement).disabled).toBe(false));
    fireEvent.change(await add(), { target: { value: 'docs/ops/loose.md' } });
    await settled('Servers', 'Loose', 'Checks');
    expect(m.setWikiFirstPages).toHaveBeenLastCalledWith('m1', 't-ops', ['docs/servers.md', 'docs/ops/loose.md']);
    const press = async (name: string) => {
      const button = () => p.getByRole('button', { name, hidden: true }) as HTMLButtonElement;
      await waitFor(() => expect(button().disabled).toBe(false));
      fireEvent.click(button());
    };
    await press('Move Loose up in Infrastructure');
    await settled('Loose', 'Servers', 'Checks');
    await press('Loose is no first page of Infrastructure');
    await settled('Servers', 'Checks', 'Loose');
    expect(p.queryByText(/First pages: Servers/)).toBeTruthy();
  });

  it('three are the most', async () => {
    first = ['docs/servers.md', 'docs/ops/loose.md', 'docs/checks.md'];
    const p = await openPane();
    await p.findByText('First pages: Servers, Loose, Checks');
    expect(p.queryByRole('combobox', { name: /Add a first page/, hidden: true })).toBeNull();
  });

  it('a page moved to another topic is none of them there', async () => {
    first = ['docs/servers.md'];
    pages['docs/checks.md'] = 't-tests';
    await open();
    fireEvent.click(within(sidebar()).getByRole('button', { name: 'Servers' }));
    await screen.findByRole('heading', { name: /Servers/ });
    m.setWikiPageTopic.mockImplementation(() => new Promise(() => {}));
    fireEvent.change(screen.getByLabelText('Topic'), { target: { value: 't-tests' } });
    await waitFor(() => expect(groups()[0]).toEqual(['Testing', ['Checks', 'Servers']]));
  });
});
