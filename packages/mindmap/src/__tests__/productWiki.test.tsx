// @vitest-environment jsdom
/**
 * The product wiki (stub data): its start page and sidebar over two maps,
 * the search, the missing map, "New page" with the question which map, the
 * owner's topic list, and the same sidebar in a map's Wiki tab.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ProductWiki } from '@mindblown/core';

const m = vi.hoisted(() => ({
  getProductWiki: vi.fn(),
  searchProductWiki: vi.fn(),
  setProductSharedTopics: vi.fn(),
  addProductWikiTopics: vi.fn(),
  updateProductWikiTopic: vi.fn(),
  getProductWikiTopicSuggestion: vi.fn(),
  getWikiTopicSuggestion: vi.fn(),
  listRepoDocs: vi.fn(),
  aiConfig: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  ...m,
  readRepoDoc: vi.fn(async (_m: string, path: string) => ({ path, sha: `sha-${path}`, size: 10, text: `# Text of ${path}`, utf8: true, webUrl: `https://f/${path}` })),
  getShowcase: vi.fn(async () => ({ showcase: null, chapters: [] })),
  listDocDriftRuns: vi.fn(async () => ({ runs: [], running: false })),
  listWaitingDocChanges: vi.fn(async () => []),
}));

import { DocsView } from '../DocsView.js';
import { ProductPage } from '../ProductView.js';
import { go, leaveNewPage, takeNewPage } from '../ProductWiki.js';
import { useMindmapStore } from '../store.js';

vi.setConfig({ testTimeout: 15000 });

const OPS = { id: 't-ops', name: 'Operations' };
const wiki = (over: Partial<ProductWiki> = {}): ProductWiki => ({
  product: { id: 'p1', name: 'Harbour', isOwner: false },
  sharedTopics: true,
  topics: [OPS],
  maps: [
    { id: 'm1', name: 'Alpha', canEdit: true },
    { id: 'm2', name: 'Beta', canEdit: true },
  ],
  missing: [],
  pages: [
    { mapId: 'm1', path: 'docs/same.md', title: 'Install', topicId: 't-ops' },
    { mapId: 'm2', path: 'docs/same.md', title: 'Install', topicId: 't-ops' },
    { mapId: 'm2', path: 'docs/other.md', title: 'Berths', topicId: null },
  ],
  startHere: [{ id: 'b1', mapId: 'm2', path: 'docs/other.md', headingId: 'rules', label: 'Read the rules' }],
  ...over,
});
const href = (map: string, path: string) => `/?${new URLSearchParams({ product: 'p1', map, view: 'wiki', page: path })}`;
const sidebar = () => screen.getByRole('navigation', { name: 'Product wiki pages' });
const links = () => within(sidebar()).getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')]);

let went: string[];
beforeEach(() => {
  Element.prototype.scrollTo ??= () => {};
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
  sessionStorage.clear();
  for (const f of Object.values(m)) f.mockReset();
  m.aiConfig.mockResolvedValue({ capabilities: { chat: false, structured: false, embeddings: false } });
  m.getProductWikiTopicSuggestion.mockResolvedValue(null);
  m.getWikiTopicSuggestion.mockResolvedValue(null);
  m.setProductSharedTopics.mockResolvedValue({});
  m.addProductWikiTopics.mockResolvedValue({});
  went = [];
  vi.spyOn(go, 'to').mockImplementation((to) => void went.push(to));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState({}, '', '/');
});

async function openPage(w: ProductWiki) {
  m.getProductWiki.mockResolvedValue(w);
  render(<ProductPage productId="p1" tab="wiki" />);
  await screen.findByRole('heading', { name: 'Harbour' });
}

describe("the product's Wiki page", () => {
  it('two pages at one path are two entries, each named after its map and opening there', async () => {
    await openPage(wiki());
    expect(links()).toEqual([
      ['InstallAlpha', href('m1', 'docs/same.md')],
      ['InstallBeta', href('m2', 'docs/same.md')],
      ['BerthsBeta', href('m2', 'docs/other.md')],
    ]);
    expect(within(sidebar()).getAllByRole('group').map((g) => g.getAttribute('aria-label'))).toEqual(['Operations', 'Not sorted yet']);
  });

  it('topics are cards that list their pages; "Start here" opens the section on its own map', async () => {
    await openPage(wiki());
    fireEvent.click(within(screen.getByRole('region', { name: 'Topics' })).getByRole('button', { name: /Operations/ }));
    const list = screen.getByRole('region', { name: 'Operations' });
    fireEvent.click(within(list).getAllByRole('button', { name: 'Install' })[1]);
    const start = screen.getByRole('region', { name: 'Start here links' });
    expect(start.textContent).toContain('Beta');
    fireEvent.click(within(start).getByRole('button', { name: 'Read the rules' }));
    expect(went).toEqual([href('m2', 'docs/same.md'), `${href('m2', 'docs/other.md')}&at=rules`]);
  });

  it('the search asks the server over all maps and shows its order, with the map and the found text', async () => {
    m.searchProductWiki.mockResolvedValue({
      hits: [
        { mapId: 'm2', mapName: 'Beta', path: 'docs/other.md', title: 'Berths', snippet: 'a berth is free', marks: [], close: false },
        { mapId: 'm1', mapName: 'Alpha', path: 'docs/same.md', title: 'Install', snippet: '', marks: [], close: false },
      ],
      more: false,
      missing: [],
    });
    await openPage(wiki());
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search the product wiki' }), { target: { value: 'berth' } });
    await within(sidebar()).findByText('a berth is free');
    expect(m.searchProductWiki).toHaveBeenCalledWith('p1', 'berth');
    expect(links()).toEqual([
      ['BerthsBetaa berth is free', href('m2', 'docs/other.md')],
      ['InstallAlphaOperations', href('m1', 'docs/same.md')],
    ]);
  });

  it('a map that could not be read is named, and the rest shows', async () => {
    await openPage(wiki({ missing: [{ id: 'm3', name: 'Gamma', noRepo: false, reason: 'timeout' }] }));
    expect(screen.getByRole('note', { name: 'Missing maps' }).textContent).toBe('The pages of Gamma are missing: its repository could not be read.');
    expect(links()).toHaveLength(3);
  });

  it('"New page" asks which map, offers only those this person may edit, and hands the page over', async () => {
    await openPage(wiki({ maps: [{ id: 'm1', name: 'Alpha', canEdit: false }, { id: 'm2', name: 'Beta', canEdit: true }, { id: 'm4', name: 'Delta', canEdit: true }] }));
    fireEvent.click(screen.getAllByRole('button', { name: 'New page' })[0]);
    const form = screen.getByRole('form', { name: 'New page' });
    const map = within(form).getByRole('combobox', { name: /^Map/ });
    expect(within(map).getAllByRole('option').map((o) => o.textContent)).toEqual(['Beta', 'Delta']);
    fireEvent.change(map, { target: { value: 'm4' } });
    fireEvent.change(within(form).getByRole('textbox', { name: 'Title of the new page' }), { target: { value: 'Our servers' } });
    fireEvent.submit(form);
    expect(went).toEqual(['/?product=p1&map=m4&view=wiki']);
    expect(takeNewPage('m4')).toEqual({ title: 'Our servers', path: 'docs/our-servers.md', topicId: null });
    expect(takeNewPage('m4')).toBeNull();
  });

  it('someone who may edit none of the maps gets no "New page", and only the owner the topic list', async () => {
    await openPage(wiki({ maps: [{ id: 'm1', name: 'Alpha', canEdit: false }, { id: 'm2', name: 'Beta', canEdit: false }] }));
    expect(screen.queryByRole('button', { name: 'New page' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Topic list' })).toBeNull();
  });

  it('the owner switches the one list on, edits it, and off only after a yes', async () => {
    const mine = { product: { id: 'p1', name: 'Harbour', isOwner: true } };
    await openPage(wiki({ ...mine, sharedTopics: false, topics: [] }));
    expect(within(sidebar()).getAllByRole('group').map((g) => g.getAttribute('aria-label'))).toEqual(['Alpha', 'Beta']);
    m.getProductWiki.mockResolvedValue(wiki(mine));
    fireEvent.click(screen.getByRole('button', { name: 'Use one topic list for all maps' }));
    await waitFor(() => expect(m.setProductSharedTopics).toHaveBeenCalledWith('p1', true));

    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    fireEvent.click(await screen.findByRole('button', { name: 'Give each map its own topics again' }));
    expect(confirm).toHaveBeenCalled();
    expect(m.setProductSharedTopics).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Edit topics' }));
    const pane = screen.getByRole('region', { name: 'Edit topics' });
    fireEvent.change(within(pane).getByRole('textbox', { name: 'Name of the new topic' }), { target: { value: 'Testing' } });
    fireEvent.click(within(pane).getByRole('button', { name: 'Add topic' }));
    await waitFor(() => expect(m.addProductWikiTopics).toHaveBeenCalledWith('p1', ['Testing']));
  });

  it('the owner reads what sharing means, sees why a topic is not marked, and marks it', async () => {
    const sharing = { forProduct: false, from: ['Beta'], fromOthers: 0, ai: 'local' as const };
    m.updateProductWikiTopic.mockResolvedValue({});
    await openPage(wiki({ product: { id: 'p1', name: 'Harbour', isOwner: true }, topics: [{ ...OPS, sharing }, { id: 't-new', name: 'Releases', sharing: { ...sharing, forProduct: true, from: [], ai: 'any' } }] }));
    const means = screen.getByRole('list', { name: 'What sharing means' }).textContent;
    expect(means).toContain('Who sees the names:');
    expect(means).toContain('Which AI gets them:');

    fireEvent.click(screen.getByRole('button', { name: 'Edit topics' }));
    const pane = screen.getByRole('region', { name: 'Edit topics' });
    const box = (name: string) => within(pane).getByRole('checkbox', { name: `${name} is for the whole product` }) as HTMLInputElement;
    expect([box('Operations').checked, box('Releases').checked]).toEqual([false, true]);
    expect(pane.textContent).toContain('Came from Beta. Others see it only when they may see a page in it. Only a local AI gets the name.');
    fireEvent.click(box('Operations'));
    await waitFor(() => expect(m.updateProductWikiTopic).toHaveBeenCalledWith('p1', 't-ops', { forProduct: true }));
  });
});

describe("a map's Wiki tab in a product", () => {
  beforeEach(() => {
    m.getProductWiki.mockResolvedValue(wiki());
    m.listRepoDocs.mockResolvedValue({
      repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'https://f/r', fileWebUrlBase: 'https://f/r/' },
      treeSha: 't',
      topics: [OPS],
      sharedTopics: { productId: 'p1', productName: 'Harbour', canEdit: false },
      docs: ['docs/same.md', 'docs/other.md'].map((path) => ({ path, sha: `sha-${path}`, size: 10 })),
      truncated: false,
    });
    useMindmapStore.setState({
      currentMapId: 'm2',
      currentMap: { id: 'm2', name: 'Beta', productId: 'p1', productName: 'Harbour', rootNodeId: 'root', createdBy: 'other', statusWorkflow: [] } as never,
      user: { id: 'u1' } as never,
      members: [{ userId: 'u1', name: 'Ann', email: 'a@x', permission: 'edit' }],
      membersMapId: 'm2',
      membersError: null,
      loadMembers: vi.fn(async () => {}) as never,
      activeView: 'wiki',
      wikiPage: 'docs/same.md',
      wikiAt: null,
      wikiTour: null,
      wikiProposal: null,
      searchRequest: null,
      nodes: {},
    });
  });

  it("opened from the product wiki: the product's sidebar, this map's page marked and its pages opened in place", async () => {
    window.history.replaceState({}, '', href('m2', 'docs/same.md'));
    render(<DocsView />);
    await screen.findByRole('heading', { name: /Text of docs\/same.md/ });
    await waitFor(() => expect(links()).toHaveLength(3));
    expect(within(sidebar()).getAllByRole('link').filter((a) => a.getAttribute('aria-current')).map((a) => a.getAttribute('href'))).toEqual([href('m2', 'docs/same.md')]);
    fireEvent.click(within(sidebar()).getByRole('link', { name: /Berths/ }));
    await screen.findByRole('heading', { name: /Text of docs\/other.md/ });
    expect(went).toEqual([]);
    expect(screen.queryByRole('navigation', { name: 'Wiki pages' })).toBeNull();
  });

  it('opened as such: its own sidebar, and a link to the product wiki', async () => {
    window.history.replaceState({}, '', '/?map=m2&view=wiki');
    render(<DocsView />);
    expect((await screen.findByRole('link', { name: 'Wiki of Harbour ›' })).getAttribute('href')).toBe('/?product=p1&tab=wiki');
    expect(screen.getByRole('navigation', { name: 'Wiki pages' })).toBeTruthy();
    expect(m.getProductWiki).not.toHaveBeenCalled();
  });

  it('a page handed over from the product wiki opens in the editor', async () => {
    leaveNewPage('m2', { title: 'Our servers', path: 'docs/our-servers.md', topicId: 't-ops' });
    window.history.replaceState({}, '', '/?product=p1&map=m2&view=wiki');
    useMindmapStore.setState({ wikiPage: null });
    render(<DocsView />);
    await waitFor(() => expect((document.querySelector('.mb-docs-textarea') as HTMLTextAreaElement)?.value).toBe('# Our servers\n\n'));
  });

  it("an editor who is not the product's owner sees the shared list but can't change it", async () => {
    render(<DocsView />);
    await screen.findByRole('heading', { name: /Text of docs\/same.md/ });
    fireEvent.click(screen.getByRole('button', { name: 'Edit topics', hidden: true }));
    const pane = await screen.findByRole('region', { name: 'Edit topics' });
    expect(within(pane).getByRole('note').textContent).toContain("Only the product's owner can change it");
    expect(within(pane).queryByRole('button', { name: /Delete|Move|Add topic/ })).toBeNull();
    expect((within(pane).getByRole('textbox', { name: 'Name of Operations' }) as HTMLInputElement).disabled).toBe(true);
  });
});
