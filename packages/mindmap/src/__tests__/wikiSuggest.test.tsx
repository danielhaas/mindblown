// @vitest-environment jsdom
/**
 * "Suggest a change" / "Suggest an idea" in the Wiki tab (Contributions 2/5):
 * the change carries its paragraph to the draft and to the filed proposal;
 * the idea from the header has no anchor; a near-duplicate is offered as a
 * +1; with No AI on the map the words go as written; after filing, a link
 * and "The owner decides…".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';

const api = vi.hoisted(() => ({
  listRepoDocs: vi.fn(),
  readRepoDoc: vi.fn(),
  getDocsFill: vi.fn(),
  listWikiChangeRequests: vi.fn(),
  draftProposal: vi.fn(),
  proposeOnMap: vi.fn(),
  plusOneProposal: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...api }));
vi.mock('../mermaid.js', () => ({ renderMermaid: vi.fn(async () => '<svg></svg>') }));

import { DocsView } from '../DocsView.js';
import { useMindmapStore } from '../store.js';

const PAGE = 'docs/api.md';
const PARA = 'The API answers with JSON only.';
const TEXT = `# API\n\n${PARA}\n\nEvery route needs a token.\n`;

const draft = (over: object = {}) => ({
  ai: true,
  note: null,
  title: 'Answer in CSV as well',
  description: 'Readers load results into sheets.\nCSV saves a step.',
  questions: [],
  tickets: [],
  pages: [],
  ...over,
});

beforeEach(() => {
  Element.prototype.scrollTo ??= () => {};
  api.listRepoDocs.mockReset().mockResolvedValue({
    repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'https://f/o/r', fileWebUrlBase: 'https://f/o/r/blob/main/' },
    treeSha: 't',
    docs: [{ path: PAGE, sha: 's', size: 10 }],
    truncated: false,
  });
  api.readRepoDoc.mockReset().mockResolvedValue({ path: PAGE, sha: 's', size: 10, text: TEXT, utf8: true, webUrl: `https://f/o/r/blob/main/${PAGE}` });
  api.getDocsFill.mockReset().mockResolvedValue({ enabled: false, canFill: true, reason: null, message: null, openTicket: null, started: false, offer: false });
  api.listWikiChangeRequests.mockReset().mockResolvedValue([]);
  api.draftProposal.mockReset().mockResolvedValue(draft());
  api.proposeOnMap.mockReset().mockResolvedValue({ nodeId: 'p1', title: 'Answer in CSV as well (edited)' });
  api.plusOneProposal.mockReset();
  useMindmapStore.setState({
    currentMapId: 'm1',
    currentMap: { id: 'm1', createdBy: 'u1', aiPolicy: 'any' } as never,
    user: { id: 'u2' } as never,
    members: [{ userId: 'u2', name: 'Rita', email: 'r@x', permission: 'view' }],
    membersMapId: 'm1',
    membersError: null,
    loadMembers: vi.fn(async () => {}) as never,
    wikiPage: PAGE,
  });
});
afterEach(() => cleanup());

describe('Suggest a change / an idea in the wiki', () => {
  it('"Suggest a change" hands the paragraph to the draft and the proposal; the reader edits before filing; then the link and the line', async () => {
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'API' });
    const links = screen.getAllByRole('button', { name: 'Suggest a change' });
    expect(links).toHaveLength(2);
    // Beside "This is wrong", the difference in one line.
    expect(links[0].closest('.mb-wrong-row')?.textContent).toContain('This is wrong');
    fireEvent.click(links[0]);
    const dialog = screen.getByRole('dialog', { name: 'Suggest a change' });
    expect(within(dialog).getByText(/“This is wrong” = the text doesn’t match the product; “Suggest a change” = the product should work differently\./)).toBeTruthy();
    expect(within(dialog).getByLabelText('The paragraph').textContent).toContain(PARA);

    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'csv too pls, we use sheets' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));
    const title = await within(dialog).findByDisplayValue('Answer in CSV as well');
    expect(api.draftProposal).toHaveBeenCalledWith('m1', { kind: 'change', text: 'csv too pls, we use sheets', anchor: { docPath: PAGE, quote: PARA } });
    fireEvent.change(title, { target: { value: 'Answer in CSV as well (edited)' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'File the proposal' }));
    await within(dialog).findByText('Proposal filed:');
    expect(api.proposeOnMap).toHaveBeenCalledWith('m1', {
      kind: 'change',
      title: 'Answer in CSV as well (edited)',
      description: 'Readers load results into sheets.\nCSV saves a step.',
      anchor: { docPath: PAGE, quote: PARA },
    });
    expect(within(dialog).getByRole('link', { name: 'Answer in CSV as well (edited)' }).getAttribute('href')).toContain('node=p1');
    expect(within(dialog).getByText('The owner decides; you’ll see what becomes of it here.')).toBeTruthy();
  });

  it('"Suggest an idea" from the page header has no anchor; a near-duplicate open ticket is offered as a +1 instead', async () => {
    api.draftProposal.mockResolvedValue(
      draft({
        title: 'Export the map as PDF',
        tickets: [{ nodeId: 'n9', title: 'Export the mindmap as PDF', isProposal: false, status: 'todo', supporters: 2, reason: 'Asks for the same export' }],
        pages: [{ path: 'docs/export.md', title: 'Export', heading: 'Printing', excerpt: 'Prints from the File menu.', reason: 'Printing exists' }],
      }),
    );
    api.plusOneProposal.mockResolvedValue({ nodeId: 'n9', title: 'Export the mindmap as PDF', isProposal: false, supporters: 3, commented: false });
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'API' });
    // The header and the sidebar both offer it.
    const ideas = screen.getAllByRole('button', { name: 'Suggest an idea' });
    expect(ideas).toHaveLength(2);
    fireEvent.click(ideas[ideas.length - 1]);
    const dialog = screen.getByRole('dialog', { name: 'Suggest an idea' });
    expect(within(dialog).queryByLabelText('The paragraph')).toBeNull();
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'pdf export of the map' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));
    const planned = await within(dialog).findByRole('region', { name: 'Already planned' });
    expect(api.draftProposal).toHaveBeenCalledWith('m1', { kind: 'addition', text: 'pdf export of the map' });
    expect(within(planned).getByText('Already planned — add your +1 instead?')).toBeTruthy();
    expect(within(planned).getByText('Asks for the same export')).toBeTruthy();
    expect(within(dialog).getByRole('link', { name: 'Export → Printing' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'File it as new anyway' })).toBeTruthy();

    fireEvent.click(within(planned).getByRole('button', { name: '+1 instead' }));
    // A ticket of the plan takes no comment from here.
    expect(within(planned).queryByLabelText('Comment (optional)')).toBeNull();
    fireEvent.click(within(planned).getByRole('button', { name: 'Send my +1' }));
    await within(dialog).findByText(/Your \+1 is on/);
    expect(api.plusOneProposal).toHaveBeenCalledWith('m1', { nodeId: 'n9' });
    expect(api.proposeOnMap).not.toHaveBeenCalled();
    expect(within(dialog).getByText(/3 supporters/)).toBeTruthy();
  });

  it('a +1 on a waiting proposal carries the comment', async () => {
    api.draftProposal.mockResolvedValue(
      draft({ tickets: [{ nodeId: 'p7', title: 'Dark mode', isProposal: true, status: null, supporters: 0, reason: 'Same' }] }),
    );
    api.plusOneProposal.mockResolvedValue({ nodeId: 'p7', title: 'Dark mode', isProposal: true, supporters: 1, commented: true });
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'API' });
    fireEvent.click(screen.getAllByRole('button', { name: 'Suggest an idea' })[0]);
    const dialog = screen.getByRole('dialog', { name: 'Suggest an idea' });
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'dark mode' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));
    fireEvent.click(await within(dialog).findByRole('button', { name: '+1 instead' }));
    fireEvent.change(within(dialog).getByLabelText('Comment (optional)'), { target: { value: 'For the wiki too' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send my +1' }));
    await within(dialog).findByText(/with your comment/);
    expect(api.plusOneProposal).toHaveBeenCalledWith('m1', { nodeId: 'p7', comment: 'For the wiki too' });
  });

  it('No AI on the map: said up front; the words as written come back and are filed as written', async () => {
    useMindmapStore.setState({ currentMap: { id: 'm1', createdBy: 'u1', aiPolicy: 'none' } as never });
    api.draftProposal.mockResolvedValue(
      draft({ ai: false, note: 'This map uses no AI: your words are filed as written, and the matches come from a plain text search.', title: 'Dark mode', description: 'Dark mode. At night.' }),
    );
    api.proposeOnMap.mockResolvedValue({ nodeId: 'p2', title: 'Dark mode' });
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'API' });
    fireEvent.click(screen.getAllByRole('button', { name: 'Suggest an idea' })[0]);
    const dialog = screen.getByRole('dialog', { name: 'Suggest an idea' });
    expect(within(dialog).getByText(/This map uses no AI: your words are filed as written/)).toBeTruthy();
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Dark mode. At night.' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));
    await within(dialog).findByText(/matches come from a plain text search/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'File the proposal' }));
    await within(dialog).findByText('Proposal filed:');
    expect(api.proposeOnMap).toHaveBeenCalledWith('m1', { kind: 'addition', title: 'Dark mode', description: 'Dark mode. At night.' });
  });

  it('junk: the dialog says it cannot tell what is wanted, and filing stays disabled until the text says something', async () => {
    api.draftProposal.mockResolvedValue(draft({ ai: true, unclear: true, note: "I can't tell what you want changed — say what should be different, or what is missing.", title: '', description: '', tickets: [], pages: [] }));
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'API' });
    fireEvent.click(screen.getAllByRole('button', { name: 'Suggest an idea' })[0]);
    const dialog = screen.getByRole('dialog', { name: 'Suggest an idea' });
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'asdf asdf test test 123' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain("I can't tell what you want changed");
    const fileButton = within(dialog).getByRole('button', { name: 'File the proposal' }) as HTMLButtonElement;
    fireEvent.change(within(dialog).getAllByRole('textbox')[0], { target: { value: 'test test' } });
    expect(fileButton.disabled).toBe(true);
    fireEvent.change(within(dialog).getAllByRole('textbox')[0], { target: { value: 'Dark mode for the editor' } });
    expect(fileButton.disabled).toBe(false);
  });

  it('Drop it files nothing', async () => {
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'API' });
    fireEvent.click(screen.getAllByRole('button', { name: 'Suggest an idea' })[0]);
    const dialog = screen.getByRole('dialog', { name: 'Suggest an idea' });
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'x' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Drop it' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.proposeOnMap).not.toHaveBeenCalled();
  });
});
